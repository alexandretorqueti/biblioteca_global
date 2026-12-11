/**
 * task-p2-1272 / subtarefa 4 — janela crítica do batch de deploy.
 *
 * O batch passa a segurar o MESMO lease de integração usado pela subtarefa 1
 * (`motor_queue_leadership`, chaves de `integrationResourceKey`) com dono
 * `deploy-batch:<batchId>` e TTL renovável, desde o merge de pendências
 * iniciais (compose/snapshot) até o finalize (completeBatch/defer/conflito).
 * Sobre essa janela abre-se um lease específico de swap, `global:deploy-swap`,
 * cobrindo apenas promote → remote.start → finalize → virada blue-green — a
 * única janela que pausa claims novos (consumido pela subtarefa 5; reportado
 * pela 6). O `motor_deploy_lock` continua sendo a trava de exclusão mútua
 * entre batches.
 *
 * Invariantes (validadas em test/deploy-batch-critical-window*.test.ts):
 * - nenhum merge à base coincide com snapshot/promote do batch: enquanto o
 *   lease do batch está vivo, o segundo integrador bloqueia no
 *   `withIntegrationLease` da subtarefa 1 ou cai em `held` na decisão dela;
 * - liberação SEMPRE no caminho terminal (padrão do incidente task-p2-898):
 *   os chokepoints de fechamento de lote (`completeBatch`, `deferBatchForDrain`,
 *   `blockBatchForMergeConflict`, `isolateGateFailureMembers`,
 *   `reconcileOrphanPendingBatches`) liberam por holder, e o catch de
 *   `startPreparedBatch` libera defensivamente;
 * - lock stale (holder morto / TTL expirado) é detectado, gera alerta
 *   persistente com damping e aciona o fallback legado (espera ativa +
 *   takeover), nunca deploy pela metade (R7).
 */

/** Chave global do lease de janela de swap (promote → finalize → virada). */
export const DEPLOY_SWAP_LEASE_KEY = 'gl…swap'

/** Prefixo de holder que identifica lease pertencente a um batch de deploy. */
export const DEPLOY_BATCH_LEASE_HOLDER_PREFIX = 'deploy-batch:'

/** TTL default da janela (20min): cobre compose/promote e é renovado a cada transição. */
export const DEFAULT_BATCH_WINDOW_LEASE_TTL_MS = 20 * 60_000

/** Espera máxima pelo lease no portão duro pré-promote (30s; depois = adiar com backoff). */
export const DEFAULT_BATCH_WINDOW_ACQUIRE_WAIT_MS = 30_000

/** Intervalo de retry do portão (padrão casa: 2s). */
export const BATCH_WINDOW_LEASE_RETRY_MS = 2_000

/** Damping do alerta de lock stale (mesmo piso do reconciler de helds). */
export const BATCH_WINDOW_ALERT_DAMPING_MS = 30 * 60_000

/** Holder canônico do lease de janela de um batch. */
export function deployBatchLeaseHolderId(batchId: string): string {
  return `${DEPLOY_BATCH_LEASE_HOLDER_PREFIX}${batchId}`
}

/** `true` quando o holder pertence a um batch de deploy (não a um integrador avulso). */
export function isDeployBatchLeaseHolder(holderId: string | null | undefined): boolean {
  return typeof holderId === 'string' && holderId.startsWith(DEPLOY_BATCH_LEASE_HOLDER_PREFIX)
}

/** Extrai o batchId de um holder `deploy-batch:<batchId>`. */
export function batchIdFromLeaseHolder(holderId: string): string {
  return holderId.slice(DEPLOY_BATCH_LEASE_HOLDER_PREFIX.length)
}
