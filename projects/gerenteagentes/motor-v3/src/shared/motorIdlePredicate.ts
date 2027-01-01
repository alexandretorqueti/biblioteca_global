/**
 * Fonte única do predicado de ociosidade do pipeline (tarefa task-p2-1385,
 * subtarefa 3 — gate de repouso da verificação pós-deploy).
 *
 * Regra da casa ("quem conta e quem usa compartilham a decisão"): antes desta
 * extração só existia `DeployRepository.isMotorIdle()`; agora ele E o gate
 * `pipeline_idle` do `PostDeployVerifier.handle()` consultam exatamente este
 * módulo — sem SQL duplicado nem deriva silenciosa entre os dois consumidores.
 * A ociosidade vem sempre de FATOS PERSISTIDOS no banco, nunca de memória do
 * processo: o motor NÃO está em repouso se houver qualquer um destes fatos:
 *   - subtarefas 'running' | 'delivered' | 'verifying';
 *   - análise iniciada (`task_runtime_facts.analysis_started_at IS NOT NULL`);
 *   - jobs de teste pendentes/em processamento (`test_gate_jobs.status IN ('pending','processing')`).
 */

import type { RowDataPacket } from 'mysql2/promise'

// Interface mínima necessária pelos helpers de consulta (query + row).
type Queryable = {
  query<T extends Array<any>>(sql: string): Promise<[T, any]>
}

/** SQL puro que retorna UMA linha com coluna booleana-like `active`. */
export function isMotorIdleSql(): string {
  return `SELECT (EXISTS(SELECT 1 FROM subtarefas WHERE status IN ('running','delivered','verifying')) OR EXISTS(SELECT 1 FROM task_runtime_facts WHERE analysis_started_at IS NOT NULL) OR EXISTS(SELECT 1 FROM test_gate_jobs WHERE status IN ('pending','processing'))) AS active`
}

/** Helper assíncrono compartilhado pelos repositórios/consumidores. */
export async function isMotorIdleQuery(queryable: Queryable): Promise<boolean> {
  const [rows] = await queryable.query<Array<RowDataPacket & { active: number | string }>>(isMotorIdleSql())
  return Number(rows[0]?.active ?? 0) === 0
}

/** Chave canônica da flag de repouso do pós-deploy (motor_configuracoes). */
export const POST_DEPLOY_REQUIRE_IDLE_FLAG_KEY = 'motor.postdeploy.require_idle'

/** SQL puro que lê a flag `motor.postdeploy.require_idle` em motor_configuracoes. */
export function postDeployRequiresIdleFlagSql(): string {
  return `SELECT valor FROM motor_configuracoes WHERE chave = '${POST_DEPLOY_REQUIRE_IDLE_FLAG_KEY}' LIMIT 1`
}

/**
 * Fonte ÚNICA da leitura/interpretação da flag reversível SEM deploy que decide
 * se o pós-deploy respeita o repouso do pipeline (task-p2-1401 subtarefa —
 * estender à lane de yield/pausa, além do gate de início).
 *
 * Consumidores ("quem conta e quem usa compartilham a decisão"):
 *   - PostDeployVerifier.pipelineIsIdleForPostDeploy → gate pipeline_idle
 *     (decide SE inicia a verificação com o motor ocupado);
 *   - PostDeployYieldReconciler.reconcile → lane de pausa/yield (decide se uma
 *     verificação EM ANDAR é pausada quando o pipeline reativa).
 *
 * Semântica EXATA (preservada bit-a-bit do reader histórico do verifier):
 *   ausente/null ⇒ true; boolean/number ≠ 0 ⇒ Boolean(valor); strings
 *   ''/'true'/'1' ⇒ true; 'false'/'0' ⇒ false; valor fora do vocabulário ⇒
 *   true + console.warn. Erro de leitura ⇒ true fail-safe: LIGADO é sempre o
 *   default — configuração nova nunca pode ser perdida por falha de banco.
 */
/** Motivos possíveis do gate de repouso pós-deploy (resolvePostDeployGate). */
export type PostDeployGateReason = 'flag_off' | 'pipeline_active' | 'idle'

/** Resultado da decisão unificada de ociosidade pós-deploy. */
export interface PostDeployGateResult {
  /** true ⇒ o pós-deploy PODE seguir sem esperar o motor (flag off ou repouso); false ⇒ pipeline ativo. */
  active: boolean
  reason: PostDeployGateReason
}

/**
 * Resolver ÚNICO do gate de ociosidade pós-deploy (anexo Alexandre,
 * consolidado 2026-12-31 — classe "gate corrigido num ponto, irmãos
 * esquecidos" antes da extração):
 *
 *   - PostDeployVerifier.pipelineIsIdleForPostDeploy → decide SE inicia a
 *     verificação com o motor ocupado;
 *   - WorkerActivity.readPostDeployActivity → decide se o card Pós Deploy do
 *     Mapa de agentes pinta 'waiting_motor'.
 *
 * Lê SEMPRE e JUNTOS a flag `motor.postdeploy.require_idle`
 * (`postDeployRequiresIdleQuery`, semântica fail-safe preservada bit-a-bit:
 * ausente/erro ⇒ LIGADO) E o SQL canônico `isMotorIdleSql`:
 * Semântica de `active` (= "pode seguir sem esperar o motor"):
 *   • flag DESLIGADA ⇒ { active: true, reason: 'flag_off' } — INDEPENDENTE do
 *     estado do pipeline; quem consome NÃO espera nem pinta 'aguardando'
 *     (comportamento histórico preservado);
 *   • flag ligada + pipeline ATIVO ⇒ { active: false, reason: 'pipeline_active' };
 *   • flag ligada + repouso ⇒ { active: true, reason: 'idle' }.
 */
export async function resolvePostDeployGate(queryable: Queryable): Promise<PostDeployGateResult> {
  if (!await postDeployRequiresIdleQuery(queryable)) return { active: true, reason: 'flag_off' }
  const idle = await isMotorIdleQuery(queryable)
  return idle ? { active: true, reason: 'idle' } : { active: false, reason: 'pipeline_active' }
}

export async function postDeployRequiresIdleQuery(queryable: Queryable): Promise<boolean> {
  try {
    const [rows] = await queryable.query<Array<RowDataPacket & { valor: boolean | number | string | null }>>(postDeployRequiresIdleFlagSql())
    const value = rows[0]?.valor
    if (value == null) return true // Ausente ⇒ LIGADO por default (fail-safe)
    if (typeof value === 'boolean') return value !== false ? Boolean(value) : false
    if (typeof value === 'number') return value !== 0 && !Number.isNaN(value) ? true : false
    const normalized = String(value).trim().toLowerCase()
    if (normalized === '' || normalized === 'true' || normalized === '1') return true
    if (normalized === 'false' || normalized === '0') return false
    // Valor fora do vocabulário esperado: mantém o default fail-safe (ligado).
    console.warn(`[motorIdlePredicate] Flag ${POST_DEPLOY_REQUIRE_IDLE_FLAG_KEY} com valor inesperado (${String(value)}); assumindo ligada.`)
    return true
  } catch (error) {
    console.warn('[motorIdlePredicate] Falha ao verificar flag require_idle:', error instanceof Error ? error.message : String(error))
    return true // Em caso de erro, assume ligado — a checagem abaixo decide.
  }
}
