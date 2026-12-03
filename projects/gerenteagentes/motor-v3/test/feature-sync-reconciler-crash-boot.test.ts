// @vitest-environment node
/**
 * GF9 (subtarefa 2) — aceíte E2E do `FeatureSyncReconciler` com repositório git
 * temporário REAL (origin bare + clone, padrão `feature-sync-exec.test.ts` /
 * `gf6-topologia-branches.test.ts`) e pool fake interpretando os SQL canônicos
 * (flag, candidatos `funcionalidades` JOIN `projetos_captados`/
 * `projeto_motor_config`, funcionalidades por projeto, upsert/select/release de
 * `motor_queue_leadership` com semântica de expiração fiel ao SQL real).
 *
 * Diferencial deste arquivo: SEM spy de `runSweep` — o reconciliador executa o
 * executor GF8 verdadeiro (`runFeatureSyncSweep`) contra git real; só `runGit`
 * é injetado onde o cenário pede crash/espionagem.
 *
 * Cenários (§9 GF9 — "crash simulado no meio → boot completa sem duplicar"):
 * 1. CRASH NO MEIO DA VARREDURA: sweep com 2 features `em_andamento` onde o
 *    `runGit` injetado executa o push da 1ª e lança em TODAS as chamadas
 *    seguintes (processo morto entre deploy confirmado e varredura completa).
 *    Estado pós-crash (a janela perigosa de duplicação): `feat/alfa` já tem o
 *    merge commit no origin com a base integrada, mas o UPDATE foi perdido
 *    (sha antigo no banco); `feat/beta` segue intocada/divergente. Então
 *    `reconcile()` (passo de boot): as duas terminam `sync_state='ok'` com
 *    sha=baseHead; CADA feat tem exatamente 1 merge commit trazendo a base
 *    (`rev-list --count --merges` + pais via `rev-list --parents` — zero
 *    duplicação); base e refs locais intactas; `git worktree list` limpo.
 * 2. IDEMPOTÊNCIA DE CICLO (mesmo ambiente, logo após o 1º): segundo
 *    `reconcile()` → planned=0, zero operações git de merge/commit/push/
 *    worktree, zero UPDATE em `funcionalidades`.
 * 3. PUSH OK COM UPDATE PERDIDO: pool descarta o 1º UPDATE de sha; reconcile()
 *    apenas reconcilia o registro (synced[0].reconciled via contagens), tip da
 *    feat inalterado, contagem de merges não muda, zero operações git de merge.
 * 4. VARREDURA ATIVA CONCORRENTE: lease da feature
 *    (`project:<slug>:integration:<feat>`) vivo e não expirado no início do
 *    ciclo → `skipped_active_sweep`, nenhum merge, lease alheio intacto; após a
 *    expiração do lease órfão → reconcile conclui com exatamente 1 merge.
 *
 * Invariantes verificadas em todos os cenários: nenhuma escrita direta do
 * reconciliador em `funcionalidades` (todo UPDATE observado tem a forma canônica
 * do executor); nenhuma escrita em `deploy_requests`/`tarefas`.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §3 D12 item 4, §9 GF9.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  FeatureSyncReconciler,
  featureSyncReconcilerResourceKey,
} from '../src/features/feature-sync-reconciler.js'
import {
  runFeatureSyncSweep,
  type FeatureSyncGitRunner,
} from '../src/features/feature-sync-exec.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

const BASE = 'base-desenvolvimento'
const PROJECT = 'projeto-gf9'

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

// ---------------------------------------------------------------------------
// Pool fake — SQL canônicos do GF9/GF8 com semântica de expiração de lease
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

interface ProjetoConfigFixture {
  repo_path: string | null
  repo_path_host: string | null
  project_layout: string | null
}

interface LeaseState {
  holder: string
  expiresAtMs: number
}

interface FakeDbOptions {
  flag?: string | null
  funcionalidades?: FuncionalidadeState[]
  /** `projeto_motor_config` por slug (sem entrada = LEFT JOIN null → sem_config). */
  configs?: Record<string, ProjetoConfigFixture>
  /** Leases pré-semeados (holder alheio vivo/expirado) por chave. */
  leases?: Record<string, { holder: string; expiresAtMs: number }>
  /** Descarta os N primeiros UPDATEs de sha (simula crash entre push e UPDATE). */
  dropShaUpdates?: number
}

function createFakeDb(options: FakeDbOptions = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const leases: Record<string, LeaseState> = {}
  for (const [key, seed] of Object.entries(options.leases ?? {})) {
    leases[key] = { holder: seed.holder, expiresAtMs: seed.expiresAtMs }
  }
  const funcionalidades = options.funcionalidades ?? []
  const configs = options.configs ?? {}
  let dropRemaining = options.dropShaUpdates ?? 0
  let appliedShaUpdates = 0

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).trim()
    calls.push({ sql: s, params })

    // Flag de governança (createGovernanceFlagResolver).
    if (s.startsWith('SELECT valor FROM motor_configuracoes')) {
      return [options.flag == null ? [] : [{ valor: options.flag }], []]
    }

    // Candidatos GF9: funcionalidades em_andamento JOIN projetos_captados/
    // projeto_motor_config, agregados por project_slug (GROUP BY + MIN).
    if (s.startsWith('SELECT f.project_slug') && s.includes('FROM funcionalidades')) {
      const slugs = [...new Set(
        funcionalidades.filter(row => row.status === 'em_andamento').map(row => row.project_slug),
      )].sort()
      return [slugs.map(slug => {
        const config = configs[slug]
        return {
          project_slug: slug,
          repo_path: config?.repo_path ?? null,
          repo_path_host: config?.repo_path_host ?? null,
          project_layout: config?.project_layout ?? null,
        }
      }), []]
    }

    // Funcionalidades por projeto (executor GF8).
    if (s.startsWith('SELECT id, slug') && s.includes('FROM funcionalidades')) {
      const projectSlug = String(params[0])
      return [funcionalidades.filter(row => row.project_slug === projectSlug && row.status === 'em_andamento'), []]
    }

    // Lease: upsert atômico que só assume lease expirado ou do próprio holder
    // (mesma condição do ON DUPLICATE KEY UPDATE real).
    if (s.startsWith('INSERT INTO motor_queue_leadership')) {
      const key = String(params[0]); const holder = String(params[1])
      const ttlSeconds = Math.max(1, Number(params[2]) || 1)
      const now = Date.now()
      const existing = leases[key]
      if (!existing || existing.expiresAtMs <= now || existing.holder === holder) {
        leases[key] = { holder, expiresAtMs: now + ttlSeconds * 1000 }
      }
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('SELECT holder_id FROM motor_queue_leadership')) {
      const lease = leases[String(params[0])]
      return [lease ? [{ holder_id: lease.holder }] : [], []]
    }
    if (s.startsWith('UPDATE motor_queue_leadership')) {
      // Release: expira apenas o próprio hold (WHERE key AND holder).
      const key = String(params[0]); const holder = String(params[1])
      const lease = leases[key]
      if (lease && lease.holder === holder) lease.expiresAtMs = Date.now() - 5
      return [{ affectedRows: 1 }, []]
    }

    // UPDATEs do executor em funcionalidades (formas canônicas).
    if (s.startsWith('UPDATE funcionalidades SET last_synced_base_sha')) {
      if (dropRemaining > 0) {
        dropRemaining -= 1 // push OK, UPDATE perdido: nada aplicado no "disco"
        return [{ affectedRows: 1 }, []]
      }
      const row = funcionalidades.find(candidate => candidate.id === Number(params[2]))
      if (row) { row.last_synced_base_sha = String(params[0]); row.sync_state = String(params[1]) }
      appliedShaUpdates += 1
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('UPDATE funcionalidades SET sync_state')) {
      const row = funcionalidades.find(candidate => candidate.id === Number(params[1]))
      if (row) row.sync_state = String(params[0])
      return [{ affectedRows: 1 }, []]
    }

    throw new Error(`SQL inesperado no mock: ${s.slice(0, 90)}`)
  })

  const shaUpdateCalls = () => calls.filter(call => call.sql.startsWith('UPDATE funcionalidades SET last_synced_base_sha'))
  const anyFuncionalidadeUpdate = () => calls.filter(call => call.sql.startsWith('UPDATE funcionalidades'))
  const liveLease = (key: string): LeaseState | undefined => {
    const lease = leases[key]
    return lease && lease.expiresAtMs > Date.now() ? lease : undefined
  }

  return { query, calls, leases, funcionalidades, shaUpdateCalls, anyFuncionalidadeUpdate, liveLease, pool: { query } as unknown as Pool }
}

function makeFuncionalidade(overrides: Partial<FuncionalidadeState> = {}): FuncionalidadeState {
  return {
    id: 1,
    project_slug: PROJECT,
    slug: 'piloto',
    base_branch: BASE,
    status: 'em_andamento',
    sync_state: 'ok',
    last_synced_base_sha: null,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Ambiente git real: origin bare + clone + feats + base promovida
// ---------------------------------------------------------------------------

interface GitEnv {
  root: string
  origin: string
  repo: string
  baseTip: string
}

async function createEnv(): Promise<GitEnv> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-gf9-crash-boot-'))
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

/** Cria `feat/<slug>` a partir da base, comete arquivo próprio e publica. */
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

/** Avança a base (deploy confirmado). `env.baseTip` permanece o ponto de divisão. */
async function advanceBase(env: GitEnv, name: string, content: string): Promise<string> {
  await writeFile(join(env.repo, name), content)
  await git(['add', name], env.repo)
  await git(['commit', '-m', `base: ${name}`], env.repo)
  await git(['push', '--quiet', 'origin', BASE], env.repo)
  return git(['rev-parse', 'HEAD'], env.repo)
}

async function originTip(env: GitEnv, branch: string): Promise<string> {
  await git(['fetch', '--quiet', 'origin'], env.repo)
  return git(['rev-parse', `origin/${branch}`], env.repo)
}

/** Contagem explícita de merge commits entre o tip original da feat e o tip atual. */
async function mergeCount(env: GitEnv, fromSha: string, toSha: string): Promise<number> {
  return Number(await git(['rev-list', '--count', '--merges', `${fromSha}..${toSha}`], env.repo))
}

/** Pais do commit (via rev-list --parents): merge = 2 pais. */
async function parentsOf(env: GitEnv, sha: string): Promise<string[]> {
  const out = await git(['rev-list', '--parents', '-n', '1', sha], env.repo)
  return out.split(/\s+/).slice(1)
}

async function isAncestor(env: GitEnv, ancestor: string, descendant: string): Promise<boolean> {
  return git(['merge-base', '--is-ancestor', ancestor, descendant], env.repo).then(() => true, () => false)
}

async function worktreeLines(env: GitEnv): Promise<string[]> {
  return (await git(['worktree', 'list'], env.repo)).trim().split('\n')
}

// ---------------------------------------------------------------------------
// Harness do reconciliador: runSweep REAL (executor GF8) com git injetável
// ---------------------------------------------------------------------------

const silentLogger = { warn: () => undefined, info: () => undefined }
const quickSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.min(ms, 1)))

interface ReconcilerHarness {
  reconciler: FeatureSyncReconciler
  gitOps: Array<string[]>
  logs: string[]
}

/**
 * Monta o reconciliador como no boot do motor (flag via pool, claim via
 * motor_queue_leadership), mas com o executor GF8 real sob `runGit` espião —
 * `leaseRetryDelayMs`/`sleep` rápidos para não depender de wall-clock de 2s.
 */
function makeReconcilerHarness(db: ReturnType<typeof createFakeDb>, env: GitEnv, leaseWaitTimeoutMs = 250): ReconcilerHarness {
  const gitOps: Array<string[]> = []
  const logs: string[] = []
  const runGit: FeatureSyncGitRunner = async (args, cwd) => {
    gitOps.push(args)
    return git(args, cwd)
  }
  const reconciler = new FeatureSyncReconciler(db.pool, {
    instanceId: 'gf9-e2e@host',
    leaseWaitTimeoutMs,
    logger: { warn: m => logs.push(m), info: m => logs.push(m) },
    runSweep: (pool, input, deps) => runFeatureSyncSweep(pool, input, {
      ...deps,
      runGit,
      leaseRetryDelayMs: 0,
      sleep: quickSleep,
    }),
  })
  return { reconciler, gitOps, logs }
}

/** Operações git de escrita de merge (nunca permitidas em ciclo idempotente). */
function mergeOps(gitOps: Array<string[]>): Array<string[]> {
  return gitOps.filter(args => ['merge', 'commit', 'push', 'worktree'].includes(args[0]))
}

function expectSweptProject(result: Awaited<ReturnType<FeatureSyncReconciler['reconcile']>>, expected: Record<string, unknown>) {
  expect(result.enabled).toBe(true)
  expect(result.projects).toHaveLength(1)
  expect(result.projects[0]).toMatchObject(expected)
  return result.projects[0]
}

/** Nenhum UPDATE canônico do executor observados fora das formas permitidas. */
function assertOnlyExecutorUpdates(db: ReturnType<typeof createFakeDb>, ids: number[], baseHead: string) {
  for (const call of db.anyFuncionalidadeUpdate()) {
    expect(call.sql.startsWith('UPDATE funcionalidades SET last_synced_base_sha')).toBe(true)
    expect(call.params[1]).toBe('ok')
    expect(ids).toContain(Number(call.params[2]))
    if (baseHead) expect(call.params[0]).toBe(baseHead)
  }
}

// ---------------------------------------------------------------------------

describe('FeatureSyncReconciler — e2e crash/boot com git real (GF9, §9)', () => {
  it('crash no meio da varredura (pós-push da 1ª de 2) → reconcile() de boot completa sem duplicar merges; ciclo seguinte é idempotente', async () => {
    const env = await createEnv()
    const featAlphaTip = await addFeature(env, 'alfa', { 'feat-alfa.txt': 'alfa\n' })
    const featBetaTip = await addFeature(env, 'beta', { 'feat-beta.txt': 'beta\n' })
    const newBase = await advanceBase(env, 'deploy-novo.txt', 'deploy\n')

    const alfa = makeFuncionalidade({ id: 101, slug: 'alfa', last_synced_base_sha: env.baseTip })
    const beta = makeFuncionalidade({ id: 102, slug: 'beta', last_synced_base_sha: env.baseTip })
    const db = createFakeDb({
      flag: '1',
      funcionalidades: [alfa, beta],
      configs: { [PROJECT]: { repo_path: env.repo, repo_path_host: null, project_layout: 'monorepo' } },
    })

    // --- varredura do hook GF8 com processo morto logo após o push da 1ª ---
    let dead = false
    let pushesExecuted = 0
    const crashGit: FeatureSyncGitRunner = async (args, cwd) => {
      if (dead) throw new Error('simulacao_processo_morto: git indisponivel (processo caiu no meio da varredura)')
      const out = await git(args, cwd)
      if (args[0] === 'push') {
        pushesExecuted += 1
        if (pushesExecuted === 1) {
          dead = true
          throw new Error('simulacao_processo_morto: processo caiu logo apos o push da 1a feature')
        }
      }
      return out
    }
    const crashed = await runFeatureSyncSweep(db.pool, { projectSlug: PROJECT, repoPath: env.repo }, {
      instanceId: 'sweep-crash@host',
      leaseRetryDelayMs: 0,
      leaseWaitTimeoutMs: 50,
      sleep: quickSleep,
      logger: silentLogger,
      runGit: crashGit,
    })

    // Plano cobriu as duas; nada foi gravado (crash entre push e UPDATE da 1ª,
    // 2ª nunca processada) e as duas features falharam sem UPDATE parcial.
    expect(crashed.enabled && crashed.planned).toBe(2)
    if (!crashed.enabled) throw new Error('varredura deveria estar habilitada')
    expect(crashed.synced).toHaveLength(0)
    expect(crashed.conflicts).toHaveLength(0)
    expect(crashed.failures.map(f => f.funcionalidadeId).sort()).toEqual([101, 102])
    expect(crashed.failures.find(f => f.funcionalidadeId === 101)?.erro).toContain('simulacao_processo_morto')
    expect(db.anyFuncionalidadeUpdate()).toHaveLength(0)
    expect(alfa.last_synced_base_sha).toBe(env.baseTip)
    expect(beta.last_synced_base_sha).toBe(env.baseTip)

    // Janela perigosa confirmada no git: feat/alfa tem a base integrada no
    // origin (push OK / UPDATE perdido); feat/beta segue divergente e intocada.
    const alfaCrashTip = await originTip(env, 'feat/alfa')
    expect(alfaCrashTip).not.toBe(featAlphaTip)
    expect(await isAncestor(env, newBase, alfaCrashTip)).toBe(true)
    expect(await mergeCount(env, featAlphaTip, alfaCrashTip)).toBe(1)
    expect(await originTip(env, 'feat/beta')).toBe(featBetaTip)

    // Leases escopados liberados no finally mesmo com throw do git.
    expect(db.liveLease(`project:${PROJECT}:integration:alfa`)).toBeUndefined()
    expect(db.liveLease(`project:${PROJECT}:integration:beta`)).toBeUndefined()

    // --- boot: FeatureSyncReconciler.reconcile() reexecuta o executor real ---
    const shaUpdatesBeforeReconcile = db.shaUpdateCalls().length
    const harness = makeReconcilerHarness(db, env)
    const result = await harness.reconciler.reconcile()

    const project = expectSweptProject(result, {
      projectSlug: PROJECT, status: 'swept', planned: 2, synced: 2, conflicts: 0,
    })
    expect(project.failures).toBeUndefined()

    // As duas terminam ok com sha = baseHead no banco (fonte: entidade).
    expect(alfa).toMatchObject({ sync_state: 'ok', last_synced_base_sha: newBase })
    expect(beta).toMatchObject({ sync_state: 'ok', last_synced_base_sha: newBase })

    // Zero duplicação: CADA feat tem exatamente 1 merge commit trazendo a base.
    const alfaFinal = await originTip(env, 'feat/alfa')
    const betaFinal = await originTip(env, 'feat/beta')
    // alfa: o reconcile NÃO remergeiu (tip inalterado desde o crash — só o
    // registro foi reconciliado).
    expect(alfaFinal).toBe(alfaCrashTip)
    for (const [tip, initial] of [[alfaFinal, featAlphaTip], [betaFinal, featBetaTip]] as const) {
      expect(await mergeCount(env, initial, tip)).toBe(1)
      expect(await parentsOf(env, tip)).toHaveLength(2)
      expect(await isAncestor(env, newBase, tip)).toBe(true)
      expect(await isAncestor(env, initial, tip)).toBe(true)
      expect(await git(['show', `${tip}:deploy-novo.txt`], env.repo)).toBe('deploy')
    }

    // Base e refs locais intactas; working tree limpo; nenhuma scratch viva.
    expect(await git(['rev-parse', BASE], env.repo)).toBe(newBase)
    expect(await originTip(env, BASE)).toBe(newBase)
    expect(await git(['status', '--porcelain'], env.repo)).toBe('')
    expect(await worktreeLines(env)).toHaveLength(1)
    expect((await readdir(env.repo)).some(name => name.startsWith('.motor-feature-sync-'))).toBe(false)

    // Nenhum UPDATE fora da forma canônica do executor; claim do reconciliador
    // liberado; nenhuma escrita em deploy_requests/tarefas.
    assertOnlyExecutorUpdates(db, [101, 102], newBase)
    expect(db.shaUpdateCalls().slice(shaUpdatesBeforeReconcile)).toHaveLength(2)
    expect(db.liveLease(featureSyncReconcilerResourceKey(PROJECT))).toBeUndefined()
    expect(db.calls.some(call => call.sql.includes('deploy_requests') || call.sql.includes('tarefas'))).toBe(false)

    // --- IDEMPOTÊNCIA DE CICLO: segundo reconcile() após a conclusão ---
    const callsBeforeSecond = db.calls.length
    harness.gitOps.length = 0
    const second = await harness.reconciler.reconcile()
    expectSweptProject(second, { projectSlug: PROJECT, status: 'swept', planned: 0, synced: 0, conflicts: 0 })
    expect(mergeOps(harness.gitOps)).toHaveLength(0)
    const newCalls = db.calls.slice(callsBeforeSecond)
    expect(newCalls.filter(call => call.sql.startsWith('UPDATE funcionalidades'))).toHaveLength(0)
    // nenhum lease escopado de feature no ciclo idempotente (só flag/candidatos/claim)
    expect(newCalls.filter(call => call.sql.startsWith('INSERT INTO motor_queue_leadership'))
      .every(call => String(call.params[0]) === featureSyncReconcilerResourceKey(PROJECT))).toBe(true)
    // refs também inalteradas
    expect(await originTip(env, 'feat/alfa')).toBe(alfaFinal)
    expect(await originTip(env, 'feat/beta')).toBe(betaFinal)
  }, 180_000)

  it('push OK com UPDATE perdido: reconcile() apenas reconcilia o registro — nenhum merge commit novo (contagem de merges não muda)', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'gamma', { 'feat-gamma.txt': 'gamma\n' })
    const newBase = await advanceBase(env, 'deploy-novo.txt', 'deploy\n')

    const gamma = makeFuncionalidade({ id: 201, slug: 'gamma', last_synced_base_sha: env.baseTip })
    const db = createFakeDb({
      flag: '1',
      funcionalidades: [gamma],
      configs: { [PROJECT]: { repo_path: env.repo, repo_path_host: null, project_layout: 'monorepo' } },
      // o UPDATE pós-push "cai" com o processo: merge publicado, registro velho
      dropShaUpdates: 1,
    })

    const sweep = await runFeatureSyncSweep(db.pool, { projectSlug: PROJECT, repoPath: env.repo }, {
      instanceId: 'sweep@host',
      leaseRetryDelayMs: 0,
      leaseWaitTimeoutMs: 50,
      sleep: quickSleep,
      logger: silentLogger,
    })
    if (!sweep.enabled) throw new Error('varredura deveria estar habilitada')
    expect(sweep.synced).toHaveLength(1)
    const pushedTip = await originTip(env, 'feat/gamma')
    expect(pushedTip).not.toBe(featTip)
    expect(await mergeCount(env, featTip, pushedTip)).toBe(1)
    // UPDATE perdido: banco segue divergente
    expect(gamma.last_synced_base_sha).toBe(env.baseTip)

    // reconcile(): base já ancestral → só reconcilia o registro no banco
    const harness = makeReconcilerHarness(db, env)
    const result = await harness.reconciler.reconcile()
    expectSweptProject(result, { projectSlug: PROJECT, status: 'swept', planned: 1, synced: 1, conflicts: 0 })

    // Nenhum merge commit NOVO: tip idêntico ao pós-crash, contagem não mudou
    expect(await originTip(env, 'feat/gamma')).toBe(pushedTip)
    expect(await mergeCount(env, featTip, pushedTip)).toBe(1)
    // Nenhuma operação git de escrita de merge no ciclo de reconciliação
    expect(mergeOps(harness.gitOps)).toHaveLength(0)
    // Registro reconciliado no banco (1 UPDATE canônico do executor)
    expect(gamma).toMatchObject({ sync_state: 'ok', last_synced_base_sha: newBase })
    assertOnlyExecutorUpdates(db, [201], newBase)
    expect(await worktreeLines(env)).toHaveLength(1)
  }, 120_000)

  it('varredura ativa concorrente: lease vivo → skipped_active_sweep sem merge; lease órfão expirado → reconcile conclui com exatamente 1 merge', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'delta', { 'feat-delta.txt': 'delta\n' })
    const newBase = await advanceBase(env, 'deploy-novo.txt', 'deploy\n')

    const featureLeaseKey = `project:${PROJECT}:integration:delta`
    const delta = makeFuncionalidade({ id: 301, slug: 'delta', last_synced_base_sha: env.baseTip })
    const db = createFakeDb({
      flag: '1',
      funcionalidades: [delta],
      configs: { [PROJECT]: { repo_path: env.repo, repo_path_host: null, project_layout: 'monorepo' } },
      // varredura do hook GF8 em progresso: lease da feature vivo, NÃO expirado
      leases: { [featureLeaseKey]: { holder: 'hook-gf8@host', expiresAtMs: Date.now() + 60_000 } },
    })

    // leaseWaitTimeoutMs 0 = uma tentativa, sem competir com a varredura ativa
    const harness = makeReconcilerHarness(db, env, 0)
    const first = await harness.reconciler.reconcile()
    expectSweptProject(first, { projectSlug: PROJECT, status: 'skipped', reason: 'skipped_active_sweep', planned: 1 })
    expect(harness.logs.some(line => line.includes('"skipped_active_sweep"'))).toBe(true)

    // Nenhum merge, nenhum UPDATE; lease alheio permanece vivo e intocado
    expect(await originTip(env, 'feat/delta')).toBe(featTip)
    expect(delta.last_synced_base_sha).toBe(env.baseTip)
    expect(db.anyFuncionalidadeUpdate()).toHaveLength(0)
    const foreign = db.liveLease(featureLeaseKey)
    expect(foreign?.holder).toBe('hook-gf8@host')
    expect(foreign && foreign.expiresAtMs > Date.now() + 30_000).toBe(true)
    // claim do reconciliador foi liberado (não bloqueia o próximo ciclo)
    expect(db.liveLease(featureSyncReconcilerResourceKey(PROJECT))).toBeUndefined()
    expect(mergeOps(harness.gitOps)).toHaveLength(0)

    // Lease órfão expira (hook crashado; TTL 30s) → ciclo seguinte reconcilia
    db.leases[featureLeaseKey].expiresAtMs = Date.now() - 1_000
    harness.gitOps.length = 0
    const second = await harness.reconciler.reconcile()
    expectSweptProject(second, { projectSlug: PROJECT, status: 'swept', planned: 1, synced: 1, conflicts: 0 })

    const finalTip = await originTip(env, 'feat/delta')
    expect(finalTip).not.toBe(featTip)
    // exatamente 1 merge trazendo a base — sem duplicação pela competição
    expect(await mergeCount(env, featTip, finalTip)).toBe(1)
    expect(await parentsOf(env, finalTip)).toHaveLength(2)
    expect(await isAncestor(env, newBase, finalTip)).toBe(true)
    expect(delta).toMatchObject({ sync_state: 'ok', last_synced_base_sha: newBase })
    assertOnlyExecutorUpdates(db, [301], newBase)
    expect(await worktreeLines(env)).toHaveLength(1)
  }, 120_000)
})
