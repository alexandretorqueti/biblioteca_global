// @vitest-environment node

vi.mock('node:child_process', () => {
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) cb(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { AWAITING_URGENT_TASK_REASON, fetchAwaitingUrgentWait } from '../src/status/UrgentDrainWaitVisibility.js'
import {
  MOTOR_SCRATCH_DDL,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * task-p2-1450 caso 1420 / subtarefa 2621 — metade MySQL real da projeção
 * `awaiting_urgent_task`. Mesma família de ambiente dos testes -mysql do motor
 * (scratch isolada; falha alto sem MySQL — sem skip silencioso). Cobre o critério
 * "tarefa pausada→despausada com lock urgente de outra tarefa → payload traz motivo; liberação → motivo limpo" contra fatos persistidos reais.
 */


const env = resolveMotorMySqlEnv()

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: Pool | null = null

const URGENT_EXTERNAL_ID = 'task-p2-1413-deploy-fix'

/** Dono do lock no contrato da lane urgente (`SubtaskExecutionConsumer.runUrgentLane`): `urgente-<external_id>`. */
const URGENT_LOCK_OWNER = 'urgente-' + URGENT_EXTERNAL_ID

async function seed(): Promise<{ urgentTaskId: number; waitingTaskId: number }> {
  // FKs removidas no scratch DDL (documentado em mysql-regression-support): projeto_id pode ser literal.
  const [urgent] = await pool!.query(
    'INSERT INTO tarefas (external_id, projeto_id, titulo, urgente) VALUES (?, ?, ?, ?)',
    ['task-p2-1413-deploy-fix', 1, 'Corrigir dreno do deploy da urgente', true],
  ) as unknown as [{ insertId: number }]
  const [waiting] = await pool!.query(
    'INSERT INTO tarefas (external_id, projeto_id, titulo, auto_start) VALUES (?, ?, ?, ?)',
    ['task-p2-1420-despausada', 1, 'Tarefa despausada retida pelo dreno', false],
  ) as unknown as [{ insertId: number }]

  // Fila de retenção por dreno na tarefa aguardando (o que o portão grava no claim held).
  await pool!.query(
    `INSERT INTO task_runtime_facts (tarefa_id, capacity_wait_phase, capacity_wait_reason_code, capacity_wait_limit_scope, capacity_wait_since)
     VALUES (?, 'analysis', 'deploy_drain', 'global', NOW())`,
    [(waiting as { insertId: number }).insertId],
  )
  return { urgentTaskId: Number((urgent as { insertId: number }).insertId), waitingTaskId: Number((waiting as { insertId: number }).insertId) }
}

describe('fetchAwaitingUrgentWait — MySQL real (scratch): lock urgente + fila de retenção', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const statement of MOTOR_SCRATCH_DDL) await pool.query(statement)
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('lock urgente vivo + tarefa retida por dreno → motivo com dados da urgente; liberação do lock → motivo limpo sem limpeza explícita', async () => {
    const repo = new DeployRepository(pool!, '/tmp/wt')

    // Estado inicial: sem lock e sem retenção → nada projetado.
    await expect(fetchAwaitingUrgentWait(pool! as never, repo)).resolves.toEqual([])

    const ids = await seed()

    // Lock segurado pela lane urgente (contrato `urgente-<external_id>`), lease development fresco.
    await pool!.query(
      'UPDATE motor_deploy_lock SET locked=1, locked_by=?, locked_at=NOW(), reason=? WHERE id=1',
      [URGENT_LOCK_OWNER, 'lane urgente'],
    )
    await pool!.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status) VALUES (?, ?, ?, 'running')`,
      [ids.urgentTaskId, 1, 'Execução da urgente'],
    )
    await pool!.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, expires_at)
       SELECT CONCAT('exec-', execution_uuid()), t.id, s.id, 'development', DATE_ADD(NOW(), INTERVAL 900 SECOND)
         FROM tarefas t JOIN subtarefas s ON s.tarefa_id=t.id WHERE t.external_id='task-p2-1413-deploy-fix' LIMIT 1`,
    )

    const waits = await fetchAwaitingUrgentWait(pool! as never, repo)
    expect(waits).toHaveLength(1)
    expect(waits[0].reasonCode).toBe(AWAITING_URGENT_TASK_REASON)
    expect(waits[0].details.waitingForTaskId).toBe('task-p2-1413-deploy-fix') // external_id da URGENTE (dono do lock), não a retida
    expect(waits[0].details.lockedBy).toContain('urgente-')
    expect(waits[0].details.since).not.toBeNull() // relógio do lock presente no payload
    expect(waits[0].details.urgentTitle).toContain('dreno do deploy')

    // Level-triggered: liberar o lock (ou matar a urgente) faz o motivo sumir sozinho — sem qualquer limpeza explícita.
    await pool!.query('UPDATE motor_deploy_lock SET locked=0, locked_by=NULL, locked_at=NULL WHERE id=1')
    await expect(fetchAwaitingUrgentWait(pool! as never, repo)).resolves.toEqual([])

    // Trava de regressão: fila de retenção sozinha (sem lock urgente) nunca projeta este motivo.
    const [retention] = await pool!.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_runtime_facts WHERE capacity_wait_reason_code IN ('deploy_drain','deploy_swap') AND terminal_status IS NULL`,
    )
    expect(Number(retention[0]?.n ?? 0)).toBeGreaterThan(0)
  })
})
