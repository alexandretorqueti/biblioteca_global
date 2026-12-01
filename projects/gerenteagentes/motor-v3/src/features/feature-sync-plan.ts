/**
 * GF7 (D12) — plano de sincronização base→feat, função pura.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §6.2 (D12) e §9 GF7.
 *
 * `planFeatureSync(features, baseHead)` retorna exatamente as funcionalidades
 * que precisam de merge base→feat:
 * - `status = 'em_andamento'`
 * - `sync_state = 'ok'`
 * - `last_synced_base_sha` diferente de `baseHead` (NULL conta como
 *   divergente quando `baseHead` não é nulo)
 *
 * Ignora (nunca no resultado): `concluida`, `sync_state = 'conflict'` e
 * funcionalidades já sincronizadas (sha igual). Sem I/O, sem mutação dos
 * arrays/objetos de entrada.
 */

export interface FeatureSyncInput {
  status: string
  sync_state: string
  last_synced_base_sha: string | null
}

/**
 * Calcula a lista de funcionalidades que precisam de merge base→feat.
 *
 * @param features funcionalidades (status, sync_state, last_synced_base_sha)
 * @param baseHead SHA do HEAD da base (ou null quando desconhecido)
 * @returns novo array com apenas as features pendentes de sincronização
 */
export function planFeatureSync(
  features: readonly FeatureSyncInput[],
  baseHead: string | null,
): FeatureSyncInput[] {
  const pending: FeatureSyncInput[] = []
  for (const feature of features) {
    if (feature.status !== 'em_andamento') continue
    if (feature.sync_state !== 'ok') continue
    if (baseHead !== null && feature.last_synced_base_sha === baseHead) continue
    pending.push(feature)
  }
  return pending
}
