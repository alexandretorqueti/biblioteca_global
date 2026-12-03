// @vitest-environment node
/**
 * GF8 (subtarefa 2) — hook pós-deploy no DeployConsumer (receiveResult + reconcile).
 *
 * Provas (§6.2/§9 GF8):
 * 1. deploy confirmado via `DEPLOY_BATCH_RESULT_RECEIVED` (success) e via
 *    `reconcile` (remote `success`) dispara `runFeatureSyncSweep` exatamente 1x
 *    com o projeto do batch resolvido por `batchProjectForFeatureSync` (espião no deps);
 * 2. varredura que lança no meio: nada propaga ao consumidor, `completeBatch`
 *    permanece o único evento de estado (batch/tarefas `deployed`),
 *    `cleanupWorktrees` continua executando e o erro aparece só no log
 *    estruturado `feature_sync_sweep_failed` — "deploy segue deployed";
 * 3. deploy com status failed (resultado e reconcile) NÃO dispara varredura;
 * 4. ponta a ponta com repositório git temporário real via hook: merge limpo
 *    atualiza `last_synced_base_sha`; conflito aborta limpo e marca
 *    `sync_state='conflict'`; falha injetada no meio não suja o repo; o deploy
 *    permanece `deployed` em todos os cenários;
 * 5. sem pool injetado (consumidores legados/testes antigos): skip estruturado,
 *    nenhum acesso a git/DB de varredura.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeployConsumer, type FeatureSweepDeps } from '../src/deploy/DeployConsumer.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

const BASE = 'base-desenvolvimento'
const PROJECT = 'projeto-gf8'
const BATCH = 'batch-gf8-hook'

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Fakes de consumidor (recursos do hook: projeto do batch, completeBatch, cleanup)
// ---------------------------------------------------------------------------

interface BatchProject {
  projectSlug: string; repoPath: string
  repoPathHost: string | null; projectLayout: 'monorepo' | 'standalone'
}

interface HarnessOptions {
  project?: BatchProject | null
  featureSweep?: FeatureSweepDeps
  batchOverrides?: Partial<DeployBatch>
}

function createHarness(options: HarnessOptions = {}) {
  const project: BatchProject | null = options.project === undefined
    ? { projectSlug: PROJECT, repoPath: '/repo/gf8', repoPathHost: '/host/repo/gf8', projectLayout: 'monorepo' }
    : options.project
  const completeBatch = vi.fn(async () => ['task-1', 'task-2'])
  const batchProjectForFeatureSync = vi.fn(async () => project)
  const cleanup = vi.fn(async () => ({ artifactSalvage: [] }))
  const repository = {
    completeBatch,
    batchProjectForFeatureSync,
    integrationBranchesAwaitingBaseSync: vi.fn(async () => []),
    repoPathForTask: vi.fn(async () => '/repo/gf8'),
    runningBatches: vi.fn(async (): Promise<DeployBatch[]> => [{
      batchId: BATCH,
      repoPath: '/repo/gf8',
      baseBranch: BASE,
      expectedCommit: 'abc1234567890',
      status: 'running',
      remotePid: '12345',
      remoteStatusPath: '/tmp/status-gf8',
      startedAt: new Date(),
      workspacePath: null,
      gateJobId: null,
      ...options.batchOverrides,
    }]),
  }
  const worktrees = { cleanup }
  const remote = { status: vi.fn(async () => ({ state: 'success' as const, status: 0, diagnostic: null })) }
  const entries: Array<Record<string, unknown>> = []
  const logger = { append: vi.fn(async (entry: Record<string, unknown>) => { entries.push(entry) }) }
  const consumer = new DeployConsumer(
    repository as never, {} as never, remote as never, logger as never,
    undefined, undefined, undefined, undefined,
    worktrees as never, undefined, undefined, undefined, undefined, undefined, undefined,
    options.featureSweep ?? {},
  )
  return { consumer, repository, completeBatch, batchProjectForFeatureSync, cleanup, remote, entries }
}

function resultMessage(status: 'success' | 'failed'): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-1',
    executionId: `deploy-result-${status}`, payload: { batchId: BATCH, status },
  })
}

function reconcileMessage(): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_RECONCILIATION_REQUESTED', taskId: 'system',
    executionId: `deploy-reconcile-${BATCH}`, payload: { batchId: BATCH },
  })
}

const SWEEP_RESULT_DISABLED = {
  enabled: false as const, skipped: 'flag_desativada' as const,
  planned: 0, synced: [], conflicts: [], failures: [],
}

// ---------------------------------------------------------------------------
// Parte A — hook com espião no deps (sem git real)
// ---------------------------------------------------------------------------

describe('DeployConsumer GF8 hook — receiveResult confirmação dispara a varredura', () => {
  it('deploy confirmado via resultado: runFeatureSyncSweep 1x com o projeto do batch', async () => {
    const runSweep = vi.fn(async () => SWEEP_RESULT_DISABLED)
    const pool = { query: vi.fn() } as never
    const h = createHarness({ featureSweep: { pool, runSweep } })

    await h.consumer.handle(resultMessage('success'))

    expect(runSweep).toHaveBeenCalledTimes(1)
    const [passedPool, passedInput] = runSweep.mock.calls[0]!
    expect(passedPool).toBe(pool)
    expect(passedInput).toEqual({
      projectSlug: PROJECT, repoPath: '/repo/gf8',
      repoPathHost: '/host/repo/gf8', projectLayout: 'monorepo',
    })
    expect(h.batchProjectForFeatureSync).toHaveBeenCalledWith(BATCH)
    // evento estruturado de conclusão
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
  })

  it('deploy confirmado via reconcile: runFeatureSyncSweep 1x com o projeto do batch', async () => {
    const runSweep = vi.fn(async () => SWEEP_RESULT_DISABLED)
    const h = createHarness({ featureSweep: { pool: {} as never, runSweep } })

    await h.consumer.handle(reconcileMessage())

    expect(runSweep).toHaveBeenCalledTimes(1)
    expect(runSweep.mock.calls[0]![1]).toMatchObject({ projectSlug: PROJECT, repoPath: '/repo/gf8' })
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
  })

  it('resultado failed NÃO dispara varredura (regra: só sucesso confirmado)', async () => {
    const runSweep = vi.fn(async () => SWEEP_RESULT_DISABLED)
    const h = createHarness({ featureSweep: { pool: {} as never, runSweep } })

    await h.consumer.handle(resultMessage('failed'))

    expect(runSweep).not.toHaveBeenCalled()
    expect(h.batchProjectForFeatureSync).not.toHaveBeenCalled()
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, false, 'script blue-green informou falha', expect.anything())
    // em falha nada é limpo nem varrido (decisão: preservar para investigação)
    expect(h.cleanup).not.toHaveBeenCalled()
  })

  it('reconcile com script failed NÃO dispara varredura', async () => {
    const runSweep = vi.fn(async () => SWEEP_RESULT_DISABLED)
    const h = createHarness({ featureSweep: { pool: {} as never, runSweep } })
    h.remote.status.mockResolvedValue({ state: 'failed', status: 1, diagnostic: 'exit 1' } as never)

    await h.consumer.handle(reconcileMessage())

    expect(runSweep).not.toHaveBeenCalled()
    expect(h.batchProjectForFeatureSync).not.toHaveBeenCalled()
  })

  it('reconcile não-terminal (reagendamento) NÃO dispara varredura', async () => {
    const runSweep = vi.fn(async () => SWEEP_RESULT_DISABLED)
    const h = createHarness({ featureSweep: { pool: {} as never, runSweep } })
    h.remote.status.mockResolvedValue({ state: 'active', status: null, diagnostic: null } as never)
    Object.assign(h.repository, { scheduleReconciliation: vi.fn(async () => undefined) })

    await h.consumer.handle(reconcileMessage())

    expect(runSweep).not.toHaveBeenCalled()
    expect(h.completeBatch).not.toHaveBeenCalled()
  })

  it('projeto não resolvido para o lote: skip estruturado, executor não é chamado', async () => {
    const runSweep = vi.fn(async () => SWEEP_RESULT_DISABLED)
    const h = createHarness({ project: null, featureSweep: { pool: {} as never, runSweep } })
    const logged = captureConsole('log')

    await h.consumer.handle(resultMessage('success'))

    expect(runSweep).not.toHaveBeenCalled()
    expect(logged.lines.some(line => line.includes('"feature_sync_sweep_skipped"') && line.includes('projeto_nao_resolvido'))).toBe(true)
  })

  it('sem pool injetado (constructores legados): skip sem tocar repository/git', async () => {
    const runSweep = vi.fn(async () => SWEEP_RESULT_DISABLED)
    const h = createHarness({ featureSweep: { runSweep } })
    const logged = captureConsole('log')

    await h.consumer.handle(resultMessage('success'))

    expect(runSweep).not.toHaveBeenCalled()
    expect(h.batchProjectForFeatureSync).not.toHaveBeenCalled()
    expect(logged.lines.some(line => line.includes('pool_indisponivel'))).toBe(true)
    // fluxo histórico intacto: cleanup continuou
    expect(h.cleanup).toHaveBeenCalled()
  })

  it('ACEITE "deploy segue deployed": varredura que lança no meio não propaga, não muda estado e não impede cleanup', async () => {
    const runSweep = vi.fn(async () => { throw new Error('git worktree explodeu no meio') })
    const h = createHarness({ featureSweep: { pool: {} as never, runSweep } })
    const errored = captureConsole('error')

    // o consumidor RESOLVE — nada vaza para a fila/dead-letter
    await expect(h.consumer.handle(resultMessage('success'))).resolves.toBeUndefined()

    expect(h.completeBatch).toHaveBeenCalledTimes(1)
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
    // nenhuma reabertura/derrogação do lote confirmado
    expect(h.completeBatch.mock.calls.every(call => call[1] === true)).toBe(true)
    // limpeza best-effort existente segue executando
    expect(h.cleanup).toHaveBeenCalledTimes(2)
    // erro aparece SOMENTE como evento estruturado
    const failed = errored.lines.find(line => line.includes('feature_sync_sweep_failed'))
    expect(failed).toBeDefined()
    const parsed = JSON.parse(failed!.slice(failed!.indexOf('{')))
    expect(parsed).toMatchObject({ event: 'feature_sync_sweep_failed', batchId: BATCH, projectSlug: PROJECT })
    expect(String(parsed.error)).toContain('explodeu no meio')
  })

  it('throw do resolver de projeto também fica isolado no log estruturado', async () => {
    const runSweep = vi.fn(async () => SWEEP_RESULT_DISABLED)
    const h = createHarness({ featureSweep: { pool: {} as never, runSweep } })
    h.repository.batchProjectForFeatureSync = vi.fn(async () => { throw new Error('boom no SQL') }) as never
    const errored = captureConsole('error')

    await expect(h.consumer.handle(resultMessage('success'))).resolves.toBeUndefined()

    expect(runSweep).not.toHaveBeenCalled()
    expect(errored.lines.some(line => line.includes('feature_sync_sweep_failed') && line.includes('boom no SQL'))).toBe(true)
  })
})

function captureConsole(method: 'log' | 'warn' | 'error') {
  const lines: string[] = []
  vi.spyOn(console, method).mockImplementation(((...args: unknown[]) => {
    lines.push(String(args[0] ?? ''))
  }) as never)
  return { lines }
}

// ---------------------------------------------------------------------------
// Parte B — ponta a ponta via hook: git real em repo temporário + pool fake
// ---------------------------------------------------------------------------

interface FuncionalidadeState {
  id: number
  project_slug: string
  slug: string
  base_branch: string
  status: string
  sync_state: string
  last_synced_base_sha: string | null
}

/** Pool fake nos SQL canônicos do executor (padrão feature-sync-exec.test.ts). */
function createFakeDb(options: { flag?: string | null; funcionalidades: FuncionalidadeState[]; failOn?: 'update-sha' | 'select-func' }) {
  const holders: Record<string, string> = {}
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).trim()
    calls.push({ sql: s, params })
    if (options.failOn === 'select-func' && s.startsWith('SELECT id, slug')) throw new Error('pool caiu no SELECT')
    if (s.startsWith('SELECT valor FROM motor_configuracoes')) {
      return [options.flag == null ? [] : [{ valor: options.flag }], []]
    }
    if (s.startsWith('INSERT INTO motor_queue_leadership')) {
      const key = String(params[0]); const holder = String(params[1])
      if (!holders[key] || holders[key] === holder) holders[key] = holder
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('SELECT holder_id FROM motor_queue_leadership')) {
      const holder = holders[String(params[0])]
      return [holder ? [{ holder_id: holder }] : [], []]
    }
    if (s.startsWith('UPDATE motor_queue_leadership')) {
      const key = String(params[0]); const holder = String(params[1])
      if (holders[key] === holder) delete holders[key]
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('SELECT id, slug') && s.includes('FROM funcionalidades')) {
      const projectSlug = String(params[0])
      return [options.funcionalidades.filter(row => row.project_slug === projectSlug && row.status === 'em_andamento'), []]
    }
    if (s.startsWith('UPDATE funcionalidades SET last_synced_base_sha')) {
      if (options.failOn === 'update-sha') throw new Error('UPDATE funcionais falhou (injeção)')
      const row = options.funcionalidades.find(candidate => candidate.id === Number(params[2]))
      if (row) { row.last_synced_base_sha = String(params[0]); row.sync_state = String(params[1]) }
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('UPDATE funcionalidades SET sync_state')) {
      const row = options.funcionalidades.find(candidate => candidate.id === Number(params[1]))
      if (row) row.sync_state = String(params[0])
      return [{ affectedRows: 1 }, []]
    }
    throw new Error(`SQL inesperado no mock: ${s.slice(0, 90)}`)
  })
  return { query, calls, holders, funcionalidades: options.funcionalidades }
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

interface GitEnv { root: string; origin: string; repo: string; baseTip: string }

async function createEnv(): Promise<GitEnv> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-gf8-hook-'))
  temporaryPaths.push(root)
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  await execFileAsync('git', ['init', '--bare', '-b', BASE, origin])
  await execFileAsync('git', ['clone', '--quiet', origin, repo])
  await git(['config', 'user.email', 'test@example.invalid'], repo)
  await git(['config', 'user.name', 'Motor v3 test'], repo)
  await writeFile(join(repo, 'shared.txt'), 'v1\n')
  await git(['add', '.'], repo)
  await git(['commit', '-m', 'base-1'], repo)
  await git(['push', '--quiet', '-u', 'origin', BASE], repo)
  return { root, origin, repo, baseTip: await git(['rev-parse', 'HEAD'], repo) }
}

/** Cria feat/<slug> divergente da base (conteúdo idêntico = limpo; diferente = conflito). */
async function addFeature(env: GitEnv, slug: string, files: Record<string, string>): Promise<string> {
  const branch = `feat/${slug}`
  const wt = join(env.root, `wt-${slug}`)
  await git(['worktree', 'add', '--quiet', '-b', branch, wt, BASE], env.repo)
  await git(['config', 'user.email', 'test@example.invalid'], wt)
  await git(['config', 'user.name', 'Motor v3 test'], wt)
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(wt, name), content)
    await git(['add', name], wt)
    await git(['commit', '-m', `feat ${name}`], wt)
  }
  await git(['push', '--quiet', 'origin', branch], wt)
  const tip = await git(['rev-parse', 'HEAD'], wt)
  await git(['worktree', 'remove', '--force', wt], env.repo)
  return tip
}

async function advanceBase(env: GitEnv, name: string, content: string): Promise<string> {
  await writeFile(join(env.repo, name), content)
  await git(['add', name], env.repo)
  await git(['commit', '-m', `base: ${name}`], env.repo)
  await git(['push', '--quiet', 'origin', BASE], env.repo)
  return git(['rev-parse', 'HEAD'], env.repo)
}

async function originRefSha(env: GitEnv, ref: string): Promise<string> {
  return git(['ls-remote', 'origin', ref], env.repo).then(out => out.split(/\s+/)[0] ?? '')
}

function makeEntity(overrides: Partial<FuncionalidadeState> = {}): FuncionalidadeState {
  return {
    id: 1, project_slug: PROJECT, slug: 'piloto', base_branch: BASE,
    status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: null,
    ...overrides,
  }
}

/** Harness e2e: consumidor real + executor real (git) + pool fake (entidade). */
function createE2EHarness(env: GitEnv, db: ReturnType<typeof createFakeDb>) {
  return createHarness({
    project: { projectSlug: PROJECT, repoPath: env.repo, repoPathHost: null, projectLayout: 'monorepo' },
    featureSweep: { pool: db as unknown as never },
  })
}

describe('DeployConsumer GF8 hook — ponta a ponta com repo temporário', () => {
  it('merge limpo via receiveResult: sha atualizado no registro, feat avança no origin, deploy segue deployed', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'feat.txt': 'trabalho\n' })
    const newBase = await advanceBase(env, 'base-novo.txt', 'deploy\n')
    const entidade = makeEntity({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade] })
    const h = createE2EHarness(env, db)

    await h.consumer.handle(resultMessage('success'))

    // critério §9 GF8: merge limpo atualiza sha com sync_state=ok
    expect(entidade.last_synced_base_sha).toBe(newBase)
    expect(entidade.sync_state).toBe('ok')
    // feat avançou no remoto com merge commit contendo a base nova
    const pushed = await originRefSha(env, 'feat/piloto')
    expect(pushed).not.toBe(featTip)
    await expect(git(['merge-base', '--is-ancestor', newBase, pushed], env.repo)).resolves.toBe('')
    expect(await git(['show', `${pushed}:base-novo.txt`], env.repo)).toBe('deploy')
    // deploy confirmado permanece intacto: único completeBatch com success=true
    expect(h.completeBatch).toHaveBeenCalledTimes(1)
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
    // repo do lote limpo: nenhuma worktree scratch sobreviveu ao hook
    expect(await git(['status', '--porcelain'], env.repo)).toBe('')
    const leftovers = (await readdir(env.repo)).filter(name => name.startsWith('.motor-feature-sync-'))
    expect(leftovers).toHaveLength(0)
  })

  it('conflito via reconcile success: merge --abort limpo, sync_state=conflict, sha intacto, alerta log-only, deploy segue deployed', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'shared.txt': 'lado-feat\n' })
    await advanceBase(env, 'shared.txt', 'lado-base\n')
    const entidade = makeEntity({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade] })
    const h = createE2EHarness(env, db)
    const warned = captureConsole('warn')

    await h.consumer.handle(reconcileMessage())

    // conflito: aborta limpo e marca; sha NÃO avança
    expect(entidade.sync_state).toBe('conflict')
    expect(entidade.last_synced_base_sha).toBe(env.baseTip)
    // feat intacta no remoto (abort antes de qualquer commit/push)
    expect(await originRefSha(env, 'feat/piloto')).toBe(featTip)
    // working tree do repo limpo, sem resíduo de merge nem scratch
    expect(await git(['status', '--porcelain'], env.repo)).toBe('')
    expect(await git(['worktree', 'list'], env.repo)).not.toContain('.motor-feature-sync-')
    // alerta de conflito log-only com os arquivos em conflito
    const alertLine = warned.lines.find(line => line.includes('"feature_sync_conflict"'))
    expect(alertLine).toBeDefined()
    const alert = JSON.parse(alertLine!.slice(alertLine!.indexOf('{')))
    expect(alert).toMatchObject({ event: 'feature_sync_conflict', batchId: BATCH, slug: 'piloto', branch: 'feat/piloto' })
    expect(alert.arquivos).toEqual(['shared.txt'])
    // deploy segue deployed: nada após o hook altera o lote
    expect(h.completeBatch).toHaveBeenCalledTimes(1)
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
  })

  it('falha injetada no meio (UPDATE do sha cai): repo limpo, nenhuma escrita, deploy segue deployed', async () => {
    const env = await createEnv()
    await addFeature(env, 'piloto', { 'feat.txt': 'trabalho\n' })
    await advanceBase(env, 'base-novo.txt', 'deploy\n')
    const entidade = makeEntity({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade], failOn: 'update-sha' })
    const h = createE2EHarness(env, db)
    const errored = captureConsole('error')

    await expect(h.consumer.handle(resultMessage('success'))).resolves.toBeUndefined()

    // falha por feature é isolada no executor (failure), sem UPDATE: entidade intacta
    expect(entidade.last_synced_base_sha).toBe(env.baseTip)
    expect(entidade.sync_state).toBe('ok')
    // repo não foi sujo: sem scratch, sem MERGE_HEAD, status limpo
    expect(await git(['status', '--porcelain'], env.repo)).toBe('')
    const leftovers = (await readdir(env.repo)).filter(name => name.startsWith('.motor-feature-sync-'))
    expect(leftovers).toHaveLength(0)
    // evento estruturado: completed com 1 failure (deploy intocado)
    expect(errored.lines.join('\n')).not.toContain('feature_sync_sweep_failed')
    // o fluxo do consumidor seguiu normal: cleanup rodou e o lote continua confirmado
    expect(h.cleanup).toHaveBeenCalledTimes(2)
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
  })

  it('pool que lança no SELECT de funcionalidades: varredura falha isolada, consumidor resolve e deploy segue deployed', async () => {
    const env = await createEnv()
    await addFeature(env, 'piloto', { 'feat.txt': 'trabalho\n' })
    await advanceBase(env, 'base-novo.txt', 'deploy\n')
    const db = createFakeDb({ flag: '1', funcionalidades: [makeEntity()], failOn: 'select-func' })
    const h = createE2EHarness(env, db)
    const errored = captureConsole('error')

    await expect(h.consumer.handle(resultMessage('success'))).resolves.toBeUndefined()

    expect(errored.lines.some(line => line.includes('feature_sync_sweep_failed') && line.includes('pool caiu no SELECT'))).toBe(true)
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
    expect(await git(['status', '--porcelain'], env.repo)).toBe('')
  })

  it('flag desligada: hook roda, executor não-planeja nada e nenhuma worktree é criada', async () => {
    const env = await createEnv()
    await addFeature(env, 'piloto', { 'feat.txt': 'trabalho\n' })
    await advanceBase(env, 'base-novo.txt', 'deploy\n')
    const entidade = makeEntity({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '0', funcionalidades: [entidade] })
    const h = createE2EHarness(env, db)
    const logged = captureConsole('log')

    await h.consumer.handle(resultMessage('success'))

    expect(entidade.last_synced_base_sha).toBe(env.baseTip)
    expect(await originRefSha(env, 'feat/piloto')).not.toBe('')
    const done = logged.lines.find(line => line.includes('feature_sync_sweep_completed'))
    expect(JSON.parse(done!.slice(done!.indexOf('{')))).toMatchObject({
      event: 'feature_sync_sweep_completed', batchId: BATCH, projectSlug: PROJECT,
      enabled: false, planned: 0, skipped: 'flag_desativada',
    })
  })
})
