// @vitest-environment node
/**
 * Subtarefa 3 da tarefa "Monitor: contagem honesta de reuso no catálogo de erros e
 * soluções" — regressão da migration `0016_consolidar_motor_error_solutions`.
 *
 * SUÍTE DE AMBIENTE: metade MySQL real (database scratch isolada; falha alto sem MySQL —
 * sem skip silencioso), mesmo padrão de `catalog-hygiene-migration-0129-mysql.test.ts`.
 * A metade estática (arquivo + journal) não depende de ambiente.
 *
 * O que a migration promete e este teste trava:
 *  - agrupamento das linhas por CLASSE usando EXATAMENTE o algoritmo da subtarefa 1
 *    (`computeStableErrorSignature` de src/shared/failureSignature.ts, importado de
 *    verdade): o `error_signature` de cada sobrevivente pós-migração é comparado com o
 *    valor calculado em JS, texto por texto — inclui os casos de ordem binária
 *    ('x9' vs 'x_9': collations ci trocariam a ordem do Array.sort() do JS) e os tokens
 *    vazios (category/block_reason NULL → assinatura de 'unknown' sozinho);
 *  - resolved_count = SUM do grupo e last_resolved_at = MAX do grupo na linha vigente;
 *  - duplicadas removidas SEM perda: cada application remonta a um sobrevivente, a contagem
 *    total de aplicações é idêntica antes/depois (a FK cascade não levou nada), e todo id
 *    removido + pré-estado de toda vigente alterada está em `motor_error_solutions_archive`;
 *  - linha já canônica (assinatura de classe gravada pela subtarefa 1) não é tocada nem
 *    arquivada; singleton com assinatura antiga é apenas canonicalizada;
 *  - mesma categoria com failureToken diferente NÃO funde (deploy_failed 502 vs corrida);
 *  - idempotência: 1ª execução consolida; 2ª execução é no-op byte a byte (snapshot completo
 *    das três tabelas igual antes/depois); tabela vazia (instalação nova) roda sem lançar.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { computeStableErrorSignature } from '../src/shared/failureSignature.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const MIGRATIONS_DIR = resolve(__dirname, '../drizzle/migrations')
const MIGRATION_FILE = resolve(MIGRATIONS_DIR, '0016_consolidar_motor_error_solutions.sql')
const JOURNAL_FILE = resolve(MIGRATIONS_DIR, 'meta/_journal.json')
const TAG = '0016_consolidar_motor_error_solutions'

function migrationStatements(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

// ---------------------------------------------------------------------------
// Fixtures — as classes reais do catálogo (projeto_640, 23/12) reproduzidas com
// prosas de veredito DIFERENTES por linha (era exatamente isso que fragmentava).
// ---------------------------------------------------------------------------

interface Fixture {
  id: number
  category: string | null
  blockReason: string | null
  errorSummary: string
  solutionSummary: string
  resolvedCount: number
  lastResolvedAt: string
  /** true quando a linha já nasce com a assinatura canônica de classe (subtarefa 1). */
  canonical?: boolean
}

const FIXTURES: Fixture[] = [
  // Classe 'sessão DEV esgotou contexto/sem ::DONE::' — 3 prosas, todas ftoken unknown
  // (nenhuma casa os padrões do classificador): é o grupo 18/21/23/25 da vida real.
  { id: 101, category: 'development_completion_protocol_exhausted', blockReason: 'development_completion_protocol_exhausted', errorSummary: 'Sessao DEV da s2286 estourou contexto 2x sem ::DONE:: na tentativa 3', solutionSummary: 'Retomar sessão com continuação explícita', resolvedCount: 1, lastResolvedAt: '2026-12-05 10:00:00' },
  { id: 102, category: 'development_completion_protocol_exhausted', blockReason: 'development_completion_protocol_exhausted', errorSummary: 'Sessão DEV esgotou orçamento/contexto 2× sem emitir ::DONE::', solutionSummary: 'Nudge de conclusão + retomada no mesmo contexto', resolvedCount: 1, lastResolvedAt: '2026-12-06 09:00:00' },
  { id: 103, category: 'development_completion_protocol_exhausted', blockReason: 'development_completion_protocol_exhausted', errorSummary: 'Sessão DEV esgotou contexto após implementar flags review; sem ::DONE::', solutionSummary: 'Dividir subtarefa em ações curtas', resolvedCount: 1, lastResolvedAt: '2026-12-07 08:00:00' },
  // MESMA categoria, mas texto casa auto-compaction → ftoken context_compaction → classe
  // DIFERENTE por definição do algoritmo: não pode fundir com o grupo acima.
  { id: 104, category: 'development_completion_protocol_exhausted', blockReason: 'development_completion_protocol_exhausted', errorSummary: 'Sessão morreu por auto-compaction não recuperada antes do ::DONE::', solutionSummary: 'Compactação forçada com retomada', resolvedCount: 2, lastResolvedAt: '2026-12-06 20:00:00' },
  // Classe cherry-pick/integração de verificação — 3 prosas unknown.
  { id: 105, category: 'subtask_verification_failed', blockReason: 'subtask_verification_failed', errorSummary: 'Cherry-pick da subtarefa abortou porque alterações não commitadas sujavam a árvore', solutionSummary: 'Commit antes da integração', resolvedCount: 1, lastResolvedAt: '2026-12-10 10:00:00' },
  { id: 106, category: 'subtask_verification_failed', blockReason: 'subtask_verification_failed', errorSummary: 'Cherry-pick do commit abortava em loop: worktree sujo ignorado pelo verificador', solutionSummary: 'Higienizar worktree pré-cherry-pick', resolvedCount: 1, lastResolvedAt: '2026-12-11 10:00:00' },
  { id: 107, category: 'subtask_verification_failed', blockReason: 'subtask_verification_failed', errorSummary: 'Merge da base origin na branch de integração conflitou no schema drizzle', solutionSummary: 'Re-run de migration sobre conflito', resolvedCount: 1, lastResolvedAt: '2026-12-12 10:00:00' },
  // deploy_failed com dois ftokens diferentes: corrida (unknown) vs 502 (provider) — a
  // mesma categoria NÃO funde cegamente.
  { id: 108, category: 'deploy_failed', blockReason: 'deploy_failed', errorSummary: 'Corrida entre dois despachos do mesmo lote single-member e a promoção', solutionSummary: 'Lock por lote', resolvedCount: 1, lastResolvedAt: '2026-12-13 12:00:00' },
  { id: 109, category: 'deploy_failed', blockReason: 'deploy_failed', errorSummary: 'Deploy falhou: HTTP 502 no host de build (rede transitória)', solutionSummary: 'Retry com backoff', resolvedCount: 1, lastResolvedAt: '2026-12-13 13:00:00' },
  // Linha JÁ canônica (criada depois da subtarefa 1): não pode ser tocada nem arquivada.
  { id: 110, category: 'worker_exhausted', blockReason: 'worker_exhausted', errorSummary: 'Tentativas esgotadas: conexão recusada com o provedor (ECONNREFUSED)', solutionSummary: 'Promoção conservadora da cadeia', resolvedCount: 4, lastResolvedAt: '2026-12-14 14:00:00', canonical: true },
  // Ordem binária: {'x9','x_9','unknown'} — utf8mb4_bin ordena '9'(57) < '_'(95), igual
  // Array.sort() do JS; collations ci inverteriam e a assinatura nasceria diferente.
  // 111 e 112 têm o MESMO multiconjunto de tokens (c/b trocados) → devem fundir.
  { id: 111, category: 'x9', blockReason: 'x_9', errorSummary: 'texto qualquer de veredito um', solutionSummary: 'Solução um', resolvedCount: 1, lastResolvedAt: '2026-12-15 09:00:00' },
  { id: 112, category: 'x_9', blockReason: 'x9', errorSummary: 'texto qualquer de veredito dois', solutionSummary: 'Solução dois', resolvedCount: 1, lastResolvedAt: '2026-12-16 09:00:00' },
  // Tokens vazios: category/block_reason NULL → parts=[failureToken] (filter(Boolean)).
  // Ambas 'sem classe' com ftoken unknown → MESMA classe → fundem em 114.
  { id: 113, category: null, blockReason: null, errorSummary: 'Zebra sem classe definida', solutionSummary: 'Observação solta', resolvedCount: 1, lastResolvedAt: '2026-12-17 09:00:00' },
  { id: 114, category: null, blockReason: null, errorSummary: 'Outro texto sem classe definida', solutionSummary: 'Observação solta dois', resolvedCount: 1, lastResolvedAt: '2026-12-18 09:00:00' },
]

/** Aplicações de exemplo: vínculos de tarefa que a migração NÃO pode perder. */
const APPLICATIONS: Array<{ solutionId: number; taskId: string; usedExisting: number; blockEvent?: number }> = [
  { solutionId: 101, taskId: 'task-a-101', usedExisting: 0 },
  { solutionId: 102, taskId: 'task-a-102', usedExisting: 1, blockEvent: 9002 },
  { solutionId: 103, taskId: 'task-a-103', usedExisting: 1, blockEvent: 9003 },
  { solutionId: 105, taskId: 'task-b-105', usedExisting: 1, blockEvent: 9005 },
  { solutionId: 106, taskId: 'task-b-106', usedExisting: 0 },
  { solutionId: 110, taskId: 'task-c-110', usedExisting: 0 },
  { solutionId: 113, taskId: 'task-d-113', usedExisting: 0 },
]

/** Assinatura de classe calculada pelo módulo TS real (fonte do algoritmo). */
function jsSignature(f: Pick<Fixture, 'category' | 'blockReason' | 'errorSummary'>): string {
  return computeStableErrorSignature({ category: f.category, blockReason: f.blockReason, text: f.errorSummary })
}

describe('migration 0016 — estático (arquivo + journal)', () => {
  it('existe, está no journal após a 0015 e declara statements idempotentes', () => {
    const journal = JSON.parse(readFileSync(JOURNAL_FILE, 'utf8')) as { entries: Array<{ tag: string }> }
    const tags = journal.entries.map(e => e.tag)
    expect(tags.indexOf(TAG)).toBeGreaterThan(tags.indexOf('0015_solution_applications_block_event_dedupe'))
    const sqlText = readFileSync(MIGRATION_FILE, 'utf8')
    // DDL de archive idempotente (padrão 0013/0014).
    expect(sqlText).toMatch(/CREATE TABLE IF NOT EXISTS `motor_error_solutions_archive`/)
    // Ordem de segurança: backup → re-apontar → atualizar vigente → deletar (a FK cascade
    // exige re-apontar ANTES do DELETE).
    const ordemDelete = sqlText.lastIndexOf('DELETE m FROM `motor_error_solutions` m')
    const ordemReaponta = sqlText.lastIndexOf('UPDATE `motor_solution_applications` ap')
    const ordemArchiveDup = sqlText.lastIndexOf(`'duplicada_consolidada'`)
    expect(ordemReaponta).toBeGreaterThan(ordemArchiveDup)
    expect(ordemDelete).toBeGreaterThan(ordemReaponta)
    // Nenhum statement usa estado de sessão (pool multiplexa conexões).
    expect(sqlText).not.toMatch(/\bSET\s+@/)
    expect(sqlText).not.toMatch(/TEMPORARY TABLE/)
    expect(migrationStatements(MIGRATION_FILE).length).toBe(6)
  })
})

describe('migration 0016 — consolidação real (MySQL scratch)', () => {
  const env = resolveMotorMySqlEnv()
  let admin: Connection
  let database = ''
  let pool: Pool

  async function runMigration(): Promise<void> {
    for (const st of migrationStatements(MIGRATION_FILE)) await pool.query(st)
  }

  async function snapshot(): Promise<{ solutions: RowDataPacket[]; applications: RowDataPacket[]; archive: RowDataPacket[] }> {
    const [solutions] = await pool.query<RowDataPacket[]>(
      `SELECT id, error_signature, error_summary, solution_summary, category, block_reason,
              resolved_count, first_seen_at, last_resolved_at
         FROM motor_error_solutions ORDER BY id`)
    const [applications] = await pool.query<RowDataPacket[]>(
      `SELECT id, solution_id, task_id, used_existing, applied_block_event_id
         FROM motor_solution_applications ORDER BY id`)
    const [archive] = await pool.query<RowDataPacket[]>(
      `SELECT solution_id, error_signature, motivo, consolidated_class_signature, surviving_solution_id, resolved_count
         FROM motor_error_solutions_archive ORDER BY solution_id, motivo, error_signature`)
    return { solutions, applications, archive }
  }

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    // Esquema REAL das duas tabelas-alvo: os próprios arquivos 0014/0015 (com a FK
    // inline e a coluna de dedupe), aplicados statement a statement como faz o bootstrap.
    await runMigrationFile('0014_motor_error_solutions.sql')
    await runMigrationFile('0015_solution_applications_block_event_dedupe.sql')
    // Instalação nova: a 0016 roda sobre tabelas VAZIAS sem lançar e sem criar nada.
    await runMigration()
    const [arch0] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) n FROM motor_error_solutions_archive')
    expect(Number(arch0[0].n)).toBe(0)
    // Fixtures com assinaturas ANTIGAS (SHA1 de prosa estilo pré-subtarefa 1) — exceto a
    // linha canônica 110, que já nasce com a assinatura de classe.
    for (const f of FIXTURES) {
      const saved = f.canonical ? jsSignature(f) : `deadbeef${f.id}0000000000000000000000000000`.slice(0, 40)
      await pool.query(
        `INSERT INTO motor_error_solutions
           (id, error_signature, error_summary, solution_summary, category, block_reason,
            block_event_id, resolved_count, first_seen_at, last_resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [f.id, saved, f.errorSummary, f.solutionSummary, f.category, f.blockReason, f.id * 10, f.resolvedCount, f.lastResolvedAt, f.lastResolvedAt],
      )
    }
    for (const ap of APPLICATIONS) {
      await pool.query(
        `INSERT INTO motor_solution_applications
           (solution_id, task_id, used_existing, applied_block_event_id, agent_name)
         VALUES (?, ?, ?, ?, ?)`,
        [ap.solutionId, ap.taskId, ap.usedExisting, ap.blockEvent ?? null, 'monitor'],
      )
    }
  }, 240_000)

  async function runMigrationFile(name: string): Promise<void> {
    for (const st of migrationStatements(resolve(MIGRATIONS_DIR, name))) await pool.query(st)
  }

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database)
  })

  it('consolida por classe com o algoritmo exato da subtarefa 1, soma contagens e preserva vínculos', async () => {
    const antes = await snapshot()
    expect(antes.solutions).toHaveLength(FIXTURES.length)
    const appsAntes = antes.applications.length
    expect(appsAntes).toBe(APPLICATIONS.length)

    await runMigration() // 1ª execução: consolida

    // --- uma linha por classe, assinatura == JS do módulo real ---
    const esperadaPorId = new Map<number, string>()
    for (const f of FIXTURES) esperadaPorId.set(f.id, jsSignature(f))
    const survivorIds = [103, 104, 107, 108, 109, 110, 112, 114]
    const removedIds = [101, 102, 105, 106, 111, 113]
    const [rows] = await pool.query<Array<RowDataPacket & { id: number; error_signature: string; resolved_count: number; last_resolved_at: string }>>(
      'SELECT id, error_signature, resolved_count, last_resolved_at FROM motor_error_solutions ORDER BY id')
    expect(rows.map(r => r.id)).toEqual(survivorIds)
    for (const r of rows) {
      expect(r.error_signature, `assinatura de classe do sobrevivente ${r.id}`).toBe(esperadaPorId.get(r.id))
    }
    // assinaturas distintas entre si (8 sobreviventes para 14 linhas de partida)
    expect(new Set(rows.map(r => r.error_signature)).size).toBe(survivorIds.length)
    // mesmas categorias só não fundem quando o failureToken difere (104,108,109 vs grupos)
    expect(rows.find(r => r.id === 104)!.error_signature).not.toBe(rows.find(r => r.id === 103)!.error_signature)
    expect(rows.find(r => r.id === 108)!.error_signature).not.toBe(rows.find(r => r.id === 109)!.error_signature)

    // --- resolved_count = SUM do grupo; last_resolved_at = MAX do grupo ---
    expect(Number(rows.find(r => r.id === 103)!.resolved_count)).toBe(3)
    expect(new Date(rows.find(r => r.id === 103)!.last_resolved_at).getTime()).toBe(new Date('2026-12-07T08:00:00').getTime())
    expect(Number(rows.find(r => r.id === 107)!.resolved_count)).toBe(3)
    expect(Number(rows.find(r => r.id === 112)!.resolved_count)).toBe(2) // x9/x_9 fundiram
    expect(Number(rows.find(r => r.id === 114)!.resolved_count)).toBe(2) // tokens vazios fundiram
    // intocáveis: 110 canônica (4), singletons mantêm a própria contagem
    expect(Number(rows.find(r => r.id === 110)!.resolved_count)).toBe(4)
    expect(Number(rows.find(r => r.id === 104)!.resolved_count)).toBe(2)
    expect(Number(rows.find(r => r.id === 108)!.resolved_count)).toBe(1)

    // --- vínculos preservados: nenhuma application perdida, nenhuma para id removido ---
    const [apps] = await pool.query<Array<RowDataPacket & { solution_id: number; task_id: string }>>(
      'SELECT solution_id, task_id FROM motor_solution_applications ORDER BY task_id')
    expect(apps).toHaveLength(appsAntes)
    for (const r of removedIds) expect(apps.some(a => a.solution_id === r)).toBe(false)
    const porTarefa = new Map(apps.map(a => [a.task_id, a.solution_id]))
    expect(porTarefa.get('task-a-101')).toBe(103) // duplicada → vigente
    expect(porTarefa.get('task-a-102')).toBe(103)
    expect(porTarefa.get('task-b-105')).toBe(107)
    expect(porTarefa.get('task-d-113')).toBe(114)
    expect(porTarefa.get('task-c-110')).toBe(110) // intacta

    // --- backup obrigatório: toda linha mesclada e todo pré-estado alterado ---
    const [archDup] = await pool.query<Array<RowDataPacket & { solution_id: number }>>(
      `SELECT solution_id FROM motor_error_solutions_archive WHERE motivo = 'duplicada_consolidada' ORDER BY solution_id`)
    expect(archDup.map(r => r.solution_id)).toEqual(removedIds)
    const [archVig] = await pool.query<Array<RowDataPacket & { solution_id: number }>>(
      `SELECT solution_id FROM motor_error_solutions_archive WHERE motivo = 'vigente_atualizada' ORDER BY solution_id`)
    // vigentes tocadas: grupos consolidados (103,107,112,114) + canonicalizadas solitárias
    // (104,108,109); a canônica 110 NÃO aparece (não foi tocada).
    expect(archVig.map(r => r.solution_id)).toEqual([103, 104, 107, 108, 109, 112, 114])
    // conteúdo das duplicadas preservado no archive (prosa antiga + contagem + assinatura)
    const [arch102] = await pool.query<Array<RowDataPacket & { error_signature: string; error_summary: string; resolved_count: number }>>(
      `SELECT error_signature, error_summary, resolved_count FROM motor_error_solutions_archive
        WHERE solution_id = 102 AND motivo = 'duplicada_consolidada'`)
    expect(arch102).toHaveLength(1)
    expect(arch102[0].error_summary).toBe(FIXTURES.find(f => f.id === 102)!.errorSummary)
    expect(arch102[0].error_signature).not.toBe(esperadaPorId.get(102)) // era a assinatura antiga
    expect(Number(arch102[0].resolved_count)).toBe(1)
  }, 120_000)

  it('segunda execução é no-op total (idempotente) — snapshot byte a byte', async () => {
    const antes = await snapshot()
    await runMigration() // 2ª execução
    const depois = await snapshot()
    expect(depois).toEqual(antes)
    // e as contagens/canonicalização permanecem as mesmas da 1ª execução
    expect(depois.solutions).toHaveLength(8)
    expect(depois.archive).toHaveLength(antes.archive.length)
  }, 120_000)

  it('catálogo vazio de instalação nova: roda outra vez sem lançar e sem efeitos', async () => {
    await pool.query('DELETE FROM motor_solution_applications')
    await pool.query('DELETE FROM motor_error_solutions')
    await pool.query('DELETE FROM motor_error_solutions_archive')
    await expect(runMigration()).resolves.toBeUndefined()
    const [counts] = await pool.query<Array<RowDataPacket & { s: number; a: number; ar: number }>>(
      `SELECT (SELECT COUNT(*) FROM motor_error_solutions) s,
              (SELECT COUNT(*) FROM motor_solution_applications) a,
              (SELECT COUNT(*) FROM motor_error_solutions_archive) ar`)
    expect(Number(counts[0].s)).toBe(0)
    expect(Number(counts[0].a)).toBe(0)
    expect(Number(counts[0].ar)).toBe(0)
  }, 60_000)
})
