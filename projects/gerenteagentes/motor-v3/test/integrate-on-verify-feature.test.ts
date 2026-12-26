// @vitest-environment node
/**
 * GF5 — SUÍTE DE ACEITE (tarefa task-p2-1164, subtarefa 4).
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §3 e §9 GF5.
 *
 * Aceite do GF5: `promoteTaskBranch` — tarefa com `funcionalidade_id` integra
 * (merge --no-ff) em `feat/<slug>` sob lease de integração ESCOPADO por
 * funcionalidade (`project:<pslug>:integration:<slug>`) e a base NÃO muda;
 * tarefa sem funcionalidade mantém o fluxo atual byte a byte.
 *
 * Diferencial desta suíte (vs. `deploy-consumer-feature-target.test.ts`, que é
 * por espião/injeção): aqui o caminho completo roda com REPOSITÓRIO GIT REAL
 * (padrão da suíte `integrate-on-verify`) — `DeployConsumer.tryIntegrateOnVerified`
 * → `resolvePromotionTarget` → `withIntegrationLease` → `ensureFeatureBranch` →
 * `integrateCommitIntoBase` — com `DeployRepository` real e pool FAKE/injetável
 * apenas para as queries de funcionalidade (`FROM tarefas t`), flag,
 * `motor_queue_leadership` (lease) e `task_runtime_facts` (mark). Nenhum teste
 * toca em repositório real da biblioteca: tudo em `mkdtemp(tmpdir())`.
 *
 * Cenários (especificação da subtarefa 4):
 *  (a) tarefa com funcionalidade_id → merge no-ff cai em feat/<slug> (1 merge
 *      commit), SHA da base inalterado, markTaskIntegrated gravado, evento com
 *      targetBranch;
 *  (b) tarefa sem funcionalidade_id → merge na base exatamente como hoje
 *      (regressivo: integração na base sob o lease do projeto — task-p2-1272/
 *      2117 —, payload histórico sem targetBranch; fila held desligada = zero
 *      efeitos colaterais; fila ligada + lock tomado = linha held sem tocar a base);
 *  (c) dois promotes concorrentes na mesma funcionalidade serializam pelo lease
 *      (holder ocupado → retry; chaves de funcionalidades diferentes não se
 *      bloqueiam);
 *  (d) re-execução com commit já ancestral da feat → alreadyContained, sem
 *      commit duplicado;
 *  (e) feat órfã (branch ausente) → criada da base_branch da entidade e merge
 *      aplicado;
 *  (f) conflito na feat → merge --abort, feat e base intactas, desfecho
 *      isMergeConflict com targetBranch (roteamento integration_conflict);
 *  (g) falha de push (remoto inválido) → falha operacional, nada sujo no repo,
 *      base limpa, e o próximo promote (remoto corrigido) integra normalmente.
 */
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { withIntegrationLease } from '../src/features/integration-lease.js'
import type { QueueMessage } from '../src/queue/index.js'

const exec = (args: string[], cwd: string) =>
  new Promise<{ stdout: string }>((resolve, reject) => {
    execFile('git', [
      '-c', 'user.name=Teste Motor', '-c', 'user.email=motor@teste.local', ...args,
    ], { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${stderr || error.message}`))
      else resolve({ stdout })
    })
  })

// O código sob teste executa `git commit` herdando a identidade do processo
// (mesmo padrão da suíte integrate-on-verify): injeta-se via env.
process.env.GIT_AUTHOR_NAME ??= 'Motor Teste'
process.env.GIT_AUTHOR_EMAIL ??= 'motor@teste.local'
process.env.GIT_COMMITTER_NAME ??= 'Motor Teste'
process.env.GIT_COMMITTER_EMAIL ??= 'motor@teste.local'

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error(`timeout aguardando: ${label}`)
    await tick(2)
  }
}

// ---------------------------------------------------------------------------
// Pool fake — interpreta os SQL canônicos do caminho (flag, contexto da tarefa
// com JOIN funcionalidades, lease em motor_queue_leadership, mark em
// task_runtime_facts). Semântica de lease espelha o upsert real: só assume
// lease expirado ou do próprio holder; liberação só do próprio hold.
// ---------------------------------------------------------------------------

interface FuncionalidadeFix { id: number; project_slug: string; slug: string; base_branch: string }
interface TaskState { dbId: number; repoPath: string; funcionalidade: FuncionalidadeFix | null }
interface LeaseLogEntry { action: 'acquire' | 'release'; key: string; holder: string; ok: boolean }

function createFakeDb(options: { flag?: string | null; queueFlag?: string | null; deployLocked?: boolean } = {}) {
  // flag default ligada: o caminho de integração imediata é o objeto do aceite.
  const flag = options.flag === undefined ? 'true' : options.flag
  // Fila held (task-p2-1272/2117): ausente por padrão = legado fail-safe.
  const queueFlag = options.queueFlag ?? null
  const deployLocked = options.deployLocked === true
  const tasks: Record<string, TaskState> = {}
  const holders = new Map<string, { holder: string; expiresAtMs: number }>()
  const leaseLog: LeaseLogEntry[] = []
  const marks: Array<{ databaseTaskId: number; sha: string }> = []
  const held: Array<Record<string, unknown>> = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).trim()
    if (s.startsWith('SELECT valor FROM motor_configuracoes')) {
      const chave = String(params[0] ?? '')
      const f = chave === 'motor.deploy.drain.integrationQueue' ? queueFlag : flag
      return [f == null ? [] : [{ valor: f }], []]
    }
    if (s.startsWith('SELECT locked FROM motor_deploy_lock')) {
      return [[{ locked: deployLocked ? 1 : 0 }], []]
    }
    if (s.startsWith('INSERT IGNORE INTO motor_held_integrations')) {
      held.push({ tarefa_id: params[0], subtarefa_id: params[1], integracao_commit: params[2], branch_alvo: params[3], base_commit_esperada: params[4], motivo: params[5] })
      return [{ affectedRows: 1 }, []]
    }
    // task-p2-1359/2394: consultas da borda realtime em markTaskIntegrated
    // (DerivedTaskStatusResolver + identidade do append). Vazias ⇒ nenhum
    // evento no mock; o diff real é provado em deploy-realtime-status-mysql.
    if (s.startsWith('SELECT t.id, t.paused_at')) return [[], []]
    if (s.startsWith('SELECT id, external_id, projeto_id FROM tarefas')) return [[], []]
    if (s.includes('FROM tarefas t')) {
      const externalId = String(params[0])
      const state = tasks[externalId]
      if (!state) return [[], []]
      const f = state.funcionalidade
      return [[{
        id: state.dbId, external_id: externalId, projeto_id: 1, tipo: 'desenvolvimento',
        project_layout: 'monorepo', repo_path: state.repoPath, repo_path_host: null, git_remote: null,
        deploy_kind: 'blue-green-api', deploy_script: null, branch_trabalho: 'main',
        build_command: 'true', unit_test_command: 'true',
        integration_confirmed_at: new Date(), terminal_status: 'completed', blocked: 0,
        funcionalidade_id: f?.id ?? null, funcionalidade_project_slug: f?.project_slug ?? null,
        funcionalidade_slug: f?.slug ?? null, funcionalidade_base_branch: f?.base_branch ?? null,
      }], []]
    }
    if (s.startsWith('INSERT INTO motor_queue_leadership')) {
      const key = String(params[0]); const holder = String(params[1])
      const ttlMs = Math.max(1, Number(params[2])) * 1000
      const current = holders.get(key)
      const free = !current || current.expiresAtMs <= Date.now() || current.holder === holder
      if (free) holders.set(key, { holder, expiresAtMs: Date.now() + ttlMs })
      leaseLog.push({ action: 'acquire', key, holder, ok: free })
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('SELECT holder_id FROM motor_queue_leadership')) {
      const current = holders.get(String(params[0]))
      const alive = current !== undefined && current.expiresAtMs > Date.now()
      return [alive ? [{ holder_id: current!.holder }] : [], []]
    }
    if (s.startsWith('UPDATE motor_queue_leadership')) {
      const key = String(params[0]); const holder = String(params[1])
      const current = holders.get(key)
      const owned = current?.holder === holder
      // Liberação real: NOW(3) → lease vira expirado (outro holder pode assumir).
      if (owned) holders.set(key, { holder, expiresAtMs: 0 })
      leaseLog.push({ action: 'release', key, holder, ok: owned })
      return [{ affectedRows: owned ? 1 : 0 }, []]
    }
    if (s.startsWith('INSERT INTO task_runtime_facts')) {
      marks.push({ databaseTaskId: Number(params[0]), sha: String(params[1]) })
      return [{ affectedRows: 1 }, []]
    }
    throw new Error(`SQL inesperado no mock: ${s.slice(0, 90)}`)
  })
  return {
    query, tasks, holders, leaseLog, marks, held,
    // pool mínimo para `holdIntegrationForTask` (task-p2-1272/2117): mesma query
    // do fake. task-p2-1359/2394: `markTaskIntegrated` passou a escrever em
    // transação (fato + append realtime no mesmo commit) — getConnection expõe
    // os métodos de transação, o roteador trata as consultas novas como no-op.
    getConnection: async () => ({
      query,
      beginTransaction: async () => undefined,
      commit: async () => undefined,
      rollback: async () => undefined,
      release: () => undefined,
    }),
  }
}
type FakeDb = ReturnType<typeof createFakeDb>

// ---------------------------------------------------------------------------
// Repositório git real temporário (padrão da suíte integrate-on-verify)
// ---------------------------------------------------------------------------

const sandboxes: string[] = []

interface Env { sandbox: string; repo: string; origin: string; wtRoot: string }

async function createEnv(): Promise<Env> {
  const sandbox = await mkdtemp(join(tmpdir(), 'gf5-promote-feat-'))
  sandboxes.push(sandbox)
  const origin = join(sandbox, 'origin.git')
  await exec(['init', '--bare', '-b', 'main', origin], sandbox)
  const repo = join(sandbox, 'work')
  await exec(['clone', origin, repo], sandbox)
  await writeFile(join(repo, 'README.md'), '# repo\n')
  await exec(['add', '-A'], repo)
  await exec(['commit', '-m', 'init'], repo)
  await exec(['push', 'origin', 'main'], repo)
  return { sandbox, repo, origin, wtRoot: join(sandbox, 'wt') }
}

afterAll(async () => {
  await Promise.all(sandboxes.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const remoteSha = async (env: Env, branch: string): Promise<string> =>
  (await exec(['ls-remote', 'origin', `refs/heads/${branch}`], env.repo)).stdout.trim().split(/\s+/)[0] ?? ''

const localSha = async (env: Env, ref: string): Promise<string> =>
  (await exec(['rev-parse', ref], env.repo).catch(() => ({ stdout: '' }))).stdout.trim()

/** Cria `branch` (com um commit próprio opcional sobre startRef) local + origin. */
async function seedBranch(env: Env, branch: string, startRef: string, file?: string, content?: string): Promise<string> {
  let sha = (await exec(['rev-parse', startRef], env.repo)).stdout.trim()
  if (file) {
    const wt = join(env.sandbox, `seed-${branch.replace(/[^a-zA-Z0-9._-]/g, '_')}`)
    await exec(['worktree', 'add', '--detach', wt, sha], env.repo)
    await writeFile(join(wt, file), content ?? 'seed\n')
    await exec(['add', '-A'], wt)
    await exec(['commit', '-m', `seed(${branch}): ${file}`], wt)
    sha = (await exec(['rev-parse', 'HEAD'], wt)).stdout.trim()
    await rm(wt, { recursive: true, force: true })
    await exec(['worktree', 'prune'], env.repo)
  }
  await exec(['branch', '--force', branch, sha], env.repo)
  await exec(['push', '--force', 'origin', `${branch}:refs/heads/${branch}`], env.repo)
  return sha
}

/** Prepara a tarefa: worktree de integração real (padrão do motor) com o commit da subtarefa. */
async function stageTask(
  env: Env, db: FakeDb, taskId: string,
  opts: { dbId: number; funcionalidade: FuncionalidadeFix | null; file: string; content: string; startRef?: string },
): Promise<string> {
  const branch = `motor-v3-work/integration-${taskId}`
  const path = join(env.wtRoot, taskId, 'integration')
  await mkdir(join(env.wtRoot, taskId), { recursive: true })
  await exec(['worktree', 'add', '-b', branch, path, opts.startRef ?? 'main'], env.repo)
  await writeFile(join(path, opts.file), opts.content)
  await exec(['add', '-A'], path)
  await exec(['commit', '-m', `feat(${taskId}): ${opts.file}`], path)
  const sha = (await exec(['rev-parse', 'HEAD'], path)).stdout.trim()
  db.tasks[taskId] = { dbId: opts.dbId, repoPath: env.repo, funcionalidade: opts.funcionalidade }
  return sha
}

const FEATURE: FuncionalidadeFix = { id: 7, project_slug: 'meu-projeto', slug: 'login-sso', base_branch: 'main' }
const LEASE_KEY = 'project:meu-projeto:integration:login-sso'

const makeMessage = (taskId: string): QueueMessage =>
  ({
    messageId: `msg-${taskId}`, type: 'TEST_RUN_COMPLETED', correlationId: `corr-${taskId}`,
    causationId: `cause-${taskId}`, taskId, executionId: `exec-${taskId}`, attempt: 1,
    payload: { status: 'passed', subtaskId: 1, jobId: 1, testRunId: 1 },
  }) as unknown as QueueMessage

/**
 * Harness: DeployConsumer + DeployRepository REAIS; apenas o pool é fake e as
 * deps de timing do lease são injetáveis (retry rápido, instanceId por tarefa).
 */
function createConsumer(env: Env, db: FakeDb, instanceId: string) {
  const real = new DeployRepository(db as never, env.wtRoot)
  const events: Array<{ taskId: string; event: string; payload: Record<string, unknown> }> = []
  const failures: Array<{ point: string; context: Record<string, unknown>; error: { code: string; message: string } }> = []
  const repository = {
    isIntegrateOnVerifyEnabled: (...args: Parameters<typeof real.isIntegrateOnVerifyEnabled>) => real.isIntegrateOnVerifyEnabled(...args),
    isIntegrationQueueEnabled: (...args: Parameters<typeof real.isIntegrationQueueEnabled>) => real.isIntegrationQueueEnabled(...args),
    isDeployLocked: (...args: Parameters<typeof real.isDeployLocked>) => real.isDeployLocked(...args),
    holdIntegrationForTask: (...args: Parameters<typeof real.holdIntegrationForTask>) => real.holdIntegrationForTask(...args),
    getEligibleTask: (...args: Parameters<typeof real.getEligibleTask>) => real.getEligibleTask(...args),
    withIntegration: (...args: Parameters<typeof real.withIntegration>) => real.withIntegration(...args),
    markTaskIntegrated: (...args: Parameters<typeof real.markTaskIntegrated>) => real.markTaskIntegrated(...args),
    withIntegrationLease: <T,>(key: string, fn: () => Promise<T>): Promise<T> =>
      withIntegrationLease(db as never, key, fn, {
        instanceId, leaseTtlMs: 60_000, leaseRetryDelayMs: 2, leaseWaitTimeoutMs: 10_000,
        sleep: (ms: number) => tick(Math.min(ms, 5)),
      }),
  }
  const consumer = new DeployConsumer(
    repository as never, {} as never, {} as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    {
      handleFailure: async (point: string, context: Record<string, unknown>, error: { code: string; message: string }) => {
        failures.push({ point, context, error })
      },
    } as never,
    undefined, undefined,
    {
      record: async (taskId: string, event: string, _ator?: string, payload?: Record<string, unknown> | null) => {
        events.push({ taskId, event, payload: (payload ?? {}) as Record<string, unknown> })
      },
    } as never,
  )
  return {
    events,
    failures,
    run: (taskId: string) =>
      (consumer as unknown as { tryIntegrateOnVerified(message: QueueMessage): Promise<void> }).tryIntegrateOnVerified(makeMessage(taskId)),
  }
}

/** Caminha o log do lease e retorna a profundidade máxima de seções críticas simultâneas por chave. */
function maxConcurrentHolds(log: LeaseLogEntry[], key: string): number {
  let depth = 0
  let max = 0
  for (const entry of log) {
    if (entry.key !== key) continue
    if (entry.action === 'acquire' && entry.ok) { depth += 1; max = Math.max(max, depth) }
    if (entry.action === 'release' && entry.ok) depth = Math.max(0, depth - 1)
  }
  return max
}

const mergeCommitParents = async (env: Env, sha: string): Promise<string[]> =>
  (await exec(['rev-list', '--parents', '-n', '1', sha], env.repo)).stdout.trim().split(/\s+/).slice(1)

const mergeCount = async (env: Env, range: string): Promise<number> =>
  Number((await exec(['rev-list', '--merges', '--count', range], env.repo)).stdout.trim())

/** Commits não-merge trazidos pela tarefa dentro de um intervalo (exatamente os commits próprios). */
const plainCommits = async (env: Env, range: string): Promise<string[]> =>
  (await exec(['rev-list', '--no-merges', range], env.repo)).stdout.trim().split(/\s+/).filter(Boolean)

const isAncestor = async (env: Env, ref: string, target: string): Promise<boolean> =>
  exec(['merge-base', '--is-ancestor', ref, target], env.repo).then(() => true, () => false)

const worktreeList = async (env: Env): Promise<string> =>
  (await exec(['worktree', 'list', '--porcelain'], env.repo)).stdout

// ---------------------------------------------------------------------------
// (a) tarefa com funcionalidade_id
// ---------------------------------------------------------------------------
describe('GF5 (a) — tarefa com funcionalidade: merge na feat, base intocada', () => {
  it('integra no-ff em feat/<slug> (1 merge commit), base inalterada, mark + evento com targetBranch', async () => {
    const env = await createEnv()
    const db = createFakeDb()
    const featBefore = await seedBranch(env, 'feat/login-sso', 'main', 'feat-anterior.txt', 'trabalho da feat\n')
    const baseBefore = await remoteSha(env, 'main')
    const taskCommit = await stageTask(env, db, 'task-feat-a', {
      dbId: 501, funcionalidade: FEATURE, file: 'novo-a.txt', content: 'feature A\n',
    })

    const c = createConsumer(env, db, 'task-feat-a@test')
    await c.run('task-feat-a')

    const featAfter = await remoteSha(env, 'feat/login-sso')
    expect(featAfter).toBeTruthy()
    expect(featAfter).not.toBe(featBefore)
    // exatamente 1 NOVO MERGE na feat (--no-ff): dois pais; o outro commit do
    // intervalo é o próprio commit da tarefa (trazido pelo merge, não duplicado)
    expect(await mergeCount(env, `${featBefore}..${featAfter}`)).toBe(1)
    expect(await plainCommits(env, `${featBefore}..${featAfter}`)).toEqual([taskCommit])
    const parents = await mergeCommitParents(env, featAfter)
    expect(parents.length).toBe(2)
    expect(parents).toContain(taskCommit)
    expect(await isAncestor(env, featBefore, featAfter)).toBe(true)
    expect((await exec(['show', `${featAfter}:novo-a.txt`], env.repo)).stdout.trim()).toBe('feature A')

    // A BASE NÃO MUDA — nem no origin, nem localmente
    expect(await remoteSha(env, 'main')).toBe(baseBefore)
    expect(await localSha(env, 'main')).toBe(baseBefore)

    // markTaskIntegrated gravado com o SHA do ALVO (feat), não da base
    expect(db.marks).toEqual([{ databaseTaskId: 501, sha: featAfter }])

    // evento com targetBranch + funcionalidadeId (legível pelo Mapa de agentes)
    const integrated = c.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE')
    expect(integrated.length).toBe(1)
    expect(integrated[0].payload).toMatchObject({
      commit: featAfter, alreadyContained: false, targetBranch: 'feat/login-sso',
      funcionalidadeId: 7, baseBranch: 'main',
    })

    // lease ESCOPADO por funcionalidade: adquirido e liberado exatamente 1x
    expect(db.leaseLog.filter(e => e.key === LEASE_KEY && e.action === 'acquire' && e.ok).length).toBe(1)
    expect(db.leaseLog.filter(e => e.key === LEASE_KEY && e.action === 'release' && e.ok).length).toBe(1)
    expect(db.holders.get(LEASE_KEY)?.expiresAtMs).toBe(0)

    // worktree temporária de integração removida; nada sujo no repositório
    expect((await worktreeList(env))).not.toContain('.motor-v3-integrate')
    expect((await exec(['status', '--porcelain'], env.repo)).stdout.trim()).toBe('')
  }, 40_000)
})

// ---------------------------------------------------------------------------
// (b) tarefa sem funcionalidade_id — fluxo atual byte a byte (regressivo)
// ---------------------------------------------------------------------------
describe('GF5 (b) — tarefa sem funcionalidade: merge na base exatamente como hoje', () => {
  it('b1 — integra na base sob o lease do projeto; merge --no-ff; payload histórico sem targetBranch', async () => {
    const env = await createEnv()
    const db = createFakeDb()
    const baseBefore = await remoteSha(env, 'main')
    const taskCommit = await stageTask(env, db, 'task-sem-feat-b', {
      dbId: 601, funcionalidade: null, file: 'novo-b.txt', content: 'sem feat\n',
    })

    const c = createConsumer(env, db, 'task-sem-feat-b@test')
    await c.run('task-sem-feat-b')

    const baseAfter = await remoteSha(env, 'main')
    expect(baseAfter).not.toBe(baseBefore)
    expect(await mergeCount(env, `${baseBefore}..${baseAfter}`)).toBe(1)
    expect(await plainCommits(env, `${baseBefore}..${baseAfter}`)).toEqual([taskCommit])
    const parents = await mergeCommitParents(env, baseAfter)
    expect(parents.length).toBe(2)
    expect(parents).toContain(taskCommit)

    // nenhuma feat foi tocada/criada — caminho histórico não conhece funcionalidade
    expect(await remoteSha(env, 'feat/login-sso')).toBe('')
    expect(await localSha(env, 'feat/login-sso')).toBe('')

    // task-p2-1272/2117 — fim do "lock natural do consumidor único": a
    // integração na base roda sob o lease de integração do projeto (chave
    // `project::integration` para monorepo sem slug), adquirido e liberado 1x.
    const baseLease = db.leaseLog.filter(e => e.key === 'project::integration')
    expect(baseLease.map(e => e.action)).toEqual(['acquire', 'release'])
    expect(baseLease.every(e => e.ok)).toBe(true)
    // fila held intocada com a flag desligada (legado)
    expect(db.held).toEqual([])

    expect(db.marks).toEqual([{ databaseTaskId: 601, sha: baseAfter }])
    const integrated = c.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE')
    expect(integrated.length).toBe(1)
    // forma EXATA do payload histórico (sem targetBranch/funcionalidadeId)
    expect(integrated[0].payload).toEqual({ commit: baseAfter, alreadyContained: false, baseBranch: 'main' })
  }, 40_000)

  it('b2 — reexecução sem vínculo: commit já ancestral da base → alreadyContained, base não avança', async () => {
    const env = await createEnv()
    const db = createFakeDb()
    const taskCommit = await stageTask(env, db, 'task-sem-feat-b2', {
      dbId: 602, funcionalidade: null, file: 'novo-b2.txt', content: 'sem feat 2\n',
    })
    const c = createConsumer(env, db, 'task-sem-feat-b2@test')

    await c.run('task-sem-feat-b2')
    const baseAfterFirst = await remoteSha(env, 'main')
    db.marks.length = 0
    c.events.length = 0

    await c.run('task-sem-feat-b2')
    expect(await remoteSha(env, 'main')).toBe(baseAfterFirst)
    expect(await isAncestor(env, taskCommit, 'main')).toBe(true)
    expect(db.marks).toEqual([{ databaseTaskId: 602, sha: baseAfterFirst }])
    expect(c.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE')[0].payload).toMatchObject({ alreadyContained: true })
    // cada execução adquiriu o lease do projeto (nunca concorrentes entre si)
    expect(db.leaseLog.filter(e => e.key === 'project::integration' && e.action === 'acquire').length).toBe(2)
  }, 40_000)

  it('b3 — flag da fila ativa + lock tomado: verified NÃO falha, nada vai à base, linha held persistida', async () => {
    const env = await createEnv()
    const db = createFakeDb({ queueFlag: 'true', deployLocked: true })
    const baseBefore = await remoteSha(env, 'main')
    const taskCommit = await stageTask(env, db, 'task-sem-feat-b3', {
      dbId: 603, funcionalidade: null, file: 'novo-b3.txt', content: 'sem feat 3\n',
    })

    const c = createConsumer(env, db, 'task-sem-feat-b3@test')
    await expect(c.run('task-sem-feat-b3')).resolves.toBeUndefined()

    // nada empurrado para a base; nenhum lease adquirido (a janela do batch é protegida pelo lock)
    expect(await remoteSha(env, 'main')).toBe(baseBefore)
    expect(db.leaseLog).toEqual([])
    expect(db.marks).toEqual([])
    expect(c.failures).toEqual([])
    // fila held: linha persistida via repositório REAL + pool fake (INSERT IGNORE idempotente)
    expect(db.held).toEqual([expect.objectContaining({
      tarefa_id: 603, subtarefa_id: 1, integracao_commit: taskCommit, branch_alvo: 'main',
    })])
    expect(String(db.held[0].base_commit_esperada)).toBe(taskCommit)
    // evento de chat registrado; nenhum TASK_INTEGRATED_TO_BASE
    expect(c.events.map(e => e.event)).toEqual(['TASK_INTEGRATION_HELD'])
    expect(c.events[0].payload).toMatchObject({ commit: taskCommit, baseBranch: 'main', reason: 'integration_lock_held_by_batch' })

    // reentrega do mesmo verified: UNIQUE tarefa_id torna o INSERT IGNORE no-op
    await c.run('task-sem-feat-b3')
    expect(await remoteSha(env, 'main')).toBe(baseBefore)
  }, 40_000)
})

// ---------------------------------------------------------------------------
// (c) concorrência do lease
// ---------------------------------------------------------------------------
describe('GF5 (c) — lease escopado serializa promotes da mesma funcionalidade', () => {
  it('c1 — holder ocupado: segundo promove espera (retry) e só entra após liberação', async () => {
    const db = createFakeDb()
    const seq: string[] = []
    const deps = (instanceId: string) => ({
      instanceId, leaseTtlMs: 60_000, leaseRetryDelayMs: 1, leaseWaitTimeoutMs: 5_000,
      sleep: () => tick(1),
    })
    const bDisputed = () => db.leaseLog.some(e => e.key === LEASE_KEY && e.holder === 'B@test' && !e.ok)

    const a = withIntegrationLease(db as never, LEASE_KEY, async () => {
      seq.push('A-in')
      // segura o lease até o concorrente B tentar adquirir (comprova disputa real)
      await waitFor(bDisputed, 'disputa de B')
      seq.push('A-out')
      return 'A'
    }, deps('A@test'))
    await tick(5)
    const b = withIntegrationLease(db as never, LEASE_KEY, async () => {
      seq.push('B-in')
      seq.push('B-out')
      return 'B'
    }, deps('B@test'))

    // B disputa e é barrado enquanto A segura; A então libera ao sair do bloco
    await waitFor(bDisputed, 'B barrado pelo lease')
    expect(await a).toBe('A')
    expect(await b).toBe('B')

    expect(seq).toEqual(['A-in', 'A-out', 'B-in', 'B-out'])
    expect(maxConcurrentHolds(db.leaseLog, LEASE_KEY)).toBe(1)
    expect(db.leaseLog.some(e => e.holder === 'B@test' && e.action === 'acquire' && !e.ok)).toBe(true)
    // nenhum hold alheio foi liberado
    expect(db.leaseLog.filter(e => e.action === 'release' && !e.ok).length).toBe(0)
  }, 20_000)

  it('c2 — chaves de funcionalidades diferentes NÃO se bloqueiam', async () => {
    const db = createFakeDb()
    const keyA = 'project:meu-projeto:integration:login-sso'
    const keyB = 'project:meu-projeto:integration:relatorios'
    const deps = (instanceId: string) => ({
      instanceId, leaseTtlMs: 60_000, leaseRetryDelayMs: 1, leaseWaitTimeoutMs: 5_000,
      sleep: () => tick(1),
    })
    let bInside = false

    const a = withIntegrationLease(db as never, keyA, async () => {
      // se as chaves compartilhassem lock, isto esperaria o timeout (deadlock) em vez de ~instantâneo
      await waitFor(() => bInside, 'B entrar na própria feat', 2_000)
      return 'A'
    }, deps('A@test'))
    await tick(5)
    const b = withIntegrationLease(db as never, keyB, async () => {
      bInside = true
      return 'B'
    }, deps('B@test'))

    expect(await Promise.all([a, b])).toEqual(['A', 'B'])
    const acquireB = db.leaseLog.findIndex(e => e.key === keyB && e.action === 'acquire' && e.ok)
    const releaseA = db.leaseLog.findIndex(e => e.key === keyA && e.action === 'release')
    expect(acquireB).toBeGreaterThanOrEqual(0)
    expect(releaseA).toBeGreaterThanOrEqual(0)
    expect(acquireB).toBeLessThan(releaseA) // B entrou ENQUANTO A ainda segurava a própria chave
    expect(db.leaseLog.filter(e => e.key === keyB && !e.ok).length).toBe(0) // B nunca foi barrado
  }, 20_000)

  it('c3 — dois promotes concorrentes da MESMA feat: serializa, feat fica com os dois merges, base intacta', async () => {
    const env = await createEnv()
    const db = createFakeDb()
    const mainSha = await remoteSha(env, 'main')
    const baseBefore = mainSha
    const commit1 = await stageTask(env, db, 'task-c1', {
      dbId: 701, funcionalidade: FEATURE, file: 'novo-c1.txt', content: 'c1\n',
    })
    const commit2 = await stageTask(env, db, 'task-c2', {
      dbId: 702, funcionalidade: FEATURE, file: 'novo-c2.txt', content: 'c2\n',
    })

    const c1 = createConsumer(env, db, 'task-c1@test')
    const c2 = createConsumer(env, db, 'task-c2@test')
    await Promise.all([c1.run('task-c1'), c2.run('task-c2')])

    const featAfter = await remoteSha(env, 'feat/login-sso')
    expect(featAfter).toBeTruthy()
    expect(await remoteSha(env, 'main')).toBe(baseBefore) // base nunca recebeu nada da feat
    expect(await isAncestor(env, commit1, featAfter)).toBe(true)
    expect(await isAncestor(env, commit2, featAfter)).toBe(true)
    // exatamente 2 merge commits (um por tarefa) — sem push perdido, sem commit duplicado
    const merges = (await exec(['rev-list', '--merges', '--count', `${mainSha}..${featAfter}`], env.repo)).stdout.trim()
    expect(merges).toBe('2')
    // serialização: profundidade máxima da seção crítica = 1
    expect(maxConcurrentHolds(db.leaseLog, LEASE_KEY)).toBe(1)
    expect(db.leaseLog.filter(e => e.key === LEASE_KEY && e.action === 'acquire' && e.ok).map(e => e.holder).sort())
      .toEqual(['task-c1@test', 'task-c2@test'])
    // ambas as tarefas marcadas como integradas com SHAs da feat (progressão consistente)
    expect(db.marks.length).toBe(2)
    expect(db.marks.map(m => m.sha)).toContain(featAfter)
    expect(c1.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE').length).toBe(1)
    expect(c2.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE').length).toBe(1)
  }, 60_000)
})

// ---------------------------------------------------------------------------
// (d) re-execução com commit já ancestral da feat
// ---------------------------------------------------------------------------
describe('GF5 (d) — reexecução: commit já ancestral da feat → alreadyContained, sem commit duplicado', () => {
  it('segundo promote não gera novo commit na feat e reporta o SHA existente', async () => {
    const env = await createEnv()
    const db = createFakeDb()
    const featStart = await seedBranch(env, 'feat/login-sso', 'main', 'feat-anterior.txt', 'trabalho da feat\n')
    const baseBefore = await remoteSha(env, 'main')
    await stageTask(env, db, 'task-feat-d', { dbId: 801, funcionalidade: FEATURE, file: 'novo-d.txt', content: 'd\n' })

    const c = createConsumer(env, db, 'task-feat-d@test')
    await c.run('task-feat-d')
    const featAfterFirst = await remoteSha(env, 'feat/login-sso')
    db.marks.length = 0
    c.events.length = 0

    await c.run('task-feat-d')
    const featAfterSecond = await remoteSha(env, 'feat/login-sso')
    expect(featAfterSecond).toBe(featAfterFirst) // NENHUM commit novo
    expect(await mergeCount(env, `${featStart}..${featAfterSecond}`)).toBe(1) // ainda 1 merge
    expect(await remoteSha(env, 'main')).toBe(baseBefore)
    expect(db.marks).toEqual([{ databaseTaskId: 801, sha: featAfterFirst }])
    const integrated = c.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE')
    expect(integrated[0].payload).toMatchObject({ alreadyContained: true, targetBranch: 'feat/login-sso', commit: featAfterFirst })
    // o lease foi adquirido e liberado novamente na re-execução
    expect(db.leaseLog.filter(e => e.action === 'release' && e.key === LEASE_KEY).length).toBe(2)
  }, 40_000)
})

// ---------------------------------------------------------------------------
// (e) feat órfã — branch ausente
// ---------------------------------------------------------------------------
describe('GF5 (e) — feat órfã: criada da base_branch da entidade e merge aplicado', () => {
  it('sem feat local nem no origin → ensureFeatureBranch cria da base_branch e o merge cai na feat', async () => {
    const env = await createEnv()
    const db = createFakeDb()
    // a entidade aponta para uma branch base própria (não a base do projeto)
    const releaseSha = await seedBranch(env, 'release-piloto', 'main', 'release-only.txt', 'linha da release\n')
    await stageTask(env, db, 'task-feat-e', {
      dbId: 901,
      funcionalidade: { ...FEATURE, slug: 'login-sso', base_branch: 'release-piloto' },
      file: 'novo-e.txt', content: 'e\n',
    })
    // garante estado órfão: feat ausente local e no origin
    expect(await localSha(env, 'feat/login-sso')).toBe('')
    expect(await remoteSha(env, 'feat/login-sso')).toBe('')
    const baseBefore = await remoteSha(env, 'main')

    const c = createConsumer(env, db, 'task-feat-e@test')
    await c.run('task-feat-e')

    const featAfter = await remoteSha(env, 'feat/login-sso')
    expect(featAfter).toBeTruthy() // branch criada e publicada
    const parents = await mergeCommitParents(env, featAfter)
    expect(parents[0]).toBe(releaseSha) // 1º pai = HEAD da base_branch da ENTIDADE, não da base do projeto
    expect(await localSha(env, 'release-piloto')).toBe(releaseSha)
    expect((await exec(['show', `${featAfter}:release-only.txt`], env.repo)).stdout.trim()).toBe('linha da release')
    expect((await exec(['show', `${featAfter}:novo-e.txt`], env.repo)).stdout.trim()).toBe('e')
    expect(await mergeCount(env, `${releaseSha}..${featAfter}`)).toBe(1)
    expect(await remoteSha(env, 'main')).toBe(baseBefore) // base intocada
    expect(db.marks).toEqual([{ databaseTaskId: 901, sha: featAfter }])
    expect(c.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE')[0].payload).toMatchObject({ targetBranch: 'feat/login-sso' })
  }, 40_000)
})

// ---------------------------------------------------------------------------
// (f) conflito na feat
// ---------------------------------------------------------------------------
describe('GF5 (f) — conflito na feat: merge --abort, feat e base intactas, isMergeConflict com targetBranch', () => {
  it('merge conflitante no alvo não empurra nada, roteia integration_conflict e não marca integração', async () => {
    const env = await createEnv()
    const db = createFakeDb()
    const featBefore = await seedBranch(env, 'feat/login-sso', 'main', 'shared.txt', 'versao feat\n')
    const baseBefore = await remoteSha(env, 'main')
    // tarefa parte da base e edita o MESMO arquivo de forma divergente
    await stageTask(env, db, 'task-feat-f', {
      dbId: 1001, funcionalidade: FEATURE, file: 'shared.txt', content: 'versao tarefa\n',
    })

    const c = createConsumer(env, db, 'task-feat-f@test')
    await c.run('task-feat-f')

    const conflict = c.events.filter(e => e.event === 'TASK_INTEGRATION_CONFLICT')
    expect(conflict.length).toBe(1)
    expect(conflict[0].payload).toMatchObject({ targetBranch: 'feat/login-sso', funcionalidadeId: 7 })
    expect(conflict[0].payload.conflicts).toContain('shared.txt')
    expect(c.failures.length).toBe(1)
    expect(c.failures[0].point).toBe('integration_conflict')
    expect(c.failures[0].error.code).toBe('DEPLOY_FAILED')
    expect(c.failures[0].error.message).toContain('feat/login-sso')

    // nada foi empurrado: feat e base intactas
    expect(await remoteSha(env, 'feat/login-sso')).toBe(featBefore)
    expect(await remoteSha(env, 'main')).toBe(baseBefore)
    expect(await localSha(env, 'main')).toBe(baseBefore)
    // integração NÃO marcada em conflito
    expect(db.marks).toEqual([])
    expect(c.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE').length).toBe(0)
    // worktree temporária removida (merge --abort + cleanup), repo limpo, lease liberado
    expect(await worktreeList(env)).not.toContain('.motor-v3-integrate')
    expect((await exec(['status', '--porcelain'], env.repo)).stdout.trim()).toBe('')
    expect(db.leaseLog.filter(e => e.key === LEASE_KEY && e.action === 'release' && e.ok).length).toBe(1)
  }, 40_000)
})

// ---------------------------------------------------------------------------
// (g) falha de push (remoto inválido)
// ---------------------------------------------------------------------------
describe('GF5 (g) — falha de push: falha operacional, nada sujo, base limpa; re-tenta com remoto são', () => {
  it('push recusado → adia (sem bloqueio, sem mark); repo consistente; próximo promote integra', async () => {
    const env = await createEnv()
    const db = createFakeDb()
    const taskCommit = await stageTask(env, db, 'task-feat-g', {
      dbId: 1101, funcionalidade: FEATURE, file: 'novo-g.txt', content: 'g\n',
    })
    const baseBefore = await remoteSha(env, 'main')

    // remoto recusa todo push (falha operacional — hook pre-receive no bare)
    const hook = join(env.origin, 'hooks', 'pre-receive')
    await writeFile(hook, '#!/bin/sh\necho "recusado por hook de teste" >&2\nexit 1\n')
    await chmod(hook, 0o755)

    const c = createConsumer(env, db, 'task-feat-g@test')
    await c.run('task-feat-g')

    // falha operacional: NÃO é conflito, NÃO bloqueia, NÃO marca, NÃO evento de integração
    expect(c.failures.length).toBe(0)
    expect(c.events.filter(e => e.event === 'TASK_INTEGRATED_TO_BASE').length).toBe(0)
    expect(c.events.filter(e => e.event === 'TASK_INTEGRATION_CONFLICT').length).toBe(0)
    expect(db.marks).toEqual([])
    // nada sujo no repositório: refs limpos, sem resíduo de worktree, sem merge em andamento
    expect(await remoteSha(env, 'main')).toBe(baseBefore)
    expect(await localSha(env, 'main')).toBe(baseBefore)
    expect(await remoteSha(env, 'feat/login-sso')).toBe('') // push não chegou ao origin
    expect((await exec(['status', '--porcelain'], env.repo)).stdout.trim()).toBe('')
    expect(await worktreeList(env)).not.toContain('.motor-v3-integrate')
    const mergeHeadResidue = await access(join(env.repo, '.git', 'MERGE_HEAD')).then(() => true, () => false)
    expect(mergeHeadResidue).toBe(false)
    expect(db.leaseLog.filter(e => e.key === LEASE_KEY && e.action === 'release' && e.ok).length).toBe(1)

    // remoto corrigido → novo promote da mesma tarefa integra normalmente na feat (sem duplicar)
    await rm(hook, { force: true })
    db.marks.length = 0
    c.events.length = 0
    await c.run('task-feat-g')

    const featAfter = await remoteSha(env, 'feat/login-sso')
    expect(featAfter).toBeTruthy()
    expect(await isAncestor(env, taskCommit, featAfter)).toBe(true)
    expect(await remoteSha(env, 'main')).toBe(baseBefore) // e a base continua intocada
    expect(db.marks).toEqual([{ databaseTaskId: 1101, sha: featAfter }])
    expect((await exec(['status', '--porcelain'], env.repo)).stdout.trim()).toBe('')
  }, 60_000)
})
