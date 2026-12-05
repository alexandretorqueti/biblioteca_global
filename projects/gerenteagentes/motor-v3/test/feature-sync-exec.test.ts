/**
 * GF8 (executor) — aceíte de `runFeatureSyncSweep` com repositório git
 * temporário real (origin bare + clone, padrão gf6-topologia-branches.test.ts)
 * e pool fake nos SQL canônicos (padrão feature-provision.test.ts).
 *
 * Cobre os critérios §9 GF8:
 * 1. merge limpo avança `feat/<slug>` no remoto e grava
 *    `last_synced_base_sha=baseHead` com `sync_state='ok'`;
 * 2. conflito → `merge --abort` imediato (feat idêntica ao pré-merge em ref e
 *    working tree), `sync_state='conflict'` gravado, sha intacto, callback
 *    recebe arquivos e SHAs dos dois lados;
 * 3. falha injetada após o merge, antes de commit/UPDATE → worktree removida,
 *    `git status` limpo, nenhum UPDATE; reexecução refaz o merge sem duplicar;
 * 4. reexecução após sucesso → zero operações git por feature e zero UPDATE
 *    (planFeatureSync filtra sincronizadas com sync_state='ok');
 * 5. flag `MOTOR_FEATURES_ENABLED` desligada → nenhum git/SELECT de
 *    entidade/lease (deps espiãs);
 * 6. isolamento: features `concluida`/já-sincronizadas não são tocadas; lease
 *    ocupado em uma feature não interrompe as demais;
 * 7. GF14 (§8.1.4) fechamento level-triggered: conflito → resolução mergeada
 *    na feat por fora → varredura seguinte reconcilia conflict→ok + sha sem
 *    merge commit duplicado; conflito persistente re-detectado é idempotente
 *    (só `sync_state='conflict'` gravado; sha/feat intocados).
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  runFeatureSyncSweep,
  type FeatureSyncSweepResult,
} from '../src/features/feature-sync-exec.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

const BASE = 'base-desenvolvimento'
const PROJECT = 'projeto-gf8'

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

// ---------------------------------------------------------------------------
// Pool fake — interpreta os SQL canônicos de flag/lease/funcionalidades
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

interface FakeDbOptions {
  flag?: string | null
  funcionalidades?: FuncionalidadeState[]
  /** holder inicial por chave de lease (simula lease ocupado por outra instância). */
  holders?: Record<string, string>
}

function createFakeDb(options: FakeDbOptions = {}) {
  const holders: Record<string, string> = { ...(options.holders ?? {}) }
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const funcionalidades = options.funcionalidades ?? []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).trim()
    calls.push({ sql: s, params })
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
      // espelha o WHERE da varredura: projeto + em_andamento
      return [funcionalidades.filter(row => row.project_slug === projectSlug && row.status === 'em_andamento'), []]
    }
    if (s.startsWith('UPDATE funcionalidades SET last_synced_base_sha')) {
      const row = funcionalidades.find(candidate => candidate.id === Number(params[2]))
      if (row) { row.last_synced_base_sha = String(params[0]); row.sync_state = String(params[1]) }
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('UPDATE funcionalidades SET sync_state')) {
      const row = funcionalidades.find(candidate => candidate.id === Number(params[1]))
      if (row) row.sync_state = String(params[0])
      return [{ affectedRows: 1 }, []]
    }
    throw new Error(`SQL inesperado no mock: ${s.slice(0, 90)}`)
  })
  return { query, calls, holders, funcionalidades }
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

/** deps de lease rápidos (não esperam retry real de 2s); flag vem do pool fake. */
function sweepDeps(extra: Record<string, unknown> = {}) {
  return {
    instanceId: 'test@host',
    leaseRetryDelayMs: 0,
    leaseWaitTimeoutMs: 5,
    sleep: () => new Promise<void>(resolve => setTimeout(resolve, 1)),
    ...extra,
  }
}

function expectEnabled(result: FeatureSyncSweepResult) {
  if (result.enabled === false) throw new Error(`varredura desligada inesperadamente: ${JSON.stringify(result)}`)
  return result
}

// ---------------------------------------------------------------------------
// Ambiente git real: origin bare + clone com base promovida
// ---------------------------------------------------------------------------

interface GitEnv {
  root: string
  origin: string
  repo: string
  baseTip: string
}

async function createEnv(): Promise<GitEnv> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-feature-sync-'))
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

/** Cria `feat/<slug>` a partir de `fromSha`, comete `files` e publica no origin. */
async function addFeature(env: GitEnv, slug: string, files: Record<string, string>, fromSha?: string): Promise<string> {
  const branch = `feat/${slug}`
  const wt = join(env.root, `wt-${slug}`)
  await git(['worktree', 'add', '--quiet', '-b', branch, wt, fromSha ?? BASE], env.repo)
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

/** Avança a base (commit + push no origin), como um deploy confirmado faria.
 * `env.baseTip` permanece o ponto de divisão das feats (c1). */
async function advanceBase(env: GitEnv, name: string, content: string): Promise<string> {
  await writeFile(join(env.repo, name), content)
  await git(['add', name], env.repo)
  await git(['commit', '-m', `base: ${name}`], env.repo)
  await git(['push', '--quiet', 'origin', BASE], env.repo)
  return git(['rev-parse', 'HEAD'], env.repo)
}

async function originFeatSha(env: GitEnv, slug: string): Promise<string> {
  await git(['fetch', '--quiet', 'origin', `feat/${slug}`], env.repo)
  return git(['rev-parse', 'FETCH_HEAD'], env.repo)
}

async function statusPorcelain(cwd: string): Promise<string> {
  return git(['status', '--porcelain'], cwd)
}

/**
 * Simula a resolução do conflito "por fora" (tarefa de correção da GF14 ou
 * humano): worktree em `feat/<slug>`, merge da base, resolução manual do
 * arquivo em conflito e push — exatamente o estado que a próxima passagem da
 * varredura deve encontrar.
 */
async function resolveConflictOnFeat(env: GitEnv, slug: string, baseSha: string, resolvedContent: string): Promise<string> {
  const branch = `feat/${slug}`
  const wt = join(env.root, `wt-resolve-${slug}`)
  await git(['worktree', 'add', '--quiet', wt, branch], env.repo)
  await git(['config', 'user.email', 'test@example.invalid'], wt)
  await git(['config', 'user.name', 'Motor v3 test'], wt)
  await git(['merge', '--no-ff', '--no-commit', baseSha], wt).catch(() => undefined) // conflito esperado
  await writeFile(join(wt, 'shared.txt'), resolvedContent)
  await git(['add', 'shared.txt'], wt)
  await git(['commit', '--no-edit'], wt)
  await git(['push', '--quiet', 'origin', branch], wt)
  const tip = await git(['rev-parse', 'HEAD'], wt)
  await git(['worktree', 'remove', '--force', wt], env.repo)
  return tip
}

// ---------------------------------------------------------------------------

describe('runFeatureSyncSweep (GF8 executor)', () => {
  it('flag desligada: nenhuma chamada git, nenhum SELECT de entidade, nenhum lease', async () => {
    const db = createFakeDb({ flag: '0', funcionalidades: [makeFuncionalidade()] })
    const runGit = vi.fn(async () => '')
    const onConflict = vi.fn()

    const result = await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: '/repo/qualquer',
    }, { ...sweepDeps(), runGit, onConflict, flagResolver: undefined })

    expect(result).toEqual({ enabled: false, skipped: 'flag_desativada', planned: 0, synced: [], conflicts: [], failures: [] })
    expect(runGit).not.toHaveBeenCalled()
    expect(onConflict).not.toHaveBeenCalled()
    // somente a leitura da flag; nada de funcionalidades/lease
    expect(db.calls).toHaveLength(1)
    expect(db.calls[0].sql).toContain('motor_configuracoes')
    expect(db.calls.some(call => call.sql.includes('funcionalidades'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('motor_queue_leadership'))).toBe(false)
  })

  it('flag ausente (sem chave) também desliga: mesmo contrato de feature-provision', async () => {
    const db = createFakeDb({ flag: null, funcionalidades: [makeFuncionalidade()] })
    const runGit = vi.fn(async () => '')

    const result = await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: '/repo/qualquer',
    }, { ...sweepDeps(), runGit })

    expect(result.enabled).toBe(false)
    expect(runGit).not.toHaveBeenCalled()
  })

  it('merge limpo: feat avança no remoto (merge commit), sha/sync_state gravados, base intacta, sem resíduo', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'feat.txt': 'trabalho\n' })
    const newBase = await advanceBase(env, 'base-novo.txt', 'deploy\n')
    const entidade = makeFuncionalidade({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade] })
    const onConflict = vi.fn()

    const result = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, { ...sweepDeps(), onConflict }))

    expect(result.planned).toBe(1)
    expect(result.synced).toHaveLength(1)
    expect(result.conflicts).toHaveLength(0)
    expect(result.failures).toHaveLength(0)
    expect(result.synced[0]).toMatchObject({
      slug: 'piloto', branch: 'feat/piloto', baseSha: newBase, featShaAnterior: featTip, reconciled: false,
    })

    // remoto avançou para um merge commit (2 pais) que contém a base nova
    const pushed = await originFeatSha(env, 'piloto')
    expect(pushed).toBe(result.synced[0].mergeSha)
    expect(pushed).not.toBe(featTip)
    const parents = (await git(['rev-list', '--parents', '-n', '1', pushed], env.repo)).split(/\s+/).slice(1)
    expect(parents).toHaveLength(2)
    await expect(git(['merge-base', '--is-ancestor', newBase, pushed], env.repo)).resolves.toBe('')
    await expect(git(['merge-base', '--is-ancestor', featTip, pushed], env.repo)).resolves.toBe('')
    expect(await git(['show', `${pushed}:base-novo.txt`], env.repo)).toBe('deploy')

    // entidade: sha = baseHead, sync_state = ok; lease escopado por feature, liberado
    expect(entidade.last_synced_base_sha).toBe(newBase)
    expect(entidade.sync_state).toBe('ok')
    const leaseKey = `project:${PROJECT}:integration:piloto`
    expect(db.calls.find(call => call.sql.startsWith('INSERT INTO motor_queue_leadership'))?.params[0]).toBe(leaseKey)
    expect(db.calls.find(call => call.sql.startsWith('UPDATE motor_queue_leadership'))?.params).toEqual([leaseKey, 'test@host'])
    expect(db.holders[leaseKey]).toBeUndefined()
    // nenhuma escrita fora de funcionalidades (deploy_requests/tarefas intocáveis)
    expect(db.calls.some(call => call.sql.includes('deploy_requests') || call.sql.includes('tarefas'))).toBe(false)

    // repo limpo: sem worktree scratch, sem resíduo, working tree da base intacto
    expect(await statusPorcelain(env.repo)).toBe('')
    expect((await git(['worktree', 'list'], env.repo)).trim().split('\n')).toHaveLength(1)
    expect((await readdir(env.repo)).some(name => name.startsWith('.motor-feature-sync-'))).toBe(false)
    // base local/origin inalteradas pelo merge da feat (a varredura não move base)
    expect(await git(['rev-parse', BASE], env.repo)).toBe(newBase)
  }, 60_000)

  it('conflito: abort imediato (feat idêntica ao pré-merge), sync_state=conflict, sha intacto, callback com arquivos e SHAs', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'shared.txt': 'lado-feat\n' })
    const newBase = await advanceBase(env, 'shared.txt', 'lado-base\n')
    const entidade = makeFuncionalidade({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade] })
    const onConflict = vi.fn()

    const result = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, { ...sweepDeps(), onConflict }))

    expect(result.synced).toHaveLength(0)
    expect(result.failures).toHaveLength(0)
    expect(result.conflicts).toHaveLength(1)
    const alert = result.conflicts[0]
    expect(alert).toMatchObject({
      funcionalidadeId: 1, slug: 'piloto', projectSlug: PROJECT, branch: 'feat/piloto',
      baseSha: newBase, featSha: featTip,
    })
    expect(alert.arquivos).toContain('shared.txt')
    expect(onConflict).toHaveBeenCalledTimes(1)
    expect(onConflict).toHaveBeenCalledWith(alert)

    // feat intocada: ref local e remoto idênticas ao pré-merge, working tree limpo
    expect(await git(['rev-parse', 'feat/piloto'], env.repo)).toBe(featTip)
    expect(await originFeatSha(env, 'piloto')).toBe(featTip)
    expect(await statusPorcelain(env.repo)).toBe('')
    expect((await git(['worktree', 'list'], env.repo)).trim().split('\n')).toHaveLength(1)

    // entidade: conflict gravado, sha intacto (não avançou para a base conflitante)
    expect(entidade.sync_state).toBe('conflict')
    expect(entidade.last_synced_base_sha).toBe(env.baseTip)
    const conflictUpdate = db.calls.find(call => call.sql.startsWith('UPDATE funcionalidades SET sync_state'))
    expect(conflictUpdate?.params).toEqual(['conflict', 1])
    expect(db.calls.some(call => call.sql.startsWith('UPDATE funcionalidades SET last_synced_base_sha'))).toBe(false)
  }, 60_000)

  it('falha injetada após o merge (antes de commit/UPDATE): nada gravado, worktree removida, status limpo; reexecução refaz sem duplicar', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'feat.txt': 'trabalho\n' })
    const newBase = await advanceBase(env, 'base-novo.txt', 'deploy\n')
    const entidade = makeFuncionalidade({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade] })

    // 1ª passada: git real, mas o commit falha (falha injetada no meio)
    const runGitFaulty = async (args: string[], cwd: string): Promise<string> => {
      if (args[0] === 'commit') throw new Error('falha_injetada: disk full')
      return git(args, cwd)
    }
    const primeira = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, { ...sweepDeps(), runGit: runGitFaulty }))

    expect(primeira.synced).toHaveLength(0)
    expect(primeira.conflicts).toHaveLength(0)
    expect(primeira.failures).toHaveLength(1)
    expect(primeira.failures[0].erro).toContain('falha_injetada')
    // nenhum UPDATE de sha/conflict; sync_state/sha originais preservados
    expect(db.calls.some(call => call.sql.startsWith('UPDATE funcionalidades'))).toBe(false)
    expect(entidade.last_synced_base_sha).toBe(env.baseTip)
    expect(entidade.sync_state).toBe('ok')
    // feat não avançou (local e remoto); repo limpo, sem worktree residual
    expect(await git(['rev-parse', 'feat/piloto'], env.repo)).toBe(featTip)
    expect(await originFeatSha(env, 'piloto')).toBe(featTip)
    expect(await statusPorcelain(env.repo)).toBe('')
    expect((await git(['worktree', 'list'], env.repo)).trim().split('\n')).toHaveLength(1)
    expect((await readdir(env.repo)).some(name => name.startsWith('.motor-feature-sync-'))).toBe(false)

    // 2ª passada: sem a falha — refaz o merge e publica um único merge commit
    const segunda = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, sweepDeps()))

    expect(segunda.synced).toHaveLength(1)
    expect(segunda.synced[0].reconciled).toBe(false)
    expect(entidade.last_synced_base_sha).toBe(newBase)
    const pushed = await originFeatSha(env, 'piloto')
    expect(pushed).toBe(segunda.synced[0].mergeSha)
    // sem duplicação: exatamente um merge commit novo desde o tip pré-varredura
    expect(await git(['rev-list', '--count', '--merges', `${featTip}..${pushed}`], env.repo)).toBe('1')
  }, 120_000)

  it('reexecução após sucesso: zero operações git por feature e zero UPDATE (planFeatureSync filtra)', async () => {
    const env = await createEnv()
    await addFeature(env, 'piloto', { 'feat.txt': 'trabalho\n' })
    await advanceBase(env, 'base-novo.txt', 'deploy\n')
    const entidade = makeFuncionalidade({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade] })

    const gitCalls: Array<string[]> = []
    const runGitSpy = async (args: string[], cwd: string): Promise<string> => {
      gitCalls.push(args)
      return git(args, cwd)
    }

    const primeira = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, { ...sweepDeps(), runGit: runGitSpy }))
    expect(primeira.planned).toBe(1)
    expect(db.calls.filter(call => call.sql.startsWith('UPDATE funcionalidades'))).toHaveLength(1)

    gitCalls.length = 0
    const callsBefore = db.calls.length
    const segunda = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, { ...sweepDeps(), runGit: runGitSpy }))

    expect(segunda.planned).toBe(0)
    expect(segunda.synced).toHaveLength(0)
    expect(segunda.conflicts).toHaveLength(0)
    expect(segunda.failures).toHaveLength(0)
    // nenhuma operação por-feature: sem worktree/merge/commit/push e sem fetch da feat
    expect(gitCalls.filter(args => args[0] === 'merge' || args[0] === 'commit' || args[0] === 'push' || args[0] === 'worktree')).toHaveLength(0)
    expect(gitCalls.some(args => args[0] === 'fetch' && args.some(arg => String(arg).startsWith('feat/')))).toBe(false)
    // nenhuma SQL nova além da flag + SELECT de entidades + resolução da base (sem lease, sem UPDATE)
    const novas = db.calls.slice(callsBefore)
    expect(novas.some(call => call.sql.includes('motor_queue_leadership'))).toBe(false)
    expect(novas.some(call => call.sql.startsWith('UPDATE funcionalidades'))).toBe(false)
  }, 120_000)

  it('filtro sempre via planFeatureSync: concluida/ja-sincronizadas nao sao tocadas; pendente mergeia; conflict re-entra (retry GF14 §8.1.4)', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'pendente', { 'feat.txt': 'x\n' })
    await addFeature(env, 'sincronizada', { 'ok.txt': 'y\n' })
    // add/add em base-novo.txt: o retry deste conflito vai conflitar de novo
    await addFeature(env, 'em-conflito', { 'base-novo.txt': 'lado-11\n' })
    const newBase = await advanceBase(env, 'base-novo.txt', 'deploy\n')
    const sincronizadaSha = await originFeatSha(env, 'sincronizada')

    const emConflito = makeFuncionalidade({ id: 11, slug: 'em-conflito', last_synced_base_sha: env.baseTip, sync_state: 'conflict' })
    const db = createFakeDb({
      flag: '1',
      funcionalidades: [
        makeFuncionalidade({ id: 10, slug: 'pendente', last_synced_base_sha: env.baseTip }),
        emConflito,
        // já sincronizada com o HEAD atual da base: fora do plano (sha == baseHead, ok)
        makeFuncionalidade({ id: 12, slug: 'sincronizada', last_synced_base_sha: newBase }),
        makeFuncionalidade({ id: 13, slug: 'concluida-antiga', last_synced_base_sha: env.baseTip, status: 'concluida' }),
        // outro projeto: fora da varredura deste project_slug
        makeFuncionalidade({ id: 14, project_slug: 'outro-projeto', slug: 'vizinha', last_synced_base_sha: env.baseTip }),
      ],
    })

    const result = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, sweepDeps()))

    // retry GF14 §8.1.4: a feature em conflito re-entra no plano junto da pendente
    expect(result.planned).toBe(2)
    expect(result.synced).toHaveLength(1)
    expect(result.synced[0].slug).toBe('pendente')
    expect(result.synced[0].featShaAnterior).toBe(featTip)
    expect(result.synced[0].baseSha).toBe(newBase)
    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0]).toMatchObject({ funcionalidadeId: 11, slug: 'em-conflito', baseSha: newBase })
    expect(result.failures).toHaveLength(0)
    expect(sincronizadaSha).not.toBe('')

    // lease/UPDATE apenas para pendente + retry do conflito (nunca 12/13/14)
    const leaseKeys = [...new Set(db.calls
      .filter(call => call.sql.startsWith('INSERT INTO motor_queue_leadership'))
      .map(call => String(call.params[0])))]
    expect(leaseKeys).toEqual([
      `project:${PROJECT}:integration:pendente`,
      `project:${PROJECT}:integration:em-conflito`,
    ])
    const updates = db.calls.filter(call => call.sql.startsWith('UPDATE funcionalidades'))
    expect(updates).toHaveLength(2)
    expect(updates[0].params).toEqual([newBase, 'ok', 10])
    expect(updates[1].params).toEqual(['conflict', 11])
    // o retry do conflito não avançou o sha da entidade
    expect(emConflito.last_synced_base_sha).toBe(env.baseTip)
    expect(emConflito.sync_state).toBe('conflict')
  }, 120_000)

  it('GF14 §8.1.4 e2e: conflito → resolucao mergeada na feat por fora → varredura seguinte fecha o ciclo (reconciled=true, zero merge duplicado)', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'shared.txt': 'lado-feat\n' })
    const newBase = await advanceBase(env, 'shared.txt', 'lado-base\n')
    const entidade = makeFuncionalidade({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade] })

    // 1ª passagem: conflito → sync_state='conflict', sha intacto
    const primeira = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, sweepDeps()))
    expect(primeira.conflicts).toHaveLength(1)
    expect(entidade.sync_state).toBe('conflict')
    expect(entidade.last_synced_base_sha).toBe(env.baseTip)

    // Resolução por fora (tarefa de correção GF14): merge da base na feat,
    // conflito resolvido manualmente, push.
    const resolvedTip = await resolveConflictOnFeat(env, 'piloto', newBase, 'resolvido\n')
    const callsAfterPrimeira = db.calls.length

    // 2ª passagem (mesmo baseHead): retry do plano fecha o ciclo via ramo
    // crash-safe — reconciled=true, sem nenhum comando git de escrita novo.
    const gitCalls: Array<string[]> = []
    const runGitSpy = async (args: string[], cwd: string): Promise<string> => {
      gitCalls.push(args)
      return git(args, cwd)
    }
    const segunda = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, { ...sweepDeps(), runGit: runGitSpy }))

    expect(segunda.planned).toBe(1)
    expect(segunda.synced).toHaveLength(1)
    expect(segunda.conflicts).toHaveLength(0)
    expect(segunda.failures).toHaveLength(0)
    expect(segunda.synced[0]).toMatchObject({
      slug: 'piloto', baseSha: newBase, featShaAnterior: resolvedTip, mergeSha: resolvedTip, reconciled: true,
    })

    // entidade fechada: ok + sha da base; nenhum outro write na 2ª passagem
    expect(entidade.sync_state).toBe('ok')
    expect(entidade.last_synced_base_sha).toBe(newBase)
    const updatesSegunda = db.calls.slice(callsAfterPrimeira).filter(call => call.sql.startsWith('UPDATE funcionalidades'))
    expect(updatesSegunda).toHaveLength(1)
    expect(updatesSegunda[0].sql).toContain('last_synced_base_sha')
    expect(updatesSegunda[0].params).toEqual([newBase, 'ok', 1])

    // feat no remoto é exatamente a resolução: a varredura não criou merge commit
    expect(await originFeatSha(env, 'piloto')).toBe(resolvedTip)
    // exatamente UM merge commit desde o tip pré-conflito (o da resolução)
    expect(await git(['rev-list', '--count', '--merges', `${featTip}..${resolvedTip}`], env.repo)).toBe('1')
    // zero operações de escrita git na 2ª passagem (sem merge/commit/push/worktree)
    expect(gitCalls.filter(args => ['merge', 'commit', 'push', 'worktree'].includes(args[0]))).toHaveLength(0)
    expect(await statusPorcelain(env.repo)).toBe('')
  }, 120_000)

  it('GF14 §8.1.4 e2e: conflito persistente re-detectado nao corrompe estado (retry idempotente, mesmo baseSha)', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'shared.txt': 'lado-feat\n' })
    const newBase = await advanceBase(env, 'shared.txt', 'lado-base\n')
    const entidade = makeFuncionalidade({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [entidade] })
    const onConflict = vi.fn()

    const primeira = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, { ...sweepDeps(), onConflict }))
    expect(primeira.conflicts).toHaveLength(1)
    const writesPrimeira = db.calls.filter(call => call.sql.startsWith('UPDATE funcionalidades')).length

    // 2ª passagem sem resolução (mesmo baseHead): re-entra (retry), re-conflita
    const segunda = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, { ...sweepDeps(), onConflict }))

    expect(segunda.planned).toBe(1)
    expect(segunda.conflicts).toHaveLength(1)
    expect(segunda.synced).toHaveLength(0)
    expect(segunda.failures).toHaveLength(0)
    expect(segunda.conflicts[0]).toMatchObject({ funcionalidadeId: 1, slug: 'piloto', baseSha: newBase, featSha: featTip })
    expect(segunda.conflicts[0].arquivos).toContain('shared.txt')
    // callback re-disparado (a deduplicação de alerta/chat é a jusante, GF8/GF14)
    expect(onConflict).toHaveBeenCalledTimes(2)

    // estado não corrompido: sync_state permanece 'conflict', sha intocado
    expect(entidade.sync_state).toBe('conflict')
    expect(entidade.last_synced_base_sha).toBe(env.baseTip)

    // gravações idempotentes: apenas `UPDATE funcionalidades SET sync_state`
    // (mesmo valor) em cada passagem — nunca o sha
    const updates = db.calls.filter(call => call.sql.startsWith('UPDATE funcionalidades'))
    expect(updates).toHaveLength(writesPrimeira + 1)
    expect(updates.every(call => call.sql.startsWith('UPDATE funcionalidades SET sync_state'))).toBe(true)
    expect(updates.at(-1)?.params).toEqual(['conflict', 1])

    // feat intacta (abort limpo, nenhum merge commit na ref local ou remota)
    expect(await git(['rev-parse', 'feat/piloto'], env.repo)).toBe(featTip)
    expect(await originFeatSha(env, 'piloto')).toBe(featTip)
    expect(await statusPorcelain(env.repo)).toBe('')
    expect((await git(['worktree', 'list'], env.repo)).trim().split('\n')).toHaveLength(1)
  }, 120_000)

  it('isolamento sequencial: lease ocupado em uma feature falha limpo (lease_indisponivel) e as demais continuam', async () => {
    const env = await createEnv()
    await addFeature(env, 'travada', { 'a.txt': 'a\n' })
    await addFeature(env, 'livre', { 'b.txt': 'b\n' })
    const newBase = await advanceBase(env, 'base-novo.txt', 'deploy\n')

    const travada = makeFuncionalidade({ id: 20, slug: 'travada', last_synced_base_sha: env.baseTip })
    const livre = makeFuncionalidade({ id: 21, slug: 'livre', last_synced_base_sha: env.baseTip })
    const db = createFakeDb({
      flag: '1',
      funcionalidades: [travada, livre],
      holders: { [`project:${PROJECT}:integration:travada`]: 'outra-instancia@host' },
    })

    const result = expectEnabled(await runFeatureSyncSweep(db as unknown as never, {
      projectSlug: PROJECT, repoPath: env.repo,
    }, sweepDeps()))

    expect(result.synced).toHaveLength(1)
    expect(result.synced[0].slug).toBe('livre')
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toMatchObject({ funcionalidadeId: 20, slug: 'travada' })
    expect(result.failures[0].erro).toContain('lease_indisponivel')
    // a feature travada não foi gravada; a livre sim; o lease alheio não foi liberado
    expect(travada.last_synced_base_sha).toBe(env.baseTip)
    expect(travada.sync_state).toBe('ok')
    expect(livre.last_synced_base_sha).toBe(newBase)
    expect(db.holders[`project:${PROJECT}:integration:travada`]).toBe('outra-instancia@host')
    expect(db.holders[`project:${PROJECT}:integration:livre`]).toBeUndefined()
  }, 120_000)
})
