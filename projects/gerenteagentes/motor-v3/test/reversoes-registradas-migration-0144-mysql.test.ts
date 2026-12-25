// @vitest-environment node
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReversionsRepository } from '../src/review/ReversionsRepository.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * task reversao-formalizada-tarefas-deployadas-1 (subtarefa 2373/1) — regressão
 * da migration `0144_reversoes_registradas` + do `ReversionsRepository`.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `subtask-commits-migration-0136-mysql.test.ts`. A metade
 * estática (arquivo + journal + limite de camada) não depende de ambiente e
 * fica em describe próprio para continuar verificando mesmo se o MySQL estiver
 * fora.
 *
 * O que a migration e o repositório prometem e este teste trava:
 *  - tabela NOVA puramente aditiva (`reversoes_registradas`), statement único,
 *    idempotente por `CREATE TABLE IF NOT EXISTS`;
 *  - colunas exatamente as da especificação: id (bigint unsigned AI PK),
 *    tarefa_id NOT NULL, subtarefa_id NULL, motivo TEXT NOT NULL,
 *    commit_sha varchar(64) NULL, registrador varchar(255) NULL,
 *    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP (decisão 4 do
 *    cabeçalho: bigint unsigned espelhando os PKs de tarefas/subtarefas);
 *  - índices PRIMARY(id) + KEY(tarefa_id) + KEY(created_at); SEM UNIQUE (dois
 *    registros da mesma tarefa com shas distintos são legítimos) e SEM FK
 *    física (referência lógica, precedente 0119/0136);
 *  - journal registra 0144_reversoes_registradas exatamente uma vez, após o
 *    0143, com idx==posição e when estritamente crescente;
 *  - LIMITE DE CAMADA: nenhuma chamada a script de deploy/rollback na camada
 *    nova (aceite da subtarefa) — o repositório só importa mysql2;
 *  - repositório insere e lista preservando motivo/sha/registrador/data
 *    EXATAMENTE como recebidos (round-trip contra MySQL real), com erro
 *    explícito (sem truncate silencioso) para estouro de coluna;
 *  - reexecução do DDL é no-op e o rollback documentado (DROP TABLE IF EXISTS)
 *    funciona e é idempotente.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0144_reversoes_registradas.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const REPOSITORY_FILE = fileURLToPath(new URL('../src/review/ReversionsRepository.ts', import.meta.url))
const TABLE = 'reversoes_registradas'
const TAG = '0144_reversoes_registradas'

const env = resolveMotorMySqlEnv()
let database = ''
let admin: import('mysql2/promise').Connection | null = null
let pool: Pool | null = null

async function migrationSql(): Promise<string> {
  return readFile(MIGRATION_FILE, 'utf8')
}

/** Statements na ordem em que o drizzle-kit os enviaria (split por breakpoint;
 *  arquivo único sem breakpoint — mesmo helper de leitura do teste da 0136). */
async function migrationStatements(): Promise<string[]> {
  const sql = await migrationSql()
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim()) // remove comentários de linha
    .filter(block => block.length > 0)
}

describe('migration 0144 — integridade do arquivo, journal e limite de camada (sem MySQL)', () => {
  it('1. statement único CREATE TABLE IF NOT EXISTS, sem breakpoint (idempotente por DDL)', async () => {
    const sql = await migrationSql()
    const statements = await migrationStatements()

    expect(statements).toHaveLength(1)
    expect(sql).not.toContain('--> statement-breakpoint')
    // Aceite da subtarefa: formato idempotente.
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS `reversoes_registradas`/)
    // Puramente aditiva (no SQL efetivo; o cabeçalho documenta o rollback em comentário):
    // nada de ALTER/DROP/UPDATE/DELETE tocando dados ou tabelas existentes.
    expect(statements[0]).not.toMatch(/\bALTER\b|\bDROP\b|\bUPDATE\b|\bDELETE\b/i)
    expect((statements[0].match(/CREATE TABLE/g) ?? []).length).toBe(1)
  })

  it('2. journal registra 0144_reversoes_registradas uma única vez após o 0143', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)

    expect(mine).toHaveLength(1)
    // Invariante de consistência: o idx do entry coincide com sua posição no array.
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: TAG })
    // Decisão 1 do cabeçalho: 0143 é o predecessor imediato; nenhum outro arquivo 0144_ na pasta.
    const prev = entries[entries.indexOf(mine[0]) - 1]
    expect(prev.tag).toBe('0143_postdeploy_lane_defer_state')
    // when crescente (invariante global do gate MigrationJournalIntegrity).
    expect(mine[0].when).toBeGreaterThan(prev.when)
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1].when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)

    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith('0144_'))).toEqual([`${TAG}.sql`])
    // Todo entry do journal tem arquivo correspondente (invariante global do drizzle-kit).
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })

  it('3. limite de camada: ReversionsRepository não importa/executa nada de deploy/rollback', async () => {
    const src = await readFile(REPOSITORY_FILE, 'utf8')
    // Imports efetivos: apenas tipos do mysql2 (camada de pura persistência).
    const importedModules = [...src.matchAll(/^\s*(?:import|export)[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(importedModules.length).toBeGreaterThan(0)
    expect(importedModules.every(m => m === 'mysql2/promise')).toBe(true)
    // Nenhuma execução de processo/script (deploy.sh, spawn, exec, ssh) — o
    // registro é fato persistido; rollback técnico é fora desta camada.
    expect(src).not.toMatch(/child_process|spawn\s*\(|execFile|\bexec\s*\(\s*['"`]|deploy\.sh|infra\/deploy/i)
    expect(src).not.toMatch(/from\s+['"]\.\.\/deploy/i)
  })
})

describe('migration 0144 + ReversionsRepository — contra MySQL real (suíte de ambiente)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const statement of await migrationStatements()) {
      await pool.query(statement)
    }
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('4. tabela criada com engine/charset do padrão do projeto', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT ENGINE, TABLE_COLLATION FROM information_schema.tables
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(rows[0]).toMatchObject({ ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_unicode_ci' })
  })

  it('5. colunas exatas da especificação (nomes, tipos, nulabilidade, default)', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
              EXTRA AS extra, COLUMN_DEFAULT AS dflt
        FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [database, TABLE],
    )
    expect(rows.map(r => [r.name, r.type, r.nullable])).toEqual([
      ['id', 'bigint unsigned', 'NO'],
      ['tarefa_id', 'bigint unsigned', 'NO'],
      ['subtarefa_id', 'bigint unsigned', 'YES'],
      ['motivo', 'text', 'NO'],
      ['commit_sha', 'varchar(64)', 'YES'],
      ['registrador', 'varchar(255)', 'YES'],
      ['created_at', 'datetime', 'NO'],
    ])
    const byName = Object.fromEntries(rows.map(r => [r.name as string, r]))
    expect(String(byName.id.extra)).toContain('auto_increment')
    // Decisão 7 do cabeçalho: created_at nunca NULL, default gerado pelo banco.
    expect(String(byName.created_at.dflt)).toContain('CURRENT_TIMESTAMP')
  })

  it('6. índices: PRIMARY(id) + KEY(tarefa_id) + KEY(created_at); sem UNIQUE e sem FK física', async () => {
    const [indexes] = await pool!.query<RowDataPacket[]>(
      `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq
        FROM information_schema.statistics
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [database, TABLE],
    )
    expect(indexes.map(r => [r.name, r.col, Number(r.seq)])).toEqual([
      // ORDER BY INDEX_NAME sob collation da information_schema (case-insensitive):
      // os KEYs `idx_*` precedem `PRIMARY` — mesma ordem observada no teste da 0136.
      ['idx_reversoes_created_at', 'created_at', 1],
      ['idx_reversoes_tarefa', 'tarefa_id', 1],
      ['PRIMARY', 'id', 1],
    ])
    // Decisão 5 do cabeçalho: nenhum índice UNIQUE — dois registros da mesma
    // tarefa (mesmo ou distintos shas) são legítimos no schema.
    expect(indexes.every(r => Number(r.nonUnique) === 1 || r.name === 'PRIMARY')).toBe(true)

    const [fks] = await pool!.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME AS name FROM information_schema.referential_constraints
        WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(fks).toHaveLength(0) // decisão 2: referência lógica, sem FK destrutiva
  })

  it('7. idempotência: reexecutar o DDL não erro e não duplica a tabela', async () => {
    for (const statement of await migrationStatements()) {
      await pool!.query(statement) // segunda aplicação: no-op silencioso (IF NOT EXISTS)
    }
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.tables
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(Number(rows[0].n)).toBe(1)
  })

  it('8. NOT NULL estrutural: omissão de coluna obrigatória e NULL explícito são rejeitados', async () => {
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (motivo) VALUES ('x')`),
    ).rejects.toMatchObject({ code: 'ER_NO_DEFAULT_FOR_FIELD' }) // tarefa_id sem default
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (tarefa_id) VALUES (1)`),
    ).rejects.toMatchObject({ code: 'ER_NO_DEFAULT_FOR_FIELD' }) // motivo sem default
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (tarefa_id, motivo) VALUES (NULL, 'x')`),
    ).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' })
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (tarefa_id, motivo) VALUES (1, NULL)`),
    ).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' })
  })

  it('9. sem UNIQUE: dois registros da mesma tarefa com shas distintos (e até repetidos) coexistem', async () => {
    const repo = new ReversionsRepository(pool!)
    await repo.registrar({ tarefaId: 901, motivo: 'revert parcial A', commitSha: 'a'.repeat(40), registrador: 'alexandre' })
    await repo.registrar({ tarefaId: 901, motivo: 'revert parcial B', commitSha: 'b'.repeat(40), registrador: 'alexandre' })
    await repo.registrar({ tarefaId: 901, motivo: 'reconfirmacao do mesmo sha', commitSha: 'a'.repeat(40) })
    const list = await repo.listarPorTarefa(901)
    expect(list).toHaveLength(3)
    expect(list.map(r => r.motivo).sort()).toEqual(
      ['reconfirmacao do mesmo sha', 'revert parcial A', 'revert parcial B'],
    )
  })

  it('10. repositório preserva motivo/sha/registrador EXATAMENTE como recebidos e devolve created_at do banco', async () => {
    const repo = new ReversionsRepository(pool!)
    const motivoOriginal =
      'Revert da entrega "Mapa de Agentes 2": regressão em produção — telas em branco\n' +
      'para projetos monorepo; causa raiz apontada no chat 🤖 (evidência §8)'
    const stored = await repo.registrar({
      tarefaId: 777,
      subtarefaId: 2373,
      motivo: motivoOriginal,
      commitSha: 'c7d8e9f0'.repeat(5), // 40 chars
      registrador: 'alexandre@global (identidade autenticada)',
    })

    expect(stored.id).toBeGreaterThan(0)
    expect(stored.tarefaId).toBe(777)
    expect(stored.subtarefaId).toBe(2373)
    expect(stored.motivo).toBe(motivoOriginal)
    expect(stored.commitSha).toBe('c7d8e9f0'.repeat(5))
    expect(stored.registrador).toBe('alexandre@global (identidade autenticada)')
    expect(stored.createdAt).toBeInstanceOf(Date)

    // Listagem por tarefa devolve a linha persistida byte a byte (leitura independente).
    const list = await repo.listarPorTarefa(777)
    expect(list).toHaveLength(1)
    expect(list[0]!.motivo).toBe(motivoOriginal)
    expect(list[0]!.createdAt.getTime()).toBe(stored.createdAt.getTime())

    // Listagem por subtarefa filtra a linha certa; tarefa inteira (subtarefa NULL) não aparece.
    const porSub = await repo.listarPorSubtarefa(2373)
    expect(porSub.map(r => r.id)).toEqual([stored.id])
    await repo.registrar({ tarefaId: 777, motivo: 'reversão da tarefa inteira' })
    expect(await repo.listarPorSubtarefa(2373)).toHaveLength(1)
    expect(await repo.listarPorTarefa(777)).toHaveLength(2)
  })

  it('11. mais recentes primeiro, empate de segundo resolvido por id (ordem determinística)', async () => {
    const repo = new ReversionsRepository(pool!)
    const primeira = await repo.registrar({ tarefaId: 555, motivo: 'registro antigo', commitSha: '1'.repeat(40) })
    await pool!.query(
      `UPDATE ${TABLE} SET created_at = DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id = ?`,
      [primeira.id],
    )
    const segunda = await repo.registrar({ tarefaId: 555, motivo: 'registro recente A' })
    const terceira = await repo.registrar({ tarefaId: 555, motivo: 'registro recente B' })
    const list = await repo.listarPorTarefa(555)
    // segunda e terceira caem no MESMO segundo de NOW() (granularidade DATETIME);
    // o tie-break por id garante a mais nova primeiro.
    expect(list.map(r => r.id)).toEqual([terceira.id, segunda.id, primeira.id])
  })

  it('12. validação explícita sem escrita: estouro de coluna e motivo vazio lançam TypeError (nunca truncate)', async () => {
    const repo = new ReversionsRepository(pool!)
    await expect(repo.registrar({ tarefaId: 1, motivo: '   ' })).rejects.toBeInstanceOf(TypeError)
    await expect(repo.registrar({ tarefaId: 0, motivo: 'x' })).rejects.toBeInstanceOf(TypeError)
    await expect(
      repo.registrar({ tarefaId: 1, motivo: 'x', subtarefaId: -2 }),
    ).rejects.toBeInstanceOf(TypeError)
    await expect(
      repo.registrar({ tarefaId: 1, motivo: 'x', commitSha: 'f'.repeat(65) }),
    ).rejects.toBeInstanceOf(TypeError)
    await expect(
      repo.registrar({ tarefaId: 1, motivo: 'x', registrador: 'r'.repeat(256) }),
    ).rejects.toBeInstanceOf(TypeError)
    await expect(
      repo.registrar({ tarefaId: 1, motivo: 'm'.repeat(70 * 1024) }), // > 65535 BYTES do TEXT
    ).rejects.toBeInstanceOf(TypeError)
    // Nenhuma das tentativas acima gravou linha (tarefa 1 inexistente = lista vazia).
    expect(await repo.listarPorTarefa(1)).toHaveLength(0)
    // Limite de motivo é em BYTES: 40000 emojis (160000 bytes) excede, 20000 (80000 bytes) também,
    // mas 21845 a 3 bytes fica abaixo — a régua é Buffer.byteLength, não .length.
    await expect(
      repo.registrar({ tarefaId: 1, motivo: 'ç'.repeat(32768) }), // 65536 bytes (2/char)
    ).rejects.toBeInstanceOf(TypeError)
    const ok = await repo.registrar({ tarefaId: 1, motivo: 'ç'.repeat(32767), commitSha: null }) // 65534 bytes
    expect(ok.motivo).toHaveLength(32767)
  })

  it('13. rollback documentado: DROP TABLE IF EXISTS funciona e é idempotente', async () => {
    await pool!.query(`DROP TABLE IF EXISTS ${TABLE}`)
    await pool!.query(`DROP TABLE IF EXISTS ${TABLE}`) // segunda aplicação: no-op
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.tables
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(Number(rows[0].n)).toBe(0)
  })
})
