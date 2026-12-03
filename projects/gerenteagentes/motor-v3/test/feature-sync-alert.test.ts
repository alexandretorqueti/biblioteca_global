// @vitest-environment node
/**
 * GF8 (subtarefa 3) — alerta de conflito da varredura pós-deploy no chat da
 * tarefa (`alertFeatureSyncConflict` + default `onConflict` do hook).
 *
 * Provas (§9 GF8 / critérios da subtarefa):
 * 1. conflito no hook insere 1 mensagem 'assistant' em `tarefa_chats` com slug,
 *    arquivos em conflito e os SHAs da base e da feat;
 * 2. reexecução da varredura com o MESMO conflito (mesmo baseSha) não duplica
 *    (âncora `feature-sync-conflict:<func>:<sha>`);
 * 3. conflito com baseSha novo (novo deploy) gera mensagem nova;
 * 4. erro injetado no INSERT do alerta não altera `sync_state` gravado, não
 *    derruba a varredura e não afeta o estado do deploy (batch segue
 *    confirmado; features seguintes continuam sincronizando);
 * 5. nenhuma tarefa de correção criada e nenhum evento de catálogo emitido
 *    (autofix é GF14; catálogo é GF13).
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeployConsumer, type FeatureSweepDeps } from '../src/deploy/DeployConsumer.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'
import {
  alertFeatureSyncConflict,
  buildFeatureSyncConflictText,
  featureSyncConflictMarker,
} from '../src/features/feature-sync-alert.js'
import type { FeatureSyncConflictAlert } from '../src/features/feature-sync-exec.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

const BASE = 'base-desenvolvimento'
const PROJECT = 'projeto-gf8'
const BATCH = 'batch-gf8-alerta'
const TASK_EXTERNAL_ID = 'task-1'
const TASK_DATABASE_ID = 77

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

function captureConsole(method: 'log' | 'warn' | 'error') {
  const lines: string[] = []
  vi.spyOn(console, method).mockImplementation(((...args: unknown[]) => {
    lines.push(String(args[0] ?? ''))
  }) as never)
  return { lines }
}

// ---------------------------------------------------------------------------
// Pool fake — SQL do alerta (tarefas/tarefa_chats) + SQL canônico do executor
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

interface ChatRow { tarefa_id: number; role: string; texto: string }

interface FakeDbOptions {
  flag?: string | null
  funcionalidades?: FuncionalidadeState[]
  /** external_id → id numérico (tarefas). */
  tasks?: Record<string, number>
  /** Estado inicial do chat (para cenários de mensagem pré-existente). */
  chats?: ChatRow[]
  /** Injeção de falha: INSERT do chat / SELECT de tarefa. */
  failOn?: 'chat-insert' | 'select-tarefa'
}

/**
 * Pool fake que espelha `insertDeduplicatedChatMessage` (INSERT ... SELECT
 * WHERE NOT EXISTS com LIKE do marcador) e os SQL do executor (flag/lease/
 * funcionalidades), permitindo injetar erro no INSERT do alerta.
 */
function createFakeDb(options: FakeDbOptions = {}) {
  const holders: Record<string, string> = {}
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const chats: ChatRow[] = options.chats ?? []
  const funcionalidades = options.funcionalidades ?? []
  const tasks: Record<string, number> = options.tasks ?? { [TASK_EXTERNAL_ID]: TASK_DATABASE_ID }
  let chatSeq = 1000
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).trim()
    calls.push({ sql: s, params })
    if (options.failOn === 'chat-insert' && s.startsWith('INSERT INTO tarefa_chats')) {
      throw new Error('pool caiu no INSERT do alerta (injeção)')
    }
    if (options.failOn === 'select-tarefa' && s.includes('FROM tarefas')) {
      throw new Error('pool caiu no SELECT de tarefa (injeção)')
    }
    if (s.includes('FROM tarefas WHERE external_id')) {
      const keys = params.map(String)
      const id = keys.map(key => tasks[key]).find(value => value != null)
      return [id != null ? [{ id }] : [], []]
    }
    if (s.startsWith('INSERT INTO tarefa_chats')) {
      // params: [tarefa_id, texto, tarefa_id, `%marker%`] — espelha o WHERE NOT EXISTS.
      const tarefaId = Number(params[0])
      const texto = String(params[1])
      const needle = String(params[3]).replace(/^%/, '').replace(/%$/, '')
      const exists = chats.some(row => row.tarefa_id === tarefaId && row.texto.includes(needle))
      if (exists) return [{ affectedRows: 0, insertId: 0 }, []]
      const id = ++chatSeq
      chats.push({ tarefa_id: tarefaId, role: 'assistant', texto })
      return [{ affectedRows: 1, insertId: id }, []]
    }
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
  return { query, calls, chats, holders, funcionalidades, tasks }
}

function conflictAlert(overrides: Partial<FeatureSyncConflictAlert> = {}): FeatureSyncConflictAlert {
  return {
    funcionalidadeId: 1,
    slug: 'piloto',
    projectSlug: PROJECT,
    branch: 'feat/piloto',
    arquivos: ['shared.txt', 'src/app.ts'],
    baseSha: 'a'.repeat(40),
    featSha: 'b'.repeat(40),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Parte A — unidade: alertFeatureSyncConflict (dedup por âncora, isolamento)
// ---------------------------------------------------------------------------

describe('alertFeatureSyncConflict — mensagem, dedup e isolamento', () => {
  it('insere 1 mensagem assistant com slug, arquivos e os dois SHAs (critério 1)', async () => {
    const db = createFakeDb()
    const outcome = await alertFeatureSyncConflict(db, { ...conflictAlert(), taskIdContext: TASK_EXTERNAL_ID })

    expect(outcome).toEqual({ status: 'created', messageId: 1001, databaseTaskId: TASK_DATABASE_ID })
    expect(db.chats).toHaveLength(1)
    const row = db.chats[0]
    expect(row.role).toBe('assistant')
    expect(row.tarefa_id).toBe(TASK_DATABASE_ID)
    expect(row.texto).toContain('piloto')
    expect(row.texto).toContain('shared.txt')
    expect(row.texto).toContain('src/app.ts')
    expect(row.texto).toContain('a'.repeat(40))
    expect(row.texto).toContain('b'.repeat(40))
    // âncora estável embutida no texto (padrão 1043) + aviso da GF14
    expect(row.texto).toContain(featureSyncConflictMarker(1, 'a'.repeat(40)))
    expect(row.texto).toContain('GF14')
  })

  it('reexecução com o MESMO conflito não duplica (critério 2 — âncora func+baseSha)', async () => {
    const db = createFakeDb()
    const input = { ...conflictAlert(), taskIdContext: TASK_EXTERNAL_ID }
    const first = await alertFeatureSyncConflict(db, input)
    const second = await alertFeatureSyncConflict(db, input)
    const third = await alertFeatureSyncConflict(db, input)

    expect(first.status).toBe('created')
    expect(second).toEqual({ status: 'deduplicated', databaseTaskId: TASK_DATABASE_ID })
    expect(third.status).toBe('deduplicated')
    expect(db.chats).toHaveLength(1)
  })

  it('conflito com baseSha novo gera nova mensagem (critério 3)', async () => {
    const db = createFakeDb()
    const first = await alertFeatureSyncConflict(db, { ...conflictAlert(), taskIdContext: TASK_EXTERNAL_ID })
    const second = await alertFeatureSyncConflict(db, {
      ...conflictAlert({ baseSha: 'c'.repeat(40), featSha: 'd'.repeat(40) }),
      taskIdContext: TASK_EXTERNAL_ID,
    })

    expect(first.status).toBe('created')
    expect(second.status).toBe('created')
    expect(db.chats).toHaveLength(2)
    expect(db.chats[1].texto).toContain('c'.repeat(40))
  })

  it('erro injetado no INSERT não lança: alerta vira failed e nada mais muda (critério 4)', async () => {
    const db = createFakeDb({ failOn: 'chat-insert' })
    const warned = captureConsole('warn')

    await expect(alertFeatureSyncConflict(db, { ...conflictAlert(), taskIdContext: TASK_EXTERNAL_ID }))
      .resolves.toMatchObject({ status: 'failed' })

    expect(db.chats).toHaveLength(0)
    expect(warned.lines.some(line => line.includes('feature_sync_conflict_alert_failed'))).toBe(true)
  })

  it('pool que lança no SELECT de tarefa também fica contido (DB indisponível)', async () => {
    const db = createFakeDb({ failOn: 'select-tarefa' })
    const outcome = await alertFeatureSyncConflict(db, { ...conflictAlert(), taskIdContext: TASK_EXTERNAL_ID })
    expect(outcome.status).toBe('failed')
  })

  it('tarefa não encontrada: skipped sem INSERT; sem contexto idem; nada lança', async () => {
    const db = createFakeDb({ tasks: {} })
    const missing = await alertFeatureSyncConflict(db, { ...conflictAlert(), taskIdContext: 'task-que-nao-existe' })
    expect(missing).toEqual({ status: 'skipped', reason: 'tarefa_nao_encontrada' })

    const noContext = await alertFeatureSyncConflict(db, { ...conflictAlert(), taskIdContext: '' })
    expect(noContext).toEqual({ status: 'skipped', reason: 'sem_contexto_tarefa' })
    expect(db.chats).toHaveLength(0)
    expect(db.calls.some(call => call.sql.startsWith('INSERT INTO tarefa_chats'))).toBe(false)
  })

  it('texto do alerta lista no máximo 30 arquivos com reticências honestas', () => {
    const texto = buildFeatureSyncConflictText({
      ...conflictAlert({ arquivos: Array.from({ length: 35 }, (_, i) => `arq-${i}.txt`) }),
      taskIdContext: TASK_EXTERNAL_ID,
    })
    expect(texto).toContain('arq-29.txt')
    expect(texto).not.toContain('arq-30.txt')
    expect(texto).toContain('e mais 5 arquivo(s)')
  })
})

// ---------------------------------------------------------------------------
// Parte B — hook do DeployConsumer: default onConflict = alerta real no chat
// ---------------------------------------------------------------------------

interface BatchProject {
  projectSlug: string; repoPath: string
  repoPathHost: string | null; projectLayout: 'monorepo' | 'standalone'
}

function createHarness(options: { project?: BatchProject | null; featureSweep?: FeatureSweepDeps } = {}) {
  const project: BatchProject | null = options.project === undefined
    ? { projectSlug: PROJECT, repoPath: '/repo/gf8-alerta', repoPathHost: null, projectLayout: 'monorepo' }
    : options.project
  const completeBatch = vi.fn(async () => [TASK_EXTERNAL_ID, 'task-2'])
  const repository = {
    completeBatch,
    batchProjectForFeatureSync: vi.fn(async () => project),
    integrationBranchesAwaitingBaseSync: vi.fn(async () => []),
    repoPathForTask: vi.fn(async () => '/repo/gf8-alerta'),
    runningBatches: vi.fn(async () => []),
  }
  const worktrees = { cleanup: vi.fn(async () => ({ artifactSalvage: [] })) }
  const remote = { status: vi.fn(async () => ({ state: 'success' as const, status: 0, diagnostic: null })) }
  const logger = { append: vi.fn(async () => {}) }
  const consumer = new DeployConsumer(
    repository as never, {} as never, remote as never, logger as never,
    undefined, undefined, undefined, undefined,
    worktrees as never, undefined, undefined, undefined, undefined, undefined, undefined,
    options.featureSweep ?? {},
  )
  return { consumer, repository, completeBatch, worktrees }
}

function successResultMessage(): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: TASK_EXTERNAL_ID,
    executionId: 'deploy-result-success', payload: { batchId: BATCH, status: 'success' },
  })
}

describe('DeployConsumer GF8 — default onConflict alerta o chat da tarefa', () => {
  /** runSweep fake que dispara o onConflict padrão do hook com cada alert. */
  function sweepingRunSweep(alerts: FeatureSyncConflictAlert[]) {
    return vi.fn(async (_pool: never, _input: never, deps: { onConflict?: (a: FeatureSyncConflictAlert) => unknown }) => {
      for (const alert of alerts) await deps.onConflict?.(alert)
      return {
        enabled: true, baseHeads: { [BASE]: alerts[0]?.baseSha ?? null }, planned: alerts.length,
        synced: [], conflicts: alerts, failures: [], startedAt: 0, finishedAt: 1,
      }
    }) as never
  }

  it('conflito no hook: 1 mensagem assistant no chat + eco estruturado + deploy intacto', async () => {
    const db = createFakeDb()
    const h = createHarness({ featureSweep: { pool: db as unknown as never, runSweep: sweepingRunSweep([conflictAlert()]) } })
    const warned = captureConsole('warn')

    await expect(h.consumer.handle(successResultMessage())).resolves.toBeUndefined()

    expect(db.chats).toHaveLength(1)
    expect(db.chats[0].role).toBe('assistant')
    expect(db.chats[0].texto).toContain('piloto')
    expect(db.chats[0].texto).toContain('shared.txt')
    expect(warned.lines.some(line => line.includes('"feature_sync_conflict"'))).toBe(true)
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
  })

  it('varreduras repetidas do mesmo conflito não duplicam; baseSha novo soma mensagem', async () => {
    const db = createFakeDb()
    const same = conflictAlert()
    const h = createHarness({ featureSweep: { pool: db as unknown as never, runSweep: sweepingRunSweep([same, same, { ...same, baseSha: 'e'.repeat(40) }]) } })

    await h.consumer.handle(successResultMessage())

    expect(db.chats).toHaveLength(2) // dedup 2x mesmo sha + 1 sha novo
    expect(db.chats[0].texto).toContain('a'.repeat(40))
    expect(db.chats[1].texto).toContain('e'.repeat(40))
  })

  it('sem tarefa no lote (taskIds vazio): skipped estruturado, sem INSERT, sem throw', async () => {
    const db = createFakeDb()
    const h = createHarness({ featureSweep: { pool: db as unknown as never, runSweep: sweepingRunSweep([conflictAlert()]) } })
    h.repository.completeBatch.mockResolvedValueOnce([] as never)

    await expect(h.consumer.handle(successResultMessage())).resolves.toBeUndefined()

    expect(db.chats).toHaveLength(0)
    expect(h.completeBatch).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Parte C — e2e com git real via hook: INSERT do alerta cai, varredura segue
// ---------------------------------------------------------------------------

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

interface GitEnv { root: string; repo: string; baseTip: string }

async function createEnv(): Promise<GitEnv> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-gf8-alerta-'))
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
  return { root, repo, baseTip: await git(['rev-parse', 'HEAD'], repo) }
}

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

function makeEntity(overrides: Partial<FuncionalidadeState> = {}): FuncionalidadeState {
  return {
    id: 1, project_slug: PROJECT, slug: 'piloto', base_branch: BASE,
    status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: null,
    ...overrides,
  }
}

describe('GF8 alerta e2e — git real via hook com INSERT do alerta injetado', () => {
  it('alerta que cai no INSERT não muda sync_state, não derruba a varredura nem o deploy; sem tarefa de correção/sem evento de catálogo', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'shared.txt': 'lado-feat\n' })
    await addFeature(env, 'outra', { 'outro.txt': 'trabalho\n' })
    const newBase = await advanceBase(env, 'shared.txt', 'lado-base\n')
    const piloto = makeEntity({ last_synced_base_sha: env.baseTip })
    const outra = makeEntity({ id: 2, slug: 'outra', last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [piloto, outra], failOn: 'chat-insert' })
    const h = createHarness({
      project: { projectSlug: PROJECT, repoPath: env.repo, repoPathHost: null, projectLayout: 'monorepo' },
      featureSweep: { pool: db as unknown as never }, // sem onConflict/runSweep: executor e alerta reais
    })
    const warned = captureConsole('warn')
    const logged = captureConsole('log')

    await expect(h.consumer.handle(successResultMessage())).resolves.toBeUndefined()

    // piloto: conflito marcado ANTES do alerta — INSERT quebrado não reverte nada
    expect(piloto.sync_state).toBe('conflict')
    expect(piloto.last_synced_base_sha).toBe(env.baseTip)
    expect(featTip.length).toBeGreaterThan(0)
    // varredura não derrubou: a feature seguinte continuou e sincronizou
    expect(outra.sync_state).toBe('ok')
    expect(outra.last_synced_base_sha).toBe(newBase)
    // evento estruturado: completed (não failed) com 1 conflito
    const done = logged.lines.find(line => line.includes('feature_sync_sweep_completed'))
    expect(done).toBeDefined()
    expect(JSON.parse(done!.slice(done!.indexOf('{')))).toMatchObject({ conflicts: 1, synced: 1, failures: 0 })
    expect(logged.lines.concat(warned.lines).some(line => line.includes('feature_sync_sweep_failed'))).toBe(false)
    // falha do alerta registrada e contida
    expect(warned.lines.some(line => line.includes('feature_sync_conflict_alert_failed'))).toBe(true)
    // deploy segue confirmado: único completeBatch success=true; cleanup rodou
    expect(h.completeBatch).toHaveBeenCalledTimes(1)
    expect(h.completeBatch).toHaveBeenCalledWith(BATCH, true, null, expect.anything())
    expect(h.worktrees.cleanup).toHaveBeenCalled()
    // repo limpo (abort + scratch removida) mesmo com o alerta em erro
    expect(await git(['status', '--porcelain'], env.repo)).toBe('')
    // GF13/GF14 NÃO entraram: nenhum INSERT de tarefa de correção/bloqueio/catálogo
    const writes = db.calls.filter(c => /^\s*(INSERT|UPDATE|DELETE)/i.test(c.sql)).map(c => c.sql)
    expect(writes.some(sql => /INSERT INTO (tarefas|subtarefas|bloqueios|motor_eventos|eventos|motor_catalogo)/i.test(sql))).toBe(false)
    expect(writes.filter(sql => sql.startsWith('INSERT INTO tarefa_chats')).length).toBe(1)
  }, 60_000)

  it('fluxo feliz do alerta via executor real: 1 mensagem com SHAs reais; reset sem resolver não duplica; base nova soma', async () => {
    const env = await createEnv()
    const featTip = await addFeature(env, 'piloto', { 'shared.txt': 'lado-feat\n' })
    const newBase = await advanceBase(env, 'shared.txt', 'lado-base\n')
    const piloto = makeEntity({ last_synced_base_sha: env.baseTip })
    const db = createFakeDb({ flag: '1', funcionalidades: [piloto] })
    const h = createHarness({
      project: { projectSlug: PROJECT, repoPath: env.repo, repoPathHost: null, projectLayout: 'monorepo' },
      featureSweep: { pool: db as unknown as never },
    })

    await h.consumer.handle(successResultMessage())

    // critério 1 (e2e): 1 mensagem assistant com slug, arquivo e os dois SHAs reais
    expect(db.chats).toHaveLength(1)
    expect(db.chats[0].role).toBe('assistant')
    expect(db.chats[0].texto).toContain('shared.txt')
    expect(db.chats[0].texto).toContain(newBase)
    expect(db.chats[0].texto).toContain(featTip)
    expect(piloto.sync_state).toBe('conflict')

    // "reexecução com o MESMO conflito": operador reabriu a sync sem resolver e
    // rodou a varredura de novo (mesmo HEAD da base) → mesma âncora → sem duplicata.
    piloto.sync_state = 'ok'
    await h.consumer.handle(successResultMessage())
    expect(db.chats).toHaveLength(1)

    // novo deploy muda a base → âncora nova → mensagem nova (conflito persiste).
    // O plano só reaplana features `sync_state='ok'` (design da subtarefa 1), então
    // simulo o reabrir do operador/GF14 antes da varredura do deploy seguinte.
    const newerBase = await advanceBase(env, 'shared.txt', 'lado-base-2\n')
    piloto.sync_state = 'ok'
    await h.consumer.handle(successResultMessage())
    expect(db.chats).toHaveLength(2)
    expect(db.chats[1].texto).toContain(newerBase)
    expect(db.chats[1].texto).not.toContain(`${newBase}]`)
  }, 120_000)
})
