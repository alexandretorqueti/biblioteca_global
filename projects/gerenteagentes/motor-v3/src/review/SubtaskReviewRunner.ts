// ---------------------------------------------------------------------------
// SubtaskReviewRunner — sessão de revisão no Console usando a cadeia ANALYST
// (T6/ST2 — docs/REVISAO-ANALISTA-SUBTAREFAS.md §3/§5).
//
// Responsabilidade desta parte: coletar UMA opinião de revisão — cadeia de
// modelos do analista (mesma query de `src/start.ts`, com cooldown e ordem),
// até N tentativas por modelo (default 3, MOTOR_REVIEW_ATTEMPTS_PER_MODEL),
// sessão via porta `consoleApi`, polling tolerante a erros transitórios do
// Console (padrão ConsoleAnalystRunner.waitForResult) e parse com o parser V1
// (`parseReviewVerdict`, T2). Modelo esgotado → cooldown de 10 min no padrão
// start.ts (UPDATE com fallback INSERT). Cadeia inteira esgotada ou vazia →
// resultado explícito `unavailable` — NUNCA aprovação silenciosa.
//
// ST3 (subtarefa 3) adiciona `runReviewRound`: 1ª opinião + checks V2/V3/V4 +
// `resolveReviewRound` (T5, única política de desempate/limiar) + 2ª opinião
// gated por flag `MOTOR_REVIEW_SECOND_OPINION_ENABLED` (flagResolver injetável)
// + enforcement do protocolo <70 (UM lembrete na mesma sessão; persistindo a
// ausência, warning `justificativa_ausente` — registra, nunca bloqueia).
//
// ST4 (subtarefa 4) adiciona o registro da rodada concluída: `persistRound`
// (uma linha por opinião em `motor_subtask_reviews`, padrão raw-SQL de
// `src/start.ts`, + eventos §6 via emissor T9 best-effort — falha de emissão
// nunca altera o resultado da rodada) e `closeReviewSession` (upsert da sessão
// revisora em `motor_agent_sessions` no padrão development + fechamento com
// close_reason review_approved | review_rejected | review_unavailable mapeado
// do veredito EFETIVO da rodada — unavailable inclui cadeia esgotada e falha
// de infra, D2).
//
// Ainda sem call-site de produção: o wiring no pipeline liga a persistência por
// flag em tarefa posterior (cada tarefa é deployável isoladamente).
// ---------------------------------------------------------------------------

import type { PoolConnection } from 'mysql2/promise'
import { asError, isTransientConsoleError, TRANSIENT_POLL_ERROR_LIMIT } from '../shared/consoleTransientErrors.js'
import { classifyFailureSignature, isBudgetFailureSignature } from '../shared/failureSignature.js'
import { normalizeModelName } from '../shared/modelNameNormalizer.js'
import {
  derivePairProvider,
  orderChainFromReserved,
  providerFromModel,
  selectProviderChainPair,
  type ProviderChainPair,
  type ProviderChainSelection,
} from '../execution/ProviderCapacity.js'
import {
  heartbeatReviewLease,
  registerReviewLease,
  releaseReviewLease,
  reviewProjectCapacityDecision,
  type ReviewProjectCapacityDecision,
} from '../execution/ReviewExecutionLease.js'
import { checkReviewCitations, parseReviewDiff } from './citationCheck.js'
import {
  REVIEW_ROUND_DEFAULT_THRESHOLD,
  REVIEW_ROUND_PENALTIES,
  resolveReviewRound,
  type ReviewOpinion,
  type ReviewRoundChainModel,
  type ReviewRoundResolution,
  type ReviewSecondOpinionRequest,
} from './resolveReviewRound.js'
import { buildSecondOpinionPrompt, type ReviewMaterialKind, type ReviewSecondOpinionPromptContext } from './reviewPrompt.js'
import type { ReviewEventInput } from './review-event-emitter.js'
import { checkCriterionCoverage, checkEffortSize, type ReviewEffortMaterial } from './structuralChecks.js'
import { parseReviewVerdict, type ParsedVerdict, type ReviewVerdict } from './verdictParser.js'

// ---------------------------------------------------------------------------
// Portas injetáveis (100% stubáveis — nenhum acesso real a Console/DB aqui)
// ---------------------------------------------------------------------------

/** Sessão criada no Console (compatível com `AnalystSession` do analista). */
export interface ReviewConsoleSession {
  sessionId: string
  sessionKey: string
  agentId: string
}

/** Status de sessão exposto pelo Console (compatível com `ConsoleSessionStatus`). */
export interface ReviewConsoleSessionStatus {
  isComplete: boolean
  isFailed?: boolean
  lastResponse?: string
  error?: string
  laneBusy?: boolean
  activity?: { fingerprint?: string; repeatedToolCalls: number }
}

export class ReviewSessionStillActiveError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReviewSessionStillActiveError'
  }
}

/** Porta mínima do Console usada pelo revisor (mesmo formato do AnalystConsole). */
export interface ReviewConsoleApi {
  createSession(input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<ReviewConsoleSession>
  sendMessage(input: { session: ReviewConsoleSession; message: string }): Promise<void>
  getSessionStatus(session: ReviewConsoleSession): Promise<ReviewConsoleSessionStatus>
}

/** Porta mínima de banco (compatível com pool mysql2: resolve para `[rows, fields]`). */
export interface ReviewDb {
  query(sql: string, params?: readonly unknown[]): Promise<unknown>
}

// ---------------------------------------------------------------------------
// Contratos de entrada/saída
// ---------------------------------------------------------------------------

export interface CollectOpinionInput {
  /** Slug do projeto — parametriza a query da cadeia ANALYST. */
  projectSlug: string
  /** `agent_id` do analista do projeto (sessão do revisor aparece no Mapa). */
  agentId: string
  /** Identificador da subtarefa revisada (compõe a session key). */
  subtaskId: string | number
  /** Rodada de revisão (1, 2, ... do loop corretivo — compõe a session key). */
  round: number
  /** Prompt já montado pelo caller (ST1: `buildReviewPrompt` / T5: 2ª opinião). */
  prompt: string
  /**
   * ST3: restringe a coleta a um único modelo (comparação normalizada).
   * Usado pela 2ª opinião (`next_model` da resolução V6). Modelo fora da
   * cadeia ativa (ex.: entrou em cooldown) → `unavailable` explícito.
   */
  restrictToModel?: string
}

/** Resultado da coleta de uma opinião — `available:false` ⇔ `verdict:'unavailable'`. */
export interface ReviewOpinionOutcome {
  /** `true` somente quando um modelo produziu veredito válido (aprovado/reprovado). */
  available: boolean
  /** Veredito parseado; `'unavailable'` quando a cadeia não produziu opinião. */
  verdict: ReviewVerdict
  /** Confiança declarada (0–100) ou `null` quando ausente na resposta. */
  confidence: number | null
  /** Modelo emissor normalizado (`shared/modelNameNormalizer`); `null` se indisponível. */
  model: string | null
  /** Parse completo da resposta (V1) para auditoria/roda da 2ª opinião; `null` se nunca houve resposta. */
  parsed: ParsedVerdict | null
  /** Total de tentativas consumidas na cadeia inteira. */
  attemptsMade: number
  /** Modelos visitados na ordem da cadeia (auditoria). */
  modelsTried: string[]
  /** Mensagem do último erro encontrado (quando indisponível por infraestrutura). */
  error?: string
  /**
   * Sessão que produziu a resposta válida (lembrete de protocolo <70 na MESMA
   * sessão — ST3); `null` quando a cadeia não chegou a uma opinião.
   */
  session?: ReviewConsoleSession | null
  /** Cadeia ANALYST bruta lida do banco (ordem da query; base do `chain` V6). */
  chain?: string[]
  /**
   * task-p2-1234/1979: motivo durável quando a coleta foi abortada por espera
   * de capacidade de provider que estourou o teto (`'review_capacity_wait'` —
   * fail-open: a rodada segue sem opinião, nunca bloqueia a entrega).
   * Ausente nos demais desfechos.
   */
  capacityWaitReason?: string | null
  /**
   * task-p2-1235/1992: escopo da cota que estourou o teto na espera revisora
   * (`'provider'` | `'project'`) — espelho de `capacity_wait_limit_scope` do
   * claim, persistido no fail-open para o reconciler reavaliar.
   */
  capacityWaitScope?: 'provider' | 'project' | null
  /**
   * task-p2-1234/1979: par modelo/provider efetivo da última sessão de revisão
   * (seleção por `selectProviderChainPair` phase='review'); `null` quando o
   * gate não está ativo ou a cadeia não resolveu par.
   */
  reservedModel?: string | null
  reservedProvider?: string | null
}

export interface SubtaskReviewRunnerConfig {
  /** Tentativas por modelo; default `MOTOR_REVIEW_ATTEMPTS_PER_MODEL` ou 3 (D1). */
  attemptsPerModel?: number
  /** Deadline por tentativa aguardando a resposta da sessão; default 10 min. */
  timeoutMs?: number
  /** Intervalo do polling de status; default 3 s. */
  pollIntervalMs?: number
  /** Extensões máximas quando a sessão revisora segue viva após timeout. Default 2. */
  maxLivenessExtensions?: number
  /** Pedidos máximos de continuação na mesma sessão após interrupção sem resposta. Default 2. */
  maxContinuationNudges?: number
  /**
   * task-p2-1234/1979: porta de conexão transacional do gate de capacidade de
   * revisão (seleção de par + lease phase='review'). Ausente → gate/lease
   * desligados (paridade byte a byte com o fluxo anterior — testes e callers
   * legados).
   */
  capacityPort?: ReviewCapacityPort | null
  /**
   * Teto de espera por cota antes do fail-open; default
   * `MOTOR_REVIEW_CAPACITY_WAIT_MAX_MS` (env, ms) ou 4 min (spec 3–5 min).
   * task-p2-1234/1981 (a): teto configurável por ambiente para a espera
   * level-triggered da revisão.
   */
  capacityWaitCeilingMs?: number
  /** Intervalo de reavaliação da cadeia durante a espera; default 15 s. */
  capacityRetryIntervalMs?: number
  /** TTL do lease de revisão (renovado no polling); default 120 s. */
  reviewLeaseTtlMs?: number
  /**
   * ST3: resolver da flag `MOTOR_REVIEW_SECOND_OPINION_ENABLED` (padrão dos
   * pontos H1–H5: `(key) => boolean | Promise<boolean>`; erro = desligado).
   * Ausente → leitura em `motor_configuracoes` via `db` (mesma semântica de
   * `createGovernanceFlagResolver`: ausência/valor inválido/erro = false).
   */
  flagResolver?: (key: string) => boolean | Promise<boolean>
  /** ST3: relógio injetável para a duração V4 (default `Date.now`). */
  now?: () => number
  /**
   * ST4: emissor dos eventos §6 (contrato `emitReviewEvent`, T9). Ausente →
   * o módulo `review-event-emitter.js` é carregado lazy e chamado com
   * `deps.pool = db`. Erro de emissão (fake que lança, import quebrado,
   * CatalogLoader ausente) NUNCA altera o resultado da rodada (D2).
   */
  emitEvent?: (input: ReviewEventInput) => unknown
}

// ---------------------------------------------------------------------------
// Contratos da rodada (ST3)
// ---------------------------------------------------------------------------

/** Entrada de `runReviewRound` — orquestra uma rodada de revisão completa (V6). */
export interface RunReviewRoundInput {
  /** Slug do projeto (cadeia ANALYST). */
  projectSlug: string
  /** `agent_id` do analista do projeto (sessões aparecem no Mapa). */
  agentId: string
  /** Subtarefa revisada. */
  subtaskId: string | number
  /** Rodada (1, 2, ... do loop corretivo). */
  round: number
  /** Prompt da 1ª opinião (montado pelo caller com `buildReviewPrompt`, ST1). */
  prompt: string
  /** Critérios de aceite da subtarefa (V3 + prompt da 2ª opinião). */
  criterios: readonly string[]
  /** Material revisado bruto: diff unificado ou relatório do DEV (D3). */
  material: string
  /** Natureza do material (default `'diff'`); define evidência V2 e tamanho V4. */
  materialKind?: ReviewMaterialKind
  /** PONTOS_DE_INCERTEZA do DEV (D8) — repassados ao resolvedor e ao prompt da 2ª. */
  pontosDeIncerteza?: readonly string[]
  /** Limiar de confiança efetiva; default `MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE` ou 60. */
  threshold?: number
}

/** Saída de `runReviewRound` — a resolução V6 é a política; o runner só coleta. */
export interface ReviewRoundOutcome {
  /** Resolução final de `resolveReviewRound` (única política de desempate/limiar). */
  resolution: ReviewRoundResolution
  /** 1ª opinião coletada (mesmo quando indisponível — `verdict:'unavailable'`). */
  firstOpinion: ReviewOpinionOutcome
  /** 2ª opinião quando coletada com sucesso; `null` caso contrário. */
  secondOpinion: ReviewOpinionOutcome | null
  /** Warnings do runner (ex.: `justificativa_ausente`) — não duplicam os do T5. */
  runnerWarnings: string[]
  /** `resolution.warnings` + `runnerWarnings` (conveniência para auditoria/alerta). */
  warnings: string[]
  /** Total de lembretes de protocolo <70 enviados (teto: 1 por opinião coletada). */
  remindersSent: number
}

// ---------------------------------------------------------------------------
// Constantes do fluxo
// ---------------------------------------------------------------------------

/** Tipo da cadeia de modelos do revisor — mesma seleção do analista (D4). */
export const REVIEW_MODEL_TIPO = 'ANALYST'

/** Default de tentativas por modelo — mesmo orçamento de erros do motor (D1). */
export const REVIEW_DEFAULT_ATTEMPTS_PER_MODEL = 3

/** Flag H-style que liga a 2ª opinião (T9/catálogo §6; padrão `review-event-emitter`). */
export const REVIEW_SECOND_OPINION_FLAG_KEY = 'MOTOR_REVIEW_SECOND_OPINION_ENABLED'

/** Régua V5: abaixo desta confiança declarada o contrato exige JUSTIFICATIVA_DA_CONFIANCA. */
export const REVIEW_JUSTIFICATION_FLOOR = 70

/** Warning do runner quando a justificativa <70 persiste ausente após o lembrete (D1: registra, nunca bloqueia). */
export const REVIEW_JUSTIFICATIVA_AUSENTE_WARNING = 'justificativa_ausente'

/** Linha-base do evento de catálogo para confiança <70 sem justificativa (auditável no warning). */
export const REVIEW_LOW_CONFIDENCE_EVENT_KEY = 'review_low_confidence'

// ---------------------------------------------------------------------------
// ST4 — registro da rodada (motor_subtask_reviews + motor_agent_sessions +
// eventos §6 best-effort). Padrão raw-SQL de `src/start.ts` via porta `db`.
// ---------------------------------------------------------------------------

/** Close_reasons da sessão revisora (§5) — mapeados do veredito EFETIVO da rodada. */
export type ReviewSessionCloseReason = 'review_approved' | 'review_rejected' | 'review_unavailable'

/** Códigos de evento do §6 aplicáveis ao fim de uma rodada (constantes T9). */
export const REVIEW_EVENT_CODES = {
  chainExhausted: 'review_chain_exhausted',
  verdictRejected: 'review_verdict_rejected',
  divergentOpinions: 'review_divergent_opinions',
  citationMismatch: 'review_citation_mismatch',
  lowConfidence: REVIEW_LOW_CONFIDENCE_EVENT_KEY,
} as const

/**
 * Mapeia o veredito efetivo da rodada para o close_reason da sessão revisora.
 * `unavailable` cobre cadeia esgotada E falha de infraestrutura (D2 — nunca
 * aprovação silenciosa).
 */
export function reviewCloseReasonFor(verdict: ReviewVerdict): ReviewSessionCloseReason {
  if (verdict === 'aprovado') return 'review_approved'
  if (verdict === 'reprovado') return 'review_rejected'
  return 'review_unavailable'
}

/** Contexto de auditoria que o caller fornece na gravação da rodada (§5). */
export interface ReviewRoundRecordContext {
  /** `execution_id` da execução DEV revisada (coluna NOT NULL — obrigatório). */
  executionId: string
  /** `taskId` do MotorContext para os eventos §6; ausente → emissor no-op. */
  taskId?: string | null
  /** Geração da execução (escopo de occurrence B13; default 1). */
  generation?: number | null
  /** `git diff --name-only` da execução (insumo V7) — input do caller. */
  filesChanged?: readonly string[] | null
  /** Discussão/justificativa do DEV (coluna `dev_justification`), quando houver. */
  devJustification?: string | null
}

/** Entrada de `closeReviewSession` — sessão de uma opinião coletada. */
export interface ReviewSessionCloseInput {
  /** `subtarefas.id` revisada. */
  subtaskId: string | number
  /** `agent_id` do analista do projeto (aparece no Mapa) — nunca o agente DEV. */
  agentId: string
  /** Modelo emissor (será normalizado para a coluna `model`). */
  model: string | null
  /** Session key da sessão revisora (chave única de `motor_agent_sessions`). */
  sessionKey: string | null | undefined
  /** `sessionId` retornado pelo Console (runtime_session_id). */
  runtimeSessionId?: string | null
  /** Close_reason mapeado do veredito efetivo da rodada. */
  closeReason: ReviewSessionCloseReason
  /** Default: `completed` para veredito, `failed` para unavailable. */
  status?: 'completed' | 'failed'
}

/** Resultado de `persistRound` (conveniência para o futuro call-site e testes). */
export interface ReviewRoundRecordResult {
  closeReason: ReviewSessionCloseReason
  sessionStatus: 'completed' | 'failed'
  /** Linhas INSERT em `motor_subtask_reviews` (1 por opinião da rodada). */
  rowsInserted: number
  /** Session keys efetivamente registradas/fechadas em `motor_agent_sessions`. */
  sessionKeys: string[]
  /** Eco de cada emissão best-effort (§6): `{ eventCode, ok, ... }`. */
  events: Array<{ eventCode: string; ok: boolean; result?: unknown; error?: string }>
}

/**
 * Upsert da sessão revisora — padrão development de `src/start.ts`
 * (`ON DUPLICATE KEY UPDATE` sobre `motor_agent_sessions_key_unique`), com
 * `purpose='review'`. O `agent_id` gravado é o do analista do projeto (a sessão
 * aparece no Mapa como atividade do analista).
 */
const REVIEW_SESSION_UPSERT_SQL = `INSERT INTO motor_agent_sessions
  (subtarefa_id, agent_id, model, session_key, runtime_session_id, status, purpose, opened_at, last_activity_at)
 VALUES (?, ?, ?, ?, ?, 'active', 'review', NOW(), NOW())
 ON DUPLICATE KEY UPDATE runtime_session_id=VALUES(runtime_session_id), model=VALUES(model),
   agent_id=VALUES(agent_id), status='active', purpose='review', opened_at=NOW(), last_activity_at=NOW(),
   closed_at=NULL, close_reason=NULL`

/** Fechamento da sessão revisora (espelha `closeSession` de BaselinePreflightRecovery). */
const REVIEW_SESSION_CLOSE_SQL = `UPDATE motor_agent_sessions
     SET status=?, close_reason=?, closed_at=NOW(), last_activity_at=NOW()
   WHERE session_key=? AND purpose='review' AND status='active'`

/**
 * INSERT de auditoria por opinião (§5/migration 0119). `merged_at`/`outcome`/
 * `outcome_evidence` ficam para a T10 (reconciliador V7) — não aparecem aqui.
 */
const REVIEW_INSERT_SQL = `INSERT INTO motor_subtask_reviews
  (subtarefa_id, execution_id, round, opinion_index, model, session_key, verdict,
   confidence, confidence_effective, summary, reasons, guidance, dev_justification,
   criteria_total, criteria_answered, citations_total, citations_valid, citations_invalid,
   effort_flag, effective_verdict, divergent, warnings, files_changed, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`

/**
 * task-p2-1235/1992 — durabilização do waiter de revisão no domínio
 * `capacity_wait_*` da tarefa dona (phase `'review'`). Espelha o UPDATE de
 * `recordCapacityWait` do claim: relógio (`capacity_wait_since`) e alerta
 * único (`capacity_wait_alert_at`) sobrevivem a reentradas pelo MESMO motivo;
 * troca de motivo reinicia ambos (atribuições do MySQL leem o valor anterior
 * para colunas ainda não atualizadas na mesma lista SET). Sem linha em
 * `motor_execution_wait_queue` — a espera revisora é in-process com teto, e a
 * seleção do reconciler parte dos facts (`resumeReviewCapacityWaits`).
 * `capacity_wait_limit_value` fica NULL de propósito: o runner não conhece o
 * limite efetivo da cota (domínio do providerCapacityDecision na reavaliação),
 * e a projeção de UI ignora esperas sem valor — sem contrato novo.
 * Requer migration 0125 (enum `capacity_wait_phase` + `'review'`).
 */
const REVIEW_CAPACITY_WAIT_PERSIST_SQL = `
  UPDATE task_runtime_facts f
    INNER JOIN subtarefas s ON s.tarefa_id = f.tarefa_id
     SET f.capacity_wait_since = IF(f.capacity_wait_reason_code <=> 'review_capacity_wait' AND f.capacity_wait_since IS NOT NULL, f.capacity_wait_since, NOW()),
         f.capacity_wait_alert_at = IF(f.capacity_wait_reason_code <=> 'review_capacity_wait', f.capacity_wait_alert_at, NULL),
         f.capacity_wait_phase = 'review',
         f.capacity_wait_reason_code = 'review_capacity_wait',
         f.capacity_wait_limit_scope = ?,
         f.capacity_wait_limit_value = NULL,
         f.capacity_wait_provider = ?,
         f.capacity_wait_retry_at = NULL,
         f.updated_at = NOW()
   WHERE s.id = ?`

/**
 * task-p2-1235/1992 — limpeza da espera revisora quando um round entrega
 * veredito real: o waiter deixou de existir. Guarda pelo reason_code: nunca
 * toca esperas `'provider_limit'`/`'global_limit'`/`'project_limit'`/cooldown
 * de outros fluxos (claim/avanço fazem a própria gestão).
 */
const REVIEW_CAPACITY_WAIT_CLEAR_SQL = `
  UPDATE task_runtime_facts f
    INNER JOIN subtarefas s ON s.tarefa_id = f.tarefa_id
     SET f.capacity_wait_phase = NULL,
         f.capacity_wait_reason_code = NULL,
         f.capacity_wait_limit_scope = NULL,
         f.capacity_wait_limit_value = NULL,
         f.capacity_wait_provider = NULL,
         f.capacity_wait_since = NULL,
         f.capacity_wait_retry_at = NULL,
         f.capacity_wait_alert_at = NULL,
         f.updated_at = NOW()
   WHERE s.id = ?
     AND f.capacity_wait_reason_code = 'review_capacity_wait'`

/**
 * Lembrete de protocolo enviado UMA vez na mesma sessão quando a 1ª resposta
 * declara confiança < 70 sem JUSTIFICATIVA_DA_CONFIANCA (V5/§4).
 */
export const REVIEW_JUSTIFICATIVA_LEMBRETE = [
  'LEMBRETE DE CONTRATO (V5): sua resposta declarou CONFIANÇA abaixo de 70 sem JUSTIFICATIVA_DA_CONFIANCA.',
  'Reenvie a resposta COMPLETA no mesmo contrato (mesmos marcadores, mesma ordem), mantendo VEREDITO e os blocos PERGUNTA_POR_CRITERIO, e preencha JUSTIFICATIVA_DA_CONFIANCA explicando a faixa escolhida.',
  'JUSTIFICATIVA_DA_CONFIANCA é obrigatória quando CONFIANÇA < 70.',
].join('\n')

/** Valores de flag aceitos como `true` (mesma semântica de `createGovernanceFlagResolver`). */
const FLAG_TRUE_VALUES: readonly string[] = ['1', 'true', 'on', 'yes', 'sim']

/**
 * Query da cadeia ANALYST — idêntica à montagem do analista em `src/start.ts`
 * (project_model_selection habilitado, exclusão de modelos em cooldown
 * (`until > NOW()`, com COLLATE explícito para o join das tabelas) e ordem
 * crescente de `ordem`). Slug e tipo entram parametrizados.
 */
const ANALYST_CHAIN_SQL = `SELECT selection.model, selection.provider FROM project_model_selection selection
   WHERE selection.project_slug = ? AND selection.tipo = ? AND selection.enabled = 1
     AND NOT EXISTS (
       SELECT 1 FROM motor_model_cooldown cooldown
        WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
          AND cooldown.until > NOW()
     )
   ORDER BY selection.ordem ASC`

// ---------------------------------------------------------------------------
// task-p2-1234/1979 — gate de capacidade de provider para revisões
// (spec specs/politica-capacidade-provider.md: quem conta a cota é quem
// executa; regra de ouro de 2026-12-07).
// ---------------------------------------------------------------------------

/** Motivo durável registrado quando o teto de espera de cota estoura (fail-open). */
export const REVIEW_CAPACITY_WAIT_REASON = 'review_capacity_wait'

/**
 * task-p2-1234/1981 (c): motivo durável quando a cadeia ANALYST não tem provider
 * derivável (`unresolved_provider`) e o pin também não deriva — a rodada fecha em
 * fail-open SEM dispatch às cegas com provider NULL (espelho do bloqueio durável
 * `provider_config_unresolved` do DEV, adaptado à semântica fail-open da revisão).
 */
export const REVIEW_PROVIDER_UNRESOLVED_REASON = 'review_provider_unresolved'

/** Teto de espera por cota antes do fail-open (spec: ~3–5 min; default 4 min). */
export const REVIEW_CAPACITY_WAIT_CEILING_MS = 4 * 60 * 1000
/** Intervalo de reavaliação da cadeia durante a espera (level-triggered). */
export const REVIEW_CAPACITY_RETRY_INTERVAL_MS = 15_000
/** TTL do lease de revisão; renovado a cada poll do `waitForResult`. */
export const REVIEW_LEASE_TTL_MS = 120_000

/** Par model+provider da cadeia ANALYST lido do banco (query com provider). */
export interface AnalystChainPair {
  model: string
  provider: string | null
}

/**
 * Porta opcional de conexão transacional do runner — habilita a seleção de
 * par por `selectProviderChainPair` (que consulta `motor_provider_limits`
 * FOR UPDATE). Ausente → SEM gate de capacidade e SEM lease (paridade com o
 * fluxo anterior): o wiring de produção injeta via `buildSubtaskReviewRunner`.
 */
export interface ReviewCapacityPort {
  connection(): Promise<PoolConnection>
}

/**
 * task-p2-1234/1980 — reordena a cadeia de pares colocando o par reservado na
 * cabeça (`orderChainFromReserved` sobre os nomes; a ordem relativa restante é
 * preservada como fallback de erro em cascata — mesma primitiva do DEV).
 * Reserva já na cabeça / fora da cadeia → mesma referência (no-op).
 */
function orderChainPairsFromReserved(chain: ProviderChainPair[], reservedModel: string): ProviderChainPair[] {
  const ordered = orderChainFromReserved(chain.map(pair => pair.model), reservedModel)
  if (ordered.length === chain.length && ordered[0] === chain[0]?.model) return chain
  const byModel = new Map(chain.map(pair => [pair.model, pair] as const))
  return ordered
    .map(model => byModel.get(model))
    .filter((pair): pair is ProviderChainPair => pair != null)
}

// ---------------------------------------------------------------------------
// Helpers de resultado mysql2 (tolerantes ao formato do fake pool de testes)
// ---------------------------------------------------------------------------

/** Extrai as linhas de um resultado no formato mysql2 (`[rows, fields]`) ou array direto. */
function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    const first = result[0]
    if (Array.isArray(first)) return first as Record<string, unknown>[]
    // Fake pools podem devolver as linhas diretamente como array.
    return result as Record<string, unknown>[]
  }
  return []
}

/** Extrai `affectedRows` de um resultado de UPDATE (mysql2 OkPacket). */
function affectedRowsOf(result: unknown): number {
  const first = Array.isArray(result) ? result[0] : result
  const value = Number((first as { affectedRows?: unknown } | null | undefined)?.affectedRows)
  return Number.isFinite(value) ? value : 0
}

/** Inteiro positivo a partir de env/config, com fallback (nunca 0/negativo/NaN). */
function positiveInt(raw: unknown, fallback: number): number {
  const value = Number(raw)
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export class SubtaskReviewRunner {
  private readonly consoleApi: ReviewConsoleApi
  private readonly db: ReviewDb
  private readonly attemptsPerModel: number
  private readonly timeoutMs: number
  private readonly pollIntervalMs: number
  private readonly maxLivenessExtensions: number
  private readonly maxContinuationNudges: number
  private readonly flagResolver: ((key: string) => boolean | Promise<boolean>) | null
  private readonly now: () => number
  private readonly emitEvent: ((input: ReviewEventInput) => unknown) | null
  private readonly capacityPort: ReviewCapacityPort | null
  private readonly capacityWaitCeilingMs: number
  private readonly capacityRetryIntervalMs: number
  private readonly reviewLeaseTtlMs: number

  constructor(consoleApi: ReviewConsoleApi, db: ReviewDb, config: SubtaskReviewRunnerConfig = {}) {
    this.consoleApi = consoleApi
    this.db = db
    this.attemptsPerModel = config.attemptsPerModel
      ?? positiveInt(process.env.MOTOR_REVIEW_ATTEMPTS_PER_MODEL, REVIEW_DEFAULT_ATTEMPTS_PER_MODEL)
    this.timeoutMs = config.timeoutMs ?? positiveInt(process.env.MOTOR_REVIEW_TIMEOUT_MS, 10 * 60 * 1000)
    this.pollIntervalMs = config.pollIntervalMs ?? positiveInt(process.env.MOTOR_REVIEW_POLL_INTERVAL_MS, 3_000)
    this.maxLivenessExtensions = Math.max(0, Math.floor(config.maxLivenessExtensions ?? 2))
    this.maxContinuationNudges = Math.max(0, Math.floor(config.maxContinuationNudges ?? 2))
    this.flagResolver = config.flagResolver ?? null
    this.now = config.now ?? (() => Date.now())
    this.emitEvent = config.emitEvent ?? null
    this.capacityPort = config.capacityPort ?? null
    // task-p2-1234/1981 (a): teto da espera configurável por ambiente
    // (`MOTOR_REVIEW_CAPACITY_WAIT_MAX_MS`, em ms); config explícita tem
    // precedência; valor inválido/ausente cai no default (4 min, spec 3–5).
    this.capacityWaitCeilingMs = positiveInt(
      config.capacityWaitCeilingMs ?? process.env.MOTOR_REVIEW_CAPACITY_WAIT_MAX_MS,
      REVIEW_CAPACITY_WAIT_CEILING_MS,
    )
    this.capacityRetryIntervalMs = positiveInt(config.capacityRetryIntervalMs, REVIEW_CAPACITY_RETRY_INTERVAL_MS)
    this.reviewLeaseTtlMs = positiveInt(config.reviewLeaseTtlMs, REVIEW_LEASE_TTL_MS)
  }

  /**
   * Coleta uma opinião de revisão percorrendo a cadeia ANALYST do projeto.
   *
   * - Por modelo: até `attemptsPerModel` tentativas (sessão nova por tentativa);
   *   erro de transporte, sessão falha ou resposta sem VEREDITO válido consomem
   *   tentativa (erros transitórios 502/503/504 do polling NÃO consomem).
   * - Modelo esgotado → cooldown de 10 min (padrão start.ts) e próximo da cadeia.
   * - Cadeia vazia/esgotada ou falha de infraestrutura → `verdict:'unavailable'`
   *   explícito (nunca aprovação silenciosa — D2/gate).
   * - task-p2-1234/1979: com `capacityPort` configurado, cada sessão passa pelo
   *   gate de capacidade (`selectProviderChainPair` phase='review') e roda com
   *   lease `phase='review'` em `motor_active_executions` (register/heartbeat/
   *   release). Sem cota: espera com teto reavaliando a cadeia inteira
   *   (level-triggered); teto estourado → FAIL-OPEN com motivo durável
   *   `review_capacity_wait` — revisão nunca bloqueia entrega (preserva D2).
   *   task-p2-1234/1982: o mesmo gate também avalia a VAGA DO PROJETO
   *   (`motor.max_workers_per_project`): a sessão revisora conta na capacidade
   *   do projeto (reservas ativas = subtarefas running/delivered/verifying do
   *   projeto, excluída a revisada, + leases phase='review' vivos) — sem vaga,
   *   a espera com teto segue o mesmo caminho e o fail-open é o motivo durável
   *   `review_capacity_wait`. Sem flags ligadas o callback de revisão nem é
   *   construído (`isSubtaskReviewEnabled`), logo nenhuma reserva/contagem.
   *   Sem `capacityPort` (legado/testes): paridade byte a byte com o fluxo
   *   anterior — nenhum lease, nenhum gate.
   */
  async collectOpinion(input: CollectOpinionInput): Promise<ReviewOpinionOutcome> {
    let pairs: AnalystChainPair[]
    try {
      pairs = await this.loadAnalystChain(input.projectSlug)
    } catch (error) {
      // Sem cadeia legível não há como revisar: indisponibilidade explícita.
      return this.unavailableOutcome([], 0, asError(error))
    }
    let models: string[] = pairs.map(pair => pair.model)
    if (models.length === 0) {
      return this.unavailableOutcome([], 0, new Error('Cadeia ANALYST vazia ou integralmente em cooldown'))
    }

    // ST3: 2ª opinião pinada em um modelo — restrição comparada pela forma
    // canônica do projeto (o resolvedor V6 recebe entradas normalizadas).
    const fullChain = models
    if (input.restrictToModel) {
      const target = normalizeModelName(input.restrictToModel)
      models = models.filter(model => normalizeModelName(model) === target)
      pairs = pairs.filter(pair => normalizeModelName(pair.model) === target)
      if (models.length === 0) {
        return this.unavailableOutcome(
          [],
          0,
          new Error(`Modelo restringido fora da cadeia ANALYST ativa (cooldown/removido?): ${input.restrictToModel}`),
        )
      }
    }

    // task-p2-1234/1979 — gate de capacidade de provider (somente com porta).
    // Sem `capacityPort` o fluxo é idêntico ao anterior: nenhum lease, nenhum
    // gate, nenhum campo novo no outcome.
    const gateActive = this.capacityPort != null
    let chainPairs: ProviderChainPair[] = pairs.map(pair => ({
      model: pair.model,
      provider: pair.provider,
      inCooldown: false, // a query ANALYST já exclui cooldown (NOT EXISTS until > NOW())
    }))

    const modelsTried: string[] = []
    let attemptsMade = 0
    let lastError: Error | undefined
    let lastParsed: ParsedVerdict | null = null
    // task-p2-1234/1980: par efetivo da última sessão de revisão do gate —
    // propagado ao outcome indisponível de cadeia esgotada (auditoria).
    let lastReserved: { model: string; provider: string | null } | null = null

    for (const model of models) {
      modelsTried.push(model)
      // Modelos efetivamente executados na tentativa (gate mode): o par
      // selecionado pode mudar entre tentativas; o cooldown final alcança
      // apenas quem realmente rodou e falhou.
      const gatedModelsRun = new Set<string>()
      for (let attempt = 1; attempt <= this.attemptsPerModel; attempt++) {
        attemptsMade++
        // --- gate + lease por tentativa (somente com capacityPort) -----------
        let opinionResult: ReviewOpinionOutcome | null = null
        if (gateActive) {
          const waited = await this.acquireReviewCapacity(chainPairs, input)
          if (waited.kind === 'exhausted') {
            // FAIL-OPEN (D2): revisão nunca bloqueia entrega — motivo durável
            // e rodada segue sem opinião (unavailable, jamais aprovação).
            return {
              ...this.unavailableOutcome(modelsTried, attemptsMade, new Error(REVIEW_CAPACITY_WAIT_REASON)),
              chain: fullChain,
              capacityWaitReason: REVIEW_CAPACITY_WAIT_REASON,
              capacityWaitScope: waited.scope ?? 'provider',
              reservedModel: null,
              reservedProvider: waited.provider ?? null,
            }
          }
          // task-p2-1234/1981 (c): `unresolved_provider` sem provider derivável
          // (nem da linha da cadeia, nem do pin `restrictToModel`) → FAIL-OPEN com
          // motivo durável próprio: nenhuma sessão é despachada às cegas com
          // provider NULL. Derivável (ex.: pin com prefixo org/) → paridade com a
          // subtarefa 2: sessão roda com lease no par derivado.
          if (waited.unresolved) {
            const derivable = derivePairProvider(pairs.find(pair => pair.model === model) ?? { model })
              || (input.restrictToModel ? providerFromModel(input.restrictToModel) : null)
            if (!derivable) {
              return {
                ...this.unavailableOutcome(modelsTried, attemptsMade, new Error(REVIEW_PROVIDER_UNRESOLVED_REASON)),
                chain: fullChain,
                capacityWaitReason: REVIEW_PROVIDER_UNRESOLVED_REASON,
                reservedModel: null,
                reservedProvider: null,
              }
            }
          }
          // Regra de ouro (2026-12-07): quem conta a cota é quem executa — a
          // sessão roda com o PAR EXATO decidido por `selectProviderChainPair`
          // (lease e console usam model/provider do mesmo par). Sem par decidido
          // (defer_chain/unresolved_provider) não há provider a reservar:
          // paridade com o modelo da cadeia e nenhum lease (fail-open D2).
          const sessionModel = waited.model !== '' ? waited.model : model
          if (sessionModel !== model && !modelsTried.includes(sessionModel)) modelsTried.push(sessionModel)
          gatedModelsRun.add(sessionModel)
          // task-p2-1234/1980 (b): o par reservado encabeça a cadeia das
          // seleções seguintes (ordem relativa preservada no fallback de erro
          // em cascata — `orderChainFromReserved`, mesma primitiva do DEV).
          if (waited.model !== '') chainPairs = orderChainPairsFromReserved(chainPairs, waited.model)
          // task-p2-1234/1980 (a)+(c): par efetivo = selecionado pelo gate ou,
          // na ausência de seleção, derivável do modelo da sessão (coluna
          // `provider` do par, prefixo `org/model` e — com `restrictToModel` —
          // o prefixo do modelo pinado). É esse par que vira lease E payload.
          const reservedProvider = waited.provider
            || derivePairProvider(pairs.find(pair => pair.model === sessionModel) ?? { model: sessionModel })
            || (input.restrictToModel ? providerFromModel(input.restrictToModel) : null)
            || null
          const reservedPair = { model: sessionModel, provider: reservedProvider }
          lastReserved = reservedPair
          const leaseExecutionId = `review-${input.subtaskId}-r${input.round}-a${attempt}`
          try {
            await this.withReviewLease(leaseExecutionId, input, reservedPair.model, reservedPair.provider, async () => {
              const { parsed, session } = await this.tryOpinion(input, sessionModel, attempt, reservedPair)
              if (parsed.verdict === 'unavailable') {
                // Resposta sem VEREDITO válido no contrato: tentativa perdida, não
                // opinião. Regra de segurança do parser V1 — nunca interpretar
                // ambiguidade como aprovação.
                lastParsed = parsed
                lastError = new Error(`Resposta do revisor (${sessionModel}) sem VEREDITO válido dentro do contrato`)
                return
              }
              opinionResult = {
                available: true,
                verdict: parsed.verdict,
                confidence: parsed.confidence,
                // Coluna/identificador de modelo sempre pela forma canônica do projeto.
                model: normalizeModelName(sessionModel),
                parsed,
                attemptsMade,
                modelsTried,
                session,
                chain: fullChain,
                reservedModel: normalizeModelName(sessionModel),
                reservedProvider,
              }
            })
          } catch (error) {
            lastError = asError(error)
            if (lastError instanceof ReviewSessionStillActiveError) {
              const activeOutcome: ReviewOpinionOutcome = {
                ...this.unavailableOutcome(modelsTried, attemptsMade, lastError, lastParsed),
                chain: fullChain,
              }
              if (lastReserved) {
                activeOutcome.reservedModel = normalizeModelName(lastReserved.model)
                activeOutcome.reservedProvider = lastReserved.provider
              }
              return activeOutcome
            }
          } finally {
            await this.releaseReviewLeaseQuiet(leaseExecutionId)
          }
          if (opinionResult) return opinionResult
          continue
        }
        // --- fluxo legado (sem capacityPort): paridade byte a byte ------------
        try {
          const { parsed, session } = await this.tryOpinion(input, model, attempt)
          if (parsed.verdict === 'unavailable') {
            // Resposta sem VEREDITO válido no contrato: tentativa perdida, não
            // opinião. Regra de segurança do parser V1 — nunca interpretar
            // ambiguidade como aprovação.
            lastParsed = parsed
            lastError = new Error(`Resposta do revisor (${model}) sem VEREDITO válido dentro do contrato`)
            continue
          }
          return {
            available: true,
            verdict: parsed.verdict,
            confidence: parsed.confidence,
            // Coluna/identificador de modelo sempre pela forma canônica do projeto.
            model: normalizeModelName(model),
            parsed,
            attemptsMade,
            modelsTried,
            session,
            chain: fullChain,
          }
        } catch (error) {
          lastError = asError(error)
          if (lastError instanceof ReviewSessionStillActiveError) {
            return {
              ...this.unavailableOutcome(modelsTried, attemptsMade, lastError, lastParsed),
              chain: fullChain,
            }
          }
        }
      }
      // Modelo esgotou as tentativas: cooldown 10 min (padrão start.ts:343) e segue.
      // Gate mode: o cooldown pertence aos modelos que REALMENTE rodaram nesta
      // iteração (o par selecionado pelo gate pode ser outro da cadeia iterada).
      if (gateActive) {
        for (const runModel of gatedModelsRun) {
          await this.recordModelCooldown(runModel, lastError ?? new Error('Tentativas esgotadas'))
        }
      } else {
        await this.recordModelCooldown(model, lastError ?? new Error('Tentativas esgotadas'))
      }
    }

    const exhausted: ReviewOpinionOutcome = {
      ...this.unavailableOutcome(modelsTried, attemptsMade, lastError, lastParsed),
      chain: fullChain,
    }
    // task-p2-1234/1980 (a): com gate ativo, o resultado interno que chega ao
    // wiring também carrega o par efetivo da última sessão revisora (auditoria
    // "quem contou a cota"); fluxo legado permanece sem campos novos (paridade).
    if (gateActive && lastReserved) {
      exhausted.reservedModel = normalizeModelName(lastReserved.model)
      exhausted.reservedProvider = lastReserved.provider
    }
    return exhausted
  }

  // -------------------------------------------------------------------------
  // Etapas internas
  // -------------------------------------------------------------------------

  private unavailableOutcome(
    modelsTried: string[],
    attemptsMade: number,
    lastError: Error | undefined,
    lastParsed: ParsedVerdict | null = null,
  ): ReviewOpinionOutcome {
    return {
      available: false,
      verdict: 'unavailable',
      confidence: null,
      model: null,
      parsed: lastParsed,
      attemptsMade,
      modelsTried,
      ...(lastError ? { error: lastError.message } : {}),
    }
  }

  /**
   * Lê a cadeia ANALYST do projeto (query do analista em ordem) com o provider
   * de cada par. task-p2-1234/1979: `SELECT selection.model, selection.provider`
   * — o provider é o MESMO domínio de `project_model_selection` que alimenta o
   * gate DEV (`selectProviderChainPair`); `NULL` → deriva do prefixo
   * `org/model` dentro da seleção (regra de ouro da spec).
   */
  private async loadAnalystChain(projectSlug: string): Promise<AnalystChainPair[]> {
    const result = await this.db.query(ANALYST_CHAIN_SQL, [projectSlug, REVIEW_MODEL_TIPO])
    return rowsOf(result)
      .map(row => ({
        model: String(row?.model ?? '').trim(),
        provider: String(row?.provider ?? '').trim() || null,
      }))
      .filter(pair => pair.model !== '')
  }

  /**
   * task-p2-1234/1979 — seleção de par para a revisão (gate).
   *
   * Percorre a cadeia com `selectProviderChainPair` phase='review' (mesma
   * primitiva do claim e do avanço sequencial): cota livre → `selected` com o
   * par efetivo; saturado → espera com teto reavaliando a cadeia INTEIRA
   * (level-triggered; o wake de liberação é responsabilidade do reconciliador —
   * aqui a retomada periódica cobre a morte do publicador, regra de 2026-12-04);
   * teto estourado → `exhausted` (fail-open com motivo durável, nunca bloqueia).
   *
   * task-p2-1234/1982 — vaga do projeto no MESMO loop: cada iteração reavalia
   * primeiro `reviewProjectCapacityDecision` (reservas ativas do projeto passam
   * a incluir os leases phase='review' vivos — spec politica-capacidade-
   * provider.md + regra de ouro 2026-12-07: a sessão revisora conta contra
   * `motor.max_workers_per_project` em vez de exceder a vaga). Sem vaga → mesma
   * espera com teto (level-triggered); teto estourado → `exhausted` com scope
   * 'project' → fail-open `review_capacity_wait`. Erro de leitura do teto NÃO é
   * "sem vaga": fail-open D2 (a revisão segue pelo gate de provider).
   *
   * `defer_chain`/`unresolved_provider`: nada despacha por provider — a sessão
   * roda sem lease/gate (paridade com o fluxo anterior; a cadeia ANALYST não
   * tem a semântica de bloqueio durável do DEV — revisão é fail-open por D2).
   */
  private async acquireReviewCapacity(
    chain: ProviderChainPair[],
    input: CollectOpinionInput,
  ): Promise<
    | { kind: 'selected'; model: string; provider: string; unresolved?: boolean }
    | { kind: 'exhausted'; provider: string | null; scope?: 'provider' | 'project' }
  > {
    const deadline = this.now() + this.capacityWaitCeilingMs
    let saturatedProvider: string | null = null
    let projectSlotLogged = false
    for (;;) {
      // (task-p2-1234/1982) vaga do projeto ANTES da disputa de provider: sem
      // slot, esperar cota de provider seria inútil — a reavaliação seguinte
      // cobre tanto a liberação da vaga quanto a do provider.
      const projectSlot = await this.reviewProjectSlot(input)
      if (projectSlot && !projectSlot.available) {
        if (!projectSlotLogged) {
          projectSlotLogged = true
          console.warn(JSON.stringify({
            event: 'review_project_slot_wait', phase: 'review',
            subtaskId: String(input.subtaskId), projectSlug: input.projectSlug,
            limit: projectSlot.limit,
            activeSubtasks: projectSlot.activeSubtasks,
            activeReviews: projectSlot.activeReviews,
          }))
        }
        if (this.now() >= deadline) {
          console.warn(JSON.stringify({
            event: 'review_capacity_fail_open', phase: 'review', scope: 'project',
            reason: REVIEW_CAPACITY_WAIT_REASON,
            subtaskId: String(input.subtaskId), projectSlug: input.projectSlug,
          }))
          return { kind: 'exhausted', provider: saturatedProvider, scope: 'project' }
        }
        await sleep(Math.min(this.capacityRetryIntervalMs, Math.max(0, deadline - this.now())))
        continue
      }
      const selection = await this.reviewChainSelection(chain)
      if (selection.kind === 'selected') return { kind: 'selected', model: selection.model, provider: selection.provider }
      if (selection.kind === 'provider_limit') saturatedProvider = selection.provider
      // task-p2-1234/1981 (c): `unresolved_provider` = pares SEM provider
      // derivável (não há cota em disputa — esperar seria inútil). A decisão é do
      // chamador: fail-open com motivo durável quando também não há par
      // derivável (pin/prefixo); NUNCA dispatch às cegas com provider NULL.
      if (selection.kind === 'unresolved_provider') {
        return { kind: 'selected', model: '', provider: '', unresolved: true }
      }
      // (d) `defer_chain` (cooldown/cadeia vazia/sem porta/falha de infra):
      // mantém o comportamento atual — roda sem lease (fail-open D2).
      if (selection.kind !== 'provider_limit') return { kind: 'selected', model: '', provider: '' }
      if (this.now() >= deadline) {
        return { kind: 'exhausted', provider: saturatedProvider }
      }
      await sleep(Math.min(this.capacityRetryIntervalMs, Math.max(0, deadline - this.now())))
    }
  }

  /**
   * task-p2-1234/1982 — leitura da vaga do projeto para a sessão revisora
   * (helper da subtarefa 1 estendido: `reviewProjectCapacityDecision`). Falha
   * de infraestrutura → `null` (fail-open D2: contagem indecifrável nunca
   * bloqueia revisão nem entrega — o gate de provider segue valendo).
   */
  private async reviewProjectSlot(input: CollectOpinionInput): Promise<ReviewProjectCapacityDecision | null> {
    try {
      return await reviewProjectCapacityDecision(this.db, {
        projectSlug: input.projectSlug,
        subtaskId: input.subtaskId,
      })
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'review_project_slot_gate_unavailable',
        phase: 'review',
        subtaskId: String(input.subtaskId),
        projectSlug: input.projectSlug,
        error: error instanceof Error ? error.message : String(error),
      }))
      return null
    }
  }

  /**
   * Seleção de par numa conexão curta (FOR UPDATE em `motor_provider_limits`
   * vale até o commit — o gate de revisão não mantém transação aberta enquanto
   * a sessão roda; a contagem usa os leases gravados, não a transação).
   * Falha de infraestrutura → `defer_chain` (fail-open: nunca bloqueia a revisão).
   */
  private async reviewChainSelection(chain: ProviderChainPair[]): Promise<ProviderChainSelection> {
    if (!this.capacityPort) return { kind: 'defer_chain' }
    let connection: PoolConnection | null = null
    try {
      connection = await this.capacityPort.connection()
      return await selectProviderChainPair(connection, chain, 'review')
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'review_capacity_gate_unavailable',
        phase: 'review',
        error: error instanceof Error ? error.message : String(error),
      }))
      return { kind: 'defer_chain' }
    } finally {
      try { connection?.release() } catch { /* best-effort */ }
    }
  }

  /**
   * Executa `run` sob lease de revisão em `motor_active_executions` phase
   * ='review': registra o par selecionado (model/provider), renova o TTL por
   * heartbeat enquanto a sessão roda (intervalo TTL/3 — mesmo padrão do lease
   * DEV; sessões longas não expiram no meio) e o chamador libera no fim
   * (sucesso, falha, timeout ou indisponibilidade). Falha de lease NÃO derruba
   * a sessão (fail-open D2 — registrado em warning).
   */
  private async withReviewLease(
    executionId: string,
    input: CollectOpinionInput,
    model: string,
    provider: string | null,
    run: () => Promise<void>,
  ): Promise<void> {
    // Sem par decidido pelo gate (defer_chain/unresolved_provider): a sessão roda
    // SEM lease. Gravar phase='review' com provider/model vazios criaria uma
    // linha fantasma que ninguém conta (o contador usa provider=?) — exatamente a
    // violação "contagem por uma porta, uso por outra" que a regra de 2026-12-07
    // proíbe. O chamador ainda chama release (DELETE afetaria 0 linhas).
    if (!model || !provider) {
      await run()
      return
    }
    try {
      await registerReviewLease(this.db, {
        executionId,
        subtaskId: input.subtaskId,
        ttlMs: this.reviewLeaseTtlMs,
        model,
        provider,
      })
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'review_lease_register_failed',
        phase: 'review',
        executionId,
        subtaskId: String(input.subtaskId),
        error: error instanceof Error ? error.message : String(error),
      }))
    }
    // Heartbeat: renova heartbeat_at/expires_at periodicamente enquanto a
    // sessão roda (padrão do lease DEV em SubtaskExecutionConsumer — TTL/3).
    const heartbeat = setInterval(() => {
      heartbeatReviewLease(this.db, executionId, this.reviewLeaseTtlMs, model, provider).catch(error => {
        console.warn('[SubtaskReviewRunner] falha ao renovar lease de revisão:', executionId, error instanceof Error ? error.message : String(error))
      })
    }, Math.max(1000, Math.floor(this.reviewLeaseTtlMs / 3)))
    heartbeat.unref?.()
    try {
      await run()
    } finally {
      clearInterval(heartbeat)
    }
  }

  /** Liberação best-effort do lease (falha de DELETE nunca derruba a rodada). */
  private async releaseReviewLeaseQuiet(executionId: string | null): Promise<void> {
    if (!executionId) return
    try {
      await releaseReviewLease(this.db, executionId)
    } catch (error) {
      console.warn('[SubtaskReviewRunner] falha ao liberar lease de revisão:', executionId, error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Uma tentativa: sessão nova → envia o prompt → aguarda → parseia (V1).
   *
   * task-p2-1234/1980 (a): o payload da sessão carrega `reservedModel`/
   * `reservedProvider` — o MESMO par gravado no lease `phase='review'` (ou,
   * sem lease, o par derivado do modelo em execução). Sem `reserved` explícito
   * (fluxo legado), deriva do prefixo `org/model` do modelo da cadeia.
   *
   * Varredura do Bug B (tarefa fix-analyst-reserva-pre-claim, subtarefa 2):
   * este `providerFromModel` permanece POR DESIGN — é apenas o último recurso
   * quando o chamador não passa `reserved`. No caminho normal o par vem de
   * `derivePairProvider` sobre a linha da cadeia (`ANALYST_CHAIN_SQL` já
   * seleciona `provider`), então modelos de nome puro (`qwen4-35b-a3b-cpu`)
   * chegam com provider da coluna. O prefixo só resolve `org/model`.
   */
  private async tryOpinion(
    input: CollectOpinionInput,
    model: string,
    attempt: number,
    reserved?: { model: string; provider: string | null },
  ): Promise<{ parsed: ParsedVerdict; session: ReviewConsoleSession }> {
    const session = await this.consoleApi.createSession({
      // Padrão da session key do analista (`analysis-{model}-{taskId}`), com a
      // rodada de revisão como sufixo para não colidir entre rodadas.
      key: `review-${model}-${input.subtaskId}-r${input.round}`,
      agentId: input.agentId,
      model,
      metadata: {
        subtaskId: input.subtaskId,
        round: input.round,
        phase: 'review',
        attempt,
        reservedModel: reserved?.model ?? model,
        reservedProvider: reserved?.provider ?? providerFromModel(model) ?? null,
      },
    })
    await this.consoleApi.sendMessage({ session, message: input.prompt })
    const text = await this.waitForResult(session, input.subtaskId)
    // FUNÇÃO PURA (T2): nunca lança; texto malformado vira verdict 'unavailable'.
    return { parsed: parseReviewVerdict(text), session }
  }

  /**
   * Polling de status tolerante a oscilação do Console/Gateway — espelha
   * `ConsoleAnalystRunner.waitForResult`: HTTP 502/503/504 e resets contam como
   * erro consecutivo e só matam a tentativa após `TRANSIENT_POLL_ERROR_LIMIT`;
   * qualquer status bem-sucedido zera o contador.
   */
  private async waitForResult(session: ReviewConsoleSession, subtaskId: string | number): Promise<string> {
    let deadline = Date.now() + this.timeoutMs
    let transientPollErrors = 0
    let lastFingerprint: string | undefined
    let progressCount = 0
    let lastProgressAt = Date.now()
    let livenessExtensions = 0
    let continuationNudges = 0
    while (true) {
      while (Date.now() < deadline) {
        let status: ReviewConsoleSessionStatus
        try {
          status = await this.consoleApi.getSessionStatus(session)
          transientPollErrors = 0
        } catch (error) {
          if (!isTransientConsoleError(asError(error)) || ++transientPollErrors > TRANSIENT_POLL_ERROR_LIMIT) throw error
          await sleep(this.pollIntervalMs)
          continue
        }
        if (status.isFailed) {
          if (status.laneBusy === true) {
            await sleep(this.pollIntervalMs)
            continue
          }
          if (
            isBudgetFailureSignature(classifyFailureSignature({ text: status.error }))
            && continuationNudges < this.maxContinuationNudges
          ) {
            continuationNudges++
            await this.consoleApi.sendMessage({
              session,
              message: 'Você ainda não terminou a revisão anterior. Por favor, continue nesta mesma sessão de onde parou e envie o veredito completo.',
            })
            deadline = Date.now() + this.timeoutMs
            continue
          }
          throw new Error(status.error ?? `Sessão de revisão falhou (subtarefa ${subtaskId})`)
        }
        if (status.isComplete) {
          if (!status.lastResponse) throw new Error('Sessão de revisão concluiu sem resposta')
          return status.lastResponse
        }
        if (status.activity?.fingerprint !== undefined && status.activity.fingerprint !== lastFingerprint) {
          if (lastFingerprint !== undefined) progressCount++
          lastFingerprint = status.activity.fingerprint
          lastProgressAt = Date.now()
        }
        await sleep(this.pollIntervalMs)
      }
      // Sonda final de vivacidade antes de declarar timeout (bloqueio 5441).
      let final: ReviewConsoleSessionStatus
      try {
        final = await this.consoleApi.getSessionStatus(session)
      } catch {
        throw new Error(`Timeout aguardando revisão da subtarefa ${subtaskId} (sessão ${session.sessionKey})`)
      }
      if (final.isComplete && final.lastResponse) {
        return final.lastResponse
      }
      if (final.isFailed && final.laneBusy !== true) {
        if (
          isBudgetFailureSignature(classifyFailureSignature({ text: final.error }))
          && continuationNudges < this.maxContinuationNudges
        ) {
          continuationNudges++
          await this.consoleApi.sendMessage({
            session,
            message: 'Você ainda não terminou a revisão anterior. Por favor, continue nesta mesma sessão de onde parou e envie o veredito completo.',
          })
          deadline = Date.now() + this.timeoutMs
          continue
        }
        throw new Error(final.error ?? `Sessão de revisão falhou (subtarefa ${subtaskId})`)
      }
      const progressedNow =
        final.activity?.fingerprint !== undefined && final.activity.fingerprint !== lastFingerprint
      const recentWindowMs = Math.min(120_000, Math.max(this.pollIntervalMs * 3, Math.floor(this.timeoutMs / 2)))
      const hadRecentProgress = progressCount > 0 && (Date.now() - lastProgressAt) <= recentWindowMs
      if (final.laneBusy === true || progressedNow || hadRecentProgress) {
        if (final.activity?.fingerprint !== undefined) {
          lastFingerprint = final.activity.fingerprint
          lastProgressAt = Date.now()
        }
        if (livenessExtensions < this.maxLivenessExtensions) {
          livenessExtensions++
          deadline = Date.now() + this.timeoutMs
          continue
        }
        throw new ReviewSessionStillActiveError(
          `Sessão de revisão ainda ativa após ${this.maxLivenessExtensions} extensões (subtarefa ${subtaskId}, sessão ${session.sessionKey})`,
        )
      }
      if (continuationNudges < this.maxContinuationNudges) {
        continuationNudges++
        await this.consoleApi.sendMessage({
          session,
          message: 'Você ainda não terminou a revisão anterior. Por favor, continue nesta mesma sessão de onde parou e envie o veredito completo.',
        })
        deadline = Date.now() + this.timeoutMs
        continue
      }
      throw new Error(`Timeout aguardando revisão da subtarefa ${subtaskId} (sessão ${session.sessionKey})`)
    }
  }

  /**
   * Cooldown de 10 min no padrão `src/start.ts` (modelFailureRecorder): UPDATE
   * do cooldown vivo do modelo; sem linha afetada, INSERT. O nome gravado na
   * coluna `model` passa pelo normalizador do projeto (T1).
   */
  private async recordModelCooldown(model: string, error: Error): Promise<void> {
    const storedModel = normalizeModelName(model)
    const reason = error.message.slice(0, 100)
    try {
      const updateResult = await this.db.query(
        `UPDATE motor_model_cooldown
            SET until = DATE_ADD(NOW(), INTERVAL 10 MINUTE), reason = ?,
                occurrences = occurrences + 1, updated_at = NOW()
          WHERE model = ? AND until > NOW()`,
        [reason, storedModel],
      )
      if (affectedRowsOf(updateResult) === 0) {
        await this.db.query(
          `INSERT INTO motor_model_cooldown (model, reason, until, occurrences, created_at, updated_at)
           VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), 1, NOW(), NOW())`,
          [storedModel, reason],
        )
      }
    } catch {
      // Falha ao registrar cooldown não pode derrubar a coleta da opinião
      // (fail-open de infraestrutura): a cadeia continua e o resultado final
      // continua explícito.
    }
  }

  // -------------------------------------------------------------------------
  // ST3 — rodada de revisão (V6): checks V2/V3/V4 + resolveReviewRound (T5)
  // + 2ª opinião gated por flag + enforcement do protocolo <70.
  //
  // O resolvedor (T5) é a ÚNICA política de desempate/limiar: o runner coleta
  // opiniões, calcula os checks alimentadores e repassa; nunca decide veredito.
  // -------------------------------------------------------------------------

  /**
   * Executa uma rodada de revisão completa:
   * 1. 1ª opinião via cadeia ANALYST (`collectOpinion`, ST2) com duração medida.
   * 2. Enforcement V5 (<70 sem JUSTIFICATIVA_DA_CONFIANCA → UM lembrete na
   *    MESMA sessão; persistindo a ausência → warning `justificativa_ausente`,
   *    a opinião vale — D1: registra, nunca bloqueia só por isso).
   * 3. Checks V2 (`checkReviewCitations`), V3 (`checkCriterionCoverage`) e
   *    V4 (`checkEffortSize`, duração da própria sessão + linhas do diff ou
   *    caracteres do relatório) sobre a opinião.
   * 4. `resolveReviewRound` (T5) com chain `{model, enabled}` normalizada,
   *    threshold `MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE || 60`, materialOriginal
   *    e pontosDeIncerteza.
   * 5. `second_opinion.required` → flag `MOTOR_REVIEW_SECOND_OPINION_ENABLED`
   *    via flagResolver injetável; habilitada → 2ª opinião do `next_model` com
   *    `buildSecondOpinionPrompt` e re-resolução (teto: 2 opiniões); negada por
   *    flag/infra → re-resolve com `secondOpinionBlocked:true` (warning
   *    `second_opinion_unavailable`, vale a 1ª — regra 7 do T5).
   */
  async runReviewRound(input: RunReviewRoundInput): Promise<ReviewRoundOutcome> {
    const threshold = positiveInt(
      input.threshold ?? process.env.MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE,
      REVIEW_ROUND_DEFAULT_THRESHOLD,
    )
    const materialKind: ReviewMaterialKind = input.materialKind === 'relatorio' ? 'relatorio' : 'diff'
    const runnerWarnings: string[] = []
    let remindersSent = 0

    const pushRunnerWarning = (warning: string): void => {
      if (!runnerWarnings.includes(warning)) runnerWarnings.push(warning)
    }

    // 1) Primeira opinião (com a duração medida da própria sessão revisora — V4).
    const startedFirst = this.now()
    let first = await this.collectOpinion(this.toCollectInput(input))
    const firstDurationMs = this.elapsedSince(startedFirst)

    // 2) Enforcement <70 na 1ª opinião (um lembrete, mesma sessão).
    const enforcedFirst = await this.enforceJustification(first, input.subtaskId)
    first = enforcedFirst.opinion
    if (enforcedFirst.reminded) remindersSent += 1
    if (enforcedFirst.justificationMissing) pushRunnerWarning(REVIEW_JUSTIFICATIVA_AUSENTE_WARNING)
    // task-p2-1234/1981 (b): o motivo durável da espera de capacidade vira
    // warning da rodada — chega persistido em motor_subtask_reviews.warnings,
    // no motor_operation_log (result.warnings) e no payload do evento §6.
    if (first.capacityWaitReason) pushRunnerWarning(first.capacityWaitReason)

    // Chain V6: modelos enabled da cadeia ANALYST (a query já exclui cooldown),
    // na forma canônica do projeto — mesma identidade usada pelo emissor.
    const chain = this.buildChainEntries(first.chain ?? [])
    const roundBase = {
      chain,
      threshold,
      materialOriginal: typeof input.material === 'string' ? input.material : '',
      pontosDeIncerteza: [...(input.pontosDeIncerteza ?? [])],
    }

    const firstOpinion = this.buildResolverOpinion(first, input, materialKind, firstDurationMs)
    if (!first.available || !firstOpinion) {
      // Cadeia esgotada/infra: rodada vazia no T5 → `unavailable` explícito
      // (nunca aprovação silenciosa — D2). Nenhuma 2ª opinião é tentada.
      const resolution = resolveReviewRound({ ...roundBase, opinions: [] })
      return {
        resolution,
        firstOpinion: first,
        secondOpinion: null,
        runnerWarnings,
        warnings: [...resolution.warnings, ...runnerWarnings],
        remindersSent,
      }
    }

    // 3/4) Resolução com a 1ª opinião (checks V2/V3/V4 anexados).
    let resolution = resolveReviewRound({ ...roundBase, opinions: [firstOpinion] })
    let second: ReviewOpinionOutcome | null = null

    // 5) 2ª opinião requisitada pelo T5 — gated por flag; teto de 2 opiniões.
    const request = resolution.second_opinion
    if (request?.required && request.next_model) {
      const allowed = await this.isSecondOpinionEnabled()
      if (!allowed) {
        // Flag desligada/ilegível → regra 7 do T5: vale a 1ª + warning.
        resolution = resolveReviewRound({ ...roundBase, opinions: [firstOpinion], secondOpinionBlocked: true })
      } else {
        const secondPrompt = buildSecondOpinionPrompt(
          this.mapSecondOpinionContext(request, input, materialKind, resolution, runnerWarnings),
        )
        const startedSecond = this.now()
        second = await this.collectOpinion({
          ...this.toCollectInput(input),
          prompt: secondPrompt,
          restrictToModel: request.next_model,
        })
        const secondDurationMs = this.elapsedSince(startedSecond)

        const enforcedSecond = await this.enforceJustification(second, input.subtaskId)
        second = enforcedSecond.opinion
        if (enforcedSecond.reminded) remindersSent += 1
        if (enforcedSecond.justificationMissing) pushRunnerWarning(REVIEW_JUSTIFICATIVA_AUSENTE_WARNING)
        // task-p2-1234/1981 (b): idem para a 2ª opinião (falha de capacidade na
        // coleta da 2ª também deixa evidência durável na rodada, sem bloquear).
        if (second.capacityWaitReason) pushRunnerWarning(second.capacityWaitReason)

        const secondOpinion = this.buildResolverOpinion(second, input, materialKind, secondDurationMs)
        if (secondOpinion) {
          // Re-resolve com as 2 opiniões (T5: maior efetiva; empate → 1ª; teto).
          resolution = resolveReviewRound({ ...roundBase, opinions: [firstOpinion, secondOpinion] })
        } else {
          // Infra falhou no 2º modelo → regra 7: vale a 1ª + warning.
          resolution = resolveReviewRound({ ...roundBase, opinions: [firstOpinion], secondOpinionBlocked: true })
        }
      }
    }

    return {
      resolution,
      firstOpinion: first,
      secondOpinion: second,
      runnerWarnings,
      warnings: [...resolution.warnings, ...runnerWarnings],
      remindersSent,
    }
  }

  // -------------------------------------------------------------------------
  // Helpers da rodada
  // -------------------------------------------------------------------------

  private toCollectInput(input: RunReviewRoundInput): CollectOpinionInput {
    return {
      projectSlug: input.projectSlug,
      agentId: input.agentId,
      subtaskId: input.subtaskId,
      round: input.round,
      prompt: input.prompt,
    }
  }

  private elapsedSince(startedAt: number): number {
    const elapsed = this.now() - startedAt
    return Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0
  }

  /** Entradas do resolvedor: cadeia ativa = todos habilitados (query já filtra cooldown). */
  private buildChainEntries(rawChain: readonly string[]): ReviewRoundChainModel[] {
    const seen = new Set<string>()
    const entries: ReviewRoundChainModel[] = []
    for (const raw of rawChain) {
      const model = normalizeModelName(String(raw ?? ''))
      if (model === '' || seen.has(model)) continue
      seen.add(model)
      entries.push({ model, enabled: true })
    }
    return entries
  }

  /**
   * Enforcement V5 (ST3): confiança declarada < 70 sem JUSTIFICATIVA_DA_CONFIANCA
   * → UM lembrete de protocolo na MESMA sessão. Se a re-resposta trouxer o
   * bloco, a opinião é aceita com o conteúdo atualizado; persistindo a ausência
   * (ou falhando a re-coleta), mantém-se a opinião original com
   * `justificationMissing` — nunca se bloqueia só por isso (D1) e nunca se
   * aprova silenciosamente (a decisão é sempre do T5).
   */
  private async enforceJustification(
    opinion: ReviewOpinionOutcome,
    subtaskId: string | number,
  ): Promise<{ opinion: ReviewOpinionOutcome; reminded: boolean; justificationMissing: boolean }> {
    const parsed = opinion.parsed
    if (!opinion.available || !parsed || !opinion.session) {
      return { opinion, reminded: false, justificationMissing: false }
    }
    const declared = typeof parsed.confidence === 'number' ? parsed.confidence : null
    if (declared === null || declared >= REVIEW_JUSTIFICATION_FLOOR) {
      return { opinion, reminded: false, justificationMissing: false }
    }
    if (parsed.confidenceJustification.trim() !== '') {
      return { opinion, reminded: false, justificationMissing: false }
    }

    let updated: ParsedVerdict | null = null
    try {
      await this.consoleApi.sendMessage({ session: opinion.session, message: REVIEW_JUSTIFICATIVA_LEMBRETE })
      const text = await this.waitForResult(opinion.session, subtaskId)
      const reparsed = parseReviewVerdict(text)
      // Só substitui por resposta dentro do contrato (nunca destrói opinião válida).
      if (reparsed.verdict !== 'unavailable') updated = reparsed
    } catch {
      // Infra do lembrete falhou: opinião original vale; ausência registrada.
    }

    if (updated) {
      const merged: ReviewOpinionOutcome = {
        ...opinion,
        verdict: updated.verdict,
        confidence: updated.confidence,
        parsed: updated,
      }
      return {
        opinion: merged,
        reminded: true,
        justificationMissing: updated.confidenceJustification.trim() === '',
      }
    }
    return { opinion, reminded: true, justificationMissing: true }
  }

  /**
   * Checks alimentadores do T5 sobre uma opinião: V2 (citações dos blocos
   * PERGUNTA_POR_CRITERIO vs diff/relatório), V3 (critérios de aceite vs
   * respostas) e V4 (duração medida da sessão × tamanho do material).
   */
  private buildResolverOpinion(
    opinion: ReviewOpinionOutcome,
    input: RunReviewRoundInput,
    materialKind: ReviewMaterialKind,
    duracaoMs: number,
  ): ReviewOpinion | null {
    const parsed = opinion.parsed
    if (!opinion.available || !parsed || !opinion.model) return null
    const { citations, coverage } = this.computeRoundChecks(parsed, input, materialKind)

    const material = typeof input.material === 'string' ? input.material : ''
    const sizeMaterial: ReviewEffortMaterial =
      materialKind === 'relatorio'
        ? { kind: 'relatorio', caracteres: material.length }
        : { kind: 'diff', linhas: material === '' ? 0 : material.split(/\r?\n/).length }
    const effort = checkEffortSize({ duracaoMs, material: sizeMaterial })

    return { model: opinion.model, parsed, citations, coverage, effort }
  }

  /**
   * ST4: checks puros V2/V3 compartilhados entre a rodada (buildResolverOpinion)
   * e o registro de auditoria (persistRound) — mesmas funções determinísticas,
   * nunca duas políticas paralelas.
   */
  private computeRoundChecks(
    parsed: ParsedVerdict,
    input: RunReviewRoundInput,
    materialKind: ReviewMaterialKind,
  ): {
    citations: ReturnType<typeof checkReviewCitations>
    coverage: ReturnType<typeof checkCriterionCoverage>
  } {
    const material = typeof input.material === 'string' ? input.material : ''
    const citations = checkReviewCitations({
      criteria: parsed.criteria,
      evidence:
        materialKind === 'relatorio'
          ? { kind: 'relatorio', text: material }
          : { kind: 'diff', files: parseReviewDiff(material) },
    })
    const coverage = checkCriterionCoverage({
      subtaskCriteria: input.criterios ?? [],
      verdictCriteria: parsed.criteria,
    })
    return { citations, coverage }
  }

  /**
   * Flag da 2ª opinião (padrão H1–H5): `flagResolver` injetável tem prioridade;
   * sem ele, leitura em `motor_configuracoes` com a mesma semântica de
   * `createGovernanceFlagResolver` (ausência/inválido/erro = desligado).
   */
  private async isSecondOpinionEnabled(): Promise<boolean> {
    if (this.flagResolver) {
      try {
        return Boolean(await this.flagResolver(REVIEW_SECOND_OPINION_FLAG_KEY))
      } catch {
        return false
      }
    }
    try {
      const result = await this.db.query(
        'SELECT valor FROM motor_configuracoes WHERE chave = ? LIMIT 1',
        [REVIEW_SECOND_OPINION_FLAG_KEY],
      )
      const row = rowsOf(result)[0]
      return FLAG_TRUE_VALUES.includes(String(row?.valor ?? '').trim().toLowerCase())
    } catch {
      return false
    }
  }

  /**
   * Mapeia o `prompt_context` do T5 para a entrada de `buildSecondOpinionPrompt`
   * (ST1), acrescentando ressalvas/motivos de rebaixamento legíveis derivados
   * das penalizações aplicadas (tabela `REVIEW_ROUND_PENALTIES`).
   */
  private mapSecondOpinionContext(
    request: ReviewSecondOpinionRequest,
    input: RunReviewRoundInput,
    materialKind: ReviewMaterialKind,
    resolution: ReviewRoundResolution,
    runnerWarnings: readonly string[],
  ): ReviewSecondOpinionPromptContext {
    const ctx = request.prompt_context
    const firstResolution = resolution.opinions[0]
    const penalties = firstResolution?.penalties_applied
    const motivos: string[] = []
    if (penalties) {
      const fantasmas = Math.round(penalties.citacoes_fantasmas / REVIEW_ROUND_PENALTIES.porCitacaoFantasma)
      const faltantes = Math.round(penalties.criterios_faltantes / REVIEW_ROUND_PENALTIES.porCriterioFaltante)
      if (fantasmas > 0) motivos.push(`${fantasmas} citação(ões) fantasma(s) (−${penalties.citacoes_fantasmas})`)
      if (faltantes > 0) motivos.push(`${faltantes} critério(s) de aceite sem resposta (−${penalties.criterios_faltantes})`)
      if (penalties.esforco_implausivel > 0) motivos.push(`esforço implausível para o tamanho do material (−${penalties.esforco_implausivel})`)
    }
    if (runnerWarnings.includes(REVIEW_JUSTIFICATIVA_AUSENTE_WARNING)) {
      motivos.push('1ª opinião declarou confiança < 70 sem JUSTIFICATIVA_DA_CONFIANCA (lembrete enviado, ausência persistiu)')
    }

    return {
      criterios: input.criterios ?? [],
      material: ctx?.material_original ?? (typeof input.material === 'string' ? input.material : ''),
      materialKind,
      pontosDeIncerteza: ctx?.pontos_de_incerteza ?? input.pontosDeIncerteza ?? [],
      primeiraOpiniao: {
        veredito: ctx?.primeira_opiniao.verdict,
        confianca: firstResolution?.declared_confidence ?? null,
        resumo: ctx?.primeira_opiniao.summary ?? '',
        ressalvas: motivos,
        motivos: ctx?.primeira_opiniao.reasons ?? [],
        orientacoes: ctx?.primeira_opiniao.guidance ?? '',
      },
      citacoesFantasma: ctx?.citacoes_fantasmas ?? [],
      motivosRebaixamento: motivos,
    }
  }

  // -------------------------------------------------------------------------
  // ST4 — registro da rodada concluída (motor_subtask_reviews +
  // motor_agent_sessions + eventos §6 best-effort). Sem call-site de produção
  // nesta subtarefa: o caller futuro (wiring gateado por flag) chama
  // `runReviewRound` e depois `persistRound` com o contexto de execução.
  // -------------------------------------------------------------------------

  /**
   * Upsert + fechamento de UMA sessão revisora em `motor_agent_sessions`
   * (padrão development de `src/start.ts`): INSERT com `purpose='review'`,
   * `status='active'`, `agent_id` do analista do projeto (aparece no Mapa) e
   * modelo normalizado; em seguida UPDATE `status`/`close_reason`/`closed_at`
   * mapeados do veredito efetivo da rodada. Sem session key não há linha a
   * registrar (cadeia esgotada sem sessão) — retorna `false`.
   */
  async closeReviewSession(params: ReviewSessionCloseInput): Promise<boolean> {
    const sessionKey = typeof params.sessionKey === 'string' ? params.sessionKey.trim() : ''
    if (sessionKey === '') return false
    const storedModel = params.model ? normalizeModelName(params.model) : null
    await this.db.query(REVIEW_SESSION_UPSERT_SQL, [
      params.subtaskId,
      params.agentId,
      storedModel,
      sessionKey,
      params.runtimeSessionId ?? null,
    ])
    const status = params.status ?? (params.closeReason === 'review_unavailable' ? 'failed' : 'completed')
    await this.db.query(REVIEW_SESSION_CLOSE_SQL, [status, params.closeReason, sessionKey])
    return true
  }

  /**
   * Grava a rodada concluída (auditoria §5):
   * 1. Uma INSERT em `motor_subtask_reviews` por opinião (opinion_index 1|2);
   *    colunas de rodada (`effective_verdict`, `divergent`, `warnings`,
   *    `files_changed`) apenas na opinião FINAL — `merged_at`/`outcome` são da T10.
   * 2. `closeReviewSession` por opinião com sessão (close_reason do veredito
   *    efetivo; unavailable = cadeia esgotada/falha de infra — D2).
   * 3. Emissão best-effort dos códigos §6 aplicáveis via emissor T9 — falha de
   *    emissão NUNCA altera o resultado da rodada (registros já gravados).
   *
   * Idempotência: a tabela não tem chave lógica de rodada (§5); gravação
   * repetida produz linhas adicionais — o call-site persiste uma vez por rodada.
   */
  async persistRound(
    input: RunReviewRoundInput,
    outcome: ReviewRoundOutcome,
    record: ReviewRoundRecordContext,
  ): Promise<ReviewRoundRecordResult> {
    const executionId = typeof record.executionId === 'string' ? record.executionId.trim() : ''
    if (executionId === '') {
      throw new Error('persistRound: executionId é obrigatório para o registro da rodada (§5)')
    }

    const resolution = outcome.resolution
    const closeReason = reviewCloseReasonFor(resolution.effective_verdict)
    const sessionStatus: 'completed' | 'failed' = closeReason === 'review_unavailable' ? 'failed' : 'completed'
    const materialKind: ReviewMaterialKind = input.materialKind === 'relatorio' ? 'relatorio' : 'diff'
    const threshold = positiveInt(
      input.threshold ?? process.env.MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE,
      REVIEW_ROUND_DEFAULT_THRESHOLD,
    )

    const slots: Array<ReviewOpinionOutcome | null> = [outcome.firstOpinion, outcome.secondOpinion]
    const finalSlot = slots[1] ? 1 : 0

    // `resolution.opinions` contém apenas opiniões válidas, na ordem de coleta
    // (T5) — cursor alinha cada opinião disponível ao seu resultado efetivo.
    let resolvedCursor = 0
    let rowsInserted = 0
    const sessionKeys: string[] = []
    let citationMismatch = false
    let lowConfidence = outcome.runnerWarnings.includes(REVIEW_JUSTIFICATIVA_AUSENTE_WARNING)

    for (let slot = 0; slot < slots.length; slot++) {
      const opinion = slots[slot]
      if (!opinion) continue
      const resolved = opinion.available ? resolution.opinions[resolvedCursor] : undefined
      if (opinion.available) resolvedCursor += 1
      const checks = opinion.available && opinion.parsed
        ? this.computeRoundChecks(opinion.parsed, input, materialKind)
        : null
      if (checks && checks.citations.invalid.length > 0) citationMismatch = true
      if (resolved && resolved.effective_confidence < threshold) lowConfidence = true

      const parsed = opinion.parsed
      const isFinal = slot === finalSlot
      await this.db.query(REVIEW_INSERT_SQL, [
        input.subtaskId,
        executionId,
        input.round,
        slot + 1,
        // Modelo sempre na forma canônica do projeto (T1); `null` se a cadeia
        // não produziu opinião.
        opinion.model,
        opinion.session?.sessionKey ?? null,
        opinion.verdict,
        opinion.confidence,
        resolved ? resolved.effective_confidence : null,
        parsed?.summary || null,
        parsed ? JSON.stringify(parsed.reasons) : null,
        parsed?.guidance || null,
        record.devJustification ?? null,
        checks ? checks.coverage.criteria_total : null,
        checks ? checks.coverage.criteria_answered : null,
        checks ? checks.citations.citations_total : null,
        checks ? checks.citations.citations_valid : null,
        checks ? JSON.stringify(checks.citations.invalid) : null,
        resolved && resolved.penalties_applied.esforco_implausivel > 0 ? 1 : 0,
        isFinal ? resolution.effective_verdict : null,
        isFinal ? (resolution.divergent ? 1 : 0) : 0,
        isFinal ? JSON.stringify(outcome.warnings) : null,
        isFinal && record.filesChanged ? JSON.stringify([...record.filesChanged]) : null,
      ])
      rowsInserted += 1

      if (opinion.session) {
        const closed = await this.closeReviewSession({
          subtaskId: input.subtaskId,
          // Agente do ANALISTA do projeto recebido no input — nunca o agente DEV.
          agentId: input.agentId,
          model: opinion.model,
          sessionKey: opinion.session.sessionKey,
          runtimeSessionId: opinion.session.sessionId,
          closeReason,
          status: sessionStatus,
        })
        if (closed) sessionKeys.push(opinion.session.sessionKey)
      }
    }

    // ---- Retomada level-triggered da espera revisora (task-p2-1235/1992) ---
    // Round morto com teto de capacidade estourado era fail-open visível só em
    // warnings — invisível ao reconciler, que então não tinha o que reavaliar
    // sem evento edge. Aqui o waiter entra no domínio `capacity_wait_*` da
    // tarefa dona (phase 'review'); round com veredito real limpa a espera.
    // Best-effort absoluto: falha de escrita não altera o veredito nem o round
    // (D2). Gating: persistRound só roda com a revisão ligada — flag desligada
    // nunca chega aqui (paridade 1982: zero queries extras).
    try {
      const waitReason = outcome.firstOpinion.capacityWaitReason
        ?? outcome.secondOpinion?.capacityWaitReason ?? null
      if (resolution.effective_verdict === 'unavailable' && waitReason === REVIEW_CAPACITY_WAIT_REASON) {
        await this.db.query(REVIEW_CAPACITY_WAIT_PERSIST_SQL, [
          outcome.firstOpinion.capacityWaitScope
            ?? outcome.secondOpinion?.capacityWaitScope ?? 'provider',
          outcome.firstOpinion.reservedProvider
            ?? outcome.secondOpinion?.reservedProvider ?? null,
          input.subtaskId,
        ])
      } else if (resolution.effective_verdict !== 'unavailable') {
        await this.db.query(REVIEW_CAPACITY_WAIT_CLEAR_SQL, [input.subtaskId])
      }
    } catch (error) {
      console.warn('[review] Falha ao registrar visibilidade da espera de capacidade (veredito inalterado — D2):',
        error instanceof Error ? error.message : String(error))
    }

    // ---- Eventos §6 (best-effort, depois dos registros — D2) --------------
    const eventCodes: string[] = []
    if (resolution.effective_verdict === 'unavailable') eventCodes.push(REVIEW_EVENT_CODES.chainExhausted)
    if (resolution.effective_verdict === 'reprovado') eventCodes.push(REVIEW_EVENT_CODES.verdictRejected)
    if (resolution.divergent) eventCodes.push(REVIEW_EVENT_CODES.divergentOpinions)
    if (citationMismatch) eventCodes.push(REVIEW_EVENT_CODES.citationMismatch)
    if (lowConfidence) eventCodes.push(REVIEW_EVENT_CODES.lowConfidence)

    const subtaskIdNum = Number(input.subtaskId)
    const events: ReviewRoundRecordResult['events'] = []
    for (const eventCode of eventCodes) {
      const emission = await this.emitReviewEventBestEffort({
        eventCode,
        taskId: record.taskId ?? null,
        subtaskId: Number.isSafeInteger(subtaskIdNum) ? subtaskIdNum : null,
        generation: record.generation ?? 1,
        payload: {
          round: input.round,
          executionId,
          effectiveVerdict: resolution.effective_verdict,
          effectiveConfidence: resolution.effective_confidence,
          divergent: resolution.divergent,
          warnings: outcome.warnings,
          // task-p2-1234/1981 (b): motivo durável visível no evento §6 da rodada.
          capacityWaitReason: outcome.firstOpinion?.capacityWaitReason
            ?? outcome.secondOpinion?.capacityWaitReason ?? null,
          models: resolution.opinions.map(opinion => opinion.model),
        },
        deps: { pool: this.db },
      })
      events.push({ eventCode, ...emission })
    }

    return { closeReason, sessionStatus, rowsInserted, sessionKeys, events }
  }

  /**
   * Emissão best-effort de um evento §6: usa o emissor injetável (config) ou
   * carrega o módulo T9 lazy (padrão GF13 — evita carga pesada no runner).
   * Qualquer rejeição/throw vira eco `{ ok: false }` — nunca propaga (D2).
   */
  private async emitReviewEventBestEffort(
    input: ReviewEventInput,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    try {
      if (this.emitEvent) {
        return { ok: true, result: await this.emitEvent(input) }
      }
      const mod = await import('./review-event-emitter.js')
      return { ok: true, result: await mod.emitReviewEvent(input) }
    } catch (error) {
      return { ok: false, error: asError(error).message }
    }
  }
}
