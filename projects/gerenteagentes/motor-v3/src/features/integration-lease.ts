/**
 * GF5 (parte b) — lease de integração reutilizável.
 *
 * Extraído de `feature-provision.ts` (GF4) SEM alteração de comportamento:
 * mesmo SQL upsert/TTL/release de `queue/QueueLeadership.ts`, mesmo retry
 * (2s/~5min por default), mesma semântica de liberação (nunca libera hold
 * de outro holder) e liberação sempre no `finally` — sucesso, conflito ou
 * exceção do bloco protegido.
 *
 * A chave é composta pelo chamador:
 * - projeto (lote/provisão GF4): `integrationResourceKey({ projectSlug })`
 *   → `project:<slug>:integration`;
 * - funcionalidade (promote GF5): `featureIntegrationResourceKey`
 *   (promotion-target.ts) → `project:<slug>:integration:<feat-slug>`.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §3, §9 GF4/GF5.
 */
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'

export interface IntegrationLeaseDeps {
  /** Identificador do holder do lease (default: uuid@hostname). */
  instanceId?: string
  /** TTL do lease em ms (default: 30_000, mesmo piso do QueueLeadership). */
  leaseTtlMs?: number
  /** Intervalo de retry do lease em ms (default: 2_000, padrão do lock de integração). */
  leaseRetryDelayMs?: number
  /** Tempo máximo de espera pelo lease em ms (default: 300_000). */
  leaseWaitTimeoutMs?: number
  /** Função de espera (injetável para testes). */
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * Adquire o lease de integração com o MESMO contrato SQL de QueueLeadership
 * (upsert atômico que só assume lease expirado ou do próprio holder).
 */
export async function tryAcquireIntegrationLease(
  pool: Pool, key: string, instanceId: string, leaseTtlMs: number,
): Promise<boolean> {
  const ttlSeconds = Math.max(1, Math.ceil(leaseTtlMs / 1000))
  await pool.query(
    `INSERT INTO motor_queue_leadership
       (leadership_key, holder_id, lease_expires_at, acquired_at, updated_at)
     VALUES (?, ?, DATE_ADD(NOW(3), INTERVAL ? SECOND), NOW(3), NOW(3))
     ON DUPLICATE KEY UPDATE
       acquired_at = IF(lease_expires_at < NOW(3) OR holder_id = VALUES(holder_id), IF(holder_id = VALUES(holder_id), acquired_at, NOW(3)), acquired_at),
       holder_id = IF(lease_expires_at < NOW(3) OR holder_id = VALUES(holder_id), VALUES(holder_id), holder_id),
       lease_expires_at = IF(lease_expires_at < NOW(3) OR holder_id = VALUES(holder_id), DATE_ADD(NOW(3), INTERVAL ? SECOND), lease_expires_at),
       updated_at = NOW(3)`,
    [key, instanceId, ttlSeconds, ttlSeconds],
  )
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT holder_id FROM motor_queue_leadership WHERE leadership_key = ?', [key],
  )
  return rows[0]?.holder_id === instanceId
}

/** Libera apenas o próprio hold (mesma semântica de QueueLeadership.release). */
export async function releaseIntegrationLease(pool: Pool, key: string, instanceId: string): Promise<void> {
  await pool.query(
    'UPDATE motor_queue_leadership SET lease_expires_at = NOW(3), updated_at = NOW(3) WHERE leadership_key = ? AND holder_id = ?',
    [key, instanceId],
  )
}

/**
 * Executa `fn` sob o lease de integração `key`, com o mesmo contrato do loop
 * extraído de `feature-provision.ts`:
 * - disputa com retry (`leaseRetryDelayMs`) até `leaseWaitTimeoutMs`; expirado
 *   o prazo, falha limpa `lease_indisponivel` SEM executar `fn`;
 * - `fn` roda somente com o lease adquirido;
 * - liberação sempre no `finally` (sucesso, conflito ou exceção), apenas do
 *   próprio hold; erro de liberação é logado sem mascarar o erro original.
 */
export async function withIntegrationLease<T>(
  pool: Pool,
  key: string,
  fn: () => Promise<T>,
  deps: IntegrationLeaseDeps = {},
): Promise<T> {
  const instanceId = deps.instanceId ?? `${randomUUID()}@${hostname()}`
  const leaseTtlMs = Math.max(3_000, deps.leaseTtlMs ?? 30_000)
  const leaseRetryDelayMs = Math.max(0, deps.leaseRetryDelayMs ?? 2_000)
  const leaseWaitTimeoutMs = Math.max(0, deps.leaseWaitTimeoutMs ?? 300_000)
  const sleep = deps.sleep ?? defaultSleep

  const deadline = Date.now() + leaseWaitTimeoutMs
  let acquired = false
  for (;;) {
    if (await tryAcquireIntegrationLease(pool, key, instanceId, leaseTtlMs)) {
      acquired = true
      break
    }
    if (Date.now() >= deadline) {
      throw new Error(`lease_indisponivel: lease de integração ocupado (${key}) após ${leaseWaitTimeoutMs}ms de espera`)
    }
    await sleep(leaseRetryDelayMs)
  }

  try {
    return await fn()
  } finally {
    // Lease sempre liberado, inclusive em erro; erro de liberação não
    // mascara o erro original.
    if (acquired) {
      try {
        await releaseIntegrationLease(pool, key, instanceId)
      } catch (error) {
        console.warn('[integration-lease] falha ao liberar lease de integração:', error instanceof Error ? error.message : error)
      }
    }
  }
}
