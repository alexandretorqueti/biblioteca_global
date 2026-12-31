// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  BASELINE_FIX_SESSION_KEY_PREFIX,
  CONSOLE_SESSION_LABEL_MAX_CHARS,
  MONITOR_SESSION_KEY_PREFIX,
  buildBaselineFixSessionKey,
  buildMonitorSessionKey,
  storedSessionKeyMaxChars,
} from '../src/primitives/session.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * Regressão do bloqueio 5452 (task syncfix-9-4d2b8068aaa9c57afec51c8b8d8887d43444dec1,
 * subtarefa 2531, 2026-12-30): `baseline_preflight_failed` com
 * `Data too long for column 'sessao_chave' at row 1` — duas tentativas queimadas
 * porque o Console ARMAZENA a chave como `agent:<agentId>:<key>` (23 chars a mais
 * com `programador-senior`), e o teto do gerador (200) era aplicado apenas à key
 * construída. A baseline_fix de 176 chars passou intacta pelo gerador e virou 201
 * no INSERT de `tarefa_contextos_execucao` (VARCHAR(200)).
 *
 * O fix tem duas camadas, ambas travadas aqui:
 *  1. `storedSessionKeyMaxChars()` — teto da key construída DESCONTANDO o prefixo
 *     `agent:<agentId>:` (default `agent:programador-senior:` = 23 ⇒ 177); é o
 *     default dos dois geradores (monitor/baseline_fix).
 *  2. Migration `0152_sessao_chave_widen_255` — defesa em profundidade: alarga
 *     `sessao_chave` para VARCHAR(255) em `tarefa_contextos_execucao` e
 *     `tarefa_chat_entregas` (caminhos irmãos ainda não capsados, resgates e
 *     linhas de versões antigas não derrubam INSERT por tamanho).
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor (database
 * scratch isolada; falha alto sem MySQL — sem skip silencioso), padrão das
 * regressões 0149/0150/0151. A metade estática (geradores + journal) não depende
 * de ambiente.
 */

const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0152_sessao_chave_widen_255.sql', import.meta.url))
const TAG = '0152_sessao_chave_widen_255'

const AGENT_PREFIX = 'agent:programador-senior:'

/** Entrada exata do incidente 5452 (task slug de 64 + executionId de 69). */
const TASK_ID = 'syncfix-9-4d2b8068aaa9c57afec51c8b8d8887d43444dec1'
const EXECUTION_ID = `exec-subtask-${TASK_ID}-2531-1798653577626`

function stripSqlComments(chunk: string): string {
  return chunk
    .split('\n')
    .filter(line => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim()
}

async function migrationStatements(): Promise<string[]> {
  const raw = await readFile(MIGRATION_FILE, 'utf8')
  return raw
    .split('--> statement-breakpoint')
    .map(stripSqlComments)
    .filter(s => s.length > 0)
}

describe('sessionKey — teto do valor ARMAZENADO pelo Console (bloqueio 5452)', () => {
  it('1. storedSessionKeyMaxChars desconta o prefixo agent:<agentId>: (25 ⇒ 175)', () => {
    expect(AGENT_PREFIX.length).toBe(25)
    delete process.env.MOTOR_AGENT_ID
    expect(storedSessionKeyMaxChars()).toBe(CONSOLE_SESSION_LABEL_MAX_CHARS - AGENT_PREFIX.length)
    expect(storedSessionKeyMaxChars()).toBe(175)
    // agentId explícito mais curto não pode estourar o teto do Console
    expect(storedSessionKeyMaxChars('isa')).toBe(CONSOLE_SESSION_LABEL_MAX_CHARS - 'agent:isa:'.length)
  })

  it('2. baseline_fix com as entradas exatas do 5452 cabe armazenada (≤200) e é determinística', () => {
    const key = buildBaselineFixSessionKey('qwen3.8-flash', TASK_ID, 2531, EXECUTION_ID)
    // sem cap, a key construída tinha 176 → 201 armazenada (a digital do bug)
    expect((`${BASELINE_FIX_SESSION_KEY_PREFIX}qwen3.8-flash-${TASK_ID}-s2531-e${EXECUTION_ID}`).length).toBeGreaterThan(storedSessionKeyMaxChars())
    expect(key.length).toBeLessThanOrEqual(storedSessionKeyMaxChars())
    expect((AGENT_PREFIX + key).length).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(key.startsWith(BASELINE_FIX_SESSION_KEY_PREFIX)).toBe(true)
    // determinismo (exigência do budget-resume c6e66bd7 e do resgate #25)
    expect(buildBaselineFixSessionKey('qwen3.8-flash', TASK_ID, 2531, EXECUTION_ID)).toBe(key)
    // unicidade POR EXECUÇÃO preservada (baseline-fix-sessao-por-execucao-1/5373)
    expect(buildBaselineFixSessionKey('qwen3.8-flash', TASK_ID, 2531, `${EXECUTION_ID}2`)).not.toBe(key)
  })

  it('3. monitor com taskId longo + executionId como blockerRef também cabe armazenado', () => {
    const key = buildMonitorSessionKey('qwen4-35b-a3b-cpu', TASK_ID, EXECUTION_ID)
    expect(key.length).toBeLessThanOrEqual(storedSessionKeyMaxChars())
    expect((AGENT_PREFIX + key).length).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(key.startsWith(MONITOR_SESSION_KEY_PREFIX)).toBe(true)
    expect(buildMonitorSessionKey('qwen4-35b-a3b-cpu', TASK_ID, EXECUTION_ID)).toBe(key)
  })

  it('4. keys canônicas curtas sobrevivem byte a byte (zero reforma de formato no que já funciona)', () => {
    expect(buildBaselineFixSessionKey('qwen4-max', 1268, 2366, '90125')).toBe(
      'analysis-baseline-fix-qwen4-max-1268-s2366-e90125',
    )
    expect(buildMonitorSessionKey('console-default', 'task-1268', 456)).toBe(
      'analysis-monitor-console-default-task-1268-b456',
    )
    expect(buildMonitorSessionKey('qwen3.8-flash', 'syncfix-9-4d2b8068aaa9c57afec51c8b8d8887d43444dec1', 5452)).toBe(
      'analysis-monitor-qwen3.8-flash-syncfix-9-4d2b8068aaa9c57afec51c8b8d8887d43444dec1-b5452',
    )
  })

  it('5. cap preserva o prefixo reconhecível e discrimina pela cauda (hash)', () => {
    const a = buildBaselineFixSessionKey('qwen3.8-flash', TASK_ID, 2531, EXECUTION_ID)
    const b = buildBaselineFixSessionKey('qwen3.8-flash', TASK_ID, 2532, EXECUTION_ID)
    expect(a.startsWith(BASELINE_FIX_SESSION_KEY_PREFIX)).toBe(true)
    expect(b.startsWith(BASELINE_FIX_SESSION_KEY_PREFIX)).toBe(true)
    expect(a).not.toBe(b)
  })
})

describe('migration 0152 — arquivo e journal (sem MySQL)', () => {
  it('6. dois statements ALTER (widen 255) separados por breakpoint, sem destrutivos', async () => {
    const statements = await migrationStatements()
    expect(statements).toHaveLength(2)
    expect(statements[0]).toMatch(/^ALTER TABLE `tarefa_contextos_execucao`\s+MODIFY COLUMN `sessao_chave` VARCHAR\(255\) NOT NULL/)
    expect(statements[1]).toMatch(/^ALTER TABLE `tarefa_chat_entregas`\s+MODIFY COLUMN `sessao_chave` VARCHAR\(255\) NULL/)
    for (const st of statements) expect(st).not.toMatch(/\bDROP\b|\bDELETE\b/i)
  })

  it('7. journal registra 0152 uma única vez logo após 0151, idx==posição, when estritamente crescente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)
    expect(mine).toHaveLength(1)
    const position = entries.indexOf(mine[0]!)
    // não exijo ser o topo (a próxima migration legítima assumirá o fim — mesma
    // lição das adaptações do 0123/0151); exijo vir imediatamente após 0151
    expect(entries[position - 1]!.tag).toBe('0151_postdeploy_verifications_wall_limbo_terminal')
    expect(mine[0]).toMatchObject({ idx: position, tag: TAG })
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1]!.when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)
  })
})

describe('migration 0152 — contra MySQL real (suíte de ambiente)', () => {
  const env = resolveMotorMySqlEnv()
  let scratchDb = ''
  let admin: Connection | null = null
  let pool: Pool | null = null

  const KEY_201 = `${AGENT_PREFIX}${BASELINE_FIX_SESSION_KEY_PREFIX}q`.padEnd(201, 'x')

  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    scratchDb = created.database
    admin = created.admin
    pool = createScratchPool(env, scratchDb)
    // Estado PRÉ-0152: as duas tabelas com a largura original da 0049.
    await pool.query(
      `CREATE TABLE \`tarefa_contextos_execucao\` (
        \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
        \`tarefa_id\` bigint unsigned NOT NULL,
        \`subtarefa_id\` bigint unsigned NULL,
        \`fase\` enum('analysis','development') NOT NULL,
        \`sessao_chave\` varchar(200) NOT NULL,
        \`estado\` enum('active','closed') NOT NULL DEFAULT 'active',
        \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`tarefa_contextos_execucao_sessao_idx\` (\`sessao_chave\`, \`estado\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    )
    await pool.query(
      `CREATE TABLE \`tarefa_chat_entregas\` (
        \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
        \`tarefa_id\` bigint unsigned NOT NULL,
        \`sessao_chave\` varchar(200) NULL,
        \`estado\` enum('pending','delivered') NOT NULL DEFAULT 'pending',
        PRIMARY KEY (\`id\`),
        KEY \`tarefa_chat_entregas_sessao_estado_idx\` (\`sessao_chave\`, \`estado\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    )
  }, 180_000)

  afterAll(async () => {
    if (admin && scratchDb) await dropScratchDatabase(admin, scratchDb)
    await pool?.end().catch(() => undefined)
    await admin?.end().catch(() => undefined)
  })

  it('8. PRÉ-migration: a chave de 201 chars do 5452 é rejeitada (Data too long)', async () => {
    expect(KEY_201.length).toBe(201)
    await expect(
      pool!.query(
        `INSERT INTO tarefa_contextos_execucao (tarefa_id, subtarefa_id, fase, sessao_chave) VALUES (1427, 2531, 'development', ?)`,
        [KEY_201],
      ),
    ).rejects.toThrow(/Data too long for column 'sessao_chave'/)
  })

  it('9. pós-migration: a mesma chave entra, coluna vira varchar(255) e re-execução é no-op', async () => {
    for (const statement of await migrationStatements()) await pool!.query(statement)
    const [info] = await pool!.query(
      `SELECT TABLE_NAME, CHARACTER_MAXIMUM_LENGTH l FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'sessao_chave' ORDER BY TABLE_NAME`,
    )
    expect(info).toEqual([
      { TABLE_NAME: 'tarefa_chat_entregas', l: 255 },
      { TABLE_NAME: 'tarefa_contextos_execucao', l: 255 },
    ])
    await pool!.query(
      `INSERT INTO tarefa_contextos_execucao (tarefa_id, subtarefa_id, fase, sessao_chave) VALUES (1427, 2531, 'development', ?)`,
      [KEY_201],
    )
    await pool!.query(
      `INSERT INTO tarefa_chat_entregas (tarefa_id, sessao_chave) VALUES (1427, ?)`,
      [KEY_201],
    )
    const [rows] = await pool!.query(
      `SELECT CHAR_LENGTH(sessao_chave) l FROM tarefa_contextos_execucao WHERE subtarefa_id = 2531`,
    )
    expect(rows).toEqual([{ l: 201 }])
    // dados pré-existentes preservados + idempotência (re-aplicar não muda nada)
    for (const statement of await migrationStatements()) await pool!.query(statement)
    const [again] = await pool!.query(
      `SELECT CHAR_LENGTH(sessao_chave) l FROM tarefa_contextos_execucao WHERE subtarefa_id = 2531`,
    )
    expect(again).toEqual([{ l: 201 }])
    // o índice composto continua utilizável após o widen
    const [explain] = await pool!.query(
      `EXPLAIN SELECT id FROM tarefa_contextos_execucao WHERE sessao_chave = ? AND estado = 'active'`,
      [KEY_201],
    )
    expect(JSON.stringify(explain)).toContain('tarefa_contextos_execucao_sessao_idx')
  })
})
