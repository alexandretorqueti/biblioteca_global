// @vitest-environment node
// task-p2-1359/2395 (subtarefa 3) — emissões `task.status.changed` nos caminhos
// de bloqueio, espera (clarificação) e cancelamento, em MySQL REAL (scratch,
// nunca a base do motor).
//
// Critérios de aceite provados aqui:
// - (a) blockIncompleteDevelopmentSession: INSERT de bloqueio + append do diff
//   running→blocked na MESMA transação; re-chamada (subtarefa não mais
//   'running') não emite nada.
// - (b) MySqlAnalysisFailureBlocker.blockForAnalysisFailure: diff do resolver
//   (planned→blocked no fluxo real pós-release) no mesmo commit do INSERT;
//   idempotência não emite evento novo.
// - (c) persistAnalysis (perguntas) + releaseAnalysisClaim: o diff
//   analyzing→awaiting_clarification sai no MESMO commit do fato que o
//   completa (a limpa do claim); o UPDATE de clarificação sozinho (analise
//   ainda claimada) NÃO emite — diff puro, sem evento espúrio.
// - (e) TaskCancelConsumer: →cancelled no mesmo commit do fato terminal;
//   re-delivery da mensagem não duplica.
// - (f) ExternalResolutionHandler (ramo reaberto, sem conclusão terminal):
//   blocked→ready no mesmo commit da resolucao; resolucao repetida não emite.
//
// Sempre via RealtimeMutationBoundary/append com before/after do
// DerivedTaskStatusResolver (medido ANTES das escritas, re-resolvido depois).
import type { Pool, PoolConnection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MySqlAnalysisFailureBlocker } from '../src/coordinator/AnalysisFailureBlocker.js'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/MySqlTaskCoordinatorRepository.js'
import { TaskCancelConsumer } from '../src/coordinator/TaskCancelConsumer.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { ExternalResolutionHandler } from '../src/monitor/ExternalResolutionHandler.js'
import { createQueueMessage } from '../src/queue/QueueMessage.js'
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

const env = resolveMotorMySqlEnv()

// Tabelas que o scratch não provisiona e os caminhos tocados tocam (fiéis às
// colunas usadas nas statements: TaskCancelConsumer/DeployRequestFinalizer/
// ClarificationCheckpoints).
const CHATS_DDL = `CREATE TABLE IF NOT EXISTS \`tarefa_chats\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned NULL,
  \`role\` varchar(20) NOT NULL,
  \`texto\` mediumtext NOT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const CHECKPOINTS_DDL = `CREATE TABLE IF NOT EXISTS \`analysis_clarification_checkpoints\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`round_number\` int NOT NULL DEFAULT 1,
  \`session_key\` varchar(300) NULL,
  \`runtime_session_id\` varchar(300) NULL,
  \`model\` varchar(200) NULL,
  \`model_attempt\` int NOT NULL DEFAULT 1,
  \`analysis_attempt_id\` varchar(100) NULL,
  \`analysis_execution_id\` varchar(200) NOT NULL,
  \`resume_execution_id\` varchar(200) NULL,
  \`analyst_session_id\` bigint unsigned NULL,
  \`questions\` json NOT NULL,
  \`summary\` text NULL,
  \`evidence\` json NULL,
  \`answer_chat_message_id\` bigint unsigned NULL,
  \`status\` varchar(30) NOT NULL DEFAULT 'awaiting_response',
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`answered_at\` timestamp NULL,
  \`updated_at\` timestamp NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const ANALYST_SESSIONS_DDL = `CREATE TABLE IF NOT EXISTS \`analyst_task_sessions\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`analysis_execution_id\` varchar(200) NULL,
  \`session_key\` varchar(300) NULL,
  \`runtime_session_id\` varchar(300) NULL,
  \`model\` varchar(200) NULL,
  \`model_attempt\` int NOT NULL DEFAULT 1,
  \`analysis_attempt_id\` varchar(100) NULL,
  \`status\` varchar(40) NOT NULL,
  \`close_reason\` varchar(100) NULL,
  \`closed_at\` timestamp NULL,
  \`last_activity_at\` timestamp NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const TASK_EVENTS_DDL = `CREATE TABLE IF NOT EXISTS \`tarefa_eventos\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NULL,
  \`tarefa_external_id\` varchar(64) NULL,
  \`evento\` varchar(40) NOT NULL,
  \`ator\` varchar(255) NOT NULL,
  \`origem\` varchar(40) NOT NULL,
  \`payload\` json NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// O scratch reduz `subtarefas` às colunas do COUNT de findDependentTasks;
// os caminhos desta suíte gravam/lêem estas outras (ER_DUP_FIELDNAME é
// tolerado pelo applyScratchDdlIdempotent — ALTERs são aditivos e idempotentes).
const SUBTAREFAS_ALTERS: readonly string[] = [
  'ALTER TABLE `subtarefas` ADD COLUMN `resultado` mediumtext NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP',
  'ALTER TABLE `subtarefas` ADD COLUMN `finalizada_em` timestamp NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `generation` int NULL DEFAULT 1',
]

const TEST_RUNS_DDL = `CREATE TABLE IF NOT EXISTS \`test_runs\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`phase\` varchar(40) NOT NULL,
  \`commit_sha\` varchar(64) NULL,
  \`finished_at\` timestamp NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

let pool: Pool
let admin: import('mysql2/promise').Connection | undefined
let database = ''

async function seedTask(
  id: number,
  externalId: string,
  opts: {
    subtaskStatus?: string | null
    facts?: { analysisStarted?: boolean; analysisExecutionId?: string | null }
    blocker?: boolean
  } = {},
): Promise<number | null> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo) VALUES (?, 1, 'realtime bloqueio/cancelamento', ?, 'desenvolvimento')`,
    [id, externalId],
  )
  await pool.query(
    `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, analysis_execution_id, created_at, updated_at)
     VALUES (?, ?, ?, NOW(), NOW())`,
    [id, opts.facts?.analysisStarted ? new Date() : null, opts.facts?.analysisExecutionId ?? null],
  )
  let subtaskId: number | null = null
  if (opts.subtaskStatus) {
    const [inserted] = await pool.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, completion_kind, workspace_status)
       VALUES (?, 1, 'sub 1', ?, 'code_change', NULL)`,
      [id, opts.subtaskStatus],
    )
    subtaskId = Number((inserted as { insertId?: unknown }).insertId ?? 0) || null
  }
  if (opts.blocker) {
    await pool.query(
      `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
       VALUES (?, ?, 'development_completion_protocol_exhausted', 'SUBTASK_EXECUTION_BLOCKED', 'seed', NOW())`,
      [id, subtaskId],
    )
  }
  return subtaskId
}

interface OutboxRow {
  task_id: number | string
  type: string
  previous_status: string | null
  status: string | null
}

async function statusEvents(taskId: number): Promise<OutboxRow[]> {
  const [rows] = await pool.query<Array<OutboxRow & import('mysql2/promise').RowDataPacket>>(
    `SELECT task_id, type, previous_status, status FROM realtime_event_outbox
      WHERE task_id = ? AND type = 'task.status.changed' ORDER BY per_task_seq`,
    [taskId],
  )
  return rows
}

describe('bloqueio/clarificação/cancelamento realtime — MySQL real (task-p2-1359/2395)', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyFeatureContextScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [
      CHATS_DDL, CHECKPOINTS_DDL, ANALYST_SESSIONS_DDL, TEST_RUNS_DDL, TASK_EVENTS_DDL,
      ...SUBTAREFAS_ALTERS,
      ...REALTIME_PROJECTION_SCRATCH_DDL,
    ])
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(a) blockIncompleteDevelopmentSession emite running→blocked no mesmo commit; re-chamada não emite', async () => {
    const subtaskId = await seedTask(9802, 'task-rt2-9802', { subtaskStatus: 'running' })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await repo.blockIncompleteDevelopmentSession('task-rt2-9802', subtaskId!, 'exec-rt2-a', 'sessão sem ::DONE::')

    let events = await statusEvents(9802)
    expect(events).toHaveLength(1)
    expect(events[0]?.previous_status).toBe('running')
    expect(events[0]?.status).toBe('blocked')
    const [blocked] = await pool.query<import('mysql2/promise').RowDataPacket[]>(
      'SELECT status FROM subtarefas WHERE id = ?', [subtaskId],
    )
    expect(String(blocked[0]?.status)).toBe('blocked')

    // Idempotência: subtarefa já bloqueada ⇒ nenhum fato novo, nenhum evento.
    await repo.blockIncompleteDevelopmentSession('task-rt2-9802', subtaskId!, 'exec-rt2-a2', 'sessão sem ::DONE::')
    events = await statusEvents(9802)
    expect(events).toHaveLength(1)
  })

  it('(b) AnalysisFailureBlocker grava o diff do resolver no mesmo commit do INSERT; repetição não emite', async () => {
    // Sequência real do TaskCoordinator: o catch libera o claim (release
    // transacional — sub 547) ANTES do bloqueio; o bloqueio então encontra
    // derivado 'planned' e projeta 'blocked' no próprio commit.
    await seedTask(9801, 'task-rt2-9801', {})
    const blocker = new MySqlAnalysisFailureBlocker(pool)

    await blocker.blockForAnalysisFailure('task-rt2-9801', {
      executionId: 'exec-rt2-b', attempt: 3, error: 'Console indisponível',
    })

    let events = await statusEvents(9801)
    expect(events).toHaveLength(1)
    expect(events[0]?.previous_status).toBe('planned')
    expect(events[0]?.status).toBe('blocked')

    // NOT EXISTS do bloqueio ativo ⇒ segundo INSERT sem efeito ⇒ sem evento.
    await blocker.blockForAnalysisFailure('task-rt2-9801', {
      executionId: 'exec-rt2-b', attempt: 3, error: 'Console indisponível',
    })
    events = await statusEvents(9801)
    expect(events).toHaveLength(1)
  })

  it('(c) perguntas: persistAnalysis sozinho não emite; releaseAnalysisClaim emite analyzing→awaiting_clarification no commit do fato', async () => {
    await seedTask(9803, 'task-rt2-9803', { facts: { analysisStarted: true, analysisExecutionId: 'exec-rt2-c' } })
    const repo = new MySqlTaskCoordinatorRepository(pool)

    await repo.persistAnalysis('task-rt2-9803', 'exec-rt2-c', {
      kind: 'questions',
      summary: 'Preciso de esclarecimentos',
      questions: ['Qual ambiente alvo?'],
    })

    // Claim ainda ativo (analysis_started_at setado, zero subtarefas) ⇒ o
    // derivado segue 'analyzing' ⇒ diff puro: NENHUM evento espúrio aqui.
    expect(await statusEvents(9803)).toHaveLength(0)
    const [cp] = await pool.query<import('mysql2/promise').RowDataPacket[]>(
      'SELECT status FROM analysis_clarification_checkpoints WHERE tarefa_id = 9803',
    )
    expect(cp).toHaveLength(1)

    // A limpa do claim é o fato que completa a virada ⇒ evento no MESMO commit.
    await repo.releaseAnalysisClaim('task-rt2-9803', 'exec-rt2-c')

    let events = await statusEvents(9803)
    expect(events).toHaveLength(1)
    expect(events[0]?.previous_status).toBe('analyzing')
    expect(events[0]?.status).toBe('awaiting_clarification')

    // Re-release sem claim casado ⇒ nada novo.
    await repo.releaseAnalysisClaim('task-rt2-9803', 'exec-rt2-c')
    events = await statusEvents(9803)
    expect(events).toHaveLength(1)
  })

  it('(e) TaskCancelConsumer emite →cancelled no mesmo commit do fato terminal; re-delivery não duplica', async () => {
    await seedTask(9804, 'task-rt2-9804', { subtaskStatus: 'running' })
    const consumer = new TaskCancelConsumer(pool)
    const message = createQueueMessage({
      type: 'TASK_CANCEL_REQUESTED', taskId: 'task-rt2-9804',
      executionId: 'exec-rt2-e', payload: { motivo: 'cancelamento administrativo' },
    })

    await consumer.handle(message)

    let events = await statusEvents(9804)
    expect(events).toHaveLength(1)
    expect(events[0]?.previous_status).toBe('running')
    expect(events[0]?.status).toBe('cancelled')

    // Re-delivery: tarefa já terminal ⇒ caminho idempotente não emite de novo.
    await consumer.handle(message)
    events = await statusEvents(9804)
    expect(events).toHaveLength(1)
  })

  it('(f) ExternalResolutionHandler reaberto emite blocked→ready no commit da resolução; repetição não emite', async () => {
    await seedTask(9805, 'task-rt2-9805', { subtaskStatus: 'pending', blocker: true })
    const handler = new ExternalResolutionHandler(pool)

    const result = await handler.handle({
      taskId: 'task-rt2-9805', motivo: 'correção aplicada externamente', resolvedBy: 'qa-2395',
    })
    expect(result.requeued).toBe(true)
    expect(result.completed).toBe(false)

    let events = await statusEvents(9805)
    expect(events).toHaveLength(1)
    expect(events[0]?.previous_status).toBe('blocked')
    expect(events[0]?.status).toBe('ready')

    // Resolução repetida (sem bloqueio ativo) ⇒ derivado não muda ⇒ nada novo.
    await handler.handle({
      taskId: 'task-rt2-9805', motivo: 'repetida', resolvedBy: 'qa-2395',
    })
    events = await statusEvents(9805)
    expect(events).toHaveLength(1)
  })
})
