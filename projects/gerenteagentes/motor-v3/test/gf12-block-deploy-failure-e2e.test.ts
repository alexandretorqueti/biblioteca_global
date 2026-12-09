// @vitest-environment node
/**
 * GF12 (subtarefa 6) — E2E da FALHA DEFINITIVA do deploy por bloco (§8.2):
 * pipeline real (git + pool stateful) no mesmo padrão de
 * gf11-block-deploy-e2e.test.ts, costurando classificador (subtarefa 2),
 * repositório (subtarefa 3), consumer (subtarefa 4) e retenção GF10 num
 * único encadeamento. Cinco cenários:
 *
 * A (código): gate pre_deploy vermelho no commit composto → revogação atômica
 *   de `deploy_autorizado` + bloqueio na FUNCIONALIDADE (tarefa_id NULL) +
 *   tarefa de correção `deployfix-<batchId>` vinculada à funcionalidade +
 *   alertas dedup no chat dos membros + requests RETIDOS na MESMA transação
 *   (§8.2.5): `aguardando_bloco` com motivo canônico + diagnóstico; os ciclos
 *   seguintes são idempotentes (zero transições, zero dispatch); re-autorização
 *   humana (mesmo caminho da subtarefa 5: resolve bloqueios +
 *   religa a flag) libera a retenção e re-dispatcha; o bloco então conclui
 *   fix-forward (base recebe o merge; NENHUM revert em todo o fluxo).
 * B (infraestrutura): script blue-green falha APÓS o promote (diagnóstico de
 *   host/SSH) → revogação + bloqueio + alerta, SEM tarefa de correção; a base
 *   mantém o merge publicado (fix-forward, §8.2.4).
 * C (transitória): base avançou desde o compose → defer+requeue atuais
 *   (`block_promote_stale_base`); funcionalidade intocada — sem revogação,
 *   sem bloqueio, sem tarefa (preserva o cenário 4 da gf11).
 * D (regressão byte a byte): lote AVULSO (sem vínculo) e bandeira
 *   `MOTOR_FEATURES_ENABLED` desligada → falha segue o caminho legado por
 *   tarefa (`bloqueios.tarefa_id`, TASK_BLOCKED, requests failed) sem tocar
 *   `funcionalidades`.
 * E (loop de merge conflict — incidente vitrine-ia 2026-12-09): bloco CONCLUÍDO
 *   com bloqueio de funcionalidade aberto (o bypass `concluida` era a porta do
 *   loop 574/576): conflito real no compose → falha retém os requests na MESMA
 *   transação; 3 ciclos consecutivos de dispatch NÃO criam batch novo (nem pela
 *   porta vazada com requests artificialmente em pending); a liberação só vem de
 *   re-autorização humana — um retry por decisão, nunca loop automático, e o
 *   patch nunca religa `deploy_autorizado` sozinho.
 *
 * O pool é um roteador SQL stateful (mesmo padrão da gf11) estendido para as
 * superfícies da GF12 (bloqueios por funcionalidade com resolved_at, tarefa
 * de correção, chats dedup por marcador, evidência do gate); o git é real
 * (bare origin + clone, topologia GF5–GF8).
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
  const origin = await makeTempDir('motor-gf12-e2e-origin-')
  git(['init', '--bare', origin], origin)
  const repo = await makeTempDir('motor-gf12-e2e-repo-')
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
  const side = await makeTempDir('motor-gf12-e2e-side-')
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

/** Linha de `bloqueios` capturada pelo roteador (GF12: funcionalidade_id ≠ NULL). */
interface BloqueioRow {
  id: number
  tarefa_id: number | null
  funcionalidade_id: number | null
  block_reason: string
  block_command: string
  block_excerpt: string
  resolved_at: string | null
}

/** Tarefa de correção criada pela falha definitiva (external_id deployfix-*). */
interface FixTaskRow {
  database_id: number
  external_id: string
  projeto_id: number
  titulo: string
  descricao: string
  funcionalidade_id: number | null
}

interface St {
  fn: { id: number; slug: string; status: string; sync_state: string; last_synced_base_sha: string; deploy_autorizado: number; base_branch: string }
  requests: RequestRow[]
  tasks: TaskRow[]
  facts: Map<number, FactRow>
  subtasks: Array<{ tarefa_id: number; status: string; completion_kind: string; workspace_status: string }>
  batches: BatchRow[]
  outbox: Array<{ type: string; taskId: string; payload?: Record<string, unknown> }>
  bloqueios: number
  bloqueioRows: BloqueioRow[]
  fixTasks: FixTaskRow[]
  chats: number
  chatRows: Array<{ tarefa_id: number; texto: string }>
  gateEvidence: { exit_code: number | null; status: string; stdout: string; stderr: string; build_command: string | null; test_command: string | null } | null
  testRun: { status: string; commit_sha: string; failures: number } | null
  txLog: TxEntry[]
}

function seedState(fixture: BlockFixture, opts: { linked?: boolean; fnStatus?: string } = {}): St {
  const fnId = opts.linked === false ? null : FN_ID
  return {
    fn: {
      id: FN_ID, slug: FN_SLUG, status: opts.fnStatus ?? 'em_andamento', sync_state: 'ok',
      last_synced_base_sha: fixture.baseHeadBefore, deploy_autorizado: 1, base_branch: BASE_BRANCH,
    },
    requests: [
      { id: 11, tarefa_id: 101, external_id: 'task-101', requested_commit: fixture.taskASha, status: 'pending', funcionalidade_id: fnId, batch_id: null, last_error: null },
      { id: 12, tarefa_id: 102, external_id: 'task-102', requested_commit: fixture.taskBSha, status: 'pending', funcionalidade_id: fnId, batch_id: null, last_error: null },
    ],
    tasks: [
      { id: 101, external_id: 'task-101', projeto_id: 1, tipo: 'desenvolvimento', funcionalidade_id: fnId, paused_at: null },
      { id: 102, external_id: 'task-102', projeto_id: 1, tipo: 'desenvolvimento', funcionalidade_id: fnId, paused_at: null },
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
    bloqueioRows: [],
    fixTasks: [],
    chats: 0,
    chatRows: [],
    gateEvidence: null,
    testRun: null,
    txLog: [],
  }
}

const batchRow = (row: BatchRow) => ({
  batch_id: row.batch_id, funcionalidade_id: row.funcionalidade_id, repo_path: row.repo_path,
  base_branch: row.base_branch, expected_commit: row.expected_commit, status: row.status,
  remote_pid: row.remote_pid, remote_status_path: row.batch_id ? '/tmp/gf12-status' : null, started_at: new Date(),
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
    // Espelha o EXISTS `bloqueio_aberto` do SQL real (bloqueio da FUNCIONALIDADE,
    // tarefa_id NULL, não resolvido) — §Loop-fix do bypass 'concluida'.
    const bloqueioAberto = st.bloqueioRows.some(b => b.funcionalidade_id === st.fn.id && b.tarefa_id === null && b.resolved_at === null) ? 1 : 0
    return [[{ ...st.fn, bloqueio_aberto: bloqueioAberto }], []]
  }
  if (nsql.includes('f.terminal_status FROM tarefas')) {
    const rows = st.tasks.map(t => ({ funcionalidade_id: t.funcionalidade_id, terminal_status: st.facts.get(t.id)?.terminal_status ?? null }))
    return [rows, []]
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
    // Espelha os DOIS NOT EXISTS do SQL real: bloqueio por tarefa e bloqueio da
    // FUNCIONALIDADE (tarefa_id NULL) — pedido só vira dispatch sem nenhum deles.
    const taskBlocked = (r: RequestRow) => st.bloqueioRows.some(b => b.tarefa_id === r.tarefa_id && b.resolved_at === null)
    const fnBlocked = (r: RequestRow) => {
      const fid = r.funcionalidade_id ?? st.tasks.find(t => t.id === r.tarefa_id)?.funcionalidade_id ?? null
      return fid != null && st.bloqueioRows.some(b => b.funcionalidade_id === fid && b.tarefa_id === null && b.resolved_at === null)
    }
    const groups = new Map<string, { repo_path: string; base_branch: string; requested_commit: string; task_id: string }>()
    for (const r of st.requests.filter(x => x.status === 'pending' && !taskBlocked(x) && !fnBlocked(x))) {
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
  // GF12: evidência da falha do gate (loadGateFailureEvidence)
  if (nsql.includes('FROM test_runs WHERE id=?')) return [st.gateEvidence ? [{ ...st.gateEvidence }] : [], []]
  if (nsql.includes('FROM test_failures')) return [[], []]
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
    if (nsql.includes('funcionalidade_id')) {
      // GF12 (§8.2.2): bloqueio DA FUNCIONALIDADE — tarefa_id/subtarefa_id NULL
      st.bloqueioRows.push({ id: ++st.bloqueios, tarefa_id: null, funcionalidade_id: Number(params[0]), block_reason: String(params[1]), block_command: String(params[2]), block_excerpt: String(params[3]), resolved_at: null })
      return [{ affectedRows: 1, insertId: st.bloqueios }, []]
    }
    if (nsql.includes("SELECT tarefa_id,NULL,'deploy_failed'")) {
      // Legado avulso (completeBatch): uma linha por request do lote
      const batchId = String(params[2])
      let affected = 0
      for (const r of st.requests.filter(x => x.batch_id === batchId)) {
        st.bloqueioRows.push({ id: ++st.bloqueios, tarefa_id: r.tarefa_id, funcionalidade_id: null, block_reason: 'deploy_failed', block_command: String(params[0]), block_excerpt: String(params[1]), resolved_at: null })
        affected++
      }
      return [{ affectedRows: affected, insertId: st.bloqueios }, []]
    }
    if (nsql.includes('FROM tarefas t')) {
      // blockTask: bloqueio por tarefa via external_id/id
      const task = st.tasks.find(t => t.external_id === String(params[3]) || String(t.id) === String(params[4]))
      if (task) st.bloqueioRows.push({ id: ++st.bloqueios, tarefa_id: task.id, funcionalidade_id: null, block_reason: String(params[0]), block_command: String(params[1]), block_excerpt: String(params[2]), resolved_at: null })
      return [{ affectedRows: task ? 1 : 0, insertId: st.bloqueios }, []]
    }
    // Demais formas por tarefa: VALUES (?, NULL, '<reason>', ?, ?, NOW())
    const reasonMatch = nsql.match(/VALUES \(\?, NULL, '([a-z_]+)'/)
    st.bloqueioRows.push({ id: ++st.bloqueios, tarefa_id: Number(params[0]), funcionalidade_id: null, block_reason: reasonMatch?.[1] ?? 'unknown', block_command: String(params[1]), block_excerpt: String(params[2]), resolved_at: null })
    return [{ affectedRows: 1, insertId: st.bloqueios }, []]
  }
  // GF12: tarefa de correção da funcionalidade (deployfix-<batchId>) — idempotente
  // por external_id; registra a tarefa no estado p/ retenção GF10 (bloco_incompleto)
  if (nsql.includes('INSERT INTO tarefas')) {
    const externalId = String(params[0])
    if (st.fixTasks.some(t => t.external_id === externalId)) return [{ affectedRows: 0, insertId: 0 }, []]
    const databaseId = 900 + st.fixTasks.length + 1
    st.fixTasks.push({ database_id: databaseId, external_id: externalId, projeto_id: Number(params[1]), titulo: String(params[2]), descricao: String(params[3]), funcionalidade_id: Number(params[4]) })
    // Subtarefa 3 (task-p2-1243): a autofix nasce NÃO pausada — paused_at NULL é
    // o que torna o TASK_RESUME_REQUESTED publicado junto claimável pelo
    // coordenador (antes, paused_at=NOW() fazia o resume nascer rejeitado — 1247).
    st.tasks.push({ id: databaseId, external_id: externalId, projeto_id: Number(params[1]), tipo: 'desenvolvimento', funcionalidade_id: Number(params[4]), paused_at: null })
    st.facts.set(databaseId, { terminal_status: null, analysis_started_at: null, clarification_pending_at: null, integration_confirmed_at: null, merge_commit_sha: null })
    return [{ affectedRows: 1, insertId: databaseId }, []]
  }
  // Alerta deduplicado por marcador (insertDeduplicatedChatMessage)
  if (nsql.includes('INSERT INTO tarefa_chats')) {
    const tarefaId = Number(params[0]); const texto = String(params[1])
    const marker = String(params[3]).replace(/^%/, '').replace(/%$/, '')
    if (st.chatRows.some(c => c.tarefa_id === tarefaId && c.texto.includes(marker))) return [{ affectedRows: 0, insertId: 0 }, []]
    st.chatRows.push({ tarefa_id: tarefaId, texto })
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
  // §8.2.5 novo: failBlockBatchAtomically retém na MESMA transação (não volta a
  // 'pending' despachável) — estado terminal explícito do loop 574/576.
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
  // GF12 (subtarefa 5): re-autorização da funcionalidade resolve os bloqueios
  // de funcionalidade abertos (tarefa_id NULL) — mesmo contrato SQL da API
  if (nsql.includes('UPDATE bloqueios SET resolved_at')) {
    const fnId = Number(params[0])
    let affected = 0
    for (const b of st.bloqueioRows) {
      if (b.funcionalidade_id === fnId && b.tarefa_id === null && b.resolved_at === null) { b.resolved_at = new Date().toISOString(); affected++ }
    }
    return [{ affectedRows: affected }, []]
  }
  // GF12: revogação da autorização de deploy do bloco (só a flag; guard por 1)
  if (nsql.includes('UPDATE funcionalidades SET deploy_autorizado=0')) {
    const before = st.fn.deploy_autorizado
    st.fn.deploy_autorizado = 0
    return [{ affectedRows: before === 1 ? 1 : 0 }, []]
  }
  // Re-autorização humana (toggle da subtarefa 5 religa a flag)
  if (nsql.includes('UPDATE funcionalidades SET deploy_autorizado=1')) {
    const before = st.fn.deploy_autorizado
    st.fn.deploy_autorizado = 1
    return [{ affectedRows: before === 0 ? 1 : 0 }, []]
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
let currentRepoPath = '/repo/gf12-e2e'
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
  const repository = new DeployRepository(pool as never, '/wt-gf12-e2e', {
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
// Helpers GF12
// ---------------------------------------------------------------------------

/** Divide por vírgulas de nível superior (ignora vírgulas em parênteses/strings). */
function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let current = ''
  for (const ch of text) {
    if (quote) { current += ch; if (ch === quote) quote = null; continue }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { parts.push(current.trim()); current = ''; continue }
    current += ch
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

/**
 * Guarda estrutural p/ `INSERT ... SELECT`: nº de colunas === nº de valores.
 * Regressão direta do defeito de contagem (11 valores × 10 colunas) que faria
 * o MySQL real rejeitar a criação da tarefa de correção (ER_WRONG_VALUE_COUNT).
 */
function expectInsertSelectBalanced(sql: string): void {
  const normalized = normSql(sql)
  const cols = normalized.match(/INSERT INTO [^(]+\(([^)]*)\)\s*SELECT/i)?.[1]
  const selectPart = normalized.split(/ SELECT /i)[1]
  expect(cols, `INSERT sem lista de colunas: ${sql}`).toBeTruthy()
  expect(selectPart, `INSERT sem SELECT: ${sql}`).toBeTruthy()
  const valsText = selectPart!.replace(/ WHERE NOT EXISTS .*$/i, '').replace(/ WHERE .*$/i, '')
  expect(splitTopLevel(valsText).length, `colunas × valores desbalanceados: ${sql}`).toBe(splitTopLevel(cols!).length)
}

afterEach(() => { vi.restoreAllMocks() })

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe('GF12 — E2E da falha definitiva do deploy por bloco (git real + pool stateful)', () => {
  it('Cenário A (código): gate vermelho → revogação + bloqueio da funcionalidade + tarefa de correção + retenção GF10; re-autorização re-dispatcha e o bloco conclui fix-forward (sem revert)', async () => {
    const fixture = await buildBlockFixture()
    currentRepoPath = fixture.repo
    const st = seedState(fixture)
    const console_ = captureConsole()
    const { consumer, repository, gate, remote, pool } = makeHarness(st, { flagOn: true, baseHead: fixture.baseHeadBefore })
    try {
      // ── Fase 1: dispatch → claim → compose real → gate enfileirado ──────
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf12-e2e-a-dispatch',
        payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
      }))
      expect(st.batches).toHaveLength(1)
      const batch = st.batches[0]!
      expect(batch.funcionalidade_id).toBe(FN_ID)
      expect(batch.status).toBe('pending')
      expect(batch.gate_job_id).toBe(GATE_JOB_ID)
      const M = batch.expected_commit
      expect(gate.enqueue).toHaveBeenCalledTimes(1)
      // compose não publica nada: origin/base intacta
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(fixture.baseHeadBefore)

      // gate pre_deploy VERMELHO no commit composto, com evidência real
      st.testRun = { status: 'failed', commit_sha: M, failures: 2 }
      st.gateEvidence = {
        exit_code: 2, status: 'failed', stdout: '',
        stderr: 'src/revisao/analise.ts(12,3): error TS2322: Type string is not assignable to number',
        build_command: BUILD_CMD, test_command: TEST_CMD,
      }

      // ── Fase 2: TEST_RUN_COMPLETED failed → completeBatch(false) atômico ─
      const failFrom = st.txLog.length
      await expect(consumer.handle(createQueueMessage({
        type: 'TEST_RUN_COMPLETED', taskId: 'task-101', executionId: 'gf12-e2e-a-gate-red',
        payload: { phase: 'pre_deploy', status: 'failed', jobId: GATE_JOB_ID, testRunId: 901 },
      }))).rejects.toThrow(/Gate pre_deploy do commit composto falhou/)

      // §8.2.2 — autorização revogada (exatamente 1×) + bloqueio DA FUNCIONALIDADE
      expect(st.fn.deploy_autorizado).toBe(0)
      expect(sqlsWith(st, 'UPDATE funcionalidades SET deploy_autorizado=0')).toHaveLength(1)
      expect(st.bloqueioRows).toHaveLength(1)
      expect(st.bloqueioRows[0]).toMatchObject({
        tarefa_id: null, funcionalidade_id: FN_ID,
        block_reason: 'feature_deploy_failed_code',
        block_command: `motor-v3:deploy:${batch.batch_id}`,
      })
      expect(st.bloqueioRows[0]!.block_excerpt).toContain('TS2322')
      expect(st.bloqueioRows[0]!.resolved_at).toBeNull()
      // supressão do caminho legado por tarefa (§8.2.2)
      expect(sqlsWith(st, "SELECT tarefa_id,NULL,'deploy_failed'")).toHaveLength(0)

      // §8.2.3 — tarefa de correção: SQL balanceado (colunas × valores),
      // idempotente por external_id, briefing completo, vinculada à funcionalidade
      const fixSqls = sqlsWith(st, 'INSERT INTO tarefas')
      expect(fixSqls).toHaveLength(1)
      expectInsertSelectBalanced(fixSqls[0]!)
      expect(st.fixTasks).toHaveLength(1)
      const fix = st.fixTasks[0]!
      expect(fix.external_id).toBe(`deployfix-${batch.batch_id}`)
      expect(fix.funcionalidade_id).toBe(FN_ID)
      expect(fix.titulo).toContain('Correção do deploy do bloco')
      expect(fix.descricao).toContain(FN_SLUG)
      expect(fix.descricao).toContain(batch.batch_id)
      expect(fix.descricao).toContain('TS2322')
      expect(fix.descricao).toContain('NÃO faça revert')
      // a tarefa de correção entra no bloco (facts sem terminal → retenção GF10)
      expect(st.tasks.some(t => t.external_id === fix.external_id && t.funcionalidade_id === FN_ID)).toBe(true)
      expect(st.facts.get(fix.database_id)?.terminal_status).toBeNull()

      // §8.2.5 — requests RETIDOS na MESMA transação: estado terminal explícito
      // `aguardando_bloco` sem batch (nunca mais 'pending' despachável)
      expect(st.requests.every(r => r.status === 'aguardando_bloco' && r.batch_id === null)).toBe(true)
      expect(st.requests.every(r => String(r.last_error ?? '').startsWith('aguardando_bloco:autorizacao_pendente'))).toBe(true)
      expect(st.requests.every(r => String(r.last_error ?? '').includes('deploy_bloco_codigo:'))).toBe(true)
      expect(batch.status).toBe('failed')

      // tarefas membros permanecem completed: sem TASK_BLOCKED, sem bloqueio próprio
      expect(outboxTypes(st).filter(t => t === 'TASK_BLOCKED')).toHaveLength(0)
      expect(outboxTypes(st).filter(t => t === 'TASK_DEPLOY_BLOCKED')).toHaveLength(2)
      expect(st.facts.get(101)?.terminal_status).toBe('completed')
      expect(st.facts.get(102)?.terminal_status).toBe('completed')
      expect(st.bloqueioRows.filter(b => b.tarefa_id !== null)).toHaveLength(0)

      // eventos: created/resume da correção; batch failed com classe no payload
      expect(st.outbox.filter(m => m.type === 'TASK_CREATED').map(m => m.taskId)).toEqual([`deployfix-${batch.batch_id}`])
      expect(st.outbox.filter(m => m.type === 'TASK_RESUME_REQUESTED').map(m => m.taskId)).toEqual([`deployfix-${batch.batch_id}`])
      const batchFailed = st.outbox.find(m => m.type === 'DEPLOY_BATCH_FAILED')
      expect(batchFailed?.payload).toMatchObject({ blockReason: 'feature_deploy_failed_code', falhaClasse: 'codigo' })

      // alerta dedup no chat de cada membro, com marcador por funcionalidade+batch
      expect(st.chatRows).toHaveLength(2)
      const marker = `[motor-v3:feature-deploy-failed:${FN_ID}:${batch.batch_id}]`
      expect(st.chatRows.map(c => c.tarefa_id).sort((a, b) => a - b)).toEqual([101, 102])
      expect(st.chatRows.every(c => c.texto.includes(marker) && c.texto.includes('TS2322'))).toBe(true)

      // ATOMICIDADE (§8.2.2): revogação → bloqueio → requeue → tarefa → chats
      // → commit único, na MESMA transação (sem begin intermediário/rollback)
      const idxRevoke = indexOfSql(st, 'UPDATE funcionalidades SET deploy_autorizado=0', failFrom)
      const idxBlock = indexOfSql(st, 'INSERT INTO bloqueios (tarefa_id,subtarefa_id,funcionalidade_id', failFrom)
      const idxRequeue = indexOfSql(st, "SET status='aguardando_bloco', batch_id=NULL", failFrom)
      const idxFix = indexOfSql(st, 'INSERT INTO tarefas', failFrom)
      const idxChat = indexOfSql(st, 'INSERT INTO tarefa_chats', failFrom)
      expect(idxRevoke).toBeGreaterThan(-1)
      expect(idxBlock).toBeGreaterThan(idxRevoke)
      expect(idxRequeue).toBeGreaterThan(idxBlock)
      expect(idxFix).toBeGreaterThan(idxRequeue)
      expect(idxChat).toBeGreaterThan(idxFix)
      const begins = st.txLog.map((e, i) => ({ kind: e.kind, i })).filter(x => x.kind === 'begin' && x.i >= failFrom)
      const beginIdx = begins.filter(x => x.i < idxRevoke).pop()!.i
      const commitIdx = st.txLog.findIndex((e, i) => i > idxChat && e.kind === 'commit')
      expect(commitIdx).toBeGreaterThan(idxChat)
      expect(begins.filter(x => x.i > beginIdx && x.i < commitIdx)).toHaveLength(0)
      expect(st.txLog.slice(beginIdx, commitIdx).filter(e => e.kind === 'rollback')).toHaveLength(0)

      // eco só após o commit; fix-forward: fluxo de falha não toca o git —
      // HEAD da base inalterado e worktree composto removido
      expect(console_.find('feature_deploy_failed_code')).toMatchObject({
        funcionalidadeId: FN_ID, batchId: batch.batch_id,
        fixTaskExternalId: `deployfix-${batch.batch_id}`, requestsReenfileirados: 2,
      })
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(fixture.baseHeadBefore)
      expect(existsSync(String(batch.workspace_path))).toBe(false)

      // ── Fase 3: ciclos seguintes são IDEMPOTENTES — a falha já reteu na
      // transação; nenhum dispatch sai e nenhuma transição de retenção ocorre ──
      const dispatchesBefore3 = outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_DISPATCH_REQUESTED').length
      await repository.enqueuePendingDispatches()
      expect(st.requests.every(r => r.status === 'aguardando_bloco' && r.batch_id === null)).toBe(true)
      expect(st.requests.every(r => String(r.last_error).startsWith('aguardando_bloco:autorizacao_pendente'))).toBe(true)
      expect(console_.events.filter(e => e.event === 'block_retention_applied')).toHaveLength(0)
      expect(outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_DISPATCH_REQUESTED').length).toBe(dispatchesBefore3)

      // ── Fase 4: re-autorização humana (caminho da subtarefa 5) ──────────
      await pool.query('UPDATE bloqueios SET resolved_at=NOW() WHERE funcionalidade_id=? AND resolved_at IS NULL AND tarefa_id IS NULL', [FN_ID])
      await pool.query('UPDATE funcionalidades SET deploy_autorizado=1,updated_at=NOW() WHERE id=?', [FN_ID])
      expect(st.bloqueioRows[0]!.resolved_at).not.toBeNull()
      expect(st.fn.deploy_autorizado).toBe(1)
      // tarefa de correção concluída pelo pipeline dev (fato terminal)
      st.facts.set(fix.database_id, { terminal_status: 'completed', analysis_started_at: null, clarification_pending_at: null, integration_confirmed_at: null, merge_commit_sha: null })
      const dispatchesBefore = outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_DISPATCH_REQUESTED').length
      await repository.enqueuePendingDispatches()
      // retenção libera sozinha: aguardando_bloco → pending + dispatch reenfileirado
      expect(st.requests.every(r => r.status === 'pending')).toBe(true)
      expect(console_.events.filter(e => e.event === 'block_released')).toHaveLength(2)
      expect(outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_DISPATCH_REQUESTED').length).toBeGreaterThan(dispatchesBefore)

      // ── Fase 5: re-deploy do bloco (M2) → gate verde → promote → sucesso ─
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf12-e2e-a-redispatch',
        payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
      }))
      expect(st.batches).toHaveLength(2)
      const batch2 = st.batches[1]!
      expect(batch2.funcionalidade_id).toBe(FN_ID)
      expect(batch2.status).toBe('pending')
      expect(gate.enqueue).toHaveBeenCalledTimes(2)
      const M2 = batch2.expected_commit
      const parents2 = git(['rev-list', '--parents', '-n', '1', M2], fixture.repo).split(/\s+/).slice(1)
      expect(parents2).toEqual([fixture.baseHeadBefore, fixture.featOriginTip])
      st.testRun = { status: 'passed', commit_sha: M2, failures: 0 }
      await consumer.handle(createQueueMessage({
        type: 'TEST_RUN_COMPLETED', taskId: 'task-101', executionId: 'gf12-e2e-a-gate-green',
        payload: { phase: 'pre_deploy', status: 'passed', jobId: GATE_JOB_ID, testRunId: 902 },
      }))
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(M2)
      expect(batch2.status).toBe('running')
      expect(remote.start).toHaveBeenCalledTimes(1)
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-101', executionId: 'gf12-e2e-a-result',
        payload: { batchId: batch2.batch_id, status: 'success' },
      }))

      // bloco concluído: batch/requests succeeded, funcionalidade concluida
      expect(batch2.status).toBe('succeeded')
      expect(st.requests.every(r => r.status === 'succeeded')).toBe(true)
      expect(st.fn.status).toBe('concluida')
      expect(console_.find('feature_block_completed')).toMatchObject({
        funcionalidadeId: FN_ID, batchId: batch2.batch_id, mergeCommitSha: M2, featureStatusUpdated: true,
      })
      // FIX-FORWARD: a base contém o código do bloco — 1 único merge publishado,
      // nenhum revert em todo o fluxo (árvore da ponta = base + feat)
      const tree = git(['ls-tree', '-r', '--name-only', `origin/${BASE_BRANCH}`], fixture.repo)
      expect(tree).toMatch(/task-a\.ts/)
      expect(tree).toMatch(/task-b\.ts/)
      expect(tree).toMatch(/base-note\.ts/)
      expect(git(['rev-list', '--first-parent', '--count', `${fixture.baseHeadBefore}..origin/${BASE_BRANCH}`], fixture.repo)).toBe('1')
      // revogação aconteceu 1× (na falha); religação 1× (humana) — nada automático
      expect(sqlsWith(st, 'UPDATE funcionalidades SET deploy_autorizado=0')).toHaveLength(1)
      expect(sqlsWith(st, 'UPDATE funcionalidades SET deploy_autorizado=1')).toHaveLength(1)
      // status derivado final das tarefas do bloco
      const resolver = new DerivedTaskStatusResolver(pool as never)
      expect(await resolver.resolve('task-101')).toBe('deployed')
      expect(await resolver.resolve('task-102')).toBe('deployed')
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 300_000)

  it('Cenário B (infraestrutura): script blue-green falha após o promote → revogação + bloqueio + alerta, SEM tarefa de correção; base mantém o merge (fix-forward)', async () => {
    const fixture = await buildBlockFixture()
    currentRepoPath = fixture.repo
    const st = seedState(fixture)
    const console_ = captureConsole()
    const { consumer, repository, remote } = makeHarness(st, { flagOn: true, baseHead: fixture.baseHeadBefore })
    try {
      // dispatch → compose → gate verde → promote publica M → remoto iniciado
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf12-e2e-b-dispatch',
        payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
      }))
      const batch = st.batches[0]!
      const M = batch.expected_commit
      st.testRun = { status: 'passed', commit_sha: M, failures: 0 }
      await consumer.handle(createQueueMessage({
        type: 'TEST_RUN_COMPLETED', taskId: 'task-101', executionId: 'gf12-e2e-b-gate',
        payload: { phase: 'pre_deploy', status: 'passed', jobId: GATE_JOB_ID, testRunId: 911 },
      }))
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(M)
      expect(batch.status).toBe('running')
      expect(remote.start).toHaveBeenCalledTimes(1)

      // script blue-green falha com diagnóstico de host (SSH/timeout → infra)
      const failFrom = st.txLog.length
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-101', executionId: 'gf12-e2e-b-result',
        payload: { batchId: batch.batch_id, status: 'failed', diagnostic: 'ssh: connect to host 192.168.1.13 port 22: Connection refused (ECONNREFUSED)' },
      }))

      // classe 'infraestrutura': revogação + bloqueio da funcionalidade, NUNCA tarefa
      expect(st.fn.deploy_autorizado).toBe(0)
      expect(sqlsWith(st, 'UPDATE funcionalidades SET deploy_autorizado=0')).toHaveLength(1)
      expect(st.bloqueioRows).toHaveLength(1)
      expect(st.bloqueioRows[0]).toMatchObject({
        tarefa_id: null, funcionalidade_id: FN_ID,
        block_reason: 'feature_deploy_failed_infra',
        block_command: `motor-v3:deploy:${batch.batch_id}`,
      })
      expect(st.bloqueioRows[0]!.block_excerpt).toContain('ECONNREFUSED')
      expect(st.fixTasks).toHaveLength(0)
      expect(sqlsWith(st, 'INSERT INTO tarefas')).toHaveLength(0)
      expect(outboxTypes(st).filter(t => t === 'TASK_CREATED')).toHaveLength(0)
      // alerta com o próximo passo de infra no chat de cada membro
      expect(st.chatRows).toHaveLength(2)
      expect(st.chatRows.every(c => c.texto.includes('Causa de infraestrutura'))).toBe(true)
      expect(st.chatRows.every(c => c.texto.includes(`[motor-v3:feature-deploy-failed:${FN_ID}:${batch.batch_id}]`))).toBe(true)

      // tarefas intactas; requests retidos na MESMA transação com diagnóstico
      // de infra (§8.2.5 novo: nunca mais 'pending' despachável)
      expect(st.facts.get(101)?.terminal_status).toBe('completed')
      expect(st.facts.get(102)?.terminal_status).toBe('completed')
      expect(outboxTypes(st).filter(t => t === 'TASK_BLOCKED')).toHaveLength(0)
      expect(outboxTypes(st).filter(t => t === 'TASK_DEPLOY_BLOCKED')).toHaveLength(2)
      expect(st.requests.every(r => r.status === 'aguardando_bloco' && r.batch_id === null)).toBe(true)
      expect(st.requests.every(r => String(r.last_error ?? '').startsWith('aguardando_bloco:'))).toBe(true)
      expect(st.requests.every(r => String(r.last_error ?? '').includes('deploy_bloco_infraestrutura:'))).toBe(true)
      const batchFailed = st.outbox.find(m => m.type === 'DEPLOY_BATCH_FAILED')
      expect(batchFailed?.payload).toMatchObject({ blockReason: 'feature_deploy_failed_infra', falhaClasse: 'infraestrutura' })

      // atomicidade: revogação e bloqueio na mesma transação do requeue
      const idxRevoke = indexOfSql(st, 'UPDATE funcionalidades SET deploy_autorizado=0', failFrom)
      const idxBlock = indexOfSql(st, 'INSERT INTO bloqueios (tarefa_id,subtarefa_id,funcionalidade_id', failFrom)
      const idxRequeue = indexOfSql(st, "SET status='aguardando_bloco', batch_id=NULL", failFrom)
      const begins = st.txLog.map((e, i) => ({ kind: e.kind, i })).filter(x => x.kind === 'begin' && x.i >= failFrom)
      const beginIdx = begins.filter(x => x.i < idxRevoke).pop()!.i
      const commitIdx = st.txLog.findIndex((e, i) => i > idxRequeue && e.kind === 'commit')
      expect(idxBlock).toBeGreaterThan(idxRevoke)
      expect(idxRequeue).toBeGreaterThan(idxBlock)
      expect(commitIdx).toBeGreaterThan(idxRequeue)
      expect(begins.filter(x => x.i > beginIdx && x.i < commitIdx)).toHaveLength(0)
      expect(st.txLog.slice(beginIdx, commitIdx).filter(e => e.kind === 'rollback')).toHaveLength(0)

      // eco estruturado (sem tarefa de correção)
      expect(console_.find('feature_deploy_failed_infra')).toMatchObject({
        funcionalidadeId: FN_ID, batchId: batch.batch_id,
        fixTaskExternalId: null, requestsReenfileirados: 2,
      })

      // FIX-FORWARD (§8.2.4): a base MANTÉM o merge publicado — nenhum revert;
      // evidência do promote preservada nos facts; funcionalidade não conclui
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(M)
      expect(git(['ls-tree', '-r', '--name-only', `origin/${BASE_BRANCH}`], fixture.repo)).toMatch(/task-a\.ts/)
      expect(st.facts.get(101)?.merge_commit_sha).toBe(M)
      expect(st.fn.status).toBe('em_andamento')
      expect(sqlsWith(st, "status='concluida'")).toHaveLength(0)

      // retenção GF10: pedidos já retidos pela falha; ciclo seguinte é
      // idempotente — sem tarefa de correção, o único motivo segue sendo a
      // autorização (nenhum bloco_incompleto entra no rótulo canônico)
      await repository.enqueuePendingDispatches()
      expect(st.requests.every(r => r.status === 'aguardando_bloco')).toBe(true)
      expect(st.requests.every(r => String(r.last_error).includes('autorizacao_pendente'))).toBe(true)
      expect(st.requests.every(r => !String(r.last_error).includes('bloco_incompleto'))).toBe(true)
      expect(console_.events.filter(e => e.event === 'block_retention_applied')).toHaveLength(0)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 240_000)

  it('Cenário C (transitória): base avançou desde o compose → defer+requeue; funcionalidade intocada (sem revogação, sem bloqueio, sem tarefa de correção)', async () => {
    const fixture = await buildBlockFixture()
    currentRepoPath = fixture.repo
    const st = seedState(fixture)
    const console_ = captureConsole()
    const { consumer, repository, remote } = makeHarness(st, { flagOn: true, baseHead: fixture.baseHeadBefore })
    try {
      await consumer.handle(createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf12-e2e-c-dispatch',
        payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
      }))
      const batch = st.batches[0]!
      const M = batch.expected_commit
      st.testRun = { status: 'passed', commit_sha: M, failures: 0 }
      // corrida: outro deploy avança origin/base após o compose
      const intruder = await advanceOriginBase(fixture)
      await consumer.handle(createQueueMessage({
        type: 'TEST_RUN_COMPLETED', taskId: 'task-101', executionId: 'gf12-e2e-c-gate',
        payload: { phase: 'pre_deploy', status: 'passed', jobId: GATE_JOB_ID, testRunId: 921 },
      }))

      // falha TRANSITÓRIA: lote adiado (não definitivo) — requeue com motivo estruturado
      expect(batch.status).toBe('failed')
      expect(batch.last_error).toContain('block_promote_stale_base')
      expect(git(['rev-parse', `origin/${BASE_BRANCH}`], fixture.repo)).toBe(intruder)
      expect(remote.start).not.toHaveBeenCalled()
      expect(st.requests.every(r => r.status === 'pending' && r.batch_id === null)).toBe(true)
      expect(st.outbox.filter(m => m.payload?.deferredReason === 'block_promote_stale_base')).toHaveLength(1)

      // GF12 NÃO se aplica: funcionalidade intocada — autorização mantida,
      // zero bloqueios, zero tarefas de correção, zero alertas de chat
      expect(st.fn.deploy_autorizado).toBe(1)
      expect(st.fn.status).toBe('em_andamento')
      expect(st.bloqueioRows).toHaveLength(0)
      expect(st.fixTasks).toHaveLength(0)
      expect(st.chatRows).toHaveLength(0)
      expect(sqlsWith(st, 'UPDATE funcionalidades')).toHaveLength(0)
      expect(sqlsWith(st, 'INSERT INTO bloqueios')).toHaveLength(0)
      expect(st.requests.every(r => !String(r.last_error ?? '').includes('deploy_bloco_'))).toBe(true)
      expect(console_.has('feature_deploy_failed_code')).toBe(false)
      expect(console_.has('feature_deploy_failed_infra')).toBe(false)

      // ciclo normal re-dispatcha sem retenção (bloco autorizado e completo)
      const dispatchesBefore = outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_DISPATCH_REQUESTED').length
      await repository.enqueuePendingDispatches()
      expect(st.requests.every(r => r.status === 'pending')).toBe(true)
      expect(outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_DISPATCH_REQUESTED').length).toBeGreaterThan(dispatchesBefore)
      expect(console_.events.filter(e => e.event === 'block_retention_applied')).toHaveLength(0)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 240_000)

  it('Cenário D (regressão byte a byte): lote avulso e bandeira desligada mantêm bloqueios por tarefa e não tocam funcionalidades', async () => {
    // Fixture sintética: claim/completeBatch não tocam git nem fs (só SQL)
    const fakeFixture: BlockFixture = {
      repo: '/repo/gf12-avulso', origin: '/repo/gf12-avulso-origin',
      taskASha: 'a'.repeat(40), taskBSha: 'b'.repeat(40),
      featOriginTip: 'c'.repeat(40), baseHeadBefore: 'd'.repeat(40),
    }
    currentRepoPath = fakeFixture.repo
    const reason = 'script blue-green informou falha'

    // ── D1: bandeira LIGADA, lote AVULSO (requests sem vínculo de função) ──
    {
      const st = seedState(fakeFixture, { linked: false })
      const console_ = captureConsole()
      const { repository } = makeHarness(st, { flagOn: true, baseHead: fakeFixture.baseHeadBefore })
      try {
        const claimed = await repository.claimBatch(createQueueMessage({
          type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf12-e2e-d1-claim',
          payload: { repository: fakeFixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fakeFixture.taskASha },
        }))
        expect(claimed).not.toBeNull()
        expect(claimed!.batch.funcionalidadeId).toBeNull()
        expect(claimed!.members).toHaveLength(2)
        const taskIds = await repository.completeBatch(claimed!.batch.batchId, false, reason, createQueueMessage({
          type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-101', executionId: 'gf12-e2e-d1-result',
          payload: { batchId: claimed!.batch.batchId, status: 'failed' },
        }))
        expect(taskIds).toHaveLength(2)
        // bloqueios LEGADOS por tarefa (deploy_failed), nunca por funcionalidade
        expect(st.bloqueioRows).toHaveLength(2)
        expect(st.bloqueioRows.map(b => b.tarefa_id).sort((a, b) => Number(a) - Number(b))).toEqual([101, 102])
        expect(st.bloqueioRows.every(b => b.block_reason === 'deploy_failed' && b.funcionalidade_id === null)).toBe(true)
        expect(sqlsWith(st, 'INSERT INTO bloqueios (tarefa_id,subtarefa_id,funcionalidade_id')).toHaveLength(0)
        // requests failed + TASK_BLOCKED por membro (Monitor-Resolvedor assume)
        expect(st.requests.every(r => r.status === 'failed' && r.last_error === reason)).toBe(true)
        expect(outboxTypes(st).filter(t => t === 'TASK_BLOCKED')).toHaveLength(2)
        expect(outboxTypes(st).filter(t => t === 'TASK_DEPLOY_BLOCKED')).toHaveLength(2)
        const batchFailed = st.outbox.find(m => m.type === 'DEPLOY_BATCH_FAILED')
        expect(batchFailed?.payload?.blockReason).toBeUndefined()
        expect(batchFailed?.payload?.falhaClasse).toBeUndefined()
        // zero interação com funcionalidades/GF12
        expect(sqlsWith(st, 'UPDATE funcionalidades')).toHaveLength(0)
        expect(sqlsWith(st, 'INSERT INTO tarefas')).toHaveLength(0)
        expect(sqlsWith(st, 'INSERT INTO tarefa_chats')).toHaveLength(0)
        expect(st.fn.deploy_autorizado).toBe(1)
        expect(console_.has('feature_deploy_failed_code')).toBe(false)
        expect(console_.has('feature_deploy_failed_infra')).toBe(false)
      } finally { console_.restore() }
    }

    // ── D2: bandeira DESLIGADA com requests vinculados → no-op byte a byte ──
    {
      const st = seedState(fakeFixture)
      const console_ = captureConsole()
      const { repository } = makeHarness(st, { flagOn: false, baseHead: fakeFixture.baseHeadBefore })
      try {
        const claimed = await repository.claimBatch(createQueueMessage({
          type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId: 'gf12-e2e-d2-claim',
          payload: { repository: fakeFixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fakeFixture.taskASha },
        }))
        expect(claimed!.batch.funcionalidadeId).toBeNull()
        // claim sem NENHUMA query de bloco (guarda GF10 desligada)
        expect(sqlsWith(st, 'id,status,sync_state,last_synced_base_sha')).toHaveLength(0)
        expect(sqlsWith(st, 'f.terminal_status FROM tarefas')).toHaveLength(0)
        await repository.completeBatch(claimed!.batch.batchId, false, reason, createQueueMessage({
          type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-101', executionId: 'gf12-e2e-d2-result',
          payload: { batchId: claimed!.batch.batchId, status: 'failed' },
        }))
        // falha idêntica ao legado: bloqueios por tarefa, funcionalidade intocada
        expect(st.bloqueioRows).toHaveLength(2)
        expect(st.bloqueioRows.every(b => b.block_reason === 'deploy_failed' && b.funcionalidade_id === null)).toBe(true)
        expect(st.requests.every(r => r.status === 'failed')).toBe(true)
        expect(sqlsWith(st, 'UPDATE funcionalidades')).toHaveLength(0)
        expect(sqlsWith(st, 'INSERT INTO tarefas')).toHaveLength(0)
        expect(st.fn.deploy_autorizado).toBe(1)
        expect(console_.has('feature_deploy_failed_code')).toBe(false)
        expect(console_.has('feature_deploy_failed_infra')).toBe(false)
      } finally { console_.restore() }
    }
  }, 120_000)

  it('Cenário E (loop de merge conflict — incidente vitrine-ia): concluída + bloqueio aberto retém na falha; 3 ciclos não criam batch novo; liberação só humana', async () => {
    // Reprodução fiel do incidente: funcionalidade 3 estava CONCLUÍDA (o bypass
    // 'concluida' do evaluateBlockDrain era a porta do loop 574/576) e o merge
    // da feat do bloco conflita de verdade com a base.
    const fixture = await buildBlockFixture({ conflict: true })
    currentRepoPath = fixture.repo
    const st = seedState(fixture, { fnStatus: 'concluida' })
    const console_ = captureConsole()
    const { consumer, repository, pool } = makeHarness(st, { flagOn: true, baseHead: fixture.baseHeadBefore })
    const dispatchMsg = (executionId: string) => createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-101', executionId,
      payload: { repository: fixture.repo, baseBranch: BASE_BRANCH, expectedCommit: fixture.taskASha },
    })
    const dispatchCount = () => outboxTypes(st).filter(t => t === 'DEPLOY_BATCH_DISPATCH_REQUESTED').length
    try {
      // 1) dispatch inicial: sem bloqueio ainda, o bypass 'concluida' drena e o
      //    batch é composto — o merge real da feat conflita com a base.
      await expect(consumer.handle(dispatchMsg('gf12-e2e-e-dispatch'))).rejects.toThrow(/block_batch_merge_conflict/)
      expect(st.batches).toHaveLength(1)
      const batch = st.batches[0]!
      expect(batch.status).toBe('failed')
      // GF12 classe código: revogação + bloqueio da FUNCIONALIDADE + tarefa aberta
      expect(st.fn.deploy_autorizado).toBe(0)
      expect(st.bloqueioRows).toHaveLength(1)
      expect(st.bloqueioRows[0]).toMatchObject({
        tarefa_id: null, funcionalidade_id: FN_ID, block_reason: 'feature_deploy_failed_code',
      })
      expect(st.fixTasks).toHaveLength(1)
      // critério de aceite: requests saem de running para estado terminal
      // EXPLÍCITO e estável na MESMA transação — nunca 'pending' despachável
      expect(st.requests.every(r => r.status === 'aguardando_bloco' && r.batch_id === null)).toBe(true)
      expect(st.requests.every(r => String(r.last_error).startsWith('aguardando_bloco:autorizacao_pendente'))).toBe(true)
      expect(st.requests.every(r => String(r.last_error).includes('deploy_bloco_codigo:block_batch_merge_conflict'))).toBe(true)

      // 2) TRÊS ciclos consecutivos de dispatch: nenhum batch novo, nenhum
      //    re-dispatch, nenhum request volta a running/pending.
      for (let ciclo = 0; ciclo < 3; ciclo++) {
        const before = dispatchCount()
        const emitted = await repository.enqueuePendingDispatches()
        expect(emitted).toBe(0)
        expect(dispatchCount()).toBe(before)
        // porta bruta: mensagem de dispatch reentregue/desconhecida → claim não
        // encontra candidata pendente e nenhum batch é inserido
        await consumer.handle(dispatchMsg(`gf12-e2e-e-cycle-${ciclo}`))
        expect(st.batches).toHaveLength(1)
        expect(st.requests.every(r => r.status === 'aguardando_bloco' && r.batch_id === null)).toBe(true)
      }

      // 3) Regressão da porta vazada (legado): pedidos artificialmente de volta
      //    a 'pending' com o bloqueio da funcionalidade ABERTO — a retenção GF10
      //    segura ANTES do dispatch e o bypass 'concluida' não drena mais.
      for (const r of st.requests) { r.status = 'pending'; r.last_error = null }
      const beforeLeak = dispatchCount()
      await repository.enqueuePendingDispatches()
      expect(st.requests.every(r => r.status === 'aguardando_bloco')).toBe(true)
      expect(console_.events.filter(e => e.event === 'block_retention_applied')).toHaveLength(2)
      expect(dispatchCount()).toBe(beforeLeak)
      await consumer.handle(dispatchMsg('gf12-e2e-e-leak'))
      expect(st.batches).toHaveLength(1)

      // 4) Liberação humana (mesmo caminho da fase 4 do cenário A): resolve o
      //    bloqueio + re-autoriza + tarefa de correção concluída → UM retry por
      //    decisão humana. O conflito ainda real falha e RETÉM de novo — o loop
      //    nunca volta a ser automático.
      await pool.query('UPDATE bloqueios SET resolved_at=NOW() WHERE funcionalidade_id=? AND resolved_at IS NULL AND tarefa_id IS NULL', [FN_ID])
      await pool.query('UPDATE funcionalidades SET deploy_autorizado=1,updated_at=NOW() WHERE id=?', [FN_ID])
      const fix = st.fixTasks[0]!
      st.facts.set(fix.database_id, { terminal_status: 'completed', analysis_started_at: null, clarification_pending_at: null, integration_confirmed_at: null, merge_commit_sha: null })
      await repository.enqueuePendingDispatches()
      expect(st.requests.every(r => r.status === 'pending')).toBe(true)
      expect(console_.events.filter(e => e.event === 'block_released')).toHaveLength(2)
      expect(dispatchCount()).toBeGreaterThan(beforeLeak)
      await expect(consumer.handle(dispatchMsg('gf12-e2e-e-human-retry'))).rejects.toThrow(/block_batch_merge_conflict/)
      expect(st.batches).toHaveLength(2)
      expect(st.requests.every(r => r.status === 'aguardando_bloco' && r.batch_id === null)).toBe(true)

      // 5) Ciclo pós-retry humano: idempotente de novo — nenhum batch extra sem
      //    nova decisão humana, e o motor NUNCA religa a autorização sozinho.
      const afterHuman = dispatchCount()
      await repository.enqueuePendingDispatches()
      expect(dispatchCount()).toBe(afterHuman)
      expect(st.batches).toHaveLength(2)
      expect(sqlsWith(st, 'UPDATE funcionalidades SET deploy_autorizado=1')).toHaveLength(1)
      expect(st.fn.deploy_autorizado).toBe(0)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 300_000)
})
