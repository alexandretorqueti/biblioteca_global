import type { RowDataPacket } from 'mysql2/promise'
import type { SqlQueryable } from './DerivedTaskStatus.js'
import type { UrgentDrainWaitProjection } from './UrgentDrainWaitVisibility.js'

/**
 * Visibilidade de espera por capacidade nos endpoints HTTP do motor
 * (task-p2-1382/2449, subtarefa 3): os flags já persistidos em
 * task_runtime_facts (migration 0091) são expostos no payload de by-status e
 * no detalhe da tarefa para que o Mapa de Agentes consiga distinguir
 * "Planejada aguardando capacidade/análise" de "Planejada parada". O status
 * derivado NÃO muda: `capacity_wait_*` explica por que a próxima ação ainda
 * não começou; quem deriva estado continua sendo DerivedTaskStatusResolver.
 */

export interface CapacityWaitProjection {
  phase: string | null
  reasonCode: string | null
  limitScope: string | null
  limitValue: number
  provider: string | null
  /** Início da espera atual (`capacity_wait_since`) — ausente só em linhas antigas sem relógio. */
  since: string | null
  retryAt: string | null
  setupState?: string | null
  setupError?: string | null
  detail?: string | null
}

export interface CapacityWaitQueueEntry extends CapacityWaitProjection {
  taskId: number
  externalId: string | null
}

interface CapacityWaitFactRow extends RowDataPacket {
  phase?: string | null
  reasonCode?: string | null
  limitScope?: string | null
  limitValue?: number | string | null
  provider?: string | null
  since?: Date | string | null
  retryAt?: Date | string | null
  setupState?: string | null
  setupError?: string | null
  detail?: string | null
  terminalStatus?: string | null
}

function toIso(value: unknown): string | null {
  if (value == null || value === '') return null
  const date = new Date(String(value))
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

/** Guarda defensiva (task-p2-1059): tarefa terminal nunca projeta espera, mesmo com flags residuais no banco. */
export function projectCapacityWait(row: CapacityWaitFactRow | undefined): CapacityWaitProjection | null {
  if (!row?.phase || row.terminalStatus != null) return null
  return {
    phase: row.phase,
    reasonCode: row.reasonCode ?? null,
    limitScope: row.limitScope ?? null,
    limitValue: Number(row.limitValue ?? 0),
    provider: row.provider ?? null,
    since: toIso(row.since),
    retryAt: toIso(row.retryAt),
    setupState: row.setupState ?? null,
    setupError: row.setupError ?? null,
    detail: row.detail ?? null,
  }
}

/** Query da fila de capacidade visível — exportada para asserção nos testes dedicados. */
export const CAPACITY_WAIT_VISIBLE_QUERY = `SELECT t.id AS taskId, t.external_id AS externalId,
       f.capacity_wait_phase AS phase, f.capacity_wait_reason_code AS reasonCode,
       f.capacity_wait_limit_scope AS limitScope, f.capacity_wait_limit_value AS limitValue,
       f.capacity_wait_provider AS provider, f.capacity_wait_since AS since,
       f.capacity_wait_retry_at AS retryAt, f.capacity_wait_setup_state AS setupState,
       f.capacity_wait_setup_error AS setupError, f.capacity_wait_detail AS detail,
       f.terminal_status AS terminalStatus
  FROM task_runtime_facts f
  INNER JOIN tarefas t ON t.id = f.tarefa_id
 WHERE f.capacity_wait_phase IS NOT NULL AND f.terminal_status IS NULL
 ORDER BY f.capacity_wait_since ASC, t.id ASC`

export interface OrphanRunningEntry {
  taskId: number
  externalId: string | null
  subtaskId: number
  /** true quando existe sessão OpenClaw active (motor_agent_sessions) — alvo da re-adoção ST1. */
  hasActiveSession: boolean
  /** true quando há lease viva de development em motor_active_executions (re-adotada pela ST1). */
  hasLiveLease: boolean
  /** tri-estado exibido pelo Mapa de agentes. */
  state: 'running' | 'ownerless' | 'queue_wait'
  reason: string | null
}

/**
 * Tri-estado honesto da fila (task-p2-1410/2627): TODAS as subtarefas running
 * vêm com os dois fatos — lease viva (motor_active_executions development não
 * expirada) e sessão OpenClaw active (motor_agent_sessions). A classificação é
 * feita em memória contra getActiveExecutions() para não marcar como "sem dono"
 * um launcher vivo recém-re-adotado pela ST1.
 */
export const ORPHAN_RUNNING_SUBTASKS_QUERY = `SELECT s.id AS subtaskId, s.tarefa_id AS taskId, t.external_id AS externalId,
       EXISTS(
         SELECT 1 FROM motor_agent_sessions mas
          WHERE mas.subtarefa_id = s.id AND mas.status = 'active'
       ) AS hasActiveSession,
       EXISTS(
         SELECT 1 FROM motor_active_executions mae
          WHERE mae.tarefa_id = s.tarefa_id
            AND mae.phase = 'development'
            AND mae.expires_at > NOW()
       ) AS hasLiveLease
  FROM subtarefas s
  INNER JOIN tarefas t ON t.id = s.tarefa_id
 WHERE s.status = 'running'
 ORDER BY s.tarefa_id ASC, s.id ASC`

export interface RunningStateCounts {
  running: number
  ownerless: number
  queueWait: number
}

export interface ByStatusPayload {
  executions: unknown[]
  /** Fila visível de tarefas hoje em espera de capacidade (vazia quando ninguém espera). */
  capacityWaitQueue: CapacityWaitQueueEntry[]
  /**
   * Badge para o front consumir sem parsear a fila: `true` quando há tarefa em
   * espera legítima de capacidade/análise. Permite ao Mapa de Agentes distinguir
   * "Planejada aguardando capacidade" de "Planejada parada" (estagnação real,
   * que é o que pause/unpause resolve) sem alterar o status derivado.
   */
  capacityWaitVisible: boolean
  /**
   * task-p2-1410 (subtarefa 3): subtarefas 'running' SEM DONO — status='running'
   * sem concordância entre lease viva (motor_active_executions) e sessão/launcher.
   * Exibidas como "sem dono" (ampulheta + motivo), nunca "Em execução" falso.
   */
  orphanRunningQueue: OrphanRunningEntry[]
  orphanRunningCount: number
  /** Tri-estado completo das subtarefas running (rodando / sem dono / aguardando fila). */
  runningStateQueue?: OrphanRunningEntry[]
  runningStateCounts?: RunningStateCounts | null
}

/** Monta o payload de GET /api/motor/tasks/by-status (função pura — testável sem HTTP).
 *
 * task-p2-1450/2621 (subtarefa 1): `urgentDrainWaits` é campo ADITIVO opcional
 * com a projeção "aguardando tarefa urgente" derivada do lock de dreno por
 * urgente viva (`fetchAwaitingUrgentWait`). Consumidores antigos não veem nada
 * mudar; quem passar null/omitir mantém o payload legado idêntico. A fila e o
 * badge existentes NÃO mudam.
 *
 * task-p2-1389 exige que a rota chame exatamente `buildByStatusPayload(executions, capacityWaitQueue)`;
 * por isso o enriquecimento com órfãos é aditivo via `withOrphanRunningQueue` e o
 * `urgentDrainWaits` da rota também é anexado por fora (spread), nunca como terceiro argumento na chamada da rota.
 */
export function buildByStatusPayload(
  executions: unknown[],
  capacityWaitQueue: CapacityWaitQueueEntry[],
  urgentDrainWaits?: UrgentDrainWaitProjection[] | null,
): ByStatusPayload & { urgentDrainWaits?: UrgentDrainWaitProjection[] } {
  const base = {
    executions,
    capacityWaitQueue,
    capacityWaitVisible: capacityWaitQueue.length > 0,
    orphanRunningQueue: [],
    orphanRunningCount: 0,
  }
  return Array.isArray(urgentDrainWaits) && urgentDrainWaits.length > 0 ? { ...base, urgentDrainWaits } : base
}

interface RunningSubtaskRow {
  subtaskId: number
  taskId: number
  externalId: string | null
  hasActiveSession: boolean
  hasLiveLease: boolean
}

/** Busca TODAS as subtarefas running com os dois fatos persistidos:
 * lease viva (motor_active_executions development não expirada) e sessão OpenClaw active. */
export async function fetchRunningSubtaskStates(queryable: SqlQueryable): Promise<RunningSubtaskRow[]> {
  const [rows] = await queryable.query<RowDataPacket[]>(ORPHAN_RUNNING_SUBTASKS_QUERY)
  const entries: RunningSubtaskRow[] = []
  for (const row of rows as Array<Record<string, unknown>>) {
    const taskId = Number(row.taskId)
    if (!Number.isFinite(taskId)) continue
    entries.push({
      subtaskId: Number(row.subtaskId),
      taskId,
      externalId: row.externalId == null ? null : String(row.externalId),
      hasActiveSession: Number(row.hasActiveSession) === 1,
      hasLiveLease: Number(row.hasLiveLease) === 1,
    })
  }
  return entries
}

/** Classificação pura do tri-estado da fila — 'Em execução' exige CONCORDÂNCIA:
 * lease viva E (sessão active OU launcher vivo em memória). Sem concordância →
 * 'ownerless' visível com motivo; lease viva sem launcher/sessão refletidos →
 * 'queue_wait'. Nunca troca modelo nem altera o status derivado. */
export function classifyRunningEntries(
  runningRows: ReadonlyArray<{ subtaskId: number; taskId: number; externalId: string | null; hasActiveSession: boolean; hasLiveLease: boolean }>,
  activeExecutions: ReadonlyArray<{ taskId?: string | number | null }> = [],
): { all: OrphanRunningEntry[]; ownerless: OrphanRunningEntry[]; counts: RunningStateCounts } {
  const activeTaskRefs = new Set(
    activeExecutions
      .map(exec => (exec.taskId == null ? '' : String(exec.taskId)))
      .filter(Boolean),
  )
  const all: OrphanRunningEntry[] = []
  const ownerless: OrphanRunningEntry[] = []
  const counts: RunningStateCounts = { running: 0, ownerless: 0, queueWait: 0 }
  for (const row of runningRows) {
    const taskRefHit = activeTaskRefs.has(String(row.taskId)) || (row.externalId != null && activeTaskRefs.has(row.externalId))
    // Concordância exigida para 'Em execução': lease viva E sessão ativa OU launcher vivo.
    if (row.hasLiveLease && (row.hasActiveSession || taskRefHit)) {
      counts.running += 1
      // Permanece 'Em execução' — nada muda no contrato existente; a entrada é exposta em `all`
      // para que filtros por tarefa (detalhe GET /api/motor/task/:id) vejam o estado concordante.
      all.push({
        taskId: row.taskId,
        externalId: row.externalId,
        subtaskId: row.subtaskId,
        hasActiveSession: row.hasActiveSession,
        hasLiveLease: true,
        state: 'running',
        reason: null,
      })
      continue
    }
    if (!row.hasLiveLease && !taskRefHit) {
      // Sem lease e sem launcher ativo → estado visível 'sem dono', nunca 'rodando' falso.
      counts.ownerless += 1
      const entry: OrphanRunningEntry = {
        taskId: row.taskId,
        externalId: row.externalId,
        subtaskId: row.subtaskId,
        hasActiveSession: row.hasActiveSession,
        hasLiveLease: false,
        state: 'ownerless',
        reason: row.hasActiveSession
          ? 'sessão sem lease / aguardando re-adoção'
          : 'running sem lease e sem sessão ativa / aguardando re-adoção',
      }
      all.push(entry)
      ownerless.push(entry)
      continue
    }
    // Lease viva mas fila de capacidade pendente, ou launcher/sessão ainda não refletidos:
    // mantém-se na fila como espera visível, sem alegar execução.
    counts.queueWait += 1
    all.push({
      taskId: row.taskId,
      externalId: row.externalId,
      subtaskId: row.subtaskId,
      hasActiveSession: row.hasActiveSession,
      hasLiveLease: row.hasLiveLease,
      state: 'queue_wait',
      reason: null,
    })
  }
  return { all, ownerless, counts }
}

/** task-p2-1410 (subtarefa 3) — enriquece o payload canônico do by-status com a verdade da fila:
 * cada subtarefa running é classificada pelo tri-estado 'running' | 'ownerless' | 'queue_wait'
 * a partir da UNISSONÂNCIA lease viva + sessão/launcher. Aditivo sobre `buildByStatusPayload`:
 * quem deriva status continua sendo o resolver; aqui só se expõe honestidade da fila. */
export async function withOrphanRunningQueue(
  payload: ByStatusPayload,
  queryable: SqlQueryable,
  activeExecutions: ReadonlyArray<{ taskId?: string | number | null }> = [],
): Promise<ByStatusPayload> {
  const runningRows = await fetchRunningSubtaskStates(queryable)
  const classified = classifyRunningEntries(runningRows, activeExecutions)
  return {
    ...payload,
    orphanRunningQueue: classified.ownerless,
    orphanRunningCount: classified.ownerless.length,
    runningStateQueue: classified.all,
    runningStateCounts: classified.counts,
  }
}

/** Estado honesto de uma subtarefa individual na fila (expandido para o detalhe da tarefa).
 * task-p2-1422 (subtarefa 1): `classifyRunningEntries` passa a expor TODAS as entradas em
 * `all`, inclusive as concordantes ('running') — antes só órfãs/espera entravam, e o filtro por
 * tarefa do detalhe não veria um estado 'Em execução' genuíno. Campos novos são aditivos;
 * consumidores existentes de by-status leem apenas orphanRunningQueue/counts. */
export interface RunningStateEntry extends OrphanRunningEntry {
  hasActiveSession: boolean
}

export interface RunningHonesty {
  /** Tri-estado da pior subtarefa running da tarefa (ownerless > queue_wait > running). */
  state: 'running' | 'ownerless' | 'queue_wait'
  reason: string | null
  subtaskId: number
}

/** task-p2-1422 (subtarefa 1) — honestidade da fila por TAREFA para GET /api/motor/task/:id.
 * Reutiliza fetchRunningSubtaskStates + classifyRunningEntries (fonte única do tri-estado —
 * nenhum segundo implementation): classifica as subtarefas running da tarefa e devolve a PIOR
 * classificação entre elas (`ownerless` > `queue_wait` > `running`) ou null quando a tarefa não
 * tem subtarefa running. Aditivo sobre o payload: quem deriva `status` continua sendo o resolver. */
export async function buildRunningHonestyForTask(
  queryable: SqlQueryable,
  activeExecutions: ReadonlyArray<{ taskId?: string | number | null }> = [],
  canonicalRefs: ReadonlyArray<string> = [],
): Promise<RunningHonesty | null> {
  const refs = new Set(canonicalRefs.filter(Boolean))
  if (refs.size === 0) return null
  const runningRows = await fetchRunningSubtaskStates(queryable)
  const classified = classifyRunningEntries(runningRows, activeExecutions)
  const forTask = classified.all.filter(entry => refs.has(String(entry.taskId)))
  if (forTask.length === 0) return null
  // Pior classificação primeiro; empate → subtaskId menor (ordem determinística).
  const severity: Record<OrphanRunningEntry['state'], number> = { ownerless: 2, queue_wait: 1, running: 0 }
  let worst: OrphanRunningEntry | undefined
  for (const entry of forTask) {
    if (!worst
      || severity[entry.state] > severity[worst.state]
      || (severity[entry.state] === severity[worst.state] && entry.subtaskId < worst.subtaskId)) {
      worst = entry
    }
  }
  if (!worst) return null
  return { state: worst.state, reason: worst.reason, subtaskId: worst.subtaskId }
}

/** Lista level-triggered das tarefas hoje em espera de capacidade (fila visível do by-status). */
export async function fetchCapacityWaitingTasks(queryable: SqlQueryable): Promise<CapacityWaitQueueEntry[]> {
  const [rows] = await queryable.query<RowDataPacket[]>(CAPACITY_WAIT_VISIBLE_QUERY)
  const entries: CapacityWaitQueueEntry[] = []
  for (const row of rows as Array<Record<string, unknown> & CapacityWaitFactRow>) {
    const projection = projectCapacityWait(row)
    if (!projection || row.taskId == null) continue
    entries.push({ taskId: Number(row.taskId), externalId: row.externalId == null ? null : String(row.externalId), ...projection })
  }
  return entries.sort((a, b) => a.taskId - b.taskId)
}
