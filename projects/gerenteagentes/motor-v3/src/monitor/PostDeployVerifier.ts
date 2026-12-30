import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { QueueMessage } from '../queue/index.js'
import { insertOutboxMessage, createQueueMessage, classifyMotorErrorDetail, type QueueTransport } from '../queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import type { ConsoleHumanNotifier, MonitorHumanNotifier } from './HumanNotifier.js'
import { PostDeployPromptResolver } from './PostDeployPromptResolver.js'
import { parsePostDeployVerdict, type PostDeployVerdict, type PostDeployFinding } from './PostDeployVerdictParser.js'
import {
  classificarAlvoEfetivo,
  gateConsistenteContraAlvos,
  montarSecaoAlvosPosDeploy,
  rotuloAlvoParaEvento,
  sanitizarVereditoPostDeploy,
  textoDoVeredito,
  type AlvoEfetivoPosDeploy,
} from './PostDeployTargetResolution.js'
import { SELECT_CAMPOS_CADASTRO_DB, type RowBrutoCadastroDb } from '../deploy/ProjectDbResolution.js'
import type { OperationLogger, OperationOutcome, OperationPhase } from '../commands/index.js'
import type { AnalystConsole } from '../analysis/ConsoleAnalystRunner.js'
import type { PostDeploySessionTarget } from '../shared/postDeploySessionProbe.js'
import { isSessionNotFoundError } from '../shared/consoleTransientErrors.js'
import { isMotorIdleQuery as motorIdlePredicateIsMotorIdleQuery } from '../shared/motorIdlePredicate.js'
import { createPostDeploySessionProbe, type PostDeploySessionProbeResult } from '../shared/postDeploySessionProbe.js'
import { postdeployWatchdogCorrelationAnchor } from './PostDeploySessionWatchdog.js'
import { classifyFailureSignature, computeLaneFullDeferBase, computeLaneFullDeferSignature, isBudgetFailureSignature, failureSignatureLabel, isDatabaseFailureError } from '../shared/failureSignature.js'
import { truncateIdUtf8, truncateResultadoUtf8, RESULTADO_MAX_BYTES } from '../shared/utf8Truncate.js'
import { normalizeModelName } from '../shared/modelNameNormalizer.js'

// ─── Hardening pós-deploy (task-p2-1385, subtarefa 5 — incidente batch deploy-9de38e59) ───
// Helpers PUROS (exportados para teste) derivados da causa-raiz confirmada:
// (1) sonda com agente errado + 404 = morte falsa; (2) parede sentenciada sem
// esperar a sessão provar que não está viva E evoluindo; (3) retry de parede
// concorrente com sessão viva; (4) 125B CPU com orçamento abaixo do necessário.

/**
 * true quando o modelo pertence à família 125B em CPU (llama.cpp 125b-a6b,
 * ex.: `llama-cpu-125b/qwen3.8-flash-next`) — execução naturalmente lenta,
 * exige orçamento mínimo próprio (requisito Alexandre 29/12/2026).
 */
export function isSlowCpuMonitorModel(model: unknown): boolean {
  const raw = String(model ?? '')
  if (!raw) return false
  const lower = raw.toLowerCase()
  if (lower.includes('llama-cpu-125b') || lower.includes('125b-a6b')) return true
  // Fonte canônica de famílias: modelNameNormalizer (qwen3.8-flash-next = 125b-a6b).
  return normalizeModelName(raw) === 'qwen3.8-flash-next'
}

/**
 * Piso de orçamento da verificação pós-deploy quando a cadeia inclui 125B:
 * default 3h (10_800_000ms), sobrescrevível via MOTOR_POSTDEPLOY_TIMEOUT_SLOW_FLOOR_MS
 * ('0' desliga o piso). Retorno 0 quando nenhum modelo da cadeia é 125B.
 */
export function resolveSlowModelFloorMs(models: readonly unknown[], env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOTOR_POSTDEPLOY_TIMEOUT_SLOW_FLOOR_MS
  let floor = 10_800_000 // 3h — requisito 29/12/2026 (incidente deploy-9de38e59).
  if (raw !== undefined && String(raw).trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) floor = Math.trunc(parsed)
  }
  if (floor <= 0) return 0
  return (Array.isArray(models) ? models : []).some(isSlowCpuMonitorModel) ? floor : 0
}

/** Desfecho da espera ativa pré-parede (ver waitForSessionEvolution). */
export type SessionEvolutionWaitOutcome =
  | 'no_session'      // sem sessionKey — nada a esperar
  | 'evolving'        // sessão viva COM progresso (fingerprint mudou) — parede retida
  | 'alive_stagnant'  // sessão viva mas sem sinal novo dentro da janela — parede retida (R1: ambiguidade jamais mata)
  | 'done'            // sessão terminal COM resposta — resgatar veredito, parede retida
  | 'dead'            // morte confirmada — parede pode ser sentenciada
  | 'unknown'         // sem evidência na janela — parede pode ser sentenciada (comportamento histórico)

export interface WaitForSessionEvolutionOptions {
  /** Sonda injetada (mesma assinatura de uso do verifier); retorna null quando indisponível. */
  probe: (sessionKey: string, agentId: string) => Promise<PostDeploySessionProbeResult | null>
  /** Intervalo entre sondas; default 60_000ms. */
  pollMs?: number
  /** Janela total da espera; default 300_000ms (5min). */
  maxWaitMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/**
 * Espera ATIVA de "viva e evoluindo" antes de sentenciar parede física
 * (task-p2-1385 subtarefa 5, requisito 2). Sondagem periódica da sessão do
 * monitor: fingerprint do describe mudou entre sondas ⇒ progresso real
 * (`evolving`); terminal com resposta ⇒ `done`; 404/terminal sem resposta ⇒
 * `dead`; viva sem sinal novo até o fim da janela ⇒ `alive_stagnant`. Pura e
 * determinística por injeção (probe/now/sleep) — testável sem Gateway.
 */
export async function waitForSessionEvolution(
  sessionKey: string,
  agentId: string,
  options: WaitForSessionEvolutionOptions,
): Promise<{ outcome: SessionEvolutionWaitOutcome; last: PostDeploySessionProbeResult | null }> {
  const key = String(sessionKey ?? '').trim()
  if (!key) return { outcome: 'no_session', last: null }
  const pollMs = Math.max(1_000, Math.trunc(options.pollMs ?? 60_000))
  const maxWaitMs = Math.max(pollMs, Math.trunc(options.maxWaitMs ?? 300_000))
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const startedAt = now()
  let lastFingerprint: string | null = null
  let sawAlive = false
  let last: PostDeploySessionProbeResult | null = null
  for (;;) {
    try {
      last = await options.probe(key, agentId)
    } catch {
      last = null // erro extremo de sonda — segue a janela; ausência de evidência não mata
    }
    const status = last?.status
    if (status === 'dead') return { outcome: 'dead', last }
    if (status === 'done') return { outcome: 'done', last }
    if (status === 'alive') {
      sawAlive = true
      const fp = typeof last?.activityFingerprint === 'string' && last.activityFingerprint.length > 0 ? last.activityFingerprint : null
      if (fp !== null && lastFingerprint !== null && fp !== lastFingerprint) return { outcome: 'evolving', last }
      if (fp !== null) lastFingerprint = fp
    }
    if (now() - startedAt >= maxWaitMs) {
      return { outcome: sawAlive ? 'alive_stagnant' : 'unknown', last }
    }
    await sleep(Math.min(pollMs, maxWaitMs - (now() - startedAt)))
  }
}

/**
 * Nome da fila DEDICADA do pós-deploy (tarefa monitor-posdeploy-leitura,
 * subtarefa 2). A auditoria pós-deploy sai da fila principal motor.commands:
 * gatilho DEPLOY_BATCH_SUCCEEDED, retries e retomada level-triggered fluem
 * por motor.postdeploy com transporte/consumer/outbox próprios (padrão da
 * fila motor.monitor), enquanto TASK_CREATED/TASK_RESUME_REQUESTED das
 * tarefas corretivas permanecem em motor.commands (caminho do pipeline).
 */
export const POSTDEPLOY_QUEUE_ENV = 'MOTOR_POSTDEPLOY_QUEUE'
export const POSTDEPLOY_QUEUE_DEFAULT = 'motor.postdeploy'

/** Resolve o nome da fila pós-deploy (env → default canônico). */
export function resolvePostDeployQueueName(env: NodeJS.ProcessEnv = process.env): string {
  const value = env[POSTDEPLOY_QUEUE_ENV]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : POSTDEPLOY_QUEUE_DEFAULT
}

export const POSTDEPLOY_MAX_CONCURRENT_ENV = 'MOTOR_POSTDEPLOY_MAX_CONCURRENT'
export const POSTDEPLOY_LANE_RETRY_DELAY_ENV = 'MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS'
/**
 * TTL da LEASE DE INTENÇÃO do claim pós-deploy (segundos, default 120).
 * Tarefa posdeploy-claim-lease-resiliencia-1, subtarefa 2 — protocolo de
 * claim à prova de morte. Distinta do TTL longo de CAPACIDADE DA LANE
 * (`leaseTtlSeconds()` = timeout+5min): esta é o relógio da intenção — se o
 * processo morre entre o claim e a criação da sessão, a lease vence em MINUTOS
 * e a retomada re-pendenciona/resgata sem esperar os ~20min da janela stale.
 */
/** Override por env do prazo de frescor do heartbeat 'running' (subtarefa 3). */
export const POSTDEPLOY_HEARTBEAT_STALE_SECONDS_ENV = 'MOTOR_POSTDEPLOY_HEARTBEAT_STALE_SECONDS'

/**
 * Prazo (segundos) além do qual uma verificação 'running' sem heartbeat é
 * zumbi (subtarefa 3 — posdeploy-lane-full-backoff-1): default 2 × timeoutMs.
 * O launcher encerra uma execução viva em 1 × timeout, então heartbeat vencido
 * além de 2 × timeout só existe quando a evidência de vivacidade parou. Valor
 * ausente/inválido ⇒ fallback retrocompatível.
 */
export function resolvePostDeployHeartbeatStaleSeconds(
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const base = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 900_000
  const fallback = Math.max(60, Math.ceil((2 * base) / 1000))
  return readPositiveEnvNumber(env[POSTDEPLOY_HEARTBEAT_STALE_SECONDS_ENV], fallback)
}

/**
 * Janela de frescor do heartbeat da LEASE postdeploy_monitor em
 * `motor_active_executions` (tarefa posdeploy-lease-morte-heartbeat-1,
 * subtarefa 2). O loop de renovação do dono pulsa a lease a cada
 * POSTDEPLOY_LEASE_RENEW_MS (45s; primitives/session.ts) — heartbeat mais
 * velho que k ciclos (default 8 × 45s = 360s, dentro da janela 5–10min
 * pedida pela tarefa) torna a lease CANDIDATA a dono morto. Candidato NÃO é
 * sentença: a sonda de sessão (subtarefa 1) decide antes de qualquer
 * liberação (R1 — nunca liberar a lane por cima de sessão viva).
 */
export const POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS_ENV = 'MOTOR_POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS'
/** Ciclos de renovação (45s) tolerados sem heartbeat antes de virar candidato. */
export const POSTDEPLOY_LEASE_HEARTBEAT_DEFAULT_CYCLES = 8
/** Mesma cadência do loop de renovação da primitiva (POSTDEPLOY_LEASE_RENEW_MS). */
export const POSTDEPLOY_LEASE_RENEW_MS = 45_000

export function resolvePostDeployLeaseHeartbeatStaleSeconds(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const fallback = Math.ceil((POSTDEPLOY_LEASE_HEARTBEAT_DEFAULT_CYCLES * POSTDEPLOY_LEASE_RENEW_MS) / 1000)
  return readPositiveEnvNumber(env[POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS_ENV], fallback)
}

export const POSTDEPLOY_LEASE_TTL_SECONDS_ENV = 'MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS'

function readPositiveEnvNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Limite PRÓPRIO da lane de auditoria pós-deploy (default 1): quantas
 * auditorias read-only rodam em paralelo. Nunca compartilha a cota do
 * pipeline (`motor_provider_limits`) — decisão do Alexandre
 * 2026-12-15 (tarefa monitor-posdeploy-leitura, subtarefa 3).
 */
export function resolvePostDeployMaxConcurrent(env: NodeJS.ProcessEnv = process.env): number {
  return readPositiveEnvNumber(env[POSTDEPLOY_MAX_CONCURRENT_ENV], 1)
}

/**
 * Interpreta o valor persistido da chave MOTOR_POSTDEPLOY_MAX_CONCURRENT em
 * motor_configuracoes (tarefa Detalhes em Verificação pós deploy). Aceita as
 * grafias que a tela grava e o banco pode carregar (JSON number, string numérica,
 * boolean não — número precisa ser inteiro positivo ≤ 100); fora disso devolve
 * null para que o chamador caia no próximo nível de precedência.
 */
function parsePersistedMaxConcurrent(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100) return Math.trunc(value)
  if (typeof value === 'string') {
    const parsed = Number(value.trim())
    if (value.trim() !== '' && Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= 1 && parsed <= 100) return Math.trunc(parsed)
  }
  return null
}

/**
 * Delay (ms) da reemissão adiada quando a lane está cheia (default 30s). A
 * reemissão usa o timestamp futuro da mensagem: o OutboxPublisher só publica
 * linhas com `timestamp <= NOW()` — sem polling extra nem mensagem visível
 * antes da hora.
 */
export function resolvePostDeployLaneRetryDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  return readPositiveEnvNumber(env[POSTDEPLOY_LANE_RETRY_DELAY_ENV], 30_000)
}

/**
 * TTL (segundos) da LEASE DE INTENÇÃO do claim pós-deploy (default 120).
 * Tarefa posdeploy-claim-lease-resiliencia-1, subtarefa 2 — protocolo de claim
 * à prova de morte. Distinta do TTL longo de CAPACIDADE DA LANE
 * (`leaseTtlSeconds()` = timeout+5min): esta é o relógio da intenção gravado em
 * `intent_lease_expires_at` no MESMO ponto do claim pending→running. Processo
 * morto entre o claim e a criação da sessão ⇒ lease vence em MINUTOS e a
 * retomada re-pendenciona/resgata sem esperar os ~20min da janela stale.
 */
export function resolvePostDeployIntentLeaseTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  return readPositiveEnvNumber(env[POSTDEPLOY_LEASE_TTL_SECONDS_ENV], 120)
}

/**
 * Teto em BYTES dos ids de idempotência gravados no motor_outbox
 * (message_id/execution_id/correlation_id/causation_id são varchar(200) —
 * limite em bytes, não caracteres; schema das migrations 0085/0094).
 */
export const MOTOR_OUTBOX_ID_MAX_BYTES = 200

/** Prefixo que identifica mensagens adiadas por lane cheia (evidência de auditoria). */
export const LANE_FULL_PREFIX = 'lane-full-'

/**
 * Estado visível do ciclo de reemissão lane-full (subtarefa 5 — tarefa
 * posdeploy-lane-full-backoff-1): material da assinatura determinística `d<8>`
 * embutida na CHAVE LÓGICA do adiamento (`lane-full-i<identidade>-d<estado>`).
 * Quando o estado muda (motivo, corrida, transição stale/exaustão), a chave muda
 * e uma NOVA linha é gravada; quando não muda, a MESMA linha é rearmada
 * (ON DUPLICATE KEY) no motor_outbox em vez de acumular linhas redundantes.
 *
 * O contador de adiamentos NÃO entra na chave: vive em `motor_outbox.defer_count`
 * (coluna da 0094, incrementada pelo rearm). O que muda a chave são apenas
 * transições reais de conteúdo, passadas via extraTokens pelos chamadores
 * (ex.: 'lane_stuck' na exaustão do backoff — subtarefa de adiamento com teto).
 */
export interface LaneFullDeferState {
  /**
   * Motivo pelo qual a reemissão está sendo feita:
   * 'postdeploy_lane_full' | 'postdeploy_lane_full_race' |
   * 'postdeploy_pipeline_busy' (task-p2-1385/2465 — gate pipeline_idle:
   * há trabalho no pipeline enquanto o pós-deploy aguarda repouso).
   */
  reasonCode?: string | null
  /** true quando a guarda foi acionada APÓS um claim bem-sucedido (corrida). */
  race?: boolean
  /** Tokens de transição do estado visível (ex.: 'lane_stuck'); forçam chave própria e registro imediato. */
  extraTokens?: ReadonlyArray<string | null | undefined>
}


/**
 * Chave de idempotência da reemissão adiada por lane cheia (subtarefa 5 —
 * tarefa posdeploy-lane-full-backoff-1): assinatura determinística do estado
 * visível embutida na cauda do id (`…-d<8 chars>-ts-random`). Conteúdo
 * equivalente ⇒ mesma chave ⇒ a linha pendente existente no motor_outbox é
 * reaproveitada (ON DUPLICATE KEY) em vez de acumular uma nova a cada ciclo;
 * conteúdo diferente ⇒ cauda diferente ⇒ novas linhas preservadas.
 */
const LANE_FULL_DEFER_KEY_CHARS = 8

/**
 * Largura do token de IDENTIDADE do batch na chave lógica do adiamento
 * (subtarefa 5): sha1(taskId|batchId) em hex — 12 chars dão colisão
 * insignificante entre batches ativos e mantêm o id legível/dentro do teto.
 */
const LANE_FULL_ID_TOKEN_CHARS = 12

/**
 * Identidade canônica do batch para a chave de idempotência da reemissão adiada.
 * Ancorada em `taskId|batchId` — estável por lote; não deriva da cadeia encadeada
 * de execution_id (que fragmentaria as chaves entre ciclos equivalentes).
 */
export function laneFullBatchIdentity(input: {
  taskId?: string | null
  payload?: Record<string, unknown> | undefined
}): string {
  return computeLaneFullDeferBase({
    taskId: input.taskId,
    batchId: String((input.payload ?? {})?.batchId ?? ''),
  })
}

/**
 * Remove UM prefixo 'lane-full-' do execution_id antes de compor um novo id de
 * reemissão: garante que retries consecutivos de lane cheia NÃO empilhem o
 * prefixo (causa raiz do estouro de varchar(200) em 2026-12-17).
 */
export function stripLaneFullPrefix(executionId: string): string {
  return executionId.startsWith(LANE_FULL_PREFIX) ? executionId.slice(LANE_FULL_PREFIX.length) : executionId
}

/**
 * Remove as caudas de adiamento (`-d<estado 8 hex>-n<índice>`) empilhadas no
 * execution_id pelas próprias reemissões (subtarefa 5 — tarefa
 * posdeploy-lane-full-backoff-1). Sem isto, a base encadeada de ciclo k+1
 * carregaria o rastro do ciclo k e o id cresceria ~18 bytes por ciclo até o
 * meio truncado divergir entre ciclos equivalentes. Combinada com
 * `stripLaneFullPrefix`, a cadeia 'lane-full-' fica CONSOLIDADA: a base é
 * sempre o execution_id original, e o que varia é apenas a cauda do passo.
 */
export function stripLaneFullTail(executionId: string): string {
  return executionId.replace(/(-d[0-9a-f]{8}-n\d+)+$/, '')
}

/**
 * Passo do contador de adiamentos que muda o ESTADO VISÍVEL da reemissão
 * lane-full (subtarefa 5): o primeiro (1) e cada potência de 2 — os pontos em
 * que o backoff exponencial (base·2^nível) troca de nível. Em N ciclos isto são
 * no máximo ⌊log2 N⌋+1 linhas de auditoria, O(log N) (critério de aceite);
 * readiamentos dentro do mesmo nível não registram nada.
 */
export function isLaneFullVisibleStep(step: number): boolean {
  return Number.isInteger(step) && step > 0 && (step & (step - 1)) === 0
}

/** Nível de backoff do contador de adiamentos: floor(log2(step)); 0 no primeiro. */
export function laneFullBackoffLevel(step: number): number {
  return step >= 1 ? 31 - Math.clz32(step) : 0
}

/**
 * Teto de `tarefas.external_id` — varchar(64) (limite em bytes; os ids
 * gerados aqui são ASCII, então chars == bytes). Incidente 17/12: a forma
 * `postdeploy-${batchId}-${task_id}-${Date.now()}` chegava a ~82 chars e o
 * INSERT da tarefa corretiva estourava a coluna — engolido pelo catch
 * (nenhuma tarefa nascia, sem sinal).
 */
export const TAREFAS_EXTERNAL_ID_MAX_BYTES = 64
/** Teto de `tarefas.titulo` — varchar(200) (bytes). */
export const TAREFAS_TITULO_MAX_BYTES = 200

/**
 * Compõe um id do caminho pós-deploy já bounded ao teto da coluna destino
 * (varchar(200) em motor_outbox/motor_active_executions; mesmo padrão do fix
 * da tarefa 1320 — medir em BYTES, nunca `.length`). Preserva início e cauda
 * (truncateIdUtf8), mantendo sufixos de unicidade como '-retry-N'.
 */
export function boundedPostdeployId(value: string, maxBytes: number = MOTOR_OUTBOX_ID_MAX_BYTES): string {
  return truncateIdUtf8(value, maxBytes) ?? ''
}

/** `postdeploy-${batchId}-${ts}` bounded (motor_active_executions.execution_id varchar(200)). */
export function buildPostdeployMonitorExecutionId(batchId: string, timestampMs: number): string {
  return boundedPostdeployId(`postdeploy-${batchId}-${timestampMs}`)
}

/**
 * `${base}-retry-N` bounded — a parede do incidente de 17/12 18:23:59: o
 * execution_id da mensagem já podia estar no teto de 200 (reemissão lane-cheia
 * truncada) e o sufixo '-retry-N' empurrava o INSERT do motor_outbox para
 * 208 bytes → 'Data too long for column execution_id' NO registro da própria
 * falha (a verificação morria sem persistir retry nem veredito).
 */
export function buildPostdeployRetryExecutionId(baseExecutionId: string, retryCount: number): string {
  return boundedPostdeployId(`${baseExecutionId}-retry-${retryCount}`)
}

/**
 * External_id canônico compacto da tarefa corretiva (≤64 chars/bytes,
 * medidos em bytes): `postdeploy-{hash8(batch)}-{taskId}-{sev}-{ms}`.
 * Determinístico para (batch, tarefa origem, severidade, timestamp) e único
 * entre rodadas (ms + severidade separam findings distintos). O hash curto do
 * batch substitui o batchId inteiro (até 100 chars em deploy_batches.batch_id)
 * mantendo discriminação entre lotes.
 */
export function buildCorrectionExternalId(input: {
  batchId: string
  databaseTaskId: number | string
  severity?: string
  timestampMs?: number
}): string {
  const batchHash = createHash('sha256').update(input.batchId).digest('hex').slice(0, 8)
  const taskPart = String(input.databaseTaskId).replace(/[^0-9A-Za-z-]/g, '').slice(0, 16)
  const sev = String(input.severity ?? '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 6)
  const ts = String(input.timestampMs ?? Date.now())
  const externalId = ['postdeploy', batchHash, taskPart, ...(sev ? [sev] : []), ts].filter(Boolean).join('-')
  return boundedPostdeployId(externalId, TAREFAS_EXTERNAL_ID_MAX_BYTES)
}

/** Remove linhas de comentário SQL (`--...`) de um trecho de migration. */
function stripSqlComments(chunk: string): string {
  return chunk
    .split('\n')
    .filter(line => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim()
}

/**
 * DDL de teste (suíte postdeploy-verifier-retry-resume-mysql.test.ts) fiel às
 * migrations 0082 (motor_postdeploy_verifications), 0138 (status 'running') e
 * 0004 (agentes.openclaw_agent_id). Mantida no módulo de produção para que o
 * teste rode a MESMA query de claim (claimRetryVerification) sem duplicar SQL.
 */
export const POSTDEPLOY_VERIFIER_TEST_DDL: readonly string[] = [
  // Somente o CREATE TABLE da migration 0082 (o seed da flag de ativação é
  // opcional: isActive() defaulta true e o scratch não tem motor_configuracoes).
  readFileSync(fileURLToPath(new URL('../../../migrations/0082_postdeploy_verifications.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('CREATE TABLE'))
    .join(';\n'),
  // Migration 0138: enum do status ganha 'running' (claim atômico de retry).
  // Carregada do MESMO arquivo versionado — scratch e produção convergem.
  // Comentários removidos antes do split: o rollback documentado contém `;`
  // que quebraria o `ddl.split(';')` ingênuo do teste.
  readFileSync(fileURLToPath(new URL('../../../migrations/0138_postdeploy_verifications_running_status.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('ALTER TABLE'))
    .join(';\n'),
  // Migration 0141: monitor_session_key (resgate de veredito órfão, subtarefa
  // 2277). Carregada do MESMO arquivo versionado — scratch e produção convergem.
  readFileSync(fileURLToPath(new URL('../../../migrations/0141_postdeploy_verifications_monitor_session_key.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('ALTER TABLE'))
    .join(';\n'),
  // Migration 0142: colunas de INTENÇÃO do claim pós-deploy (tarefa
  // posdeploy-claim-lease-resiliencia-1, subtarefa 2): claim_execution_id,
  // intent_lease_expires_at e session_key_expected. DEVE vir depois da 0141:
  // as colunas novas usam AFTER monitor_session_key (coluna criada pela 0141).
  readFileSync(fileURLToPath(new URL('../../../migrations/0142_postdeploy_verifications_claim_intent.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('ALTER TABLE'))
    .join(';\n'),
  // Migration 0143 (subtarefa 2346 — posdeploy-lane-full-backoff-1; era numerada
  // 0142 na branch da tarefa, renumerada no merge porque a base já promovera outra
  // 0142): 'stale'
  // no ENUM do status. Carregada do MESMO arquivo; chunks de PROCEDURE são
  // excluídos (o split(';') ingênuo dos testes quebraria o corpo BEGIN/END com
  // ponto-e-vírgula interno — o ALTER abaixo é o equivalente estrutural direto,
  // mesmo padrão do postdeploy_timeout_ms da 0139).
  readFileSync(fileURLToPath(new URL('../../../migrations/0143_postdeploy_lane_defer_state.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => {
      const upper = s.toUpperCase()
      return s.length > 0 && upper.includes('ALTER TABLE') && !upper.includes('PROCEDURE')
    })
    .join(';\n'),
  // 0143 (b): colunas de frescor/adiamento — scratch parte de tabela vazia,
  // então o ADD COLUMN direto é equivalente ao guard __bg_ensure_column da
  // migration (heartbeat é a coluna lida pelo resgate stale da subtarefa 3).
  `ALTER TABLE \`motor_postdeploy_verifications\` ADD COLUMN \`heartbeat_at\` datetime NULL`,
  `ALTER TABLE \`motor_postdeploy_verifications\` ADD COLUMN \`lane_defer_count\` int unsigned NOT NULL DEFAULT 0`,
  `ALTER TABLE \`motor_postdeploy_verifications\` ADD COLUMN \`lane_last_defer_at\` datetime NULL`,
  `CREATE TABLE \`agentes\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`nome\` varchar(150) NOT NULL,
    \`openclaw_agent_id\` varchar(150) DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`agentes_openclaw_agent_id_unique\` (\`openclaw_agent_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`projetos_captados\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`nome\` varchar(200) NOT NULL,
    \`slug\` varchar(100) NOT NULL,
    \`agente_id\` bigint unsigned DEFAULT NULL,
    \`plataforma_projeto_id\` bigint unsigned DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`projetos_captados_slug_unique\` (\`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // isActive() consulta esta tabela (ausência ⇒ default true via catch, mas
  // o erro polui o log; a tabela é criada fiel à migration 0027 sem o seed).
  `CREATE TABLE \`motor_configuracoes\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`chave\` varchar(150) NOT NULL,
    \`tipo\` enum('number','string','boolean') NOT NULL,
    \`valor\` json NOT NULL,
    \`valor_padrao\` json NOT NULL,
    \`regra_validacao\` varchar(500) NOT NULL,
    \`descricao\` text NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_configuracoes_chave_unique\` (\`chave\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // task-p2-1359/2394: o `completion_kind` saiu daqui — desde a sincronização
  // do MOTOR_SCRATCH_DDL com a base real (mesmo padrão de fe7c46fe para
  // `funcionalidade_id`), o suporte já cria a coluna e o ALTER duplicado
  // derrubava os beforeAll com ER_DUP_FIELDNAME (aplicação estrita, sem
  // tolerância a dup em vários consumidores deste array).
  // registerMonitorExecution INSERTa em motor_active_executions (migration 0031
  // + model/provider das 0109/0124). Sem a tabela toda verificação morre em failed.
  `CREATE TABLE \`motor_active_executions\` (
    \`execution_id\` varchar(200) NOT NULL,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`phase\` varchar(20) NOT NULL,
    \`provider\` varchar(100) DEFAULT NULL,
    \`model\` varchar(200) DEFAULT NULL,
    \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`expires_at\` timestamp NOT NULL,
    PRIMARY KEY (\`execution_id\`),
    KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`, \`expires_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Mantida por compatibilidade de schema (migration 0087 + limite_revisoes
  // da 0124). A auditoria pós-deploy NÃO a consulta mais (subtarefa 3:
  // o gate providerHasCapacity saiu do registerMonitorExecution; a lane
  // própria conta leases em motor_active_executions).
  `CREATE TABLE \`motor_provider_limits\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`provider\` varchar(100) NOT NULL,
    \`limite_execucao_total\` int unsigned DEFAULT NULL,
    \`limite_analises\` int unsigned DEFAULT NULL,
    \`limite_desenvolvimento\` int unsigned DEFAULT NULL,
    \`limite_revisoes\` int unsigned DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_provider_limits_provider_uq\` (\`provider\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // monitorProvider/monitorModels consultam as cadeias MONITOR/POSTDEPLOY do
  // projeto (migration 0067 + ENUM da 0139). O scratch cria a tabela com o
  // ENUM pré-0139 ('DEV','ANALYST','MONITOR') para fidelidade histórica;
  // o ALTER abaixo espelha a migration 0139 (tipo 'POSTDEPLOY' para a cadeia
  // própria da auditoria, subtarefa 4). Sem a tabela toda verificação morre em failed.
  `CREATE TABLE \`project_model_selection\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`project_slug\` varchar(100) NOT NULL,
    \`tipo\` enum('DEV','ANALYST','MONITOR') NOT NULL,
    \`ordem\` int NOT NULL,
    \`provider\` varchar(100) NOT NULL,
    \`model\` varchar(200) NOT NULL,
    \`enabled\` boolean NOT NULL DEFAULT true,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`project_model_selection_project_tipo_ordem_unique\` (\`project_slug\`, \`tipo\`, \`ordem\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `ALTER TABLE \`project_model_selection\` MODIFY \`tipo\` enum('DEV','ANALYST','MONITOR','POSTDEPLOY') NOT NULL`,
  // Migration 0139 (b): timeout por projeto da auditoria pós-deploy
  // (NULL = default do Motor). Coluna nullable idempotente via ADD COLUMN —
  // o scratch não roda o PROCEDURE da migration, então o ALTER direto é o
  // equivalente estrutural para o ambiente de teste.
  `ALTER TABLE \`projeto_motor_config\` ADD COLUMN \`postdeploy_timeout_ms\` bigint NULL`,
  // buildContext consulta test_runs (migration 0057). DDL mínimo fiel às colunas
  // lidas pela query do verifier (phase/status/passed_count/failed_count/
  // started_at/finished_at/tarefa_id) — sem a tabela TODA verificação morre em failed.
  `CREATE TABLE \`test_runs\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`projeto_id\` bigint unsigned DEFAULT NULL,
    \`tarefa_id\` bigint unsigned DEFAULT NULL,
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`phase\` enum('baseline','post_dev','rework','monitor_recovery','pre_deploy') NOT NULL,
    \`commit_sha\` varchar(64) NOT NULL,
    \`branch_name\` varchar(255) NOT NULL,
    \`workspace_path\` text NOT NULL,
    \`build_command\` text NOT NULL,
    \`test_command\` text NOT NULL,
    \`environment_fingerprint\` varchar(64) NOT NULL,
    \`started_at\` datetime(3) NOT NULL,
    \`finished_at\` datetime(3) NOT NULL,
    \`exit_code\` int NOT NULL,
    \`status\` enum('passed','failed','inconclusive') NOT NULL,
    \`passed_count\` int DEFAULT NULL,
    \`failed_count\` int DEFAULT NULL,
    \`created_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (\`id\`),
    KEY \`idx_test_runs_task_created\` (\`tarefa_id\`, \`created_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Migration 0145 (tarefa posdeploy-lease-morte-heartbeat-1, subtarefa 3):
  // dono da lease por instância de processo em motor_active_executions.
  // Carregada do MESMO arquivo versionado — scratch e produção convergem.
  readFileSync(fileURLToPath(new URL('../../../migrations/0145_postdeploy_lease_owner_instance.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('ALTER TABLE'))
    .join(';\n'),
]

interface BatchTaskContext extends RowDataPacket {
  database_task_id: number
  task_id: string
  titulo: string
  descricao: string
  projeto_id: number
  /**
   * Projeto de plataforma (`core.projetos.id`) mapeado no catálogo — fonte do
   * cadastro de banco (`db_*`) resolvido pela subtarefa 6 (alvo efetivo da
   * verificação). Nulo ⇒ sem mapeamento (alvo não resolvido).
   */
  plataforma_projeto_id: number | null
  project_slug: string
  repo_path: string
  /** Agente do projeto (mesma fonte do monitor de bloqueios). */
  agent_id: string
  criterios_aceite: string | null
}

/**
 * SQL do contexto das tarefas do lote. Exportado para teste de contrato
 * (test/postdeploy-verifier-task-columns-contract.test.ts): toda referência
 * `t.<coluna>` deve existir no schema de `tarefas`.
 *
 * HISTÓRICO (incidente task-p2-984, mesma classe do incidente 912): a query
 * original selecionava `t.criterios_aceite`, coluna que NUNCA existiu no
 * schema/migrations — toda verificação pós-deploy falhava com
 * "Unknown column 't.criterios_aceite' in 'field list'" desde task-p2-971/976,
 * sem bloquear nada (falha silenciosa). Enquanto não houver coluna canônica
 * de critérios de aceite, o campo vai como NULL e o prompt exibe '—'.
 */
export const BATCH_TASKS_SQL = `
      SELECT t.id AS database_task_id,
              COALESCE(NULLIF(t.external_id,''), CAST(t.id AS CHAR)) AS task_id,
              t.titulo,
              t.descricao,
              t.projeto_id,
              pc.plataforma_projeto_id,
              pc.slug AS project_slug,
              pmc.repo_path,
              COALESCE(NULLIF(a.openclaw_agent_id,''), 'biblioteca-global') AS agent_id,
              NULL AS criterios_aceite
         FROM deploy_requests dr
         JOIN tarefas t ON t.id = dr.tarefa_id
         JOIN projetos_captados pc ON pc.id = t.projeto_id
         JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
         LEFT JOIN agentes a ON a.id = pc.agente_id
        WHERE dr.batch_id = ?`

interface SubtaskRow extends RowDataPacket {
  id: number
  titulo: string
  completion_kind: string | null
  status: string
}

interface CommitRow extends RowDataPacket {
  commit_sha: string
  commit_message: string
  files_changed: number | null
  insertions: number | null
  deletions: number | null
}

/**
 * ER_NO_SUCH_TABLE (MySQL errno 1146). `motor_subtask_commits` é uma tabela
 * fantasma — referenciada apenas por esta query desde task-p2-971/976, nunca
 * criada por migration nem populada por código algum (mesma classe do
 * incidente task-p2-984 com `t.criterios_aceite`, corrigido em f7589d69).
 * Toda verificação pós-deploy falhava com "Table ... doesn't exist" em
 * silêncio (ex.: batch deploy-1fe45c83). Enquanto não existir tabela
 * canônica de commits por subtarefa, a ausência é tolerada e o contexto
 * segue sem commits; qualquer outro erro continua propagando.
 */
function isMissingTableError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { errno?: unknown }).errno === 1146
  )
}

interface TestRunRow extends RowDataPacket {
  id: number
  phase: string
  status: string
  passed_count: number | null
  failed_count: number | null
  duration_ms: number | null
}

interface VerificationState extends RowDataPacket {
  id: number
  status: string
  verdict_json: string | null
  retry_count: number
  /**
   * Intenção do claim (migration 0142; NULL = linha pré-migration ou morte antes
   * da persistência): execution_id determinístico da execução que claimou,
   * cópia local da expiração da lease de intenção e sessionKey PREVISTA.
   */
  claim_execution_id?: string | null
  intent_lease_expires_at?: Date | string | null
  session_key_expected?: string | null
  /**
   * sessionKey EXATA criada pela primitiva `session_create` na última claim
   * (migration 0141; NULL = linha pré-coluna ou morte antes da sessão).
   * Fonte do resgate de veredito órfão (subtarefa 2277).
   */
  monitor_session_key?: string | null
  created_at: Date
  updated_at: Date
}

interface CorrectionCount extends RowDataPacket {
  correction_count: number
}

/**
 * PostDeployVerifier — verificação semântica pós-deploy (tarefa 971).
 *
 * Acionado por `DEPLOY_BATCH_SUCCEEDED`, executa verificação assíncrona
 * idempotente por batch_id. Uma sessão única do Monitor por lote, com
 * veredito por tarefa. Cria tarefas corretivas governadas (máx 2 por
 * tarefa-origem) e notifica o humano em caso de incongruência.
 *
 * Contrato:
 * - Nunca bloqueia o pipeline (falha = log error + segue)
 * - Idempotente por batch_id (reprocessamento não duplica)
 * - Evidência empírica somente leitura
 * - Anti-loop: máx 2 correções por tarefa-origem
 * - Flag independente: motor.postdeploy_verification.active
 */
/**
 * Campos da tarefa corretiva já bounded pelas colunas destino — exportado
 * puro para regress (subtarefa 2, classe 1320): external_id ≤64,
 * titulo ≤200 bytes, descricao ≤ RESULTADO_MAX_BYTES (TEXT 65535 bytes;
 * finding.evidence/description vêm do texto do modelo e são ilimitados).
 */
export function composeCorrectionTaskInsert(input: {
  originTask: { task_id: string; titulo: string; database_task_id: number }
  finding: PostDeployFinding
  verdict: Pick<PostDeployVerdict, 'raw'>
  batchId: string
  timestampMs?: number
}): { externalId: string; titulo: string; descricao: string } {
  const externalId = buildCorrectionExternalId({
    batchId: input.batchId,
    databaseTaskId: input.originTask.database_task_id,
    severity: input.finding.severity,
    timestampMs: input.timestampMs,
  })
  const titulo = truncateIdUtf8(
    `Correção pós-deploy: ${input.finding.description}`,
    TAREFAS_TITULO_MAX_BYTES,
  ) ?? ''
  const descricao = truncateResultadoUtf8(
    composeCorrectionDescription(input.originTask, input.finding, input.verdict, input.batchId),
    RESULTADO_MAX_BYTES,
  ) ?? ''
  return { externalId, titulo, descricao }
}

/** Descrição canônica da tarefa corretiva (módulo puro; used by composeCorrectionTaskInsert). */
function composeCorrectionDescription(
  originTask: { task_id: string; titulo: string },
  finding: PostDeployFinding,
  verdict: Pick<PostDeployVerdict, 'raw'>,
  batchId: string,
): string {
  return [
    `## Tarefa corretiva criada pelo Monitor pós-deploy`,
    '',
    `**Tarefa origem:** ${originTask.task_id} (${originTask.titulo})`,
    `**Batch:** ${batchId}`,
    `**Severidade:** ${finding.severity}`,
    '',
    `### Finding`,
    finding.description,
    '',
    `### Evidência`,
    finding.evidence,
    '',
    `### Veredito completo`,
    verdict.raw.slice(0, 2000),
  ].join('\n')
}

/** Sufixo determinístico da âncora 'postdeploy-yield-' (sha1 truncado, mesmo padrão lane-full). */
function idempotencyKeySuffix(batchId: string): string {
  return createHash('sha1').update(`yield:${batchId}`).digest('hex').slice(0, LANE_FULL_ID_TOKEN_CHARS)
}

/**
 * Âncora de correlation_id do yield (task-p2-1385, subtarefa 4): estável por
 * batch; a cauda da pausa (epoch do re-enfileiramento) é anexada pelo caller.
 * Exportada para os testes verificarem a âncora no outbox sem duplicar a deriva.
 */
export function yieldCorrelationAnchor(batchId: string): string {
  return `postdeploy-yield-${idempotencyKeySuffix(batchId)}-`
}

/**
 * Resultado de UMA passada do yield por reativação do pipeline (tarefa
 * task-p2-1385, subtarefa 4) — contadores apenas; nenhuma decisão nova sai daqui.
 */
export interface YieldSummary {
  /** Linhas 'running' com lease viva candidatas ao yield. */
  candidates: number
  /** Candidatas cuja sonda disse 'alive' e abort foi tentado no Console. */
  aborted: number
  /** Pausas concluídas (CAS vencido + mensagem re-enfileirada no outbox). */
  yielded: number
  /** Sem session key ou sem Console consultável ⇒ nunca abortou (regra R1). */
  skippedNoLease: number
  /** Pausa vigente no outbox (linha pending da âncora ainda não amadureceu) ⇒ aguarda. */
  deferred: number
}

/**
 * Resumo de uma passada do sweep de dono morto na lane pós-deploy (subtarefa 2
 * — posdeploy-lease-morte-heartbeat-1). Consumido pelo guard da lane e pelo
 * ActiveExecutionSweeper (porta injetada no start.ts) — contadores apenas,
 * nenhum contrato de fila é exposto aqui.
 */
export interface PostDeployZombieSweepSummary {
  /** Leases candidatas encontradas (heartbeat vencido ou TTL expirado). */
  candidates: number
  /** Quantas candidatas passaram pela sonda de sessão. */
  probed: number
  /** (a) sessão viva → lease adotada/renovada (lane permanece ocupada). */
  adopted: number
  /** Leases removidas sem esperar expires_at (dead/done/expired sem evidência). */
  released: number
  /** Bloqueios honestos `postdeploy_session_died` fechados nesta passada. */
  blocked: number
  /** Mensagens adiadas (lane cheia) amadurecidas na MESMA transação do DELETE. */
  woken: number
  /** Intocadas nesta corrida (viva em adoção perdida, unknown, CAS perdedor). */
  kept: number
}

export class PostDeployVerifier {
  /**
   * Nome da fila DEDICADA do pós-deploy (motor.postdeploy). Todo DEPLOY_BATCH_SUCCEEDED
   * (gatilho e retry) e a retomada level-triggered são publicados AQUI, fora da
   * fila principal motor.commands — a auditoria read-only não compartilha o
   * consumidor/prefetch com os comandos críticos do pipeline (tarefa
   * monitor-posdeploy-leitura, subtarefa 2). Injetável para testes; default
   * resolvePostDeployQueueName() (env MOTOR_POSTDEPLOY_QUEUE → 'motor.postdeploy').
   */
  readonly queueName: string

  constructor(
    private readonly pool: Pool,
    private readonly worker: Pick<WorkerLauncher, 'executeTask'>,
    private readonly prompts: PostDeployPromptResolver,
    private readonly events: TaskEventSink,
    private readonly notifier: MonitorHumanNotifier,
    private readonly logger?: OperationLogger,
    private readonly timeoutMs = Number(process.env.MOTOR_POSTDEPLOY_TIMEOUT_MS || 900_000), // 15 min
    /**
     * Decisão registrada (tarefa postdeploy-done-marker, 2026-12-15):
     * default mantido em 1. Com o rebrief da subtarefa 2 ( WorkerLauncher
     * re-briefa na MESMA sessão quando o contrato ::DONE:: não foi ensinado),
     * um único erro de formato não esgota mais a verificação. O que se corrige
     * é o CAMINHO DE RETOMADA (claim de retry + boot scan level-triggered),
     * não o aumento cego de retries — cada retry re-executa a missão inteira
     * do monitor (custo real de modelo/tempo).
     */
    private readonly maxRetries = Number(process.env.MOTOR_POSTDEPLOY_MAX_RETRIES || 1),
    private readonly maxCorrectionsPerTask = Number(process.env.MOTOR_POSTDEPLOY_MAX_CORRECTIONS || 2),
    /**
     * Console API do worker (padrão `WorkerConsoleAdapter`, mesma injeção de
     * TestRecoveryConsumer/MonitorResolutionConsumer). Opicional para manter
     * os construtores de teste existentes compilando; em produção (start.ts)
     * é sempre injetada. Sem ela a primitiva `session_create` devolve
     * "Console API não disponível" e a verificação morre em INCONCLUSIVO com
     * raw vazio (incidente confirmado 2026-12-13 — consoleApi:null desde
     * task-p2-971/7c37abef).
     */
    private readonly consoleApi?: unknown,
    /**
     * Nome da fila DEDICADA do pós-deploy (subtarefa 2 da tarefa
     * monitor-posdeploy-leitura). Opcional: default resolvePostDeployQueueName()
     * (env MOTOR_POSTDEPLOY_QUEUE → 'motor.postdeploy').
     */
    postDeployQueueName?: string,
    /**
     * Override POSICIONAL explícito do limite PRÓPRIO da lane de auditoria:
     * auditorias postdeploy_monitor simultâneas. Quando > 0 tem prioridade
     * máxima sobre a resolução dinâmica (preserva testes/adaptadores que fixam
     * o limite). Sem override, o valor EFETIVO é resolvido por avaliação em
     * resolveMaxConcurrentEfetivo() — precedência banco válido > env
     * MOTOR_POSTDEPLOY_MAX_CONCURRENT > default 1.
     */
    maxConcurrent?: number,
    /**
     * Delay (ms) da reemissão adiada quando a lane está cheia (subtarefa 3).
     * Default env MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS → 30000.
     */
    laneRetryDelayMs?: number,
    /**
     * Transporte da fila pós-deploy (subtarefa 3) — usado SOMENTE como
     * fallback direto quando o pool não expõe o outbox (adaptadores de
     * teste/boot). Em produção o outbox motor_outbox + OutboxPublisher são o
     * caminho canônico (a publicação respeita o timestamp futuro da
     * reemissão adiada).
     */
    postDeployTransport?: QueueTransport,
    /**
     * Teto do timeout da auditoria (subtarefa 4 da tarefa
     * monitor-posdeploy-leitura). O timeout EFETIVO por execução é
     * `min(timeoutMs, teto)`; o teto existe para o launcher não cortar um
     * deadline por projeto maior com o timeout padrão de 900s. Default env
     * MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS → 7_200_000 (2h, 2026-12-25). Posicionado no
     * FIM da assinatura para não deslocar os slots posicionais dos
     * construtores de teste existentes (subtarefas 2/3).
     */
    timeoutCeilingMs?: number,
    /**
     * Console API CANÔNICO (contrato `AnalystConsole` — chaveada por sessionKey,
     * mesma fonte de `createSession`) para o resgate de veredito órfão
     * (subtarefa 2277): a retomada bootScan/resumePendingRetries consulta a
     * sessão da execução claimada e Morta antes de re-dirigi-la. Distinto do
     * slot posicional `consoleApi` acima (WorkerConsoleAdapter, keyed por
     * sessionId) — este é injetado pelo start.ts com o mesmo consoleApi.
     */
    rescueConsoleApi?: AnalystConsole,
    /**
     * Prazo (segundos) de frescor do heartbeat de uma execução 'running'
     * (tarefa posdeploy-lane-full-backoff-1, subtarefa 3). Opcional: default
     * resolvePostDeployHeartbeatStaleSeconds(timeoutMs) — env
     * MOTOR_POSTDEPLOY_HEARTBEAT_STALE_SECONDS → 2 × timeoutMs. Posicionado no
     * FIM da assinatura para não deslocar os slots posicionais existentes.
     */
    heartbeatStaleSeconds?: number,
    /**
     * Janela (segundos) de frescor do heartbeat da LEASE postdeploy_monitor
     * (tarefa posdeploy-lease-morte-heartbeat-1, subtarefa 2). Opcional:
     * default resolvePostDeployLeaseHeartbeatStaleSeconds() — env
     * MOTOR_POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS → 8 × 45s = 360s.
     * Posicionado no FIM da assinatura para não deslocar os slots posicionais
     * existentes.
     */
    leaseHeartbeatStaleSeconds?: number,
    instanceIdOverride?: string | null,
  ) {
    // Identidade da instância atual — usada para registrar dono das leases em
    // motor_active_executions.owner_instance (migration 0145). Formato padrão:
    // ${randomUUID()}@${hostname()}, espelhando ReviewOutcomeReconciler.instanceId.
    const defaultInstanceId = `${randomUUID()}@${hostname()}`
    this.instanceId = instanceIdOverride && instanceIdOverride.trim()
      ? instanceIdOverride.trim()
      : defaultInstanceId
    this.rescueConsoleApi = rescueConsoleApi ?? null
    this.queueName = postDeployQueueName?.trim() || resolvePostDeployQueueName()
    // Override posicional explícito (> 0) mantém prioridade máxima; sem ele,
    // este campo guarda o fallback determinístico (env/default) usado quando a
    // linha persistida não está disponível ou é inválida — o caminho canônico
    // dinâmico é resolveMaxConcurrentEfetivo().
    this.maxConcurrent = maxConcurrent && maxConcurrent > 0 ? maxConcurrent : resolvePostDeployMaxConcurrent()
    // Override posicional explícito (> 0) tem prioridade máxima sobre a resolução
    // dinâmica; sem ele, null ⇒ resolveMaxConcurrentEfetivo() lê o banco por avaliação.
    this.maxConcurrentOverride = maxConcurrent && maxConcurrent > 0 ? Math.trunc(maxConcurrent) : null
    this.laneRetryDelayMs = laneRetryDelayMs && laneRetryDelayMs > 0 ? laneRetryDelayMs : resolvePostDeployLaneRetryDelayMs()
    this.heartbeatStaleSeconds = heartbeatStaleSeconds && heartbeatStaleSeconds > 0
      ? Math.ceil(heartbeatStaleSeconds)
      : resolvePostDeployHeartbeatStaleSeconds(this.timeoutMs)
    this.postDeployTransport = postDeployTransport ?? null
    this.timeoutCeilingMs = timeoutCeilingMs && timeoutCeilingMs > 0
      ? timeoutCeilingMs
      : Number(process.env.MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS || 7_200_000)
    this.leaseHeartbeatStaleSeconds = leaseHeartbeatStaleSeconds && leaseHeartbeatStaleSeconds > 0
      ? Math.ceil(leaseHeartbeatStaleSeconds)
      : resolvePostDeployLeaseHeartbeatStaleSeconds()
    // Delay do re-enfileiramento pós-yield (task-p2-1385, subtarefa 4): resolvido por env no construtor — sem novo slot posicional para não deslocar os construtores de teste existentes.
    const yieldDelayRaw = Number(process.env.MOTOR_POSTDEPLOY_YIELD_REQUEUE_DELAY_MS || 300_000)
    this.yieldRequeueDelayMs = Number.isFinite(yieldDelayRaw) && yieldDelayRaw > 0
      ? Math.trunc(yieldDelayRaw)
      : 300_000
  }

  readonly maxConcurrent: number
  readonly laneRetryDelayMs: number
  /** Override posicional explícito do construtor (null = sem override → resolução dinâmica por avaliação). */
  private readonly maxConcurrentOverride: number | null
  /** Prazo de frescor do heartbeat 'running' (subtarefa 3 — resgate de zumbi). */
  readonly heartbeatStaleSeconds: number
  /** Janela do heartbeat da LEASE (subtarefa 2 — posdeploy-lease-morte-heartbeat-1). */
  readonly leaseHeartbeatStaleSeconds: number
  /**
   * Delay (ms) do re-enfileiramento após um yield por reativação do pipeline
   * (task-p2-1385, subtarefa 4): histerese anti ping-pong — a mensagem só
   * amadurece no outbox depois deste atraso. Default env
   * MOTOR_POSTDEPLOY_YIELD_REQUEUE_DELAY_MS → 300_000 (5min). Resolvido no
   * construtor SEM novo slot posicional (a assinatura é estável para os testes).
   */
  private readonly yieldRequeueDelayMs: number
  /** Identidade desta instância (${uuid}@${hostname}) gravada em owner_instance (migration 0145, subtarefa 3). */
  private readonly instanceId: string
  readonly timeoutCeilingMs: number
  private readonly postDeployTransport: QueueTransport | null
  /** Console canônico p/ resgate de veredito órfão (subtarefa 2277). Null = sem resgate. */
  private readonly rescueConsoleApi: AnalystConsole | null
  /**
   * Sonda canônica da subtarefa 1, instanciada uma única vez por verificador:
   * o contador de falhas consecutivas POR SESSÃO precisa viver entre ciclos
   * de adjudicação (guard da lane, sweeper e boot) para que "morte confirmada"
   * tenha semântica real (documentação da própria sonda).
   */
  private sessionProbe: ReturnType<typeof createPostDeploySessionProbe> | null = null
  /** Coalescência: guard da lane e sweeper nunca sondam em paralelo (probe dupla). */
  private zombieSweepInFlight: Promise<PostDeployZombieSweepSummary> | null = null

  /**
   * Timeout EFETIVO da auditoria (subtarefa 4): `projeto_motor_config.
   * postdeploy_timeout_ms` (migration 0139, join via projetos_captados.slug)
   * ?? env MOTOR_POSTDEPLOY_TIMEOUT_MS (default 900_000 = 15min), limitado ao
   * teto `min(…, timeoutCeilingMs)`. Teto default 7_200_000 — o launcher é
   * construído com esse teto (start.ts), então um projeto configurado com
   * timeout maior que 900s não é cortado pelos 900s fixos.
   */
  private async resolveEffectiveTimeoutMs(projectSlug: string, slowModelFloorMs = 0): Promise<number> {
    let configured: number | null = null
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { postdeploy_timeout_ms: number | string | null }>>(
        `SELECT pmc.postdeploy_timeout_ms
           FROM projeto_motor_config pmc
           JOIN projetos_captados pc ON pc.id = pmc.projeto_id
          WHERE pc.slug = ?`,
        [projectSlug],
      )
      const raw = rows[0]?.postdeploy_timeout_ms
      if (raw != null) {
        const parsed = Number(raw)
        if (Number.isFinite(parsed) && parsed > 0) configured = Math.trunc(parsed)
      }
    } catch (error) {
      // Coluna ausente (scratch pré-0139) ou falha de leitura: default do env,
      // nunca derrubar a auditoria.
      console.warn('[PostDeployVerifier] Falha ao ler timeout por projeto (usando default):', error instanceof Error ? error.message : String(error))
    }
    const base = configured ?? this.timeoutMs
    const capped = Math.min(base, this.timeoutCeilingMs)
    // Piso 125B (task-p2-1385 subtarefa 5): o piso VENCE o teto genérico —
    // execução lenta legítima nunca é cortada pelo teto de 2h quando a cadeia
    // usa 125B em CPU (requisito Alexandre 29/12/2026: orçamento ≥ 3h).
    return slowModelFloorMs > capped ? slowModelFloorMs : capped
  }

  /** O pool expõe o caminho canônico por outbox (motor_outbox)? */
  private hasOutboxPath(): boolean {
    return typeof (this.pool as { query?: unknown }).query === 'function'
  }

  /**
   * Insere mensagem de retry/gatilho no outbox COM destino explícito na fila
   * dedicada do pós-deploy. Sem isto a mensagem cairia no default
   * 'motor.commands' e o consumidor principal a despacharia de volta ao
   * verifier pelo caminho antigo (e a fila nova ficaria vazia).
   */
  private insertRetryOutbox(
    queryable: Pool | PoolConnection,
    message: QueueMessage,
    options?: { respectMessageTimestamp?: boolean },
  ): Promise<void> {
    return insertOutboxMessage(queryable, message, this.queueName, options)
  }

  /**
   * Lane cheia: reemite a MESMA mensagem para a fila dedicada com timestamp
   * FUTURO (delay da lane). Caminho canônico = outbox (motor_outbox): o
   * OutboxPublisher só publica linhas com `timestamp <= NOW()` — a mensagem
   * fica visível na hora certa sem polling extra. Fallback: transporte
   * direto, agendando o publish com setTimeout (adaptadores sem outbox).
   *
   * Subtarefa 5 (tarefa posdeploy-lane-full-backoff-1) — ANTI-SPAM:
   * a cauda histórica `Date.now()+random` tornava cada ciclo do loop lane-cheia
   * (~5s em produção no incidente c913c9b8, 23/12) uma linha NOVA em
   * motor_outbox e uma linha NOVA em motor_operation_log sem informação nova.
   * Agora:
   *   • motor_outbox — UMA linha por batch+fase, REARMADA via ON DUPLICATE KEY
   *     sobre a chave lógica type+task_id+correlation_id (migration 0094), no
   *     padrão canônico de `DeployRepository.requeueForDeployRetry`: status
   *     volta a 'pending', timestamp = agora+delay, defer_count += 1. A
   *     identidade do ciclo (message_id/execution_id) carrega a cauda
   *     `-d<estado>-n<índice>`: FRESCA a cada ciclo (o dedupe de message_id do
   *     consumidor exige id novo em cada entrega legítima — por isso a chave
   *     lógica é estável no correlation_id, não no id da mensagem), mas
   *     determinística (sem random/reloginho) e de forma estável.
   *   • motor_operation_log / tarefa_eventos — o adiamento é registrado apenas
   *     quando o ESTADO VISÍVEL muda: primeiro adiamento e cada mudança de
   *     nível de backoff (potências de 2 do contador ⇒ O(log N) linhas em N
   *     ciclos, um por nível), mais transições forçadas via `state.extraTokens`
   *     (exaustão 'lane_stuck', stale/órfã). Readiamentos do mesmo nível não
   *     gravam nada.
   * Proteção do incidente 17/12 preservada: `stripLaneFullPrefix` +
   * `stripLaneFullTail` consolidam a cadeia (nenhum empilhamento de prefixo ou
   * de cauda) e todo id passa por `truncateIdUtf8` (≤ 200 bytes, início e
   * cauda preservados, meio cortado).
   */
  private async reemitLaneFull(
    message: QueueMessage,
    /** Estado visível do ciclo de adiamento (subtarefa 5); default mantém o comportamento histórico. */
    state: LaneFullDeferState = {},
  ): Promise<void> {
    const batchId = String(message.payload?.batchId ?? '')
    const reasonCode = state.reasonCode ?? (state.race ? 'postdeploy_lane_full_race' : 'postdeploy_lane_full')
    // Âncoras da chave lógica (subtarefa 5): `i<identidade>` é estável por
    // batch (taskId|batchId canônico; fallback: execution_id original) e
    // `d<estado>` muda apenas quando o conteúdo do adiamento muda (motivo,
    // corrida, tokens de transição). Ciclos equivalentes colidem na MESMA
    // linha do outbox (rearm); transições reais ganham linha própria —
    // unicidade exatamente quando o conteúdo difere.
    const baseExecutionId = stripLaneFullTail(stripLaneFullPrefix(message.executionId))
    const identity = laneFullBatchIdentity({ taskId: message.taskId, payload: message.payload })
    const identitySource = identity === '' || identity === '|' ? `exec:${baseExecutionId}` : identity
    const idToken = createHash('sha1').update(identitySource).digest('hex').slice(0, LANE_FULL_ID_TOKEN_CHARS)
    const stateToken = computeLaneFullDeferSignature({
      category: 'postdeploy_lane_full',
      blockReason: reasonCode,
      extraTokens: state.extraTokens ?? [],
    }).slice(0, LANE_FULL_DEFER_KEY_CHARS)
    const correlationId = `${LANE_FULL_PREFIX}i${idToken}-d${stateToken}`
    const transition = (state.extraTokens ?? []).filter(Boolean).join('+')

    // Índice do adiamento (1-based) lido da linha lógica ANTES do rearm:
    // após o ciclo k-1 a linha está com defer_count = k-2 (incrementado uma
    // vez por reemissão redundante), então o ciclo atual é defer_count + 2.
    // Sem ciclo anterior (primeiro adiamento) ou sem outbox, o contador vem
    // da própria cauda `-n<índice>` do execution_id recebido (fallback de
    // transporte) — determinístico nos dois caminhos, sem reloginho/random.
    let step = 1
    const useOutbox = this.hasOutboxPath()
    if (useOutbox) {
      try {
        const [rows] = await (this.pool as Pool).query<Array<RowDataPacket & { defer_count: number }>>(
          `SELECT defer_count FROM motor_outbox
            WHERE type = ? AND task_id = ? AND correlation_id = ? LIMIT 1`,
          [message.type, message.taskId, correlationId],
        )
        if (rows.length > 0) step = Number(rows[0]?.defer_count ?? 0) + 2
      } catch (error) {
        // Contagem indisponível: trata como primeiro adiamento (visível — o
        // registro conservador nunca perde a transição, só pode repeti-la).
        console.error('[PostDeployVerifier] Falha ao ler contador de adiamentos (assumindo passo 1):', error instanceof Error ? error.message : String(error))
      }
    } else {
      const inherited = /-n(\d+)$/.exec(message.executionId)
      if (inherited) step = Number(inherited[1]) + 2
    }

    const deferredId = truncateIdUtf8(
      `${LANE_FULL_PREFIX}${baseExecutionId}-d${stateToken}-n${step - 1}`,
      MOTOR_OUTBOX_ID_MAX_BYTES,
    )!
    const deferred: QueueMessage = {
      ...message,
      messageId: deferredId,
      executionId: deferredId,
      correlationId,
      // causation_id é coluna varchar(200): o id original também passa pelo
      // mesmo teto (em reemissões já adiadas o messageId tem 200 bytes — sem
      // truncate esta coluna estourava junto, classe do mesmo incidente).
      causationId: truncateIdUtf8(message.messageId, MOTOR_OUTBOX_ID_MAX_BYTES) ?? undefined,
      timestamp: new Date(Date.now() + this.laneRetryDelayMs).toISOString(),
    }

    // ── Auditoria somente por mudança de estado visível (subtarefa 5) ──
    // Potências de 2 do contador = mudanças de nível do backoff exponencial
    // (base·2^nível): primeiro adiamento (1), depois 2, 4, 8, … Em N ciclos
    // isto são O(log N) linhas — o loop de ~5s do incidente c913c9b8 gerava
    // uma por ciclo sem informação nova. Transições semânticas (exaustão/
    // stale) chegam forçadas via extraTokens pelos chamadores.
    if (isLaneFullVisibleStep(step) || transition.length > 0) {
      await this.logOperation(batchId, 'decision', 'skipped', message, {
        reasonCode,
        result: {
          deferCount: step,
          backoffLevel: laneFullBackoffLevel(step),
          ...(step === 1 ? { firstDefer: true } : {}),
          ...(transition ? { transition } : {}),
        },
      })
      await this.safeRecord(batchId, 'postdeploy_lane_full', {
        delayMs: this.laneRetryDelayMs,
        ...(state.race ? { race: true } : {}),
        deferCount: step,
        backoffLevel: laneFullBackoffLevel(step),
      })
    }

    if (useOutbox) {
      try {
        // Await obrigatório: o contrato da lane é "reemissão gravada antes do
        // handle retornar" (fire-and-forget corria com a leitura do outbox em
        // teste e com o crash do processo em produção).
        await this.upsertLaneFullDeferral(deferred, idToken, Math.max(1, Math.round(this.laneRetryDelayMs / 1000)), step - 1)
      } catch (error) {
        console.error('[PostDeployVerifier] Falha ao reemitir mensagem da lane cheia:', error)
      }
      return
    }
    const transport = this.postDeployTransport
    if (!transport) {
      console.error('[PostDeployVerifier] Lane cheia sem outbox/transporte — mensagem descartada:', message.messageId)
      return
    }
    const timer = setTimeout(() => {
      transport.publish(this.queueName, deferred, { messageId: deferred.messageId, persistent: true })
        .catch(error => console.error('[PostDeployVerifier] Falha ao publicar mensagem adiada da lane cheia:', error))
    }, this.laneRetryDelayMs)
    timer.unref?.()
  }

  /**
   * Grava ou REARMA a linha única de adiamento lane-full no motor_outbox
   * (subtarefa 5 — tarefa posdeploy-lane-full-backoff-1). Aproveita a chave
   * única `motor_outbox_logical_key_unique` (type, task_id, correlation_id)
   * da migration 0094: no conflito, a linha existente volta a 'pending' com
   * timestamp futuro, attempt zerado e `defer_count + 1` — sem acumular uma
   * linha nova por ciclo de lane cheia. Padrão canônico espelhado de
   * `DeployRepository.requeueForDeployRetry` (gate de capacidade), inclusive
   * a identidade fresca por ciclo (message_id/execution_id novos evitam o
   * dedupe de message_id do consumidor) e o dedupe das demais linhas
   * 'pending' da MESMA âncora de batch (outros tokens de estado, ex.:
   * corrida → não-corrida): são relíquias que nunca seriam entregues como
   * informação nova; a cadeia viva passa a ser a linha recém-rearmada.
   */
  private async upsertLaneFullDeferral(
    deferred: QueueMessage,
    idToken: string,
    delaySec: number,
    deferCountInsert: number,
  ): Promise<void> {
    await (this.pool as Pool).query(
      `INSERT INTO motor_outbox
         (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp,
          correlation_id, causation_id, status, attempt, defer_count)
       VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), ?, ?, 'pending', 0, ?) AS lane_row
       ON DUPLICATE KEY UPDATE
         message_id = lane_row.message_id,
         execution_id = lane_row.execution_id,
         payload_json = lane_row.payload_json,
         timestamp = DATE_ADD(NOW(), INTERVAL ? SECOND),
         causation_id = lane_row.causation_id,
         status = 'pending',
         attempt = 0,
         published_at = NULL,
         defer_count = motor_outbox.defer_count + 1,
         updated_at = NOW()`,
      [deferred.messageId, deferred.type, this.queueName, deferred.taskId, deferred.executionId,
        JSON.stringify(deferred.payload), delaySec, deferred.correlationId ?? null, deferred.causationId ?? null,
        deferCountInsert, delaySec],
    )
    // Dedupe restrito à âncora 'lane-full-i<token>-' deste batch: nunca toca
    // em reemissões de outros batches, da fila principal ou de outros
    // emissores (retornos INCONCLUSIVO via insertRetryOutbox não carregam a
    // âncora lane-full).
    await (this.pool as Pool).query(
      `DELETE FROM motor_outbox
        WHERE type = ? AND task_id = ? AND destination_queue = ?
          AND status = 'pending'
          AND correlation_id LIKE ? AND correlation_id <> ?`,
      [deferred.type, deferred.taskId, this.queueName, `${LANE_FULL_PREFIX}i${idToken}-%`, deferred.correlationId ?? ''],
    )
  }

  async handle(message: QueueMessage): Promise<void> {
    if (message.type !== 'DEPLOY_BATCH_SUCCEEDED') return
    const batchId = String(message.payload?.batchId ?? '')

    // ── Guardião pré-log (subtarefa 3 da tarefa cadastro-banco-projeto-canonical-1) ──
    // Tudo abaixo roda ANTES do primeiro logOperation. Antes do guardião, uma
    // exceção de banco aqui vazia nua para o QueueConsumer: nack → attempt →
    // DLQ → DlqReconciler (family 'postdeploy') vê a linha pending/ausente e
    // re-enfileira → o MESMO erro de banco se repete — o loop
    // publicar→DLQ→re-enfileirar da investigação 2026-12-22
    // (memory/2026-12-22-investigacao-posdeploy.md), sem nenhuma evidência
    // persistida. O guardião troca a exceção nua por decisão explícita:
    //   • erro de BANCO (evidência mysql2 em isDatabaseFailureError) → guarda
    //     contexto (operação + evento estruturado + chat da tarefa vinculada)
    //     e ACK. Re-publicar sobre banco doente só re-alimenta o loop; a
    //     retomada é level-triggered — bootScan (batch sem linha) e
    //     resumePendingRetries (linha pending) re-dirigem quando o ambiente
    //     voltar.
    //   • erro NÃO-classificado → mesmo contexto e RETHROW: a taxonomia do
    //     consumidor decide (tentativas → DLQ com TerminalFailureHandler).
    //     DLQ consciente, nunca skip silencioso.
    // Claim `false` legítimo (duplicata) continua o skip honesto
    // 'postdeploy_already_claimed' — o que mascarava erro de banco como skip
    // era o catch→false dos claims, agora re-thrown e classificado aqui.
    let preLogStage = 'batch_id_lookup'
    try {
      if (!batchId) {
        preLogStage = 'missing_batch_id_log'
        await this.logError('postdeploy_missing_batch_id', message)
        return
      }

      // Verifica flag independente
      preLogStage = 'active_flag'
      if (!await this.isActive()) {
        preLogStage = 'active_flag_log'
        await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_disabled' })
        return
      }

      // ── Gate de repouso do pipeline (task-p2-1385/2465, subtarefa 3) ──
      // O pós-deploy SÓ inicia com o motor em repouso: sem subtarefas
      // running/delivered/verifying, análise em voo ou test_gate_jobs pendentes.
      // Pipeline ocupado ⇒ NÃO reivindica; reemite a MESMA mensagem via o
      // mecanismo existente de adiamento (backoff exponencial + dedupe por
      // estado visível) com reasonCode 'postdeploy_pipeline_busy'. Retomada é
      // level-triggered: a mensagem reemitida volta a ser consumida e
      // re-checa este gate; bootScan/resumePendingRetries cobrem crashes —
      // nenhum timer novo. Flag reversível sem deploy:
      // motor.postdeploy.require_idle=false desliga o gate (comportamento
      // histórico); falha de leitura NUNCA trava o claim (fail-open).
      preLogStage = 'pipeline_idle'
      if (!await this.pipelineIsIdleForPostDeploy()) {
        await this.reemitLaneFull(message, { reasonCode: 'postdeploy_pipeline_busy' })
        return
      }

      // Guarda da lane PRÓPRIA (subtarefa 3): ANTES do claim, verifica se há
      // vaga na lane de auditoria (MOTOR_POSTDEPLOY_MAX_CONCURRENT). A guarda
      // NUNCA consulta/consume motor_provider_limits (cota do pipeline
      // intocada pela auditoria). Lane cheia → NÃO reivindica o batch e
      // reemite a mesma mensagem para motor.postdeploy com timestamp futuro
      // (o outbox publica quando timestamp <= NOW()).
      preLogStage = 'lane_capacity'
      if (!await this.postDeployLaneHasCapacity()) {
        preLogStage = 'lane_capacity_log'
        // Subtarefa 5: log/evento de adiamento saem DENTRO de reemitLaneFull,
        // apenas em mudança de estado visível (primeiro adiamento, mudança de
        // nível de backoff, transição forçada) — não a cada ciclo ~5s.
        await this.reemitLaneFull(message, { reasonCode: 'postdeploy_lane_full' })
        return
      }

      // Claim atômico: INSERT IGNORE com status pending. Outra instância ou
      // chamada concorrente/repetida não executa segunda verificação.
      // Exceção: mensagem de retry (payload.retry===true, emitida por
      // applyVerdict/retomada do boot scan) — a linha já existe como pending
      // com retry_count>0; o INSERT IGNORE sempre devolvia affectedRows=0 e a
      // verificação morria em 'postdeploy_already_claimed' PARA SEMPRE (evidência
      // do incidente: linha 457 pending/retry_count=1 sem re-execução, mensagem
      // retry publicada 15/12 17:13Z). Claim de retry é um UPDATE condicional
      // atômico pending→running (migration 0138): duplicatas veem 'running' e
      // saltam; órfãs 'running' vencidas são retomadas pelo scan level-triggered.
      const isRetry = message.payload?.retry === true
      preLogStage = isRetry ? 'claim_retry' : 'claim'
      // Claim à prova de morte (tarefa posdeploy-claim-lease-resiliencia-1,
      // subtarefa 2): o execution_id DETERMINÍSTICO da execução que está
      // claimando é persistido NO MESMO UPDATE pending→running junto com a
      // lease curta de intenção. Sem ele (ou em mensagem sem executionId),
      // o comportamento histórico permanece — nunca piora.
      const claimed = isRetry
        ? await this.claimRetryVerification(batchId, String(message.executionId ?? ''))
        : await this.claimVerification(batchId)
      if (!claimed) {
        preLogStage = 'already_claimed_lookup'
        const existing = await this.findVerification(batchId)
        await this.logOperation(batchId, 'decision', 'skipped', message, {
          reasonCode: 'postdeploy_already_claimed',
          result: existing ? { verificationId: existing.id, status: existing.status } : {},
        })
        return
      }

      // ── Primeira rodada: o INSERT IGNORE deixou a linha 'pending' e NINGUÉM a
      // promovia a 'running' (só o claim de retry fazia o CAS) — a tela mostrava
      // 'Pendente' com a sessão do monitor viva, e touchVerificationHeartbeat /
      // recordPostDeployIntent exigem status='running' (heartbeat e lease de
      // intenção nunca gravados na 1ª rodada). Aqui o CAS pending→running é a
      // própria claim: duplicata concorrente vê affectedRows=0 → skip honesto.
      // O retry já promoveu dentro de claimRetryVerification.
      if (!isRetry) {
        preLogStage = 'promote_pending'
        if (!await this.promotePendingToRunning(batchId, String(message.executionId ?? ''))) {
          preLogStage = 'already_claimed_lookup'
          const existing = await this.findVerification(batchId)
          await this.logOperation(batchId, 'decision', 'skipped', message, {
            reasonCode: 'postdeploy_already_claimed',
            result: existing ? { verificationId: existing.id, status: existing.status } : {},
          })
          return
        }
      }

      // Corrida da lane (subtarefa 3): outra auditoria ocupou a vaga entre a
      // guarda acima e o claim. Desfaz o claim pending recém-criado
      // atomicamente e reemite com delay — NUNCA deixar pending permanente.
      // (bootScan cobre o crash entre o DELETE e a reemissão: com a linha
      // removida, pv.id IS NULL e o batch volta a ser reivindicável.)
      preLogStage = 'lane_capacity_race'
      if (!await this.postDeployLaneHasCapacity()) {
        preLogStage = 'lane_capacity_race_log'
        await this.undoPendingClaim(batchId, String(message.executionId ?? ''))
        await this.reemitLaneFull(message, { reasonCode: 'postdeploy_lane_full_race', race: true })
        return
      }
    } catch (error) {
      // handlePreLogFailure retorna (ack) somente quando a falha é de banco;
      // nos demais casos RE-LANÇA após persistir evidência — o return abaixo
      // é alcançável apenas no caminho de ack consciente.
      await this.handlePreLogFailure(batchId, message, error, preLogStage)
      return
    }

    const operationId = randomUUID()
    try {
      await this.logOperation(batchId, 'received', 'executed', message, { operationId })
      // Deploy manual não tem um endpoint ou evidência HTTP produzida pelo
      // motor. A conclusão é deliberadamente positiva e auditável, deixando
      // explícita a responsabilidade da verificação humana.
      if (message.payload?.deployKind === 'manual') {
        await this.safeRecord(batchId, 'postdeploy_manual_verification_required', {
          instruction: 'Verificar manualmente o serviço/projeto após a promoção.',
        })
        await this.persistVerification(batchId, 'consistent', JSON.stringify({ status: 'MANUAL', manualVerificationRequired: true }), 0)
        await this.logOperation(batchId, 'completed', 'succeeded', message, {
          operationId, reasonCode: 'manual_deploy_verification_required',
        })
        return
      }
      await this.runVerification(batchId, message, operationId)
    } catch (error) {
      // Falha do verificador NUNCA bloqueia o pipeline — estado terminal failed.
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[PostDeployVerifier] Falha na verificação do batch ${batchId}:`, detail)
      await this.logOperation(batchId, 'failed', 'failed', message, {
        operationId,
        reasonCode: 'postdeploy_verification_failed',
        result: { error: detail },
      })
      await this.persistVerification(batchId, 'failed', null, 0)
    }
  }

  /**
   * Decisão consciente do guardião pré-log (subtarefa 3 da tarefa
   * cadastro-banco-projeto-canonical-1) para exceções lançadas ANTES do
   * primeiro logOperation do handle(): isActive, guards de lane
   * (postDeployLaneHasCapacity/countLivePostDeployLeases), claims
   * (claimVerification/claimRetryVerification) e a consulta do skip
   * 'postdeploy_already_claimed' (findVerification).
   *
   * Nunca silenciosa: os três registros de contexto (linha de operação em
   * motor_operation_log, evento estruturado no sink de tarefas e mensagem no
   * chat da tarefa vinculada) são tentados SEMPRE, cada um fail-open — um
   * destino de auditoria quebrado não veta a decisão, e a operação usa o
   * sentinela 'unknown' quando o batchId nem chegou confirmado (mesmo
   * precedente de logError). A decisão é explícita e testada nos dois
   * caminhos:
   *   • evidência de BANCO (isDatabaseFailureError) ou infra de conexão
   *     (classifyMotorErrorDetail = 'infra') → RETORNA (consumer faz
   *     ack). A mensagem não é re-publicada — sobre banco doente isso recria o
   *     loop publicar→DLQ→re-enfileirar de 2026-12-22; a retomada
   *     level-triggered (bootScan p/ batch sem linha, resumePendingRetries p/
   *     linha pending) re-dirige o batch quando o ambiente voltar, e o alerta
   *     no chat dá ao humano a visão imediata do que não rodou.
   *   • qualquer outro erro → RE-LANÇA o erro original após a evidência: a
   *     taxonomia do QueueConsumer segue o fluxo terminal (tentativas → DLQ +
   *     TerminalFailureHandler). DLQ deliberada, com rastro — nunca a exceção
   *     nua que virava loop.
   */
  private async handlePreLogFailure(
    batchId: string,
    message: QueueMessage,
    error: unknown,
    stage: string,
  ): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error)
    // Parede de BANCO/INFRA ⇒ ack. 'infra' na taxonomia canônica cobre o erro
    // de conexão do pool (ECONNREFUSED/PROTOCOL_CONNECTION_LOST/…), que não é
    // especificamente de banco mas tem o mesmo destino consciente: sem banco
    // acessível, re-publicar só re-alimenta o loop. isDatabaseFailureError
    // cobre o resto da evidência mysql2 (ER_*/errno+sqlState/mensagem),
    // inclusive os determinísticos (ex.: 1146 'Table … doesn't exist' — a
    // digital do fallback local da investigação 2026-12-22), que viram alerta
    // humano imediato no chat em vez de tentativas queimadas até a DLQ.
    const database = isDatabaseFailureError(error) || classifyMotorErrorDetail(error).kind === 'infra'
    const decision = database ? 'ack' : 'dlq'
    const reasonCode = 'postdeploy_prelog_failure'
    const context = {
      stage,
      batchId: batchId || null,
      messageId: message.messageId,
      taskId: message.taskId ?? null,
      error: detail,
      database,
      decision,
    }
    console.error(
      `[PostDeployVerifier] Falha pré-log (estágio ${stage}) no batch ${batchId || '(sem batchId)'}: ${detail} — decisão: ${decision === 'ack'
        ? 'ack consciente (erro de banco: sem re-publicação; retomada level-triggered re-drive quando o ambiente voltar)'
        : 'DLQ deliberada (erro não-classificado: taxonomia do consumidor roteia)'}`,
    )
    // 1) Linha de operação — mesmo sem batchId confirmado (sentinela
    //    'unknown', precedente de logError). Fail-open: se o banco caiu,
    //    também é ele que recusa este INSERT.
    try {
      await this.logOperation(batchId || 'unknown', 'failed', 'failed', message, {
        reasonCode,
        input: { stage, batchId: batchId || null },
        result: { error: detail, database, decision },
      })
    } catch (logError) {
      console.warn('[PostDeployVerifier] falha ao registrar prelog_failure no operation log (fail-open):', logError instanceof Error ? logError.message : String(logError))
    }
    // 2) Evento estruturado no sink de tarefas (safeRecord já é fail-open).
    await this.safeRecord(batchId || 'unknown', reasonCode, context)
    // 3) Chat da tarefa vinculada — a auditoria não rodou; o humano precisa
    //    saber agora, não quando o batch virar zumbi. Fail-open.
    if (message.taskId) {
      try {
        await this.notifier.notify({
          taskId: message.taskId,
          blockReason: reasonCode,
          summary: `A verificação pós-deploy do batch ${batchId || '(sem batchId)'} falhou antes do primeiro registro (estágio ${stage}; causa: ${database ? 'banco de dados indisponível/inconsistente' : 'erro não classificado'}). Decisão: ${decision === 'ack'
            ? 'ack consciente — nenhuma mensagem re-publicada; a retomada level-triggered re-drive o batch quando o banco voltar'
            : 'DLQ deliberada via taxonomia do consumidor'}. Erro: ${detail}`,
        })
      } catch (notifyError) {
        console.warn('[PostDeployVerifier] falha ao alertar falha pré-log no chat da tarefa (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
      }
    }
    // 4) Decisão consciente: não-DB relança (caminho DLQ); DB retorna (ack).
    if (!database) {
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  private async runVerification(batchId: string, message: QueueMessage, operationId: string): Promise<void> {
    // Carrega contexto do batch (todas as tarefas)
    const tasks = await this.loadBatchTasks(batchId)
    if (tasks.length === 0) {
      await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_no_tasks' })
      return
    }

    // ── Alvo efetivo de banco por tarefa (subtarefa 6 — morte do falso-consistente) ──
    // O verificador só pode atestar consistência contra o banco que o runtime
    // consulta: o cadastro `core.projetos.db_*` é resolvido pelo ponto único da
    // subtarefa 5 (classificarCadastroDbProjeto). Incidente 2026-12-22: a
    // verificação 550 confirmou `prestadores` em `projeto_6241` (convenção)
    // enquanto o CRUD consulta o externo `bdportalemp` — CONSISTENTE mentiroso.
    const alvos = await this.resolverAlvosEfetivos(tasks)

    // ── Resgate de veredito órfão (subtarefa 2277) ────────────────────────
    // Mensagem marcada pela retomada level-triggered (bootScan/resume) para um
    // órfão da primeira rodada: o processo morreu, mas a sessão do Console pode
    // ter SOBREVIVIDO e concluído o veredito. Antes de re-dirigir execução
    // (custo real de missão nova), consulta a sessão pela key persistida pela
    // primitiva `session_create` (coluna monitor_session_key, migration 0141 —
    // mesma fonte do gerador puro da subtarefa 2). Resgatado: applyVerdict
    // direto + evento `postdeploy_orphan_rescued`, SEM nova missão ao monitor.
    // Qualquer outra condição (sem Console injetado, sem key, sessão viva ou
    // sem veredito parseável, erro HTTP) → segue o fluxo atual de
    // re-execução. O re-drive único é garantido porque toda execução concluída
    // persiste verdict_json — e o predicate órfão exige verdict_json IS NULL.
    if (message.payload?.orphan_resume === true) {
      const rescued = await this.rescueOrphanVerdict(batchId, tasks, message, operationId, alvos)
      if (rescued) return
    }

    // Carrega subtarefas, commits e test_runs para cada tarefa
    const context = await this.buildContext(batchId, tasks)

    // Resolve prompt gerenciado
    const prompt = await this.prompts.resolve(batchId, {
      batchId,
      tasks: context.tasks.map(t => ({
        taskId: t.task_id,
        title: t.titulo,
        description: t.descricao,
        criteria: t.criterios_aceite ?? '—',
        subtasks: context.subtasks.get(t.database_task_id) ?? [],
      })),
      commits: context.commits,
      testRuns: context.testRuns,
      deployDiagnostics: context.diagnostics,
      // Seção autoritativa com o alvo resolvido por tarefa (o resolver garante
      // a presença dela no texto final mesmo quando o template DB não tem o
      // marcador — mesmo padrão do postDeployProtocolGuard).
      alvos: montarSecaoAlvosPosDeploy(alvos),
    })

    // Carrega cadeia MONITOR do projeto e registra execução ativa do monitor.
    // task-p2-1116: o modelo inicial da cadeia vai na linha de execução para
    // que o Mapa de agentes exiba o modelo em uso pelo Monitor.
    const monitorExecutionId = buildPostdeployMonitorExecutionId(batchId, Date.now())
    const provider = await this.monitorProvider(tasks[0]!.project_slug)
    const models = await this.monitorModels(tasks[0]!.project_slug)
    // Timeout EFETIVO por projeto (subtarefa 4): coluna ?? env ?? 900s, clamp
    // ao teto. Usado no lease (expires_at = efetivo + 5min) e no deadlineAt do
    // executeTask — o teto do launcher (start.ts) é o mesmo, então o deadline
    // por projeto não é cortado pelos 900s fixos.
    // task-p2-1385 subtarefa 5 (incidente deploy-9de38e59): a família 125B em
    // CPU (qwen3.8-flash-next / llama-cpu-125b) roda naturalmente lenta — quando
    // a cadeia inclui um desses modelos, o orçamento efetivo tem PISO de 3h
    // (acima do teto genérico de 2h), para o watchdog de stall do Gateway não
    // cortar execução legítima com a parede run_timeout de ~3h.
    const slowFloorMs = resolveSlowModelFloorMs(models)
    const timeoutEfetivoMs = await this.resolveEffectiveTimeoutMs(tasks[0]!.project_slug, slowFloorMs)
    // Registro da execução + guarda da lane PRÓPRIA (subtarefa 3). Recusado
    // por lane cheia na corrida (outra auditoria ocupou a vaga após o claim):
    // desfaz o claim pending atomicamente e reemite com delay — nenhum
    // pending permanente (bootScan cobre crash entre o DELETE e a reemissão).
    if (!await this.registerMonitorExecution(monitorExecutionId, tasks[0]!.database_task_id, provider, models[0] ?? null, timeoutEfetivoMs)) {
      await this.undoPendingClaim(batchId, String(message.executionId ?? ''))
      await this.reemitLaneFull(message, { reasonCode: 'postdeploy_lane_full_race', race: true })
      return
    }

    try {
      if (models.length === 0) {
        await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_no_monitor_models' })
        return
      }

      // Executa missão com a cadeia MONITOR
      const execution = {
        taskId: tasks[0]!.task_id,
        databaseTaskId: tasks[0]!.database_task_id,
        projectId: tasks[0]!.projeto_id,
        sessionKind: 'monitor' as const,
        executionId: message.executionId,
        generation: 1,
        projectSlug: tasks[0]!.project_slug,
        repoPath: tasks[0]!.repo_path,
        worktreePath: '', // Verificação pós-deploy não precisa de worktree
        branchName: '',
        baseCommitSha: '',
        // Decisão Alexandre 2026-12-15: o monitor pós-deploy é o MESMO agente do
        // projeto já registrado no Gateway (agentes.openclaw_agent_id — mesma fonte
        // do MonitorResolutionConsumer). O id hardcoded 'monitor-pos-deploy' não
        // existe no openclaw.json: a sessão era criada mas o envio de mensagem
        // morria em HTTP 500 "Unknown agent id", mantendo todo veredito vazio.
        agentId: (tasks[0]!.agent_id || '').trim() || 'biblioteca-global',
        db: null,
        // Resgate de veredito órfão (subtarefa 2277): a primitiva
        // `session_create` notifica a key EXATA no momento da criação — é a
        // única janela em que o vínculo batch→sessão existe com o modelo
        // efetivo da tentativa (a cadeia pode escalar e taskId/executionId da
        // mensagem não são reconstruíveis após restart). Persistida na coluna
        // (migration 0141), a retomada consulta o Console por ela.
        // Fire-and-forget: falha do UPDATE nunca derruba a criação da sessão.
        onSessionCreated: ({ sessionKey }: { sessionId: string; sessionKey: string; model?: string | null }) => {
          void this.persistMonitorSessionKey(batchId, sessionKey)
        },
        // Tentativa de criação (subtarefa 2 — claim à prova de morte): a key
        // PREVISTA e a renovação da lease de intenção são gravadas ANTES do
        // primeiro createSession. Se o processo morrer entre o claim e a
        // criação real, a linha já carrega intenção + lease curta vencível em
        // MINUTOS (a retomada re-pendenciona via predicate de lease expirada,
        // sem esperar os ~20min da janela stale). Fire-and-forget: falha nunca
        // derruba a criação da sessão.
        onSessionCreateAttempt: (info: { sessionKey: string; modelName: string; taskId: string | number; blockerRef: string | number; attempt: number }) => {
          if (!String(info.sessionKey ?? '').trim()) return
          void this.recordPostDeployIntent({
            batchId,
            executionId: String(execution.executionId ?? ''),
            sessionKeyExpected: info.sessionKey,
          })
        },
        // Console API injetada pelo construtor (era literal `null` desde a
        // 1ª implementação — causa raiz dos 109 failed + 54 pending sem
        // veredito em ~2 meses: session_create sem Console esgota a cadeia
        // em ~0s com resposta vazia).
        consoleApi: this.consoleApi,
        logger: console,
      }

      const modelHeartbeat = setInterval(() => {
        void this.updateMonitorExecutionModel(monitorExecutionId, (execution as { model?: string }).model ?? models[0] ?? null, timeoutEfetivoMs).catch(error => {
          console.warn('[PostDeployVerifier] falha ao atualizar modelo da execução:', error instanceof Error ? error.message : String(error))
        })
        // Frescor da linha de verificação (subtarefa 3 — classe 567): renova
        // heartbeat_at SOMENTE enquanto a lease desta execução está dentro do
        // orçamento legítimo (idade < heartbeatStaleSeconds). Executor vivo mas
        // pendurado numa sessão de monitor morta para de renovar após o prazo —
        // a varredura e a guarda da lane passam a tratar a linha como zumbi.
        // Fire-and-forget: falha de heartbeat nunca derruba a missão.
        void this.touchVerificationHeartbeat(batchId, monitorExecutionId).catch(error => {
          console.warn('[PostDeployVerifier] falha ao renovar heartbeat da verificação:', error instanceof Error ? error.message : String(error))
        })
      }, 30_000)
      modelHeartbeat.unref?.()
      // deadlineAt (subtarefa 4): o WorkerLauncher limita o orçamento externo
      // a min(globalTimeoutMs, deadlineAt - now). Sem isto o timeout por
      // projeto nunca chegaria ao launcher (a assinatura só expunha
      // timeoutMs/globalTimeoutMs do config — o teto fixo de 900s cortaria
      // qualquer projeto configurado acima disso).
      const deadlineAt = Date.now() + timeoutEfetivoMs
      let result: WorkerResult
      try {
        result = await this.worker.executeTask(
          execution,
          prompt.text,
          models,
          undefined,
          undefined,
          true, // allowNoChanges
          deadlineAt,
        )
      } finally {
        clearInterval(modelHeartbeat)
      }

      await this.safeRecord(batchId, 'postdeploy_verification_finished', {
        success: result.success,
        attempts: result.attempts,
        model: result.model ?? null,
        error: result.error ?? null,
      })

      // Parede física ≠ veredito do modelo (subtarefa 4): quando o worker
      // devolve success=false com erro de orçamento (compaction/output_limit/
      // run_timeout), o erro é PAREDE FÍSICA — nunca veredito parseado nem
      // persistido. Emite evento + alerta fail-open e segue o caminho de retry
      // dentro de maxRetries (status técnico 'failed' com evidência de parede,
      // não veredito). INCONCLUSIVO-com-raw-vazio mantém o comportamento
      // existente (alerta postdeploy_inconclusive_no_raw).
      if (!result.success) {
        const signature = classifyFailureSignature({ text: result.error ?? null })
        if (isBudgetFailureSignature(signature)) {
          const wallEvidence = {
            signature,
            label: failureSignatureLabel(signature),
            error: result.error ?? null,
            attempts: result.attempts,
            model: result.model ?? null,
          }
          // task-p2-1385 subtarefa 5 (requisito 2): ESPERA ATIVA de "viva e
          // evoluindo" antes da parede. Parede é sentença sobre o RUN, não sobre
          // a SESSÃO: se a sessão do monitor está viva e evoluindo (ou já tem
          // veredito pronto), a parede é RETIDA — a sessão continua e converge
          // pelas varreduras de adoção/resgate. Só morte confirmada (ou ausência
          // de evidência na janela) deixa a parede ser sentenciada.
          const wallHold = await this.holdWallIfSessionAlive(batchId, String(tasks[0]!.task_id ?? ''))
          if (wallHold.hold) {
            await this.logOperation(batchId, 'completed', 'succeeded', message, {
              reasonCode: 'postdeploy_wall_withheld_session_alive',
              result: { signature, outcome: wallHold.outcome ?? null },
            })
            return
          }
          await this.safeRecord(batchId, 'postdeploy_physical_wall', wallEvidence)
          try {
            await this.notifier.notify({
              taskId: tasks[0]!.task_id,
              blockReason: 'postdeploy_physical_wall',
              summary: `Verificação pós-deploy atingiu parede física (${wallEvidence.label}) — NÃO é veredito do modelo (batch ${batchId}). signature=${signature} error=${wallEvidence.error ?? '—'} attempts=${wallEvidence.attempts} model=${wallEvidence.model ?? '—'}.`,
            })
          } catch (notifyError) {
            console.warn('[PostDeployVerifier] falha ao alertar parede física (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
          }
          const currentRow = await this.findVerification(batchId)
          const retryCount = currentRow?.retry_count ?? 0
          if (retryCount < this.maxRetries) {
            // Guard de corrida (task-p2-1385 subtarefa 5, requisito 3): se a
            // sessão reviveu entre a espera e a reemissão, REAPLOVEITAR a sessão
            // viva — não reemitir retry que abriria segunda sessão por cima dela.
            // A linha segue 'running'; a adoção pelas varreduras converge.
            if (wallHold.sessionKey) {
              const reprobe = await this.sessionProbeFor()
                .probe({ sessionId: '', sessionKey: wallHold.sessionKey, agentId: wallHold.agentId })
                .catch(() => null)
              if (reprobe?.status === 'alive') {
                await this.safeRecord(batchId, 'postdeploy_wall_retry_reuses_live_session', {
                  batchId,
                  sessionKey: wallHold.sessionKey,
                  motivo: 'sessao_viva_no_momento_do_retry',
                })
                await this.logOperation(batchId, 'completed', 'succeeded', message, {
                  reasonCode: 'postdeploy_wall_retry_reuses_live_session',
                  result: { signature },
                })
                return
              }
            }
            // Retry técnico dentro do maxRetries (mesmo destino de retry do
            // caminho INCONCLUSIVO): reagenda a missão pelo outbox da fila
            // dedicada; nenhum veredito do modelo é aplicado.
            await this.persistVerification(batchId, 'failed', JSON.stringify({ wall: true, signature }), retryCount + 1)
            await this.safeRecord(batchId, 'postdeploy_physical_wall_rescheduled', { retryCount: retryCount + 1, signature })
            const retryMessage = createQueueMessage({
              type: 'DEPLOY_BATCH_SUCCEEDED',
              taskId: message.taskId,
              executionId: buildPostdeployRetryExecutionId(message.executionId, retryCount + 1),
              correlationId: message.correlationId ?? message.messageId,
              causationId: message.messageId,
              payload: { batchId, retry: true },
            })
            await this.insertRetryOutbox(this.pool, retryMessage)
          } else {
            // Retries esgotados: status técnico failed persistido (sem
            // veredito parseado) e alerta humano já emitido acima.
            await this.persistVerification(batchId, 'failed', JSON.stringify({ wall: true, signature }), retryCount)
          }
          await this.logOperation(batchId, 'failed', 'failed', message, { reasonCode: 'postdeploy_physical_wall', signature })
          return
        }
      }

      // Parse do veredito — todo texto do modelo passa pelo backstop de
      // credenciais ANTES de qualquer persistência/evento/chat (subtarefa 6:
      // "nenhuma credencial em logs/eventos/chat").
      let verdict = sanitizarVereditoPostDeploy(parsePostDeployVerdict(result.response ?? ''))

      // Gate do alvo efetivo (subtarefa 6): CONSISTENTE só sobrevive com os
      // efeitos provados no banco resolvido pelo cadastro. Sem prova (ou com
      // cadastro incompleto, onde o destino é irresolúvel), o veredito é
      // rebaixado para INCONCLUSIVO VISÍVEL — o ciclo de retry/notificação do
      // INCONCLUSIVO cuida do resto; nunca CONSISTENTE falso.
      if (verdict.status === 'CONSISTENTE') {
        const gate = gateConsistenteContraAlvos(textoDoVeredito(verdict), alvos)
        if (!gate.ok) {
          verdict = {
            ...verdict,
            status: 'INCONCLUSIVO',
            bloqueioAlvo: { reasonCode: gate.reasonCode, motivos: gate.motivos },
          }
          await this.safeRecord(batchId, 'postdeploy_consistente_bloqueado_alvo', {
            reasonCode: gate.reasonCode,
            motivos: gate.motivos,
            alvos: alvos.map(rotuloAlvoParaEvento),
          })
          console.warn(
            `[PostDeployVerifier] CONSISTENTE bloqueado pelo gate de alvo (batch ${batchId}, ${gate.reasonCode}): ` +
            gate.motivos.join(' | '),
          )
        }
      }

      // Formato ≠ capacidade: veredito parseável sem ::DONE:: é EVIDÊNCIA.
      // Com o rebrief da subtarefa 2, violação de protocolo não apaga a última
      // resposta da sessão — se o worker devolveu VEREDITO parseável mas
      // success=false (exaustão de tentativas por marcador ausente), o
      // veredito é registrado e aplicado normalmente, com aviso de protocolo
      // auditado. O alerta postdeploy_inconclusive_no_raw abaixo só dispara
      // para raw realmente vazio (comportamento preservado).
      if (!result.success && verdict.parseable) {
        await this.safeRecord(batchId, 'postdeploy_verdict_without_done_marker', {
          verdictStatus: verdict.status,
          attempts: result.attempts,
          model: result.model ?? null,
          error: result.error ?? null,
          responseLength: (result.response ?? '').length,
        })
      }

      // Parede física ≠ veredito do modelo: INCONCLUSIVO com raw vazio significa
      // que o worker não devolveu nenhum caractere (ex.: session_create sem
      // Console API). Emite alerta durável imediato + auditoria com a evidência
      // técnica, sem depender do retry silencioso deixar a verificação pending
      // sem sinal. Falha do alerta é fail-open (nunca bloqueia o pipeline).
      if (verdict.status === 'INCONCLUSIVO' && verdict.raw.trim() === '') {
        const wallEvidence = {
          error: result.error ?? null,
          attempts: result.attempts,
          model: result.model ?? null,
        }
        await this.safeRecord(batchId, 'postdeploy_inconclusive_empty_raw', wallEvidence)
        try {
          await this.notifier.notify({
            taskId: tasks[0]!.task_id,
            blockReason: 'postdeploy_inconclusive_no_raw',
            summary: `Verificação pós-deploy retornou INCONCLUSIVO com resposta vazia — parede física, não veredito do modelo (batch ${batchId}). error=${wallEvidence.error ?? '—'} attempts=${wallEvidence.attempts} model=${wallEvidence.model ?? '—'}.`,
          })
        } catch (notifyError) {
          console.warn('[PostDeployVerifier] falha ao alertar INCONCLUSIVO sem raw (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
        }
      }

      // Persiste verificação — retry_count PRESERVADO (não zerado): a
      // exaustão de retries em applyVerdict compara retry_count com maxRetries,
      // e zerar aqui faria o ciclo INCONCLUSIVO→retry→INCONCLUSIVO nunca
      // esgotar (reemissão infinita de missão do monitor). O defeito era
      // latente porque o claim de retry nunca funcionava — nenhuma execução
      // retryada chegava a este ponto.
      const currentRow = await this.findVerification(batchId)

      // Fim do ciclo estéril (frente 3 da tarefa posdeploy-claim-lease-resiliencia-1,
      // subtarefa 4): INCONCLUSIVO com raw vazio DUAS vezes seguidas não pode mais
      // re-pender indefinidamente — cada reemissão custa uma missão inteira do
      // monitor sem produzir evidência. A segunda ocorrência consecutiva encerra o
      // ciclo: status terminal 'failed', evento + alerta de bloqueio explícito
      // `verification_run_empty` no chat da tarefa e NENHUM retry agendado.
      // Critério conservador: streak SOMENTE entre runs consecutivos do MESMO
      // batch_id; qualquer outro desfecho (veredito parseável, CONSISTENTE ou raw
      // preenchido) zera a contagem. currentRow foi lida ANTES de qualquer escrita
      // deste run — nunca contém o veredito da execução atual.
      if (
        verdict.status === 'INCONCLUSIVO' &&
        verdict.raw.trim() === '' &&
        (() => {
          try {
            const anterior = JSON.parse(currentRow?.verdict_json ?? 'null') as { status?: string; raw?: string } | null
            return anterior != null && typeof anterior === 'object'
              && anterior.status === 'INCONCLUSIVO'
              && typeof anterior.raw === 'string'
              && anterior.raw.trim() === ''
          } catch {
            return false
          }
        })()
      ) {
        await this.persistVerification(batchId, 'failed', JSON.stringify(verdict), currentRow?.retry_count ?? 0)
        await this.safeRecord(batchId, 'postdeploy_verification_run_empty_blocked', {
          blockReason: 'verification_run_empty',
          retryCount: currentRow?.retry_count ?? 0,
          error: result.error ?? null,
          attempts: result.attempts,
          model: result.model ?? null,
        })
        try {
          await this.notifier.notify({
            taskId: tasks[0]!.task_id,
            blockReason: 'verification_run_empty',
            summary: `Verificação pós-deploy estéril duas vezes seguidas (INCONCLUSIVO com resposta vazia) — ciclo encerrado sem novo retry. Batch ${batchId}. Detalhes no evento postdeploy_verification_run_empty_blocked.`,
          })
        } catch (notifyError) {
          console.warn('[PostDeployVerifier] falha ao alertar verification_run_empty (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
        }
        return
      }
      await this.persistVerification(
        batchId,
        this.mapStatus(verdict.status),
        JSON.stringify(verdict),
        currentRow?.retry_count ?? 0,
      )

      // Aplica veredito
      await this.applyVerdict(batchId, verdict, tasks, message, operationId)

      await this.logOperation(batchId, 'completed', 'succeeded', message, {
        operationId,
        result: { 
          verdictStatus: verdict.status,
          taskCount: tasks.length,
          findingCount: verdict.findings.length,
        },
      })
    } finally {
      await this.unregisterMonitorExecution(monitorExecutionId)
    }
  }

  private async applyVerdict(
    batchId: string,
    verdict: PostDeployVerdict,
    tasks: BatchTaskContext[],
    message: QueueMessage,
    operationId: string,
  ): Promise<void> {
    if (verdict.status === 'CONSISTENTE') {
      // Apenas registra o resultado
      await this.safeRecord(batchId, 'postdeploy_consistente', {
        findingCount: verdict.findings.length,
      })
      return
    }

    if (verdict.status === 'INCONCLUSIVO') {
      // Reagenda uma vez, depois notifica humano
      const verification = await this.findVerification(batchId)
      if (verification && verification.retry_count < this.maxRetries) {
        await this.persistVerification(batchId, 'pending', JSON.stringify(verdict), verification.retry_count + 1)
        await this.safeRecord(batchId, 'postdeploy_inconclusivo_rescheduled', {
          retryCount: verification.retry_count + 1,
        })
        // Enqueue retry
        const retryMessage = createQueueMessage({
          type: 'DEPLOY_BATCH_SUCCEEDED',
          taskId: message.taskId,
          executionId: buildPostdeployRetryExecutionId(message.executionId, verification.retry_count + 1),
          correlationId: message.correlationId ?? message.messageId,
          causationId: message.messageId,
          payload: { batchId, retry: true },
        })
        await this.insertRetryOutbox(this.pool, retryMessage)
      } else {
        // Notifica humano
        await this.notifier.notify({
          taskId: tasks[0]!.task_id,
          blockReason: 'postdeploy_inconclusivo',
          summary: `Verificação pós-deploy inconclusiva após ${this.maxRetries} tentativas. Batch ${batchId}.`,
        })
        await this.safeRecord(batchId, 'postdeploy_inconclusivo_notified', {})
      }
      return
    }

    // INCONGRUENTE: cria tarefas corretivas (com anti-loop)
    for (const finding of verdict.findings) {
      const task = tasks.find(t => t.task_id === finding.taskId)
      if (!task) continue

      // Anti-loop: verifica contagem de correções para esta tarefa
      const count = await this.countCorrections(task.task_id)
      if (count >= this.maxCorrectionsPerTask) {
        // Notifica humano com histórico
        await this.notifier.notify({
          taskId: task.task_id,
          blockReason: 'postdeploy_anti_loop',
          summary: `Máximo de ${this.maxCorrectionsPerTask} correções atingido para tarefa ${task.task_id}. Finding: ${finding.description}`,
        })
        await this.safeRecord(batchId, 'postdeploy_anti_loop_triggered', {
          taskId: task.task_id,
          correctionCount: count,
          finding: finding.description,
        })
        continue
      }

      // Cria tarefa de correção (pausada)
      const correctionTaskId = await this.createCorrectionTask(
        task,
        finding,
        batchId,
        verdict,
      )

      // Falha COM exceção: registrada no próprio catch de createCorrectionTask
      // (motor_operation_log + alerta humano), onde o erro original está vivo.
      // Cobrimos também o retorno defensivo null SEM exceção (não deveria ocorrer).
      if (!correctionTaskId) {
        await this.reportCorrectionTaskFailure(
          batchId,
          task,
          finding,
          new Error('createCorrectionTask retornou null sem exceção'),
        )
        continue
      }

      await this.safeRecord(batchId, 'postdeploy_correction_task_created', {
        originTaskId: task.task_id,
        correctionTaskId,
        severity: finding.severity,
        finding: finding.description,
      })

      // Notifica humano (severity baixa pode só notificar)
      if (finding.severity !== 'low') {
        await this.notifier.notify({
          taskId: task.task_id,
          blockReason: 'postdeploy_incongruente',
          summary: `Tarefa corretiva ${correctionTaskId} criada para ${task.task_id}: ${finding.description}`,
        })
      }
    }
  }

  private async createCorrectionTask(
    originTask: BatchTaskContext,
    finding: PostDeployFinding,
    batchId: string,
    verdict: PostDeployVerdict,
  ): Promise<string | null> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()

      // External_id canônico compacto (≤64 chars/bytes — tarefas.external_id;
      // subtarefa 2 / classe 1320): título e descrição da mesma INSERT também
      // levam teto por bytes da coluna destino (varchar(200) / TEXT 65535).
      const { externalId, titulo, descricao } = composeCorrectionTaskInsert({
        originTask,
        finding,
        verdict,
        batchId,
      })

      // Insere tarefa pausada. `tarefas` NÃO tem coluna `status` física —
      // status é derivado (DerivedTaskStatusResolver); tarefa nova ⇒ 'planned'.
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO tarefas
           (external_id, projeto_id, titulo, descricao, tipo, paused_at, created_at, updated_at)
         VALUES
           (?, ?, ?, ?, 'desenvolvimento', NOW(), NOW(), NOW())`,
        [
          externalId,
          originTask.projeto_id,
          titulo,
          descricao,
        ],
      )

      const databaseTaskId = result.insertId

      // Evento created com ator monitor-pos-deploy
      const createdEvent = createQueueMessage({
        type: 'TASK_CREATED',
        taskId: externalId,
        executionId: boundedPostdeployId(`postdeploy-${batchId}`),
        correlationId: undefined,
        causationId: undefined,
        payload: {
          databaseTaskId,
          originTaskId: originTask.task_id,
          actor: 'monitor-pos-deploy',
          batchId,
          findingSeverity: finding.severity,
        },
      })
      await insertOutboxMessage(connection, createdEvent)

      // Evento TASK_RESUME_REQUESTED para retomar a tarefa
      const resumeEvent = createQueueMessage({
        type: 'TASK_RESUME_REQUESTED',
        taskId: externalId,
        executionId: boundedPostdeployId(`postdeploy-resume-${batchId}`),
        correlationId: undefined,
        causationId: createdEvent.messageId,
        payload: {
          databaseTaskId,
          resumedBy: 'monitor-pos-deploy',
        },
      })
      await insertOutboxMessage(connection, resumeEvent)

      await connection.commit()
      return externalId
    } catch (error) {
      await connection.rollback()
      console.error(`[PostDeployVerifier] Falha ao criar tarefa corretiva:`, error)
      // Subtarefa 4 — registra em motor_operation_log + alerta humano aqui,
      // onde o erro ORIGINAL ainda está vivo (o chamador só vê null).
      await this.reportCorrectionTaskFailure(batchId, originTask, finding, error)
      return null
    } finally {
      connection.release()
    }
  }

  private async countCorrections(originTaskId: string): Promise<number> {
    const [rows] = await this.pool.query<CorrectionCount[]>(
      `SELECT COUNT(*) AS correction_count
         FROM tarefas
        WHERE descricao LIKE ? AND tipo = 'desenvolvimento'`,
      [`%Tarefa origem: ${originTaskId}%`],
    )
    return rows[0]?.correction_count ?? 0
  }

  private async persistVerification(
    batchId: string,
    status: string,
    verdictJson: string | null,
    retryCount: number,
  ): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO motor_postdeploy_verifications
           (batch_id, status, verdict_json, retry_count, created_at, updated_at)
         VALUES
           (?, ?, ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE
           status = VALUES(status),
           verdict_json = VALUES(verdict_json),
           retry_count = VALUES(retry_count),
           updated_at = NOW()`,
        [batchId, status, verdictJson, retryCount],
      )
    } catch (error) {
      console.error(`[PostDeployVerifier] Falha ao persistir verificação:`, error)
      // Subtarefa 4 — observabilidade das falhas silenciosas pós-deploy:
      // a falha de INSERT em motor_postdeploy_verifications deixava rastro
      // apenas no stdout do container. Registra em motor_operation_log com
      // reason_code próprio e o erro preservado como detail; logar é sempre
      // fail-open (nunca pode derrubar o fluxo que já está em recuperação).
      await this.logPersistFailure(batchId, status, retryCount, error)
    }
  }

  /**
   * Observabilidade da falha de persistência do veredito (subtarefa 4):
   * grava linha 'failed'/'failed' em motor_operation_log com reason_code
   * `postdeploy_persist_failed` e a mensagem original do erro preservada.
   * Fail-open: uma falha de auditoria não pode agravar a falha que ela reporta.
   */
  private async logPersistFailure(
    batchId: string,
    status: string,
    retryCount: number,
    error: unknown,
  ): Promise<void> {
    try {
      const message = createQueueMessage({
        type: 'DEPLOY_BATCH_SUCCEEDED',
        taskId: batchId,
        executionId: boundedPostdeployId(`persist-failed-${batchId}`),
        correlationId: undefined,
        causationId: undefined,
        payload: { batchId },
      })
      await this.logOperation(batchId, 'failed', 'failed', message, {
        reasonCode: 'postdeploy_persist_failed',
        input: { targetTable: 'motor_postdeploy_verifications', status, retryCount },
        result: { error: error instanceof Error ? error.message : String(error) },
      })
    } catch (logError) {
      console.warn('[PostDeployVerifier] falha ao registrar persist_failed no operation log (fail-open):', logError instanceof Error ? logError.message : String(logError))
    }
  }

  /**
   * Observabilidade da falha de criação da tarefa corretiva (subtarefa 4):
   * grava linha 'failed'/'failed' em motor_operation_log com reason_code
   * `postdeploy_correction_task_failed` e dispara alerta humano — a entrega
   * do finding INCONGRUENTE foi perdida se ninguém corrigir. Ambos fail-open.
   */
  private async reportCorrectionTaskFailure(
    batchId: string,
    task: BatchTaskContext,
    finding: PostDeployFinding,
    error: unknown,
  ): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error)
    try {
      const message = createQueueMessage({
        type: 'DEPLOY_BATCH_SUCCEEDED',
        taskId: batchId,
        executionId: boundedPostdeployId(`correction-failed-${batchId}`),
        correlationId: undefined,
        causationId: undefined,
        payload: { batchId, originTaskId: task.task_id },
      })
      await this.logOperation(batchId, 'failed', 'failed', message, {
        reasonCode: 'postdeploy_correction_task_failed',
        input: { targetTable: 'tarefas', originTaskId: task.task_id, severity: finding.severity },
        result: { error: detail },
      })
    } catch (logError) {
      console.warn('[PostDeployVerifier] falha ao registrar correction_task_failed no operation log (fail-open):', logError instanceof Error ? logError.message : String(logError))
    }
    // Alerta humano além do log: a perda de entrega exige intervenção.
    try {
      await this.notifier.notify({
        taskId: task.task_id,
        blockReason: 'postdeploy_correction_task_failed',
        summary: `Falha ao criar tarefa corretiva pós-deploy para ${task.task_id} (batch ${batchId}, severidade ${finding.severity}). Finding não corrigido — erro: ${detail}`,
      })
    } catch (notifyError) {
      console.warn('[PostDeployVerifier] falha ao alertar correção perdida (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
    }
  }

  private async findVerification(batchId: string): Promise<VerificationState | null> {
    const [rows] = await this.pool.query<VerificationState[]>(
      `SELECT id, status, verdict_json, retry_count,
              claim_execution_id, intent_lease_expires_at, session_key_expected,
              monitor_session_key, created_at, updated_at
         FROM motor_postdeploy_verifications
        WHERE batch_id = ?
        LIMIT 1`,
      [batchId],
    )
    return rows[0] ?? null
  }

  /**
   * Claim atômico de verificação para um batch_id.
   *
   * Usa INSERT IGNORE apoiado na unique key uk_batch_id: se nenhuma linha
   * existir, insere com status='pending' (claim bem-sucedido); se já existir
   * (outra instância ou verificação completa), não altera nada e retorna false.
   *
   * Isso substitui a janela consulta-antes-de-inserção que permitia race
   * condition entre findVerification() e persistVerification().
   *
   * Guardião pré-log (subtarefa 3 da tarefa cadastro-banco-projeto-canonical-1):
   * o catch costumava devolver `false` — e o handle interpretava o `false` como
   * duplicata, registrando o skip 'postdeploy_already_claimed'. Erro de banco
   * ficava mascarado de skip silencioso (e a mensagem seguia viva para o loop
   * publicar→DLQ→re-enfileirar). Agora a exceção do pool é RE-LANÇADA sem
   * engolir: `false` voltou a significar SOMENTE 'já reivindicado', e falha de
   * infra vira falha classificada no handle() (handlePreLogFailure).
   */
  private async claimVerification(batchId: string): Promise<boolean> {
    let result: ResultSetHeader
    try {
      ;[result] = await this.pool.query<ResultSetHeader>(
        `INSERT IGNORE INTO motor_postdeploy_verifications
           (batch_id, status, created_at, updated_at, heartbeat_at)
         VALUES (?, 'pending', NOW(), NOW(), NOW())`,
        [batchId],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha no claim atômico (relançada p/ guardião pré-log):', error)
      throw error
    }
    return result.affectedRows > 0
  }

  /**
   * Promoção pending→running — compare-and-swap atômico (migration 0138).
   *
   * Extraído para método próprio (tarefa task-p2-1385, subtarefa 1): a PRIMEIRA
   * rodada também precisa promover a linha pending→running (o INSERT IGNORE do
   * claimVerification deixava a linha 'pending' durante toda a sessão do
   * monitor — a tela mostrava 'Pendente' com a execução viva, e o heartbeat /
   * a intenção de claim só casavam em status='running'). Mesmo UPDATE CAS dos
   * dois caminhos: quem chama decide a mensagem de erro do catch.
   */
  private async promotePendingToRunning(batchId: string, executionId?: string): Promise<boolean> {
    let result: ResultSetHeader
    const intentLeaseTtlSeconds = resolvePostDeployIntentLeaseTtlSeconds()
    // Intenção persistida NO MESMO ponto do claim pending→running (tarefa
    // posdeploy-claim-lease-resiliencia-1, subtarefa 2 — protocolo à prova de
    // morte). O UPDATE condicional casa SOMENTE em status='pending': a própria
    // CAS é o gate atômico; as colunas de intenção são escritas junto para que
    // um processo morto entre o claim e a criação da sessão deixe rastro com
    // lease curta (intent_lease_expires_at) — retomada re-pendenciona/resgata
    // em MINUTOS, sem esperar os ~20min da janela stale.
    const hasExecutionId = executionId !== undefined && executionId.length > 0
    const intentColumns = hasExecutionId
      ? `, claim_execution_id = ?, session_key_expected = NULL,
            intent_lease_expires_at = DATE_ADD(NOW(), INTERVAL ${intentLeaseTtlSeconds} SECOND)`
      : ''
    try {
      ;[result] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications
            SET status = 'running', heartbeat_at = NOW(), updated_at = NOW()${intentColumns}
          WHERE batch_id = ?
            AND status = 'pending'`,
        hasExecutionId ? [boundedPostdeployId(executionId!, 200), batchId] : [batchId],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha no CAS pending→running (relançada p/ guardião pré-log):', error)
      throw error
    }
    return result.affectedRows > 0
  }

  /**
   * Claim de RETROADA — compare-and-swap atômico pending→running (migration 0138).
   *
   * Mensagem `DEPLOY_BATCH_SUCCEEDED` com `payload.retry===true` chega sobre
   * uma linha que o INSERT IGNORE não consegue reivindicar (unique key em
   * batch_id ⇒ affectedRows=0 ⇒ skip 'postdeploy_already_claimed' — a linha
   * 457 do incidente ficou pending/retry_count=1 para sempre). O UPDATE
   * condicional casa SOMENTE em status='pending': a transição pending→running
   * é a claim — mensagens duplicadas ou instâncias concorrentes veem 'running'
   * (WHERE não casa ⇒ affectedRows=0) e desistem, SEM depender de resolução de
   * relógio (a CAS por updated_at seria loteria: DATETIME de resolução de
   * segundo, incidente re-executando no mesmo segundo do claim).
   *
   * retry_count>0 deixou de ser filtro do claim (subtarefa 2277): o órfão do
   * restart de 17/12 (17:18:59 UTC) é justamente pending/retry_count=0 — a
   * primeira execução claimou via INSERT IGNORE e morreu SEM re-pendenciar.
   * Quem passa a restringir o histórico é a VARREDURA (janela de 48h do
   * finished_at + janela stale do updated_at + lease viva em
   * motor_active_executions), nunca o claim; linhas terminal
   * ('consistent'/'failed'/...) nunca casam aqui porque só scan de
   * pending/running as alcança.
   *
   * heartbeat_at = NOW() (subtarefa 3 — posdeploy-lane-full-backoff-1): toda
   * claim que INICIA execução grava o marcador de frescor na própria linha
   * (migration 0143). É a âncora do resgate de 'running' órfã: sem heartbeat
   * renovado pelo dono vivo dentro do prazo (heartbeatStaleSeconds), a linha é
   * tratada como zumbi pela varredura e pela guarda da lane — nunca por claim
   * manual.
   *
   * O terminal é escrito por persistVerification(); INCONCLUSIVO regrava
   * 'pending' com retry_count+1 (applyVerdict), liberando a claim para o
   * próximo retry. Órfã 'running' (processo morto no meio) é re-pendenciada
   * por resetStaleRunningVerification() na retomada level-triggered.
   *
   * Exceção do pool é RE-LANÇADA (mesma regra do claimVerification: catch→false
   * mascarava erro de banco como 'already_claimed'; o guardião pré-log do
   * handle classifica — subtarefa 3, cadastro-banco-projeto-canonical-1).
   */
  private async claimRetryVerification(batchId: string, executionId?: string): Promise<boolean> {
    try {
      // Mesmo CAS do caminho da primeira rodada (promotePendingToRunning):
      // pending→running com heartbeat e lease de intenção no mesmo UPDATE.
      return await this.promotePendingToRunning(batchId, executionId)
    } catch (error) {
      console.error('[PostDeployVerifier] Falha no claim de retry (relançada p/ guardião pré-log):', error)
      throw error
    }
  }

  /**
   * Janela de graça de uma execução em 'running': timeoutMs do worker + 5 min
   * de margem (registro do monitor, writes de auditoria, skew de relógio).
   * Abaixo dela, uma linha 'running' é considerada execução VIVA e nenhum
   * scan a toca — é isso que impede o boot scan/retomada de duplicar uma
   * verificação em andamento ao trocar claims entre instâncias.
   */
  private get staleRunningMinutes(): number {
    return Math.ceil(this.timeoutMs / 60_000) + 5
  }

  /**
   * Re-pendencia uma linha 'running' ÓRFÃ (morto com o processo) — UPDATE
   * condicional atômico. Três formas de órfã casam:
   *  1. janela clássica: status='running' AND updated_at vencido além de
   *     staleRunningMinutes (~20min) — comportamento histórico;
   *  2. lease de INTENÇÃO expirada (migration 0142): processo morto entre o
   *     claim e a criação da sessão deixa `intent_lease_expires_at` vencer em
   *     MINUTOS (TTL MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS, default 120s) com
   *     `updated_at` novo — alcançada SEM esperar a janela longa; a guarda de
   *     dono vivo mora nos scans que resgatam (NOT EXISTS lease viva), aqui a
   *     CAS só exige a expiração da própria intenção;
   *  3. heartbeat vencido (subtarefa 3 — posdeploy-lane-full-backoff-1): linha
   *     com heartbeat_at gravado pelo mecanismo e vencido além de
   *     heartbeatStaleSeconds é zumbi MESMO com updated_at/lease vivos — classe
   *     567. Linhas pré-mecanismo (heartbeat NULL) mantêm as janelas anteriores.
   * Duas instâncias na varredura: o vencedor do UPDATE segue para
   * claimRetryVerification(); a perdedora vê affectedRows=0 e desiste. Execução
   * viva nunca casa — a claim não é quebrada. retry_count>0 deixou de ser filtro
   * (subtarefa 2277). Nunca claim manual.
   */
  private async resetStaleRunningVerification(batchId: string): Promise<boolean> {
    try {
      const [result] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications pv
            SET pv.status = 'pending', pv.updated_at = NOW()
          WHERE pv.batch_id = ?
            AND pv.status = 'running'
            AND (
              pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
              OR (pv.intent_lease_expires_at IS NOT NULL AND pv.intent_lease_expires_at < NOW())
              OR ${PostDeployVerifier.STALE_RUNNING_HEARTBEAT_SQL}
            )`,
        [batchId, this.staleRunningMinutes, this.heartbeatStaleSeconds],
      )
      return result.affectedRows > 0
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao re-pendenciar running órfã:', error)
      return false
    }
  }

  /**
   * Guarda de "dono vivo" para a claim-cremação (subtarefa 3) — a MESMA
   * disciplina de `resetStaleRunningVerification`: mora no SELECT e em cada
   * UPDATE CAS, porque entre a leitura e a cremação o dono pode ter seguido
   * vivo. Duas camadas:
   *  1. lease de INTENÇÃO (migration 0142) ainda vigente ⇒ claim recente,
   *     dono presumidamente vivo (a janela claim→registerMonitorExecution é
   *     coberta por ela; vencida em minutos, TTL MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS);
   *  2. nenhuma lease viva em motor_active_executions (phase
   *     'postdeploy_monitor', prefixo `postdeploy-<batchId>-` comparado por
   *     LEFT + CHAR_LENGTH exato) ⇒ o processo que claimou morreu (registro
   *     happens antes de qualquer session_create e o heartbeat renova
   *     expires_at até o fim da execução).
   */
  private static readonly CREMATION_NO_LIVE_OWNER_SQL = `
            AND (pv.intent_lease_expires_at IS NULL OR pv.intent_lease_expires_at < NOW())
            AND NOT EXISTS (
              SELECT 1 FROM motor_active_executions mae
               WHERE mae.phase = 'postdeploy_monitor'
                 AND mae.expires_at > NOW()
                 AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
            )`

  /**
   * Claim-cremação determinística (tarefa posdeploy-claim-lease-resiliencia-1,
   * subtarefa 3) — predicado PARALELO à janela longa de stale.
   *
   * Linha 'running' cuja sessão NÃO existe no Console (describe → HTTP 404,
   * `isSessionNotFoundError`) E sem dono vivo (guarda CREMATION_NO_LIVE_OWNER_SQL)
   * = claim queimado: re-pende IMEDIATAMENTE com retry_count+1, SEM esperar
   * staleRunningMinutes (~20min). Incidente 22/12 (memory/2026-12-22-investigacao-posdeploy.md):
   * restart do MySQL derrubou o motor entre claim e criação de sessão; as
   * linhas 555/559/563 ficaram 'running' com sessão 404 em ciclo estéril — a
   * janela longa e a lease de intenção resgatam SEM re-execução, mas nada
   * LIMITAVA o ciclo; aqui cada cremação consome um retry e a exaustão
   * terminaliza.
   *
   * Conservador por construção:
   *  - sem `rescueConsoleApi` injetado ⇒ no-op (fallback: comportamento de
   *    hoje — janela longa + predicate de lease da subtarefa 2);
   *  - linha sem key (nem monitor_session_key nem session_key_expected, os
   *    rastros gravados pela subtarefa 2) ⇒ não é candidata (sem describe não
   *    há certeza; o vencimento da lease cuida);
   *  - describe OK (sessão VIVA) ⇒ NUNCA crema; erro NÃO-404 (transiente,
   *    5xx, rede, parse) ⇒ NUNCA crema — sem certeza absoluta de que a sessão
   *    morreu, o claim fica intacto;
   *  - a adjudicação vive no CAS de cada UPDATE (não só no SELECT): dono vivo
   *    surgido entre a leitura e a cremação faz o UPDATE não casar.
   *
   * Limite: o CAS de re-pendência exige `retry_count < maxRetries` (mesmo
   * gate de applyVerdict). Na exaustão, desfecho TERMINAL explícito — status
   * técnico 'failed' (mesma forma da parede física, veredito antigo
   * preservado via COALESCE) + alerta humano + auditoria; nunca re-pende
   * indefinidamente e nenhuma varredura posterior toca linha terminal.
   *
   * A re-pendência NÃO publica mensagem aqui: pending + retry_count>0 casa no
   * predicate clássico da MESMA varredura que chama este método
   * (bootScan/resumePendingRetries executam-no ANTES do SELECT principal),
   * então o re-drive segue o caminho único já testado (sem duplicar outbox).
   * Nunca lança: erro de consulta/Console vira log e a varredura continua.
   */
  async cremateBurnedClaims(): Promise<number> {
    if (!this.rescueConsoleApi) return 0
    let cremated = 0
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & {
        batch_id: string
        retry_count: number | null
        claim_execution_id: string | null
        session_key: string | null
        primary_task_id: string | null
      }>>(
        `SELECT pv.batch_id,
                pv.retry_count,
                pv.claim_execution_id,
                -- Key do describe: a REAL criada pela primitiva (0141) ou a PREVISTA
                -- gravada pelo hook da tentativa (0142) — ambas fontes da subtarefa 2.
                COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key,
                ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('pv.batch_id')} AS primary_task_id
           FROM motor_postdeploy_verifications pv
           JOIN deploy_batches db ON db.batch_id = pv.batch_id
          WHERE db.status = 'succeeded'
            AND db.finished_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
            AND pv.status = 'running'
            AND COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) IS NOT NULL
            ${PostDeployVerifier.CREMATION_NO_LIVE_OWNER_SQL}`,
      )
      if (rows.length === 0) return 0

      for (const row of rows) {
        const batchId = String(row.batch_id)
        const sessionKey = String(row.session_key ?? '').trim()
        if (!sessionKey) continue

        // agentId COM indicação de confiança (task-p2-1385 subtarefa 5 — causa-raiz
        // do incidente deploy-9de38e59): describe é keyed por key+agentId e um 404
        // sob agente NÃO-confiável não é morte (fallback 'biblioteca-global' vs.
        // sessão que vivia em 'programador-senior').
        const probeAgent = await this.resolveProbeAgent(batchId)
        const agentId = probeAgent.agentId

        // O predicado determinístico é o describe: só o 404 CANÔNICO
        // (`Console HTTP 404: …`, ConsoleHttpApi.request) prova que a sessão
        // não existe — E apenas quando o agente usado é confiável. Sessão viva
        // ou erro incerto ⇒ nunca crema.
        try {
          await this.rescueConsoleApi.getSessionStatus({ sessionId: '', sessionKey, agentId })
          continue
        } catch (error) {
          if (!isSessionNotFoundError(error)) {
            console.warn(`[PostDeployVerifier] Claim-cremação — describe incerto p/ batch ${batchId} (fallback: janela longa + lease):`, error instanceof Error ? error.message : String(error))
            continue
          }
          if (!probeAgent.trusted) {
            // 404 sob agente não-confiável: ausência de evidência sob agente
            // errado — NÃO crema; o próximo ciclo re-decide com o agente resolvido.
            await this.safeRecord(batchId, 'postdeploy_cremation_skipped_untrusted_agent', {
              batchId,
              sessionKey,
              agentId,
              motivo: 'describe_404_sob_agente_nao_confianca',
            })
            continue
          }
        }

        const outcome = await this.cremateOrTerminalizeClaim(batchId)
        if (outcome === 'skipped') continue
        cremated += 1
        const executionId = String(row.claim_execution_id ?? '').trim()
        const retryCount = Number(row.retry_count ?? 0)
        if (outcome === 'cremated') {
          await this.safeRecord(batchId, 'postdeploy_claim_cremation', {
            batchId,
            executionId: executionId || null,
            sessionKey,
            motivo: 'console_404_sem_lease_viva',
            retryCount: retryCount + 1,
            maxRetries: this.maxRetries,
          })
          console.warn(`[PostDeployVerifier] Claim-cremação: batch ${batchId} re-pendente com retry_count=${retryCount + 1}/${this.maxRetries} — sessão ${sessionKey} 404 no Console sem dono vivo`)
        } else {
          await this.safeRecord(batchId, 'postdeploy_claim_cremation_exhausted', {
            batchId,
            executionId: executionId || null,
            sessionKey,
            motivo: 'console_404_sem_lease_viva',
            retryCount,
            maxRetries: this.maxRetries,
          })
          console.warn(`[PostDeployVerifier] Claim-cremação EXAUSTO retries: batch ${batchId} terminalizado 'failed' (retry_count=${retryCount} >= maxRetries=${this.maxRetries})`)
          try {
            await this.notifier.notify({
              taskId: String(row.primary_task_id ?? '').trim() || batchId,
              blockReason: 'postdeploy_claim_cremation_exhausted',
              summary: `Claim pós-deploy queimado re-pendente desde sempre no mesmo padrão (sessão ${sessionKey} → 404 no Console, sem lease viva) após ${retryCount} retry(ies) (máx ${this.maxRetries}). Verificação terminalizada como 'failed' técnico sem re-pendência (batch ${batchId}).`,
            })
          } catch (notifyError) {
            console.warn('[PostDeployVerifier] falha ao alertar cremação exausta (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
          }
        }
      }
    } catch (error) {
      // Cremação nunca derruba a varredura que a chama (boot/startup) — o
      // fallback (janela longa + lease) segue válido independente daqui.
      console.error('[PostDeployVerifier] Claim-cremação determinística falhou:', error)
    }
    return cremated
  }

  /**
   * CAS da claim-cremação (subtarefa 3) — dois UPDATEs atômicos, na ordem:
   *  1. re-pendência com retry_count+1 (dentro do limite `retry_count <
   *     maxRetries`); limpa as colunas de INTENÇÃO da claim queimada
   *     (execution_id/session_key_expected/lease) — a próxima claim grava as
   *     suas; monitor_session_key é PRESERVADA como ancora de describe e
   *     evidência (a próxima criação real a regrava);
   *  2. exaustão (`retry_count >= maxRetries`): desfecho terminal 'failed'
   *     técnico com marcador no verdict_json (COALESCE preserva veredito
   *     antigo como evidência), nunca mais alcançada por scan algum
   *     (predicates exigem pending/running).
   * Ambos carregam a guarda de dono vivo: corrida com claim/registro recente
   * faz o UPDATE não casar (⇒ 'skipped', nenhuma linha tocada).
   */
  private async cremateOrTerminalizeClaim(
    batchId: string,
  ): Promise<'cremated' | 'terminal' | 'skipped'> {
    try {
      const [cremated] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications pv
            SET pv.status = 'pending',
                pv.retry_count = pv.retry_count + 1,
                pv.claim_execution_id = NULL,
                pv.session_key_expected = NULL,
                pv.intent_lease_expires_at = NULL,
                pv.updated_at = NOW()
          WHERE pv.batch_id = ?
            AND pv.status = 'running'
            AND pv.retry_count < ?
            ${PostDeployVerifier.CREMATION_NO_LIVE_OWNER_SQL}`,
        [batchId, this.maxRetries],
      )
      if (cremated.affectedRows > 0) return 'cremated'

      const [terminal] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications pv
            SET pv.status = 'failed',
                pv.verdict_json = COALESCE(pv.verdict_json, ?),
                pv.claim_execution_id = NULL,
                pv.session_key_expected = NULL,
                pv.intent_lease_expires_at = NULL,
                pv.updated_at = NOW()
          WHERE pv.batch_id = ?
            AND pv.status = 'running'
            AND pv.retry_count >= ?
            ${PostDeployVerifier.CREMATION_NO_LIVE_OWNER_SQL}`,
        [
          JSON.stringify({ claimBurned: true, motivo: 'console_404_sem_lease_viva' }),
          batchId,
          this.maxRetries,
        ],
      )
      if (terminal.affectedRows > 0) return 'terminal'
      return 'skipped'
    } catch (error) {
      console.error('[PostDeployVerifier] Falha no CAS da claim-cremação:', error)
      return 'skipped'
    }
  }

  /**
   * Predicate SQL — verificação 'running' ÓRFÃ pelo frescor do heartbeat
   * (subtarefa 3 — resgate da classe 567). Diferente das varreduras
   * existentes, NÃO exige lease morta: é justamente o caso do executor vivo
   * promesa-presa que renova a lease às cegas enquanto a sessão de monitor
   * morreu. A segurança vem de três camadas:
   *  1. `heartbeat_at IS NOT NULL` — só linhas do mecanismo novo; linhas
   *     pré-migração continuam governadas pelas janelas clássicas (com a
   *     proteção de lease viva que os testes dessas janelas dependem);
   *  2. heartbeat vencido além de heartbeatStaleSeconds (default 2 ×
   *     timeoutMs) — execução legítima renova o frescor na criação da sessão
   *     e pelo loop de heartbeat limitado à idade da lease (touchVerificationHeartbeat),
   *     então só para de renovar quando já extrapolou o orçamento legítimo;
   *  3. a transição é CAS (resetStaleRunningVerification/markStaleTerminal
   *     refazem a mesma condição no WHERE) — duas varreduras/instâncias não
   *     resgatam duas vezes, e o resgatado perdedor desiste.
   * O resgate rependencia + purga as leases órfãs do batch
   * (purgeStaleMonitorLeases) e reemite via outbox — caminho do INCONCLUSIVO;
   * exaustão de retries vira terminal 'stale' com alerta nomeado
   * (markStaleTerminal). Nunca claim manual.
   */
  private static readonly STALE_RUNNING_HEARTBEAT_SQL = `(
    pv.status = 'running'
    AND pv.heartbeat_at IS NOT NULL
    AND pv.heartbeat_at < DATE_SUB(NOW(), INTERVAL ? SECOND)
  )`

  /**
   * Renova o frescor da linha DURANTE a execução, mas somente enquanto há
   * evidência de vivacidade própria: a lease desta execução (mesmo
   * execution_id, fase postdeploy_monitor) nasceu há menos do prazo de
   * frescor. Um executor pendurado além de heartbeatStaleSeconds para de
   * renovar — é isso que troca o heartbeat artificial da classe 567 por
   * expiração determinística. Fire-and-forget: falha nunca derruba a missão
   * do monitor (a janela clássica de updated_at continua cobrindo).
   */
  private async touchVerificationHeartbeat(batchId: string, monitorExecutionId: string): Promise<void> {
    await this.pool.query(
      `UPDATE motor_postdeploy_verifications
          SET heartbeat_at = NOW()
        WHERE batch_id = ?
          AND status = 'running'
          AND heartbeat_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM motor_active_executions mae
             WHERE mae.execution_id = ?
               AND mae.phase = 'postdeploy_monitor'
               AND mae.started_at > DATE_SUB(NOW(), INTERVAL ? SECOND)
          )`,
      [batchId, monitorExecutionId, this.heartbeatStaleSeconds],
    )
  }

  /**
   * Remove as leases postdeploy_monitor ÓRFÃS de um batch cujo resgate
   * stale venceu o CAS (subtarefa 3). O dono antigo (promesa presa num
   * Console morto) ainda tem setInterval de renovação, mas todo UPDATE/DELETE
   * dele casa por execution_id — com a linha removida, as renovações viram
   * no-op e a lane volta a ter capacidade real no ciclo seguinte. Sem isto,
   * o retry recém-publicado seria adiando para sempre pela lease-zumbi
   * (lane_full infinito — a outra metade do incidente 23/12). Operação de
   * mecanismo, auditada pelo evento/log da transição que a chamou — nunca
   * UPDATE/claim manual. Match de prefixo EXATO (LEFT + CHAR_LENGTH, padrão
   * ORPHAN_FIRST_RUN_SQL): batch_ids com `_` não viram curinga.
   */
  private async purgeStaleMonitorLeases(batchId: string): Promise<void> {
    try {
      await this.pool.query(
        `DELETE mae FROM motor_active_executions mae
          WHERE mae.phase = 'postdeploy_monitor'
            AND LEFT(mae.execution_id, CHAR_LENGTH(?) + 12) = CONCAT('postdeploy-', ?, '-')`,
        [batchId, batchId],
      )
    } catch (error) {
      console.error(`[PostDeployVerifier] Falha ao purgar leases órfãs do batch ${batchId}:`, error)
    }
  }

  /**
   * Encerra uma verificação 'running' zumbi cuja cota de retries já se
   * esgotou (subtarefa 3) — CAS na MESMA condição do predicate: só vence o
   * resgate quem ainda encontra a linha stale; a perdedora desiste. O
   * verdict_json é PRESERVADO (evidência da última execução), retry_count
   * intocado. Após a vitória: purga as leases órfãs, alerta nomeado
   * 'postdeploy_verification_stale' e UMA linha no motor_operation_log.
   */
  private async markStaleTerminal(batchId: string): Promise<boolean> {
    try {
      const [result] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications
            SET status = 'stale', updated_at = NOW()
          WHERE batch_id = ?
            AND status = 'running'
            AND heartbeat_at IS NOT NULL
            AND heartbeat_at < DATE_SUB(NOW(), INTERVAL ? SECOND)`,
        [batchId, this.heartbeatStaleSeconds],
      )
      return result.affectedRows > 0
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao terminalizar running stale:', error)
      return false
    }
  }

  /**
   * Notificação nomeada + auditoria do encerramento 'stale' (subtarefa 3).
   * A linha em motor_operation_log é gravada UMA única vez por transição — a
   * chamada acontece somente após markStaleTerminal() vencer o CAS. Falha do
   * alerta é fail-open (nunca derruba a varredura que já consolidou o estado).
   */
  private async alertStaleTerminal(batchId: string, taskId: string, retryCount: number): Promise<void> {
    const terminalMessage = createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId,
      executionId: boundedPostdeployId(`postdeploy-stale-terminal-${batchId}`),
      correlationId: undefined,
      causationId: undefined,
      payload: { batchId, stale: true },
    })
    await this.logOperation(batchId, 'decision', 'executed', terminalMessage, {
      reasonCode: 'postdeploy_running_stale_terminal',
      result: { batchId, via: 'heartbeat_stale', retryCount, maxRetries: this.maxRetries, heartbeatStaleSeconds: this.heartbeatStaleSeconds },
    })
    await this.safeRecord(batchId, 'postdeploy_running_stale_terminal', {
      retryCount,
      maxRetries: this.maxRetries,
      heartbeatStaleSeconds: this.heartbeatStaleSeconds,
    })
    try {
      await this.notifier.notify({
        taskId,
        blockReason: 'postdeploy_verification_stale',
        summary: `Verificação pós-deploy do batch ${batchId} encerrada como 'stale': execução 'running' sem heartbeat há mais de ${this.heartbeatStaleSeconds}s e retries esgotados (retry_count=${retryCount}, maxRetries=${this.maxRetries}). Nenhuma reemissão adicional — inspeção humana.`,
      })
    } catch (error) {
      console.warn('[PostDeployVerifier] falha ao alertar stale terminal (fail-open):', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Auditoria da transição stale→retry (subtarefa 3): UMA linha em
   * motor_operation_log por CAS vencedor + um evento estruturado. Chamada só
   * depois de resetStaleRunningVerification() devolver true (vencedor único),
   * então não há duplicidade por ciclos sobrepostos de varredura.
   */
  private async logStaleRescue(batchId: string, message: QueueMessage, retryCount: number): Promise<void> {
    await this.logOperation(batchId, 'decision', 'executed', message, {
      reasonCode: 'postdeploy_running_stale_rescued',
      result: { batchId, via: 'heartbeat_stale', retryCount, heartbeatStaleSeconds: this.heartbeatStaleSeconds },
    })
    await this.safeRecord(batchId, 'postdeploy_running_stale_rescued', {
      retryCount,
      heartbeatStaleSeconds: this.heartbeatStaleSeconds,
    })
  }

  /**
   * Persiste a sessionKey criada pela primitiva `session_create` na linha de
   * verificação (coluna monitor_session_key, migration 0141 — subtarefa 2277).
   * `updated_at = updated_at` é intencional: o UPDATE é neutro no relógio de
   * stale — capturar a key no meio de uma execução viva não pode atrasar a
   * detecção de órfão (e a coluna é escrita uma única vez por claim).
   * Fire-and-forget: falha nunca derruba a criação da sessão (resgate vira
   * re-execução pura — comportamento anterior).
   */
  private async persistMonitorSessionKey(batchId: string, sessionKey: string): Promise<void> {
    try {
      // heartbeat_at = NOW() (subtarefa 3): a CRIAÇÃO da sessão é evidência
      // real de vivacidade — renova o frescor da linha. Não há renovação
      // cega por timer: executor pendurado numa sessão morta manteria o
      // heartbeat artificialmente vivo e a classe 567 nunca expiraria.
      // `updated_at = updated_at` segue intencional: o UPDATE é neutro no
      // relógio de stale clássico — capturar a key no meio de uma execução
      // viva não pode atrasar a detecção de órfão (e a coluna é escrita uma
      // única vez por claim).
      await this.pool.query(
        `UPDATE motor_postdeploy_verifications
            SET monitor_session_key = ?, heartbeat_at = NOW(), updated_at = updated_at
          WHERE batch_id = ?`,
        [boundedPostdeployId(sessionKey, 255), batchId],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao persistir monitor_session_key:', error)
    }
  }


  /**
   * Intenção do claim pós-deploy (tarefa posdeploy-claim-lease-resiliencia-1,
   * subtarefa 2 — protocolo de claim à prova de morte). Chamada pelo hook
   * `onSessionCreateAttempt` da primitiva session_create ANTES do primeiro
   * createSession e renovada a cada POSTDEPLOY_LEASE_RENEW_MS enquanto o dono
   * aguarda. Grava na linha (migration 0142):
   *  - `session_key_expected`: key PREVISTA reconstruída pelo gerador puro
   *    buildMonitorSessionKey (mesma fonte da criação real);
   *  - `intent_lease_expires_at`: renovação da lease curta de intenção
   *    (TTL MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS, default 120s).
   *
   * Guards conservadores: só casa em status='running' E apenas quando ainda há
   * execução viva — NUNCA sobrescreve a intenção de um dono mais recente nem
   * toca linhas terminalizadas; um processo morto deixa a lease vencer e os
   * predicates de retomada (ORPHAN_FIRST_RUN_SQL / varreduras) passam a
   * alcançá-lo em MINUTOS.
   *
   * `updated_at = updated_at` é intencional (mesmo padrão do monitor_session_key)
   * — o UPDATE é neutro no relógio de stale; capturar intenção durante execução
   * viva não pode atrasar a detecção de órfão.
   */
  private async recordPostDeployIntent(input: {
    batchId: string
    executionId: string
    sessionKeyExpected?: string | null
  }): Promise<void> {
    const ttlSeconds = resolvePostDeployIntentLeaseTtlSeconds()
    try {
      await this.pool.query(
        `UPDATE motor_postdeploy_verifications pv
            JOIN motor_active_executions mae ON mae.execution_id = ?
           SET pv.session_key_expected = COALESCE(?, pv.session_key_expected),
               pv.claim_execution_id = ?,
               pv.intent_lease_expires_at = DATE_ADD(NOW(), INTERVAL ${ttlSeconds} SECOND),
               pv.updated_at = pv.updated_at
          WHERE pv.batch_id = ? AND pv.status = 'running'`,
        [
          boundedPostdeployId(input.executionId, 200) || input.executionId,
          input.sessionKeyExpected != null && String(input.sessionKeyExpected).trim().length > 0
            ? boundedPostdeployId(String(input.sessionKeyExpected), 255)
            : null,
          boundedPostdeployId(input.executionId, 200) || input.executionId,
          input.batchId,
        ],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao registrar intenção do claim pós-deploy:', error)
    }
  }

  /**
   * Resgate de veredito órfão (subtarefa 2277) — chamado por runVerification
   * quando a mensagem da retomada carrega `orphan_resume:true`. Antes de
   * re-dirigir a execução do monitor (missão nova = custo real de modelo),
   * verifica se a SESSÃO da execução morta sobreviveu ao processo e concluiu
   * um veredito parseável; se sim, aplica-o diretamente (applyVerdict) sem
   * novo dispatch, registrando `postdeploy_orphan_rescued`.
   *
   * Guards (todos devolvem false → fluxo atual de re-execução):
   * - sem rescueConsoleApi injetado (testes/boot sem Console canônico);
   * - linha sem key persistida (pré-migration ou morte antes do
   *   session_create) — nunca se chuta a key por reconstrução: o vínculo é a
   *   MESMA fonte da criação (hook da primitiva);
   * - linha sem status 'running' (claim CAS própria não confirmada) ou com
   *   verdict_json já persistido (nunca sobrescrever veredito);
   * - getSessionStatus lança erro HTTP, sessão não concluída, sem
   *   lastResponse, ou veredito não parseável (parsePostDeployVerdict).
   * Falha do resgate é sempre fail-open para a re-execução — o órfão nunca
   * fica pendente de novo por erro do caminho de resgate.
   */
  private async rescueOrphanVerdict(
    batchId: string,
    tasks: BatchTaskContext[],
    message: QueueMessage,
    operationId: string,
    alvos: AlvoEfetivoPosDeploy[],
  ): Promise<boolean> {
    if (!this.rescueConsoleApi) return false

    const row = await this.findVerification(batchId)
    if (!row || row.status !== 'running' || row.verdict_json != null) return false
    const sessionKey = String(row.monitor_session_key ?? '').trim()
    if (!sessionKey) return false

    const agentId = (tasks[0]?.agent_id || '').trim() || 'biblioteca-global'
    let lastResponse: string | undefined
    try {
      // AnalystSession é keyed por sessionKey+agentId (ConsoleHttpApi
      // `/api/sessions/describe?key=…&agentId=…`) — sessionId não é usado.
      const status = await this.rescueConsoleApi.getSessionStatus({ sessionId: '', sessionKey, agentId })
      if (!status.isComplete) return false
      lastResponse = status.lastResponse
    } catch (error) {
      console.warn(`[PostDeployVerifier] Resgate órfão — getSessionStatus falhou (fail-open p/ re-execução) batch=${batchId}:`, error instanceof Error ? error.message : String(error))
      return false
    }
    if (!lastResponse || lastResponse.trim() === '') return false

    const verdict = sanitizarVereditoPostDeploy(parsePostDeployVerdict(lastResponse))
    if (!verdict.parseable) return false

    // Gate do alvo efetivo também no resgate (subtarefa 6): o veredito
    // sobrevivente da sessão sofre a mesma regra — CONSISTENTE sem prova no
    // banco resolvido é rebaixado a INCONCLUSIVO (o fluxo acima de re-execução
    // fica para o retry do applyVerdict, com o alvo no prompt).
    if (verdict.status === 'CONSISTENTE') {
      const gate = gateConsistenteContraAlvos(textoDoVeredito(verdict), alvos)
      if (!gate.ok) {
        verdict.status = 'INCONCLUSIVO'
        verdict.bloqueioAlvo = { reasonCode: gate.reasonCode, motivos: gate.motivos }
        await this.safeRecord(batchId, 'postdeploy_consistente_bloqueado_alvo', {
          reasonCode: gate.reasonCode,
          motivos: gate.motivos,
          alvos: alvos.map(rotuloAlvoParaEvento),
          origem: 'resgate_orfao',
        })
        console.warn(
          `[PostDeployVerifier] CONSISTENTE resgatado bloqueado pelo gate de alvo (batch ${batchId}, ${gate.reasonCode}): ` +
          gate.motivos.join(' | '),
        )
      }
    }

    // Resgate: veredito sobrevivente aplicado SEM nova missão. retry_count
    // preservado (0 — órfão de primeira rodada); persistVerification fecha o
    // ciclo órfão (verdict_json preenchido ⇒ predicate nunca mais casa).
    await this.persistVerification(batchId, this.mapStatus(verdict.status), JSON.stringify(verdict), row.retry_count)
    await this.safeRecord(batchId, 'postdeploy_orphan_rescued', {
      sessionKey,
      agentId,
      verdictStatus: verdict.status,
      findingCount: verdict.findings.length,
      newMissionDispatched: false,
    })
    await this.applyVerdict(batchId, verdict, tasks, message, operationId)
    await this.logOperation(batchId, 'completed', 'succeeded', message, {
      operationId,
      reasonCode: 'postdeploy_orphan_rescued',
      result: {
        verdictStatus: verdict.status,
        taskCount: tasks.length,
        findingCount: verdict.findings.length,
      },
    })
    return true
  }

  /**
   * Predicate SQL — órfão da PRIMEIRA rodada (subtarefa 2277, resgate de
   * veredito órfão). A primeira execução claima via INSERT IGNORE e roda com
   * status 'pending' (nunca vira 'running'); quando o processo morre no meio
   * (restart da API 17/12 17:18:59 UTC), a linha fica pending/retry_count=0/
   * sem veredito e a lease vence com o dono — o ActiveExecutionSweeper limpa a
   * lease sem re-drive e a verificação morreria para sempre (linha 512).
   * O predicate é conservador por três camadas:
   *  1. `verdict_json IS NULL` — retry genuíno (INCONCLUSIVO aplicado) tem
   *     veredito persistido e continua no fluxo histórico de retry_count>0;
   *  2. `updated_at` vencido além de staleRunningMinutes — execução viva
   *     nunca é alcançada pela janela de stale;
   *  3. NOT EXISTS lease viva em motor_active_executions (phase
   *     'postdeploy_monitor', prefixo `postdeploy-<batchId>-` do
   *     buildPostdeployMonitorExecutionId, expires_at renovado por heartbeat)
   *     — mesmo com updated_at parado, dono vivo protege a linha. A comparação
   *     é por prefixo EXATO (LEFT + CHAR_LENGTH), não LIKE: batch_ids com `_`
   *     não viram curinga. A contagem de CHAR_LENGTH parte do id completo
   *     `postdeploy-` (11) + batch + `-` (1) = +12; truncamento do sufixo de
   *     timestamp (boundedPostdeployId preserva o início) não quebra o prefixo.
   * Histórico pré-fix (~54 linhas pending retry_count=0) fica fora porque as
   * varreduras só alcançam batches succeeded nas últimas 48h (janela
   * preservada — critério de aceite).
   */
  private static readonly ORPHAN_FIRST_RUN_SQL = `(
    pv.retry_count = 0
    AND pv.verdict_json IS NULL
    AND pv.status IN ('pending', 'running')
    AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
    AND NOT EXISTS (
      SELECT 1 FROM motor_active_executions mae
       WHERE mae.phase = 'postdeploy_monitor'
         AND mae.expires_at > NOW()
         AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
    )
  )`

  /**
   * Predicate SQL — linha `pending` PROMOVIDA MANUALMENTE com veredito antigo
   * preservado (subtarefa 4, tarefa cadastro-banco-projeto-canonical-1 —
   * investigação 2026-12-22, memory/2026-12-22-investigacao-posdeploy.md).
   *
   * A operação de promover verificações terminalizadas de volta a 'pending'
   * (ex.: linhas 552/494/488/485) PRESERVA o verdict_json como evidência e
   * naturalmente zera retry_count. Essa forma não casa com nenhum predicate
   * anterior: a branche clássica exige `retry_count > 0`, e o
   * ORPHAN_FIRST_RUN_SQL exige `verdict_json IS NULL`. Sem este predicate, a
   * promoção manual só funcionava após HACK de retry_count ou re-injeção de
   * mensagem — e o caminho de mensagem morria no QueueConsumer
   * ('invalid-message': varreduras publicavam taskId vazio; digital dos
   * arquivos `motor_dlq_archive` com `deadLetterReason: invalid-message`). Os
   * scans passaram a publicar taskId válido (tarefa primária do lote — abaixo),
   * e este predicate garante que a forma natural de promoção manual seja
   * alcançada pela retomada level-triggered dentro da janela de 48h.
   *
   * Conservador nas MESMAS três camadas do predicate órfão:
   *  1. `pending` + `verdict_json IS NOT NULL` + `retry_count = 0` — o fluxo
   *     normal INCONCLUSIVO regrava pending sempre com retry_count+1,
   *     portanto esta forma só existe por promoção; linhas promovidas com
   *     `retry_count > 0` (o hack de 2026-12-22) já casam na branche clássica;
   *  2. `updated_at` vencido além de staleRunningMinutes — `updated_at` tem
   *     `ON UPDATE CURRENT_TIMESTAMP`, então a própria promoção reinicia o
   *     relógio: a linha ganha chance primeiro pelo caminho normal de mensagem
   *     e só depois a varredura a toca;
   *  3. NOT EXISTS lease viva em motor_active_executions (phase
   *     'postdeploy_monitor', prefixo `postdeploy-<batchId>-` comparado por
   *     LEFT + CHAR_LENGTH EXATO, não LIKE) — dono vivo protege a linha.
   *
   * A janela de 48h do batch (deploy_batches.finished_at) é PRESERVADA: linhas
   * fora dela usam o caminho manual documentado em
   * `projects/gerenteagentes/docs/POSTDEPLOY-VERIFIER.md` (re-injeção via
   * motor_outbox com payload canônico). A reemissão é idempotente: o
   * consumidor executa somente via claim CAS pending→running — duplicatas e
   * redelivery da DLQ não duplicam a verificação.
   */
  private static readonly MANUAL_PROMOTION_SQL = `(
    pv.status = 'pending'
    AND pv.verdict_json IS NOT NULL
    AND pv.retry_count = 0
    AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
    AND NOT EXISTS (
      SELECT 1 FROM motor_active_executions mae
       WHERE mae.phase = 'postdeploy_monitor'
         AND mae.expires_at > NOW()
         AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
    )
  )`

  /**
   * Predicate SQL — linha reaberta pelo botão humano REFazer (tarefa
   * refazer-verificacao-posdeploy-1, subtarefa 2383: rota API
   * `POST motor-v3/verificacoes-pos-deploy/:id/refazer`).
   *
   * O estado produzido pelo botão (failed→pending com retry_count e
   * verdict_json preservados, updated_at NOVO) só casa com os predicates
   * clássicos após ESPERA LONGA ou nunca: a branche `retry_count > 0` exige
   * retries no histórico; o MANUAL_PROMOTION_SQL exige `updated_at` vencido
   * (~20min); o ORPHAN_FIRST_RUN_SQL exige a mesma janela (afrouxá-la para
   * linhas pending/verdict-NULL atingiria também a primeira rodada EM ANDAMENTO
   * — a linha nasce 'pending' no claimVerification e só ganha veredito no
   * terminal). O critério da ação humana é retomada em ≤ um tick do
   * resumePendingRetries (`MOTOR_POSTDEPLOY_RESUME_INTERVAL_MS`) sem
   * intervenção manual — o discriminador não pode ser relógio.
   *
   * Discriminador: a própria linha do outbox que o endpoint grava NA MESMA
   * transação do failed→pending — `execution_id` com prefixo determinístico
   * `postdeploy-refazer-<batchId>-` (comparação exata por LEFT+CHAR_LENGTH,
   * nunca LIKE — mesmo padrão da guarda de lease). Existindo tal linha na
   * janela de 48h (mesma janela externa dos batches), o 'pending' é pedido
   * humano e pode ser reemitido imediatamente. A guarda NOT EXISTS de lease
   * viva 'postdeploy_monitor' permanece (irmã dos predicates existentes) e a
   * parede de concorrência continua sendo o claim CAS pending→running do
   * consumidor — reemissão duplicada é no-op por construção.
   *
   * Sem bind parameters (48h literal espelha a janela do batch no WHERE
   * externo) — os arrays de parâmetros das varreduras não mudam.
   */
  private static readonly HUMAN_REDO_SQL = `(
    pv.status = 'pending'
    AND EXISTS (
      SELECT 1 FROM motor_outbox mo
       WHERE mo.type = 'DEPLOY_BATCH_SUCCEEDED'
         AND LEFT(mo.execution_id, CHAR_LENGTH(pv.batch_id) + 20) = CONCAT('postdeploy-refazer-', pv.batch_id, '-')
         AND mo.created_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
    )
    AND NOT EXISTS (
      SELECT 1 FROM motor_active_executions mae
       WHERE mae.phase = 'postdeploy_monitor'
         AND mae.expires_at > NOW()
         AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
    )
  )`

  /**
   * Identificador canônico da tarefa primária do lote para mensagens de
   * varredura (subtarefa 4). O QueueConsumer REJEITA mensagem com taskId vazio
   * ('invalid-message' → DLQ → loop publicar→DLQ→re-enfileirar→arquivar da
   * investigação 2026-12-22). Scans publicam, portanto, a mesma forma canônica
   * de task_id do BATCH_TASKS_SQL (COALESCE(NULLIF(external_id,''), id)); se o
   * lote não tem tarefa resolvível, o batchId entra como fallback — sempre
   * não-vazio e auditável (o verificador é keyed por payload.batchId e ignora
   * taskId no roteamento).
   */
  private static readonly SCAN_TASK_ID_SUBSQL = (column: string) => `(
        SELECT COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR))
          FROM deploy_requests dr
          JOIN tarefas t ON t.id = dr.tarefa_id
         WHERE dr.batch_id = ${column}
         ORDER BY dr.id
         LIMIT 1
      )`

  /**
   * Retomada level-triggered de retries perdidos (regra MEMORY 2026-12-04 —
   * evento sozinho não garante retomada: o swap de container pode perder a
   * mensagem retry publicada no outbox, deixando a linha pending/retry_count>0
   * sem re-execução — exatamente o defecto da linha 457 do incidente
   * postdeploy-done-marker; e o mesmo swap pode matar uma execução já
   * claimada, deixando a linha 'running' órfã para sempre).
   *
   * Varre linhas de batches succeeded nas últimas 48h:
   * - pending com retry_count>0 → reemite a mensagem retry;
   * - 'running' com updated_at vencido (timeoutMs + margem) → re-pendencia
   *   atomicamente (resetStaleRunningVerification) e só então reemite —
   *   execução viva nunca é tocada;
   * - órfão da primeira rodada (predicate ORPHAN_FIRST_RUN_SQL: pending/
   *   running, retry_count=0, sem veredito, sem lease viva, updated_at
   *   vencido) → reemite com `orphan_resume:true`; o consumidor tenta PRIMEIRO
   *   o resgate do veredito pela sessão persistida (migration 0141) antes de
   *   re-dirigir execução — veredito sobrevivente ao processo é aplicado sem
   *   missão nova (subtarefa 2277);
   * - promoção manual (predicate MANUAL_PROMOTION_SQL: pending, veredito
   *   antigo preservado, retry_count=0, updated_at vencido, sem lease viva) →
   *   reemite retry SEM `orphan_resume` (o pedido do operador é verificação
   *   NOVA; o veredito velho é sobrescrito pelo novo no persist final);
   * - refazer humano via rota POST motor-v3/verificacoes-pos-deploy/:id/refazer
   *   (predicate HUMAN_REDO_SQL: pending com linha própria do endpoint no
   *   outbox, prefixo `postdeploy-refazer-<batchId>-`, sem lease viva) →
   *   reemite retry NO MESMO tick, sem esperar a janela stale — é o caminho
   *   de segurança do botão "refazer" se o processo morrer após o
   *   enfileiramento (subtarefa 2383, refazer-verificacao-posdeploy-1).
   * Toda mensagem de varredura carrega taskId válido (tarefa primária do lote,
   * fallback batchId) — nunca mais 'invalid-message' na DLQ (subtarefa 4).
   * A re-emissão é idempotente: o consumidor só executa se o claim
   * pending→running casar — duplicatas não executam em paralelo.
   * Linhas terminalizadas ('consistent'/'failed'/...) nunca são tocadas — o
   * predicate exige pending/running.
   *
   * NUNCA lança (fire-and-forget no boot; nunca derruba o startup).
   */
  async resumePendingRetries(): Promise<void> {
    // Resgate imediato de leases de instância anterior (migration 0145): mesma chamada coalescida do bootScan — lane não espera TTL/stale para dono morto comprovado.
    try { await this.sweepDeadOwnerPostDeployLeases() } catch (error) { console.warn('[PostDeployVerifier] Sweep na retomada falhou:', error instanceof Error ? error.message : String(error)) }
    if (!await this.isActive()) return

    // Claim-cremação determinística ANTES da varredura (subtarefa 3): claims
    // queimados ('running' + sessão 404 + sem dono vivo) saem de 'running' na
    // hora com retry_count+1; os predicates abaixo (pending retry_count>0)
    // fazem o re-drive pelo caminho único já coberto pelos testes.
    await this.cremateBurnedClaims()

    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { batch_id: string; retry_count: number; status: string; verdict_null: number; heartbeat_stale: number; primary_task_id: string | null }>>(
        `SELECT pv.batch_id, pv.retry_count, pv.status,
                (pv.verdict_json IS NULL) AS verdict_null,
                (pv.heartbeat_at IS NOT NULL AND pv.heartbeat_at < DATE_SUB(NOW(), INTERVAL ? SECOND)) AS heartbeat_stale,
                ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('pv.batch_id')} AS primary_task_id
           FROM motor_postdeploy_verifications pv
           JOIN deploy_batches db ON db.batch_id = pv.batch_id
          WHERE db.status = 'succeeded'
            AND db.finished_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
            AND (
              (
                pv.retry_count > 0
                AND (pv.status = 'pending' OR (pv.status = 'running'
                     AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)))
              )
              -- Lease de INTENÇÃO expirada (migration 0142, subtarefa 2): morto
              -- entre o claim e a criação da sessão deixa 'running' com updated_at
              -- novo — o resgate em MINUTOS não pode esperar a janela longa. A
              -- adjudicação de "dono vivo" é atômica no resetStaleRunningVerification
              -- (NOT EXISTS lease viva), que já guarda o re-emit abaixo.
              OR (pv.status = 'running'
                  AND pv.intent_lease_expires_at IS NOT NULL
                  AND pv.intent_lease_expires_at < NOW())
              OR ${PostDeployVerifier.ORPHAN_FIRST_RUN_SQL}
              OR ${PostDeployVerifier.MANUAL_PROMOTION_SQL}
              OR ${PostDeployVerifier.HUMAN_REDO_SQL}
              OR ${PostDeployVerifier.STALE_RUNNING_HEARTBEAT_SQL}
            )`,
        [
          this.heartbeatStaleSeconds,
          this.staleRunningMinutes,
          this.staleRunningMinutes,
          this.staleRunningMinutes,
          this.heartbeatStaleSeconds,
        ],
      )
      if (rows.length === 0) return

      console.log(`[PostDeployVerifier] Retomada de retries pendentes/órfaos: ${rows.length} linha(s)`)

      for (const row of rows) {
        const batchId = String(row.batch_id)
        const heartbeatStale = Number(row.heartbeat_stale ?? 0) === 1
        const retryCount = Number(row.retry_count ?? 0)
        // Resgate pela janela de frescor (subtarefa 3 — classe 567): zumbi com
        // retries esgotados vira terminal 'stale' com alerta nomeado; demais
        // seguem o re-pendenciar CAS abaixo.
        if (row.status === 'running' && heartbeatStale && retryCount >= this.maxRetries) {
          if (!await this.markStaleTerminal(batchId)) continue
          await this.purgeStaleMonitorLeases(batchId)
          await this.alertStaleTerminal(batchId, String(row.primary_task_id ?? '').trim() || batchId, retryCount)
          continue
        }
        // 'running' órfã: primeiro re-pendencia (CAS). Se outra instância
        // venceu o reset, ela também claimou — não reemitir por cima.
        if (row.status === 'running' && !await this.resetStaleRunningVerification(batchId)) continue
        const retryMessage = createQueueMessage({
          type: 'DEPLOY_BATCH_SUCCEEDED',
          // taskId canônico da varredura (subtarefa 4): tarefa primária do
          // lote, fallback batchId — nunca vazio (QueueConsumer rejeitaria
          // 'invalid-message' e a mensagem voltaria para a DLQ em loop).
          taskId: String(row.primary_task_id ?? '').trim() || batchId,
          executionId: boundedPostdeployId(`postdeploy-retry-scan-${batchId}-${row.retry_count}`),
          correlationId: undefined,
          causationId: undefined,
          // retry_count=0 cobre DUAS formas: órfão de primeira rodada (sem
          // veredito — resgate pela sessão persistida vem antes de re-dirigir
          // execução) e promoção manual (veredito antigo preservado — o
          // operador pediu verificação NOVA, então NÃO orphan_resume).
          payload: {
            batchId,
            retry: true,
            ...(retryCount === 0 && Number(row.verdict_null ?? 0) === 1
              ? { orphan_resume: true }
              : {}),
          },
        })
        // Transição stale→retry consolidada pelo CAS vencedor: purga as leases
        // órfãs (lane volta a ter capacidade no ciclo seguinte) e grava a
        // transição UMA única vez no motor_operation_log (subtarefa 3).
        if (row.status === 'running' && heartbeatStale) {
          await this.purgeStaleMonitorLeases(batchId)
          await this.logStaleRescue(batchId, retryMessage, retryCount)
        }
        await this.insertRetryOutbox(this.pool, retryMessage)
      }
    } catch (error) {
      console.error('[PostDeployVerifier] Retomada de retries pendentes falhou:', error)
    }
  }

  /**
   * Boot scan — varredura de batches succeeded sem verificação.
   *
   * Executado no start do motor para cobrir o gap do swap de container:
   * quando o swap acontece, o motor ANTIGO processa o evento de sucesso
   * do próprio batch — o motor NOVO que sobe já contém o verifier mas
   * nunca recebe o evento daquele batch.
   *
   * Busca em deploy_batches os batches com status='succeeded' finalizados
   * nas últimas 48 horas SEM linha em motor_postdeploy_verifications e
   * dispara verificação pendente para cada um.
   *
   * Idempotente: cada batch é reivindicado via claimVerification() antes
   * de processar. Duas instâncias iniciando simultaneamente não processam
   * o mesmo batch.
   */
  async bootScan(): Promise<void> {
    if (!await this.isActive()) return

    // Resgate IMEDIATO de leases de instância anterior (migration 0145): a lane não espera TTL/stale — dono morto é resolvido no boot/sweep com sonda + caminho canônico. Idempotente via coalescência zombieSweepInFlight e CAS por owner_instance.
    try { await this.sweepDeadOwnerPostDeployLeases() } catch (error) { console.warn('[PostDeployVerifier] Sweep pré-boot falhou:', error instanceof Error ? error.message : String(error)) }

    // Claim-cremação determinística ANTES da varredura (subtarefa 3) — mesmo
    // ponto da retomada: a linha crema-da entra como pending/retry_count>0 e
    // o boot scan a claima/reexecuta na MESMA passada, sem a janela de ~20min.
    await this.cremateBurnedClaims()

    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { batch_id: string; verification_id: number | null; verification_status: string | null; retry_count: number | null; has_verdict: number; heartbeat_stale: number; primary_task_id: string | null }>>(
        `SELECT db.batch_id,
                pv.id AS verification_id,
                pv.status AS verification_status,
                pv.retry_count,
                (pv.verdict_json IS NOT NULL) AS has_verdict,
                -- Lease de INTENÇÃO expirada (migration 0142): processo morto entre o
                -- claim e a criação da sessão deixa intent_lease_expires_at vencer em
                -- MINUTOS — retomada alcança sem esperar staleRunningMinutes (~20min).
                -- COALESCE preserva o comportamento histórico para linhas pré-migration.
                ((pv.status = 'running'
                  AND pv.intent_lease_expires_at IS NOT NULL
                  AND pv.intent_lease_expires_at < NOW()) OR 0) AS intent_expired,
                (pv.heartbeat_at IS NOT NULL AND pv.heartbeat_at < DATE_SUB(NOW(), INTERVAL ? SECOND)) AS heartbeat_stale,
                ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('db.batch_id')} AS primary_task_id
           FROM deploy_batches db
           LEFT JOIN motor_postdeploy_verifications pv ON pv.batch_id = db.batch_id
          WHERE db.status = 'succeeded'
            AND db.finished_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
            AND (
              pv.id IS NULL
              OR (pv.status = 'pending' AND pv.retry_count > 0)
              OR (pv.status = 'running' AND pv.retry_count > 0
                  AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
              OR ((pv.status = 'running'
                   AND pv.intent_lease_expires_at IS NOT NULL
                   AND pv.intent_lease_expires_at < NOW()))
              OR ${PostDeployVerifier.ORPHAN_FIRST_RUN_SQL}
              OR ${PostDeployVerifier.MANUAL_PROMOTION_SQL}
              OR ${PostDeployVerifier.HUMAN_REDO_SQL}
              OR ${PostDeployVerifier.STALE_RUNNING_HEARTBEAT_SQL}
            )`,
        [
          this.heartbeatStaleSeconds,
          this.staleRunningMinutes,
          this.staleRunningMinutes,
          this.staleRunningMinutes,
          this.heartbeatStaleSeconds,
        ],
      )

      if (rows.length === 0) return

      console.log(`[PostDeployVerifier] Boot scan: ${rows.length} batch(es) succeeded sem verificação ou aguardando retry`)

      for (const row of rows) {
        const batchId = String(row.batch_id)
        const retryCount = Number(row.retry_count ?? 0)
        const isOrphanRunning = row.verification_status === 'running'
        const isPendingRetry = row.verification_id != null && !isOrphanRunning
        // Órfão de primeira rodada (subtarefa 2277): linha existente,
        // retry_count=0 e SEM veredito — o WHERE só devolve tais linhas nas
        // condições do predicate (sem veredito, stale, sem lease viva). A
        // mensagem ganha orphan_resume para o consumidor/inline tentar o
        // resgate do veredito da sessão sobrevivente ANTES de re-dirigir a
        // execução. Linha retry_count=0 COM veredito preservado é PROMOÇÃO
        // MANUAL (predicate MANUAL_PROMOTION_SQL, subtarefa 4): reexecução
        // pura, sem resgate — o operador pediu verificação nova.
        const isOrphanFirstRun = row.verification_id != null && retryCount === 0 && Number(row.has_verdict ?? 0) === 0
        const heartbeatStale = Number(row.heartbeat_stale ?? 0) === 1
        // Resgate pela janela de frescor (subtarefa 3 — classe 567): zumbi com
        // heartbeat vencido E retries esgotados vira terminal 'stale' com
        // alerta nomeado (CAS); o resgatado perdedor desiste.
        if (isOrphanRunning && heartbeatStale && retryCount >= this.maxRetries) {
          if (!await this.markStaleTerminal(batchId)) continue
          await this.purgeStaleMonitorLeases(batchId)
          await this.alertStaleTerminal(batchId, String(row.primary_task_id ?? '').trim() || batchId, retryCount)
          continue
        }

        // Claim atômico — se outra instância já reivindicou, ignora.
        // - Sem linha: INSERT IGNORE clássico (primeiro processamento).
        // - pending com retry_count>0 (retry perdido, ex.: swap de container
        //   entre o outbox e o consumo): claim de retry pending→running — o
        //   INSERT IGNORE não a reivindica e ela morreria para sempre.
        // - 'running' órfã vencida (processo morto no meio da execução
        //   retryada OU da primeira rodada — predicate ORPHAN_FIRST_RUN_SQL):
        //   re-pendencia atômica e só então claim — o perdedor do reset desiste
        //   (quem venceu o reset é o dono da retomada).
        // O claim CAS pending→running (claimRetryVerification) é a proteção
        // contra dupla processamento entre instâncias — inclusive para o órfão
        // retry_count=0, cujo WHERE de seleção não usa relógio próprio.
        if (isOrphanRunning && !await this.resetStaleRunningVerification(batchId)) continue
        // Vencedor do resgate stale: remove as leases órfãs ANTES do claim — a
        // lane volta a ter capacidade real e o registerMonitorExecution da
        // retomada não é recusado pela lease-zumbi (subtarefa 3).
        if (isOrphanRunning && heartbeatStale) {
          await this.purgeStaleMonitorLeases(batchId)
        }
        // O id de execução desta varredura nasce ANTES do claim: o CAS
        // pending→running grava junto as colunas de intenção da migration 0142
        // (claim_execution_id + lease curta) — processo morto depois do claim
        // deixa rastro alcançável pelos predicates de retomada em minutos.
        const bootExecutionId = boundedPostdeployId(isPendingRetry || isOrphanRunning ? `boot-scan-${batchId}-retry-${retryCount}` : `boot-scan-${batchId}`)
        const claimed = isPendingRetry || isOrphanRunning
          ? await this.claimRetryVerification(batchId, bootExecutionId)
          : await this.claimVerification(batchId)
        if (!claimed) continue

        const operationId = randomUUID()
        const syntheticMessage = createQueueMessage({
          type: 'DEPLOY_BATCH_SUCCEEDED',
          // taskId canônico da varredura (subtarefa 4): tarefa primária do
          // lote, fallback batchId — auditável no operation log/outbox e nunca
          // rejeitável como 'invalid-message' se a mensagem for re-dirigida.
          taskId: String(row.primary_task_id ?? '').trim() || batchId,
          executionId: bootExecutionId,
          correlationId: undefined,
          causationId: undefined,
          payload: {
            batchId,
            source: 'boot_scan',
            ...(isPendingRetry || isOrphanRunning
              ? { retry: true, ...(isOrphanFirstRun ? { orphan_resume: true } : {}) }
              : {}),
          },
        })

        try {
          await this.logOperation(batchId, 'received', 'executed', syntheticMessage, {
            operationId,
            source: 'boot_scan',
          })
          // Transição stale→retry auditada UMA vez (CAS vencedor acima).
          if (isOrphanRunning && heartbeatStale) {
            await this.logStaleRescue(batchId, syntheticMessage, retryCount)
          }
          await this.runVerification(batchId, syntheticMessage, operationId)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          console.error(`[PostDeployVerifier] Boot scan — falha na verificação do batch ${batchId}:`, detail)
          await this.persistVerification(batchId, 'failed', null, 0)
          await this.logOperation(batchId, 'failed', 'failed', syntheticMessage, {
            operationId,
            reasonCode: 'postdeploy_boot_scan_failed',
            result: { error: detail },
            source: 'boot_scan',
          })
        }
      }
    } catch (error) {
      // Boot scan nunca derruba o startup
      console.error('[PostDeployVerifier] Boot scan falhou:', error)
    }
  }

  private async loadBatchTasks(batchId: string): Promise<BatchTaskContext[]> {
    const [rows] = await this.pool.query<BatchTaskContext[]>(BATCH_TASKS_SQL, [batchId])
    return rows
  }

  /**
   * Resolve o banco EFETIVO do runtime por grupo de tarefas do batch (subtarefa
   * 6 — morte do falso-consistente): cadastro `core.projetos.db_*` lido pelo
   * MESMO ponto canônico da subtarefa 5 (`classificarCadastroDbProjeto`, via
   * `classificarAlvoEfetivo`) — nunca a convenção `projeto_<id>` presumida.
   *
   * Casos (regras espelhadas da TestGateService, mesma tarefa):
   * - sem mapeamento `plataforma_projeto_id` ⇒ `nao-resolvido` (visível);
   * - core ilegível ⇒ `gerenciado` por convenção COM aviso no rótulo
   *   (limitação de ambiente não trava a auditoria — nunca silencioso);
   * - cadastro completo ⇒ `externo` (host/porta/database do cadastro);
   * - cadastro parcial ⇒ `incompleto` (falha visível, sem fallback);
   * - sem cadastro ⇒ `gerenciado` pela convenção (destino correto neste caso).
   *
   * Nunca lança: erro de leitura vira alvo-classificado com aviso visível; o gate do
   * veredito e o prompt recebem a resultante.
   */
  private async resolverAlvosEfetivos(tasks: BatchTaskContext[]): Promise<AlvoEfetivoPosDeploy[]> {
    const coreDatabase = process.env.MOTOR_CORE_DATABASE || 'core'
    const hostLocal = process.env.MOTOR_MYSQL_HOST || process.env.MYSQL_HOST || 'host.docker.internal'
    const portaLocal = Number(process.env.MOTOR_MYSQL_PORT || process.env.MYSQL_PORT || 3308) || 3308

    interface Grupo {
      plataformaProjetoId: number | null
      taskIds: string[]
    }
    const grupos = new Map<string, Grupo>()
    for (const task of tasks) {
      const pid = Number(task.plataforma_projeto_id ?? 0)
      const chave = Number.isInteger(pid) && pid > 0 ? `p:${pid}` : 'sem-mapeamento'
      const grupo = grupos.get(chave) ?? { plataformaProjetoId: chave === 'sem-mapeamento' ? null : pid, taskIds: [] }
      grupo.taskIds.push(task.task_id)
      grupos.set(chave, grupo)
    }

    const alvos: AlvoEfetivoPosDeploy[] = []
    for (const grupo of grupos.values()) {
      if (grupo.plataformaProjetoId === null) {
        alvos.push(classificarAlvoEfetivo({
          plataformaProjetoId: null,
          rowCadastro: undefined,
          hostLocal,
          portaLocal,
          taskIds: grupo.taskIds,
        }))
        continue
      }
      let rowCadastro: RowBrutoCadastroDb | undefined
      let coreIlegivel = false
      try {
        const [rows] = await this.pool.query<Array<RowDataPacket & RowBrutoCadastroDb>>(
          `SELECT ${SELECT_CAMPOS_CADASTRO_DB} FROM \`${coreDatabase}\`.projetos WHERE id = ?`,
          [grupo.plataformaProjetoId],
        )
        rowCadastro = rows[0]
      } catch (error) {
        coreIlegivel = true
        console.warn(
          `[PostDeployVerifier] [aviso:core-ilegivel] não foi possível ler o cadastro de banco em ` +
          `${coreDatabase}.projetos para o projeto ${grupo.plataformaProjetoId} ` +
          `(${error instanceof Error ? error.message : String(error)}) — a verificação usará a convenção ` +
          'com aviso VISÍVEL; se este projeto tem cadastro externo, o veredito precisa ser revalidado num ambiente com acesso ao core.',
        )
      }
      const alvo = classificarAlvoEfetivo({
        plataformaProjetoId: grupo.plataformaProjetoId,
        rowCadastro,
        coreIlegivel,
        hostLocal,
        portaLocal,
        taskIds: grupo.taskIds,
      })
      if (alvo.tipo === 'incompleto') {
        console.warn(
          `[PostDeployVerifier] [aviso:cadastro-incompleto] projeto ${grupo.plataformaProjetoId}: ` +
          `campos ausentes ${alvo.camposAusentes.join(', ')} — CONSISTENTE será bloqueado (nunca fallback para a convenção).`,
        )
      }
      alvos.push(alvo)
    }
    return alvos
  }

  private async buildContext(batchId: string, tasks: BatchTaskContext[]) {
    const subtasks = new Map<number, SubtaskRow[]>()
    const commits: CommitRow[] = []
    const testRuns: TestRunRow[] = []

    for (const task of tasks) {
      const [subtaskRows] = await this.pool.query<SubtaskRow[]>(
        `SELECT id, titulo, completion_kind, status
           FROM subtarefas
          WHERE tarefa_id = ?
          ORDER BY id`,
        [task.database_task_id],
      )
      subtasks.set(task.database_task_id, subtaskRows)

      try {
        const [commitRows] = await this.pool.query<CommitRow[]>(
          `SELECT commit_sha, commit_message, files_changed, insertions, deletions
             FROM motor_subtask_commits
            WHERE subtarefa_id IN (SELECT id FROM subtarefas WHERE tarefa_id = ?)
            ORDER BY committed_at DESC
            LIMIT 20`,
          [task.database_task_id],
        )
        commits.push(...commitRows)
      } catch (error) {
        if (!isMissingTableError(error)) throw error
        console.warn(
          '[PostDeployVerifier] motor_subtask_commits ausente; contexto segue sem commits de subtarefa',
        )
      }

      const [testRunRows] = await this.pool.query<TestRunRow[]>(
        // b3585: `test_runs` não tem coluna `duration_ms` — o schema registra
        // started_at/finished_at. A query literal quebrava toda verificação
        // pós-deploy com ER_BAD_FIELD_ERROR (o contexto é parte crítica do
        // veredito; sem ele o batch fica 'failed' sem veredito).
        `SELECT id, phase, status, passed_count, failed_count,
                CASE WHEN started_at IS NOT NULL AND finished_at IS NOT NULL
                     THEN ROUND(TIMESTAMPDIFF(MICROSECOND, started_at, finished_at) / 1000)
                     ELSE NULL END AS duration_ms
           FROM test_runs
          WHERE tarefa_id = ?
          ORDER BY id DESC
          LIMIT 10`,
        [task.database_task_id],
      )
      testRuns.push(...testRunRows)
    }

    // Diagnóstico do deploy (do deploy_batches)
    const [batchRows] = await this.pool.query<Array<RowDataPacket & { last_error: string | null; started_at: Date; finished_at: Date }>>(
      `SELECT last_error, started_at, finished_at FROM deploy_batches WHERE batch_id = ? LIMIT 1`,
      [batchId],
    )
    const diagnostics = batchRows[0] ?? { last_error: null, started_at: null, finished_at: null }

    return { tasks, subtasks, commits, testRuns, diagnostics }
  }

  private async monitorModels(projectSlug: string): Promise<string[]> {
    // Subtarefa 4: cadeia PRÓPRIA 'POSTDEPLOY' quando existir (enabled=1,
    // ORDER BY ordem); sem NENHUMA linha POSTDEPLOY habilitada → fallback
    // retrocompatível para 'MONITOR' (consulta atual, preserva projetos
    // existentes). O escritor (MonitorResolutionConsumer) segue 'MONITOR'.
    const [postdeployRows] = await this.pool.query<Array<RowDataPacket & { model: string }>>(
      `SELECT model FROM project_model_selection WHERE project_slug=? AND tipo='POSTDEPLOY' AND enabled=1 ORDER BY ordem`,
      [projectSlug],
    )
    if (postdeployRows.length > 0) {
      return postdeployRows.map(row => String(row.model)).filter(Boolean)
    }
    const [monitorRows] = await this.pool.query<Array<RowDataPacket & { model: string }>>(
      `SELECT model FROM project_model_selection WHERE project_slug=? AND tipo='MONITOR' AND enabled=1 ORDER BY ordem`,
      [projectSlug],
    )
    return monitorRows.map(row => String(row.model)).filter(Boolean)
  }

  private async registerMonitorExecution(executionId: string, databaseTaskId: number, provider: string | null, model: string | null, timeoutEfetivoMs?: number): Promise<boolean> {
    // Subtarefa 3 (tarefa monitor-posdeploy-leitura): o gate de cota do
    // provider (gate 'monitor' de capacidade) foi REMOVIDO daqui — a
    // auditoria read-only nunca consulta nem consome a cota do pipeline
    // (tabela de limites de provider). A concorrência é regida pela lane própria
    // (postDeployLaneHasCapacity, guardada em handle() ANTES do claim e
    // reavaliada na corrida do register) — limite
    // MOTOR_POSTDEPLOY_MAX_CONCURRENT, default 1.
    // Alguns adaptadores de teste/boot não expõem conexão transacional; a
    // guarda é feita pelo pool e o INSERT segue o contrato legado.
    const hasConnection = typeof (this.pool as { getConnection?: unknown }).getConnection === 'function'
    if (!hasConnection || !await this.postDeployLaneHasCapacity()) {
      if (hasConnection) {
        console.warn('[PostDeployVerifier] Lane pós-deploy cheia — registro da execução recusado:', executionId)
        return false
      }
      await this.pool.query(
        `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, owner_instance, started_at, heartbeat_at, expires_at)
         VALUES (?, ?, NULL, 'postdeploy_monitor', ?, ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))`,
        [executionId, databaseTaskId, provider, model, this.instanceId, this.leaseTtlSeconds(timeoutEfetivoMs)],
      )
      return true
    }
    const connection = await this.pool.getConnection()
    if (!connection) {
      await this.pool.query(
        `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, owner_instance, started_at, heartbeat_at, expires_at)
         VALUES (?, ?, NULL, 'postdeploy_monitor', ?, ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))`,
        [executionId, databaseTaskId, provider, model, this.instanceId, this.leaseTtlSeconds(timeoutEfetivoMs)],
      )
      return true
    }
    try {
      await connection.beginTransaction()
      await connection.query(`SELECT chave FROM motor_configuracoes WHERE chave IN ('motor.max_workers', 'motor.max_workers_per_project') ORDER BY chave FOR UPDATE`)
      // Guarda da lane PRÓPRIA dentro da transação (subtarefa 3): conta apenas
      // leases vivos de postdeploy_monitor (NÃO conta a própria execução — o
      // INSERT ainda não ocorreu) e nunca toca a cota do pipeline.
      // cheio → rollback: o chamador desfaz o claim pendente (handle/runVerification).
      // Limite EFETIVO resolvido por avaliação antes da transação: banco válido >
      // env > default 1, com override posicional explícito no topo (detalhe em
      // resolveMaxConcurrentEfetivo). A contagem continua na conexão transacional.
      const maxConcurrentEfetivo = await this.resolveMaxConcurrentEfetivo()
      if (await this.countLivePostDeployLeases(connection) >= maxConcurrentEfetivo) {
        await connection.rollback()
        console.warn('[PostDeployVerifier] Lane pós-deploy cheia na transação do registro — execução não registrada:', executionId)
        return false
      }
      await connection.query(
        `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, owner_instance, started_at, heartbeat_at, expires_at)
         VALUES (?, ?, NULL, 'postdeploy_monitor', ?, ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))`,
        [executionId, databaseTaskId, provider, model, this.instanceId, this.leaseTtlSeconds(timeoutEfetivoMs)],
      )
      await connection.commit()
      return true
    } catch (error) {
      await connection.rollback()
      console.warn('[PostDeployVerifier] Falha ao registrar execução:', error)
      return false
    } finally {
      connection.release()
    }
  }

  /**
   * Leases vivos de auditoria pós-deploy (subtarefa 3). Fonte da guarda da
   * lane própria: COUNT em motor_active_executions com
   * phase='postdeploy_monitor' e expires_at > NOW(). Nunca consulta
   * motor_provider_limits — a cota do pipeline fica intocada pela auditoria.
   *
   * Frescor (subtarefa 3 — posdeploy-lane-full-backoff-1, classe 567): uma
   * lease viva presa a uma verificação 'running' com heartbeat do mecanismo
   * vencido NÃO conta como ocupação — é o zumbi que renova expires_at às
   * cegas enquanto a sessão de monitor morreu; contá-la prendia a lane para
   * sempre e alimentava o loop lane-full de reemissão. Linhas pré-mecanismo
   * (heartbeat NULL) mantêm a semântica antiga intocada (lease viva =
   * ocupação), preservando as janelas clássicas e seus testes. Match por
   * prefixo EXATO (LEFT + CHAR_LENGTH, padrão ORPHAN_FIRST_RUN_SQL).
   *
   * Dono morto por LEASE (subtarefa 2 — posdeploy-lease-morte-heartbeat-1):
   * o frescor do heartbeat do MOTOR (pv) não alcança o caso da linha de
   * verificação deletada/pendente com lease-zumbi (evidência 26/12:
   * deploy-877ea479) — quem decide isso é a Sonda de sessão, invocada pelo
   * caminho de capacidade (postDeployLaneHasCapacity) e pelo
   * ActiveExecutionSweeper ANTES da contagem. Esta SQL permanece a MESMA
   * fonte de contagem: nunca libera lane por cima de sessão viva (R1) —
   * liberação só existe porque a linha foi removida/adotada na adjudicação.
   */
  private async countLivePostDeployLeases(queryable: Pool | PoolConnection): Promise<number> {
    const [rows] = await queryable.query<Array<RowDataPacket & { total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_active_executions mae
        WHERE mae.phase = 'postdeploy_monitor'
          AND mae.expires_at > NOW()
          AND NOT EXISTS (
            SELECT 1 FROM motor_postdeploy_verifications pv
             WHERE pv.status = 'running'
               AND pv.heartbeat_at IS NOT NULL
               AND pv.heartbeat_at < DATE_SUB(NOW(), INTERVAL ? SECOND)
               AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
          )`,
      [this.heartbeatStaleSeconds],
    )
    return Number(rows[0]?.total ?? 0)
  }

  /**
   * Limite EFETIVO de concorrência da lane, resolvido POR AVALIAÇÃO a cada uso —
   * sem cache (tarefa Detalhes em Verificação pós deploy): uma edição da chave na
   * tela vale para o próximo ciclo do guard da lane.
   *
   * Precedência: override posicional explícito do construtor (> 0, preserva os
   * adaptadores/testes que fixam o limite) > linha válida persistida em
   * motor_configuracoes > env MOTOR_POSTDEPLOY_MAX_CONCURRENT > default 1. Leitura
   * tolerante a erro (mesmo padrão fail-open de isActive()): tabela ausente ou falha
   * não derruba a auditoria — cai no fallback determinístico `this.maxConcurrent`.
   */
  private async resolveMaxConcurrentEfetivo(): Promise<number> {
    if (this.maxConcurrentOverride !== null) return this.maxConcurrentOverride
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { valor: unknown }>>(
        `SELECT valor FROM motor_configuracoes WHERE chave = 'MOTOR_POSTDEPLOY_MAX_CONCURRENT' LIMIT 1`,
      )
      const parsed = parsePersistedMaxConcurrent(rows[0]?.valor)
      if (parsed !== null) return parsed
    } catch (error) {
      // Tabela/chave indisponível (scratch pré-catálogo): fallback sem log por ciclo.
      console.warn('[PostDeployVerifier] Falha ao ler MOTOR_POSTDEPLOY_MAX_CONCURRENT do banco (usando fallback):', error instanceof Error ? error.message : String(error))
    }
    return this.maxConcurrent
  }

  /**
   * Lane própria tem vaga? (leases vivos < limite EFETIVO da lane — ver
   * resolveMaxConcurrentEfetivo).
   *
   * Cheia ⇒ adjudica candidatos a dono morto ANTES de recusar (subtarefa 2 —
   * posdeploy-lease-morte-heartbeat-1): lease com heartbeat congelado além de
   * leaseHeartbeatStaleSeconds passa pela sonda; sessão `dead` libera a lease
   * sem esperar expires_at (waiters acordados na MESMA transação), sessão
   * viva é ADOTADA (a lane continua ocupada — nunca liberada por cima de
   * trabalho vivo, R1). Sem liberação efetiva o resultado é o mesmo de
   * sempre: sem vaga (o contagem canônica jamais re-derive sozinha).
   */
  private async postDeployLaneHasCapacity(): Promise<boolean> {
    // Gate por SESSÕES vivas no modelo pós-deploy (subtarefa 4 — R3): antes de
    // qualquer contagem, se já existir sessão viva do monitor sem linha de lease,
    // recusar o claim e registrar a evidência da sessão descoberta.
    const sessionGate = await this.postDeploySessionGateCheck()
    if (!sessionGate.hasCapacity) {
      console.warn(
        '[PostDeployVerifier] Lane pós-deploy ocupada por SESSÃO viva no Gateway (R3 — dupla reserva fechada):',
        JSON.stringify(sessionGate.evidence),
      )
      return false
    }
    const maxConcurrentEfetivo = await this.resolveMaxConcurrentEfetivo()
    if (await this.countLivePostDeployLeases(this.pool) < maxConcurrentEfetivo) return true
    const sweep = await this.sweepDeadOwnerPostDeployLeases()
    if (sweep.released === 0) return false
    return await this.countLivePostDeployLeases(this.pool) < maxConcurrentEfetivo
  }

  /**
   * Gate da lane por SESSÕES vivas no modelo pós-deploy (subtarefa 4 — R3).
   *
   * A contagem canônica (`countLivePostDeployLeases`) olha apenas linhas em
   * `motor_active_executions`; quando a linha é perdida/deletada manualmente
   * enquanto a Sessão do monitor segue viva no Gateway (evidência 26/12:
   * deploy-877ea479, overlap de duas sessões simultâneas no llama-cpu-125b entre
   * 20:36–21:54Z), o claim abriria uma segunda sessão sobre o mesmo trabalho.
   * Este gate fecha essa dupla reserva consultando as verificações ativas e,
   * para cada uma SEM lease viva correspondente, sondando a sessão persistida
   * no Gateway pela sonda canônica da subtarefa 1. Sessão `alive` ⇒ recusa com
   * evidência registrada (log estruturado + evento); nunca abre segunda sessão.
   *
   * Conservador por construção:
   * - sem `rescueConsoleApi`, sem key de sessão ou describe não-classificável →
   *   temCapacity=true (comportamento histórico; nunca piora);
   * - linhas COM `verdict_json` são rodada já fechada (o veredito nasce do fim
   *   da sessão) — nunca são candidata a sonda do gate;
   * - o predicado "sem dono vivo" é o CANÔNICO `CREMATION_NO_LIVE_OWNER_SQL`
   *   (intent-lease fresca de um claim em andamento exclui a linha — nunca
   *   bloquear o próprio claim recém-criado na corrida; quem decide é o CAS);
   * - contagem capped por maxConcurrent SEM alterar defaults nem semântica de
   *   config; o messageamento lane-cheia mantém dedupe/backoff existentes
   *   (`reemitLaneFull`).
   */
  private async postDeploySessionGateCheck(): Promise<{ hasCapacity: boolean; evidence?: Record<string, unknown> }> {
    if (!this.rescueConsoleApi || typeof this.rescueConsoleApi.getSessionStatus !== 'function') {
      return { hasCapacity: true }
    }
    let rows: Array<RowDataPacket & { batch_id: string; pv_status: string; session_key: string | null; primary_task_id: string | null }>
    try {
      const [r] = await this.pool.query<Array<RowDataPacket & { batch_id: string; pv_status: string; session_key: string | null; primary_task_id: string | null }>>(
        `SELECT pv.batch_id,
                pv.status AS pv_status,
                COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key,
                ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('pv.batch_id')} AS primary_task_id
           FROM motor_postdeploy_verifications pv
          WHERE pv.status IN ('pending', 'running')
            AND pv.verdict_json IS NULL
            AND COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) IS NOT NULL
            ${PostDeployVerifier.CREMATION_NO_LIVE_OWNER_SQL}`,
      )
      rows = r as typeof rows
    } catch (error) {
      // Falha de leitura não pode travar o claim — comportamento histórico.
      console.warn('[PostDeployVerifier] Gate de sessões vivas indisponível (falha na consulta):', error instanceof Error ? error.message : String(error))
      return { hasCapacity: true }
    }
    if (!Array.isArray(rows) || rows.length === 0) return { hasCapacity: true }
    for (const row of rows) {
      const batchId = String(row?.batch_id ?? '').trim()
      const sessionKey = String((row as { session_key?: string | null })?.session_key ?? '').trim()
      if (!batchId || !sessionKey) continue
      // task-p2-1385 subtarefa 5: agente resolvido com indicação de confiança
      // (mesma fonte dos irmãos de sentença de morte — regra dos caminhos irmãos).
      const agentId = (await this.resolveProbeAgent(batchId)).agentId
      let probeResult: PostDeploySessionProbeResult | null = null
      try {
        probeResult = await this.sessionProbeFor().probe({ sessionId: '', sessionKey, agentId })
      } catch {
        continue
      }
      if (probeResult?.status !== 'alive') continue
      // Sessão viva SEM linha de lease — dupla reserva (R3): recusa e registra.
      const evidence: Record<string, unknown> = {
        detectedBy: 'postdeploy-session-gate',
        reasonCode: 'postdeploy_lane_full_live_session',
        batchId,
        pvStatus: row.pv_status,
        sessionKey,
        agentId,
        probeReason: probeResult.reason,
        observedAt: probeResult.observedAt ?? null,
        primaryTaskId: String((row as { primary_task_id?: string | null }).primary_task_id ?? '') || null,
      }
      // Evento persistido (escopo: "guardar evidência da sessão descoberta na
      // operação de recusa (log/evento)") — mesmo sink `safeRecord` dos
      // irmãos; nunca derruba o claim se o evento falhar.
      await this.safeRecord(batchId, 'postdeploy_lane_full_live_session', evidence)
      return { hasCapacity: false, evidence }
    }
    return { hasCapacity: true }
  }

  /**
   * Sweep de dono morto na lane pós-deploy (tarefa posdeploy-lease-morte-heartbeat-1,
   * subtarefa 2) — o guarda da lane e o ActiveExecutionSweeper chamam o MESMO
   * método (fonte única da decisão, regra MEMORY das famílias "contagem por uma
   * porta, uso por outra").
   *
   * Candidata: lease 'postdeploy_monitor' com heartbeat mais velho que
   * leaseHeartbeatStaleSeconds (k ciclos de renovação; o dono vivo pulsa a
   * cada 30–45s) OU expires_at já vencido. Candidata NÃO é sentença (R1):
   *  - `alive`  → ADOTA a linha (renova heartbeat_at/expires_at; auditoria em
   *    motor_operation_log): dono (runner da API) morto, trabalho vivo — a
   *    lane NUNCA é liberada por cima de sessão viva;
   *  - `dead` sem veredito → fecha a verificação com bloqueio honesto
   *    `postdeploy_session_died` (terminal 'failed' técnico + marcador com a
   *    evidência da sonda + alerta nomeado no chat, padrão
   *    postdeploy_running_stale_terminal/cremation) e REMOVE a lease sem
   *    esperar expires_at, acordando waiters na MESMA transação (padrão do
   *    wake do ActiveExecutionSweeper — nunca DLQ silenciosa);
   *  - `done` → libera a lease SEM fechar a verificação: o veredito
   *    sobrevivente é coletado pelo resgate órfão existente
   *    (resumePendingRetries → orphan_resume → rescueOrphanVerdict) — nada
   *    neste sweep re-deriva key nem aplica veredito (subtarefa 3);
   *  - `unknown` → intocada enquanto a lease está no orçamento; só é liberada
   *    com o TTL completamente vencido (purga com auditoria) — sem evidência
   *    não se crema nem se zumbifica;
   *  - sem key de sessão (nem monitor_session_key nem session_key_expected) →
   *    mesma regra conservadora: intocada antes do TTL, purgada depois.
   *
   * Heartbeat FRESCO dentro do orçamento nunca é candidata (execução viva
   * intocada — critério (c)). Coalescente: chamadas sobrepostas (guard da
   * lane × sweeper) compartilham a MESMA passada. Sem `rescueConsoleApi` o
   * método é no-op (não existe liberação sem sonda).
   */
  async sweepDeadOwnerPostDeployLeases(): Promise<PostDeployZombieSweepSummary> {
    if (this.zombieSweepInFlight) return this.zombieSweepInFlight
    const run = (async (): Promise<PostDeployZombieSweepSummary> => {
      const summary: PostDeployZombieSweepSummary = { candidates: 0, probed: 0, adopted: 0, released: 0, blocked: 0, woken: 0, kept: 0 }
      if (!this.rescueConsoleApi) return summary
      if (typeof (this.pool as { getConnection?: unknown }).getConnection !== 'function') return summary
      let rows: Array<RowDataPacket & {
        execution_id: string
        lease_owner_instance?: string | null
        batch_id: string | null
        pv_status: string | null
        lease_expired: number | string
        session_key: string | null
        primary_task_id: string | null
      }> = []
      try {
        const [r] = await this.pool.query<typeof rows>(
          `SELECT mae.execution_id,
                  mae.tarefa_id,
                  mae.owner_instance AS lease_owner_instance,
                  (mae.expires_at <= NOW()) AS lease_expired,
                  pv.batch_id,
                  pv.status AS pv_status,
                  COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key,
                  ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('pv.batch_id')} AS primary_task_id
             FROM motor_active_executions mae
             LEFT JOIN motor_postdeploy_verifications pv
               ON LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
            WHERE mae.phase = 'postdeploy_monitor'
              AND ( mae.expires_at <= NOW()
                    OR (mae.heartbeat_at IS NOT NULL AND mae.heartbeat_at < DATE_SUB(NOW(), INTERVAL ? SECOND))
                    -- Dono anterior à instância atual: resgate IMEDIATO no boot/sweep (migration 0145).
                    OR (mae.owner_instance IS NOT NULL AND mae.owner_instance <> ?) )`,
          [this.leaseHeartbeatStaleSeconds, this.instanceId],
        )
        rows = r
      } catch (error) {
        console.error('[PostDeployVerifier] Falha ao listar leases candidatas a dono morto:', error instanceof Error ? error.message : String(error))
        return summary
      }
      summary.candidates = rows.length
      if (rows.length === 0) return summary

      for (const row of rows) {
        const executionId = String(row.execution_id)
        const batchId = row.batch_id == null ? '' : String(row.batch_id)
        const sessionKey = String(row.session_key ?? '').trim()
        const leaseExpired = Number(row.lease_expired ?? 0) === 1
        try {
          let probeResult: PostDeploySessionProbeResult | null = null
          // task-p2-1385 subtarefa 5: confiança do agente da sonda — 404 sob
          // agente NÃO-confiável não é morte (incidente deploy-9de38e59: sweeper
          // descreveu com fallback 'biblioteca-global' sessão viva em
          // 'programador-senior' → postdeploy_session_died falso).
          let agentTrusted = true // sem sondagem ⇒ nenhuma sentença de morte por 404
          if (sessionKey && this.rescueConsoleApi) {
            const probeAgent = await this.resolveProbeAgent(batchId)
            agentTrusted = probeAgent.trusted
            probeResult = await this.sessionProbeFor().probe({ sessionId: '', sessionKey, agentId: probeAgent.agentId })
            summary.probed += 1
          }

          // (a) sessão VIVA: adota/renova — nunca liberar a lane por cima de
          // trabalho vivo (R1). Runner da API morto é o próprio caso; o
          // polling continua pelas varreduras que já usam a key persistida.
          // Dono inequivocamente anterior à instância atual (migration 0145).
          const isPreviousOwner = row.lease_owner_instance != null && String(row.lease_owner_instance) !== this.instanceId


          // Sonda viva: adoção. Dono inequivocamente anterior (migration 0145) adota SEM exigir
          // stale/TTL — no boot/swap o heartbeat congela junto com o processo e pode estar fresco,
          // mas a identidade do dono morto é fato estrutural; a MESMA linha passa a apontar para a
          // sessão existente (nenhuma segunda sessão). Demais casos: adoção conservadora via
          // predicate de zumbi (aceite R2-c/aceite (b)).
          if (probeResult && probeResult.status === 'alive') {
            const adopted = isPreviousOwner
              ? await this.adoptForeignInstanceLease(executionId, batchId, sessionKey)
              : await this.adoptZombieLease(executionId, batchId, sessionKey, probeResult)
            if (adopted) summary.adopted += 1
            else summary.kept += 1
            continue
          }

          // Dono anterior + veredito pronto: coletar pelo caminho canônico de resgate ANTES de liberar a lease — o boot/sweep converge sem reexecução e sem abrir segunda sessão.
          if (isPreviousOwner && probeResult?.status === 'done' && batchId) {
            try {
              await this.rescueVerdictFromProbe(batchId, row.primary_task_id == null ? '' : String(row.primary_task_id), sessionKey)
            } catch (err) {
              console.error(`[PostDeployVerifier] Falha ao resgatar veredito do dono anterior ${executionId}:`, err instanceof Error ? err.message : String(err))
            }
          }

          // 404 sob agente não-confiável é rebaixado a ausência de evidência (R1):
          // a lease NÃO é liberada como morte; o próximo ciclo re-decide com o
          // agente resolvido. Evento auditado para visibilidade da classe.
          if (PostDeployVerifier.isUntrusted404Death(probeResult, agentTrusted)) {
            if (batchId) {
              await this.safeRecord(batchId, 'postdeploy_probe_404_untrusted_agent', {
                batchId,
                executionId,
                sessionKey,
                motivo: 'sonda_404_sob_agente_nao_confianca',
              })
            }
            summary.kept += 1
            continue
          }

          // (b)/(c): dead sem veredito fecha com bloqueio honesto; done libera
          // para o resgate órfão existente; unknown só sai com TTL vencido.
          const dead = probeResult?.status === 'dead'
          const releasable = dead || probeResult?.status === 'done' || leaseExpired
          if (!releasable) {
            summary.kept += 1
            continue
          }

          const released = await this.releaseZombieLease({
            executionId,
            batchId,
            leaseExpired,
            dead,
            sessionKey,
            probeResult,
            primaryTaskId: row.primary_task_id == null ? '' : String(row.primary_task_id),
            isPreviousOwner,
          })
          if (released === null) {
            summary.kept += 1
            continue
          }
          summary.released += 1
          summary.woken += released.woken
          if (dead) summary.blocked += 1
        } catch (error) {
          // Adjudicação nunca derruba o ciclo (padrão dos reconcilers): a
          // lease fica para o próximo ciclo/timeout canônico.
          console.error(`[PostDeployVerifier] Falha ao adjudicar lease ${executionId}:`, error instanceof Error ? error.message : String(error))
          summary.kept += 1
        }
      }
      if (summary.candidates > 0) {
        console.log(JSON.stringify({ event: 'postdeploy_zombie_lease_sweep', ...summary, leaseHeartbeatStaleSeconds: this.leaseHeartbeatStaleSeconds }))
      }
      return summary
    })()
    this.zombieSweepInFlight = run
    try {
      return await run
    } finally {
      this.zombieSweepInFlight = null
    }
  }

  /** Instância única da sonda (contador de falhas consecutivas por sessão vive aqui). */
  private sessionProbeFor(): NonNullable<typeof this.sessionProbe> {
    if (!this.sessionProbe) {
      this.sessionProbe = createPostDeploySessionProbe({ consoleApi: this.rescueConsoleApi, logger: console })
    }
    return this.sessionProbe
  }

  /**
   * Resolve o agente da sonda pós-deploy COM indicação de confiança
   * (task-p2-1385 subtarefa 5 — causa-raiz do incidente deploy-9de38e59):
   * a sonda do sweeper descreveu a sessão com o agente fallback
   * 'biblioteca-global' enquanto a sessão do monitor vivia em
   * 'programador-senior' → 404 FALSO → sentença postdeploy_session_died.
   * Regra derivada: `trusted=false` (fallback por falha de carga ou agente
   * ausente na tarefa) ⇒ um 404 do describe NÃO é morte — é ausência de
   * evidência sob agente não-confiável (R1: ambiguidade jamais mata). O
   * próximo ciclo re-decide com o agente resolvido; nenhuma cremação/zumbificação
   * pode nascer de um describe feito sob agente não-confiável.
   */
  private async resolveProbeAgent(batchId: string): Promise<{ agentId: string; trusted: boolean }> {
    const fallback = 'biblioteca-global'
    const key = String(batchId ?? '').trim()
    if (!key) return { agentId: fallback, trusted: false }
    try {
      const tasks = await this.loadBatchTasks(key)
      const agentId = String(tasks[0]?.agent_id ?? '').trim()
      return agentId ? { agentId, trusted: true } : { agentId: fallback, trusted: false }
    } catch {
      return { agentId: fallback, trusted: false }
    }
  }

  /** true quando um `dead` vindo de 404 sob agente NÃO-confiável deve ser rebaixado a ausência de evidência. */
  private static isUntrusted404Death(probeResult: PostDeploySessionProbeResult | null, trusted: boolean): boolean {
    return probeResult?.status === 'dead' && !trusted && probeResult.reason === 'sessao_inexistente_no_gateway_404'
  }

  /**
   * Espera ativa pré-parede (task-p2-1385 subtarefa 5, requisitos 2 e 3).
   * Sondagem periódica da sessão do monitor via waitForSessionEvolution:
   *  - `done` ⇒ resgata o veredito pelo caminho canônico (rescueVerdictFromProbe)
   *    e RETÉM a parede (o trabalho já está pronto);
   *  - `evolving`/`alive_stagnant` ⇒ RETÉM a parede e REAPLOVEITA a sessão viva
   *    (a linha segue 'running'; adoção pelas varreduras + watchdog convergem);
   *  - `dead`/`unknown`/`no_session` ⇒ parede sentenciada (comportamento histórico).
   * Nunca lança (falha da espera ⇒ parede segue o caminho histórico).
   */
  private async holdWallIfSessionAlive(
    batchId: string,
    primaryTaskId: string,
  ): Promise<{ hold: boolean; sessionKey: string; agentId: string; outcome?: SessionEvolutionWaitOutcome }> {
    const empty = { hold: false, sessionKey: '', agentId: 'biblioteca-global' } as const
    try {
      const verification = await this.findVerification(batchId)
      const sessionKey = String(verification?.monitor_session_key ?? verification?.session_key_expected ?? '').trim()
      if (!sessionKey) return { ...empty }
      const { agentId } = await this.resolveProbeAgent(batchId)
      const rawPoll = Number(process.env.MOTOR_POSTDEPLOY_WALL_WAIT_POLL_MS || 60_000)
      const rawMax = Number(process.env.MOTOR_POSTDEPLOY_WALL_WAIT_MS || 300_000)
      const { outcome } = await waitForSessionEvolution(sessionKey, agentId, {
        probe: (key, aid) => this.sessionProbeFor().probe({ sessionId: '', sessionKey: key, agentId: aid }),
        pollMs: Number.isFinite(rawPoll) && rawPoll > 0 ? rawPoll : 60_000,
        maxWaitMs: Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 300_000,
      })
      if (outcome === 'done') {
        let rescued = false
        try {
          rescued = await this.rescueVerdictFromProbe(batchId, primaryTaskId, sessionKey)
        } catch {
          rescued = false
        }
        await this.safeRecord(batchId, rescued ? 'postdeploy_wall_avoided_verdict_rescued' : 'postdeploy_wall_withheld_session_done', {
          batchId,
          sessionKey,
          outcome,
          rescued,
        })
        return { hold: true, sessionKey, agentId, outcome }
      }
      if (outcome === 'evolving' || outcome === 'alive_stagnant') {
        await this.safeRecord(batchId, 'postdeploy_wall_withheld_session_alive', {
          batchId,
          sessionKey,
          outcome,
        })
        return { hold: true, sessionKey, agentId, outcome }
      }
      return { hold: false, sessionKey, agentId, outcome }
    } catch (error) {
      console.warn(`[PostDeployVerifier] Espera pré-parede falhou p/ batch ${batchId} (parede segue o caminho histórico):`, error instanceof Error ? error.message : String(error))
      return { ...empty }
    }
  }

  /** Predicate das varreduras de dono morto — o MESNO WHERE candidato (CAS). */
  private static readonly ZOMBIE_LEASE_CAS_SQL = `(
    expires_at <= NOW()
    OR (heartbeat_at IS NOT NULL AND heartbeat_at < DATE_SUB(NOW(), INTERVAL ? SECOND))
  )`


  /**
   * Resgate de veredito pelo caminho canônico (subtarefa 3, aceite R2-b): sessão terminal COM
   * resposta do dono anterior — delega ao MESMO `rescueOrphanVerdict` do fluxo órfão (subtarefa
   * 2277): sonda via `rescueConsoleApi`, parser oficial, gate de alvo efetivo, persist
   * idempotente (exige `running` + `verdict_json IS NULL` — veredito existente nunca é
   * sobrescrito) e `applyVerdict` direto, SEM reexecução e SEM abrir segunda sessão.
   */
  private async rescueVerdictFromProbe(batchId: string, primaryTaskId: string, sessionKey: string): Promise<boolean> {
    if (!batchId || !sessionKey || !this.rescueConsoleApi) return false
    const row = await this.findVerification(batchId)
    if (!row || row.status !== 'running' || row.verdict_json != null) return false
    const tasks = await this.loadBatchTasks(batchId).catch(() => [] as BatchTaskContext[])
    if (tasks.length === 0) return false
    const alvos = await this.resolverAlvosEfetivos(tasks)
    const message = createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: String(primaryTaskId ?? '').trim() || batchId,
      executionId: boundedPostdeployId(`postdeploy-foreign-owner-rescue-${batchId}-${Date.now()}`),
      correlationId: undefined,
      causationId: undefined,
      payload: { batchId },
    })
    return this.rescueOrphanVerdict(batchId, tasks, message, randomUUID(), alvos)
  }

  /**
   * Adoção por DONO ANTERIOR à instância atual (migration 0145): renova a MESMA linha apontando para a sessão existente e transfere owner_instance — sem abrir segunda sessão.
   *
   * CAS por dono: só casa em linhas cujo owner_instance é inequivocamente anterior ao da instância atual (`owner_instance IS NOT NULL AND owner_instance <> ?`). Não usa o predicate de zumbi genérico: no boot/sweep uma lease do processo anterior pode ter heartbeat FRESCO (congelou com o swap), mas o dono morto é fato estrutural provado pela identidade — não se espera stale/TTL para provar isso.
   */
  private async adoptForeignInstanceLease(
    executionId: string,
    batchId: string,
    sessionKey: string,
  ): Promise<boolean> {
    const ttlSeconds = this.leaseTtlSeconds(this.timeoutMs)
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_active_executions
          SET heartbeat_at = NOW(),
              expires_at = GREATEST(expires_at, DATE_ADD(NOW(), INTERVAL ? SECOND)),
              owner_instance = ?
        WHERE execution_id = ?
          AND phase = 'postdeploy_monitor'
          AND owner_instance IS NOT NULL
          AND owner_instance <> ?`,
      [ttlSeconds, this.instanceId, executionId, this.instanceId],
    )
    if (result.affectedRows === 0) return false
    console.warn(`[PostDeployVerifier] Lease pós-deploy ADOTADA de instância anterior (${this.instanceId}): ${executionId} (sessão ${sessionKey})`)
    if (batchId) {
      const message = this.zombieSweepMessage(batchId, 'adopt')
      await this.logOperation(batchId, 'decision', 'executed', message, {
        reasonCode: 'postdeploy_lease_adopted_live_session_foreign_owner',
        result: { executionId, sessionKey },
      })
      await this.safeRecord(batchId, 'postdeploy_lease_adopted_live_session_foreign_owner', {
        executionId,
        sessionKey,
        motivo: 'dono_anterior_a_instancia_atual_boot_sweep',
      })
    }
    return true
  }


  /**
   * Adoção da lease com sessão viva (caso (a)): renova heartbeat_at/expires_at
   * na MESMA linha (GREATEST preserva um expires_at já maior — adoção nunca
   * encurta o orçamento do dono legítimo que voltou). CAS no MESMO predicate
   * do candidato: se o dono reviveu entre a leitura e o UPDATE, nada é
   * sobrescrito. Auditoria: motor_operation_log + evento estruturado.
   */
  private async adoptZombieLease(
    executionId: string,
    batchId: string,
    sessionKey: string,
    probeResult: PostDeploySessionProbeResult,
  ): Promise<boolean> {
    const ttlSeconds = this.leaseTtlSeconds(this.timeoutMs)
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_active_executions
          SET heartbeat_at = NOW(),
              expires_at = GREATEST(expires_at, DATE_ADD(NOW(), INTERVAL ? SECOND))
        WHERE execution_id = ?
          AND phase = 'postdeploy_monitor'
          AND ${PostDeployVerifier.ZOMBIE_LEASE_CAS_SQL}`,
      [ttlSeconds, executionId, this.leaseHeartbeatStaleSeconds],
    )
    if (result.affectedRows === 0) return false
    console.warn(`[PostDeployVerifier] Lease pós-deploy ADOTADA (sessão viva no Gateway — R1): ${executionId} (sessão ${sessionKey})`)
    if (batchId) {
      const message = this.zombieSweepMessage(batchId, 'adopt')
      await this.logOperation(batchId, 'decision', 'executed', message, {
        reasonCode: 'postdeploy_lease_adopted_live_session',
        result: { executionId, sessionKey, motivo: probeResult.reason, probe: 'postDeploySessionProbe' },
      })
      await this.safeRecord(batchId, 'postdeploy_lease_adopted_live_session', {
        executionId,
        sessionKey,
        motivo: probeResult.reason,
      })
    }
    return true
  }

  /**
   * Liberação da lease de dono morto — DELETE + fechamento da verificação
   * (só no caso `dead` sem veredito) + wake dos waiters na MESMA transação
   * (padrão do wake de leases 'review' do ActiveExecutionSweeper). O DELETE é
   * CAS no MESMO predicate do candidato: dono revivo entre a sonda e a
   * transação ⇒ affectedRows=0 ⇒ nada é liberado nem fechado. O bloqueio
   * honesto usa o terminal técnico 'failed' com marcador de evidência no
   * verdict_json via COALESCE (mesma forma da claim-cremação exausta) —
   * nunca DLQ silenciosa.
   */
  private async releaseZombieLease(input: {
    executionId: string
    batchId: string
    leaseExpired: boolean
    dead: boolean
    sessionKey: string
    probeResult: PostDeploySessionProbeResult | null
    primaryTaskId: string
    /** Dono inequivocamente anterior à instância atual (migration 0145): o DELETE não exige predicate de zumbi — a identidade do dono morto é fato estrutural provado pela coluna owner_instance. */
    isPreviousOwner?: boolean
  }): Promise<{ woken: number; closedVerification: boolean } | null> {
    const connection = await this.pool.getConnection()
    let closedVerification = false
    let woken = 0
    try {
      await connection.beginTransaction()
      // Array ÚNICO de valores: spread direto em query(sql, ...[a,b]) vira
      // query(sql, a, b) — o mysql2 recebe o 3º arg como callback e o 2º como
      // valor solto, estourando "syntax error near '?'" no segundo placeholder.
      const releaseCasSql = input.isPreviousOwner === true
        ? `DELETE FROM motor_active_executions
           WHERE execution_id = ?
             AND phase = 'postdeploy_monitor'
             AND owner_instance IS NOT NULL
             AND owner_instance <> ?`
        : `DELETE FROM motor_active_executions
           WHERE execution_id = ?
             AND phase = 'postdeploy_monitor'
             AND ${PostDeployVerifier.ZOMBIE_LEASE_CAS_SQL}`
      const releaseCasValues = input.isPreviousOwner === true
        ? [input.executionId, this.instanceId]
        : [input.executionId, this.leaseHeartbeatStaleSeconds]
      const [deleted] = await connection.query<ResultSetHeader>(releaseCasSql, releaseCasValues)
      if (deleted.affectedRows === 0) {
        await connection.rollback()
        return null
      }
      if (input.dead && input.batchId) {
        // Bloqueio honesto `postdeploy_session_died`: fecha SOMENTE a
        // verificação SEM veredito (COALESCE + WHERE verdict_json IS NULL
        // preservam evidência existente); linhas terminal nunca são tocadas.
        const marker = {
          postdeploySessionDied: true,
          reasonCode: 'postdeploy_session_died',
          sessionKey: input.sessionKey,
          executionId: input.executionId,
          motivo: input.probeResult?.reason ?? 'sonda_indisponivel_lease_expirada',
          failureSignature: input.probeResult?.failureSignature ?? null,
          evidence: {
            probe: 'postDeploySessionProbe',
            observedAt: input.probeResult?.observedAt ?? null,
            probeStatus: input.probeResult?.status ?? 'sem_key',
            leaseExpired: input.leaseExpired,
          },
        }
        const [closed] = await connection.query<ResultSetHeader>(
          `UPDATE motor_postdeploy_verifications
              SET status = 'failed', verdict_json = COALESCE(verdict_json, ?), updated_at = NOW()
            WHERE batch_id = ?
              AND status IN ('running', 'pending')
              AND verdict_json IS NULL`,
          [JSON.stringify(marker), input.batchId],
        )
        closedVerification = closed.affectedRows > 0
      }
      // Wake dos waiters na MESMA transação da remoção: mensagens adiadas por
      // lane-cheia (timestamp futuro) amadurecem agora — a vaga liberada pelo
      // dono morto não espera o backoff.
      const [wake] = await connection.query<ResultSetHeader>(
        `UPDATE motor_outbox
            SET timestamp = NOW(), status = 'pending'
          WHERE destination_queue = ?
            AND type = 'DEPLOY_BATCH_SUCCEEDED'
            AND status = 'pending'
            AND timestamp > NOW()`,
        [this.queueName],
      )
      woken = Number(wake.affectedRows ?? 0)
      await connection.commit()
    } catch (error) {
      try {
        await connection.rollback()
      } catch {
        // Rollback não pode mascarar a falha original.
      }
      console.error(`[PostDeployVerifier] Falha ao liberar lease zumbi ${input.executionId}:`, error instanceof Error ? error.message : String(error))
      return null
    } finally {
      connection.release()
    }

    // Auditoria pós-commit (fail-open): nunca derruba o sweep já consolidado.
    const evento = input.dead
      ? 'postdeploy_session_died'
      : input.probeResult?.status === 'done'
        ? 'postdeploy_lease_released_session_done'
        : 'postdeploy_lease_purged_expired'
    if (input.batchId) {
      const message = this.zombieSweepMessage(input.batchId, input.dead ? 'died' : 'released')
      await this.logOperation(input.batchId, 'decision', 'executed', message, {
        reasonCode: evento,
        result: {
          executionId: input.executionId,
          sessionKey: input.sessionKey || null,
          probeStatus: input.probeResult?.status ?? 'sem_key',
          motivo: input.probeResult?.reason ?? (input.leaseExpired ? 'lease_ttl_vencido' : 'sem_evidencia'),
          closedVerification,
          woken,
        },
      })
      await this.safeRecord(input.batchId, evento, {
        executionId: input.executionId,
        sessionKey: input.sessionKey || null,
        probeStatus: input.probeResult?.status ?? 'sem_key',
        failureSignature: input.probeResult?.failureSignature ?? null,
        closedVerification,
        woken,
        leaseHeartbeatStaleSeconds: this.leaseHeartbeatStaleSeconds,
      })
    }
    if (input.dead) {
      console.warn(`[PostDeployVerifier] Lease de dono morto liberada com bloqueio honesto postdeploy_session_died: batch=${input.batchId || '—'} execução=${input.executionId} (sessão ${input.sessionKey || '—'}; waiters acordados=${woken})`)
      try {
        await this.notifier.notify({
          taskId: input.primaryTaskId || input.batchId || String(input.executionId),
          blockReason: 'postdeploy_session_died',
          summary: `Sessão do monitor pós-deploy ${input.sessionKey || '(sem key)'} morreu no Gateway sem veredito (sonda: ${input.probeResult?.reason ?? 'sem evidência'}${input.probeResult?.failureSignature ? `, assinatura ${input.probeResult.failureSignature}` : ''}). A verificação do batch ${input.batchId || '—'} ${closedVerification ? "foi fechada como 'failed' com evidência" : 'manteve o veredito existente para o resgate órfão'} e a lease da lane foi liberada sem esperar o TTL (${woken} waiter(s) acordado(s) na mesma transação). Nenhuma reemissão automática: inspeção humana do veredito perdido.`,
        })
      } catch (notifyError) {
        console.warn('[PostDeployVerifier] falha ao alertar postdeploy_session_died (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
      }
    }
    return { woken, closedVerification }
  }

  /** Mensagem sintética para a auditoria do sweep (mesma forma das varreduras). */
  private zombieSweepMessage(batchId: string, kind: 'adopt' | 'died' | 'released'): QueueMessage {
    return createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: batchId,
      executionId: boundedPostdeployId(`postdeploy-zombie-${kind}-${batchId}-${Date.now()}`),
      correlationId: undefined,
      causationId: undefined,
      payload: { batchId, zombieSweep: kind },
    })
  }

  /**
   * Desfaz atomicamente o claim recém-criado na corrida da lane (subtarefa 3).
   * Casa em duas formas, jamais em linha de outra execução:
   *  - status='pending' (comportamento histórico);
   *  - status='running' AND claim_execution_id = executionId informado (a
   *    primeira rodada agora promove pending→running ANTES do registro da
   *    execução — sem esta cláusula a corrida de lane deixaria a linha
   *    'running' órfã em vez de desfazer o claim).
   * Após o DELETE a retomada level-triggered (bootScan/resumePendingRetries)
   * vê pv.id IS NULL e o batch volta a ser reivindicável — nenhum pending
   * permanente.
   */
  private async undoPendingClaim(batchId: string, executionId?: string): Promise<void> {
    try {
      const hasExecutionId = executionId !== undefined && executionId.length > 0
      if (hasExecutionId) {
        await this.pool.query(
          `DELETE FROM motor_postdeploy_verifications
            WHERE batch_id = ?
              AND (status = 'pending'
                   OR (status = 'running' AND claim_execution_id = ?))`,
          [batchId, boundedPostdeployId(executionId!, 200)],
        )
      } else {
        await this.pool.query(
          `DELETE FROM motor_postdeploy_verifications WHERE batch_id = ? AND status = 'pending'`,
          [batchId],
        )
      }
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao desfazer claim pendente (lane cheia):', error)
    }
  }

  /**
   * TTL do lease (segundos) = timeout efetivo da auditoria + margem de 5min
   * (subtarefa 4). O registro nasce com expires_at já além da execução viva;
   * o heartbeat renova heartbeat_at/expires_at a cada 30s. Default retro-
   * compatível quando nenhum timeout é informado: 20min (comportamento
   * anterior, mantido para adaptadores que não conhecem o timeout).
   */
  private leaseTtlSeconds(timeoutEfetivoMs?: number): number {
    const base = timeoutEfetivoMs && timeoutEfetivoMs > 0 ? timeoutEfetivoMs : 1_200_000
    return Math.ceil((base + 300_000) / 1000)
  }

  /**
   * Atualiza `model` e RENOVA o heartbeat/TTL da execução ativa (subtarefa
   * 4). O heartbeat de 30s mantém expires_at sempre à frente de um relógio
   * de execução: com timeout por projeto > 20min o sweeper (que varre
   * expires_at <= NOW()) não varre a auditoria viva. Só renova leases
   * postdeploy_monitor.
   */
  private async updateMonitorExecutionModel(executionId: string, model: string | null, ttlSeconds?: number): Promise<void> {
    const ttl = this.leaseTtlSeconds(ttlSeconds)
    await this.pool.query(
      `UPDATE motor_active_executions
          SET model=?, owner_instance=?, heartbeat_at=NOW(), expires_at=DATE_ADD(NOW(), INTERVAL ? SECOND)
        WHERE execution_id=? AND phase='postdeploy_monitor'`,
      [model, this.instanceId, ttl, executionId],
    )
  }

  private async unregisterMonitorExecution(executionId: string): Promise<void> {
    try {
      await this.pool.query(
        'DELETE FROM motor_active_executions WHERE execution_id = ?',
        [executionId],
      )
    } catch (error) {
      console.warn('[PostDeployVerifier] Falha ao remover registro:', error)
    }
  }

  private async monitorProvider(projectSlug: string): Promise<string | null> {
    // Subtarefa 4: cadeia PRÓPRIA 'POSTDEPLOY' quando existir (linha
    // habilitada com provider); sem NENHUMA linha POSTDEPLOY habilitada →
    // fallback retrocompatível para 'MONITOR' (consulta atual). O escritor
    // (MonitorResolutionConsumer) segue 'MONITOR'.
    const [postdeployRows] = await this.pool.query<Array<RowDataPacket & { provider: string | null; model: string }>>(
      `SELECT provider, model FROM project_model_selection WHERE project_slug=? AND tipo='POSTDEPLOY' AND enabled=1 ORDER BY ordem LIMIT 1`, [projectSlug],
    )
    let rows = postdeployRows
    if (rows.length === 0) {
      ;[rows] = await this.pool.query<Array<RowDataPacket & { provider: string | null; model: string }>>(
        `SELECT provider, model FROM project_model_selection WHERE project_slug=? AND tipo='MONITOR' AND enabled=1 ORDER BY ordem LIMIT 1`, [projectSlug],
      )
    }
    if (rows[0]?.provider) return String(rows[0].provider)
    const model = String(rows[0]?.model ?? '')
    const slash = model.indexOf('/')
    return slash > 0 ? model.slice(0, slash) : null
  }

  /**
   * Gate pipeline_idle (task-p2-1385/2465): flag reversível SEM deploy.
   * chave `motor.postdeploy.require_idle` em motor_configuracoes: ausente ⇒
   * LIGADO por default (fail-safe — comportamento novo é o padrão); valor
   * false/0/'false'/'0' ⇒ DESLIGADO (comportamento histórico). Mesma semântica
   * e mesmo padrão fail-open de isActive(). Falha de leitura NUNCA trava o
   * claim: assume ligado e segue para a checagem do predicado canônico.
   */
  private async postDeployRequiresIdleFlagEnabled(): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { valor: boolean | number | string | null }>>(
        `SELECT valor FROM motor_configuracoes WHERE chave = 'motor.postdeploy.require_idle' LIMIT 1`,
      )
      const value = rows[0]?.valor
      if (value == null) return true // Ausente ⇒ LIGADO por default (fail-safe)
      if (typeof value === 'boolean') return value !== false ? Boolean(value) : false
      if (typeof value === 'number') return value !== 0 && !Number.isNaN(value) ? true : false
      const normalized = String(value).trim().toLowerCase()
      if (normalized === '' || normalized === 'true' || normalized === '1') return true
      if (normalized === 'false' || normalized === '0') return false
      // Valor fora do vocabulário esperado: mantém o default fail-safe (ligado).
      console.warn(`[PostDeployVerifier] Flag motor.postdeploy.require_idle com valor inesperado (${String(value)}); assumindo ligada.`)
      return true
    } catch (error) {
      console.warn('[PostDeployVerifier] Falha ao verificar flag require_idle:', error instanceof Error ? error.message : String(error))
      return true // Em caso de erro, assume ligado — a checagem abaixo decide.
    }
  }

  /** O pipeline está em repouso para o pós-deploy? Predicado canônico compartilhado com DeployRepository.isMotorIdle(). */
  private async pipelineIsIdleForPostDeploy(): Promise<boolean> {
    try {
      if (!await this.postDeployRequiresIdleFlagEnabled()) return true // Gate desligado ⇒ comportamento histórico.
      return await motorIdlePredicateIsMotorIdleQuery(this.pool)
    } catch (error) {
      // Falha na consulta NUNCA trava o claim — comportamento histórico (fail-open), mesmo padrão da lane/sessão gate.
      console.warn('[PostDeployVerifier] Gate pipeline_idle indisponível (falha na consulta):', error instanceof Error ? error.message : String(error))
      return true
    }
  }

  private async isActive(): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { valor: boolean | number | string | null }>>(
        `SELECT valor FROM motor_configuracoes WHERE chave = 'motor.postdeploy_verification.active' LIMIT 1`,
      )
      const value = rows[0]?.valor
      if (value == null) return true // Default true
      if (typeof value === 'boolean') return value
      if (typeof value === 'number') return value !== 0
      return value === 'true' || value === '1'
    } catch (error) {
      console.warn('[PostDeployVerifier] Falha ao verificar flag:', error)
      return true // Em caso de erro, assume ativo
    }
  }

  private mapStatus(verdictStatus: string): string {
    switch (verdictStatus) {
      case 'CONSISTENTE': return 'consistent'
      case 'INCONGRUENTE': return 'incongruent'
      case 'INCONCLUSIVO': return 'inconclusive'
      default: return 'unknown'
    }
  }

  /**
   * Yield da verificação pós-deploy quando o pipeline reativa (tarefa
   * task-p2-1385, subtarefa 4). Requisito do usuário: "Caso uma verificação
   * pós deploy esteja rodando e uma tarefa for para análise ou em andamento,
   * ela deve ser pausada, e reiniciada quando o motor estiver novamente em
   * repouso."
   *
   * Para cada linha `running` COM lease viva de postdeploy_monitor:
   *  (a) sonda canônica da sessão (createPostDeploySessionProbe — a MESMA
   *      instância compartilhada com guard/sweeper); sem Console consultável
   *      não há certeza ⇒ jamais abortar (regra R1 da sonda);
   *  (b) probe 'alive' ⇒ abort via ConsoleHttpApi.abortSession (/api/chat/abort),
   *      padrão ReadLoopGuard — NUNCA enviar mensagem em sessão com run ativo
   *      (decisão Alexandre, incidente 1137); probe done/dead/unknown ⇒ no-op;
   *  (c) purga das leases postdeploy_monitor do batch + CAS running→pending
   *      SEM consumir retry_count (pausa não é falha; verdict_json intocado);
   *  (d) re-enfileiramento DEPLOY_BATCH_SUCCEEDED {retry:true} pelo outbox da
   *      fila dedicada com delay mínimo (`yieldRequeueDelayMs`) e âncora de
   *      correlation_id 'postdeploy-yield-' — histerese anti ping-pong: só
   *      volta quando o motor repousar E o gate pipeline_idle (subtarefa 3)
   *      deixar claimar. Reinício = NOVA sessão (usuário pediu reiniciar,
   *      não retomar): a retomada canônica cria sessão própria.
   *
   * Idempotente por construção: tudo é CAS/guardado por lease viva; chamadas
   * concorrentes ou repetidas não duplicam abort nem reemissão (a segunda vê
   * linha já pending). Nunca lança.
   */
  async yieldRunningForPipeline(
    reason: string,
    options?: { nowMs?: number; batchIds?: readonly string[] },
  ): Promise<YieldSummary> {
    const summary: YieldSummary = { candidates: 0, aborted: 0, yielded: 0, skippedNoLease: 0, deferred: 0 }
    try {
      // Filtro opcional por batch (reconciler decide o grace por projeto e
      // passa as elegíveis): sem ele a varredura global poderia abortar uma
      // corrida recém-iniciada de OUTRO projeto — 'verificação com progresso
      // legítimo dentro do grace nunca é pausada' vale para todas as linhas.
      const batchFilter = Array.isArray(options?.batchIds) && options.batchIds.length > 0
        ? `AND pv.batch_id IN (${options.batchIds.map(() => '?').join(', ')})`
        : ''
      const [rows] = await this.pool.query<Array<RowDataPacket & {
        batch_id: string
        retry_count: number | null
        session_key: string | null
        primary_task_id: string | null
      }>>(
        `SELECT pv.batch_id,
                pv.retry_count,
                COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key,
                ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('pv.batch_id')} AS primary_task_id
           FROM motor_postdeploy_verifications pv
           JOIN deploy_batches db ON db.batch_id = pv.batch_id
          WHERE db.status = 'succeeded'
            AND db.finished_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
            AND pv.status = 'running'
            ${batchFilter}
            AND EXISTS (
              SELECT 1 FROM motor_active_executions mae
               WHERE mae.phase = 'postdeploy_monitor'
                 AND mae.expires_at > NOW()
                 AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
            )`,
        batchFilter ? (options?.batchIds ?? []).map(String) : [],
      )
      summary.candidates = rows.length
      for (const row of rows) {
        const batchId = String(row.batch_id)
        // Idempotência entre ciclos: pausa vigente (mensagem do yield ainda
        // 'pending' no outbox, aguardando amadurecer) ⇒ não re-abort nem
        // re-defer a mesma pausa por ciclo — a retomada acontece quando a
        // linha amadurecer e o gate pipeline_idle (subtarefa 3) liberar.
        let pendingYields = 0
        try {
          const [pendingRows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
            `SELECT COUNT(*) AS total FROM motor_outbox
              WHERE type = 'DEPLOY_BATCH_SUCCEEDED'
                AND destination_queue = ?
                AND correlation_id LIKE ?
                AND status = 'pending'`,
            [this.queueName, `${yieldCorrelationAnchor(batchId)}%`],
          )
          pendingYields = Number(pendingRows[0]?.total ?? 0)
        } catch (error) {
          // Sem certeza da pausa vigente não se aborta (fail-safe conservador).
          console.warn(`[PostDeployVerifier] Yield — contagem de pausas vigentes falhou p/ batch ${batchId} (no-op):`, error instanceof Error ? error.message : String(error))
          continue
        }
        if (pendingYields > 0) {
          summary.deferred += 1
          continue
        }
        const sessionKey = String(row.session_key ?? '').trim()
        const consoleApi = this.rescueConsoleApi
        if (!sessionKey || !consoleApi) {
          // Sem key ou sem Console não há certeza de sessão viva ⇒ nunca abortar.
          summary.skippedNoLease += 1
          continue
        }
        // task-p2-1385 subtarefa 5: mesma resolução com confiança dos irmãos de sentença.
        const agentId = (await this.resolveProbeAgent(batchId)).agentId
        const target: PostDeploySessionTarget = { sessionId: '', sessionKey, agentId }
        let status: string
        try {
          status = (await this.sessionProbeFor().probe(target)).status
        } catch (error) {
          console.warn(`[PostDeployVerifier] Yield — sonda falhou p/ batch ${batchId} (no-op):`, error instanceof Error ? error.message : String(error))
          continue
        }
        if (status !== 'alive') continue // done/dead/unknown ⇒ dono não está rodando; pausar nada.
        summary.aborted += 1
        try {
          await consoleApi.abortSession?.({ sessionId: '', sessionKey, agentId })
        } catch (error) {
          // Abort é best-effort documentado no contrato do ConsoleHttpApi;
          // a pausa do banco segue mesmo com erro de abort (lease purgada).
          console.warn(`[PostDeployVerifier] Yield — abortSession falhou p/ batch ${batchId}:`, error instanceof Error ? error.message : String(error))
        }
        await this.purgeStaleMonitorLeases(batchId)
        if (!await this.rependRunningToPendingForYield(batchId)) continue // CAS perdedor: outra instância já pausou.
        // Histerese anti ping-pong (subtarefa 4): timestamp FUTURO agora+delay
        // gravado com respectMessageTimestamp — o OutboxPublisher só publica
        // quando amadurece; junto, o gate pipeline_idle (subtarefa 3) impede
        // claim novo enquanto o pipeline não repousar. Reinício = NOVA sessão.
        // A âncora 'postdeploy-yield-<token>' é estável por batch e a cauda
        // <epoch> torna a chave lógica (type,task_id,correlation_id) única por
        // pausa — nunca colide com uma reemissão anterior já publicada.
        const requeueAtMs = (options?.nowMs ?? Date.now()) + this.yieldRequeueDelayMs
        const requeueAt = new Date(requeueAtMs)
        const retryMessage = createQueueMessage({
          type: 'DEPLOY_BATCH_SUCCEEDED',
          taskId: String(row.primary_task_id ?? '').trim() || batchId,
          executionId: boundedPostdeployId(`postdeploy-yield-${batchId}-${requeueAtMs}`),
          correlationId: `${yieldCorrelationAnchor(batchId)}${requeueAtMs}`,
          causationId: undefined,
          // timestamp FUTURO: createQueueMessage grava ISO; insertRetryOutbox
          // com respectMessageTimestamp persiste este valor no outbox (o
          // publisher só publica quando amadurece — mesmo contrato da
          // reemissão lane-cheia).
          timestamp: requeueAt.toISOString(),
          payload: { batchId, retry: true },
        })
        try {
          await this.insertRetryOutbox(this.pool, retryMessage, { respectMessageTimestamp: true })
        } catch (error) {
          console.error(`[PostDeployVerifier] Yield — falha ao re-enfileirar batch ${batchId}:`, error instanceof Error ? error.message : String(error))
          continue
        }
        summary.yielded += 1
        await this.safeRecord(batchId, 'postdeploy_yielded_pipeline_busy', {
          batchId,
          sessionKey,
          reason,
          probeStatus: status,
          agentId,
        })
        await this.logOperation(batchId, 'decision', 'executed', retryMessage, {
          reasonCode: 'postdeploy_yielded_pipeline_busy',
          result: { batchId, sessionKey, reason, probeStatus: status, agentId, requeueAt: requeueAt.toISOString(), yieldDelayMs: this.yieldRequeueDelayMs },
        })
      }
    } catch (error) {
      // Nunca lança para o chamador (reconciler não pode derrubar o ciclo).
      console.error('[PostDeployVerifier] yieldRunningForPipeline falhou:', error instanceof Error ? error.message : String(error))
    }
    return summary
  }

  /** CAS de pausa: running→pending SEM consumir retry_count e sem tocar verdict_json. */
  private async rependRunningToPendingForYield(batchId: string): Promise<boolean> {
    try {
      const [result] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications
            SET status = 'pending', updated_at = NOW()
          WHERE batch_id = ?
            AND status = 'running'
            AND verdict_json IS NULL`,
        [batchId],
      )
      return result.affectedRows > 0
    } catch (error) {
      console.error(`[PostDeployVerifier] Yield — falha ao re-pendenciar batch ${batchId}:`, error instanceof Error ? error.message : String(error))
      return false
    }
  }

  private async safeRecord(batchId: string, evento: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.events.record(`batch:${batchId}`, evento, 'motor', payload)
    } catch {
      // Auditoria nunca derruba o fluxo principal
    }
  }

  private async logOperation(
    batchId: string,
    phase: OperationPhase,
    outcome: OperationOutcome,
    message: QueueMessage,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const operationId = randomUUID()
    await this.logger?.append({
      operationId,
      sequence: 1,
      phase,
      outcome,
      messageId: message.messageId,
      messageType: message.type,
      correlationId: message.correlationId,
      causationId: message.causationId,
      taskId: message.taskId,
      batchId,
      ...(extra as any),
    })
  }

  // ─── Watchdog de estagnação da sessão pós-deploy (task-p2-1385 subtarefa 5) ──────────

  /**
   * Estado do watchdog POR BATCH dentro deste verificador:
   * - lastFingerprint: último activity.fingerprint observado via sonda canônica;
   * - cyclesWithoutChange: ciclos consecutivos com fingerprint inalterada;
   * - lastObservedAtMs: quando a última sondagem bem-sucedida ocorreu.
   * O mapa vive enquanto o processo vivo; entradas são purgadas junto com o batch terminal.
   */
  private readonly watchdogStagnationState = new Map<string, {
    lastFingerprint: string | null
    cyclesWithoutChange: number
    lastObservedAtMs: number
  }>()

  /** Ciclos consecutivos sem mudança antes do restart por estagnação (default 2 ⇒ ~30min no ciclo de 15min). */
  get watchdogStagnantThreshold(): number {
    const raw = Number(process.env.MOTOR_POSTDEPLOY_WATCHDOG_STAGNANT_CYCLES ?? '') || 2
    return Math.max(1, Math.trunc(raw))
  }

  /**
   * Decide progresso/estagnação para um batch candidato — consumido pelo PostDeploySessionWatchdog.
   * Regras herdadas da classe R1 (ambiguidade jamais mata):
   * - sessão ALIVE com fingerprint NOVO ⇒ 'progress' (renova heartbeat);
   * - sessão ALIVE SEM sinal novo ou mesmo fingerprint por >= threshold ciclos ⇒ 'stagnant_restart';
   * - dead/done/unknown/no-console ⇒ 'noop' (outros mecanismos cuidam: veredito, resgate órfão,
   *   gate de lane; o watchdog não decide morte nem inventa progresso).
   */
  async evaluateWatchdogStagnation(batchId: string, nowMs: number): Promise<import('./PostDeploySessionWatchdog.js').WatchdogDecision> {
    const key = String(batchId ?? '').trim()
    if (!key) return { action: 'noop', reason: 'batch_id_vazio' }

    // Resolve session_key + agent_id exatamente como os demais consumidores do verifier.
    let row: RowDataPacket & { session_key: string | null } | undefined
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { batch_id: string; pv_status: string; session_key: string | null }>>(
        `SELECT pv.batch_id,
                pv.status AS pv_status,
                COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key
           FROM motor_postdeploy_verifications pv
          WHERE pv.batch_id = ? AND pv.status = 'running'`,
        [key],
      )
      row = (Array.isArray(rows) ? rows[0] : undefined)
    } catch (error) {
      console.warn(`[PostDeployVerifier] Watchdog — falha ao ler verificação ${key}:`, error instanceof Error ? error.message : String(error))
      return { action: 'noop', reason: 'leitura_falhou' }
    }
    if (!row || !String(row.session_key ?? '').trim()) return { action: 'noop', reason: 'verificacao_inexistente_ou_sem_sessao' }

    // task-p2-1385 subtarefa 5: mesma resolução com confiança dos irmãos (regra dos caminhos irmãos).
    const agentId = (await this.resolveProbeAgent(key)).agentId

    let probeResult: PostDeploySessionProbeResult | null = null
    try {
      probeResult = await this.sessionProbeFor().probe({ sessionId: '', sessionKey: String(row.session_key), agentId })
    } catch {
      return { action: 'noop', reason: 'sonda_indisponivel' } // erro não-transiente vira unknown dentro da sonda; aqui só rede extrema.
    }

    const state = this.watchdogStagnationState.get(key) ?? { lastFingerprint: null, cyclesWithoutChange: 0, lastObservedAtMs: nowMs }

    if (probeResult?.status === 'alive') {
      const fp = typeof probeResult.activityFingerprint === 'string' && probeResult.activityFingerprint.length > 0 ? probeResult.activityFingerprint : null
      if (fp !== null && fp !== state.lastFingerprint) {
        // Fingerprint NOVO ⇒ progresso real observado — zera o contador e renova heartbeat via ação 'progress'.
        this.watchdogStagnationState.set(key, { lastFingerprint: fp, cyclesWithoutChange: 0, lastObservedAtMs: nowMs })
        return { action: 'progress', reason: `fingerprint_mudou(${String(state.lastFingerprint ?? '').slice(0, 8)}→${fp.slice(0, 8)})` }
      }
      const nextCount = state.cyclesWithoutChange + 1
      this.watchdogStagnationState.set(key, { lastFingerprint: state.lastFingerprint, cyclesWithoutChange: nextCount, lastObservedAtMs: nowMs })
      if (nextCount >= this.watchdogStagnantThreshold) {
        return { action: 'stagnant_restart', reason: `sessao_alive_sem_progresso_${nextCount}_ciclos`, consecutiveCyclesWithoutChange: nextCount }
      }
      return { action: 'noop', reason: `aguardando_threshold(${nextCount}/${this.watchdogStagnantThreshold})` }
    }

    // dead/done/unknown/no-console ⇒ no-op determinístico. Limpa estado para não contaminar um futuro retry do mesmo batch.
    this.watchdogStagnationState.delete(key)
    return { action: 'noop', reason: probeResult ? `status_${probeResult.status}` : 'sonda_nula' }
  }

  /**
   * Restart por estagnação — primitiva canônica completa (abort é responsabilidade do caller?
   * NÃO: aqui o abort já foi feito pelo watchdog via consoleApi antes? Sim — ver restartStagnatedPostDeployBatch).
   * Sequência atômica-best-effort idêntica ao caminho de cremação/yield:
   * 1. purga leases órfãs do batch (prefixo exato);
   * 2. CAS re-pend com retry_count+1 via cremateOrTerminalizeClaim ('cremated') ou terminal failed;
   * 3. reemissão DEPLOY_BATCH_SUCCEEDED {retry:true} ancorada em postdeployWatchdogCorrelationAnchor(batchId)+epoch,
   *    timestamp FUTURO agora + yieldRequeueDelayMs (histerese anti ping-pong, mesma regra da subtarefa 4);
   * 4. evento postdeploy_watchdog_stagnant_restart + linha no operation_log.
   */
  async restartStagnatedPostDeployBatch(
    batchId: string,
    decision: import('./PostDeploySessionWatchdog.js').WatchdogDecision,
  ): Promise<'restarted' | 'skipped'> {
    const key = String(batchId ?? '').trim()
    if (!key) return 'skipped'

    // Abort best-effort da sessão estagnada antes de qualquer transição (mesmo contrato do yield).
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { session_key: string | null }>>(
        `SELECT COALESCE(NULLIF(monitor_session_key,''), NULLIF(session_key_expected,'')) AS session_key FROM motor_postdeploy_verifications WHERE batch_id=? AND status='running'`,
        [key],
      )
      const sessionKey = Array.isArray(rows) && rows[0]?.session_key ? String((rows as any)[0].session_key).trim() : ''
      // task-p2-1385 subtarefa 5: mesma resolução com confiança dos irmãos (regra dos caminhos irmãos).
      const agentId = (await this.resolveProbeAgent(key)).agentId
      if (sessionKey && typeof (this.rescueConsoleApi as any)?.abortSession === 'function') {
        await (this.rescueConsoleApi as any).abortSession({ sessionId: '', sessionKey, agentId })
      }
    } catch {
      // abort é best-effort; o re-pend acontece mesmo sem ele.
    }

    // 1+2. Purga + CAS cremação/re-pend na primitiva canônica existente.
    await this.purgeStaleMonitorLeases(key)
    const cremationOutcome = await this.cremateOrTerminalizeClaim(key)
    if (cremationOutcome !== 'cremated') return 'skipped' // terminal/skipped ⇒ outro dono já resolveu ou cota esgotou — nada a fazer aqui.

    // 3. Reemissão outbox ancorada no watchdog + histerese temporal da subtarefa 4.
    const nowMs = Date.now()
    const requeueAtMs = nowMs + this.yieldRequeueDelayMs
    let primaryTaskId = key
    try { const tasks = await this.loadBatchTasks(key); primaryTaskId = String(tasks[0]?.task_id ?? '').trim() || key } catch {}
    const retryMessage = createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: primaryTaskId,
      executionId: boundedPostdeployId(`postdeploy-watchdog-${key}-${nowMs}`),
      correlationId: `${postdeployWatchdogCorrelationAnchor(key)}${nowMs}`,
      causationId: undefined,
      timestamp: new Date(requeueAtMs).toISOString(),
      payload: { batchId: key, retry: true },
    })
    try {
      await this.insertRetryOutbox(this.pool, retryMessage, { respectMessageTimestamp: true })
    } catch (error) {
      console.error(`[PostDeployVerifier] Watchdog — falha ao re-enfileirar ${key}:`, error instanceof Error ? error.message : String(error))
      // Mesmo se a reemissão falhar, o re-pend já ocorreu; não há rollback seguro.
    }

    // 4. Auditoria completa.
    await this.safeRecord(key, 'postdeploy_watchdog_stagnant_restart', {
      batchId: key,
      decisionReason: decision.reason ?? '(sem motivo)',
      consecutiveCyclesWithoutChange: decision.consecutiveCyclesWithoutChange ?? null,
      cremationOutcome,
      requeuedWithTimestamp: new Date(requeueAtMs).toISOString(),
    })
    await this.logOperation(key, 'decision', 'executed', retryMessage, {
      reasonCode: 'postdeploy_watchdog_stagnant_restart',
      result: { batchId: key, decisionReason: decision.reason ?? null, consecutiveCyclesWithoutChange: decision.consecutiveCyclesWithoutChange ?? null },
    })

    return 'restarted'
  }

  private async logError(reasonCode: string, message: QueueMessage): Promise<void> {
    await this.logOperation('unknown', 'failed', 'failed', message, { reasonCode })
  }
}
