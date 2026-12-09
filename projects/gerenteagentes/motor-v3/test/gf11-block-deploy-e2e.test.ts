// @vitest-environment node
/**
 * GF11 (subtarefa 6) — E2E do deploy por bloco: pipeline completa com GIT REAL
 * e pool stateful, costurando as unidades das subtarefas 2–5 numa única cadeia:
 *
 *   dispatch → claimBatch (guarda de bloco) → composeBlockBatch (merge --no-ff
 *   feat/<slug>→base em worktree real) → gate (mock) → setBatchPrepared →
 *   TEST_RUN_COMPLETED → startPreparedBatch → promoteBlockMerge (push real do
 *   merge ÚNICO M) → recordBatchMergeCommit (facts) → DEPLOY_BATCH_RESULT_
 *   RECEIVED → completeBatch (conclusão atômica do bloco na MESMA transação)
 *   → DerivedTaskStatusResolver = 'deployed'.
 *
 * Critérios de aceite provados aqui (§3.1/§4/§5/§8.2/§9 da GF11):
 * 1. o batch carrega `funcionalidade_id` e a base recebe EXATAMENTE 1 merge
 *    commit com os dois pais esperados (base_before, tip da feat) — o SHA M
 *    flua compose→promote→facts→evento sem perda entre métodos;
 * 2. `funcionalidades.status='concluida'` ocorre na mesma transação dos
 *    `deploy_requests` `succeeded` (depois deles, antes do commit único) com
 *    `TASK_DEPLOYED` por membro e `feature_block_completed`;
 * 3. status derivado das tarefas envolvidas = 'deployed';
 * 4. base avançada desde o compose → NENHUM push: lote adiado (requests de
 *    volta a pending, dispatch reenfileirado com `block_promote_stale_base`,
 *    worktree removido, lock liberado), funcionalidade intocada;
 * 5. merge em conflito → abort limpo: falha DEFINITIVA do bloco (GF12): lote
 *    falha, `deploy_autorizado` revogado, bloqueio na FUNCIONALIDADE
 *    (tarefa_id NULL), requests reenfileirados a pending (retenção GF10 assume),
 *    tarefa de correção criada na feat, base não publicada e funcionalidade
 *    permanece `em_andamento` (nunca conclui por fora);
 * 6. flag `MOTOR_FEATURES_ENABLED` desligada → comportamento oportunista
 *    byte a byte: claim sem vínculo, sem queries de bloco, sem escrita em
 *    `funcionalidades`.
 *
 * O pool é um roteador SQL stateful (mesmo padrão de deploy-repository-block-
 * completion.test.ts) estendido para toda a superfície do claim/gate/promote;
 * o git é real (bare origin + clone, topologia GF5–GF8) — a topologia
 * `feat→base` e o `revert -m 1` só valem se validados em repositório de fato.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DerivedTaskStatusResolver } from '../src/status/DerivedTaskStatus.js'
import { createQueueMessage } from '../src/queue/index.js'

// ---------------------------------------------------------------------------
// Infra de teste: git real + pool stateful
// ---------------------------------------------------------------------------

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  return dir
}

const FIXTURE_PACKAGES = `${JSON.stringify({
  name: 'fixture-bloco',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: { '': { name: 'fixture-bloco', version: '1.0.0' } },
}, null, 2)}\n`

const FN_ID = 77
const FN_SLUG = 'revisao-analista'
const BASE_BRANCH = 'base-desenvolvimento'
const GATE_JOB_ID = 77
const BUILD_CMD = 'npm run build'
const TEST_CMD = 'npm test'

interface BlockFixture {
  repo: string
  origin: string
  taskASha: string
  taskBSha: string
  featOriginTip: string
  baseHeadBefore: string
}

/**
 * Topologia canônica GF5–GF8: origem bare + clone; feat/<slug> recebe duas
 * tarefas irmãs por `merge --no-ff`; a base avança um commit NÃO relacionado
 * após o push da feat (garante merge não trivial e primeiro pai = base atual).
 * `conflict=true`: o commit posterior da base edita a MESMA linha de
 * shared.ts que a tarefa A — o merge do bloco conflita.
 */
async function buildBlockFixture(opts: { conflict?: boolean } = {}): Promise<BlockFixture> {
  const origin = await makeTempDir('motor-gf11-e2e-origin-')
  git(['init', '--bare', origin], origin)
  const repo = await makeTempDir('motor-gf11-e2e-repo-')
  git(['init', '-b', BASE_BRANCH, repo], repo)
  git(['config', 'user.email', 'motor@test.local'], repo)
  git(['config', 'user.name', 'Motor Test'], repo)
  git(['config', 'commit.gpgsign', 'false'], repo)
  git(['remote', 'add', 'origin', origin], repo)

  const write = async (relPath: string, content: string) => {
    const abs = join(repo, relPath)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content)
  }

  await write('README.md', '# fixture bloco e2e\n')
  await write('package.json', `${JSON.stringify({ name: 'fixture-bloco', version: '1.0.0' }, null, 2)}\n`)
  await write('package-lock.json', FIXTURE_PACKAGES)
  await write('.gitignore', 'node_modules/\n')
  await write('shared.ts', "export const value = 'original'\n")
  git(['add', '-A'], repo)
  git(['commit', '-m', 'merge-base'], repo)
  const mergeBase = git(['rev-parse', 'HEAD'], repo)

  git(['checkout', '-b', `feat/${FN_SLUG}`, mergeBase], repo)
  git(['checkout', '-b', 'task-a', mergeBase], repo)
  await write('task-a.ts', 'export const a = 1\n')
  if (opts.conflict) await write('shared.ts', "export const value = 'de-tarefa-a'\n")
  git(['add', '-A'], repo)
  git(['commit', '-m', 'tarefa A: código do bloco'], repo)
  const taskASha = git(['rev-parse', 'HEAD'], repo)
  git(['checkout', `feat/${FN_SLUG}`], repo)
  git(['merge', '--no-ff', '-m', 'merge tarefa A → feat', taskASha], repo)

  git(['checkout', '-b', 'task-b', mergeBase], repo)
  await write('task-b.ts', 'export const b = 2\n')
  git(['add', '-A'], repo)
  git(['commit', '-m', 'tarefa B: código do bloco'], repo)
  const taskBSha = git(['rev-parse', 'HEAD'], repo)
  git(['checkout', `feat/${FN_SLUG}`], repo)
  git(['merge', '--no-ff', '-m', 'merge tarefa B → feat', taskBSha], repo)

  git(['push', 'origin', `feat/${FN_SLUG}`], repo)
  const featOriginTip = git(['rev-parse', `origin/feat/${FN_SLUG}`], repo)

  git(['checkout', BASE_BRANCH], repo)
  if (opts.conflict) {
    await write('shared.ts', "export const value = 'de-base'\n")
  } else {
    await write('base-note.ts', 'export const base = true\n')
  }
  git(['add', '-A'], repo)
  git(['commit', '-m', opts.conflict ? 'base: edição conflitante de shared.ts' : 'base: commit posterior ao merge-base'], repo)
  git(['push', 'origin', BASE_BRANCH], repo)
  const baseHeadBefore = git(['rev-parse', BASE_BRANCH], repo)
  return { repo, origin, taskASha, taskBSha, featOriginTip, baseHeadBefore }
}

/** Avança origin/<base> com commit não relacionado (segundo clone, sem
 * tocar no worktree do motor) — cenário "base avançou desde o compose". */
async function advanceOriginBase(fixture: BlockFixture): Promise<string> {
  const side = await makeTempDir('motor-gf11-e2e-side-')
  git(['clone', '-b', BASE_BRANCH, fixture.origin, side], side)
  git(['config', 'user.email', 'intruder@test.local'], side)
  git(['config', 'user.name', 'Intruder'], side)
  await writeFile(join(side, 'intruder.ts'), 'export const intruder = true\n')
  git(['add', '-A'], side)
  git(['commit', '-m', 'deploy alheio avança a base'], side)
  const sha = git(['rev-parse', 'HEAD'], side)
  git(['push', 'origin', `HEAD:${BASE_BRANCH}`], side)
  await rm(side, { recursive: true, force: true })
  return sha
}

function captureConsole() {
  const events: Array<Record<string, unknown>> = []
  const push = (arg: unknown) => {
    if (typeof arg !== 'string') return
    try {
      const parsed = JSON.parse(arg)
      if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') events.push(parsed)
    } catch { /* log não-JSON: ignora */ }
  }
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => args.forEach(push)),
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => args.forEach(push)),
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => args.forEach(push)),
  ]
  return {
    events,
    has: (event: string) => events.some(entry => entry.event === event),
    find: (event: string) => events.find(entry => entry.event === event),
    restore: () => spies.forEach(spy => spy.mockRestore()),
  }
}

// ---------------------------------------------------------------------------
// Estado do banco (roteador SQL stateful)
// ---------------------------------------------------------------------------

interface RequestRow {
  id: number
  tarefa_id: number
  external_id: string
  requested_commit: string
  status: string
  funcionalidade_id: number | null
  batch_id: string | null
  last_error: string | null
}

interface TaskRow {
  id: number
  external_id: string
  projeto_id: number
  tipo: string
  funcionalidade_id: number | null
  paused_at: string | null
}

interface FactRow {
  terminal_status: string | null
  analysis_started_at: string | null
  clarification_pending_at: string | null
  integration_confirmed_at: string | null
  merge_commit_sha: string | null
}

interface BatchRow {
  batch_id: string
  repo_path: string
  base_branch: string
  expected_commit: string
  status: string
  funcionalidade_id: number | null
  gate_job_id: number | null
  workspace_path: string | null
  remote_pid: string | null
  last_error: string | null
}

interface TxEntry { kind: 'begin' | 'query' | 'commit' | 'rollback'; sql?: string; params?: unknown[] }

interface St {
  fn: { id: number; slug: string; status: string; sync_state: string; last_synced_base_sha: string; deploy_autorizado: number; base_branch: string }
  requests: RequestRow[]
  tasks: TaskRow[]
  facts: Map<number, FactRow>
  subtasks: Array<{ tarefa_id: number; status: string; completion_kind: string; workspace_status: string }>
  batches: BatchRow[]
  outbox: Array<{ type: string; taskId: string; payload?: Record<string, unknown> }>
  bloqueios: number
  fixTasks: Array<Record<string, unknown>>
  chats: number
  testRun: { status: string; commit_sha: string; failures: number } | null
  txLog: TxEntry[]
}

function seedState(fixture: BlockFixture): St {
  return {
    fn: {
      id: FN_ID, slug: FN_SLUG, status: 'em_andamento', sync_state: 'ok',
      last_synced_base_sha: fixture.baseHeadBefore, deploy_autorizado: 1, base_branch: BASE_BRANCH,
    },
    requests: [
      { id: 11, tarefa_id: 101, external_id: 'task-101', requested_commit: fixture.taskASha, status: 'pending', funcionalidade_id: FN_ID, batch_id: null, last_error: null },
      { id: 12, tarefa_id: 102, external_id: 'task-102', requested_commit: fixture.taskBSha, status: 'pending', funcionalidade_id: FN_ID, batch_id: null, last_error: null },
    ],
    tasks: [
      { id: 101, external_id: 'task-101', projeto_id: 1, tipo: 'desenvolvimento', funcionalidade_id: FN_ID, paused_at: null },
      { id: 102, external_id: 'task-102', projeto_id: 1, tipo: 'desenvolvimento', funcionalidade_id: FN_ID, paused_at: null },
    ],
    facts: new Map<number, FactRow>([
      [101, { terminal_status: 'completed', analysis_started_at: null, clarification_pending_at: null, integration_confirmed_at: null, merge_commit_sha: null }],
      [102, { terminal_status: 'completed', analysis_started_at: null, clarification_pending_at: null, integration_confirmed_at: null, merge_commit_sha: null }],
    ]),
    subtasks: [
      { tarefa_id: 101, status: 'verified', completion_kind: 'code_change', workspace_status: 'integrated' },
      { tarefa_id: 102, status: 'verified', completion_kind: 'code_change', workspace_status: 'integrated' },
    ],
    batches: [],
    outbox: [],
    bloqueios: 0,
    fixTasks: [],
    chats: 0,
    testRun: null,
    txLog: [],
  }
}

const batchRow = (row: BatchRow) => ({
  batch_id: row.batch_id, funcionalidade_id: row.funcionalidade_id, repo_path: row.repo_path,
  base_branch: row.base_branch, expected_commit: row.expected_commit, status: row.status,
  remote_pid: row.remote_pid, remote_status_path: row.batch_id ? '/tmp/gf11-status' : null, started_at: new Date(),
  workspace_path: row.workspace_path, gate_job_id: row.gate_job_id,
  project_layout: 'monorepo', repo_path_host: row.repo_path, git_remote: null,
  deploy_kind: 'blue-green-api', deploy_script: null,
})

/** Roteador SQL stateful: mantém tabelas em memória e aplica as mutações do
 * pipeline real por fragmento distintivo (ordem = mais específico primeiro). */
function route(st: St, sql: string, params: unknown[]): [unknown, unknown] {
  st.txLog.push({ kind: 'query', sql, params })
  const nsql = sql.replace(/\s+/g, ' ')

  // ---- SELECTs -----------------------------------------------------------
  if (nsql.includes('active_monitor_fix')) {
    const task = st.tasks.find(t => t.external_id === String(params[0]) || String(t.id) === String(params[0]))
    if (!task) return [[], []]
    const facts = st.facts.get(task.id)
    return [[{
      id: task.id, task_type: task.tipo, paused_at: task.paused_at, resource_wait_key: null,
      analysis_started_at: facts?.analysis_started_at ?? null,
      clarification_pending_at: facts?.clarification_pending_at ?? null,
      integration_confirmed_at: facts?.integration_confirmed_at ?? null,
      terminal_status: facts?.terminal_status ?? null,
      awaiting_interaction: 0, has_active_blocker: 0,
      deploy_succeeded: st.requests.some(r => r.tarefa_id === task.id && r.status === 'succeeded') ? 1 : 0,
      deploy_failed: st.requests.some(r => r.tarefa_id === task.id && r.status === 'failed') ? 1 : 0,
      administrative_deploy_cancelled: 0, active_monitor_fix: 0,
    }], []]
  }
  if (nsql.includes('FROM subtarefas WHERE tarefa_id = ?')) {
    return [[st.subtasks.filter(s => s.tarefa_id === Number(params[0]))
      .map(s => ({ status: s.status, completion_kind: s.completion_kind, workspace_status: s.workspace_status }))], []]
  }
  if (nsql.includes('SELECT slug FROM funcionalidades')) return [[{ slug: st.fn.slug }], []]
  if (nsql.includes('SELECT slug,base_branch FROM funcionalidades')) return [[{ slug: st.fn.slug, base_branch: st.fn.base_branch }], []]
  if (nsql.includes('FROM funcionalidades WHERE id IN')) {
    // Espelha o EXISTS `bloqueio_aberto` do SQL real; gf11 só conta bloqueios
    // agregados (st.bloqueios) — nenhum cenário reclama bloco concluída.
    return [[{ ...st.fn, bloqueio_aberto: st.bloqueios > 0 ? 1 : 0 }], []]
  }
  if (nsql.includes('f.terminal_status FROM tarefas')) {
    return [[st.tasks.map(t => ({ funcionalidade_id: t.funcionalidade_id, terminal_status: st.facts.get(t.id)?.terminal_status ?? null }))], []]
  }
  if (nsql.includes('SELECT f.merge_commit_sha')) {
    const batchId = String(params[0])
    for (const request of st.requests) {
      if (request.batch_id !== batchId) continue
      const sha = st.facts.get(request.tarefa_id)?.merge_commit_sha
      if (sha) return [[{ merge_commit_sha: sha }], []]
    }
    return [[], []]
  }
  if (nsql.includes('LEFT JOIN task_runtime_facts f ON f.tarefa_id=dr.tarefa_id')) {
    return [[st.requests.filter(r => ['pending', 'running'].includes(r.status) && r.funcionalidade_id != null)
      .map(r => ({ funcionalidade_id: r.funcionalidade_id }))], []]
  }
  if (nsql.includes('COUNT(*) AS total FROM deploy_batches')) {
    const total = st.batches.filter(b => b.repo_path === String(params[0]) && ['pending', 'running'].includes(b.status)).length
    return [[{ total }], []]
  }
  if (nsql.includes('pmc.build_command=? AND pmc.unit_test_command=?')) {
    const candidates = st.requests
      .filter(r => r.status === 'pending' && r.batch_id === null)
      .map(r => ({
        id: r.id, task_id: r.tarefa_id, external_id: r.external_id, requested_commit: r.requested_commit,
        project_id: 1, build_command: BUILD_CMD, test_command: TEST_CMD, funcionalidade_id: r.funcionalidade_id,
      }))
    return [candidates, []]
  }
  if (nsql.includes("dr.requested_commit=? LIMIT 1 FOR UPDATE")) {
    // seed do claim (dr.repo_path=? ... requested_commit=?) — casa com pedido pendente
    const seed = st.requests.find(r => r.status === 'pending' && r.requested_commit === String(params[2]))
    return [seed ? [{
      build_command: BUILD_CMD, test_command: TEST_CMD, project_layout: 'monorepo',
      repo_path_host: null, git_remote: null, deploy_kind: 'blue-green-api', deploy_script: null,
    }] : [], []]
  }
  if (nsql.includes('dr.status,dr.repo_path,dr.base_branch,')) {
    const rows = st.requests.filter(r => ['pending', 'aguardando_bloco'].includes(r.status))
      .map(r => ({ id: r.id, tarefa_id: r.tarefa_id, external_id: r.external_id, status: r.status, repo_path: fixtureRepo(), base_branch: BASE_BRANCH, funcionalidade_id: r.funcionalidade_id }))
    return [rows, []]
  }
  if (nsql.includes('dr.id,dr.status,COALESCE')) {
    const rows = st.requests.filter(r => ['pending', 'aguardando_bloco'].includes(r.status))
      .map(r => ({ id: r.id, status: r.status, funcionalidade_id: r.funcionalidade_id }))
    return [rows, []]
  }
  if (nsql.includes('MIN(t.id) AS task_id')) {
    const groups = new Map<string, { repo_path: string; base_branch: string; requested_commit: string; task_id: string }>()
    for (const r of st.requests.filter(x => x.status === 'pending')) {
      const key = `${r.requested_commit}`
      if (!groups.has(key)) groups.set(key, { repo_path: fixtureRepo(), base_branch: BASE_BRANCH, requested_commit: r.requested_commit, task_id: String(r.tarefa_id) })
    }
    return [[...groups.values()], []]
  }
  if (nsql.includes('(t.external_id=? OR CAST(t.id AS CHAR)=?) AND dr.status')) {
    // continueAfterPreDeployGate: busca pedido pendente pelo taskId + commit
    const taskId = String(params[0])
    const commitSha = String(params[2])
    const req = st.requests.find(r => (r.external_id === taskId || String(r.tarefa_id) === taskId) && r.requested_commit === commitSha && r.status === 'pending')
    return [req ? [{ repo_path: fixtureRepo(), base_branch: BASE_BRANCH, requested_commit: req.requested_commit }] : [], []]
  }
  if (nsql.includes('FROM test_runs tr')) return [st.testRun ? [{ ...st.testRun }] : [], []]
  if (nsql.includes('FROM motor_deploy_lock')) return [[{ locked: 0, locked_by: null }], []]
  if (nsql.includes('fila_execucao')) return [[{ fila_execucao: 0, dev_pendente: 0, blocos_abertos: 0, monitor_ativo: 0 }], []]
  if (nsql.includes('FROM motor_configuracoes')) return [[], []]
  if (nsql.includes('FROM deploy_batches db')) {
    if (nsql.includes('db.gate_job_id=?')) {
      const row = st.batches.find(b => b.status === 'pending' && b.gate_job_id === Number(params[0]))
      return [row ? [batchRow(row)] : [], []]
    }
    if (nsql.includes("db.status='running'")) return [st.batches.filter(b => b.status === 'running').map(batchRow), []]
    const byId = st.batches.find(b => b.batch_id === String(params[0]))
    return [byId ? [batchRow(byId)] : [], []]
  }
  if (nsql.includes('SELECT t.external_id,dr.tarefa_id')) {
    const batchId = String(params[0])
    const batch = st.batches.find(b => b.batch_id === batchId)
    const rows = st.requests.filter(r => r.batch_id === batchId).map(r => ({
      external_id: r.external_id, task_id: r.tarefa_id, requested_at: new Date(), started_at: new Date(),
      batch_funcionalidade_id: batch?.funcionalidade_id ?? null, batch_expected_commit: batch?.expected_commit ?? null,
      projeto_id: st.tasks.find(t => t.id === r.tarefa_id)?.projeto_id ?? null,
    }))
    return [rows, []]
  }
  if (nsql.includes('depends_on_task_id IN')) return [[], []]
  if (nsql.includes('funcionalidade_slug')) return [[], []]
  if (nsql.includes('dr.repo_path FROM deploy_requests')) {
    const any = st.requests.find(r => r.external_id === String(params[0]) || r.tarefa_id === Number(params[0])) ?? st.requests[0]
    return [any ? [{ repo_path: fixtureRepo() }] : [], []]
  }
  if (nsql.includes('project_slug')) return [[], []]
  if (/^\s*SELECT/i.test(sql)) return [[], []]

  // ---- INSERTs -----------------------------------------------------------
  if (nsql.includes('INSERT INTO deploy_batches')) {
    const withFn = params.length >= 5
    st.batches.push({
      batch_id: String(params[0]), repo_path: String(params[1]), base_branch: String(params[2]),
      expected_commit: String(params[3]), status: 'pending',
      funcionalidade_id: withFn ? Number(params[4]) : null,
      gate_job_id: null, workspace_path: null, remote_pid: null, last_error: null,
    })
    return [{ affectedRows: 1, insertId: st.batches.length }, []]
  }
  if (nsql.includes('INSERT INTO motor_outbox')) {
    let payload: Record<string, unknown> | undefined
    try { payload = typeof params[5] === 'string' ? JSON.parse(params[5]) : undefined } catch { payload = undefined }
    if (nsql.includes('AS requeue_row') && payload) {
      // requeueForDeployRetry: INSERT ... ON DUPLICATE KEY UPDATE — o requeue
      // é uma NOVA mensagem (executionId com 'deploy-retry') que reusa o
      // correlation_id da origem; substitui o dispatch pendente do mesmo lote.
      const corr = params[7] ?? undefined
      const idx = st.outbox.findIndex(m => m.type === String(params[1]) && m.taskId === String(params[3]) && (!corr || m.payload?.correlationId === corr))
      if (idx !== -1) st.outbox[idx] = { type: String(params[1]), taskId: String(params[3]), payload: { ...payload, correlationId: corr } }
      else st.outbox.push({ type: String(params[1]), taskId: String(params[3]), payload: { ...payload, correlationId: corr } })
      return [{ affectedRows: 1, insertId: st.outbox.length }, []]
    }
    st.outbox.push({ type: String(params[1]), taskId: String(params[3]), payload })
    return [{ affectedRows: 1, insertId: st.outbox.length }, []]
  }
  if (nsql.includes('INSERT INTO bloqueios')) {
    st.bloqueios++
    return [{ affectedRows: 1, insertId: st.bloqueios }, []]
  }
  // GF12: tarefa de correção da funcionalidade (deployfix-<batchId>) e alertas de chat
  if (nsql.includes('INSERT INTO tarefas')) {
    st.fixTasks.push({ external_id: String(params[0]), projeto_id: Number(params[1]), funcionalidade_id: Number(params[4]) })
    return [{ affectedRows: 1, insertId: 900 + st.fixTasks.length }, []]
  }
  if (nsql.includes('INSERT INTO tarefa_chats')) {
    st.chats++
    return [{ affectedRows: 1, insertId: st.chats }, []]
  }
  if (nsql.includes('INSERT INTO motor_deploy_lock')) return [{ affectedRows: 1, insertId: 1 }, []]
  if (nsql.includes('INSERT INTO')) return [{ affectedRows: 1, insertId: 1 }, []]

  // ---- UPDATEs (deploy_requests) -----------------------------------------
  if (nsql.includes("deploy_requests SET status='running',batch_id=?")) {
    const batchId = String(params[0])
    const ids = params.slice(1).map(Number)
    let affected = 0
    for (const r of st.requests) {
      if (r.status === 'pending' && ids.includes(r.id)) { r.status = 'running'; r.batch_id = batchId; affected++ }
    }
    return [{ affectedRows: affected }, []]
  }
  if (nsql.includes("SET status='pending', batch_id=NULL")) {
    const reason = String(params[0]); const batchId = String(params[1])
    let affected = 0
    for (const r of st.requests) {
      if (r.batch_id === batchId && r.status === 'running') { r.status = 'pending'; r.batch_id = null; r.last_error = reason; affected++ }
    }
    return [{ affectedRows: affected }, []]
  }
  // §8.2.5 novo: falha definitiva de lote vinculado retém na MESMA transação
  if (nsql.includes("SET status='aguardando_bloco', batch_id=NULL")) {
    const reason = String(params[0]); const batchId = String(params[1])
    let affected = 0
    for (const r of st.requests) {
      if (r.batch_id === batchId && r.status === 'running') { r.status = 'aguardando_bloco'; r.batch_id = null; r.last_error = reason; affected++ }
    }
    return [{ affectedRows: affected }, []]
  }
  if (nsql.includes("deploy_requests SET status='failed', last_error=?")) {
    const reason = String(params[0]); const batchId = String(params[1])
    let affected = 0
    for (const r of st.requests) {
      if (r.batch_id === batchId && r.status === 'running') { r.status = 'failed'; r.last_error = reason; affected++ }
    }
    return [{ affectedRows: affected }, []]
  }
  if (nsql.includes("SET status='aguardando_bloco'")) {
    const row = st.requests.find(r => r.id === Number(params[1]))
    if (row && row.status === 'pending') { row.status = 'aguardando_bloco'; row.last_error = String(params[0]); return [{ affectedRows: 1 }, []] }
    return [{ affectedRows: 0 }, []]
  }
  if (nsql.includes("SET status='pending',last_error=NULL")) {
    const row = st.requests.find(r => r.id === Number(params[0]))
    if (row && row.status === 'aguardando_bloco') { row.status = 'pending'; row.last_error = null; return [{ affectedRows: 1 }, []] }
    return [{ affectedRows: 0 }, []]
  }
  if (nsql.includes('deploy_requests SET status=?')) {
    const finalStatus = String(params[0]); const reason = params[1] == null ? null : String(params[1]); const batchId = String(params[2])
    let affected = 0
    for (const r of st.requests) {
      if (r.batch_id === batchId && r.status === 'running') { r.status = finalStatus; r.last_error = reason; affected++ }
    }
    return [{ affectedRows: affected }, []]
  }

  // ---- UPDATEs (deploy_batches) ------------------------------------------
  if (nsql.includes('SET expected_commit=?,workspace_path=?,gate_job_id=?')) {
    const batch = st.batches.find(b => b.batch_id === String(params[3]) && b.status === 'pending')
    if (!batch) return [{ affectedRows: 0 }, []]
    batch.expected_commit = String(params[0]); batch.workspace_path = String(params[1]); batch.gate_job_id = Number(params[2])
    return [{ affectedRows: 1 }, []]
  }
  if (nsql.includes("deploy_batches SET status='running',remote_pid=?")) {
    const batch = st.batches.find(b => b.batch_id === String(params[2]) && b.status === 'pending')
    if (!batch) return [{ affectedRows: 0 }, []]
    batch.status = 'running'; batch.remote_pid = String(params[0])
    return [{ affectedRows: 1 }, []]
  }
  if (nsql.includes("deploy_batches SET status='failed', last_error=?")) {
    const batch = st.batches.find(b => b.batch_id === String(params[1]) && ['pending', 'running'].includes(b.status))
    if (!batch) return [{ affectedRows: 0 }, []]
    batch.status = 'failed'; batch.last_error = String(params[0])
    return [{ affectedRows: 1 }, []]
  }
  if (nsql.includes('deploy_batches SET status=?')) {
    const finalStatus = String(params[0]); const reason = params[1] == null ? null : String(params[1]); const batchId = String(params[2])
    const batch = st.batches.find(b => b.batch_id === batchId && ['pending', 'running'].includes(b.status))
    if (!batch) return [{ affectedRows: 0 }, []]
    batch.status = finalStatus; if (reason) batch.last_error = reason
    return [{ affectedRows: 1 }, []]
  }

  // ---- UPDATEs (demais) ---------------------------------------------------
  if (nsql.includes('UPDATE task_runtime_facts f')) {
    const sha = String(params[0]); const batchId = String(params[1])
    let affected = 0
    for (const r of st.requests) {
      if (r.batch_id !== batchId) continue
      const facts = st.facts.get(r.tarefa_id)
      if (facts) { facts.merge_commit_sha = sha; affected++ }
    }
    return [{ affectedRows: affected }, []]
  }
  // GF12: revogação da autorização de deploy do bloco (só a flag; guard por 1)
  if (nsql.includes('UPDATE funcionalidades SET deploy_autorizado=0')) {
    const before = st.fn.deploy_autorizado
    st.fn.deploy_autorizado = 0
    return [{ affectedRows: before === 1 ? 1 : 0 }, []]
  }
  if (nsql.includes("UPDATE funcionalidades SET status='concluida'")) {
    if (st.fn.status === 'em_andamento') { st.fn.status = 'concluida'; return [{ affectedRows: 1 }, []] }
    return [{ affectedRows: 0 }, []]
  }
  if (nsql.includes('UPDATE funcionalidades')) {
    if (st.fn.status === 'em_andamento') { st.fn.status = 'concluida'; return [{ affectedRows: 1 }, []] }
    return [{ affectedRows: 0 }, []]
  }
  if (nsql.includes('UPDATE motor_deploy_lock')) return [{ affectedRows: 1 }, []]
  if (nsql.includes('UPDATE')) return [{ affectedRows: 1 }, []]
  if (nsql.includes('DELETE')) return [{ affectedRows: 0 }, []]
  return [{ affectedRows: 1 }, []]
}

// `repo_path` é por requisição; guardado junto do estado via helper de closure.
let currentRepoPath = '/repo/gf11-e2e'
const fixtureRepo = () => currentRepoPath

function makePool(st: St) {
  const connection = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => route(st, sql, params)),
    beginTransaction: vi.fn(async () => { st.txLog.push({ kind: 'begin' }) }),
    commit: vi.fn(async () => { st.txLog.push({ kind: 'commit' }) }),
    rollback: vi.fn(async () => { st.txLog.push({ kind: 'rollback' }) }),
    release: vi.fn(),
  }
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => route(st, sql, params)),
    getConnection: vi.fn(async () => connection),
  }
}

interface Harness {
  st: St
  repository: DeployRepository
  consumer: DeployConsumer
  gate: { enqueue: ReturnType<typeof vi.fn> }
  remote: { assertReady: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> }
  pool: ReturnType<typeof makePool>
}

function makeHarness(st: St, opts: { flagOn?: boolean; baseHead: string } = { flagOn: true, baseHead: 'unused' }): Harness {
  const pool = makePool(st)
  const repository = new DeployRepository(pool as never, '/wt-gf11-e2e', {
    flagResolver: async () => opts.flagOn ?? true,
    baseHeadResolver: async () => opts.baseHead,
  })
  const gate = { enqueue: vi.fn(async () => GATE_JOB_ID) }
  const remote = {
    assertReady: vi.fn(async () => undefined),
    start: vi.fn(async () => ({ pid: '4242', statusPath: '/tmp/gf11-e2e-status' })),
  }
  const worktrees = { cleanup: vi.fn(async () => ({ artifactSalvage: [] })) }
  const consumer = new DeployConsumer(
    repository, gate as never, remote as never, undefined,
    undefined, currentRepoPath, undefined, undefined,
    worktrees as never, undefined, undefined, undefined, undefined, undefined, undefined,
    {},
  )
  return { st, repository, consumer, gate, remote, pool }
}

const normSql = (s: string) => s.replace(/\s+/g, ' ')

function sqlsWith(st: St, fragment: string): string[] {
  return st.txLog.filter(e => e.kind === 'query' && normSql(String(e.sql)).includes(fragment)).map(e => String(e.sql))
}
function indexOfSql(st: St, fragment: string, from = 0): number {
  const idx = st.txLog.slice(from).findIndex(e => e.kind === 'query' && normSql(String(e.sql)).includes(fragment))
  return idx === -1 ? -1 : idx + from
}
function outboxTypes(st: St): string[] { return st.outbox.map(m => m.type) }

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

afterEach(() => { vi.restoreAllMocks() })

describe('GF11 — E2E do deploy por bloco (git real + pool stateful)', () => {
  it('fluxo completo: claim → compose (--no-ff real) → gate → promote (push do merge único) → resultado → conclusão atômica do bloco → deployed', async () => {
    const fixture = await buildBlockFixture()
    currentRepoPath = fixture.repo
    const st = seedState(fixture)
    const console_ = captureConsole()
    const { consumer, gate, remote, pool } = makeHarness(st, { flagOn: true, baseHead: fixture.baseHeadBefore })
    try {
      // ── Fase 1: dispatch (claim + guarda de bloco + compose real + gate) ──
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf11-e2e-dispatch',
        payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
      }))

      expect(st.batches).toHaveLength(1)
      const batch = st.batches[0]
      // batch dedicado: vínculo de funcionalidade gravado no INSERT
      expect(batch.funcionalidade_id).toBe(FN_ID)
      expect(batch.status).toBe('pending')
      expect(batch.gate_job_id).toBe(GATE_JOB_ID)
      const M = batch.expected_commit
      expect(M).toMatch(/^[a-f0-9]{40}$/)
      // guarda de drenagem avaliada (queries de bloco efetivamente executadas)
      expect(sqlsWith(st, 'id,status,sync_state,last_synced_base_sha').length).toBeGreaterThan(0)
      expect(sqlsWith(st, 'SELECT t.funcionalidade_id,f.terminal_status').length).toBeGreaterThan(0)
      // os dois pedidos do bloco formam UM lote só
      expect(st.requests.every(r => r.status === 'running' && r.batch_id === batch.batch_id)).toBe(true)
      // compose ainda NÃO publicou nada: origin/base intacta
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(fixture.baseHeadBefore)
      // M é merge commit --no-ff do bloco inteiro: pais = [base_before, tip da feat]
      const parents = git(['rev-list', '--parents', '-n', '1', M], fixture.repo).split(/\s+/).slice(1)
      expect(parents).toEqual([fixture.baseHeadBefore, fixture.featOriginTip])
      let contained = false
      try { execFileSync('git', ['merge-base', '--is-ancestor', fixture.taskBSha, M], { cwd: fixture.repo, stdio: ['ignore', 'pipe', 'pipe'] }); contained = true } catch { contained = false }
      expect(contained).toBe(true)
      // worktree composto do lote existe e está ancorado no repo do bloco
      expect(batch.workspace_path).toBeTruthy()
      expect(String(batch.workspace_path).startsWith(fixture.repo)).toBe(true)
      expect(existsSync(String(batch.workspace_path))).toBe(true)
      expect(gate.enqueue).toHaveBeenCalledTimes(1)

      // gate do conjunto verde no commit composto M
      st.testRun = { status: 'passed', commit_sha: M, failures: 0 }

      // ── Fase 2: TEST_RUN_COMPLETED → startPreparedBatch → promote real ───
      await consumer.handle(createQueueMessage({
        type: 'TEST_RUN_COMPLETED', taskId: 'task-101', executionId: 'gf11-e2e-gate',
        payload: { phase: 'pre_deploy', status: 'passed', jobId: GATE_JOB_ID, testRunId: 901 },
      }))

      // AC1-a — o push publicou exatamente M: 1 merge commit do bloco na ponta da base
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(M)
      expect(git(['rev-list', '--first-parent', '--count', `${fixture.baseHeadBefore}..origin/${BASE_BRANCH}`], fixture.repo)).toBe('1')
      // evidência do promote gravada p/ rollback: facts.merge_commit_sha = M
      expect(st.facts.get(101)?.merge_commit_sha).toBe(M)
      expect(st.facts.get(102)?.merge_commit_sha).toBe(M)
      // lote em execução remota; bloqueio funcional ainda NÃO concluído
      expect(batch.status).toBe('running')
      expect(remote.start).toHaveBeenCalledTimes(1)
      expect(st.fn.status).toBe('em_andamento')
      expect(sqlsWith(st, "UPDATE funcionalidades SET status='concluida'")).toHaveLength(0)
      expect(outboxTypes(st)).toContain('DEPLOY_BATCH_STARTED')
      expect(console_.find('block_promote_merged')).toMatchObject({ mergeCommit: M })
      // worktree composto limpo após o start remoto (passo final de startPreparedBatch)
      expect(existsSync(String(batch.workspace_path))).toBe(false)

      // ── Fase 3: resultado do deploy → completeBatch atômico do bloco ─────
      const phase3From = st.txLog.length
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-101', executionId: 'gf11-e2e-result',
        payload: { batchId: batch.batch_id, status: 'success' },
      }))

      // AC1-d — estado final do trio batch/requests/funcionalidade
      expect(batch.status).toBe('succeeded')
      expect(st.requests.map(r => r.status)).toEqual(['succeeded', 'succeeded'])
      expect(st.fn.status).toBe('concluida')

      // ATOMICIDADE (§3.1): requests succeeded → UPDATE funcionalidades → commit
      // único, na MESMA transação (nenhum begin/commit entre os dois)
      const idxRequests = indexOfSql(st, 'deploy_requests SET status=?', phase3From)
      const idxFeature = indexOfSql(st, "UPDATE funcionalidades SET status='concluida'", phase3From)
      const idxCommit = phase3From + st.txLog.slice(phase3From).findIndex(e => e.kind === 'commit')
      const txBegins = st.txLog.slice(phase3From).filter(e => e.kind === 'begin')
      expect(idxRequests).toBeGreaterThan(-1)
      expect(idxFeature).toBeGreaterThan(idxRequests)
      expect(idxCommit).toBeGreaterThan(idxFeature)
      expect(txBegins).toHaveLength(1) // uma única transação na fase
      expect(st.txLog.slice(phase3From).filter(e => e.kind === 'rollback')).toHaveLength(0)
      // escrita mínima: só status (§4) — parâmetro é o id da funcionalidade
      const featureEntry = st.txLog.slice(phase3From).find(e => normSql(String(e.sql)).includes("UPDATE funcionalidades SET status='concluida'"))
      expect(featureEntry?.params).toEqual([FN_ID])

      // eventos: batch succeeded + TASK_DEPLOYED por membro, com mergeCommitSha=M
      expect(outboxTypes(st).filter(t => t === 'TASK_DEPLOYED')).toHaveLength(2)
      expect(outboxTypes(st)).toContain('DEPLOY_BATCH_SUCCEEDED')
      const completed = console_.find('feature_block_completed')
      expect(completed).toMatchObject({ funcionalidadeId: FN_ID, batchId: batch.batch_id, mergeCommitSha: M, featureStatusUpdated: true })

      // ── Fase 4 (AC1-c): status derivado das tarefas envolvidas = deployed ──
      const resolver = new DerivedTaskStatusResolver(pool as never)
      expect(await resolver.resolve('task-101')).toBe('deployed')
      expect(await resolver.resolve('task-102')).toBe('deployed')

      // idempotência da recondução: segundo resultado não reescreve o bloco
      const before = st.txLog.length
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-101', executionId: 'gf11-e2e-result-2',
        payload: { batchId: batch.batch_id, status: 'success' },
      }))
      expect(st.txLog.slice(before).filter(e => e.sql?.includes('UPDATE funcionalidades'))).toHaveLength(0)
      expect(console_.events.filter(e => e.event === 'feature_block_completed')).toHaveLength(1)

      // ── Fase 5 (AC1-b): rollback do bloco pelo revert único (§8.2) ──────
      // `git revert -m 1 <M>` aplicado à ponta publicada da base: nenhum
      // arquivo do bloco sobrevive e a base volta ao estado exato de antes
      // do deploy (diff vazio contra base_before; conteúdo da base preservado).
      const side = await makeTempDir('motor-gf11-e2e-revert-')
      git(['clone', '-b', BASE_BRANCH, fixture.origin, side], side)
      git(['config', 'user.email', 'motor@test.local'], side)
      git(['config', 'user.name', 'Motor Test'], side)
      git(['revert', '-m', '1', '--no-edit', M], side)
      const treeAfter = git(['ls-tree', '-r', '--name-only', 'HEAD'], side)
      expect(treeAfter).not.toMatch(/task-a\.ts/)
      expect(treeAfter).not.toMatch(/task-b\.ts/)
      expect(treeAfter).toMatch(/base-note\.ts/) // conteúdo pré-bloco intacto
      expect(git(['diff', '--name-only', fixture.baseHeadBefore, 'HEAD'], side)).toBe('')
      // desfazer o bloco é UM comando: revert com pai único = M
      expect(git(['rev-list', '--parents', '-n', '1', 'HEAD'], side).split(/\s+/).slice(1)).toEqual([M])
      await rm(side, { recursive: true, force: true })
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 240_000)

  it('base avançou desde o compose: promote NÃO publica — lote adiado, requests de volta a pending, dispatch reenfileirado, funcionalidade intocada', async () => {
    const fixture = await buildBlockFixture()
    currentRepoPath = fixture.repo
    const st = seedState(fixture)
    const console_ = captureConsole()
    const { consumer, repository, remote } = makeHarness(st, { flagOn: true, baseHead: fixture.baseHeadBefore })
    try {
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf11-e2e-stale-dispatch',
        payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
      }))
      const batch = st.batches[0]
      const M = batch.expected_commit
      st.testRun = { status: 'passed', commit_sha: M, failures: 0 }

      // força corrida: outro deploy avança origin/base após o compose
      const intruder = await advanceOriginBase(fixture)

      await consumer.handle(createQueueMessage({
        type: 'TEST_RUN_COMPLETED', taskId: 'task-101', executionId: 'gf11-e2e-stale-gate',
        payload: { phase: 'pre_deploy', status: 'passed', jobId: GATE_JOB_ID, testRunId: 901 },
      }))

      // NENHUM push do bloco: a ponta da base é o commit alheio e M NÃO é
      // ancestral do intruso (o merge do bloco nunca foi publicado).
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(intruder)
      let isAncestor = true
      try { execFileSync('git', ['merge-base', '--is-ancestor', M, intruder], { cwd: fixture.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); isAncestor = true } catch { isAncestor = false }
      expect(isAncestor).toBe(false)
      // lote adiado: failed + motivo estruturado; pedidos de volta a pending
      expect(batch.status).toBe('failed')
      expect(batch.last_error).toContain('block_promote_stale_base')
      expect(st.requests.every(r => r.status === 'pending' && r.batch_id === null)).toBe(true)
      // requeueForDeployRetry reusa o tipo da mensagem-fonte (o pós-gate adiado
      // entra no outbox com defer + motivo estruturado no payload — backoff real).
      const requeues = st.outbox.filter(m => m.payload?.deferredReason === 'block_promote_stale_base')
      expect(requeues).toHaveLength(1)
      expect(requeues[0]!.type).toBe('TEST_RUN_COMPLETED')
      expect(requeues[0]!.payload?.retryAfter).toBe('exponential-backoff')
      // com os pedidos de volta a 'pending', o pump normal (insertPendingDispatches)
      // reenfileira o dispatch do lote — a recuperação não depende de SQL manual.
      await repository.enqueuePendingDispatches()
      expect(outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_DISPATCH_REQUESTED').length).toBeGreaterThanOrEqual(1)
      // deploy remoto jamais iniciado; lock liberado; worktree removido
      expect(remote.start).not.toHaveBeenCalled()
      expect(sqlsWith(st, 'UPDATE motor_deploy_lock').length).toBeGreaterThan(0)
      expect(existsSync(String(batch.workspace_path))).toBe(false)
      // evidência de rollback não gravada; funcionalidade intocada
      expect(st.facts.get(101)?.merge_commit_sha).toBeNull()
      expect(st.fn.status).toBe('em_andamento')
      expect(sqlsWith(st, 'UPDATE funcionalidades')).toHaveLength(0)
      expect(console_.has('block_promote_stale_base')).toBe(true)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 240_000)

  it('merge do bloco em conflito: compose aborta limpo, falha definitiva do bloco (GF12) revoga/bloqueia a funcionalidade e a base nunca é publicada', async () => {
    const fixture = await buildBlockFixture({ conflict: true })
    currentRepoPath = fixture.repo
    const st = seedState(fixture)
    const console_ = captureConsole()
    const { consumer, gate } = makeHarness(st, { flagOn: true, baseHead: fixture.baseHeadBefore })
    try {
      await expect(consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf11-e2e-conflict-dispatch',
        payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
      }))).rejects.toThrow(/block_batch_merge_conflict/)

      // base intocada: conflito aborta ANTES de qualquer push
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(fixture.baseHeadBefore)
      // GF12 (falha definitiva de lote vinculado): batch failed, bloqueio DA
      // FUNCIONALIDADE (nunca por tarefa), autorização revogada, requests
      // RETIDOS na MESMA transação em `aguardando_bloco` sem batch (§8.2.5 novo
      // — nunca mais 'pending' despachável; loop 574/576)
      expect(st.batches[0].status).toBe('failed')
      expect(st.requests.every(r => r.status === 'aguardando_bloco' && r.batch_id === null)).toBe(true)
      expect(st.requests.every(r => String(r.last_error ?? '').startsWith('aguardando_bloco:'))).toBe(true)
      expect(st.requests.every(r => String(r.last_error ?? '').includes('deploy_bloco_codigo:'))).toBe(true)
      expect(sqlsWith(st, 'INSERT INTO bloqueios (tarefa_id,subtarefa_id,funcionalidade_id')).toHaveLength(1)
      expect(sqlsWith(st, "SELECT tarefa_id,NULL,'deploy_failed'")).toHaveLength(0)
      expect(st.bloqueios).toBe(1)
      // tarefas do bloco permanecem completed: nenhum TASK_BLOCKED; eventos de
      // falha por membro mantidos com o motivo canônico do bloco no payload
      expect(outboxTypes(st).filter(t => t === 'TASK_BLOCKED')).toHaveLength(0)
      expect(outboxTypes(st).filter(t => t === 'TASK_DEPLOY_BLOCKED')).toHaveLength(2)
      expect(outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_FAILED')).toHaveLength(1)
      // §8.2.3 código: tarefa de correção na funcionalidade + created/resume no
      // outbox; alerta deduplicado no chat de cada membro
      expect(st.fixTasks).toHaveLength(1)
      expect(st.fixTasks[0]).toMatchObject({ funcionalidade_id: FN_ID })
      expect(outboxTypes(st).filter(t => t === 'TASK_CREATED')).toHaveLength(1)
      expect(outboxTypes(st).filter(t => t === 'TASK_RESUME_REQUESTED')).toHaveLength(1)
      expect(st.chats).toBe(2)
      // gate nunca enfileirado; funcionalidade permanece em_andamento com a
      // autorização revogada (nunca conclui por fora; fix-forward, §8.2.4)
      expect(gate.enqueue).not.toHaveBeenCalled()
      expect(st.fn.status).toBe('em_andamento')
      expect(st.fn.deploy_autorizado).toBe(0)
      expect(sqlsWith(st, 'UPDATE funcionalidades SET deploy_autorizado=0')).toHaveLength(1)
      expect(sqlsWith(st, "status='concluida'")).toHaveLength(0)
      expect(console_.has('block_batch_merge_conflict')).toBe(true)
      expect(console_.has('feature_deploy_failed_code')).toBe(true)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 240_000)

  it('flag desligada: claim oportunista sem vínculo e sem queries de bloco; conclusão não toca funcionalidades', async () => {
    const fixture = await buildBlockFixture()
    currentRepoPath = fixture.repo
    const st = seedState(fixture)
    const console_ = captureConsole()
    const { consumer, repository } = makeHarness(st, { flagOn: false, baseHead: fixture.baseHeadBefore })
    try {
      const claimed = await repository.claimBatch(createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf11-e2e-flagoff',
        payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
      }))
      expect(claimed).not.toBeNull()
      expect(claimed!.batch.funcionalidadeId).toBeNull()
      expect(claimed!.members).toHaveLength(2)
      // zero queries de guarda/seleção de bloco (flag desligada = byte a byte)
      expect(sqlsWith(st, 'f.terminal_status FROM tarefas')).toHaveLength(0)
      expect(sqlsWith(st, 'id,status,sync_state,last_synced_base_sha')).toHaveLength(0)
      const insertBatch = st.txLog.find(e => e.sql?.includes('INSERT INTO deploy_batches'))
      expect(String(insertBatch?.sql)).not.toContain('funcionalidade_id')

      // mesmo com batch vinculado, o resolvedor do slug degrada para null
      const linked = { ...claimed!.batch, funcionalidadeId: FN_ID }
      expect(await (consumer as unknown as { resolveBlockComposeSlug(b: unknown): Promise<string | null> })
        .resolveBlockComposeSlug(linked)).toBeNull()

      // conclusão de lote sem vínculo: requests succeeded sem tocar funcionalidades
      await repository.completeBatch(claimed!.batch.batchId, true, null, createQueueMessage({
        type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-101', executionId: 'gf11-e2e-flagoff-result',
        payload: { batchId: claimed!.batch.batchId, status: 'success' },
      }))
      expect(st.requests.every(r => r.status === 'succeeded')).toBe(true)
      expect(st.fn.status).toBe('em_andamento')
      expect(sqlsWith(st, 'UPDATE funcionalidades')).toHaveLength(0)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 120_000)
})
