// @vitest-environment node
// ---------------------------------------------------------------------------
// T8/ST4 — smoke de aceite ponta a ponta do wiring da revisão do analista
// (docs/REVISAO-ANALISTA-SUBTAREFAS.md §3/§5/§6, D3).
//
// Diferença para os testes anteriores da mesma feature:
//  - review-wiring.test.ts / review-wiring-audit.test.ts exercitam a FÁBRICA
//    do callback com runner/audit fakes (unidades);
//  - review-runner-integration.test.ts exercita o runner com pool/console
//    fakes (T6);
//  - ESTE arquivo dirige o `SubtaskExecutionConsumer.handle()` REAL com o
//    wiring real (gate → callback → runner real T6 → git diff real em worktree
//    temporário → persistência + auditoria nos 3 destinos com ports REAIS:
//    MySqlOperationLogger, MySqlTaskEventRecorder e TaskChatHumanNotifier sobre
//    o pool fake) e um worker-capture que reproduz o contrato exato de chamada
//    do WorkerLauncher (10º argumento `runAnalystReview`,
//    `AnalystReviewRequest`/`PrimitiveContext`). O pool fake captura TODO o
//    SQL (query + execute); o consoleApi fake entrega o contrato V1.
//
// Rotas de aceite (especificação da subtarefa 1954):
//  1. subtarefa COM código (code_change, diff no worktree) → revisão roda,
//     linha em `motor_subtask_reviews` (veredito real) + materialKind='diff'
//     na trilha + chat (`tarefa_chats`) + feed (`tarefa_eventos`) +
//     `motor_operation_log` com operationId PRÓPRIO;
//  2. subtarefa SEM código (external_operation, ::DONE:: com evidência) →
//     revisão roda sobre o RELATÓRIO do DEV (materialKind='relatorio') e os
//     3 destinos são gravados (fumaça D3);
//  3. gate global desligado → paridade byte a byte: `executeTask` recebe os
//     mesmos argumentos de sempre (8 base + completionKind quando não-nulo;
//     SEM o 10º de revisão), NENHUM INSERT/registro de revisão novo (a única
//     interação nova com o banco é a leitura da flag, fail-safe — inclusive
//     quando a leitura lança);
//  4. reprovação com `MOTOR_REVIEW_REJECTION_ENABLED` desligada → subtarefa
//     segue (launcher recebe `unavailable` mapeado) e o veredito REAL
//     ('reprovado') fica persistido na tabela e nos 3 destinos (rollback sem
//     deploy).
// ---------------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import { MySqlTaskEventRecorder } from '../src/coordinator/TaskEventRecorder.js'
import { TaskChatHumanNotifier } from '../src/monitor/HumanNotifier.js'
import { REVIEW_ENABLED_FLAG_KEY } from '../src/review/reviewFlags.js'
import {
  REVIEW_AUDIT_FEED_EVENT,
  REVIEW_AUDIT_MESSAGE_TYPE,
  REVIEW_AUDIT_PRIMITIVE_CODE,
  REVIEW_REJECTION_DISABLED_ERROR,
  REVIEW_REJECTION_DISABLED_WARNING,
  reviewChatMarker,
} from '../src/review/reviewWiring.js'
import { MOTOR_REVIEW_REJECTION_ENABLED_FLAG } from '../src/review/review-event-emitter.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'
import type {
  AnalystReviewCallback,
  AnalystReviewRequest,
  AnalystReviewResult,
  WorkerResult,
} from '../src/worker-launcher/WorkerLauncher.js'
import type { ReviewConsoleApi, ReviewConsoleSession, ReviewConsoleSessionStatus } from '../src/review/SubtaskReviewRunner.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SUBTASK_ID = 1954
const DATABASE_TASK_ID = 1213
const TASK_ID = 'task-p2-1213'
const EXECUTION_ID = 'exec-smoke-1954'
const ANALYST_AGENT_ID = 'agente-analista'

const message: QueueMessage = {
  messageId: 'execute-smoke-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: TASK_ID,
  executionId: EXECUTION_ID, payload: { subtaskId: SUBTASK_ID, seq: 1 },
  timestamp: new Date().toISOString(), correlationId: 'corr-smoke-1', causationId: 'ready-1', attempt: 1,
}

/** Contexto de execução base (campos exigidos por `validateContext` + T8). */
function executionContext(overrides: Record<string, unknown> = {}) {
  return {
    taskId: TASK_ID, databaseTaskId: DATABASE_TASK_ID, projectId: 1, subtaskId: SUBTASK_ID, seq: 1,
    taskTitle: 'Smoke da revisão', taskDescription: 'Wiring T8', title: 'Subtarefa smoke', scope: 'motor-v3',
    acceptanceCriteria: ['Alpha funciona', 'Beta cobre delta'], deliverables: ['Código alterado'],
    projectSlug: 'biblioteca-global', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
    buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'dev-agent',
    analystAgentId: ANALYST_AGENT_ID, completionKind: 'code_change',
    workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
    ...overrides,
  }
}

/** Resposta no contrato V1 (parser T2) — mesmo helper dos testes do runner. */
function reviewResponse(params: {
  verdict?: string
  confidence: number
  resumo?: string
  blocks?: Array<{ criterio: string; evidencia?: string }>
  motivos?: string[]
  orientacoes?: string
}): string {
  const lines: string[] = [
    `VEREDITO: ${params.verdict ?? 'aprovado'}`,
    `CONFIANÇA: ${params.confidence}`,
    `RESUMO: ${params.resumo ?? 'Material pequeno, legível e verificável.'}`,
  ]
  if (params.motivos?.length) lines.push('MOTIVOS:', ...params.motivos.map(m => `- ${m}`))
  if (params.orientacoes) lines.push(`ORIENTACOES_PARA_O_DEV: ${params.orientacoes}`)
  for (const block of params.blocks ?? []) {
    lines.push('PERGUNTA_POR_CRITERIO:', `CRITERIO: ${block.criterio}`)
    if (block.evidencia) lines.push(`EVIDENCIA: ${block.evidencia}`)
  }
  lines.push('JUSTIFICATIVA_DA_CONFIANCA: faixa alta, critérios verificados com citações.')
  return lines.join('\n')
}

const CRITERIOS_DIFF = ['Alpha funciona', 'Beta cobre delta'] as const
const BLOCS_DIFF_VALIDOS = [
  { criterio: 'Alpha funciona', evidencia: 'src/a.ts:2 — "alpha beta gamma"' },
  { criterio: 'Beta cobre delta', evidencia: 'src/a.ts:3 — "delta epsilon"' },
]

const RELATORIO_DEV = 'Operação externa executada no host. Evidência: deploy aplicado com sucesso no container green-api (health 200). ::DONE::'
const CRITERIO_RELATORIO = 'Deploy aplicado com evidência'

// ---------------------------------------------------------------------------
// Pool fake mysql2 — captura TODO o SQL (query + execute), flags por chave
// ---------------------------------------------------------------------------

interface SqlCall { sql: string; params: readonly unknown[] }

function makeDb(flags: Record<string, string>, options: { flagQueryError?: Error } = {}) {
  const calls: SqlCall[] = []
  const handle = async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    if (sql.includes('motor_configuracoes')) {
      if (options.flagQueryError) throw options.flagQueryError
      const key = String(params[0] ?? '')
      const valor = flags[key]
      return [valor === undefined ? [] : [{ valor }], []]
    }
    if (sql.includes('project_model_selection')) {
      return [[{ model: 'modelo-rev-a' }], []]
    }
    if (sql.includes('SELECT id FROM tarefas')) {
      return [[{ id: DATABASE_TASK_ID }], []]
    }
    if (sql.trimStart().toUpperCase().startsWith('UPDATE')) {
      return [{ affectedRows: 1 }, []]
    }
    return [{ affectedRows: 1, insertId: 1 }, []]
  }
  const query = vi.fn(handle)
  const execute = vi.fn(handle)
  return { query, execute, calls }
}

type DbFake = ReturnType<typeof makeDb>

const COLUMN_LIST_RE = /\(([^)]*)\)\s*VALUES/i

/** Monta `{ coluna: valor }` a partir do INSERT e dos params capturados. */
function insertRow(call: SqlCall): Record<string, unknown> {
  const match = COLUMN_LIST_RE.exec(call.sql)
  expect(match, 'INSERT deveria ter lista de colunas antes de VALUES').not.toBeNull()
  const columns = match![1]!.split(',').map(column => column.trim())
  const row: Record<string, unknown> = {}
  columns.forEach((column, index) => {
    if (index < call.params.length) row[column] = call.params[index]
  })
  return row
}

const callsFor = (db: DbFake, needle: string) => db.calls.filter(call => call.sql.includes(needle))
const reviewInserts = (db: DbFake) => callsFor(db, 'INSERT INTO motor_subtask_reviews')
const reviewLogEntries = (db: DbFake) => callsFor(db, 'motor_operation_log')
  .filter(call => call.params[15] === REVIEW_AUDIT_PRIMITIVE_CODE)
const pipelineLogEntries = (db: DbFake) => callsFor(db, 'motor_operation_log')
  .filter(call => call.params[15] !== REVIEW_AUDIT_PRIMITIVE_CODE)
const reviewFeedEvents = (db: DbFake) => callsFor(db, 'INSERT INTO tarefa_eventos')
  .filter(call => call.params[0] === REVIEW_AUDIT_FEED_EVENT)
const chatInserts = (db: DbFake) => callsFor(db, 'INSERT INTO tarefa_chats')

// ---------------------------------------------------------------------------
// Console fake (contrato V1 do runner) — respostas por índice de poll
// ---------------------------------------------------------------------------

function makeReviewConsole(responses: string[]) {
  let statusCall = 0
  let sessionCall = 0
  const sent: string[] = []
  const createSession = vi.fn(async (input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<ReviewConsoleSession> => {
    sessionCall++
    return { sessionId: `rev-sess-${sessionCall}`, sessionKey: input.key, agentId: input.agentId }
  })
  const sendMessage = vi.fn(async (input: { session: ReviewConsoleSession; message: string }) => {
    sent.push(input.message)
  })
  const getSessionStatus = vi.fn(async (): Promise<ReviewConsoleSessionStatus> => {
    const text = responses[statusCall++]
    if (text === undefined) throw new Error('console fake sem resposta para o poll')
    return { isComplete: true, lastResponse: text }
  })
  const consoleApi: ReviewConsoleApi = { createSession, sendMessage, getSessionStatus }
  return { consoleApi, createSession, sendMessage, getSessionStatus, sent }
}

// ---------------------------------------------------------------------------
// Worker-capture — reproduz o contrato de chamada do WorkerLauncher:
// captura os argumentos de `executeTask` e, havendo 10º argumento (callback
// de revisão), invoca-o com o `AnalystReviewRequest` da rota simulada.
// ---------------------------------------------------------------------------

function makeWorkerCapture(route: {
  request?: AnalystReviewRequest
  result?: Partial<WorkerResult>
}) {
  const captured: { args: unknown[]; reviewResult?: AnalystReviewResult }[] = []
  const executeTask = vi.fn(async (...args: unknown[]): Promise<WorkerResult> => {
    const entry: { args: unknown[]; reviewResult?: AnalystReviewResult } = { args }
    captured.push(entry)
    const callback = args[9] as AnalystReviewCallback | undefined
    if (callback && route.request) {
      entry.reviewResult = await callback(route.request, args[0] as never)
    }
    const base: WorkerResult = {
      success: true,
      response: route.request?.devResponse ?? 'Feito ::DONE::',
      attempts: 1,
      ...(entry.reviewResult
        ? {
            review: {
              verdict: entry.reviewResult.verdict,
              rounds: route.request?.round ?? 1,
              ...(entry.reviewResult.confidenceEffective !== undefined ? { confidenceEffective: entry.reviewResult.confidenceEffective } : {}),
              ...(entry.reviewResult.error ? { error: entry.reviewResult.error } : {}),
            },
          }
        : {}),
      ...route.result,
    }
    return base
  })
  return { executeTask, captured }
}

// ---------------------------------------------------------------------------
// Repository fake + worktree git REAL (diff de verdade para a rota 1/4)
// ---------------------------------------------------------------------------

function makeRepository(context: Record<string, unknown>) {
  return {
    getExecutionContext: vi.fn().mockResolvedValue(context),
    getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-dev']),
    recordModelFailure: vi.fn().mockResolvedValue(undefined),
    recordWorkspace: vi.fn().mockResolvedValue(undefined),
    finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-1', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    completeNoCodeExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'no-code-completed-1', type: 'SUBTASK_NO_CODE_COMPLETED' }),
    closeDevelopmentSession: vi.fn().mockResolvedValue(undefined),
  }
}

const tempDirs: string[] = []

/** Worktree git real: base commitada + alteração NÃO commitada (git diff). */
async function makeGitWorktree(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'review-smoke-wt-'))
  tempDirs.push(dir)
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'smoke@test.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Smoke Test'], { cwd: dir })
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src', 'a.ts'), 'linha antiga\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base'], { cwd: dir })
  await writeFile(join(dir, 'src', 'a.ts'), 'linha antiga\nalpha beta gamma\ndelta epsilon\n')
  return dir
}

function makeConsumer(deps: {
  repository: ReturnType<typeof makeRepository>
  worker: ReturnType<typeof makeWorkerCapture>
  db: DbFake
  consoleApi: ReviewConsoleApi
  worktreePath: string
}) {
  const worktrees = {
    prepare: vi.fn().mockResolvedValue({ path: deps.worktreePath, branch: 'motor-v3/task-p2-1213/1954/a1', baseCommit: 'abc123' }),
  }
  const operationLogger = new MySqlOperationLogger(deps.db as never)
  const taskEvents = new MySqlTaskEventRecorder(deps.db as never)
  const humanNotifier = new TaskChatHumanNotifier(deps.db as never)
  const consumer = new SubtaskExecutionConsumer(
    deps.repository as never,
    worktrees as never,
    deps.worker as never,
    deps.consoleApi as never,
    deps.db as never,
    operationLogger,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    taskEvents,
    humanNotifier,
  )
  return { consumer, worktrees }
}

/** Flags padrão: gate global ligado, rejeição ligada, demais pontos desligados. */
const defaultFlags = (): Record<string, string> => ({
  [REVIEW_ENABLED_FLAG_KEY]: '1',
  [MOTOR_REVIEW_REJECTION_ENABLED_FLAG]: '1',
  MOTOR_REVIEW_SECOND_OPINION_ENABLED: '0',
  MOTOR_REVIEW_ENABLED: '0',
  MOTOR_REVIEW_OUTCOMES_ENABLED: '0',
})

beforeEach(() => {
  // Runner real construído pelo consumer sem config explícita: poll/timeout
  // vêm do ambiente (mesmos knobs de produção), acelerados para o teste.
  process.env.MOTOR_REVIEW_POLL_INTERVAL_MS = '1'
  process.env.MOTOR_REVIEW_TIMEOUT_MS = '10000'
})

afterEach(async () => {
  delete process.env.MOTOR_REVIEW_POLL_INTERVAL_MS
  delete process.env.MOTOR_REVIEW_TIMEOUT_MS
  delete process.env.MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE
  delete process.env.MOTOR_REVIEW_ATTEMPTS_PER_MODEL
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Rota 1 — subtarefa COM código: diff real, revisão aprovada, 3 destinos
// ---------------------------------------------------------------------------

describe('T8/ST4 smoke — subtarefa COM código (code_change, diff no worktree)', () => {
  it('revisão roda via 10º argumento; INSERT em motor_subtask_reviews + chat + feed + operation log', async () => {
    const worktreePath = await makeGitWorktree()
    const context = executionContext({ repoPath: worktreePath, acceptanceCriteria: [...CRITERIOS_DIFF] })
    const repository = makeRepository(context)
    const db = makeDb(defaultFlags())
    const { consoleApi, createSession, sent } = makeReviewConsole([
      reviewResponse({ verdict: 'aprovado', confidence: 92, blocks: BLOCS_DIFF_VALIDOS }),
    ])
    const worker = makeWorkerCapture({
      request: { round: 1, devResponse: 'Implementei e validei ::DONE::', hasChanges: true, materialKind: 'diff' },
    })
    const { consumer } = makeConsumer({ repository, worker, db, consoleApi, worktreePath })

    await consumer.handle(message)

    // Wiring: callback injetado como 10º argumento, completionKind como 9º.
    expect(worker.executeTask).toHaveBeenCalledTimes(1)
    const args = worker.captured[0]!.args
    expect(args).toHaveLength(10)
    expect(args[8]).toBe('code_change')
    expect(typeof args[9]).toBe('function')
    expect(worker.captured[0]!.reviewResult?.verdict).toBe('aprovado')

    // O prompt da revisão levou o diff REAL do worktree + critérios da subtarefa.
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(sent[0]).toContain('alpha beta gamma')
    expect(sent[0]).toContain('Alpha funciona')

    // (tabela) 1 linha por opinião, veredito real + files_changed do diff.
    const inserts = reviewInserts(db)
    expect(inserts).toHaveLength(1)
    const row = insertRow(inserts[0]!)
    expect(row).toMatchObject({
      subtarefa_id: SUBTASK_ID,
      execution_id: EXECUTION_ID,
      round: 1,
      opinion_index: 1,
      verdict: 'aprovado',
      effective_verdict: 'aprovado',
    })
    expect(JSON.parse(String(row.files_changed))).toContain('src/a.ts')

    // Sessão revisora registrada com o agente ANALISTA (nunca o DEV).
    const sessionUpserts = callsFor(db, 'INSERT INTO motor_agent_sessions')
    expect(sessionUpserts).toHaveLength(1)
    expect(sessionUpserts[0]!.params[1]).toBe(ANALYST_AGENT_ID)
    const sessionClose = callsFor(db, 'UPDATE motor_agent_sessions')
    expect(sessionClose).toHaveLength(1)
    expect(sessionClose[0]!.params[1]).toBe('review_approved')

    // (a) motor_operation_log — operationId PRÓPRIO, distinto do pipeline.
    const reviewLogs = reviewLogEntries(db)
    expect(reviewLogs).toHaveLength(1)
    const reviewLog = reviewLogs[0]!
    expect(reviewLog.params[5]).toBe(REVIEW_AUDIT_MESSAGE_TYPE)
    expect(reviewLog.params[15]).toBe(REVIEW_AUDIT_PRIMITIVE_CODE)
    const pipelineOperationIds = new Set(pipelineLogEntries(db).map(call => call.params[0]))
    expect(pipelineOperationIds.size).toBeGreaterThan(0)
    expect(pipelineOperationIds.has(reviewLog.params[0])).toBe(false)
    const logResult = JSON.parse(String(reviewLog.params[17])) as Record<string, unknown>
    expect(logResult).toMatchObject({ subtaskId: SUBTASK_ID, round: 1, verdict: 'aprovado', materialKind: 'diff' })

    // (b) tarefa_eventos — feed subtask_review_recorded com materialKind diff.
    const feed = reviewFeedEvents(db)
    expect(feed).toHaveLength(1)
    const feedPayload = JSON.parse(String(feed[0]!.params[2])) as Record<string, unknown>
    expect(feedPayload).toMatchObject({ subtaskId: SUBTASK_ID, round: 1, verdict: 'aprovado', materialKind: 'diff' })

    // (c) tarefa_chats — resumo legível com marcador estável da rodada.
    const chats = chatInserts(db)
    expect(chats).toHaveLength(1)
    const chatText = String(chats[0]!.params[1])
    expect(chatText).toContain(reviewChatMarker(SUBTASK_ID, 1))
    expect(chatText).toContain('**Veredito:** aprovado')
    expect(chatText).toContain('diff do worktree')

    // A subtarefa conclui normalmente com o resumo da revisão no resultado.
    expect(repository.finishExecution).toHaveBeenCalledWith(
      context, message, expect.objectContaining({ success: true, review: expect.objectContaining({ verdict: 'aprovado' }) }),
    )
  })
})

// ---------------------------------------------------------------------------
// Rota 2 — subtarefa SEM código (external_operation): revisão do RELATÓRIO (D3)
// ---------------------------------------------------------------------------

describe('T8/ST4 smoke — subtarefa SEM código (external_operation, D3)', () => {
  it('revisão roda sobre o relatório do DEV (materialKind=relatorio) e grava os 3 destinos', async () => {
    const worktreePath = await mkdtemp(join(tmpdir(), 'review-smoke-nocode-'))
    tempDirs.push(worktreePath)
    const context = executionContext({
      repoPath: worktreePath,
      completionKind: 'external_operation',
      acceptanceCriteria: [CRITERIO_RELATORIO],
    })
    const repository = makeRepository(context)
    const db = makeDb(defaultFlags())
    const { consoleApi, sent } = makeReviewConsole([
      reviewResponse({
        verdict: 'aprovado',
        confidence: 92,
        resumo: 'Evidência da operação externa presente no relatório.',
        blocks: [{ criterio: CRITERIO_RELATORIO, evidencia: '"deploy aplicado com sucesso"' }],
      }),
    ])
    const worker = makeWorkerCapture({
      request: {
        round: 1, devResponse: RELATORIO_DEV, hasChanges: false,
        materialKind: 'relatorio', noChangesDeclared: true,
      },
      result: { noChangesNeeded: true },
    })
    const { consumer } = makeConsumer({ repository, worker, db, consoleApi, worktreePath })

    await consumer.handle(message)

    // noCode=true (6º arg) + completionKind (9º) + callback (10º) — D3:
    // revisão INDEPENDENTE de noCode.
    const args = worker.captured[0]!.args
    expect(args).toHaveLength(10)
    expect(args[5]).toBe(true)
    expect(args[8]).toBe('external_operation')
    expect(worker.captured[0]!.reviewResult?.verdict).toBe('aprovado')

    // O material revisado foi o RELATÓRIO (não houve git diff).
    expect(sent[0]).toContain('deploy aplicado com sucesso')
    expect(sent[0]).toContain(CRITERIO_RELATORIO)

    // Tabela: veredito real; sem files_changed (relatório não tem diff).
    const inserts = reviewInserts(db)
    expect(inserts).toHaveLength(1)
    const row = insertRow(inserts[0]!)
    expect(row).toMatchObject({ verdict: 'aprovado', effective_verdict: 'aprovado', subtarefa_id: SUBTASK_ID })
    expect(JSON.parse(String(row.files_changed))).toEqual([])

    // 3 destinos com materialKind='relatorio'.
    const reviewLogs = reviewLogEntries(db)
    expect(reviewLogs).toHaveLength(1)
    expect(JSON.parse(String(reviewLogs[0]!.params[17]))).toMatchObject({ verdict: 'aprovado', materialKind: 'relatorio' })
    const feed = reviewFeedEvents(db)
    expect(feed).toHaveLength(1)
    expect(JSON.parse(String(feed[0]!.params[2]))).toMatchObject({ verdict: 'aprovado', materialKind: 'relatorio' })
    const chats = chatInserts(db)
    expect(chats).toHaveLength(1)
    expect(String(chats[0]!.params[1])).toContain('relatório do DEV')
    expect(String(chats[0]!.params[1])).toContain(reviewChatMarker(SUBTASK_ID, 1))

    // Caminho no-code preservado: completeNoCodeExecution (não finishExecution).
    expect(repository.completeNoCodeExecution).toHaveBeenCalledWith(context, message, RELATORIO_DEV, false)
    expect(repository.finishExecution).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Rota extra — legado completion_kind null com gate ligado: o callback é o
// 10º argumento (9º = null explícito), nunca deslocado para a posição do
// completionKind. Limitação documentada: legado só é revisado com gate ligado.
// ---------------------------------------------------------------------------

describe('T8/ST4 smoke — legado completion_kind null com gate ligado', () => {
  it('callback permanece no 10º argumento (9º = null); revisão roda e persiste', async () => {
    const worktreePath = await makeGitWorktree()
    const context = executionContext({ repoPath: worktreePath, completionKind: null, acceptanceCriteria: [...CRITERIOS_DIFF] })
    const repository = makeRepository(context)
    const db = makeDb(defaultFlags())
    const { consoleApi } = makeReviewConsole([
      reviewResponse({ verdict: 'aprovado', confidence: 92, blocks: BLOCS_DIFF_VALIDOS }),
    ])
    const worker = makeWorkerCapture({
      request: { round: 1, devResponse: 'Implementei ::DONE::', hasChanges: true, materialKind: 'diff' },
    })
    const { consumer } = makeConsumer({ repository, worker, db, consoleApi, worktreePath })

    await consumer.handle(message)

    const args = worker.captured[0]!.args
    expect(args).toHaveLength(10)
    expect(args[7]).toBe(true) // allowLegacyNoCodeEvidence (completionKind === null)
    expect(args[8]).toBeNull() // completionKind explícito — callback não desloca
    expect(typeof args[9]).toBe('function')
    expect(worker.captured[0]!.reviewResult?.verdict).toBe('aprovado')
    expect(reviewInserts(db)).toHaveLength(1)
    expect(reviewLogEntries(db)).toHaveLength(1)
    expect(reviewFeedEvents(db)).toHaveLength(1)
    expect(chatInserts(db)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Rota 3 — gate global desligado: paridade byte a byte com o fluxo atual
// ---------------------------------------------------------------------------

describe('T8/ST4 smoke — gate MOTOR_SUBTASK_REVIEW_ENABLED desligado (paridade)', () => {
  it('executeTask recebe os argumentos de sempre (sem 10º); nenhum INSERT/registro de revisão', async () => {
    const worktreePath = await makeGitWorktree()
    const context = executionContext({ repoPath: worktreePath })
    const repository = makeRepository(context)
    const flags = defaultFlags()
    flags[REVIEW_ENABLED_FLAG_KEY] = '0'
    const db = makeDb(flags)
    const { consoleApi, createSession } = makeReviewConsole([])
    const worker = makeWorkerCapture({
      request: { round: 1, devResponse: 'Feito ::DONE::', hasChanges: true, materialKind: 'diff' },
    })
    const { consumer } = makeConsumer({ repository, worker, db, consoleApi, worktreePath })

    await consumer.handle(message)

    // Paridade: mesma call de sempre — 8 argumentos base + completionKind (9º,
    // já existente no fluxo atual para completion_kind não-nulo); SEM o 10º
    // argumento de revisão.
    expect(worker.executeTask).toHaveBeenCalledTimes(1)
    expect(worker.captured[0]!.args).toHaveLength(9)
    expect(worker.executeTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK_ID, subtaskId: SUBTASK_ID, worktreePath }),
      expect.objectContaining({ header: expect.stringContaining(`Workspace autorizado: ${worktreePath}`), context: null }),
      ['modelo-dev'], expect.any(Function), undefined, false, expect.any(Number), false,
      'code_change',
    )
    expect(worker.captured[0]!.reviewResult).toBeUndefined()

    // Nenhuma sessão revisora, nenhum registro novo nos 3 destinos/tabela.
    expect(createSession).not.toHaveBeenCalled()
    expect(reviewInserts(db)).toHaveLength(0)
    expect(callsFor(db, 'INSERT INTO motor_agent_sessions')).toHaveLength(0)
    expect(reviewLogEntries(db)).toHaveLength(0)
    expect(reviewFeedEvents(db)).toHaveLength(0)
    expect(chatInserts(db)).toHaveLength(0)

    // A única interação nova com o banco é a leitura fail-safe da flag.
    const flagReads = callsFor(db, 'motor_configuracoes')
    expect(flagReads).toHaveLength(1)
    expect(flagReads[0]!.params).toEqual([REVIEW_ENABLED_FLAG_KEY])

    // Fluxo atual intacto: conclusão normal sem review no resultado.
    expect(repository.finishExecution).toHaveBeenCalledWith(
      context, message, expect.objectContaining({ success: true }),
    )
    const finished = repository.finishExecution.mock.calls[0]![2] as WorkerResult
    expect(finished.review).toBeUndefined()
  })

  it('leitura da flag com erro → fail-safe desligado, mesma paridade (rollback sem deploy)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const worktreePath = await makeGitWorktree()
      const context = executionContext({ repoPath: worktreePath })
      const repository = makeRepository(context)
      const db = makeDb(defaultFlags(), { flagQueryError: new Error('MySQL indisponível') })
      const { consoleApi, createSession } = makeReviewConsole([])
      const worker = makeWorkerCapture({})
      const { consumer } = makeConsumer({ repository, worker, db, consoleApi, worktreePath })

      await consumer.handle(message)

      expect(worker.captured[0]!.args).toHaveLength(9)
      expect(createSession).not.toHaveBeenCalled()
      expect(reviewInserts(db)).toHaveLength(0)
      expect(reviewLogEntries(db)).toHaveLength(0)
      expect(reviewFeedEvents(db)).toHaveLength(0)
      expect(chatInserts(db)).toHaveLength(0)
      expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({ success: true }))
    } finally {
      warn.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Rota 4 — reprovação com MOTOR_REVIEW_REJECTION_ENABLED desligada:
// veredito REAL persistido; launcher recebe unavailable (rollback sem deploy)
// ---------------------------------------------------------------------------

describe('T8/ST4 smoke — reprovado com flag de rejeição desligada', () => {
  it('veredito real fica na tabela e nos 3 destinos; subtarefa segue com unavailable mapeado', async () => {
    const worktreePath = await makeGitWorktree()
    const context = executionContext({ repoPath: worktreePath, acceptanceCriteria: [...CRITERIOS_DIFF] })
    const repository = makeRepository(context)
    const flags = defaultFlags()
    flags[MOTOR_REVIEW_REJECTION_ENABLED_FLAG] = '0'
    const db = makeDb(flags)
    const { consoleApi } = makeReviewConsole([
      reviewResponse({
        verdict: 'reprovado', confidence: 90,
        resumo: 'Critério alpha não atendido no diff.',
        motivos: ['Alpha não cobre o caso pedido'],
        orientacoes: 'Corrigir a função alpha.',
        blocks: BLOCS_DIFF_VALIDOS,
      }),
    ])
    const worker = makeWorkerCapture({
      request: { round: 1, devResponse: 'Implementei ::DONE::', hasChanges: true, materialKind: 'diff' },
    })
    const { consumer } = makeConsumer({ repository, worker, db, consoleApi, worktreePath })

    await consumer.handle(message)

    // O launcher recebe unavailable mapeado (nunca bloqueia a entrega).
    const reviewResult = worker.captured[0]!.reviewResult!
    expect(reviewResult.verdict).toBe('unavailable')
    expect(reviewResult.error).toBe(REVIEW_REJECTION_DISABLED_ERROR)
    expect(reviewResult.warnings).toContain(REVIEW_REJECTION_DISABLED_WARNING)

    // A flag por ponto foi lida por chave parametrizada (rollback sem deploy).
    const rejectionReads = callsFor(db, 'motor_configuracoes')
      .filter(call => call.params[0] === MOTOR_REVIEW_REJECTION_ENABLED_FLAG)
    expect(rejectionReads.length).toBeGreaterThanOrEqual(1)

    // Tabela: veredito REAL reprovado (não o unavailable mapeado).
    const inserts = reviewInserts(db)
    expect(inserts).toHaveLength(1)
    expect(insertRow(inserts[0]!)).toMatchObject({ verdict: 'reprovado', effective_verdict: 'reprovado' })
    const sessionClose = callsFor(db, 'UPDATE motor_agent_sessions')
    expect(sessionClose[0]!.params[1]).toBe('review_rejected')

    // 3 destinos com o veredito REAL reprovado.
    const reviewLogs = reviewLogEntries(db)
    expect(reviewLogs).toHaveLength(1)
    expect(JSON.parse(String(reviewLogs[0]!.params[17]))).toMatchObject({ verdict: 'reprovado', materialKind: 'diff' })
    const feed = reviewFeedEvents(db)
    expect(feed).toHaveLength(1)
    expect(JSON.parse(String(feed[0]!.params[2]))).toMatchObject({ verdict: 'reprovado' })
    const chats = chatInserts(db)
    expect(chats).toHaveLength(1)
    expect(String(chats[0]!.params[1])).toContain('**Veredito:** reprovado')

    // A subtarefa SEGUE: sucesso preservado, finishExecution chamado.
    expect(repository.finishExecution).toHaveBeenCalledWith(
      context, message, expect.objectContaining({ success: true }),
    )
  })
})
