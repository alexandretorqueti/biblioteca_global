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

import type { Pool, RowDataPacket } from 'mysql2/promise'

/** SQL puro que retorna UMA linha com coluna booleana-like `active`. */
export function isMotorIdleSql(): string {
  return `SELECT (EXISTS(SELECT 1 FROM subtarefas WHERE status IN ('running','delivered','verifying')) OR EXISTS(SELECT 1 FROM task_runtime_facts WHERE analysis_started_at IS NOT NULL) OR EXISTS(SELECT 1 FROM test_gate_jobs WHERE status IN ('pending','processing'))) AS active`
}

/** Helper assíncrono compartilhado pelos repositórios/consumidores. */
export async function isMotorIdleQuery(pool: Pool): Promise<boolean> {
  const [rows] = await pool.query<Array<RowDataPacket & { active: number | string }>>(isMotorIdleSql())
  return Number(rows[0]?.active ?? 0) === 0
}
