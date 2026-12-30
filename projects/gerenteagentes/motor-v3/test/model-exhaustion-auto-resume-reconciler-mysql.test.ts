// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import {
  applyCatalogScratchSchema,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'
import {
  AUTO_RESUME_EXHAUSTION_BLOCK_REASON,
  AUTO_RESUME_EXHAUSTION_FLAG_KEY,
  AUTO_RESUME_EXHAUSTION_RESOLVED_BY,
  AUTO_RESUME_EXHAUSTION_WINDOW_KEY,
  ModelExhaustionAutoResumeReconciler,
  type ModelExhaustionAutoResumeChatInput,
} from '../src/monitor/index.js'

/**
 * Auto-retomada de bloqueios por exaustão de modelos (tarefa recuperacao-de-
 * tarefa, subtarefa 2) — MySQL real: prova o UPDATE auditado, o TASK_UNBLOCKED
 * no outbox na MESMA transação, a idempotência do sweep e a precedência humana.
 */
const env = resolveMotorMySqlEnv()

describe('ModelExhaustionAutoResumeReconciler (MySQL real)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool
  let taskSeq = 0

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    // motor_configuracoes vive no DDL de catálogo (helper próprio).
    await applyCatalogScratchSchema(pool)
    // Coluna adicionada pela 0147 (subtarefas.tentativas), que o DDL de scratch ainda não traz.
    await pool.query('ALTER TABLE `subtarefas` ADD COLUMN `tentativas` int unsigned NOT NULL DEFAULT 0')
    await pool.query(`CREATE TABLE \`tarefa_eventos\` (
      \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
      \`tarefa_id\` bigint unsigned DEFAULT NULL,
      \`tarefa_external_id\` varchar(64) DEFAULT NULL,
      \`evento\` varchar(40) NOT NULL,
      \`ator\` varchar(255) NOT NULL,
      \`origem\` varchar(40) NOT NULL,
      \`payload\` json DEFAULT NULL,
      \`created_at\` timestamp NOT NULL DEFAULT (now()),
      PRIMARY KEY (\`id\`)
    )`)
    // A própria migration 0148 (coluna de auditoria + seed das chaves) é
    // executada aqui: prova o SQL real que roda no deploy.
    const migrationSql = await readFile(
      new URL('../../migrations/0148_auto_resume_exaustao_modelos.sql', import.meta.url),
      'utf8',
    )
    for (const statement of migrationSql
      .split('--> statement-breakpoint')
      .map(block => block.replace(/^\s*--.*$/gm, '').trim())
      .filter(block => block.length > 0)) {
      await pool.query(statement)
    }
    // 120s → 240s (baseline posdeploy-wall-await-progress, 2026-12-30): sob
    // contenção de DDL dos 8 forks (padrão pós-reboot cockpit-v2-migracao-1),
    // o antesAll mediu 131s no gate completo e morreu no teto antigo. 240s é
    // o padrão da família (postdeploy-lane-full-spam-dedupe/gate-pipeline-idle).
  }, 240_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  beforeEach(async () => {
    await pool.query('DELETE FROM bloqueios')
    await pool.query('DELETE FROM motor_outbox')
    await pool.query('DELETE FROM tarefa_eventos')
    await pool.query('DELETE FROM subtarefas')
    await pool.query('DELETE FROM tarefas')
    await pool.query(
      'UPDATE motor_configuracoes SET valor = ? WHERE chave = ?',
      ['true', AUTO_RESUME_EXHAUSTION_FLAG_KEY],
    )
    await pool.query(
      'UPDATE motor_configuracoes SET valor = ? WHERE chave = ?',
      ['60', AUTO_RESUME_EXHAUSTION_WINDOW_KEY],
    )
  })

  async function seedTaskWithBlocker(input: {
    reason?: string
    minutesAgo: number
    tentativas?: number
    resolved?: boolean
  }): Promise<{ taskId: number; externalId: string; subtaskId: number; blockId: number }> {
    taskSeq += 1
    const externalId = `task-teste-exaustao-${taskSeq}`
    const [taskResult] = await pool.query<import('mysql2/promise').ResultSetHeader>(
      `INSERT INTO tarefas (titulo, external_id, tipo, projeto_id, funcionalidade_id)
       VALUES (?, ?, 'desenvolvimento', 1, 1)`,
      [`Tarefa de teste ${externalId}`, externalId],
    )
    const taskId = Number(taskResult.insertId)
    const [subtaskResult] = await pool.query<import('mysql2/promise').ResultSetHeader>(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, tentativas)
       VALUES (?, 1, 'subtarefa de teste', 'failed', ?)`,
      [taskId, input.tentativas ?? 3],
    )
    const subtaskId = Number(subtaskResult.insertId)
    const [blockResult] = await pool.query<import('mysql2/promise').ResultSetHeader>(
      `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_excerpt, blocked_at)
       VALUES (?, ?, ?, 'cadeia de modelos esgotada', DATE_SUB(NOW(), INTERVAL ? MINUTE))`,
      [taskId, subtaskId, input.reason ?? AUTO_RESUME_EXHAUSTION_BLOCK_REASON, input.minutesAgo],
    )
    const blockId = Number(blockResult.insertId)
    if (input.resolved) {
      await pool.query('UPDATE bloqueios SET resolved_at = NOW(), resolved_by = ? WHERE id = ?', ['usuario', blockId])
    }
    return { taskId, externalId, subtaskId, blockId }
  }

  async function outboxRows(taskExternalId: string): Promise<Array<RowDataPacket & { type: string; payload_json: unknown; destination_queue: string }>> {
    const [rows] = await pool.query<Array<RowDataPacket & { type: string; payload_json: unknown; destination_queue: string }>>(
      'SELECT type, payload_json, destination_queue FROM motor_outbox WHERE task_id = ? ORDER BY id',
      [taskExternalId],
    )
    return rows
  }

  it('resolve o bloqueio vencido, audita e emite TASK_UNBLOCKED na mesma transação', async () => {
    const notified: ModelExhaustionAutoResumeChatInput[] = []
    const seed = await seedTaskWithBlocker({ minutesAgo: 90, tentativas: 4 })
    const reconciler = new ModelExhaustionAutoResumeReconciler(pool, {
      notifier: { notifyAutoResume: async input => { notified.push(input) } },
    })

    expect(await reconciler.reconcile()).toBe(1)

    const [blockRows] = await pool.query<Array<RowDataPacket & { resolved_at: Date | null; resolved_by: string | null }>>(
      'SELECT resolved_at, resolved_by FROM bloqueios WHERE id = ?',
      [seed.blockId],
    )
    expect(blockRows[0]!.resolved_at).not.toBeNull()
    expect(blockRows[0]!.resolved_by).toBe(AUTO_RESUME_EXHAUSTION_RESOLVED_BY)

    const outbox = await outboxRows(seed.externalId)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]!.type).toBe('TASK_UNBLOCKED')
    expect(outbox[0]!.destination_queue).toBe('motor.commands')
    const payload = outbox[0]!.payload_json as Record<string, unknown>
    expect(payload.blockId).toBe(seed.blockId)
    // Motivo ORIGINAL: é o que o TaskUnblockedConsumer usa para reabrir a subtarefa.
    expect(payload.blockReason).toBe(AUTO_RESUME_EXHAUSTION_BLOCK_REASON)
    expect(payload.databaseTaskId).toBe(seed.taskId)
    expect(payload.subtaskId).toBe(seed.subtaskId)

    const [events] = await pool.query<Array<RowDataPacket & { evento: string; ator: string; origem: string; payload: Record<string, unknown> }>>(
      'SELECT evento, ator, origem, payload FROM tarefa_eventos WHERE tarefa_id = ?',
      [seed.taskId],
    )
    expect(events).toHaveLength(1)
    expect(events[0]!.evento).toBe('model_exhaustion_auto_resume')
    expect(events[0]!.ator).toBe(AUTO_RESUME_EXHAUSTION_RESOLVED_BY)
    expect(events[0]!.origem).toBe('motor')
    expect(Number(events[0]!.payload.windowMinutes)).toBe(60)
    expect(Number(events[0]!.payload.tentativas)).toBe(4)

    expect(notified).toHaveLength(1)
    expect(notified[0]!.blockId).toBe(seed.blockId)
    expect(notified[0]!.windowMinutes).toBe(60)
    expect(notified[0]!.tentativas).toBe(4)
  })

  it('não resolve bloqueio dentro da janela', async () => {
    const seed = await seedTaskWithBlocker({ minutesAgo: 30 })
    const reconciler = new ModelExhaustionAutoResumeReconciler(pool, {})

    expect(await reconciler.reconcile()).toBe(0)

    const [blockRows] = await pool.query<Array<RowDataPacket & { resolved_at: Date | null; resolved_by: string | null }>>(
      'SELECT resolved_at, resolved_by FROM bloqueios WHERE id = ?',
      [seed.blockId],
    )
    expect(blockRows[0]!.resolved_at).toBeNull()
    expect(blockRows[0]!.resolved_by).toBeNull()
    expect(await outboxRows(seed.externalId)).toHaveLength(0)
  })

  it('respeita a janela configurada em motor.auto_resume_exaustao_modelos.minutos', async () => {
    await pool.query('UPDATE motor_configuracoes SET valor = ? WHERE chave = ?', ['15', AUTO_RESUME_EXHAUSTION_WINDOW_KEY])
    const dentro = await seedTaskWithBlocker({ minutesAgo: 10 })
    const fora = await seedTaskWithBlocker({ minutesAgo: 40 })
    const reconciler = new ModelExhaustionAutoResumeReconciler(pool, {})

    expect(await reconciler.reconcile()).toBe(1)

    const [rows] = await pool.query<Array<RowDataPacket & { id: number; resolved_at: Date | null }>>(
      'SELECT id, resolved_at FROM bloqueios ORDER BY id',
    )
    const mapa = new Map(rows.map(r => [Number(r.id), r.resolved_at]))
    expect(mapa.get(dentro.blockId)).toBeNull()
    expect(mapa.get(fora.blockId)).not.toBeNull()
  })

  it('flag desligada não resolve nada', async () => {
    await pool.query('UPDATE motor_configuracoes SET valor = ? WHERE chave = ?', ['false', AUTO_RESUME_EXHAUSTION_FLAG_KEY])
    const seed = await seedTaskWithBlocker({ minutesAgo: 600 })
    const reconciler = new ModelExhaustionAutoResumeReconciler(pool, {})

    expect(await reconciler.reconcile()).toBe(0)

    const [blockRows] = await pool.query<Array<RowDataPacket & { resolved_at: Date | null }>>(
      'SELECT resolved_at FROM bloqueios WHERE id = ?',
      [seed.blockId],
    )
    expect(blockRows[0]!.resolved_at).toBeNull()
    expect(await outboxRows(seed.externalId)).toHaveLength(0)
  })

  it('ignora bloqueio já resolvido (precedência da resolução humana)', async () => {
    const seed = await seedTaskWithBlocker({ minutesAgo: 600, resolved: true })
    const reconciler = new ModelExhaustionAutoResumeReconciler(pool, {})

    expect(await reconciler.reconcile()).toBe(0)

    const [blockRows] = await pool.query<Array<RowDataPacket & { resolved_by: string | null }>>(
      'SELECT resolved_by FROM bloqueios WHERE id = ?',
      [seed.blockId],
    )
    // O ator humano permanece — o reconciliador não reescreve auditoria alheia.
    expect(blockRows[0]!.resolved_by).toBe('usuario')
    expect(await outboxRows(seed.externalId)).toHaveLength(0)
  })

  it('sweep repetido é idempotente: uma resolução, uma mensagem, um evento', async () => {
    const seed = await seedTaskWithBlocker({ minutesAgo: 600 })
    const reconciler = new ModelExhaustionAutoResumeReconciler(pool, {})

    expect(await reconciler.reconcile()).toBe(1)
    expect(await reconciler.reconcile()).toBe(0)
    expect(await reconciler.reconcile()).toBe(0)

    expect(await outboxRows(seed.externalId)).toHaveLength(1)
    const [events] = await pool.query<RowDataPacket[]>('SELECT id FROM tarefa_eventos WHERE tarefa_id = ?', [seed.taskId])
    expect(events).toHaveLength(1)
  })

  it('nunca toca outros motivos de bloqueio (subtask_terminal_failure, deploy_failed)', async () => {
    const terminal = await seedTaskWithBlocker({ minutesAgo: 600, reason: 'subtask_terminal_failure' })
    const deploy = await seedTaskWithBlocker({ minutesAgo: 600, reason: 'deploy_failed' })
    const reconciliador = new ModelExhaustionAutoResumeReconciler(pool, {})

    expect(await reconciliador.reconcile()).toBe(0)

    const [rows] = await pool.query<Array<RowDataPacket & { id: number; resolved_at: Date | null }>>(
      'SELECT id, resolved_at FROM bloqueios ORDER BY id',
    )
    const mapa = new Map(rows.map(r => [Number(r.id), r.resolved_at]))
    expect(mapa.get(terminal.blockId)).toBeNull()
    expect(mapa.get(deploy.blockId)).toBeNull()
    expect(await outboxRows(terminal.externalId)).toHaveLength(0)
    expect(await outboxRows(deploy.externalId)).toHaveLength(0)
  })
})
