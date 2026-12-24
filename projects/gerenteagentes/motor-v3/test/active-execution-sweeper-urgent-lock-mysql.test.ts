// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1283 — Sweeper de lock urgente órfã no ActiveExecutionSweeper
// (MySQL REAL, sessão com collation utf8mb4_general_ci para reproduzir o
// ER_CANT_AGGREGATE_2COLLATIONS que derrubava o sweep em produção — resíduo
// crítico 2026-12-13 / task-p16-1281: lock `urgente-task-p16-1281` presa desde
// 21:11, TASK_READY_FOR_PROGRAMMING em defer infinito por ~15h).
//
// Regressões cobertas:
//  (a) lock urgente órfã (dono `urgente-<external_id>` e `urgente-<id>`) sem
//      subtarefa running e sem execução ativa → liberada em UM ciclo, com
//      auditoria em tarefa_chats (nunca silencioso);
//  (b) lock com execução VIVA em motor_active_executions → intocada;
//  (c) lock com subtarefa running → intocada;
//  (d) lock recém-adquirida (dentro da janela de graça) → intocada;
//  (e) o ciclo inteiro não pode lograr 'Falha no ciclo de limpeza' (a digital
//      do bug de collation no log da API).
// ---------------------------------------------------------------------------
// @vitest-environment node
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createPool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ActiveExecutionSweeper } from '../src/monitor/ActiveExecutionSweeper.js'
import {
  createScratchDatabase,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

// DDLs complementares (mesmo padrão dos demais testes -mysql): fiéis às
// migrations 0031/0109/0124 e 0000 com FKs removidas.
const ACTIVE_EXECUTIONS_DDL = `CREATE TABLE IF NOT EXISTS \`motor_active_executions\` (
  \`execution_id\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned DEFAULT NULL,
  \`phase\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`provider\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`model\` varchar(120) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`expires_at\` timestamp NOT NULL,
  PRIMARY KEY (\`execution_id\`),
  KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`,\`expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const TAREFA_CHATS_DDL = `CREATE TABLE IF NOT EXISTS \`tarefa_chats\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`role\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`texto\` text COLLATE utf8mb4_unicode_ci NOT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  KEY \`tarefa_chats_tarefa_id_idx\` (\`tarefa_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

interface LockRow extends RowDataPacket {
  locked: number
  locked_by: string | null
}

async function readLock(pool: Pool): Promise<LockRow> {
  const [rows] = await pool.query<LockRow[]>('SELECT locked, locked_by FROM motor_deploy_lock WHERE id = 1')
  return rows[0]!
}

async function setLock(pool: Pool, owner: string, lockedAtSql: string): Promise<void> {
  await pool.query(
    `UPDATE motor_deploy_lock
        SET locked = TRUE, locked_at = ${lockedAtSql}, locked_by = ?, reason = 'urgente:teste'
      WHERE id = 1`,
    [owner],
  )
}

async function clearLockRow(pool: Pool): Promise<void> {
  await pool.query('UPDATE motor_deploy_lock SET locked = FALSE, locked_at = NULL, locked_by = NULL, reason = NULL WHERE id = 1')
}

async function insertTarefa(pool: Pool, externalId: string): Promise<number> {
  const [result] = await pool.query<ResultSetHeader>(
    `INSERT INTO tarefas (projeto_id, titulo, external_id, tipo, auto_start, urgente)
     VALUES (1, ?, ?, 'desenvolvimento', 1, 1)`,
    [`Tarefa de teste ${externalId}`, externalId],
  )
  return Number(result.insertId)
}

describe('ActiveExecutionSweeper — lock urgente órfã (MySQL real, collation geral_ci na sessão)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    // connectionLimit 1: TODAS as queries (seed, sweeper e asserções) caem na
    // MESMA conexão — é ela que carrega a colação de sessão forçada abaixo,
    // exatamente o estado que quebrava o sweep em produção.
    pool = createPool({
      host: env.host, port: env.port, user: env.user, password: env.password,
      database, charset: 'utf8mb4', connectionLimit: 1,
    })
    await pool.query("SET collation_connection = 'utf8mb4_general_ci'")
    await applyScratchSchema(pool)
    await pool.query(ACTIVE_EXECUTIONS_DDL)
    await pool.query(TAREFA_CHATS_DDL)
    await pool.query('INSERT IGNORE INTO motor_deploy_lock (id, locked) VALUES (1, FALSE)')
    // Guardas do cenário: sessão general_ci × colunas unicode_ci (a mistura
    // que o CAST heredava e explodia). Sem isso o teste não prova nada.
    const [check] = await pool.query<RowDataPacket[]>(
      `SELECT @@collation_connection AS col, (SELECT COLLATION_NAME FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tarefas' AND COLUMN_NAME = 'external_id') AS col_external_id`,
    )
    expect(String(check[0]!.col)).toBe('utf8mb4_general_ci')
    expect(String(check[0]!.col_external_id)).toBe('utf8mb4_unicode_ci')
    // 120s → 300s (baseline cockpit-v2-migracao-1, 2026-12-24): o beforeAll
    // mede ~113s SOZINHO (25 CREATE TABLE do applyScratchSchema a ~1–4s sob o
    // I/O degradado pós-reboot do host) — qualquer irmã concorrente no mesmo
    // MySQL estourava o teto explícito antes do global (vitest.config.ts).
  }, 300_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database)
  })

  it('libera lock urgente órfã em um ciclo (dono external_id e dono id numérico) com auditoria no chat', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // (a1) dono no formato real do incidente: `urgente-<external_id>`.
      const taskIdA = await insertTarefa(pool, 'task-orfa-1283a')
      await setLock(pool, 'urgente-task-orfa-1283a', "DATE_SUB(NOW(), INTERVAL 10 MINUTE)")

      const sweeper = new ActiveExecutionSweeper(pool, {})
      const summary = await sweeper.reconcile()

      expect(warnSpy.mock.calls.map(c => String(c[1])).join()).not.toContain('Illegal mix')
      expect(summary.urgentLocksReleased).toBe(1)
      expect(summary.urgentLockAuditsWritten).toBe(1)
      const lockA = await readLock(pool)
      expect(Number(lockA.locked)).toBe(0)
      expect(lockA.locked_by).toBeNull()

      const [chatsA] = await pool.query<RowDataPacket[]>(
        'SELECT role, texto FROM tarefa_chats WHERE tarefa_id = ?', [taskIdA],
      )
      expect(chatsA).toHaveLength(1)
      expect(String(chatsA[0]!.role)).toBe('assistant')
      expect(String(chatsA[0]!.texto)).toContain('lock urgente órfã liberada')
      expect(String(chatsA[0]!.texto)).toContain('[motor-v3:urgent-lock-sweep:' + taskIdA + ':')

      const eventLine = logSpy.mock.calls.map(c => String(c[0])).find(l => l.includes('urgent_deploy_lock_swept'))
      expect(eventLine).toBeDefined()
      expect(JSON.parse(eventLine!)).toMatchObject({ event: 'urgent_deploy_lock_swept', released: 1, auditsWritten: 1 })

      // (a2) dono no formato numérico `urgente-<id>` (SubtaskExecutionConsumer
      // monta `urgente-${message.taskId}`; o join aceita as duas fontes).
      await clearLockRow(pool)
      const taskIdB = await insertTarefa(pool, 'task-orfa-1283b')
      await setLock(pool, `urgente-${taskIdB}`, "DATE_SUB(NOW(), INTERVAL 10 MINUTE)")

      const summaryB = await new ActiveExecutionSweeper(pool, {}).reconcile()
      expect(summaryB.urgentLocksReleased).toBe(1)
      expect((await readLock(pool)).locked).toBe(0)
      const [chatsB] = await pool.query<RowDataPacket[]>(
        'SELECT id FROM tarefa_chats WHERE tarefa_id = ?', [taskIdB],
      )
      expect(chatsB).toHaveLength(1)
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('lock com execução viva em motor_active_executions: intocada', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const taskId = await insertTarefa(pool, 'task-viva-1283')
      await setLock(pool, 'urgente-task-viva-1283', "DATE_SUB(NOW(), INTERVAL 10 MINUTE)")
      await pool.query(
        `INSERT INTO motor_active_executions (execution_id, tarefa_id, phase, expires_at)
         VALUES ('dev-viva-1283', ?, 'development', DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
        [taskId],
      )

      const summary = await new ActiveExecutionSweeper(pool, {}).reconcile()

      expect(summary.urgentLocksReleased).toBe(0)
      const lock = await readLock(pool)
      expect(Number(lock.locked)).toBe(1)
      expect(lock.locked_by).toBe('urgente-task-viva-1283')
      const [chats] = await pool.query<RowDataPacket[]>(
        'SELECT id FROM tarefa_chats WHERE tarefa_id = ?', [taskId],
      )
      expect(chats).toHaveLength(0)
      expect(warnSpy.mock.calls.map(c => String(c[1])).join()).not.toContain('Illegal mix')
    } finally {
      warnSpy.mockRestore()
      await pool.query("DELETE FROM motor_active_executions WHERE execution_id = 'dev-viva-1283'")
      await clearLockRow(pool)
    }
  })

  it('lock com subtarefa running: intocada', async () => {
    const taskId = await insertTarefa(pool, 'task-run-1283')
    await setLock(pool, 'urgente-task-run-1283', "DATE_SUB(NOW(), INTERVAL 10 MINUTE)")
    await pool.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status) VALUES (?, 1, 'Dev urgente', 'running')`,
      [taskId],
    )

    const summary = await new ActiveExecutionSweeper(pool, {}).reconcile()

    expect(summary.urgentLocksReleased).toBe(0)
    expect((await readLock(pool)).locked_by).toBe('urgente-task-run-1283')
    await pool.query('DELETE FROM subtarefas WHERE tarefa_id = ?', [taskId])
    await clearLockRow(pool)
  })

  it('lock recém-adquirida dentro da janela de graça: intocada; zumbi expirado não segura release', async () => {
    const taskId = await insertTarefa(pool, 'task-fresh-1283')
    await setLock(pool, 'urgente-task-fresh-1283', 'NOW()')
    // Linha de execução ZUMBI (vencida além da janela) não pode barrar a
    // liberação — o predicado de "execução ativa" é `expires_at > NOW()`.
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, phase, expires_at)
       VALUES ('dev-zumbi-1283', ?, 'development', DATE_SUB(NOW(), INTERVAL 2 DAY))`,
      [taskId],
    )

    // Dentro da graça (default 120s): intocada.
    const summary = await new ActiveExecutionSweeper(pool, { urgentLockGraceMs: 600_000 }).reconcile()
    expect(summary.urgentLocksReleased).toBe(0)
    expect((await readLock(pool)).locked_by).toBe('urgente-task-fresh-1283')

    // Envelhece a lock para fora da graça padrão e confirma que zumbi expirado
    // não barra a liberação: execução ativa é `expires_at > NOW()`.
    await pool.query('UPDATE motor_deploy_lock SET locked_at = DATE_SUB(NOW(), INTERVAL 10 MINUTE) WHERE id = 1')
    const after = await new ActiveExecutionSweeper(pool, {}).reconcile()
    expect(after.urgentLocksReleased).toBe(1)
    expect((await readLock(pool)).locked).toBe(0)
    await clearLockRow(pool)
  })
})
