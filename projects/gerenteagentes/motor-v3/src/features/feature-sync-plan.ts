/**
 * GF7 (D12) — plano de sincronização base→feat, função pura.
 * Regra ampliada pela GF14 (§8.1.4, task-p2-1173): retry level-triggered de
 * funcionalidades em `conflict`.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §6.2 (D12), §8.1 e §9 GF7/GF14.
 *
 * `planFeatureSync(features, baseHead)` retorna exatamente as funcionalidades
 * que precisam de merge base→feat:
 * - `status = 'em_andamento'` (regra inalterada: `concluida` permanece
 *   ignorada — a entidade saiu do ciclo);
 * - `sync_state = 'ok'` com `last_synced_base_sha` diferente de `baseHead`
 *   (NULL conta como divergente quando `baseHead` não é nulo); OU
 * - `sync_state = 'conflict'` — SEMPRE re-entra no plano (retry), mesmo com
 *   `last_synced_base_sha === baseHead`: a feat pode ter recebido a resolução
 *   do conflito por fora (tarefa de correção da GF14 ou merge humano) desde a
 *   última detecção.
 *
 * **O retry é o mecanismo de fechamento da GF14 (level-triggered — regra de
 * projeto do MEMORY: espera/retomada por varredura periódica, não por evento
 * edge)**. A cada passagem do reconciler (intervalo 5min) a feature em
 * `conflict` é reavaliada: se a base já é ancestral do ponto atual da feat,
 * o ramo crash-safe de `feature-sync-exec.ts` flipa `sync_state='ok'` +
 * `last_synced_base_sha` (`reconciled:true`) sem nenhum comando git novo —
 * fechando o ciclo §8.1.4 sem intervenção. Conflito persistente é
 * re-detectado de forma idempotente (grava apenas `sync_state='conflict'`,
 * que já é o valor; sha e feat intactos).
 *
 * Os efeitos de conflito re-disparados pelo retry são deduplicados a
 * jusante (por isso re-planejamento repetido é seguro):
 * - alerta de chat: âncora por funcionalidade + baseSha (`feature-sync-alert`);
 * - tarefa de correção: máximo 1 aberta por funcionalidade, checagem antes
 *   de criar (`sync-fix-task`, GF14);
 * - bloqueio/alertas do catálogo: dedup por primitiva/âncora (`primitives/feature.ts`, GF13).
 *
 * Ignora (nunca no resultado): `concluida` (e qualquer status que não seja
 * `em_andamento`) e funcionalidades `ok` já sincronizadas (sha igual). Sem
 * I/O, sem mutação dos arrays/objetos de entrada.
 */

export interface FeatureSyncInput {
  status: string
  sync_state: string
  last_synced_base_sha: string | null
}

/**
 * Calcula a lista de funcionalidades que precisam de merge base→feat.
 *
 * GF14 (§8.1.4): `sync_state='conflict'` re-entra sempre (retry
 * level-triggered de fechamento do ciclo de correção); `concluida` segue
 * ignorada; o filtro de "já sincronizada" (sha === baseHead) só se aplica a
 * `sync_state='ok'`.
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
    // GF14 §8.1.4: conflito re-entra no plano a cada passagem (retry
    // level-triggered). Estados fora de ok|conflict não são planejados.
    if (feature.sync_state !== 'ok' && feature.sync_state !== 'conflict') continue
    // "Já sincronizada" dispensa merge apenas quando o estado é ok; um
    // conflito com sha igual ao HEAD da base ainda pode ter recebido a
    // resolução na feat por fora e precisa ser reavaliado.
    if (
      feature.sync_state === 'ok'
      && baseHead !== null
      && feature.last_synced_base_sha === baseHead
    ) continue
    pending.push(feature)
  }
  return pending
}
