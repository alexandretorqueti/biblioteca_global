// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadFeatureContextData } from '../src/analysis/FeatureContextData.js'
import {
  applyFeatureContextScratchSchema,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * GF16 — regressão contra MySQL REAL do incidente task-p2-1208 (bloqueio 3664).
 *
 * O loader `loadFeatureContextData` (commit b63f96a1, tarefa 1175) selecionava
 * `t.status` na query de irmãs. `tarefas` NÃO tem coluna `status` (o status de
 * negócio é derivado pelo DerivedTaskStatusResolver a partir de fatos) → toda
 * análise de tarefa com `funcionalidade_id` morria em TASK_RESUME_REQUESTED com
 * `ER_BAD_FIELD_ERROR: Unknown column 't.status' in 'field list'` (3 tentativas
 * esgotadas → analysis_failed).
 *
 * (A) O loader executa contra o schema REAL (scratch fiel, sem coluna `status`
 *     em tarefas) e projeta o status aproximado das irmãs corretamente.
 * (B) Prova de mutação: a variante ANTIGA da query (com `t.status`) falha
 *     exatamente com o erro do incidente — se alguém reintroduzir a coluna no
 *     SELECT, (A) passa a falhar alto com o mesmo erro.
 *
 * Ambiente: database scratch isolada (`motor_v3_scratch<char>`), nunca a base
 * de produção do motor; falha alto (sem skip) quando o MySQL não está
 * disponível — mesmo padrão de deploy-batch-select-mysql-regression.test.ts.
 */

const env = resolveMotorMySqlEnv()

describe('loadFeatureContextData — regressão MySQL real (t.status inexistente)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyFeatureContextScratchSchema(pool)

    await pool.query(
      `INSERT INTO funcionalidades (id, project_slug, slug, nome, status, sync_state)
       VALUES (1, 'gerenteagentes', 'revisao', 'Revisão', 'em_andamento', 'ok')`,
    )
    // Tarefa em análise (a própria) + irmãs cobrindo toda a cadeia de aproximação.
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id, funcionalidade_id, paused_at) VALUES
       (9001, 1, 'Tarefa em análise', 'task-p2-9001', 1, NULL),
       (9002, 1, 'Irmã terminal',    'task-p2-9002', 1, NULL),
       (9003, 1, 'Irmã pausada',     'task-p2-9003', 1, NOW(6)),
       (9004, 1, 'Irmã em andamento','task-p2-9004', 1, NULL),
       (9005, 1, 'Irmã finalizadas', 'task-p2-9005', 1, NULL),
       (9006, 1, 'Irmã sem fatos',   'task-p2-9006', 1, NULL),
       (9007, 1, 'Fora do bloco',    'task-p2-9007', NULL, NULL)`,
    )
    await pool.query(
      `INSERT INTO task_runtime_facts (tarefa_id, terminal_status) VALUES (9002, 'completed')`,
    )
    await pool.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status) VALUES
       (9004, 1, 's1', 'verified'),
       (9004, 2, 's2', 'running'),
       (9005, 1, 's1', 'verified'),
       (9005, 2, 's2', 'cancelled')`,
    )
  // 180s → 300s (baseline cockpit-v2-migracao-1, 2026-12-24): o hook aplica
  // schema scratch sob o mesmo MySQL dos gates irmãos; 180s estourou no gate
  // completo (hookTimeout global já é 300s — este teto explícito o anulava).
  }, 300_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (database) await dropScratchDatabase(admin, database)
  })

  it('(A) loader executa sem erro e projeta o status aproximado das irmãs', async () => {
    const data = await loadFeatureContextData(pool, 'task-p2-9001')
    expect(data).not.toBeNull()
    expect(data?.funcionalidadeId).toBe(1)
    expect(data?.feature.slug).toBe('revisao')
    expect(data?.irmas).toEqual([
      { externalId: 'task-p2-9002', titulo: 'Irmã terminal', status: 'completed' },
      { externalId: 'task-p2-9003', titulo: 'Irmã pausada', status: 'pausada' },
      { externalId: 'task-p2-9004', titulo: 'Irmã em andamento', status: 'em andamento (1/2 subtarefas finalizadas)' },
      { externalId: 'task-p2-9005', titulo: 'Irmã finalizadas', status: 'subtarefas finalizadas (2/2)' },
      { externalId: 'task-p2-9006', titulo: 'Irmã sem fatos', status: 'desconhecido' },
    ])
  })

  it('(A2) lookup por id numérico também funciona (external_id OR CAST(id))', async () => {
    const data = await loadFeatureContextData(pool, '9001')
    expect(data?.funcionalidadeId).toBe(1)
    expect(data?.irmas).toHaveLength(5)
  })

  it('(B) mutação: a query ANTIGA com t.status falha exatamente como no incidente', async () => {
    const oldSql = `SELECT t.id, t.external_id, t.titulo, t.status, t.paused_at, f.terminal_status,
            (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtask_total,
            (SELECT COUNT(*) FROM subtarefas s
              WHERE s.tarefa_id = t.id
                AND s.status IN ('verified','superseded','failed','cancelled')) AS subtask_final
       FROM tarefas t
       LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
      WHERE t.funcionalidade_id = 1 AND t.id <> 9001
      ORDER BY t.id ASC`
    await expect(pool.query(oldSql)).rejects.toMatchObject({
      code: 'ER_BAD_FIELD_ERROR',
      sqlMessage: expect.stringContaining("Unknown column 't.status' in 'field list'"),
    })
  })
})
