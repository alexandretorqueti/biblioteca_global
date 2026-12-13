// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock node:child_process para evitar git real no promote/cleanup do consumidor.
vi.mock('node:child_process', () => {
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) cb(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import type { OperationLogEntry, OperationLogger } from '../src/commands/index.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * Task-p2-1278/2157 — fast-path de deploy para a urgente concluída (item 4 da
 * tarefa). Regressões (a)-(e) no nível de unidade (o par MySQL real vive em
 * `deploy-urgent-fastpath-2157-mysql.test.ts`):
 *
 * (a) `deployClearance({urgentPending:true})` libera com pipeline NÃO drenado,
 *     sem nem consultar os portões legados; `claimBatch` com request urgente
 *     pendente forma o lote mesmo com execuções em voo/fila não drenada.
 * (b) lote urgente inclui a urgente + demais pendentes compatíveis: a dedicação
 *     GF11 não exclui a urgente avulsa do lote da funcionalidade (nem vice-
 *     versa); o batch misto sai sem vínculo e a guarda GF10 continua rodando.
 * (c) `insertPendingDispatches` ordena grupos urgentes primeiro (SQL + harness
 *     real no arquivo MySQL).
 * (d) exclusão mútua preservada: busy-check no claim e motor_deploy_lock no
 *     consumidor continuam valendo para lote urgente.
 * (e) pós-deploy: o fluxo atômico normal (release do lock + re-enqueue de
 *     dispatches) roda para o lote urgente — retomada ao fluxo normal.
 *
 * Contrato de fail-safe: sem urgência pendente (leitura 0/ausente) ou método
 * ausente no repositório (fakes legados), o comportamento é byte a byte o
 * anterior — os irmãos `deploy-clearance-snapshot-mode`, `deploy-block-claim-
 * batch` e `deploy-consumer-snapshot-wait` provam que nada mudou.
 */

const BASE_HEAD = '0123456789abcdef0123456789abcdef01234567'

function mockConnection(results: unknown[]) {
  return {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: vi.fn(async () => [results.shift() ?? [], []]),
  }
}

const seedRow = {
  build_command: 'npm run build', test_command: 'npm test', project_layout: 'monorepo',
  repo_path_host: null, git_remote: null, deploy_kind: 'blue-green-api', deploy_script: null,
}
const candidate = (id: number, fn: number | null, urgente = 0, commit = `commit-${id}`) => ({
  id, task_id: 100 + id, external_id: `task-p2-${100 + id}`, requested_commit: commit,
  project_id: 1, build_command: 'npm run build', test_command: 'npm test', funcionalidade_id: fn,
  urgente,
})
const greenFn = (id: number) => ({
  id, status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: BASE_HEAD,
  deploy_autorizado: 1, base_branch: 'base',
})
const claimMessage = (expectedCommit: string, executionId: string) => createQueueMessage({
  type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId,
  payload: { repository: '/repo', baseBranch: 'base', expectedCommit },
})

/**
 * Pool fake por FRAGMENTO de SQL (mesma escola de `deploy-clearance-snapshot-
 * mode`): o pré-check urgente pergunta `AS urgent_pending` ANTES do clearance;
 * os portões legados (`AS active`, contagens de fila) respondem pipeline
 * SUJO de propósito — qualquer dispatch que acontecer só pode ter vindo do
 * fast-path.
 */
function fastPathPool(connection: ReturnType<typeof mockConnection>, opts: {
  urgentPending?: number
  active?: number
  counts?: { fila_execucao?: number; dev_pendente?: number; blocos_abertos?: number; monitor_ativo?: number }
} = {}) {
  const queries: string[] = []
  const pool = {
    getConnection: vi.fn(async () => connection),
    query: vi.fn(async (sql: unknown) => {
      const text = String(sql)
      queries.push(text)
      if (text.includes('AS urgent_pending')) return [[{ urgent_pending: opts.urgentPending ?? 0 }], []]
      if (text.includes('AS active')) return [[{ active: opts.active ?? 1 }], []]
      if (text.includes('fila_execucao')) {
        return [[{
          fila_execucao: opts.counts?.fila_execucao ?? 3,
          dev_pendente: opts.counts?.dev_pendente ?? 2,
          blocos_abertos: opts.counts?.blocos_abertos ?? 0,
          monitor_ativo: opts.counts?.monitor_ativo ?? 0,
        }], []]
      }
      return [[], []]
    }),
  }
  return { pool, queries }
}

let logSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('2157(a) — deployClearance/claimBatch: urgente libera com pipeline não drenado', () => {
  it('deployClearance({urgentPending:true}) → clear sem consultar os portões legados', async () => {
    const { pool, queries } = fastPathPool(mockConnection([]))
    const repo = new DeployRepository(pool as never, '/tmp/worktrees')

    // Controle: sem o bypass, o mesmo pool (active=1, fila>0) bloqueia.
    const blocked = await repo.deployClearance()
    expect(blocked.clear).toBe(false)
    expect(blocked.blockers).toEqual(expect.arrayContaining(['execucoes_ativas', 'tarefas_aguardando_execucao', 'subtarefas_pendentes_desenvolvimento']))

    queries.length = 0
    const clear = await repo.deployClearance({ urgentPending: true })
    expect(clear).toEqual({ clear: true, blockers: [] })
    // Zero queries: nem isMotorIdle, nem contagens de fila, nem gates de monitor.
    expect(queries).toHaveLength(0)
  })

  it('claimBatch com urgente pendente forma o lote com pipeline sujo (execuções em voo + fila)', async () => {
    const connection = mockConnection([
      [{ total: 0 }],                                        // busy-check (exclusão mútua continua)
      [seedRow],                                             // seed
      [candidate(1, null, 1), candidate(2, null, 0), candidate(3, null, 0)], // candidatos (1 é urgente)
      { affectedRows: 1, insertId: 1 },                      // INSERT deploy_batches
      { affectedRows: 3 },                                   // claim UPDATE
    ])
    const { pool } = fastPathPool(connection, { urgentPending: 1, active: 1 })
    const repository = new DeployRepository(pool as never, '/tmp/worktrees', {
      flagResolver: async () => false, baseHeadResolver: async () => BASE_HEAD,
    })

    const claimed = await repository.claimBatch(claimMessage('commit-1', 'fastpath-a'))
    expect(claimed).not.toBeNull()
    expect(claimed!.members).toHaveLength(3)
    expect(claimed!.batch.funcionalidadeId).toBeNull()
    expect(connection.commit).toHaveBeenCalled()
    // O skip legado NÃO aconteceu: nenhum "Dispatch adiado" no warn.
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('Dispatch adiado'))).toBe(false)
  })

  it('controle: sem urgente pendente, o mesmo cenário continua adiado (sem abrir conexão)', async () => {
    const connection = mockConnection([])
    const { pool } = fastPathPool(connection, { urgentPending: 0, active: 1 })
    const repository = new DeployRepository(pool as never, '/tmp/worktrees', {
      flagResolver: async () => false, baseHeadResolver: async () => BASE_HEAD,
    })
    const claimed = await repository.claimBatch(claimMessage('commit-1', 'fastpath-a-controle'))
    expect(claimed).toBeNull()
    expect(pool.getConnection).not.toHaveBeenCalled()
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('Dispatch adiado'))).toBe(true)
  })
})

describe('2157(b) — lote urgente + GF11: a urgente não fica de fora do lote da funcionalidade', () => {
  function gf11Chain(urgenteOnUavulsa: boolean) {
    // Candidatos: urgente AVULSA (fn NULL) + par vinculado à funcionalidade 7.
    // Sem o fast-path, a dedicação GF11 forma o lote só com o bloco (a urgente
    // fica de fora); com ele, os três entram num lote único sem vínculo.
    return mockConnection([
      [{ total: 0 }],
      [seedRow],
      [
        candidate(1, urgenteOnUavulsa ? null : 7, 1, 'commit-u'),
        candidate(2, 7, 0, 'commit-aaa'),
        candidate(3, 7, 0, 'commit-bbb'),
      ],
      [greenFn(7)],                                          // guarda: funcionalidades
      [{ funcionalidade_id: 7, terminal_status: 'completed' }, { funcionalidade_id: 7, terminal_status: 'verified' }], // tarefas do bloco
      [{ id: 2, status: 'pending', funcionalidade_id: 7 }, { id: 3, status: 'pending', funcionalidade_id: 7 }, { id: 1, status: 'pending', funcionalidade_id: urgenteOnUavulsa ? null : 7 }], // irmãos
      { affectedRows: 1, insertId: 1 },                      // INSERT deploy_batches
      { affectedRows: 3 },                                   // claim UPDATE
    ])
  }

  it('urgente avulsa drena no lote da funcionalidade: batch único sem vínculo, GF10 intacto', async () => {
    const connection = gf11Chain(true)
    const { pool } = fastPathPool(connection, { urgentPending: 1, active: 1 })
    const repository = new DeployRepository(pool as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })

    const claimed = await repository.claimBatch(claimMessage('commit-u', 'fastpath-b'))
    expect(claimed).not.toBeNull()
    // Os três membros no MESMO lote (a urgente + as duas do bloco).
    expect(claimed!.members.map(m => m.requestedCommit)).toEqual(['commit-u', 'commit-aaa', 'commit-bbb'])
    // Lote misto: sem dedicação de funcionalidade (fluxo oportunista; a guarda
    // de bloco GF10 rodou — a query de irmãos está na cadeia).
    expect(claimed!.batch.funcionalidadeId).toBeNull()
    const insert = connection.query.mock.calls[6] as [string, unknown[]]
    expect(insert[0]).toContain('INSERT INTO deploy_batches')
    expect(insert[0]).not.toContain('funcionalidade_id')
    expect(connection.query.mock.calls.some(call => String(call[0]).includes('FROM funcionalidades WHERE id IN'))).toBe(true)
    // Evidência estruturada do fast-path no log.
    const fastPathLog = logSpy.mock.calls.map(call => String(call[0])).find(line => line.includes('"urgent_deploy_fast_path"'))
    expect(fastPathLog).toBeTruthy()
    expect(JSON.parse(fastPathLog!)).toMatchObject({ stage: 'claim', blockDedicationSuppressed: true, members: 3 })
  })

  it('controle legado (sem urgente): dedicação GF11 forma lote só com o bloco e vínculo 7', async () => {
    const connection = gf11Chain(false)
    // urgentPending=0 no pré-check → fluxo atual byte a byte (clearance verde
    // para isolar a dedicação GF11 do efeito do fast-path).
    const { pool } = fastPathPool(connection, {
      urgentPending: 0, active: 0,
      counts: { fila_execucao: 0, dev_pendente: 0, blocos_abertos: 0, monitor_ativo: 0 },
    })
    const repository = new DeployRepository(pool as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })

    const claimed = await repository.claimBatch(claimMessage('commit-aaa', 'fastpath-b-controle'))
    expect(claimed).not.toBeNull()
    // A candidata 1 tem fn=7 neste controle → entra no lote dedicado, mas com
    // vínculo gravado (comportamento GF11 atual preservado quando não há
    // urgência).
    expect(claimed!.batch.funcionalidadeId).toBe(7)
    const insert = connection.query.mock.calls[6] as [string, unknown[]]
    expect(insert[0]).toContain('funcionalidade_id')
  })
})

describe('2157(d) — exclusão mútua preservada no fast-path', () => {
  it('claimBatch: lote pending/running no mesmo repo → null mesmo com urgente pendente', async () => {
    const connection = mockConnection([
      [{ total: 1 }],                                        // busy-check: outro batch vivo
    ])
    const { pool } = fastPathPool(connection, { urgentPending: 1, active: 1 })
    const repository = new DeployRepository(pool as never, '/tmp/worktrees', {
      flagResolver: async () => false, baseHeadResolver: async () => BASE_HEAD,
    })
    const claimed = await repository.claimBatch(claimMessage('commit-1', 'fastpath-d'))
    expect(claimed).toBeNull()
    // Nada foi claimado: só busy-check + seed não avançam (rollback/sem commit).
    expect(connection.commit).not.toHaveBeenCalled()
  })

  it('claimBatch: falha de leitura da urgência (query quebra) → predicado legado, sem crash', async () => {
    const connection = mockConnection([])
    const pool = {
      getConnection: vi.fn(async () => connection),
      query: vi.fn(async (sql: unknown) => {
        if (String(sql).includes('AS urgent_pending')) throw new Error('mysql indisponível')
        return [[{ active: 1 }], []]                          // pipeline sujo → legado adia
      }),
    }
    const repository = new DeployRepository(pool as never, '/tmp/worktrees', {
      flagResolver: async () => false, baseHeadResolver: async () => BASE_HEAD,
    })
    await expect(repository.claimBatch(claimMessage('commit-1', 'fastpath-d-failsafe'))).resolves.toBeNull()
    expect(connection.beginTransaction).not.toHaveBeenCalled()
  })
})

describe('2157(c) — insertPendingDispatches prioriza o grupo urgente no outbox', () => {
  it('agrupamento lê MAX(t.urgente) e ordena urgente DESC antes do pedido mais antigo', async () => {
    const connection = mockConnection([
      // grupos já na ordem que o MySQL produziu com o ORDER BY novo (urgente primeiro)
      [{ repo_path: '/repo', base_branch: 'base', requested_commit: 'commit-u', task_id: '1170', urgente: 1 }],
      { affectedRows: 1 },                                   // INSERT motor_outbox
    ])
    const repository = new DeployRepository({
      getConnection: vi.fn(async () => connection),
      query: vi.fn(async () => [[], []]),
    } as never, '/tmp/worktrees', { flagResolver: async () => false })

    const count = await repository.enqueuePendingDispatches()
    expect(count).toBe(1)
    const groups = connection.query.mock.calls[0] as [string, unknown[]]
    expect(groups[0]).toContain('MAX(t.urgente) AS urgente')
    expect(groups[0]).toContain('ORDER BY urgente DESC, MIN(dr.requested_at) ASC')
    // O publisher lê o outbox por id ASC → a inserção urgente sai primeiro.
    const insert = connection.query.mock.calls[1] as [string, unknown[]]
    expect(insert[0]).toContain('INSERT INTO motor_outbox')
    expect(JSON.stringify(insert[1])).toContain('commit-u')
  })
})

/* ────────────────────────────── Consumidor ─────────────────────────────── */

function makeBatch(overrides: Partial<DeployBatch> = {}): DeployBatch {
  return {
    batchId: 'batch-urgent-test',
    repoPath: '/repo',
    baseBranch: 'base',
    expectedCommit: 'abc1234567890',
    status: 'pending',
    remotePid: null,
    remoteStatusPath: null,
    startedAt: null,
    workspacePath: '/worktree/batch-urgent-test',
    gateJobId: 1,
    ...overrides,
  }
}

function makeMessage() {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
    taskId: '1278',
    executionId: 'deploy-urgent-test',
    payload: { batchId: 'batch-urgent-test' },
  })
}

function captureLogger() {
  const entries: OperationLogEntry[] = []
  const logger: OperationLogger = {
    async append(entry: OperationLogEntry): Promise<void> { entries.push(entry) },
  }
  return { logger, entries }
}

function makeRepository(overrides: Record<string, unknown> = {}) {
  return {
    pipelineDrainBlockers: vi.fn().mockResolvedValue(['missoes_monitor_ativas']), // bloqueio TRUE de propósito
    acquireDeployLock: vi.fn().mockResolvedValue(true),
    releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    waitForActiveExecutionsToComplete: vi.fn().mockResolvedValue({ completed: true, forced: false }),
    markRemoteStarted: vi.fn().mockResolvedValue(undefined),
    enqueuePendingDispatches: vi.fn().mockResolvedValue(0),
    deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
    requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
    isIntegrationQueueEnabled: vi.fn().mockResolvedValue(false), // modo LEGADO: urgente tem que valer sozinho
    batchHasUrgentMember: vi.fn().mockResolvedValue(true),
    ...overrides,
  }
}

function makeConsumer(repository: unknown, logger: OperationLogger) {
  const remote = {
    assertReady: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue({ pid: '12345', statusPath: '/tmp/status', logPath: '/tmp/log' }),
  }
  const consumer = new DeployConsumer(
    repository as never,
    {} as never, // gate
    remote as never,
    logger,
    undefined, // commandPolicies
    '/host/repo',
    'deploy.sh',
  )
  return { consumer, remote }
}

describe('2157(a,d,e) — DeployConsumer: lote urgente dispensa drenagem e retoma o fluxo', () => {
  it('urgente no lote (flag OFF, monitor ativo): sem espera, sem defer; lock → start → release → re-enqueue', async () => {
    const { logger, entries } = captureLogger()
    const repository = makeRepository()
    const { consumer, remote } = makeConsumer(repository, logger)

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    // (a) os portões dispensados NÃO rodam: nem a re-checagem de drenagem,
    // nem a janela de 10min do fluxo legado.
    expect(repository.pipelineDrainBlockers).not.toHaveBeenCalled()
    expect(repository.waitForActiveExecutionsToComplete).not.toHaveBeenCalled()
    expect(repository.deferBatchForDrain).not.toHaveBeenCalled()
    expect(repository.requeueForDeployRetry).not.toHaveBeenCalled()
    // (d) exclusão mútua preservada: o lock é adquirido antes de qualquer Git.
    expect(repository.acquireDeployLock).toHaveBeenCalledWith('batch-urgent-test', expect.any(String))
    // O lote vai ao deploy direto.
    expect(remote.start).toHaveBeenCalled()
    // (e) pós-deploy: lock liberado e dispatches re-enfileirados (fluxo normal
    // retomado — item 5 da tarefa).
    expect(repository.releaseDeployLock).toHaveBeenCalled()
    expect(repository.enqueuePendingDispatches).toHaveBeenCalled()

    const order = [
      (repository.acquireDeployLock as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
      remote.start.mock.invocationCallOrder[0]!,
      (repository.releaseDeployLock as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
      (repository.enqueuePendingDispatches as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
    ]
    expect(order[0]).toBeLessThan(order[1])
    expect(order[1]).toBeLessThan(order[2])
    expect(order[2]).toBeLessThan(order[3])

    const waitEntry = entries.find(e => e.phase === 'deploy_wait_completed')
    expect(waitEntry).toBeTruthy()
    expect(waitEntry!.outcome).toBe('skipped')
    expect((waitEntry as unknown as { reasonCode?: string }).reasonCode).toBe('urgent_fast_path')
  })

  it('lock ocupado → lote urgente NÃO deploya em paralelo (throw preservado)', async () => {
    const { logger } = captureLogger()
    const repository = makeRepository({ acquireDeployLock: vi.fn().mockResolvedValue(false) })
    const { consumer, remote } = makeConsumer(repository, logger)
    await expect((consumer as any).startPreparedBatch(makeBatch(), makeMessage())).rejects.toThrow(/Lock de deploy já adquirido/)
    expect(remote.start).not.toHaveBeenCalled()
    expect(repository.releaseDeployLock).not.toHaveBeenCalled()
  })

  it('repositório legado sem o método / leitura quebra → comportamento legado byte a byte', async () => {
    // 1) método ausente (fakes antigos): espera legado roda.
    const { logger: logger1 } = captureLogger()
    const legacyRepo = makeRepository({ batchHasUrgentMember: undefined })
    const { consumer: c1, remote: r1 } = makeConsumer(legacyRepo, logger1)
    await (c1 as any).startPreparedBatch(makeBatch(), makeMessage())
    // sem o fast-path, o bloqueio verdadeiro adia o lote no passo 1.5.
    expect(legacyRepo.pipelineDrainBlockers).toHaveBeenCalled()
    expect(legacyRepo.deferBatchForDrain).toHaveBeenCalled()
    expect(r1.start).not.toHaveBeenCalled()

    // 2) leitura quebra → fail-safe legado (adiamento, não bypass).
    const { logger: logger2 } = captureLogger()
    const failingRepo = makeRepository({ batchHasUrgentMember: vi.fn().mockRejectedValue(new Error('mysql fora')) })
    const { consumer: c2, remote: r2 } = makeConsumer(failingRepo, logger2)
    await (c2 as any).startPreparedBatch(makeBatch(), makeMessage())
    expect(failingRepo.deferBatchForDrain).toHaveBeenCalled()
    expect(r2.start).not.toHaveBeenCalled()

    // 3) sem bloqueio de drenagem e sem urgência → espera legado de 10min.
    const { logger: logger3 } = captureLogger()
    const idleRepo = makeRepository({
      batchHasUrgentMember: vi.fn().mockResolvedValue(false),
      pipelineDrainBlockers: vi.fn().mockResolvedValue([]),
    })
    const { consumer: c3 } = makeConsumer(idleRepo, logger3)
    await (c3 as any).startPreparedBatch(makeBatch(), makeMessage())
    expect(idleRepo.waitForActiveExecutionsToComplete).toHaveBeenCalledWith(600_000)
  })
})
