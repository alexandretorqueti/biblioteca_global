import type { RowDataPacket } from 'mysql2/promise'
import type { SqlQueryable } from './DerivedTaskStatus.js'

/**
 * task-p2-1450 (Aviso "aguardando tarefa urgente" quando o dispatch fica retido por dreno/lock de urgente, caso 1420): visibilidade da espera derivada do lock. Família análoga a CapacityWaitVisibility.ts: projeção pura, level-triggered e aditiva — nenhum estado novo é persistido; quando o lock é liberado ou a urgente morre, o motivo desaparece sozinho na próxima leitura.
 *
 * Regra derivada (escopo da subtarefa): `awaiting_urgent_task` aparece quando a fila de retenção (`task_runtime_facts.capacity_wait_reason_code IN ('deploy_drain','deploy_swap')`) coincide com `motor_deploy_lock.locked_by LIKE 'urgente-%'` E a urgente está viva — critério de vida SEMPRE reutilizado de `DeployRepository.urgentLockOwnerActive` (mesma consulta/condição; sem SQL divergente). O portão de drenagem escreve exatamente esses motivos em `capacity_wait_*` no claim retido (`MySqlTaskCoordinatorRepository.recordCapacityWait(..., 'deploy_drain'|'deploy_swap', ...)`), então a coincidência dos dois fatos já explica "por que a tarefa despausada não anda". Fluxo de requeue/claim NÃO é tocado aqui.
 */

import { URGENT_LOCK_LIVE_GRACE_MS } from '../deploy/DeployRepository.js'
import type { DeployRepository as DeployRepositoryType } from '../deploy/DeployRepository.js'

export const AWAITING_URGENT_TASK_REASON = 'awaiting_urgent_task' as const

/** Donos de lock que NÃO são lane urgente (batch avulso, merge manual etc.) nunca projetam este motivo. */
const URGENT_LOCK_PREFIX = 'urgente-'

export interface UrgentDrainWaitProjection {
  reasonCode: typeof AWAITING_URGENT_TASK_REASON
  details: {
    /** external_id da urgente segurando o lock (`locked_by.slice('urgente-'.length)`). */
    waitingForTaskId: string | null
    lockedBy: string | null
    /** Início do lock/dreno — ISO ou texto bruto; ausente só se o banco não tiver relógio. */
    since: string | null
    /** Título curto da urgente quando disponível (sem título → null). */
    urgentTitle: string | null
  }
}

interface RetentionRow extends RowDataPacket {
  taskId?: number | string | null
  externalId?: string | null
  reasonCode?: string | null
  since?: Date | string | null
  terminalStatus?: string | null
}

function toIso(value: unknown): string | null {
  if (value == null || value === '') return null
  const date = new Date(String(value))
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

/** Porta de vida da lane urgente (mesma consulta/condição do portão de drenagem).
 *
 * Estruturalmente compatível com `DeployRepository` — o wiring real injeta o próprio repositório para que a projeção use EXATAMENTE o critério de vida do portão (sem SQL duplicado/divergente).
 */
export type UrgentLockLifeReader = Pick<DeployRepositoryType, 'urgentLockOwnerActive'>

/** Query da fila de retenção por dreno visível — exportada para asserção nos testes dedicados. */
export const URGENT_DRAIN_RETENTION_QUERY = `SELECT t.id AS taskId, t.external_id AS externalId,
       f.capacity_wait_reason_code AS reasonCode, f.capacity_wait_since AS since,
       f.terminal_status AS terminalStatus
  FROM task_runtime_facts f
  INNER JOIN tarefas t ON t.id = f.tarefa_id
 WHERE COALESCE(f.capacity_wait_reason_code, '') IN ('deploy_drain', 'deploy_swap')
   AND f.terminal_status IS NULL`

const LOCK_OWNER_QUERY = `SELECT CASE WHEN locked = TRUE THEN locked_by ELSE NULL END AS owner FROM motor_deploy_lock WHERE id = 1`

function titleQuery(externalId: string): string {
  return `SELECT titulo FROM tarefas WHERE external_id = ? LIMIT 1`
}

/** Trunca título longo para o badge (família visual dos avisos de capacidade). */
export function shortTitle(titulo: string | null | undefined, max = 80): string | null {
  if (!titulo) return null
  const text = String(titulo).trim()
  if (!text) return null
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

/** Guarda defensiva: tarefa terminal nunca projeta espera por dreno/urgente; só os motivos do portão contam. */
export function isDrainRetentionRow(row: RetentionRow | undefined): boolean {
  if (!row?.reasonCode || row.terminalStatus != null) return false
  return ['deploy_drain', 'deploy_swap'].includes(String(row.reasonCode))
}

/** Lista level-triggered das tarefas hoje retidas pelo portão de dreno/swap (fila visível da projeção). */
export async function fetchDrainRetentionTasks(queryable: SqlQueryable): Promise<RetentionRow[]> {
  const [rows] = await queryable.query<RowDataPacket[]>(URGENT_DRAIN_RETENTION_QUERY)
  const entries: RetentionRow[] = []
  for (const row of rows as Array<Record<string, unknown> & RetentionRow>) {
    if (!isDrainRetentionRow(row)) continue
    entries.push({ ...row })
  }
  return entries.sort((a, b) => Number(a.taskId ?? 0) - Number(b.taskId ?? 0))
}

/** Título curto da urgente (best-effort; falha de leitura → null). */
async function fetchUrgentTitle(queryable: SqlQueryable, externalId: string): Promise<string | null> {
  try {
    const [rows] = await queryable.query<RowDataPacket[]>(titleQuery(externalId), [externalId])
    const titulo = (rows as Array<{ titulo?: string | null }>)[0]?.titulo
    return shortTitle(titulo == null ? null : String(titulo))
  } catch { return null }
}

function isUrgentOwner(owner: unknown): owner is string {
  return typeof owner === 'string' && owner.startsWith(URGENT_LOCK_PREFIX)
}

export interface UrgentDrainWaitOptions {
  /** Grace de vivacidade da urgente; default `URGENT_LOCK_LIVE_GRACE_MS` do DeployRepository. */
  graceMs?: number
}

/** Monta o motivo `awaiting_urgent_task` a partir do dono vivo do lock + retenção coincidente. */
export function buildAwaitingUrgentProjection(options: { lockedBy: string; urgentExternalId: string | null; since?: Date | string | null }): UrgentDrainWaitProjection {
  return {
    reasonCode: AWAITING_URGENT_TASK_REASON,
    details: {
      waitingForTaskId: options.urgentExternalId || null,
      lockedBy: options.lockedBy,
      since: toIso(options.since ?? null),
      urgentTitle: null, // preenchido pelo fetch quando o título estiver disponível no banco
    },
  }
}

/** Relógio do lock (`since`); ausente/falha → null. */
async function fetchLockLockedAt(queryable: SqlQueryable): Promise<Date | string | null> {
  try {
    const [rows] = await queryable.query<RowDataPacket[]>(`SELECT locked_at AS lockedAt FROM motor_deploy_lock WHERE id = 1`)
    return (rows as Array<{ lockedAt?: Date | string | null }>)[0]?.lockedAt ?? null
  } catch { return null }
}

/**
 * Deriva o motivo visível "aguardando tarefa urgente" quando a fila de retenção por dreno coincide com um lock de deploy segurado por uma URGENTE VIVA. Level-triggered e aditivo: sem lock urgente vivo, sem fila retida ou em erro de leitura devolve lista vazia — o badge some sozinho ao liberar, sem limpeza explícita. O critério de vida é SEMPRE o do repositório de deploy (`urgentLockOwnerActive`, injetado como `urgentLifeReader`) para não divergir do portão que segura o dispatch; sem reader injetado a projeção degrada para vazia (fail-safe).
 */
export async function fetchAwaitingUrgentWait(
  queryable: SqlQueryable,
  urgentLifeReader?: UrgentLockLifeReader | null,
  options?: UrgentDrainWaitOptions,
): Promise<UrgentDrainWaitProjection[]> {
  try {
    const [ownerRows] = await queryable.query<RowDataPacket[]>(LOCK_OWNER_QUERY)
    const owner = (ownerRows as Array<{ owner?: string | null }>)[0]?.owner ?? null
    if (!isUrgentOwner(owner)) return []

    // Reutiliza exatamente o critério de vida da lane urgente (mesma consulta/condição do portão).
    let liveResult: Awaited<ReturnType<UrgentLockLifeReader['urgentLockOwnerActive']>> | undefined
    try {
      if (typeof urgentLifeReader?.urgentLockOwnerActive === 'function') {
        liveResult = await urgentLifeReader.urgentLockOwnerActive(options?.graceMs ?? URGENT_LOCK_LIVE_GRACE_MS)
      }
    } catch { /* fail-safe por construção: sem leitura confirmada → motivo ausente */ }
    if (!liveResult || !liveResult.live || !isUrgentOwner(liveResult.owner)) return []

    const retentionTasks = await fetchDrainRetentionTasks(queryable)
    if (!retentionTasks.length) return []

    const lockedAt = await fetchLockLockedAt(queryable)
    const externalId = String(liveResult.owner).slice(URGENT_LOCK_PREFIX.length) || null
    const title = externalId ? await fetchUrgentTitle(queryable, externalId) : null
    return [buildAwaitingUrgentProjection({ lockedBy: owner, urgentExternalId: externalId, since: lockedAt })]
      .map(projection => ({ ...projection, details: { ...projection.details, urgentTitle: title } }))
  } catch { return [] } // qualquer falha de leitura mantém o legado byte a byte (motivo ausente)
}
