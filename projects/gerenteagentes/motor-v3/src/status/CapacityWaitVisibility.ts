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
}

/** Monta o payload de GET /api/motor/tasks/by-status (função pura — testável sem HTTP).
 *
 * task-p2-1450/2621 (subtarefa 1): `urgentDrainWaits` é campo ADITIVO opcional
 * com a projeção "aguardando tarefa urgente" derivada do lock de dreno por
 * urgente viva (`fetchAwaitingUrgentWait`). Consumidores antigos não veem nada
 * mudar; quem passar null/omitir mantém o payload legado idêntico. A fila e o
 * badge existentes NÃO mudam.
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
  }
  return Array.isArray(urgentDrainWaits) && urgentDrainWaits.length > 0 ? { ...base, urgentDrainWaits } : base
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
