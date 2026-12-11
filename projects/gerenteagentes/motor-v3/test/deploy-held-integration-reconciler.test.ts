// @vitest-environment node
/**
 * task-p2-1272 / subtarefa 2 — reconciler da fila de integrações held.
 *
 * Prova dos critérios de aceite:
 *  1. held criado durante a janela do batch → APLICADO na primeira janela
 *     livre, já sobre a base NOVA (git real: após o reconcile, o commit de
 *     integração e o novo tip da base são ancestrais de `origin/<base>`;
 *     o merge nunca é feito sobre a base velha).
 *  2. Deduplicação: ciclos consecutivos sem janela nova não aplicam nem
 *     wakeiam nada; após aplicar, um segundo ciclo não gera segundo
 *     wake/aplicação por linha (máximo um por linha).
 *  3. Lock stale (batch dono morto/ausente) → NENHUMA integração executada,
 *     alerta único registrado (com damping — ciclo seguinte não repete), e o
 *     caminho legado assume (linha permanece `held`; nada é consumido).
 *  4. Nenhum caminho aplica held sem lease de integração adquirido (o spy de
 *     `integrateCommitIntoBase` exige a flag do lease ativa; lease ocupado =
 *     falha operacional → linha fica `held` para o próximo ciclo).
 *  5. Conflito real de merge → linha `failed` + evento de chat
 *     `TASK_INTEGRATION_CONFLICT` + `routeGovernedFailure('integration_conflict')`.
 *  6. Falha operacional (branch alvo inexistente) mantém a linha para o
 *     próximo ciclo; bloqueio ativo e tarefa cancelada tratados.
 *
 * Git real em diretório temporário com origem bare local; MySQL fake com o
 * contrato das consultas do reconciler (mesma filosofia de espiões da
 * subtarefa 1; o schema real é provado na migration test da 0126).
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeldIntegrationQueueReconciler } from '../src/deploy/HeldIntegrationQueueReconciler.js'

const execAsync = promisify(execFile)
// Identidade de commit para TODO processo git filho (inclusive os do
// IntegrateOnVerify, que usa o env herdado do teste — sem isso o merge real
// falha com "Committer identity unknown" no container).
process.env.GIT_AUTHOR_NAME = 'Motor Test'
process.env.GIT_AUTHOR_EMAIL = 'motor@test.local'
process.env.GIT_COMMITTER_NAME = 'Motor Test'
process.env.GIT_COMMITTER_EMAIL = 'motor@test.local'
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Motor Test', GIT_AUTHOR_EMAIL: 'motor@test.local',
  GIT_COMMITTER_NAME: 'Motor Test', GIT_COMMITTER_EMAIL: 'motor@test.local',
}

// Estado compartilhado entre o mock hoisted e os testes (vi.hoisted é
// obrigatório: a fábrica do vi.mock roda antes das declarações do módulo).
const g = vi.hoisted(() => ({
  calls: [] as unknown[],
  keys: [] as string[],
  leaseActive: false,
}))

vi.mock('../src/deploy/IntegrateOnVerify.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/deploy/IntegrateOnVerify.js')>()
  return {
    ...original,
    integrateCommitIntoBase: vi.fn(async (opts: Parameters<typeof original.integrateCommitIntoBase>[0]) => {
      g.calls.push(opts)
      // Invariante do critério 4: se o lease não está ativo neste exato
      // momento, é violação de single-writer — o teste falha imediatamente.
      if (!g.leaseActive) throw new Error('TEST_VIOLATION: integração sem lease')
      return original.integrateCommitIntoBase(opts)
    }),
  }
})

const BASE = 'base'
const COMMIT_A = 'a'.repeat(7) // placeholder; sha real vindo do git nos testes

interface HeldRecord {
  id: number; tarefa_id: number; subtarefa_id: number | null
  integracao_commit: string; branch_alvo: string; base_commit_esperada: string
  status: string; motivo: string | null; aplicada_em: unknown
}

interface FakeDb {
  lock: { locked: number; locked_by: string | null; locked_age_s: number | null }
  batches: Map<string, { status: string; remote_pid: number | null }>
  held: HeldRecord[]
  pendingRequests: Array<{ tarefa_id: number; repo_path: string; base_branch: string; requested_commit: string }>
  outbox: Array<{ type: string; task_id: string; status: string; correlation_id: string | null }>
}

function createFakeDb(): FakeDb {
  return {
    lock: { locked: 0, locked_by: null, locked_age_s: null },
    batches: new Map(),
    held: [],
    pendingRequests: [],
    outbox: [],
  }
}

function createFakePool(db: FakeDb) {
  return {
    async query(sql: string, params?: unknown[]) {
      const p = (params ?? []) as unknown[]
      if (/FROM motor_held_integrations h/.test(sql)) {
        return [db.held.filter(row => row.status === 'held').map(row => ({
          id: row.id, tarefa_id: row.tarefa_id, subtarefa_id: row.subtarefa_id,
          integracao_commit: row.integracao_commit, branch_alvo: row.branch_alvo,
          base_commit_esperada: row.base_commit_esperada,
          external_id: `task-${row.tarefa_id}`, tipo: 'desenvolvimento',
          project_layout: 'monorepo', repo_path: dbRepoPathOverride ?? dbRepoPath, git_remote: null,
          funcionalidade_project_slug: null, blocked: 0, terminal_status: null,
        })), []]
      }
      if (/FROM motor_deploy_lock/.test(sql)) {
        return [[{ locked: db.lock.locked, locked_by: db.lock.locked_by, locked_age_s: db.lock.locked_age_s }], []]
      }
      if (/SELECT status FROM deploy_batches WHERE batch_id/.test(sql)) {
        const owner = db.batches.get(String(p[0]))
        return [owner ? [{ status: owner.status }] : [], []]
      }
      if (/FROM deploy_batches/.test(sql) && /remote_pid/.test(sql)) {
        const swap = [...db.batches.values()].some(b => b.status === 'running' && b.remote_pid != null)
        return [swap ? [{ one: 1 }] : [], []]
      }
      if (/UPDATE motor_held_integrations/.test(sql)) {
        if (/'applied'/.test(sql)) {
          const id = Number(p[0])
          const row = db.held.find(r => r.id === id && r.status === 'held')
          if (!row) return [{ affectedRows: 0 }, []]
          row.status = 'applied'; row.aplicada_em = new Date()
          return [{ affectedRows: 1 }, []]
        }
        const motivo = String(p[0]); const id = Number(p[1])
        const row = db.held.find(r => r.id === id && r.status === 'held')
        if (!row) return [{ affectedRows: 0 }, []]
        row.status = 'failed'; row.motivo = motivo
        return [{ affectedRows: 1 }, []]
      }
      if (/FROM deploy_requests/.test(sql)) {
        const tarefaId = Number(p[0])
        const req = db.pendingRequests.find(r => r.tarefa_id === tarefaId)
        return [req ? [{ repo_path: req.repo_path, base_branch: req.base_branch, requested_commit: req.requested_commit }] : [], []]
      }
      if (/FROM motor_outbox/.test(sql)) {
        const [taskId, taskIdNumeric] = [String(p[0]), String(p[1])]
        const total = db.outbox.filter(o => o.type === 'DEPLOY_BATCH_DISPATCH_REQUESTED'
          && (o.task_id === taskId || o.task_id === taskIdNumeric) && o.status === 'pending').length
        return [[{ total }], []]
      }
      if (/INSERT INTO motor_outbox/.test(sql)) {
        db.outbox.push({
          type: String(p[1]), task_id: String(p[3]), status: 'pending', correlation_id: String(p[6] ?? '') || null,
        })
        return [{ affectedRows: 1 }, []]
      }
      throw new Error(`fake pool: SQL não reconhecida: ${sql.slice(0, 120)}`)
    },
  }
}

// ── repositório git real (origem bare local) ────────────────────────────────
let repoRoot = ''
let workPath = ''
let dbRepoPath = ''
let dbRepoPathOverride: string | null = null
let integrationCommit = ''
let gitSeq = 0

async function git(args: string[], cwd: string) {
  return execAsync('git', ['-c', 'user.name=Motor Test', '-c', 'user.email=motor@test.local', ...args], { cwd, env: GIT_ENV })
}

async function newCommit(cwd: string, file: string, content: string): Promise<string> {
  await writeFile(join(cwd, file), content, 'utf8')
  await git(['add', file], cwd)
  await git(['commit', '-m', `commit ${file} ${content}`], cwd)
  const { stdout } = await git(['rev-parse', 'HEAD'], cwd)
  return stdout.trim()
}

async function tipOf(branch: string): Promise<string> {
  const { stdout } = await git(['rev-parse', '--verify', `refs/remotes/origin/${branch}`], workPath)
  return stdout.trim()
}

async function isAncestor(ancestor: string, descendantRef: string): Promise<boolean> {
  await git(['fetch', '--quiet', 'origin'], workPath)
  return execAsync('git', ['merge-base', '--is-ancestor', ancestor, descendantRef], { cwd: workPath })
    .then(() => true, () => false)
}

beforeAll(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), 'held-int-reconciler-'))
  const originPath = join(repoRoot, 'origin.git')
  workPath = join(repoRoot, 'work')
  dbRepoPath = workPath
  await execAsync('git', ['init', '--bare', '-b', BASE, originPath], { env: GIT_ENV })
  await execAsync('git', ['clone', originPath, workPath], { env: GIT_ENV })
  await git(['checkout', '-B', BASE], workPath)
  await newCommit(workPath, 'README.md', 'initial')
  await git(['push', '-u', 'origin', BASE], workPath)
  // Branch da tarefa: commit de integração C (arquivo próprio — sem conflito
  // com a base; o cenário de conflito usa um segundo repositório).
  await git(['checkout', '-B', 'task-branch'], workPath)
  integrationCommit = await newCommit(workPath, 'feature.txt', 'entrega da tarefa')
  await git(['checkout', BASE], workPath)
}, 120_000)

afterAll(async () => {
  if (repoRoot) await rm(repoRoot, { recursive: true, force: true }).catch(() => undefined)
})

beforeEach(() => {
  g.calls.length = 0
  g.keys.length = 0
  g.leaseActive = false
  dbRepoPathOverride = null
})

function makeHeldRow(overrides: Partial<HeldRecord> = {}): HeldRecord {
  gitSeq += 1
  return {
    id: gitSeq, tarefa_id: 4000 + gitSeq, subtarefa_id: 2118,
    integracao_commit: integrationCommit || COMMIT_A, branch_alvo: BASE,
    base_commit_esperada: 'ignored-referential', status: 'held', motivo: 'lock tomado por batch', aplicada_em: null,
    ...overrides,
  }
}

function harness(db: FakeDb, opts: {
  leaseFails?: boolean
  enabled?: boolean
} = {}) {
  const pool = createFakePool(db) as never
  const repository = {
    isIntegrationQueueEnabled: vi.fn(async () => opts.enabled ?? true),
    withIntegrationLease: vi.fn(async (key: string, fn: () => Promise<unknown>) => {
      g.keys.push(key)
      if (opts.leaseFails) throw new Error(`lease_indisponivel: lease de integração ocupado (${key})`)
      g.leaseActive = true
      try { return await fn() } finally { g.leaseActive = false }
    }),
    markTaskIntegrated: vi.fn(async () => undefined),
  }
  const taskEvents = { record: vi.fn(async () => undefined) }
  const failureHandler = { handleFailure: vi.fn(async () => ({ governed: true })) }
  const alertSender = { send: vi.fn(async () => undefined) }
  const reconciler = new HeldIntegrationQueueReconciler(pool, {
    repository: repository as never,
    taskEvents: taskEvents as never,
    governedFailureHandler: failureHandler as never,
    alertSender,
    staleLockGraceMs: 60_000,
    alertDampingMs: 1_800_000,
  })
  return { reconciler, repository, taskEvents, failureHandler, alertSender }
}

// ── Critério 1 + 2: janela livre aplica sobre a base nova; deduplicação ─────
describe('held durante janela do batch → aplicado na primeira janela livre sobre a base nova', () => {
  it('ciclo com lock tomado não integra; janela livre aplica, sync origin antes, wake único', async () => {
    const db = createFakeDb()
    const row = makeHeldRow()
    db.held.push(row)
    db.lock = { locked: 1, locked_by: 'deploy-live', locked_age_s: 30 }
    db.batches.set('deploy-live', { status: 'running', remote_pid: null })

    const h = harness(db)
    const first = await h.reconciler.reconcile()
    expect(first).toMatchObject({ enabled: true, window: 'batch', checked: 1, applied: 0, deferred: 1 })
    expect(g.calls, 'janela ativa: nenhum git de integração').toHaveLength(0)
    expect(db.held[0].status).toBe('held')

    // O lote promoveu (a base NOVA avançou no origin) e liberou o lock.
    await git(['checkout', '-B', 'other', BASE], workPath)
    const newBaseTip = await newCommit(workPath, 'other.txt', 'promocao do lote')
    await git(['push', 'origin', `other:${BASE}`], workPath)
    await git(['checkout', BASE], workPath)
    db.lock = { locked: 0, locked_by: null, locked_age_s: null }
    db.batches.set('deploy-live', { status: 'succeeded', remote_pid: null })
    db.pendingRequests.push({ tarefa_id: row.tarefa_id, repo_path: workPath, base_branch: BASE, requested_commit: row.integracao_commit })

    const second = await h.reconciler.reconcile()
    expect(second).toMatchObject({ window: 'free', checked: 1, applied: 1, conflicts: 0, deferred: 0 })
    expect(db.held[0].status).toBe('applied')
    expect(db.held[0].aplicada_em, 'aplicada_em marcado').toBeTruthy()

    // Base nova é ancestral do resultado: origem contém C e o tip promovido.
    const remoteTip = await tipOf(BASE)
    expect(await isAncestor(row.integracao_commit, remoteTip), 'commit integrado na base nova').toBe(true)
    expect(await isAncestor(newBaseTip, remoteTip), 'merge feito sobre a base promovida').toBe(true)

    // Lease correto do projeto (monorepo sem funcionalidade → mesma chave do
    // caminho imediato do verified) e integração exatamente uma vez.
    expect(g.keys).toEqual([expect.stringMatching(/^project:/)])
    expect(g.calls).toHaveLength(1)

    // marcação + evento de chat + wake único
    expect(h.repository.markTaskIntegrated).toHaveBeenCalledWith(row.tarefa_id, expect.stringMatching(/^[a-f0-9]{7,64}$/i))
    const evt = taskIntegratedCall(h)
    expect(evt, 'evento TASK_INTEGRATED_TO_BASE').toBeTruthy()
    expect(evt![3]).toMatchObject({ baseBranch: BASE, heldReconciled: true, heldIntegrationId: row.id })
    expect(db.outbox.filter(o => o.type === 'DEPLOY_BATCH_DISPATCH_REQUESTED')).toHaveLength(1)
    expect(db.outbox[0].correlation_id).toBe(`held-integration-${row.id}`)

    // critério 2: ciclo seguinte (sem nova janela/linha) — zero efeitos.
    const third = await h.reconciler.reconcile()
    expect(third).toMatchObject({ checked: 0, applied: 0 })
    expect(g.calls, 'segundo ciclo não reaplica').toHaveLength(1)
    expect(db.outbox, 'segundo ciclo não re-wakeia').toHaveLength(1)
    expect(h.repository.markTaskIntegrated).toHaveBeenCalledTimes(1)
  }, 120_000)

  it('dois ciclos seguidos sem janela livre nunca aplicam/wakeiam (fila intocada)', async () => {
    const db = createFakeDb()
    const row = makeHeldRow()
    db.held.push(row)
    db.lock = { locked: 1, locked_by: 'deploy-live', locked_age_s: 10 }
    db.batches.set('deploy-live', { status: 'running', remote_pid: null })
    const h = harness(db)
    await h.reconciler.reconcile()
    await h.reconciler.reconcile()
    expect(g.calls).toHaveLength(0)
    expect(db.outbox).toHaveLength(0)
    expect(db.held[0].status).toBe('held')
    expect(h.taskEvents.record).not.toHaveBeenCalled()
  })

  it('janela de swap ativa (deploy remoto em curso) → adia sem tocar o git', async () => {
    const db = createFakeDb()
    db.held.push(makeHeldRow())
    db.batches.set('deploy-swap', { status: 'running', remote_pid: 4242 })
    const h = harness(db)
    const summary = await h.reconciler.reconcile()
    expect(summary).toMatchObject({ window: 'swap', checked: 1, applied: 0, deferred: 1 })
    expect(g.calls).toHaveLength(0)
  })

  it('flag desligada → ciclo inerte (fallback seguro legado)', async () => {
    const db = createFakeDb()
    db.held.push(makeHeldRow())
    const h = harness(db, { enabled: false })
    const summary = await h.reconciler.reconcile()
    expect(summary).toMatchObject({ enabled: false, checked: 0 })
    expect(g.calls).toHaveLength(0)
  })
})

// ── Critério 3: lock stale ──────────────────────────────────────────────────
describe('lock stale (batch dono morto/ausente) → nenhuma integração, alerta único, legado assume', () => {
  it('dono succeeded + lock preso: adia tudo, alerta com damping, linha held intacta', async () => {
    const db = createFakeDb()
    const row = makeHeldRow()
    db.held.push(row)
    db.lock = { locked: 1, locked_by: 'deploy-dead', locked_age_s: 900 } // >> graça de 60s
    db.batches.set('deploy-dead', { status: 'succeeded', remote_pid: null })
    const h = harness(db)

    const first = await h.reconciler.reconcile()
    expect(first).toMatchObject({ window: 'stale_lock', checked: 1, applied: 0, deferred: 1, alerts: 1 })
    expect(g.calls, 'stale: nenhum caminho de integração executado').toHaveLength(0)
    expect(h.alertSender.send).toHaveBeenCalledTimes(1)
    expect(String(h.alertSender.send.mock.calls[0][0])).toMatch(/lock stale/i)
    expect(db.held[0].status, 'fila preservada para o legado/próximo ciclo').toBe('held')

    // damping: ciclo seguinte no mesmo episódio não repete o alerta
    const second = await h.reconciler.reconcile()
    expect(second).toMatchObject({ window: 'stale_lock', applied: 0, alerts: 0 })
    expect(h.alertSender.send).toHaveBeenCalledTimes(1)
  })

  it('locked_by sem linha em deploy_batches (lease órfão) → stale_lock', async () => {
    const db = createFakeDb()
    db.held.push(makeHeldRow())
    db.lock = { locked: 1, locked_by: 'deploy-ghost', locked_age_s: 600 }
    db.batches.clear()
    const h = harness(db)
    const summary = await h.reconciler.reconcile()
    expect(summary.window).toBe('stale_lock')
    expect(g.calls).toHaveLength(0)
  })
})

// ── Critério 4: lease é pré-requisito de qualquer aplicação ─────────────────
describe('nenhuma aplicação held sem lease de integração adquirido', () => {
  it('lease ocupado → falha operacional: linha continua held, zero git, zero wake', async () => {
    const db = createFakeDb()
    const row = makeHeldRow()
    db.held.push(row)
    db.pendingRequests.push({ tarefa_id: row.tarefa_id, repo_path: workPath, base_branch: BASE, requested_commit: row.integracao_commit })
    const h = harness(db, { leaseFails: true })
    const summary = await h.reconciler.reconcile()
    expect(summary).toMatchObject({ window: 'free', checked: 1, applied: 0, deferred: 1 })
    expect(g.keys).toHaveLength(1)
    expect(g.calls, 'sem lease, nenhum git de integração roda').toHaveLength(0)
    expect(db.held[0].status).toBe('held')
    expect(db.outbox).toHaveLength(0)
    expect(h.repository.markTaskIntegrated).not.toHaveBeenCalled()

    // ciclo seguinte (lease livre) recupera a mesma linha — level-triggered
    db.batches.clear()
    const ok = harness(db)
    const retry = await ok.reconciler.reconcile()
    expect(retry.applied).toBe(1)
    expect(db.held[0].status).toBe('applied')
  }, 120_000)
})

// ── Conflito real → failed + governança + chat ──────────────────────────────
describe('conflito real de merge roteia integration_conflict', () => {
  let conflictRepo = ''
  let conflictWork = ''
  let conflictIntegration = ''

  beforeAll(async () => {
    conflictRepo = await mkdtemp(join(tmpdir(), 'held-int-conflict-'))
    const originPath = join(conflictRepo, 'origin.git')
    conflictWork = join(conflictRepo, 'work')
    await execAsync('git', ['init', '--bare', '-b', BASE, originPath], { env: GIT_ENV })
    await execAsync('git', ['clone', originPath, conflictWork], { env: GIT_ENV })
    await git(['checkout', '-B', BASE], conflictWork)
    await newCommit(conflictWork, 'shared.txt', 'linha-original')
    await git(['push', '-u', 'origin', BASE], conflictWork)
    await git(['checkout', '-B', 'task-branch'], conflictWork)
    conflictIntegration = await newCommit(conflictWork, 'shared.txt', 'linha-da-tarefa')
    await git(['checkout', BASE], conflictWork)
    await git(['checkout', '-B', 'other', BASE], conflictWork)
    await newCommit(conflictWork, 'shared.txt', 'linha-da-base-promovida')
    await git(['push', 'origin', `other:${BASE}`], conflictWork)
    await git(['checkout', BASE], conflictWork)
  }, 120_000)

  afterAll(async () => {
    if (conflictRepo) await rm(conflictRepo, { recursive: true, force: true }).catch(() => undefined)
  })

  it('merge conflitivo: linha failed, evento no chat, routeGovernedFailure, sem wake', async () => {
    const db = createFakeDb()
    dbRepoPathOverride = conflictWork // sobrepõe o repo_path devolvido pelo fake
    const row = makeHeldRow({ integracao_commit: conflictIntegration })
    db.held.push(row)
    db.pendingRequests.push({ tarefa_id: row.tarefa_id, repo_path: conflictWork, base_branch: BASE, requested_commit: conflictIntegration })
    const h = harness(db)
    try {
      const summary = await h.reconciler.reconcile()
      expect(summary).toMatchObject({ applied: 0, conflicts: 1 })
      expect(db.held[0].status).toBe('failed')
      expect(String(db.held[0].motivo)).toMatch(/conflito de merge/i)
      const conflictEvent = h.taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATION_CONFLICT')
      expect(conflictEvent, 'evento de chat TASK_INTEGRATION_CONFLICT').toBeTruthy()
      expect(h.failureHandler.handleFailure).toHaveBeenCalledTimes(1)
      expect(h.failureHandler.handleFailure.mock.calls[0][0]).toBe('integration_conflict')
      expect(h.failureHandler.handleFailure.mock.calls[0][1]).toMatchObject({
        taskId: `task-${row.tarefa_id}`, subtaskId: 2118, executionId: `held-integration-${row.id}`,
      })
      expect(h.failureHandler.handleFailure.mock.calls[0][2]).toMatchObject({ code: 'DEPLOY_FAILED' })
      expect(db.outbox, 'conflito não wakeia deploy').toHaveLength(0)
      // A base conflituosa NÃO foi tocada: tip do origin segue a promoção.
      const { stdout } = await git(['rev-parse', `refs/remotes/origin/${BASE}`], conflictWork)
      expect(stdout.trim(), 'nada foi pushado em conflito').not.toBe(conflictIntegration)
      expect(await isAncestorIn(conflictWork, conflictIntegration, `refs/remotes/origin/${BASE}`)).toBe(false)
    } finally {
      dbRepoPathOverride = null
    }
  }, 120_000)
})

// ── Falhas operacionais e guardas de tarefa ─────────────────────────────────
describe('falha operacional mantém a linha; guardas de tarefa', () => {
  it('branch alvo inexistente → deferred, linha held, próximo ciclo continua elegível', async () => {
    const db = createFakeDb()
    db.held.push(makeHeldRow({ branch_alvo: 'branch-que-nao-existe' }))
    const h = harness(db)
    const summary = await h.reconciler.reconcile()
    expect(summary).toMatchObject({ applied: 0, conflicts: 0, deferred: 1 })
    expect(db.held[0].status).toBe('held')
    expect(h.repository.markTaskIntegrated).not.toHaveBeenCalled()
  })

  it('tarefa com bloqueio aberto aguarda sem tocar git; tarefa cancelada encerra a linha', async () => {
    const blocked = makeHeldRow()
    const dbBlocked = createFakeDb()
    dbBlocked.held.push(blocked)
    const blockedPool = {
      query: async (sql: string, params?: unknown[]) => {
        if (/FROM motor_held_integrations h/.test(sql)) {
          return [[{ ...heldShape(blocked), blocked: 1 }], []]
        }
        return createFakePool(dbBlocked).query(sql, params)
      },
    }
    const hBlocked = new HeldIntegrationQueueReconciler(blockedPool as never, {
      repository: {
        isIntegrationQueueEnabled: async () => true,
        withIntegrationLease: async (_k: string, fn: () => Promise<unknown>) => fn(),
        markTaskIntegrated: async () => undefined,
      } as never,
      staleLockGraceMs: 60_000,
    })
    const summary = await hBlocked.reconcile()
    expect(summary).toMatchObject({ applied: 0, deferred: 1 })
    expect(g.calls).toHaveLength(0)

    const db = createFakeDb()
    const row = makeHeldRow()
    db.held.push(row)
    const poolCancelled = {
      query: async (sql: string, params?: unknown[]) => {
        if (/FROM motor_held_integrations h/.test(sql)) {
          return [[{ ...heldShape(row), terminal_status: 'cancelled' }], []]
        }
        return createFakePool(db).query(sql, params)
      },
    }
    const h = harness(db)
    const hCancelled = new HeldIntegrationQueueReconciler(poolCancelled as never, {
      repository: harness(db).repository as never,
      taskEvents: h.taskEvents as never,
      staleLockGraceMs: 60_000,
    })
    const cancelledSummary = await hCancelled.reconcile()
    expect(cancelledSummary.applied).toBe(0)
    expect(db.held[0].status, 'cancelada → failed (fila não trava para sempre)').toBe('failed')
    expect(g.calls).toHaveLength(0)
  })
})

function taskIntegratedCall(h: { taskEvents: { record: ReturnType<typeof vi.fn> } }) {
  return h.taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATED_TO_BASE')
}

function heldShape(row: HeldRecord) {
  return {
    id: row.id, tarefa_id: row.tarefa_id, subtarefa_id: row.subtarefa_id,
    integracao_commit: row.integracao_commit, branch_alvo: row.branch_alvo,
    base_commit_esperada: row.base_commit_esperada,
    external_id: `task-${row.tarefa_id}`, tipo: 'desenvolvimento',
    project_layout: 'monorepo', repo_path: dbRepoPathOverride ?? dbRepoPath, git_remote: null,
    funcionalidade_project_slug: null, blocked: 0, terminal_status: null,
  }
}

async function isAncestorIn(cwd: string, ancestor: string, ref: string): Promise<boolean> {
  return execAsync('git', ['merge-base', '--is-ancestor', ancestor, ref], { cwd })
    .then(() => true, () => false)
}
