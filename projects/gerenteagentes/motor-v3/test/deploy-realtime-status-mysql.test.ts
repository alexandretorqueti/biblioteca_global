// @vitest-environment node
import type { Pool, PoolConnection } from 'mysql2/promise'
import type { Connection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DerivedTaskStatusResolver } from '../src/status/DerivedTaskStatus.js'
import { createQueueMessage } from '../src/queue/QueueMessage.js'
import type { QueueMessage } from '../src/queue/index.js'
import {
  applyFeatureContextScratchSchema,
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  REALTIME_PROJECTION_SCRATCH_DDL,
} from './mysql-regression-support.js'

/**
 * task-p2-1359/2394 (subtarefa 2) — difusão realtime nos caminhos de deploy,
 * em MySQL REAL (scratch, nunca a base do motor).
 *
 * Critérios de aceite provados aqui:
 * - AC1 sucesso: após `completeBatch(true)`, existe linha `pending` em
 *   `realtime_event_outbox` do tipo `task.status.changed` com status='deployed'
 *   para CADA tarefa membro do lote — no MESMO commit do fato (a injeção de
 *   falha no INSERT do outbox reverte a transação inteira: batch/requests
 *   permanecem running e nenhum evento sobrevive).
 * - AC2 falha avulsa: `completeBatch(false)` sem vínculo de funcionalidade
 *   emite o diff real para 'blocked' (bloqueio por tarefa gravado na mesma
 *   transação).
 * - AC3 GF12 (lote VINCULADO): a falha definitiva bloqueia a FUNCIONALIDADE;
 *   as tarefas membro permanecem 'completed' no veredito do resolver e
 *   NENHUM evento de status errado é emitido para elas.
 * - AC4 `markTaskIntegrated`: emite o diff para 'completed' quando o status
 *   derivado muda; re-chamada idempotente (status já era completed) não emite
 *   nada.
 *
 * O diff é sempre o do DerivedTaskStatusResolver (captura ANTES das escritas,
 * re-resolução DEPOIS dos fatos, mesma conexão transacional) — nunca um status
 * chumbado pelo chamador.
 */

const env = resolveMotorMySqlEnv()

const BASE = 'base-desenvolvimento'
const REPO = '/srv/scratch/gerenteagentes'
const COMMIT_A = 'a'.repeat(40)
const COMMIT_M = 'd'.repeat(40)

// Fiel à migration 0103 (lease global do motor) — releaseBatchLeases no finalize.
const LEADERSHIP_DDL = `CREATE TABLE IF NOT EXISTS \`motor_queue_leadership\` (
  \`leadership_key\` varchar(100) NOT NULL,
  \`holder_id\` varchar(255) NOT NULL,
  \`lease_expires_at\` timestamp(3) NOT NULL,
  \`acquired_at\` timestamp(3) NOT NULL,
  \`updated_at\` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`leadership_key\`),
  KEY \`motor_queue_leadership_expiry_idx\` (\`lease_expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Alerta deduplicado da GF12 (insertDeduplicatedChatMessage) — colunas fiéis
// ao uso do caminho (subtarefa_id fica NULL no alerta de bloco).
const CHATS_DDL = `CREATE TABLE IF NOT EXISTS \`tarefa_chats\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned NULL,
  \`role\` varchar(20) NOT NULL,
  \`texto\` mediumtext NOT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

let pool: Pool
let admin: Connection | undefined
let database = ''

const source = (executionId: string): QueueMessage => createQueueMessage({
  type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-rt-1359', executionId, payload: { batchId: 'seed' },
})

function repo(): DeployRepository {
  return new DeployRepository(pool, '/tmp/scratch-worktrees', { flagResolver: async () => true })
}

/**
 * Tarefa com subtarefa `verified` (code_change, integrated). Com
 * `integration: true` o resolver projeta 'completed' (allApproved +
 * integration_confirmed_at + código integrado); sem o fato de integração,
 * projeta 'ready'. `terminal` grava terminal_status em task_runtime_facts.
 */
async function seedTask(
  id: number,
  externalId: string,
  opts: { integration?: boolean; terminal?: string | null; subtaskStatus?: string } = {},
): Promise<void> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo) VALUES (?, 1, 'realtime deploy', ?, 'desenvolvimento')`,
    [id, externalId],
  )
  const subtaskStatus = opts.subtaskStatus ?? 'verified'
  await pool.query(
    `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, completion_kind, workspace_status)
     VALUES (?, 1, 'sub 1', ?, 'code_change', ?)`,
    [id, subtaskStatus, subtaskStatus === 'verified' ? 'integrated' : null],
  )
  if (opts.integration || opts.terminal) {
    await pool.query(
      `INSERT INTO task_runtime_facts (tarefa_id, integration_confirmed_at, terminal_status)
       VALUES (?, ?, ?)`,
      [id, opts.integration ? new Date() : null, opts.terminal ?? null],
    )
  }
}

async function seedBatch(batchId: string, taskIds: number[], funcionalidadeId: number | null = null): Promise<void> {
  await pool.query(
    `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, funcionalidade_id, created_at, updated_at)
     VALUES (?,?,?,?, 'running', ?, NOW(), NOW())`,
    [batchId, REPO, BASE, COMMIT_A, funcionalidadeId],
  )
  for (const taskId of taskIds) {
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, base_branch, requested_commit, status, batch_id, requested_at, started_at)
       VALUES (?,?,?,?, 'running', ?, NOW(), NOW())`,
      [taskId, REPO, BASE, COMMIT_A, batchId],
    )
  }
}

interface OutboxRow {
  task_id: number | string
  type: string
  previous_status: string | null
  status: string | null
  delivery_status: string
}

async function statusEvents(taskId: number): Promise<OutboxRow[]> {
  const [rows] = await pool.query<Array<OutboxRow & import('mysql2/promise').RowDataPacket>>(
    `SELECT task_id, type, previous_status, status, delivery_status FROM realtime_event_outbox
      WHERE task_id = ? AND type = 'task.status.changed' ORDER BY per_task_seq`,
    [taskId],
  )
  return rows
}

describe('deploy realtime status — MySQL real (task-p2-1359/2394)', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyFeatureContextScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [LEADERSHIP_DDL, CHATS_DDL, ...REALTIME_PROJECTION_SCRATCH_DDL])
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('AC1 sucesso: completeBatch emite task.status.changed completed→deployed (pending) para CADA membro, no mesmo commit', async () => {
    await seedTask(9701, 'task-rt-9701', { integration: true })
    await seedTask(9702, 'task-rt-9702', { integration: true })
    await seedBatch('b-rt-ok', [9701, 9702])

    await repo().completeBatch('b-rt-ok', true, null, source('exec-rt-ok'))

    for (const taskId of [9701, 9702]) {
      const events = await statusEvents(taskId)
      expect(events).toHaveLength(1)
      expect(events[0]?.status).toBe('deployed')
      expect(events[0]?.previous_status).toBe('completed')
      expect(events[0]?.delivery_status).toBe('pending')
      const [req] = await pool.query<Array<{ status: string } & import('mysql2/promise').RowDataPacket>>(
        'SELECT status FROM deploy_requests WHERE tarefa_id=?', [taskId],
      )
      expect(req[0]?.status).toBe('succeeded')
    }
  })

  it('AC1 atomicidade: falha no INSERT do outbox realtime reverte o commit INTEIRO (fato e evento nunca se separam)', async () => {
    await seedTask(9703, 'task-rt-9703', { integration: true })
    await seedBatch('b-rt-rollback', [9703])

    // Pool whose connection refuses the realtime outbox INSERT: a transação
    // do completeBatch precisa reverter batch/requests/outbox operacional.
    const sabotaged = {
      getConnection: async () => {
        const connection = await pool.getConnection()
        return new Proxy(connection, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return (sql: string, params?: unknown[]) => {
                if (String(sql).includes('INSERT INTO realtime_event_outbox')) {
                  throw new Error('falha injetada no outbox realtime (task-p2-1359/2394)')
                }
                return target.query(sql as never, params as never)
              }
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }) as PoolConnection
      },
      query: pool.query.bind(pool),
    } as unknown as Pool
    const sabotagedRepo = new DeployRepository(sabotaged, '/tmp/scratch-worktrees', { flagResolver: async () => true })

    await expect(sabotagedRepo.completeBatch('b-rt-rollback', true, null, source('exec-rt-rollback')))
      .rejects.toThrow(/falha injetada no outbox realtime/)

    const [batch] = await pool.query<Array<{ status: string } & import('mysql2/promise').RowDataPacket>>(
      'SELECT status FROM deploy_batches WHERE batch_id=?', ['b-rt-rollback'],
    )
    expect(batch[0]?.status).toBe('running') // nenhum fato sobreviveu sem o evento
    const [req] = await pool.query<Array<{ status: string } & import('mysql2/promise').RowDataPacket>>(
      'SELECT status FROM deploy_requests WHERE tarefa_id=?', [9703],
    )
    expect(req[0]?.status).toBe('running')
    expect(await statusEvents(9703)).toHaveLength(0)
    const [outbox] = await pool.query<Array<{ total: number | string } & import('mysql2/promise').RowDataPacket>>(
      `SELECT COUNT(*) AS total FROM motor_outbox WHERE execution_id='exec-rt-rollback'`,
    )
    expect(Number(outbox[0]?.total)).toBe(0)
  })

  it('AC2 falha avulsa: completeBatch(false) emite o diff real completed→blocked (bloqueio por tarefa na mesma transação)', async () => {
    await seedTask(9704, 'task-rt-9704', { integration: true })
    await seedBatch('b-rt-fail', [9704])

    await repo().completeBatch('b-rt-fail', false, 'script blue-green falhou no host', source('exec-rt-fail'))

    const events = await statusEvents(9704)
    expect(events).toHaveLength(1)
    expect(events[0]?.status).toBe('blocked')
    expect(events[0]?.previous_status).toBe('completed')
    expect(events[0]?.delivery_status).toBe('pending')
    const [blocks] = await pool.query<Array<{ block_reason: string } & import('mysql2/promise').RowDataPacket>>(
      'SELECT block_reason FROM bloqueios WHERE tarefa_id=? AND resolved_at IS NULL', [9704],
    )
    expect(blocks.length).toBeGreaterThan(0)
    expect(blocks[0]?.block_reason).toBe('deploy_failed')
    await expect(new DerivedTaskStatusResolver(pool).resolve('task-rt-9704')).resolves.toBe('blocked')
  })

  it('AC3 GF12 vinculada: falha definitiva do bloco NÃO emite status errado — membros permanecem completed no resolver', async () => {
    await pool.query(
      `INSERT INTO funcionalidades (id, project_slug, slug, nome, base_branch, deploy_autorizado)
       VALUES (77, 'gerenteagentes', 'rt-bloco', 'Bloco realtime', ?, 1)`,
      [BASE],
    )
    await seedTask(9705, 'task-rt-9705', { integration: true, terminal: 'completed' })
    await seedTask(9706, 'task-rt-9706', { integration: true, terminal: 'completed' })
    await pool.query('UPDATE tarefas SET funcionalidade_id=77 WHERE id IN (9705, 9706)')
    await seedBatch('b-rt-gf12', [9705, 9706], 77)

    // 'ECONNREFUSED' ⇒ classe infraestrutura (sem tarefa de correção automática).
    await repo().completeBatch('b-rt-gf12', false, 'ECONNREFUSED ao conectar no host de deploy', source('exec-rt-gf12'))

    for (const taskId of [9705, 9706]) {
      expect(await statusEvents(taskId)).toHaveLength(0) // veredito do resolver respeitado
      await expect(new DerivedTaskStatusResolver(pool).resolve(`task-rt-${taskId}`)).resolves.toBe('completed')
      const [req] = await pool.query<Array<{ status: string; batch_id: string | null } & import('mysql2/promise').RowDataPacket>>(
        'SELECT status, batch_id FROM deploy_requests WHERE tarefa_id=?', [taskId],
      )
      expect(req[0]?.status).toBe('aguardando_bloco')
      expect(req[0]?.batch_id).toBeNull()
    }
    // O bloqueio é DA FUNCIONALIDADE (tarefa_id NULL), nunca por tarefa membro.
    const [featureBlocks] = await pool.query<Array<{ tarefa_id: number | null } & import('mysql2/promise').RowDataPacket>>(
      'SELECT tarefa_id FROM bloqueios WHERE funcionalidade_id=77 AND resolved_at IS NULL',
    )
    expect(featureBlocks).toHaveLength(1)
    expect(featureBlocks[0]?.tarefa_id).toBeNull()
    const [fn] = await pool.query<Array<{ deploy_autorizado: number | string } & import('mysql2/promise').RowDataPacket>>(
      'SELECT deploy_autorizado FROM funcionalidades WHERE id=77',
    )
    expect(Number(fn[0]?.deploy_autorizado)).toBe(0)
  })

  it('AC4 markTaskIntegrated: emite o diff para completed quando há mudança derivada; re-chamada idempotente não emite nada', async () => {
    // Sem fato de integração, o resolver projeta 'ready' (subtarefa verified,
    // integração ainda não confirmada) — a integração terminal muda o veredito.
    await seedTask(9707, 'task-rt-9707', { integration: false })
    await expect(new DerivedTaskStatusResolver(pool).resolve('task-rt-9707')).resolves.toBe('ready')

    await repo().markTaskIntegrated(9707, COMMIT_M)

    const events = await statusEvents(9707)
    expect(events).toHaveLength(1)
    expect(events[0]?.status).toBe('completed')
    expect(events[0]?.previous_status).toBe('ready')
    expect(events[0]?.delivery_status).toBe('pending')
    const [facts] = await pool.query<Array<{ terminal_status: string; integration_commit_sha: string } & import('mysql2/promise').RowDataPacket>>(
      'SELECT terminal_status, integration_commit_sha FROM task_runtime_facts WHERE tarefa_id=?', [9707],
    )
    expect(facts[0]?.terminal_status).toBe('completed')
    expect(facts[0]?.integration_commit_sha).toBe(COMMIT_M)

    // Re-marcação idempotente: o status derivado JÁ era completed ⇒ zero eventos novos.
    await repo().markTaskIntegrated(9707, COMMIT_M)
    expect(await statusEvents(9707)).toHaveLength(1)
  })
})
