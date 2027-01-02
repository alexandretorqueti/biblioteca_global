// ---------------------------------------------------------------------------
// PlanReviewRunner — sessão do REVISOR DE PLANO pela cadeia MONITOR do projeto
// (funcionalidade revisao-de-plano-analista, task-p2-1398 subtarefa 2).
//
// Espelho de SubtaskReviewRunner / ConsoleAnalystRunner com diferenças de
// semântica deliberadas (tudo registrado na spec §4.4):
// - Cadeia MONITOR (`project_model_selection` tipo='MONITOR', enabled=1, ORDER BY
//   `ordem`) — nada hardcoded e NENHUM filtro/exclusão do modelo do planejador em
//   código: a escolha dos modelos é configuração do usuário; o par reservado da
//   tarefa dona entra na cabeça via `orderChainFromReserved` quando houver reserva
//   (contrato corrigido pela tarefa 1388 — `providerFromModel`/snapshot pré-claim —
//   consumido aqui, nunca recriado).
// - Fase PRÓPRIA `plan_review`: lease em motor_active_executions vinculado à TAREFA
//   principal (subtarefa_id NULL) e espera durável `capacity_wait_phase='plan_review'`
//   (migration 0157). NÃO reaproveita 'monitor' (missão de bloqueio) nem 'review'.
// - Contagem de cota explícita: plan_review conta no MESMO bucket de revisão —
//   review_count = leases phase IN ('review','plan_review') regidos por
//   `limite_revisoes` E pelo `limite_execucao_total` compartilhado (ProviderCapacity,
//   decisão registrada na subtarefa 1 / spec §4.4). Um lease vivo ocupa vaga; o
//   release devolve a vaga (testes: test/plan-review-runner-capacity.test.ts).
// - Parsing robusto + UMA correção na MESMA sessão (padrão correctiveFeedback do
//   ConsoleAnalystRunner); segunda invalidação = falha definitiva do revisor.
// - Fail-open total: saturação → espera com teto (`plan_review_capacity_wait`, sem
//   consumir tentativa); falha técnica (parede de contexto, finishReason='length',
//   timeout de run, cadeia esgotada) ou JSON reinválido → outcome "sem revisão" com
//   assinatura registrada `plan_review_skipped`. NUNCA lança erro que pendure a tarefa.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import type { PoolConnection } from 'mysql2/promise'
import { asError, isTransientConsoleError, TRANSIENT_POLL_ERROR_LIMIT } from '../shared/consoleTransientErrors.js'
import { classifyFailureSignature, isBudgetFailureSignature, type FailureSignature } from '../shared/failureSignature.js'
import { normalizeModelName } from '../shared/modelNameNormalizer.js'
import {
  derivePairProvider,
  orderChainFromReserved,
  selectProviderChainPair,
  type ProviderChainPair,
  type ProviderChainSelection,
} from '../execution/ProviderCapacity.js'
import {
  PLAN_REVIEW_LEASE_PHASE,
  heartbeatPlanReviewLease,
  planReviewProjectCapacityDecision,
  registerPlanReviewLease,
  releasePlanReviewLease,
  type PlanReviewProjectCapacityDecision,
} from './PlanReviewExecutionLease.js'
import {
  PLAN_REVIEW_PHASE,
  type PlanReviewPromptMarkers,
  type ResolvedPlanReviewPrompt,
} from './PlanReviewPromptResolver.js'
import { validatePlanReviewResponse, type PlanReviewValidationIssue } from './planReviewResponse.js'

export type { ResolvedPlanReviewPrompt } from './PlanReviewPromptResolver.js'

// ---------------------------------------------------------------------------
// Portas injetáveis (100% stubáveis — espelho das portas de SubtaskReviewRunner)
// ---------------------------------------------------------------------------

/** Sessão criada no Console (compatível com `ReviewConsoleSession`/`AnalystSession`). */
export interface PlanReviewConsoleSession {
  sessionId: string
  sessionKey: string
  agentId: string
}

/** Status de sessão (compatível com `ConsoleSessionStatus` do ConsoleHttpApi). */
export interface PlanReviewConsoleSessionStatus {
  isComplete: boolean
  isFailed?: boolean
  lastResponse?: string
  error?: string
  /** `stopReason` da última mensagem assistant ('length' = parede de saída). */
  finishReason?: string
  /** Nota de erro do describe quando o run terminou sem resposta final. */
  lastRunError?: string
}

/** Porta mínima do Console usada pelo revisor de plano (mesma dos runners atuais). */
export interface PlanReviewConsoleApi {
  createSession(input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<PlanReviewConsoleSession>
  sendMessage(input: { session: PlanReviewConsoleSession; message: string }): Promise<void>
  getSessionStatus(session: PlanReviewConsoleSession): Promise<PlanReviewConsoleSessionStatus>
}

/** Porta mínima de banco (compatível com pool mysql2: resolve para `[rows, fields]`). */
export interface PlanReviewRunnerDb {
  query(sql: string, params?: readonly unknown[]): Promise<unknown>
}

/**
 * Porta de resolução do prompt. Em produção é o `PlanReviewPromptResolver`
 * (prompts_agentes/prompts_versoes/prompts_contratos_versoes + auditoria em
 * prompts_execucoes); os testes usam a mesma interface. Ausência de prompt é
 * ERRO de configuração (`prompt_configuration_missing`) propagado pelo
 * resolver — NUNCA fallback silencioso.
 */
export interface PlanReviewPromptPort {
  resolve(taskIdForAudit: string, markers: PlanReviewPromptMarkers): Promise<ResolvedPlanReviewPrompt>
}

/** Coletor de sinalizações duráveis (audit/evento); erros do callback nunca alteram o outcome. */
export type PlanReviewSignalFn = (code: string, payload: Record<string, unknown>) => unknown

// ---------------------------------------------------------------------------
// Contratos de entrada/saída
// ---------------------------------------------------------------------------

export interface PlanReviewRunInput {
  /** Slug do projeto — parametriza a cadeia MONITOR e a vaga do projeto. */
  projectSlug: string
  /** `agent_id` do analista do projeto (sessão do revisor aparece no Mapa — mesmo padrão do revisor de subtarefa). */
  agentId: string
  /** Tarefa principal dona da revisão (vínculo do lease e da espera durável). */
  taskId: number | string
  /** Identificador de execução da revisão (idempotência da session key/lease entre retomas). */
  executionId: string
  /** Marcadores do prompt (tarefa principal + plano do analista + contexto da funcionalidade). */
  markers: PlanReviewPromptMarkers
  /**
   * Par reservado pelo claim da tarefa dona (contrato `reservedModel/reservedProvider`
   * corrigido pela tarefa 1388). Presente e na cadeia → `orderChainFromReserved`
   * coloca o par na cabeça da cadeia MONITOR sem alterar a ordem relativa restante.
   */
  reservedModel?: string | null
  reservedProvider?: string | null
}

export type PlanReviewSkipReason = 'capacity_wait' | 'technical_failure' | 'invalid_response' | 'configuration'

/** Resultado da revisão de plano — o coordenador roteia por `status` (fail-open por design). */
export type PlanReviewRunOutcome =
  | {
      status: 'revised'
      /** Plano completo revisado (validado contra o contrato `analista.revisao_plano`). */
      plan: Record<string, unknown>
      /** Modelo emissor (forma canônica do projeto). */
      model: string | null
      provider: string | null
      sessionKey: string | null
      /** Sessão que produziu a resposta válida (retomável pelo coordenador — tarefa 3). */
      session?: PlanReviewConsoleSession | null
      /** Tentativas consumidas na cadeia inteira (diagnóstico; nunca de subtarefa). */
      attemptsMade: number
      /** Duração REAL da execução do revisor em ms, medida via relógio injetável (`now`) — insumo do tempo médio de calibração (tarefa task-p2-1402/2496; coluna `task_plan_reviews.duracao_ms`). Opcional no tipo para retrocompatibilidade com stubs/testes; SEMPRE preenchido por `run`. */
      durationMs?: number
      /** Vínculo auditável com `prompts_execucoes.id` da resolução deste run (`ResolvedPlanReviewPrompt.executionRowId`); `null` quando o run falhou antes da resolução do prompt. Opcional no tipo (retrocompat); SEMPRE preenchido por `run`. */
      promptExecutionId?: number | null
    }
  | {
      status: 'skipped'
      /** Assinatura durável devolvida ao coordenador: sempre `plan_review_skipped`. */
      signature: 'plan_review_skipped'
      /** Motivo da falha-open (auditoria): nunca deixa a tarefa pendurada. */
      reason: PlanReviewSkipReason
      /** Classificação determinística da falha técnica (`shared/failureSignature`); `null` quando não aplicável. */
      failureSignature: FailureSignature | null
      error: string | null
      model: string | null
      provider: string | null
      sessionKey: string | null
      attemptsMade: number
      /** Duração REAL da execução do revisor em ms, medida via relógio injetável (`now`) — incluída também nos skips (calibração). Opcional no tipo (retrocompat); SEMPRE preenchido por `run`. */
      durationMs?: number
      /** Vínculo auditável com `prompts_execucoes.id`; `null` quando o run falhou antes/na resolução do prompt. Opcional no tipo (retrocompat); SEMPRE preenchido por `run`. */
      promptExecutionId?: number | null
    }

export interface PlanReviewRunnerConfig {
  /**
   * CONSUMO (subtarefa 2): deadline por tentativa aguardando a resposta.
   * Default 10 min (mesma régua do revisor de subtarefa).
   */
  timeoutMs?: number
  /** Intervalo do polling de status; default 3 s. */
  pollIntervalMs?: number
  /**
   * CONSUMO (subtarefa 2): gate de capacidade (phase='plan_review').
   * `selectProviderChainPair` exige conexão transacional (FOR UPDATE em
   * `motor_provider_limits`) — mesmo padrão de `capacityPort` do SubtaskReviewRunner.
   * Sem porta (legado/testes): nenhum gate, nenhum lease.
   */
  capacityPort?: PlanReviewCapacityPort | null
  /**
   * CONSUMO (subtarefa 2): teto da espera por cota antes do fail-open com
   * `plan_review_capacity_wait`. Default `MOTOR_PLAN_REVIEW_CAPACITY_WAIT_MAX_MS`
   * ou 4 min (mesma régua da revisão de subtarefa — spec 3–5 min).
   */
  capacityWaitCeilingMs?: number
  /** Intervalo de reavaliação level-triggered da cadeia durante a espera; default 15 s. */
  capacityRetryIntervalMs?: number
  /** TTL do lease `plan_review` (renovado por heartbeat TTL/3); default 120 s. */
  leaseTtlMs?: number
  /** Tentativas por modelo da cadeia; default `MOTOR_PLAN_REVIEW_ATTEMPTS_PER_MODEL` ou 3. */
  attemptsPerModel?: number
  /** Relógio injetável (tetos de espera em testes). */
  now?: () => number
  /** CONSUMO (subtarefa 2): sinalização durável (`plan_review_skipped`, waits); erro nunca altera o outcome. */
  emitSignal?: PlanReviewSignalFn | null
}

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

/** Tipo da cadeia de modelos do revisor de plano — configuração do usuário na tela (MONITOR). */
export const PLAN_REVIEW_MODEL_TIPO = 'MONITOR'

/** Motivo durável da espera de cota estourada (fail-open — a tarefa segue com o plano do analista). */
export const PLAN_REVIEW_CAPACITY_WAIT_REASON = 'plan_review_capacity_wait'

/** Assinatura devolvida ao coordenador quando a revisão não produziu plano (fail-open). */
export const PLAN_REVIEW_SKIPPED_SIGNATURE = 'plan_review_skipped'

/** Motivo durável quando a cadeia MONITOR não tem provider derivável (espelho de `review_provider_unresolved`). */
export const PLAN_REVIEW_PROVIDER_UNRESOLVED_REASON = 'plan_review_provider_unresolved'

/** Teto default de espera por cota antes do fail-open (spec: ~3–5 min; default 4 min). */
export const PLAN_REVIEW_CAPACITY_WAIT_CEILING_MS = 4 * 60 * 1000
/** Intervalo default de reavaliação da cadeia durante a espera (level-triggered). */
export const PLAN_REVIEW_CAPACITY_RETRY_INTERVAL_MS = 15_000
/** TTL default do lease `plan_review`. */
export const PLAN_REVIEW_LEASE_TTL_MS = 120_000
/** Tentativas default por modelo (mesmo orçamento do revisor de subtarefa). */
export const PLAN_REVIEW_DEFAULT_ATTEMPTS_PER_MODEL = 3

/**
 * Query da cadeia — MESMO padrão de `ANALYST_CHAIN_SQL`/`loadAnalystChain`
 * (project_model_selection habilitado, `ORDER BY ordem ASC`, exclusão de modelos
 * em cooldown via NOT EXISTS `until > NOW()` com COLLATE explícito). Slug e tipo
 * parametrizados; o tipo aqui é `'MONITOR'` (decisão fechada com o Alexandre:
 * NUNCA hardcode de modelo, NUNCA filtro/exclusão do modelo do planejador em código).
 */
const MONITOR_CHAIN_SQL = `SELECT selection.model, selection.provider FROM project_model_selection selection
   WHERE selection.project_slug = ? AND selection.tipo = ? AND selection.enabled = 1
     AND NOT EXISTS (
       SELECT 1 FROM motor_model_cooldown cooldown
        WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
          AND cooldown.until > NOW()
     )
   ORDER BY selection.ordem ASC`

/**
 * Espera durável de capacidade da revisão de plano no domínio `capacity_wait_*`
 * da TAREFA dona (phase `'plan_review'` — ENUM ampliado pela migration 0157).
 * Espelha `REVIEW_CAPACITY_WAIT_PERSIST_SQL` do SubtaskReviewRunner: relógio
 * (`capacity_wait_since`) e alerta único sobrevivem a reentradas pelo MESMO
 * motivo; troca de motivo reinicia ambos. Sem linha em `motor_execution_wait_queue`
 * — a espera é in-process com teto e a retomada é level-triggered (reconciler lê
 * os facts). Diferença deliberada vs. 'review': o vínculo é `f.tarefa_id` direto
 * (a revisão roda ANTES da materialização das subtarefas — não há `subtarefas` da
 * tarefa ainda).
 */
const PLAN_REVIEW_CAPACITY_WAIT_PERSIST_SQL = `
  UPDATE task_runtime_facts f
     SET f.capacity_wait_since = IF(f.capacity_wait_reason_code <=> ? AND f.capacity_wait_since IS NOT NULL, f.capacity_wait_since, NOW()),
         f.capacity_wait_alert_at = IF(f.capacity_wait_reason_code <=> ?, f.capacity_wait_alert_at, NULL),
         f.capacity_wait_phase = 'plan_review',
         f.capacity_wait_reason_code = ?,
         f.capacity_wait_limit_scope = ?,
         f.capacity_wait_limit_value = NULL,
         f.capacity_wait_provider = ?,
         f.capacity_wait_retry_at = NULL,
         f.updated_at = NOW()
   WHERE f.tarefa_id = ?`

/** Limpeza da espera quando a revisão produziu plano (o waiter deixou de existir). Guarda pelo reason_code. */
const PLAN_REVIEW_CAPACITY_WAIT_CLEAR_SQL = `
  UPDATE task_runtime_facts f
     SET f.capacity_wait_phase = NULL,
         f.capacity_wait_reason_code = NULL,
         f.capacity_wait_limit_scope = NULL,
         f.capacity_wait_limit_value = NULL,
         f.capacity_wait_provider = NULL,
         f.capacity_wait_since = NULL,
         f.capacity_wait_retry_at = NULL,
         f.capacity_wait_alert_at = NULL,
         f.updated_at = NOW()
   WHERE f.tarefa_id = ?
     AND f.capacity_wait_reason_code = ?`

/** Cooldown de modelo esgotado — mesmo padrão de `recordModelCooldown` (SubtaskReviewRunner/start.ts). */
const PLAN_REVIEW_COOLDOWN_UPDATE_SQL = `UPDATE motor_model_cooldown
    SET until = DATE_ADD(NOW(), INTERVAL 10 MINUTE), reason = ?,
        occurrences = occurrences + 1, updated_at = NOW()
  WHERE model = ? AND until > NOW()`

const PLAN_REVIEW_COOLDOWN_INSERT_SQL = `INSERT INTO motor_model_cooldown (model, reason, until, occurrences, created_at, updated_at)
  VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), 1, NOW(), NOW())`

// ---------------------------------------------------------------------------
// Parsing robusto da resposta (entregável 4 da subtarefa 2)
// ---------------------------------------------------------------------------

/** Remove blocos fenced de raciocínio e a cerca que envolve o JSON da resposta. */
export function stripPlanReviewFences(content: string): string {
  let text = String(content ?? '')
  // Espelho de sanitizeModelResponse (AnalystReply): blocos ```thinking/```reasoning.
  text = text.replace(/^```(?:thinking|reasoning)\n[\s\S]*?\n```\s*/gim, '')
  const trimmed = text.trim()
  // Cerca única envolvendo tudo: ```json ... ``` → conteúdo.
  const fenced = trimmed.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/)
  if (fenced?.[1]) return fenced[1].trim()
  return trimmed
}

/** Extrai todos os objetos JSON balanceados (mesma primitiva de extractJsonObjects/GenerationPlanContract). */
function extractBalancedJsonObjects(content: string): string[] {
  const source = content.trim()
  const objects: string[] = []
  let start = -1
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (start < 0) {
      if (character !== '{') continue
      start = index
      depth = 1
      continue
    }
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
      continue
    }
    if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) {
        objects.push(source.slice(start, index + 1))
        start = -1
      }
    }
  }
  return objects
}

/** true quando há objeto aberto sem fechamento (resposta truncada por limite de saída). */
function hasUnterminatedJsonObject(content: string): boolean {
  let depth = 0
  let inString = false
  let escaped = false
  let sawOpen = false
  for (const character of content) {
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') { inString = true; continue }
    if (character === '{') { depth += 1; sawOpen = true }
    else if (character === '}') depth -= 1
  }
  return sawOpen && depth > 0
}

export interface PlanReviewParsedResponse {
  ok: boolean
  plan: Record<string, unknown> | null
  /** Problemas encontrados (schema complementar); vazia quando ok. */
  issues: PlanReviewValidationIssue[]
  /** true quando a resposta aparenta estar truncada (JSON aberto — parede de saída). */
  truncated: boolean
}

/**
 * Parsing robusto da resposta do revisor: tolera cercas de código/bloco markdown
 * e texto ao redor, prefere o ÚLTIMO objeto com a assinatura do contrato
 * (`subtarefas` presente — mesmo critério do parser da análise) e valida contra
 * `validatePlanReviewResponse` (planReviewResponse.ts da subtarefa 1).
 * Função PURA: nunca lança; entrada malformada vira `{ ok: false, issues }`.
 */
export function parsePlanReviewResponse(content: string): PlanReviewParsedResponse {
  const source = stripPlanReviewFences(content)
  const candidates = extractBalancedJsonObjects(source)
  if (candidates.length === 0) {
    const truncated = hasUnterminatedJsonObject(source)
    return {
      ok: false,
      plan: null,
      truncated,
      issues: [{
        path: '$',
        message: truncated
          ? `resposta truncada pelo limite de saída (JSON aberto sem fechamento após ${source.length} caracteres)`
          : `resposta não contém JSON do contrato (recebidos ${source.length} caracteres)`,
      }],
    }
  }
  let fallback: { plan: Record<string, unknown>; result: ReturnType<typeof validatePlanReviewResponse> } | null = null
  for (const jsonText of [...candidates].reverse()) {
    let parsed: unknown
    try { parsed = JSON.parse(jsonText) } catch { continue }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const plan = parsed as Record<string, unknown>
    const result = validatePlanReviewResponse(plan)
    if (result.ok) return { ok: true, plan, issues: [], truncated: false }
    // Assinatura do contrato (tem `subtarefas`) → candidato preferido mesmo inválido
    // (a mensagem corretiva precisa descrever os problemas DESTE objeto).
    if (Array.isArray(plan.subtarefas) && !fallback) fallback = { plan, result }
  }
  if (fallback) return { ok: false, plan: fallback.plan, issues: fallback.result.issues, truncated: false }
  return {
    ok: false,
    plan: null,
    truncated: false,
    issues: [{ path: '$', message: 'nenhum objeto JSON com a assinatura do contrato analista.revisao_plano na resposta' }],
  }
}

/** Mensagem corretiva (UMA, na MESMA sessão) — padrão `correctiveFeedback` do ConsoleAnalystRunner. */
export function buildPlanReviewCorrectiveMessage(issues: readonly PlanReviewValidationIssue[], contract?: ResolvedPlanReviewPrompt): string {
  const linhas = issues.slice(0, 12).map(issue => `- ${issue.path}: ${issue.message}`)
  const contrato = [
    contract?.contractInstructions,
    contract?.contractSchema ? `SCHEMA: ${JSON.stringify(contract.contractSchema)}` : '',
    contract?.contractExample ? `EXEMPLO: ${JSON.stringify(contract.contractExample)}` : '',
  ].filter(Boolean).join('\n')
  return [
    'A resposta anterior não atende ao contrato analista.revisao_plano.',
    'Erros de validação:',
    ...(linhas.length > 0 ? linhas : '- resposta sem JSON válido do contrato'),
    'Responda novamente somente com o JSON COMPLETO do plano revisado, sem texto adicional, cercas ou comentários.',
    'Lembre: entre 1 e 20 subtarefas; seq 1..N estritamente crescente sem buracos; depends_on só para seq anteriores; completion_kind obrigatório (code_change, analysis, no_code_change, external_operation); resumo_alteracoes sempre presente ("nenhuma" se o plano ficou igual).',
    ...(contrato ? ['CONTRATO DE SAÍDA OBRIGATÓRIO:', contrato] : []),
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Helpers de resultado mysql2 (tolerantes ao formato do fake pool de testes)
// ---------------------------------------------------------------------------

function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    const first = result[0]
    if (Array.isArray(first)) return first as Record<string, unknown>[]
    return result as Record<string, unknown>[]
  }
  return []
}

function affectedRowsOf(result: unknown): number {
  const first = Array.isArray(result) ? result[0] : result
  const value = Number((first as { affectedRows?: unknown } | null | undefined)?.affectedRows)
  return Number.isFinite(value) ? value : 0
}

function positiveInt(raw: unknown, fallback: number): number {
  const value = Number(raw)
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Porta transacional do gate de capacidade (mesma forma de `ReviewCapacityPort`). */
export interface PlanReviewCapacityPort {
  connection(): Promise<PoolConnection>
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export class PlanReviewRunner {
  private readonly consoleApi: PlanReviewConsoleApi
  private readonly db: PlanReviewRunnerDb
  private readonly promptResolver: PlanReviewPromptPort
  private readonly capacityPort: PlanReviewCapacityPort | null
  private readonly attemptsPerModel: number
  private readonly timeoutMs: number
  private readonly pollIntervalMs: number
  private readonly capacityWaitCeilingMs: number
  private readonly capacityRetryIntervalMs: number
  private readonly leaseTtlMs: number
  private readonly now: () => number
  private readonly emitSignal: ((code: string, payload: Record<string, unknown>) => unknown) | null

  constructor(deps: {
    consoleApi: PlanReviewConsoleApi
    db: PlanReviewRunnerDb
    /** Instância de PlanReviewPromptResolver (ou compatível) — SEM fallback silencioso. */
    promptResolver: PlanReviewPromptPort
    capacityPort?: PlanReviewCapacityPort | null
    config?: PlanReviewRunnerConfig
  }) {
    this.consoleApi = deps.consoleApi
    this.db = deps.db
    this.promptResolver = deps.promptResolver
    this.capacityPort = deps.capacityPort ?? null
    const config = deps.config ?? {}
    this.attemptsPerModel = positiveInt(
      config.attemptsPerModel ?? process.env.MOTOR_PLAN_REVIEW_ATTEMPTS_PER_MODEL,
      PLAN_REVIEW_DEFAULT_ATTEMPTS_PER_MODEL,
    )
    this.timeoutMs = positiveInt(config.timeoutMs ?? process.env.MOTOR_PLAN_REVIEW_TIMEOUT_MS, 10 * 60 * 1000)
    this.pollIntervalMs = positiveInt(config.pollIntervalMs ?? process.env.MOTOR_PLAN_REVIEW_POLL_INTERVAL_MS, 3_000)
    this.capacityWaitCeilingMs = positiveInt(
      config.capacityWaitCeilingMs ?? process.env.MOTOR_PLAN_REVIEW_CAPACITY_WAIT_MAX_MS,
      PLAN_REVIEW_CAPACITY_WAIT_CEILING_MS,
    )
    this.capacityRetryIntervalMs = positiveInt(config.capacityRetryIntervalMs, PLAN_REVIEW_CAPACITY_RETRY_INTERVAL_MS)
    this.leaseTtlMs = positiveInt(config.leaseTtlMs, PLAN_REVIEW_LEASE_TTL_MS)
    this.now = config.now ?? (() => Date.now())
    this.emitSignal = config.emitSignal ?? null
  }

  /**
   * Executa a revisão do plano. NUNCA lança (fail-open por design — um gate de
   * qualidade jamais pendura a tarefa): todo desfecho negativo devolve
   * `{ status: 'skipped', signature: 'plan_review_skipped', reason }` para o
   * coordenador seguir com o plano do analista.
   *
   * Fluxo:
   * 1. Prompt via PlanReviewPromptResolver (chave `analista.revisao_plano`;
   *    prompt ausente = erro de configuração → skipped reason 'configuration').
   * 2. Cadeia MONITOR do projeto (`loadMonitorChain`, ordem por `ordem`);
   *    `reservedModel` presente → `orderChainFromReserved` na cabeça.
   * 3. Por modelo/tentativa: gate de capacidade (phase 'plan_review' + vaga do
   *    projeto), lease `plan_review`, sessão no Console com o PAR selecionado,
   *    polling tolerante a oscilação, parsing robusto; JSON inválido → UMA
   *    mensagem corretiva na MESMA sessão; reinválido → falha definitiva do
   *    revisor para este modelo (tentativa consumida).
   * 4. Erro de transporte/sessão → tentativa consumida + cooldown ao esgotar o
   *    modelo (próximo da cadeia); saturação da cadeia inteira até o teto →
   *    espera durável `plan_review_capacity_wait` (sem consumir tentativa) e
   *    skipped reason 'capacity_wait'.
   */
  async run(input: PlanReviewRunInput): Promise<PlanReviewRunOutcome> {
    // Auditoria/calibração (task-p2-1402/2496): início da medição + vínculo do prompt.
    // `durationMs` é calculado em TODOS os retornos (revised e skipped) a partir deste
    // instante; `promptExecutionId` fica NULL até a resolução bem-sucedida do prompt
    // (falhas anteriores à resolução devolvem null, nunca um id inexistente).
    const startedAtMs = this.now()
    let attemptsMade = 0
    // Resolve `external_id ?? id` uma única vez no início de run() (mesmo critério
    // de `MySqlTaskCoordinatorRepository.acquireAnalysisLease`) e propaga o id
    // numérico para lease, persistCapacityWait e clearCapacityWaitQuiet.
    const taskIdNum = await this.resolveNumericTaskId(input.taskId)

    // (d) Prompt: SEM fallback silencioso. `prompt_configuration_missing` é erro de
    // configuração → falha definitiva do revisor (fail-open: tarefa segue com o
    // plano do analista; o alerta de configuração fica na assinatura).
    let prompt: ResolvedPlanReviewPrompt
    // Vínculo auditável com `prompts_execucoes.id` (task-p2-1402/2496): NULL enquanto a
    // resolução do prompt não concluiu — falhas ANTES da resolução devolvem null,
    // nunca um id inexistente.
    let promptExecutionId: number | null = null
    try {
      prompt = await this.promptResolver.resolve(String(input.taskId), input.markers)
      if (typeof prompt?.executionRowId === 'number' && Number.isFinite(prompt.executionRowId)) {
        promptExecutionId = prompt.executionRowId
      }
    } catch (error) {
      // Falha ANTES da resolução do prompt → promptExecutionId permanece null.
      // Limpa resíduo de espera persistido por execução anterior que morreu
      // (restart do processo): fail-open best-effort antes de devolver skipped.
      await this.clearCapacityWaitQuiet(taskIdNum)
      return this.skipped('configuration', null, asError(error).message, null, null, null, attemptsMade,
        Math.max(0, Math.round(this.now() - startedAtMs)), null)
    }

    // (a) Cadeia MONITOR (enabled=1, ORDER BY ordem, cooldown excluído pela query).
    let chain: Array<{ model: string; provider: string | null }>
    try {
      chain = await this.loadMonitorChain(input.projectSlug)
    } catch (error) {
      // Pré-loop: limpa wait residual de execução anterior morta antes de devolver.
      await this.clearCapacityWaitQuiet(taskIdNum)
      return this.skipped('technical_failure', null, `cadeia MONITOR ilegível: ${asError(error).message}`, null, null, null, attemptsMade,
        Math.max(0, Math.round(this.now() - startedAtMs)), promptExecutionId)
    }
    if (chain.length === 0) {
      // Pré-loop: limpa wait residual de execução anterior morta antes de devolver.
      await this.clearCapacityWaitQuiet(taskIdNum)
      return this.skipped('configuration', null, 'Cadeia MONITOR vazia ou integralmente em cooldown', null, null, null, attemptsMade,
        Math.max(0, Math.round(this.now() - startedAtMs)), promptExecutionId)
    }

    // (b) Par reservado (contrato 1388) → cabeça da cadeia via orderChainFromReserved.
    let chainPairs: ProviderChainPair[] = chain.map(pair => ({
      model: pair.model,
      provider: pair.provider,
      inCooldown: false, // a query já exclui cooldown (NOT EXISTS until > NOW())
    }))
    if (input.reservedModel) {
      chainPairs = orderChainPairsFromReserved(chainPairs, input.reservedModel)
    }
    const fullChain = chain.map(pair => pair.model)
    // Iteração sobre a cadeia ORIGINAL (mesma estrutura do SubtaskReviewRunner):
    // o gate pode trocar o par executado por tentativa, mas a cascata modelo-a-
    // modelo percorre a ordem configurada; reordenações via orderChainFromReserved
    // alimentam apenas a SELEÇÃO do gate, nunca a iteração.
    const iterationModels = chainPairs.map(pair => pair.model)
    const modelsTried: string[] = []
    let lastError: string | null = null
    let lastFailure: FailureSignature | null = null
    let lastSessionKey: string | null = null
    let lastPair: { model: string; provider: string | null } | null = null
    let unresolvedSeen = false
    let ranAnyModel = false

    for (const fallbackModel of iterationModels) {
      const fallbackPair = chain.find(pair => pair.model === fallbackModel) ?? { model: fallbackModel, provider: null }
      if (!modelsTried.includes(fallbackModel)) modelsTried.push(fallbackModel)
      const gatedModelsRun = new Set<string>()

      for (let attempt = 1; attempt <= this.attemptsPerModel; attempt++) {
        attemptsMade++

        // (c) Gate de capacidade: vaga do projeto ANTES da disputa de provider
        // (mesma ordem do revisor de subtarefa — esperar provider sem slot do
        // projeto seria inútil). Sem capacityPort → gate desligado (paridade legado).
        let sessionModel = fallbackModel
        let sessionProvider: string | null = derivePairProvider(fallbackPair)
        let gateRan = false
        if (this.capacityPort) {
          const waited = await this.acquirePlanReviewCapacity(chainPairs, input, taskIdNum)
          if (waited.kind === 'exhausted') {
            // Teto estourado (fail-open): o TaskCoordinator materializa o plano do
            // analista em seguida, então limpa qualquer espera durável desta fase
            // para não deixar `capacity_wait_phase='plan_review'` órfão.
            await this.clearCapacityWaitQuiet(taskIdNum)
            return this.skipped('capacity_wait', lastFailure, PLAN_REVIEW_CAPACITY_WAIT_REASON,
              lastPair?.model ?? null, lastPair?.provider ?? waited.provider ?? null, lastSessionKey, attemptsMade,
              Math.max(0, Math.round(this.now() - startedAtMs)), promptExecutionId)
          }
          if (waited.kind === 'selected' && waited.model !== '') {
            // Vaga adquirida: marca que o gate rodou nesta tentativa. A limpeza do
            // waiter acontece logo antes da sessão revisora (com o lease já em
            // mãos), eliminando a janela de wait órfão durante os ~10 min do
            // tryReview — ver comentário no ramo `gateRan` antes de withPlanReviewLease.
            gateRan = true
            sessionModel = waited.model
            sessionProvider = waited.provider
              || derivePairProvider(chain.find(pair => pair.model === waited.model) ?? { model: waited.model })
              || null
            if (!modelsTried.includes(sessionModel)) modelsTried.push(sessionModel)
            // Regra de ouro 2026-12-07: quem conta é quem executa — o par
            // selecionado encabeça as seleções seguintes (ordem relativa intacta).
            chainPairs = orderChainPairsFromReserved(chainPairs, sessionModel)
          } else if (waited.unresolved) {
            // (task 1981(c) espelhado) par sem provider derivável: NUNCA despacha
            // às cegas com provider NULL. Se nenhum modelo derivar provider, o
            // gate termina a ronda com falha definitiva (motivo durável próprio).
            unresolvedSeen = true
            if (!sessionProvider) {
              lastError = PLAN_REVIEW_PROVIDER_UNRESOLVED_REASON
              continue
            }
          }
          // defer_chain (sem porta efetiva/falha de infra): roda sem lease (fail-open).
        }
        gatedModelsRun.add(sessionModel)
        lastPair = { model: sessionModel, provider: sessionProvider }
        ranAnyModel = true

        // Gate selecionou par para esta tentativa → a espera durável desta fase
        // deixou de existir. Limpa ANTES de iniciar a sessão (withPlanReviewLease/
        // tryReview) para não pendurar wait órfão durante toda a execução (~10 min,
        // com cycles de 60s do OrphanCapacityQueueReconciler tornando a tarefa
        // elegível a wake prematuro com capacity_wait_retry_at=NULL). Best-effort:
        // sem wait ativo é no-op por affectedRows=0 (guarda pelo reason_code).
        if (gateRan) {
          await this.clearCapacityWaitQuiet(taskIdNum)
        }

        // (e/f) Sessão + parsing + correção, sob lease phase='plan_review'.
        const leaseExecutionId = `plan-review-${input.taskId}-${input.executionId}-a${attemptsMade}`
        let result: PlanReviewAttemptResult | null = null
        try {
          result = await this.withPlanReviewLease(leaseExecutionId, taskIdNum, input, sessionModel, sessionProvider, gateRan, () =>
            this.tryReview(input, prompt, sessionModel, sessionProvider, attempt))
        } catch (error) {
          const err = asError(error)
          lastError = err.message
          lastFailure = err.name === 'PlanReviewRunTimeoutError'
            ? 'run_timeout'
            : classifyFailureSignature({ text: `${err.message} ${this.lastStatusText}`, finishReason: this.lastStatusFinishReason })
        } finally {
          await this.releasePlanReviewLeaseQuiet(leaseExecutionId)
        }

        if (result && result.ok) {
          // Sucesso: limpa espera durável pendente desta fase (best-effort, D2).
          await this.clearCapacityWaitQuiet(taskIdNum)
          return {
            status: 'revised',
            plan: result.plan!,
            model: normalizeModelName(sessionModel),
            provider: sessionProvider,
            sessionKey: result.sessionKey,
            session: result.session ?? null,
            attemptsMade,
            durationMs: Math.max(0, Math.round(this.now() - startedAtMs)),
            promptExecutionId,
          }
        }

        if (result && result.technical) {
          lastError = result.error ?? 'falha técnica na sessão de revisão de plano'
          lastFailure = result.failureSignature ?? 'unknown'
          if (result.sessionKey) lastSessionKey = result.sessionKey
          // Parede de ORÇAMENTO (context_compaction / finishReason='length' /
          // timeout de run): fail-open IMEDIATO sem troca de modelo (padrão
          // c6e66bd7/MEMORY 12/12 — parede é orçamento, não capacidade; trocar
          // modelo queimaria a cadeia sem atacar a causa, e a tarefa segue com o
          // plano do analista). Erro de PROVIDER/desconhecido: tentativa
          // consumida e cascata modelo-a-modelo igual à dos runners atuais
          // (cooldown ao esgotar o modelo).
          if (isBudgetFailureSignature(lastFailure)) {
            await this.clearCapacityWaitQuiet(taskIdNum)
            this.signal(PLAN_REVIEW_SKIPPED_SIGNATURE, {
              taskId: String(input.taskId), projectSlug: input.projectSlug, reason: 'technical_failure',
              failure: lastFailure, model: normalizeModelName(sessionModel), provider: sessionProvider,
            })
            return {
              status: 'skipped', signature: PLAN_REVIEW_SKIPPED_SIGNATURE, reason: 'technical_failure',
              failureSignature: lastFailure, error: lastError, model: normalizeModelName(sessionModel),
              provider: sessionProvider, sessionKey: lastSessionKey, attemptsMade,
              durationMs: Math.max(0, Math.round(this.now() - startedAtMs)),
              promptExecutionId,
            }
          }
          continue
        }

        if (result) {
          // JSON reinválido após a ÚNICA correção na mesma sessão → falha
          // DEFINITIVA do revisor (critério de aceite): o contrato não chegou —
          // formato é violação de protocolo, não capacidade; promover modelo
          // queimaria a cadeia sem atacar a causa. Fail-open sem cooldown.
          lastError = `resposta do revisor de plano fora do contrato: ${result.issues.map(i => i.message).join(' | ').slice(0, 300)}`
          if (result.sessionKey) lastSessionKey = result.sessionKey
          await this.clearCapacityWaitQuiet(taskIdNum)
          this.signal(PLAN_REVIEW_SKIPPED_SIGNATURE, {
            taskId: String(input.taskId), projectSlug: input.projectSlug, reason: 'invalid_response',
            model: normalizeModelName(sessionModel), provider: sessionProvider, issues: result.issues.length,
          })
          return {
            status: 'skipped', signature: PLAN_REVIEW_SKIPPED_SIGNATURE, reason: 'invalid_response',
            failureSignature: null, error: lastError, model: normalizeModelName(sessionModel),
            provider: sessionProvider, sessionKey: lastSessionKey, attemptsMade,
            durationMs: Math.max(0, Math.round(this.now() - startedAtMs)),
            promptExecutionId,
          }
        }
      }

      // Modelo esgotou tentativas: cooldown 10 min (padrão dos runners) nos que
      // realmente rodaram; segue a cadeia.
      for (const runModel of gatedModelsRun) {
        await this.recordModelCooldown(runModel, lastError ?? 'Tentativas esgotadas na revisão de plano')
      }
    }

    // Cadeia esgotada (falha técnica, respostas inválidas ou provider não
    // resolvido) → "sem revisão" com assinatura; NUNCA lança (fail-open).
    // Nenhum modelo chegou a rodar e todos eram sem provider derivável → erro de
    // configuração (espelho do bloqueio durável do DEV, adaptado ao fail-open —
    // nunca dispatch às cegas com provider NULL).
    const reason: PlanReviewSkipReason = unresolvedSeen && ranAnyModel === false
      ? 'configuration'
      : 'technical_failure'
    await this.clearCapacityWaitQuiet(taskIdNum)
    this.signal(PLAN_REVIEW_SKIPPED_SIGNATURE, {
      taskId: String(input.taskId), projectSlug: input.projectSlug, chain: fullChain,
      modelsTried, attemptsMade, reason, error: lastError, failure: lastFailure,
    })
    return {
      status: 'skipped',
      signature: PLAN_REVIEW_SKIPPED_SIGNATURE,
      reason,
      failureSignature: lastFailure,
      error: lastError,
      model: lastPair ? normalizeModelName(lastPair.model) : null,
      provider: lastPair?.provider ?? null,
      sessionKey: lastSessionKey,
      attemptsMade,
      durationMs: Math.max(0, Math.round(this.now() - startedAtMs)),
      promptExecutionId,
    }
  }

  // -------------------------------------------------------------------------
  // Etapas internas
  // -------------------------------------------------------------------------

  /** Evidência do último status lido (classificação de parede quando o run morre no polling). */
  private lastStatusFinishReason: string | null = null
  private lastStatusText = ''

  /**
   * (a) Lê a cadeia MONITOR do projeto (query do padrão loadAnalystChain com
   * tipo='MONITOR', enabled=1, ORDER BY `ordem`) incluindo a coluna `provider`
   * (Bug B/1388: modelos de nome puro só têm provider na coluna dedicada —
   * `derivePairProvider`/`resolveChainModelProvider` consomem o par, nunca só o nome).
   */
  private async loadMonitorChain(projectSlug: string): Promise<Array<{ model: string; provider: string | null }>> {
    const result = await this.db.query(MONITOR_CHAIN_SQL, [projectSlug, PLAN_REVIEW_MODEL_TIPO])
    return rowsOf(result)
      .map(row => ({
        model: String(row?.model ?? '').trim(),
        provider: String(row?.provider ?? '').trim() || null,
      }))
      .filter(pair => pair.model !== '')
  }

  /**
   * (c) Gate de capacidade da revisão de plano: vaga do projeto
   * (`planReviewProjectCapacityDecision` — leases 'review'+'plan_review' contam)
   * e par da cadeia (`selectProviderChainPair` phase='plan_review' →
   * `limite_revisoes` + total, decisão da subtarefa 1). Saturação → espera com
   * teto reavaliando a cadeia INTEIRA (level-triggered) + facts
   * `capacity_wait_*` (phase 'plan_review', reason 'plan_review_capacity_wait');
   * teto estourado → `exhausted` (fail-open, sem consumir tentativa de subtarefa).
   */
  private async resolveNumericTaskId(rawTaskId: number | string): Promise<number | null> {
    if (typeof rawTaskId === 'number' && Number.isFinite(rawTaskId)) {
      return rawTaskId
    }
    const key = String(rawTaskId).trim()
    if (!key) return null
    try {
      const [rows] = await this.db.query(
        'SELECT id FROM tarefas WHERE external_id = ? OR CAST(id AS CHAR) = ? LIMIT 1',
        [key, key],
      ) as [unknown, unknown]
      const list = Array.isArray(rows) ? rows as Array<Record<string, unknown>> : []
      const resolved = Number(list[0]?.id)
      if (Number.isFinite(resolved)) return resolved
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'plan_review_task_id_resolve_failed', phase: PLAN_REVIEW_LEASE_PHASE,
        taskId: key, error: error instanceof Error ? error.message : String(error),
      }))
    }
    if (/^\d+$/.test(key)) {
      const parsed = Number(key)
      if (Number.isFinite(parsed)) return parsed
    }
    return null
  }

  private async acquirePlanReviewCapacity(
    chain: ProviderChainPair[],
    input: PlanReviewRunInput,
    taskIdNum: number | null,
  ): Promise<
    | { kind: 'selected'; model: string; provider: string; unresolved?: boolean }
    | { kind: 'exhausted'; provider: string | null; scope?: 'provider' | 'project' }
  > {
    const deadline = this.now() + this.capacityWaitCeilingMs
    let saturatedProvider: string | null = null
    let projectSlotLogged = false
    for (;;) {
      const projectSlot = await this.projectSlot(input)
      if (projectSlot && !projectSlot.available) {
        if (!projectSlotLogged) {
          projectSlotLogged = true
          await this.persistCapacityWait(taskIdNum, 'project', saturatedProvider)
          console.warn(JSON.stringify({
            event: 'plan_review_project_slot_wait', phase: PLAN_REVIEW_LEASE_PHASE,
            taskId: String(input.taskId), projectSlug: input.projectSlug,
            limit: projectSlot.limit, activeSubtasks: projectSlot.activeSubtasks, activeReviews: projectSlot.activeReviews,
          }))
        }
        if (this.now() >= deadline) {
          console.warn(JSON.stringify({
            event: 'plan_review_capacity_fail_open', phase: PLAN_REVIEW_LEASE_PHASE, scope: 'project',
            reason: PLAN_REVIEW_CAPACITY_WAIT_REASON, taskId: String(input.taskId), projectSlug: input.projectSlug,
          }))
          return { kind: 'exhausted', provider: saturatedProvider, scope: 'project' }
        }
        await sleep(Math.min(this.capacityRetryIntervalMs, Math.max(0, deadline - this.now())))
        continue
      }
      const selection = await this.chainSelection(chain)
      if (selection.kind === 'selected') return { kind: 'selected', model: selection.model, provider: selection.provider }
      if (selection.kind === 'provider_limit') saturatedProvider = selection.provider
      if (selection.kind === 'unresolved_provider') {
        return { kind: 'selected', model: '', provider: '', unresolved: true }
      }
      // defer_chain: nada despacha por provider — roda sem lease (fail-open D2).
      if (selection.kind !== 'provider_limit') return { kind: 'selected', model: '', provider: '' }
      if (this.now() >= deadline) {
        return { kind: 'exhausted', provider: saturatedProvider }
      }
      await this.persistCapacityWait(taskIdNum, 'provider', saturatedProvider)
      await sleep(Math.min(this.capacityRetryIntervalMs, Math.max(0, deadline - this.now())))
    }
  }

  /** Vaga do projeto; falha de infraestrutura → `null` (fail-open: contagem indecifrável nunca bloqueia). */
  private async projectSlot(input: PlanReviewRunInput): Promise<PlanReviewProjectCapacityDecision | null> {
    try {
      return await planReviewProjectCapacityDecision(this.db, { projectSlug: input.projectSlug })
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'plan_review_project_slot_gate_unavailable', phase: PLAN_REVIEW_LEASE_PHASE,
        taskId: String(input.taskId), projectSlug: input.projectSlug,
        error: error instanceof Error ? error.message : String(error),
      }))
      return null
    }
  }

  /** Seleção de par em conexão curta (FOR UPDATE vale até o commit; a contagem usa os leases gravados). */
  private async chainSelection(chain: ProviderChainPair[]): Promise<ProviderChainSelection> {
    if (!this.capacityPort) return { kind: 'defer_chain' }
    let connection: PoolConnection | null = null
    try {
      connection = await this.capacityPort.connection()
      return await selectProviderChainPair(connection, chain, 'plan_review')
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'plan_review_capacity_gate_unavailable', phase: PLAN_REVIEW_LEASE_PHASE,
        error: error instanceof Error ? error.message : String(error),
      }))
      return { kind: 'defer_chain' }
    } finally {
      try { connection?.release() } catch { /* best-effort */ }
    }
  }

  /** Grava/renova o waiter de capacidade durável (best-effort — falha nunca altera o outcome). */
  private async persistCapacityWait(taskIdNum: number | null, scope: 'provider' | 'project', provider: string | null): Promise<void> {
    if (taskIdNum === null || !Number.isFinite(taskIdNum)) return
    try {
      await this.db.query(PLAN_REVIEW_CAPACITY_WAIT_PERSIST_SQL, [
        PLAN_REVIEW_CAPACITY_WAIT_REASON, PLAN_REVIEW_CAPACITY_WAIT_REASON, PLAN_REVIEW_CAPACITY_WAIT_REASON,
        scope, provider, taskIdNum,
      ])
    } catch (error) {
      console.warn('[PlanReviewRunner] falha ao registrar espera de capacidade (outcome inalterado):',
        error instanceof Error ? error.message : String(error))
    }
  }

  /** Limpa o waiter quando a revisão produziu plano (guarda pelo reason_code). */
  private async clearCapacityWaitQuiet(taskIdNum: number | null): Promise<void> {
    if (taskIdNum === null || !Number.isFinite(taskIdNum)) return
    try {
      await this.db.query(PLAN_REVIEW_CAPACITY_WAIT_CLEAR_SQL, [taskIdNum, PLAN_REVIEW_CAPACITY_WAIT_REASON])
    } catch { /* best-effort */ }
  }

  /** Executa `run` sob lease phase='plan_review' (register/heartbeat TTL/3/release pelo caller). */
  private async withPlanReviewLease<R>(
    executionId: string,
    taskIdNum: number | null,
    input: PlanReviewRunInput,
    model: string,
    provider: string | null,
    gateRan: boolean,
    run: () => Promise<R>,
  ): Promise<R> {
    // Sem par decidido pelo gate (defer_chain/sem porta): a sessão roda SEM lease.
    // Gravar phase='plan_review' com provider vazio criaria linha fantasma que
    // ninguém conta — exatamente a violação "contagem por uma porta, uso por outra".
    if (!gateRan || !model || !provider) {
      return await run()
    }
    if (taskIdNum === null || !Number.isFinite(taskIdNum)) {
      console.warn(JSON.stringify({
        event: 'plan_review_lease_register_failed', phase: PLAN_REVIEW_LEASE_PHASE, executionId,
        error: `tarefa_id não resolvido para taskId=${String(input.taskId)}`,
      }))
      return await run()
    }
    try {
      await registerPlanReviewLease(this.db, {
        executionId, tarefaId: taskIdNum, ttlMs: this.leaseTtlMs, model, provider,
      })
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'plan_review_lease_register_failed', phase: PLAN_REVIEW_LEASE_PHASE, executionId,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
    const heartbeat = setInterval(() => {
      heartbeatPlanReviewLease(this.db, executionId, this.leaseTtlMs).catch(error => {
        console.warn('[PlanReviewRunner] falha ao renovar lease plan_review:', executionId,
          error instanceof Error ? error.message : String(error))
      })
    }, Math.max(1000, Math.floor(this.leaseTtlMs / 3)))
    heartbeat.unref?.()
    try {
      return await run()
    } finally {
      clearInterval(heartbeat)
    }
  }

  /** Liberação best-effort do lease (DELETE por execution_id + fase própria; nunca derruba a revisão). */
  private async releasePlanReviewLeaseQuiet(executionId: string): Promise<void> {
    try {
      await releasePlanReviewLease(this.db, executionId)
    } catch (error) {
      console.warn('[PlanReviewRunner] falha ao liberar lease plan_review:', executionId,
        error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Uma tentativa completa: sessão nova no Console com o PAR efetivo (metadata
   * carrega reservedModel/reservedProvider — mesmo payload do revisor de subtarefa),
   * envia o prompt resolvido, espera, parseia; JSON inválido → UMA mensagem
   * corretiva na MESMA sessão (padrão correctiveFeedback ~L287 do analista) e
   * re-parseia. Nunca lança: devolve o desfecho classificado.
   */
  private async tryReview(
    input: PlanReviewRunInput,
    prompt: ResolvedPlanReviewPrompt,
    model: string,
    provider: string | null,
    attempt: number,
  ): Promise<PlanReviewAttemptResult> {
    const session = await this.consoleApi.createSession({
      // Session key estável por tarefa/execução/tentativa (padrão `review-…`/`analysis-…`).
      key: `plan-review-${model}-${input.taskId}-${input.executionId}-a${attempt}`,
      agentId: input.agentId,
      model,
      metadata: {
        taskId: input.taskId,
        executionId: input.executionId,
        phase: PLAN_REVIEW_PHASE,
        attempt,
        reservedModel: model,
        reservedProvider: provider,
      },
    })
    const sendAndParse = async (message: string, phase: string) => {
      await this.consoleApi.sendMessage({ session, message })
      const text = await this.waitForResult(session, input, phase)
      return parsePlanReviewResponse(text)
    }
    try {
      let parsed = await sendAndParse(prompt.text, 'prompt')
      if (parsed.ok && parsed.plan) {
        return { ok: true, plan: parsed.plan, issues: [], truncated: false, technical: false, failureSignature: null, error: null, sessionKey: session.sessionKey, session }
      }
      // Truncamento por limite de saída é PAREDE física, não formato: a correção
      // não ajuda (o modelo regenera o mesmo plano gigante — lição documentada em
      // GenerationPlanContract). Falha técnica imediata, sem queima de correção.
      if (parsed.truncated) {
        return {
          ok: false, plan: null, issues: parsed.issues, truncated: true, technical: true,
          failureSignature: 'output_limit', error: parsed.issues[0]?.message ?? 'resposta truncada',
          sessionKey: session.sessionKey, session,
        }
      }
      // UMA correção na MESMA sessão (resposta inválida não é parede — é formato).
      parsed = await sendAndParse(buildPlanReviewCorrectiveMessage(parsed.issues, prompt), 'correction')
      if (parsed.ok && parsed.plan) {
        return { ok: true, plan: parsed.plan, issues: [], truncated: false, technical: false, failureSignature: null, error: null, sessionKey: session.sessionKey, session }
      }
      // Reinválido → falha definitiva do revisor (para este modelo). Truncamento
      // é parede de saída, não violação de protocolo (assinatura output_limit).
      return {
        ok: false, plan: null, issues: parsed.issues, truncated: parsed.truncated, technical: parsed.truncated,
        failureSignature: parsed.truncated ? 'output_limit' : null,
        error: parsed.issues.map(i => i.message).join(' | ').slice(0, 300) || 'resposta fora do contrato',
        sessionKey: session.sessionKey, session,
      }
    } catch (error) {
      const err = asError(error)
      const signature: FailureSignature = err.name === 'PlanReviewRunTimeoutError'
        ? 'run_timeout'
        : classifyFailureSignature({
            text: `${err.message} ${this.lastStatusText}`,
            finishReason: this.lastStatusFinishReason,
          })
      return {
        ok: false, plan: null, issues: [], truncated: signature === 'output_limit', technical: true,
        failureSignature: signature, error: err.message.slice(0, 300), sessionKey: session.sessionKey, session,
      }
    }
  }

  /**
   * Polling de status tolerante a oscilação — espelha `waitForResult` de
   * SubtaskReviewRunner/ConsoleAnalystRunner: 502/503/504 e resets contam como
   * erro transitório e só matam a tentativa após `TRANSIENT_POLL_ERROR_LIMIT`;
   * status bem-sucedido zera o contador. Timeout vira erro identificado
   * (`PlanReviewRunTimeoutError`) para a política de fail-open classificar como
   * parede de tempo — nunca como violação de protocolo.
   */
  private async waitForResult(
    session: PlanReviewConsoleSession,
    input: PlanReviewRunInput,
    phase: string,
  ): Promise<string> {
    const deadline = Date.now() + this.timeoutMs
    let transientPollErrors = 0
    this.lastStatusFinishReason = null
    this.lastStatusText = ''
    while (Date.now() < deadline) {
      let status: PlanReviewConsoleSessionStatus
      try {
        status = await this.consoleApi.getSessionStatus(session)
        transientPollErrors = 0
      } catch (error) {
        if (!isTransientConsoleError(asError(error)) || ++transientPollErrors > TRANSIENT_POLL_ERROR_LIMIT) throw error
        await sleep(this.pollIntervalMs)
        continue
      }
      if (status.isFailed) {
        this.lastStatusFinishReason = status.finishReason ?? null
        this.lastStatusText = `${status.error ?? ''} ${status.lastRunError ?? ''}`
        throw new Error(status.error ?? `Sessão de revisão de plano falhou (tarefa ${input.taskId}, ${phase})`)
      }
      if (status.isComplete) {
        this.lastStatusFinishReason = status.finishReason ?? null
        this.lastStatusText = `${status.lastRunError ?? ''}`
        if (!status.lastResponse) {
          // Run terminou sem mensagem final: com finishReason/lastRunError é parede
          // técnica (length/timeout); sem nada, tratamos como resposta vazia do
          // modelo (formato) — o parsing decide.
          if (status.finishReason || status.lastRunError) {
            throw new Error(`Sessão de revisão de plano concluiu sem resposta (finishReason=${status.finishReason ?? 'n/a'}; ${status.lastRunError ?? ''})`.slice(0, 300))
          }
          return ''
        }
        return status.lastResponse
      }
      await sleep(this.pollIntervalMs)
    }
    const timeout = new Error(`Timeout aguardando revisão de plano da tarefa ${input.taskId} (sessão ${session.sessionKey}, ${phase})`)
    timeout.name = 'PlanReviewRunTimeoutError'
    throw timeout
  }

  /** Cooldown de 10 min no padrão dos runners (UPDATE do cooldown vivo; senão INSERT). Falha é silenciosa. */
  private async recordModelCooldown(model: string, reason: string): Promise<void> {
    const storedModel = normalizeModelName(model)
    try {
      const updateResult = await this.db.query(PLAN_REVIEW_COOLDOWN_UPDATE_SQL, [reason.slice(0, 100), storedModel])
      if (affectedRowsOf(updateResult) === 0) {
        await this.db.query(PLAN_REVIEW_COOLDOWN_INSERT_SQL, [storedModel, reason.slice(0, 100)])
      }
    } catch {
      // Falha ao registrar cooldown não derruba a revisão (fail-open de infraestrutura).
    }
  }

  private signal(code: string, payload: Record<string, unknown>): void {
    if (!this.emitSignal) return
    try {
      this.emitSignal(code, payload)
    } catch {
      // Sinalização é best-effort (D2): erro de audit nunca altera o outcome.
    }
  }

  /** Monta o desfecho skipped com sinalização durável `plan_review_skipped`.
   *  Auditoria/calibração (task-p2-1402/2496): carrega também `durationMs` (relógio
   *  injetável desde o início de run) e `promptExecutionId` — ambos opcionais no tipo
   *  por retrocompatibilidade, mas SEMPRE preenchidos pelo runner. */
  private skipped(
    reason: PlanReviewSkipReason,
    failure: FailureSignature | null,
    error: string | null,
    model: string | null,
    provider: string | null,
    sessionKey: string | null,
    attemptsMade: number,
    durationMs?: number,
    promptExecutionId?: number | null,
  ): PlanReviewRunOutcome {
    this.signal(PLAN_REVIEW_SKIPPED_SIGNATURE, { reason, error, model, provider, attemptsMade })
    return {
      status: 'skipped',
      signature: PLAN_REVIEW_SKIPPED_SIGNATURE,
      reason,
      failureSignature: failure,
      error,
      model,
      provider,
      sessionKey,
      attemptsMade,
      // Sempre preenchidos pelo runner (opcionais no tipo só por retrocompat com stubs/testes);
      // sem valor explícito o helper mede a duração a partir de agora (degradação segura).
      durationMs: durationMs ?? 0,
      promptExecutionId: promptExecutionId ?? null,
    }
  }
}

// Resultado interno de uma tentativa (tryReview) — nunca exposto ao coordenador.
interface PlanReviewAttemptResult {
  ok: boolean
  plan: Record<string, unknown> | null
  issues: PlanReviewValidationIssue[]
  truncated: boolean
  technical: boolean
  failureSignature: FailureSignature | null
  error: string | null
  sessionKey: string | null
  session?: PlanReviewConsoleSession
}

/**
 * Reordena pares da cadeia colocando o reservado na cabeça (mesma primitiva de
 * `orderChainPairsFromReserved` do SubtaskReviewRunner — ordem relativa restante
 * preservada para o fallback de erro em cascata).
 */
function orderChainPairsFromReserved(chain: ProviderChainPair[], reservedModel: string): ProviderChainPair[] {
  const ordered = orderChainFromReserved(chain.map(pair => pair.model), reservedModel)
  if (ordered.length === chain.length && ordered[0] === chain[0]?.model) return chain
  const byModel = new Map(chain.map(pair => [pair.model, pair] as const))
  return ordered
    .map(model => byModel.get(model))
    .filter((pair): pair is ProviderChainPair => pair != null)
}

/** Identificador de execução interno (caso o coordenador queira desambiguar retomas). */
export function newPlanReviewExecutionId(): string {
  return randomUUID()
}
