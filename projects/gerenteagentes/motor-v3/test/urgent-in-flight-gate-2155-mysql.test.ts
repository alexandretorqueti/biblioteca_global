// @vitest-environment node
/**
 * Regressão MySQL REAL do gate "urgente em voo" (task-p2-1278 / subtarefa 2155).
 *
 * Por que ambiente: os fakes de unidade não exercitam o predicado EXISTS
 * contra o schema real — o JOIN de `task_runtime_facts` (urgente SEM linha de
 * fato ainda conta: `LEFT JOIN` + `uf.terminal_status IS NULL`), o filtro de
 * bloqueios/pausa e, principalmente, a ORDEM do `wakeCapacityWaiters`
 * (`t.urgente DESC` antes dos critérios legados) são semânticas do MySQL.
 * Uma divergência aqui inverteria a prioridade na produção.
 *
 * Cobre o que a unidade não pode:
 *  - (a) `wakeCapacityWaiters` acorda a URGENTE primeiro mesmo quando a normal
 *    entrou na fila antes (requested_at mais antigo) — prioridade muda ordem.
 *  - (d/e) `hasUrgentInFlight`: urgente sem fato terminal → true; após
 *    `terminal_status='completed'` → false (item 5: gate libera, fluxo normal
 *    retoma); urgente bloqueada/pausada → false (não leva o projeto a refém);
 *    urgente de OUTRO projeto → false; a própria urgente consultada → false
 *    (isenção por dono mora no SQL, não só no chamador).
 *
 * Ambiente: database scratch (`motor_v3_scratch*`), nunca a base do motor;
 * falha alto quando o MySQL não está disponível (padrão das suítes irmãs).
 */
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

// Fiel à migration 0056 (mesma DDL do irmão claim-swap-window-1272).
const WAIT_QUEUE_DDL = `CREATE TABLE \`motor_execution_wait_queue\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`projeto_id\` bigint unsigned NOT NULL,
  \`source_message_id\` varchar(100) NOT NULL,
  \`requested_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`last_woken_at\` timestamp NULL DEFAULT NULL,
  \`wake_count\` int unsigned NOT NULL DEFAULT '0',
  \`status\` enum('waiting','cancelled') NOT NULL DEFAULT 'waiting',
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_execution_wait_queue_tarefa_unique\` (\`tarefa_id\`),
  KEY \`idx_motor_execution_wait_queue_status_requested\` (\`status\`,\`requested_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

describe('gate "urgente em voo" contra o schema real (task-p2-1278/2155)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool
  let repo: MySqlDevelopmentExecutionRepository

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [WAIT_QUEUE_DDL])
    repo = new MySqlDevelopmentExecutionRepository(pool)
  })

  afterAll(async () => {
    await pool?.end().catch(() => {})
    await dropScratchDatabase(admin, database).catch(() => {})
  })

  async function resetSeed(): Promise<{ normalId: number; urgentId: number }> {
    await pool.query('DELETE FROM motor_outbox')
    await pool.query('DELETE FROM motor_execution_wait_queue')
    await pool.query('DELETE FROM task_runtime_facts')
    await pool.query('DELETE FROM bloqueios')
    await pool.query('DELETE FROM subtarefas')
    await pool.query('DELETE FROM tarefas')
    const [normal] = await pool.query(
      `INSERT INTO tarefas (projeto_id, titulo, external_id, urgente, tipo)
       VALUES (7, 'Normal 2155', 'task-normal-2155', 0, 'desenvolvimento')`,
    )
    const [urgent] = await pool.query(
      `INSERT INTO tarefas (projeto_id, titulo, external_id, urgente, tipo)
       VALUES (7, 'Urgente 2155', 'task-urgente-2155', 1, 'desenvolvimento')`,
    )
    const normalId = Number((normal as { insertId: number }).insertId)
    const urgentId = Number((urgent as { insertId: number }).insertId)
    // Cada tarefa precisa de uma subtarefa pending para ser elegível ao wake.
    await pool.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status) VALUES
        (?, 1, 'sub normal', 'pending'), (?, 1, 'sub urgente', 'pending')`,
      [normalId, urgentId],
    )
    return { normalId, urgentId }
  }

  async function callHasUrgentInFlight(task: Record<string, unknown>): Promise<boolean> {
    const connection = await pool.getConnection()
    try {
      return await (repo as unknown as {
        hasUrgentInFlight: (c: unknown, t: unknown) => Promise<boolean>
      }).hasUrgentInFlight(connection, task)
    } finally {
      connection.release()
    }
  }

  it('(d) urgente sem fato terminal segura o gate; completed libera (item 5); pausa/bloqueio/outro projeto/dono não seguram', async () => {
    const { normalId, urgentId } = await resetSeed()
    const normalTask = { id: normalId, projeto_id: 7, external_id: 'task-normal-2155' }

    // Urgente viva SEM linha em task_runtime_facts (criada): LEFT JOIN + IS NULL conta.
    expect(await callHasUrgentInFlight(normalTask)).toBe(true)

    // Fato existente e não-terminal (ex.: em desenvolvimento) também conta.
    await pool.query(
      `INSERT INTO task_runtime_facts (tarefa_id, capacity_wait_reason_code) VALUES (?, NULL)`, [urgentId],
    )
    expect(await callHasUrgentInFlight(normalTask)).toBe(true)

    // terminal_status='completed' → gate libera e o fluxo normal retoma (item 5).
    await pool.query(
      `UPDATE task_runtime_facts SET terminal_status = 'completed', terminal_at = NOW() WHERE tarefa_id = ?`, [urgentId],
    )
    expect(await callHasUrgentInFlight(normalTask)).toBe(false)

    // Volta a viva: bloqueio ativo NÃO pode manter o projeto refém.
    await pool.query('UPDATE task_runtime_facts SET terminal_status = NULL, terminal_at = NULL WHERE tarefa_id = ?', [urgentId])
    expect(await callHasUrgentInFlight(normalTask)).toBe(true)
    await pool.query(
      `INSERT INTO bloqueios (tarefa_id, block_reason, blocked_at) VALUES (?, 'teste 2155', NOW())`, [urgentId],
    )
    expect(await callHasUrgentInFlight(normalTask)).toBe(false)
    await pool.query('UPDATE bloqueios SET resolved_at = NOW() WHERE tarefa_id = ?', [urgentId])
    expect(await callHasUrgentInFlight(normalTask)).toBe(true)

    // Pausada também não segura (mesmo filtro de saúde do wake).
    await pool.query('UPDATE tarefas SET paused_at = NOW(6) WHERE id = ?', [urgentId])
    expect(await callHasUrgentInFlight(normalTask)).toBe(false)
    await pool.query('UPDATE tarefas SET paused_at = NULL WHERE id = ?', [urgentId])

    // Urgente de OUTRO projeto é irrelevante para este gate.
    await pool.query('UPDATE tarefas SET projeto_id = 8 WHERE id = ?', [urgentId])
    expect(await callHasUrgentInFlight(normalTask)).toBe(false)
    await pool.query('UPDATE tarefas SET projeto_id = 7 WHERE id = ?', [urgentId])

    // Isenção por dono também no SQL: a urgente consultada sobre si mesma vê 0.
    expect(await callHasUrgentInFlight({ id: urgentId, projeto_id: 7, external_id: 'task-urgente-2155' })).toBe(false)
  })

  it('(a) wakeCapacityWaiters acorda a URGENTE primeiro mesmo entrando depois na fila', async () => {
    const { normalId, urgentId } = await resetSeed()
    // Normal espera desde antes; urgente chegou agora — sem o gate de prioridade
    // o FIFO (q.requested_at ASC) acordaria a normal primeiro.
    await pool.query(
      `INSERT INTO motor_execution_wait_queue (tarefa_id, projeto_id, source_message_id, requested_at, status)
       VALUES (?, 7, 'msg-normal-antes', DATE_SUB(NOW(), INTERVAL 10 MINUTE), 'waiting'),
              (?, 7, 'msg-urgente-depois', NOW(), 'waiting')`,
      [normalId, urgentId],
    )

    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()
      const woken = await (repo as unknown as {
        wakeCapacityWaiters: (c: unknown, s: { messageId: string }) => Promise<number>
      }).wakeCapacityWaiters(connection, { messageId: 'release-2155' })
      expect(woken).toBe(2)
      await connection.commit()
    } finally {
      connection.release()
    }

    // Ordem de inserção no outbox = ordem do ORDER BY do wake: urgente primeiro.
    const [rows] = await pool.query<{ task_id: string }[]>(
      `SELECT task_id FROM motor_outbox WHERE type = 'TASK_READY_FOR_PROGRAMMING' ORDER BY id ASC`,
    )
    expect(rows.map(r => r.task_id)).toEqual(['task-urgente-2155', 'task-normal-2155'])

    // wake_count/last_woken_at atualizados para ambas (sem regressão de dedupe).
    const [waits] = await pool.query<{ wake_count: number }[]>(
      `SELECT wake_count FROM motor_execution_wait_queue WHERE tarefa_id = ?`, [urgentId],
    )
    expect(Number(waits[0].wake_count)).toBe(1)
  })

  it('sem urgente na fila, a ordem legada permanece intacta (FIFO por requested_at/id)', async () => {
    await pool.query('DELETE FROM motor_outbox')
    await pool.query('DELETE FROM motor_execution_wait_queue')
    await pool.query('DELETE FROM task_runtime_facts')
    await pool.query('DELETE FROM bloqueios')
    await pool.query('DELETE FROM subtarefas')
    await pool.query('DELETE FROM tarefas')
    await pool.query(
      `INSERT INTO tarefas (projeto_id, titulo, external_id, urgente, tipo) VALUES
        (7, 'Normal A', 'task-fifo-a', 0, 'desenvolvimento'),
        (7, 'Normal B', 'task-fifo-b', 0, 'desenvolvimento')`,
    )
    await pool.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status)
       SELECT id, 1, 'sub', 'pending' FROM tarefas`,
    )
    // B pediu espera ANTES de A: sem urgente, o FIFO legado deve acordar B primeiro.
    await pool.query(
      `INSERT INTO motor_execution_wait_queue (tarefa_id, projeto_id, source_message_id, requested_at, status)
       SELECT id, 7, CONCAT('fifo-', external_id),
              DATE_SUB(NOW(), INTERVAL IF(external_id = 'task-fifo-b', 10, 1) MINUTE), 'waiting'
         FROM tarefas`,
    )
    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()
      const woken = await (repo as unknown as {
        wakeCapacityWaiters: (c: unknown, s: { messageId: string }) => Promise<number>
      }).wakeCapacityWaiters(connection, { messageId: 'release-fifo' })
      expect(woken).toBe(2)
      await connection.commit()
    } finally {
      connection.release()
    }
    const [rows] = await pool.query<{ task_id: string }[]>(
      `SELECT task_id FROM motor_outbox WHERE type = 'TASK_READY_FOR_PROGRAMMING' ORDER BY id ASC`,
    )
    expect(rows.map(r => r.task_id)).toEqual(['task-fifo-b', 'task-fifo-a'])
  })
})
