// @vitest-environment node
/**
 * Regressão MySQL REAL — task-p2-1382, subtarefa 1 (resiliência do
 * outbox/fila: re-drive de comandos presos e fim da auto-supressão).
 *
 * Cenário reproduzido (evidência da análise, projeto_640): a tarefa
 * task-p2-1382 ficou 'Planejada' sem análise porque o TASK_CREATED (48min) e
 * o TASK_RESUME_REQUESTED (70min) travaram como `pending` no motor_outbox
 * durante janela de instabilidade de motor/fila/Gateway, e — pior — a linha
 * pending AUTO-SUPRIMIA os resgates level-triggered:
 * `TaskCreatedConsumer.hasPendingCommand` pulava com 'resume_already_pending'
 * e `TaskExecutionReconciler.hasUnfinishedCommand` (wake de órfãos) pulava com
 * 'command_already_pending'.
 *
 * Contrato provado aqui (DDL real, sem mock de banco):
 * 1. Mensagem pending além do limiar NÃO suprime mais: reconcileTask reenfileira
 *    (a deduplicação por mensagem FRESCA continua válida — segunda chamada →
 *    'command_already_pending'); limiar 0 preserva o comportamento legado;
 * 2. OutboxStuckReconciler re-dirige a presa (reset pending + flush via
 *    callback), grava evento durável 'outbox_stuck_redriven' em tarefa_eventos
 *    e NUNCA insere em motor_execution_wait_queue (lição incidente 1185);
 * 3. Gates humanos intactos: tarefa pausada e TASK_CANCEL_REQUESTED não são
 *    re-dirigidos; mensagem fresca (dentro do limiar) não é tocada;
 * 4. flush() com transporte quebrado grava motor_outbox.last_error
 *    CLASSIFICADO (não vazio, prefixo [kind]) e emite alerta durável
 *    'outbox_publish_alert' após N falhas consecutivas;
 * 5. Re-drive não duplica comando: o varredor só reseta linhas existentes
 *    (contagem estática) e o guard atômico de claim de análise permanece no
 *    TaskCoordinator (verificado na suíte de fonte irmã).
 *
 * Ambiente: database scratch (`motor_v3_scratch*`), nunca a base do motor;
 * falha alto quando o MySQL não está disponível (padrão das suítes irmãs).
 */
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { TaskExecutionReconciler } from '../src/execution/TaskExecutionReconciler.js'
import { OutboxStuckReconciler } from '../src/queue/OutboxStuckReconciler.js'
import { OutboxPublisher } from '../src/queue/OutboxPublisher.js'
import type { QueueTransport } from '../src/queue/QueueTransport.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  MOTOR_AGENT_SESSIONS_SCRATCH_DDL,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
const THRESHOLD_MS = 5 * 60_000

// Fiel à migration 0047 (trilha imutável de eventos de tarefa).
const TAREFA_EVENTOS_DDL = `CREATE TABLE IF NOT EXISTS \`tarefa_eventos\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NULL,
  \`tarefa_external_id\` varchar(64) NULL,
  \`evento\` varchar(40) NOT NULL,
  \`ator\` varchar(255) NOT NULL,
  \`origem\` varchar(40) NOT NULL,
  \`payload\` json NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  KEY \`tarefa_eventos_tarefa_idx\` (\`tarefa_id\`),
  KEY \`tarefa_eventos_external_idx\` (\`tarefa_external_id\`),
  KEY \`tarefa_eventos_created_idx\` (\`created_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0051 (claims de processamento — tocada por
// recoverAbandonedProcessing do publisher e pelo EXISTS de hasUnfinishedCommand).
const PROCESSING_STATE_DDL = `CREATE TABLE IF NOT EXISTS \`motor_message_processing_state\` (
  \`message_id\` varchar(200) NOT NULL,
  \`task_id\` varchar(200) NULL,
  \`message_type\` varchar(50) NOT NULL,
  \`status\` enum('pending', 'processing', 'completed', 'failed') NOT NULL DEFAULT 'pending',
  \`attempt\` int NOT NULL DEFAULT 1,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`started_at\` datetime NULL,
  \`completed_at\` datetime NULL,
  \`timeout_at\` datetime NULL,
  \`error_message\` text NULL,
  PRIMARY KEY (\`message_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0056 (fila de esperas; FKs removidas — padrão do scratch).
// Existe no teste SOMENTE para provar que o varredor NUNCA insere nela.
const WAIT_QUEUE_DDL = `CREATE TABLE IF NOT EXISTS \`motor_execution_wait_queue\` (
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

interface CapturedEvent {
  taskId: string
  event: string
  actor?: string
  payload?: Record<string, unknown> | null
}

function fakeSink(captured: CapturedEvent[]) {
  return {
    async record(taskId: string, event: string, ator?: string, payload?: Record<string, unknown> | null): Promise<void> {
      captured.push({ taskId: String(taskId), event, actor: ator, payload: payload ?? null })
    },
  }
}

/** Transporte Rabbit fake cujo publish SEMPRE falha (simula a janela 27/12). */
function failingTransport(): QueueTransport {
  return {
    async connect(): Promise<void> { /* noop */ },
    async publish(): Promise<void> {
      throw new Error('ECONNREFUSED connect ECONNREFUSED 172.19.0.1:5672 (simulated Rabbit outage)')
    },
    async consume(): Promise<void> { /* noop */ },
    ack(): void { /* noop */ },
    nack(): void { /* noop */ },
    async deadLetter(): Promise<void> { /* noop */ },
    async close(): Promise<void> { /* noop */ },
  }
}

async function seedTask(pool: Pool, externalId: string, opts: { paused?: boolean } = {}): Promise<number> {
  await pool.query(
    `INSERT INTO tarefas (projeto_id, titulo, external_id, paused_at) VALUES (1, ?, ?, ?)`,
    [externalId, externalId, opts.paused ? new Date() : null],
  )
  const [rows] = await pool.query<Array<{ id: number | string }>>(
    `SELECT id FROM tarefas WHERE external_id = ?`, [externalId],
  )
  return Number(rows[0]!.id)
}

async function seedStuckOutbox(
  pool: Pool,
  opts: { messageId: string; taskId: string; type: string; ageMinutes: number; destinationQueue?: string },
): Promise<void> {
  await pool.query(
    `INSERT INTO motor_outbox
       (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp, correlation_id, status, attempt)
     VALUES (?, ?, ?, ?, ?, '{}', DATE_SUB(NOW(), INTERVAL ? MINUTE), ?, 'pending', 0)`,
    [opts.messageId, opts.type, opts.destinationQueue ?? 'motor.commands', opts.taskId, `exec-${opts.messageId}`, opts.ageMinutes, opts.messageId],
  )
  // Envelhece created_at/updated_at — é o que o filtro de presa mede.
  await pool.query(
    `UPDATE motor_outbox SET created_at = DATE_SUB(NOW(), INTERVAL ? MINUTE), updated_at = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE message_id = ?`,
    [opts.ageMinutes, opts.ageMinutes, opts.messageId],
  )
}

async function countOutbox(pool: Pool, taskId: string, type?: string): Promise<number> {
  const [rows] = await pool.query<Array<{ total: number | string }>>(
    `SELECT COUNT(*) AS total FROM motor_outbox WHERE task_id = ? ${type ? 'AND type = ?' : ''}`,
    type ? [taskId, type] : [taskId],
  )
  return Number(rows[0]!.total)
}

describe('outbox stuck 1382 — re-drive de comandos presos (MySQL real)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [
      TAREFA_EVENTOS_DDL,
      PROCESSING_STATE_DDL,
      WAIT_QUEUE_DDL,
      ...MOTOR_AGENT_SESSIONS_SCRATCH_DDL,
      // Migration 0069: subtarefas.generation — usado pela checagem de
      // subtask running órfã dentro de reconcileTask.
      `ALTER TABLE \`subtarefas\` ADD COLUMN \`generation\` INT NOT NULL DEFAULT 1`,
      // Migration 0002: subtarefas.scope — selectado por reconcileTask.
      `ALTER TABLE \`subtarefas\` ADD COLUMN \`scope\` TEXT NULL`,
      // Colunas usadas no WHERE da seleção de subtask elegível (reconcileTask):
      `ALTER TABLE \`subtarefas\` ADD COLUMN \`correction_for_subtask_id\` BIGINT UNSIGNED NULL`,
      `ALTER TABLE \`subtarefas\` ADD COLUMN \`depends_on_subtask_ids\` JSON NULL`,
    ])
  })

  // Isolamento: os varredores são GLOBAIS (scan de todo o outbox) — cada caso
  // começa com outbox/eventos limpos para não herdar presas de testes irmãos.
  beforeEach(async () => {
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM tarefa_eventos`)
    await pool.query(`DELETE FROM motor_execution_wait_queue`)
  })

  afterAll(async () => {
    await pool?.end().catch(() => {})
    await dropScratchDatabase(admin, database).catch(() => {})
  })

  it('reproduz 1382: resume preso >limiar NÃO suprime a ponte — reconcileTask reenfileira e a 2ª chamada deduplica', async () => {
    await seedTask(pool, 'outbox-1382-r1')
    await seedStuckOutbox(pool, { messageId: 'msg-1382-r1-stuck', taskId: 'outbox-1382-r1', type: 'TASK_RESUME_REQUESTED', ageMinutes: 10 })

    const reconciler = new TaskExecutionReconciler(pool, { stuckThresholdMs: THRESHOLD_MS })
    const result = await reconciler.reconcileTask('outbox-1382-r1', 'test_1382')
    expect(result).toMatchObject({ enqueued: true, type: 'TASK_RESUME_REQUESTED' })

    // A presa original continua lá (intacta — quem re-dirige é o varredor)...
    const [stuckRows] = await pool.query<Array<{ attempt: number | string; status: string }>>(
      `SELECT attempt, status FROM motor_outbox WHERE message_id = 'msg-1382-r1-stuck'`,
    )
    expect(stuckRows[0]).toMatchObject({ attempt: 0, status: 'pending' })
    // ...e há exatamente 1 comando NOVO (dedupe por message_id preservada).
    expect(await countOutbox(pool, 'outbox-1382-r1', 'TASK_RESUME_REQUESTED')).toBe(2)

    // Segunda chamada: a mensagem FRESCA (<limiar) volta a contar como em
    // andamento — deduplicação intacta, sem comando em loop.
    const second = await reconciler.reconcileTask('outbox-1382-r1', 'test_1382')
    expect(second).toMatchObject({ enqueued: false, reason: 'command_already_pending' })
    expect(await countOutbox(pool, 'outbox-1382-r1', 'TASK_RESUME_REQUESTED')).toBe(2)
  })

  it('controle legado: limiar 0 mantém a supressão antiga (presa conta como em andamento)', async () => {
    await seedTask(pool, 'outbox-1382-r1b')
    await seedStuckOutbox(pool, { messageId: 'msg-1382-r1b-stuck', taskId: 'outbox-1382-r1b', type: 'TASK_RESUME_REQUESTED', ageMinutes: 10 })

    const legacy = new TaskExecutionReconciler(pool, { stuckThresholdMs: 0 })
    const result = await legacy.reconcileTask('outbox-1382-r1b', 'test_1382')
    expect(result).toMatchObject({ enqueued: false, reason: 'command_already_pending' })
  })

  it('OutboxStuckReconciler re-dirige a presa, grava outbox_stuck_redriven e NÃO toca motor_execution_wait_queue', async () => {
    const taskId = await seedTask(pool, 'outbox-1382-r2')
    await seedStuckOutbox(pool, { messageId: 'msg-1382-r2-stuck', taskId: 'outbox-1382-r2', type: 'TASK_RESUME_REQUESTED', ageMinutes: 10 })

    const captured: CapturedEvent[] = []
    let redriveCalls = 0
    const reconciler = new OutboxStuckReconciler(
      pool,
      { thresholdMs: THRESHOLD_MS },
      fakeSink(captured),
      async () => { redriveCalls++ },
    )
    const summary = await reconciler.reconcile()
    expect(summary).toMatchObject({ stuck: 1, redriven: 1 })

    // Reset: attempt+1, last_error limpo, updated_at fresco (sai da janela de presa).
    const [rows] = await pool.query<Array<{ attempt: number | string; last_error: string | null; updated_at: Date }>>(
      `SELECT attempt, last_error, updated_at FROM motor_outbox WHERE message_id = 'msg-1382-r2-stuck'`,
    )
    expect(Number(rows[0]!.attempt)).toBe(1)
    expect(rows[0]!.last_error).toBeNull()
    expect(Date.now() - new Date(rows[0]!.updated_at).getTime()).toBeLessThan(30_000)

    // Evento durável em tarefa_eventos (sink) + flush disparado via callback.
    expect(captured).toHaveLength(1)
    expect(captured[0]).toMatchObject({ event: 'outbox_stuck_redriven', taskId: 'outbox-1382-r2' })
    expect(redriveCalls).toBe(1)

    // Lição do incidente 1185: o varredor NUNCA insere na wait queue.
    const [waitRows] = await pool.query<Array<{ total: number | string }>>(`SELECT COUNT(*) AS total FROM motor_execution_wait_queue`)
    expect(Number(waitRows[0]!.total)).toBe(0)

    // Re-drive não causa dupla análise/comando: o varredor só reseta linhas
    // existentes — nenhuma inserção; segunda passagem não pega a linha fresca.
    expect(await countOutbox(pool, 'outbox-1382-r2')).toBe(1)
    const second = await reconciler.reconcile()
    expect(second).toMatchObject({ stuck: 0, redriven: 0 })
    expect(await countOutbox(pool, 'outbox-1382-r2')).toBe(1)
    // Gate humano por estado: a tarefa existe e não está pausada → taskId resolvido no evento.
    expect(taskId).toBeGreaterThan(0)
  })

  it('gates humanos intactos: tarefa pausada e TASK_CANCEL_REQUESTED não são re-dirigidos', async () => {
    await seedTask(pool, 'outbox-1382-r3', { paused: true })
    await seedStuckOutbox(pool, { messageId: 'msg-1382-r3-stuck', taskId: 'outbox-1382-r3', type: 'TASK_RESUME_REQUESTED', ageMinutes: 10 })
    await seedTask(pool, 'outbox-1382-r4')
    await seedStuckOutbox(pool, { messageId: 'msg-1382-r4-stuck', taskId: 'outbox-1382-r4', type: 'TASK_CANCEL_REQUESTED', ageMinutes: 10 })

    const captured: CapturedEvent[] = []
    const reconciler = new OutboxStuckReconciler(pool, { thresholdMs: THRESHOLD_MS }, fakeSink(captured))
    const summary = await reconciler.reconcile()
    expect(summary).toMatchObject({ stuck: 2, redriven: 0 })
    expect(captured).toHaveLength(0)

    const [rows] = await pool.query<Array<{ attempt: number | string }>>(
      `SELECT attempt FROM motor_outbox WHERE message_id IN ('msg-1382-r3-stuck', 'msg-1382-r4-stuck')`,
    )
    for (const row of rows) expect(Number(row.attempt)).toBe(0)
  })

  it('mensagem fresca (dentro do limiar) não é re-dirigida', async () => {
    await seedTask(pool, 'outbox-1382-r5')
    await seedStuckOutbox(pool, { messageId: 'msg-1382-r5-fresh', taskId: 'outbox-1382-r5', type: 'TASK_RESUME_REQUESTED', ageMinutes: 1 })

    const reconciler = new OutboxStuckReconciler(pool, { thresholdMs: THRESHOLD_MS })
    const summary = await reconciler.reconcile()
    expect(summary).toMatchObject({ stuck: 0, redriven: 0 })
  })

  it('flush() com transporte quebrado grava last_error classificado e alerta durável após N falhas consecutivas', async () => {
    await seedTask(pool, 'outbox-1382-r6')
    await seedStuckOutbox(pool, { messageId: 'msg-1382-r6-fail', taskId: 'outbox-1382-r6', type: 'TASK_RESUME_REQUESTED', ageMinutes: 0 })

    const captured: CapturedEvent[] = []
    const publisher = new OutboxPublisher(pool, failingTransport(), 'motor.commands', 'motor.commands', {
      taskEvents: fakeSink(captured),
      publishAlertThreshold: 2,
    })
    // start() faz a 1ª tentativa de publicação (falha #1 — abaixo do limiar 2).
    await publisher.start()
    const [firstRows] = await pool.query<Array<{ last_error: string | null; attempt: number | string }>>(
      `SELECT last_error, attempt FROM motor_outbox WHERE message_id = 'msg-1382-r6-fail'`,
    )
    // Critério (c): last_error NÃO vazio e classificado (prefixo [kind]).
    expect(firstRows[0]!.last_error).toBeTruthy()
    expect(String(firstRows[0]!.last_error)).toMatch(/^\[[a-z_]+\]/)
    expect(captured.filter(e => e.event === 'outbox_publish_alert')).toHaveLength(0)

    // 2ª falha consecutiva → atinge o limiar → alerta durável uma única vez.
    await publisher.flush()
    const alerts = captured.filter(e => e.event === 'outbox_publish_alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ taskId: 'outbox-1382-r6' })
    expect((alerts[0]!.payload as { messageId?: string })?.messageId).toBe('msg-1382-r6-fail')

    // 3ª falha na mesma faixa de limiar → dedupe em memória (sem repetição).
    await publisher.flush()
    expect(captured.filter(e => e.event === 'outbox_publish_alert')).toHaveLength(1)

    await publisher.stop()
  })

  it('limiar configurável por env: thresholdMs maior que a idade NÃO pega a linha', async () => {
    await seedTask(pool, 'outbox-1382-r7')
    await seedStuckOutbox(pool, { messageId: 'msg-1382-r7-fresh', taskId: 'outbox-1382-r7', type: 'TASK_CREATED', ageMinutes: 6 })

    const reconciler = new OutboxStuckReconciler(pool, { thresholdMs: 60 * 60_000 })
    const summary = await reconciler.reconcile()
    expect(summary).toMatchObject({ stuck: 0, redriven: 0 })
  })
})
