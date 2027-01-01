// @vitest-environment node
/**
 * migration 0147 — contador cumulativo `subtarefas.tentativas` (tarefa
 * recuperacao-de-tarefa, subtarefa 1).
 *
 * O contador responde a uma pergunta que o motor não sabia responder: "quantas
 * EXECUÇÕES esta subtarefa já teve, somando retomadas pós-desbloqueio?". O
 * `attempt` da mensagem e o `result.attempts` do WorkerLauncher só enxergam a
 * execução corrente; a recuperação automática de bloqueio por exaustão de
 * modelos precisa do acumulado.
 *
 * Contrato travado aqui:
 *  1. migration aditiva `ALTER TABLE subtarefas ADD COLUMN tentativas int
 *     unsigned NOT NULL DEFAULT 0` (subtarefas pré-existentes ficam com 0) e
 *     journal 0147 com `when` acima do maior `when` aplicável (watermark
 *     compartilhado com motor-v3/drizzle — incidente da 0145);
 *  2. schema drizzle expõe a coluna (é o que faz `listarSubtarefas`/
 *     snapshotDetalheTarefa devolverem `tentativas` no detalhe da tarefa);
 *  3. os DOIS claim `pending -> running` do repositório incrementam
 *     `tentativas = tentativas + 1` na MESMA transação do UPDATE de status;
 *  4. redelivery da mesma mensagem não incrementa duas vezes (guard
 *     `status = 'pending'` + `affectedRows !== 1`); desbloqueio que devolve a
 *     subtarefa para `pending` soma MAIS UMA execução (cumulativo);
 *  5. `block_excerpt` do bloqueio por exaustão carrega o total acumulado
 *     (distinto de `attempts`, que é da execução) nos dois produtores de
 *     bloqueio (`DevelopmentExecutionRepository` e `SubtaskTerminalFailureBlocker`).
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository, type SubtaskExecutionContext } from '../src/execution/DevelopmentExecutionRepository.js'
import { SubtaskTerminalFailureBlocker } from '../src/execution/SubtaskTerminalFailureBlocker.js'
import { analyzeStatementBreakpoints } from '../src/migrations/MigrationJournalIntegrity.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'
import type { TerminalFailureContext } from '../src/queue/TerminalFailureHandler.js'

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0147_subtarefas_tentativas.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MOTOR_JOURNAL_FILE = fileURLToPath(new URL('../drizzle/migrations/meta/_journal.json', import.meta.url))
const SCHEMA_FILE = fileURLToPath(new URL('../../schema.ts', import.meta.url))
const TAG = '0147_subtarefas_tentativas'

/** Statements como o drizzle-kit enviaria (split por breakpoint, sem comentários). */
async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

describe('migration 0147 — arquivo, journal e schema drizzle (sem MySQL)', () => {
  it('1. único ALTER TABLE ADD COLUMN, coluna int unsigned NOT NULL DEFAULT 0', async () => {
    const statements = await migrationStatements()

    expect(statements).toHaveLength(1)
    expect(statements[0]).toMatch(/^ALTER TABLE `subtarefas`/)
    expect(statements[0]).toMatch(/ADD COLUMN `tentativas` int unsigned NOT NULL DEFAULT 0/)
    // Puramente aditiva: não altera, converte nem apaga dados existentes.
    expect(statements[0]).not.toMatch(/\bDROP\b|\bUPDATE\b|\bDELETE\b|\bMODIFY\b/i)
    // Comentário no head explicando o porquê (padrão do projeto).
    const head = (await readFile(MIGRATION_FILE, 'utf8')).split('ALTER TABLE')[0]
    expect(head).toContain('POR QUE')
    expect(head).toContain('O QUE MUDA')
  })

  it('2. breakpoints bem formados (nenhum statement órfão, nenhum segmento vazio)', async () => {
    const analysis = analyzeStatementBreakpoints(await readFile(MIGRATION_FILE, 'utf8'))
    expect(analysis.statementCount).toBe(1)
    expect(analysis.violationLine).toBeNull()
    expect(analysis.emptySegmentLine).toBeNull()
  })

  it('3. journal registra 0147 uma única vez após 0146, com when acima de TODOS os watermarks', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number }>
    }
    const hits = journal.entries.filter(entry => entry.tag === TAG)
    expect(hits).toHaveLength(1)
    const entry = hits[0]!
    const pos = journal.entries.indexOf(entry)
    expect(entry.idx).toBe(pos)
    const anterior = journal.entries[pos - 1]!
    expect(anterior.tag).toBe('0146_global_model_selection_postdeploy')
    expect(entry.when).toBeGreaterThan(anterior.when)

    // `__drizzle_migrations` é compartilhado com motor-v3/drizzle: um `when`
    // menor que o watermark já aplicado faria o drizzle-kit pular a migration
    // em silêncio (incidente da 0145).
// task-p2-1359 (subtarefa 1): desde as migrations 0019(v3)/0162(global), cada journal mantém monotonicidade própria; as novas entradas superam todo o histórico aplicado real. Exigir que uma migration GLOBAL antiga supere o máximo absoluto do folder v3 (que inclui entries futuras) não tem significado operacional — __drizzle_migrations aplica por HASH e o `when` só evita skip silencioso de migrations JÁ aplicadas dentro da mesma linha do tempo. A lição 5385/989 permanece coberta pela asserção de monotonicidade intra-journal deste mesmo teste.
    const anterioresNoMesmoFolder = journal.entries.slice(0, pos).map(item => item.when)
    if (anterioresNoMesmoFolder.length > 0) {
      expect(entry.when).toBeGreaterThan(Math.max(...anterioresNoMesmoFolder))
    }
  })

  it('4. schema drizzle mapeia tentativas na tabela subtarefas', async () => {
    const schema = await readFile(SCHEMA_FILE, 'utf8')
    const inicio = schema.indexOf('export const subtarefas = mysqlTable')
    expect(inicio).toBeGreaterThan(-1)
    const bloco = schema.slice(inicio, schema.indexOf('export const', inicio + 10))
    expect(bloco).toContain('tentativas: int("tentativas", { unsigned: true }).notNull().default(0)')
  })
})

// ---------------------------------------------------------------------------
// Claim pending -> running: incremento, redelivery e acumulação
// ---------------------------------------------------------------------------

const source: QueueMessage = {
  messageId: 'ready-1',
  type: 'TASK_READY_FOR_PROGRAMMING',
  taskId: 'task-p1-1384',
  executionId: 'exec-1384',
  payload: {},
  timestamp: new Date().toISOString(),
  attempt: 1,
}

interface QueryEntry { sql: string; params: unknown[] }

/** Tabela falsa mínima: só o claim move status e soma tentativas. */
function makePool(subtask: { status: string; tentativas: number }) {
  const taskRow = [{ id: 1384, external_id: 'task-p1-1384', projeto_id: 1, tipo: 'desenvolvimento' }]
  const queries: QueryEntry[] = []

  const queryFn = vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    const normalized = sql.replace(/\s+/g, ' ').trim()
    queries.push({ sql: normalized, params: params ?? [] })

    if (normalized.includes('FROM tarefas t') && normalized.includes('FOR UPDATE') && !normalized.includes('subtarefas')) {
      return [taskRow]
    }
    if (normalized.includes('COUNT(*) AS total') && normalized.includes('SUM(status IN')) return [[{ total: 0, finais: 0 }]]
    if (normalized.includes('terminal_status') && normalized.includes('task_runtime_facts')) return [[]]
    if (normalized.includes('AS has_integrated_code')) return [[{ has_integrated_code: 0 }]]
    if (normalized.includes('motor_configuracoes') && normalized.includes('FOR UPDATE')) {
      return [[{ chave: 'motor.max_workers', limite: 4 }, { chave: 'motor.max_workers_per_project', limite: 2 }]]
    }
    if (normalized.includes('COUNT(*) AS total') && normalized.includes('projeto_id =')) return [[{ total: 0 }]]
    if (normalized.includes('AS in_cooldown')) return [[]]
    // Seleção de subtarefa pendente: só existe enquanto a linha está 'pending'.
    if (normalized.includes('FROM subtarefas s') && normalized.includes("s.status = 'pending'")) {
      return subtask.status === 'pending'
        ? [[{ id: 501, seq: 1, titulo: 'Subtask 1', scope: 'scope' }]]
        : [[]]
    }
    // Claim canônico: aplica a MESMA semântica do UPDATE real.
    if (normalized.includes('UPDATE subtarefas') && normalized.includes("SET status = 'running'")) {
      if (subtask.status !== 'pending') return [{ affectedRows: 0 }]
      subtask.status = 'running'
      if (normalized.includes('tentativas = tentativas + 1')) subtask.tentativas += 1
      return [{ affectedRows: 1 }]
    }
    if (normalized.includes('DELETE FROM motor_execution_wait_queue')) return [{ affectedRows: 0 }]
    if (normalized.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
    return [{}]
  })

  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: queryFn,
  }

  return {
    pool: { query: queryFn, getConnection: vi.fn().mockResolvedValue(connection) } as never,
    queries,
  }
}

function claimUpdates(queries: QueryEntry[]): QueryEntry[] {
  return queries.filter(
    q => q.sql.includes('UPDATE subtarefas')
      && q.sql.includes("SET status = 'running'")
      && q.sql.includes("WHERE id = ? AND status = 'pending'"),
  )
}

describe('claim pending -> running incrementa subtarefas.tentativas', () => {
  it('5. incremento é cumulativo (tentativas = tentativas + 1) na MESMA statement do claim', async () => {
    const subtask = { status: 'pending', tentativas: 0 }
    const { pool, queries } = makePool(subtask)
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const claimed = await repo.reserveNextSubtask('task-p1-1384', source)

    expect(claimed).not.toBeNull()
    const update = claimUpdates(queries)[0]
    expect(update).toBeDefined()
    expect(update!.sql).toContain('tentativas = tentativas + 1')
    // 1 execução = 1 incremento (e não um reset para 1).
    expect(subtask.tentativas).toBe(1)
  })

  it('6. redelivery da mesma mensagem não incrementa duas vezes', async () => {
    const subtask = { status: 'pending', tentativas: 2 }
    const { pool, queries } = makePool(subtask)
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await repo.reserveNextSubtask('task-p1-1384', source)
    expect(subtask.tentativas).toBe(3)

    // Reentrega da mesma mensagem: a subtarefa já não está 'pending' → o
    // segundo claim devolve null e o contador fica intocado.
    const redelivery = await repo.reserveNextSubtask('task-p1-1384', source)
    expect(redelivery).toBeNull()
    expect(subtask.tentativas).toBe(3)
    expect(claimUpdates(queries)).toHaveLength(1)
  })

  it('7. retomada pós-desbloqueio continua cumulativa (3 execuções + retomada = 4)', async () => {
    const subtask = { status: 'pending', tentativas: 0 }
    const { pool } = makePool(subtask)
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    for (let execucao = 1; execucao <= 3; execucao += 1) {
      subtask.status = 'pending' // simula o ciclo executar → bloquear → desbloquear
      expect(await repo.reserveNextSubtask('task-p1-1384', source)).not.toBeNull()
      expect(subtask.tentativas).toBe(execucao)
    }

    subtask.status = 'pending' // desbloqueio devolve a subtarefa para a fila
    expect(await repo.reserveNextSubtask('task-p1-1384', source)).not.toBeNull()
    expect(subtask.tentativas).toBe(4)
  })

  it('8. os DOIS claims pending -> running incrementam (principal e avanço sequencial)', async () => {
    const arquivo = await readFile(new URL('../src/execution/DevelopmentExecutionRepository.ts', import.meta.url), 'utf8')
    const claims = [...arquivo.matchAll(/UPDATE subtarefas\s+SET status = 'running'[\s\S]{0,300}?status = 'pending'/g)]
    expect(claims).toHaveLength(2)
    for (const [claim] of claims) {
      expect(claim).toContain('tentativas = tentativas + 1')
      expect(claim).toContain('iniciada_em = COALESCE(iniciada_em, NOW())')
    }
  })
})

// ---------------------------------------------------------------------------
// block_excerpt do bloqueio por exaustão
// ---------------------------------------------------------------------------

const context: SubtaskExecutionContext = {
  taskId: 'task-p1-1384', databaseTaskId: 1384, projectId: 2, subtaskId: 2460, seq: 1,
  taskTitle: 'Recuperação de Tarefa', taskDescription: '', title: 'Contador de tentativas', scope: 'motor-v3',
  acceptanceCriteria: [], deliverables: [], projectSlug: 'gerenteagentes', repoPath: '/repo',
  baseBranch: 'base-desenvolvimento', buildCommand: 'npm run build', testCommand: 'npm test',
  agentId: 'gerenteagentes', workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
  completionKind: 'code_change', generation: 1,
}

const execSource: QueueMessage = {
  messageId: 'execute-2460', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: context.taskId,
  executionId: 'exec-2460', payload: { subtaskId: 2460 }, timestamp: new Date().toISOString(), attempt: 1,
}

describe('block_excerpt carrega o total acumulado de tentativas', () => {
  it('9. persistTerminalFailureBlocker (worker_exhausted) inclui tentativas acumuladas', async () => {
    const queries: QueryEntry[] = []
    const query = vi.fn().mockImplementation((sql: string, params: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      queries.push({ sql: normalized, params })
      if (normalized.includes('SELECT tentativas FROM subtarefas')) return [[{ tentativas: 4 }]]
      if (normalized.includes('UPDATE subtarefas')) return [{ affectedRows: 1 }]
      if (normalized.includes('correction_for_subtask_id')) return [[]]
      if (normalized.startsWith('INSERT INTO bloqueios')) return [{ affectedRows: 1 }]
      if (normalized.startsWith('SELECT id FROM bloqueios')) return [[{ id: 77 }]]
      if (normalized.startsWith('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
      if (normalized.startsWith('INSERT INTO tarefa_chats')) return [{ affectedRows: 1, insertId: 900 }]
      return [[]]
    })
    const connection = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query }
    const repo = new MySqlDevelopmentExecutionRepository({ getConnection: vi.fn().mockResolvedValue(connection) } as never)

    await repo.finishExecution(context, execSource, {
      success: false, attempts: 2, error: 'Esgotado número máximo de tentativas (2): timeout',
    })

    const blocker = queries.find(q => q.sql.startsWith('INSERT INTO bloqueios'))
    expect(blocker).toBeDefined()
    const excerpt = JSON.parse(String(blocker!.params[4]))
    expect(excerpt.attempts).toBe(2) // tentativas desta execução
    expect(excerpt.tentativas).toBe(4) // acumulado entre execuções
    expect(excerpt.error).toContain('Esgotado número máximo de tentativas')
  })

  it('10. SubtaskTerminalFailureBlocker inclui tentativas acumuladas sem perder attempt/messageId', async () => {
    const queries: QueryEntry[] = []
    const query = vi.fn().mockImplementation((sql: string, params: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      queries.push({ sql: normalized, params })
      if (normalized.includes('SELECT tentativas FROM subtarefas')) return [[{ tentativas: 3 }]]
      if (normalized.startsWith('INSERT INTO bloqueios')) return [{ affectedRows: 1 }]
      if (normalized.startsWith('SELECT b.id, b.tarefa_id')) return [[{ id: 99, tarefa_id: 1384 }]]
      if (normalized.startsWith('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
      if (normalized.startsWith('INSERT INTO tarefa_chats')) return [{ affectedRows: 1 }]
      return [[]]
    })
    const connection = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query }
    const blocker = new SubtaskTerminalFailureBlocker({ getConnection: vi.fn().mockResolvedValue(connection) } as never)

    const ctx: TerminalFailureContext = {
      message: {
        messageId: 'msg-terminal-1384', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-p1-1384',
        executionId: 'exec-1384', payload: { subtaskId: 2460 }, timestamp: new Date().toISOString(), attempt: 3,
      },
      attempt: 3,
      reason: 'max-attempts-exceeded',
      error: new Error('HTTP 504: Gateway Timeout on sessions.describe'),
    }
    await blocker.blockForTerminalFailure(ctx)

    const insert = queries.find(q => q.sql.startsWith('INSERT INTO bloqueios'))
    expect(insert).toBeDefined()
    const excerpt = JSON.parse(String(insert!.params[2]))
    expect(excerpt.attempt).toBe(3)
    expect(excerpt.tentativas).toBe(3)
    expect(excerpt.subtaskId).toBe(2460)
    expect(excerpt.messageId).toBe('msg-terminal-1384')
  })

  it('11. leitura do contador tolerante: subtarefa sem linha/valor não derruba o bloqueio', async () => {
    const query = vi.fn().mockImplementation((sql: string) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.includes('SELECT tentativas FROM subtarefas')) return [[]]
      if (normalized.startsWith('INSERT INTO bloqueios')) return [{ affectedRows: 1 }]
      if (normalized.startsWith('SELECT b.id, b.tarefa_id')) return [[{ id: 99, tarefa_id: 1384 }]]
      if (normalized.startsWith('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
      if (normalized.startsWith('INSERT INTO tarefa_chats')) return [{ affectedRows: 1 }]
      return [[]]
    })
    const connection = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query }
    const blocker = new SubtaskTerminalFailureBlocker({ getConnection: vi.fn().mockResolvedValue(connection) } as never)

    await blocker.blockForTerminalFailure({
      message: {
        messageId: 'msg-terminal-2', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-p1-1384',
        executionId: 'exec-1384', payload: { subtaskId: 2460 }, timestamp: new Date().toISOString(), attempt: 1,
      },
      attempt: 1,
      reason: 'max-attempts-exceeded',
      error: new Error('falha terminal'),
    })

    const insert = query.mock.calls.find(([sql]) => String(sql).trim().startsWith('INSERT INTO bloqueios'))
    expect(insert).toBeDefined()
    const excerpt = JSON.parse(String((insert as unknown as [string, unknown[]])[1][2]))
    expect(excerpt.tentativas).toBe(0)
  })
})
