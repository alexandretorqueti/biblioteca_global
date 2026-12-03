// @vitest-environment node
/**
 * GF10 — Retenção/liberação de lote por funcionalidade no motor-v3.
 *
 * Cobre os critérios de aceite da subtarefa 3:
 * - `acceptRequest` persiste `deploy_requests.funcionalidade_id`;
 * - bloco incompleto é retido como `aguardando_bloco` e NÃO gera dispatch;
 * - pré-condições verdes liberam para `pending` no mesmo ciclo;
 * - flag `MOTOR_FEATURES_ENABLED` desligada = zero transição, zero query extra;
 * - `claimBatch` drena avulsos mantendo o bloco retido;
 * - bloco nunca é dividido (all-or-nothing mesmo com membro fora do grupo).
 *
 * Padrão de mock: cadeia estrita de `mockResolvedValueOnce` por conexão
 * (mesmo padrão de deploy-stale-request-recovery/deploy-repository).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeployRepository, type DeployTaskContext } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/index.js'

const BASE_HEAD = 'f'.repeat(40)

function mockConnection(results: unknown[]) {
  return {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: vi.fn(async () => [results.shift() ?? [], []]),
  }
}

function mockRepo(results: unknown[], deps: {
  flag?: boolean
  baseHead?: string | null
} = {}) {
  const connection = mockConnection(results)
  const pool = { getConnection: vi.fn().mockResolvedValue(connection) }
  const repository = new DeployRepository(pool as never, '/tmp/worktrees', {
    flagResolver: async () => deps.flag ?? false,
    baseHeadResolver: async () => deps.baseHead ?? BASE_HEAD,
  })
  return { repository, connection, pool }
}

const context: DeployTaskContext = {
  taskId: '1169', databaseTaskId: 1169, projectId: 1, repoPath: '/repo', baseBranch: 'base',
  buildCommand: 'npm run build', testCommand: 'npm test', integrationPath: '/worktree',
  integrationBranch: 'integration-1169', integrationCommit: 'abcdef1', funcionalidadeId: 42,
}

let logSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('GF10 — acceptRequest persiste funcionalidade_id', () => {
  it('grava o vínculo no INSERT e no UPDATE condicional IF(status=pending)', async () => {
    const connection = mockConnection([
      [{ id: 1169, tipo: 'desenvolvimento', integration_confirmed_at: new Date(), terminal_status: 'completed', blocked: 0 }],
      { insertId: 257 },
      [{ status: 'verified' }], // retorna cedo: sem fluxo de outbox
    ])
    const repository = new DeployRepository({ getConnection: vi.fn().mockResolvedValue(connection) } as never, '/tmp/worktrees')

    const result = await repository.acceptRequest(context, createQueueMessage({ type: 'DEPLOY_REQUESTED', taskId: '1169', executionId: 'gf10-accept' }))
    expect(result).toEqual({ requestId: 257, accepted: false })

    const [sql, params] = connection.query.mock.calls[1] as [string, unknown[]]
    expect(sql).toContain('funcionalidade_id')
    expect(sql).toContain("funcionalidade_id=IF(status='pending',VALUES(funcionalidade_id),funcionalidade_id)")
    expect(params.at(-1)).toBe(42)
  })

  it('contexto sem funcionalidade grava NULL (fluxo avulso atual)', async () => {
    const connection = mockConnection([
      [{ id: 1170, tipo: 'desenvolvimento', integration_confirmed_at: new Date(), terminal_status: 'completed', blocked: 0 }],
      { insertId: 258 },
      [{ status: 'verified' }],
    ])
    const repository = new DeployRepository({ getConnection: vi.fn().mockResolvedValue(connection) } as never, '/tmp/worktrees')
    await repository.acceptRequest({ ...context, databaseTaskId: 1170, funcionalidadeId: undefined }, createQueueMessage({ type: 'DEPLOY_REQUESTED', taskId: '1170', executionId: 'gf10-avulso' }))
    const [, params] = connection.query.mock.calls[1] as [string, unknown[]]
    expect(params.at(-1)).toBeNull()
  })
})

describe('GF10 — reconcileBlockRetention em enqueuePendingDispatches', () => {
  it('bloco incompleto: pending → aguardando_bloco com motivo, sem gerar dispatch', async () => {
    const { repository, connection } = mockRepo([
      // load da retenção: pedido pending com funcionalidade via tarefa
      [{
        id: 90, task_id: 1169, external_id: 'task-p2-1169', status: 'pending',
        repo_path: '/repo', base_branch: 'base', funcionalidade_id: 7,
      }],
      // funcionalidades
      [{ id: 7, status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: BASE_HEAD, deploy_autorizado: 0, base_branch: 'base' }],
      // tarefas do bloco (uma não-terminal)
      [{ funcionalidade_id: 7, terminal_status: 'completed' }, { funcionalidade_id: 7, terminal_status: null }],
      // UPDATE de retenção
      { affectedRows: 1 },
      // grupos de dispatch: nada pendente após transição
      [],
    ], { flag: true })

    const count = await repository.enqueuePendingDispatches()
    expect(count).toBe(0)

    const update = connection.query.mock.calls[3] as [string, unknown[]]
    expect(update[0]).toContain("SET status='aguardando_bloco'")
    expect(update[0]).toContain("WHERE id=? AND status='pending'")
    expect(update[1][0]).toBe('aguardando_bloco:autorizacao_pendente,bloco_incompleto')
    expect(update[1][1]).toBe(90)
    const events = logSpy.mock.calls.map(call => String(call[0])).filter(line => line.includes('block_retention_applied'))
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0]!)).toMatchObject({ motivos: ['autorizacao_pendente', 'bloco_incompleto'], funcionalidadeId: 7 })
    // nenhum INSERT em motor_outbox
    expect(connection.query.mock.calls.some(call => String(call[0]).includes('INSERT INTO motor_outbox'))).toBe(false)
  })

  it('pré-condições verdes: aguardando_bloco → pending e drena no mesmo ciclo', async () => {
    const { repository, connection } = mockRepo([
      [{
        id: 91, task_id: 1170, external_id: 'task-p2-1170', status: 'aguardando_bloco',
        repo_path: '/repo', base_branch: 'base', funcionalidade_id: 7,
      }],
      [{ id: 7, status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: BASE_HEAD, deploy_autorizado: 1, base_branch: 'base' }],
      [{ funcionalidade_id: 7, terminal_status: 'completed' }, { funcionalidade_id: 7, terminal_status: 'verified' }],
      { affectedRows: 1 }, // UPDATE liberação
      // grupo de dispatch já reflete a liberação (mesma transação)
      [{ repo_path: '/repo', base_branch: 'base', requested_commit: 'commit-91', task_id: '1170' }],
      { affectedRows: 1 }, // INSERT motor_outbox (dispatch)
    ], { flag: true })

    const count = await repository.enqueuePendingDispatches()
    expect(count).toBe(1)

    const release = connection.query.mock.calls[3] as [string, unknown[]]
    expect(release[0]).toContain("SET status='pending',last_error=NULL")
    expect(release[0]).toContain("WHERE id=? AND status='aguardando_bloco'")
    expect(release[1]).toEqual([91])
    expect(logSpy.mock.calls.map(call => String(call[0])).some(line => line.includes('"block_released"'))).toBe(true)
    expect(connection.commit).toHaveBeenCalled()
  })

  it('base dessincronizada retém; sync_conflict também entra nos motivos', async () => {
    const { repository, connection } = mockRepo([
      [{
        id: 92, task_id: 1171, external_id: 'task-p2-1171', status: 'pending',
        repo_path: '/repo', base_branch: 'base', funcionalidade_id: 7,
      }],
      [{ id: 7, status: 'em_andamento', sync_state: 'conflict', last_synced_base_sha: 'stale', deploy_autorizado: 1, base_branch: 'base' }],
      [{ funcionalidade_id: 7, terminal_status: 'completed' }],
      { affectedRows: 1 },
      [],
    ], { flag: true, baseHead: BASE_HEAD })

    await repository.enqueuePendingDispatches()
    const [, params] = connection.query.mock.calls[3] as [string, unknown[]]
    expect(String(params[0])).toBe('aguardando_bloco:sync_conflict,base_dessincronizada')
  })

  it('flag desligada: nenhuma query de retenção, status intocado, comportamento atual', async () => {
    const { repository, connection } = mockRepo([
      // apenas a query de grupos de dispatch
      [{ repo_path: '/repo', base_branch: 'base', requested_commit: 'commit-x', task_id: '500' }],
      { affectedRows: 1 }, // dispatch normal
    ], { flag: false })

    const count = await repository.enqueuePendingDispatches()
    expect(count).toBe(1)
    expect(connection.query).toHaveBeenCalledTimes(2) // grupos + outbox; zero load/UPDATE
    expect(connection.query.mock.calls.every(call => !String(call[0]).includes('aguardando_bloco'))).toBe(true)
  })

  it('sem pedidos com funcionalidade: uma query de load e nada mais', async () => {
    const { repository, connection } = mockRepo([
      [],      // load da retenção → vazio
      [],      // grupos de dispatch
    ], { flag: true })
    await expect(repository.enqueuePendingDispatches()).resolves.toBe(0)
    expect(connection.query).toHaveBeenCalledTimes(2)
  })
})

describe('GF10 — guarda de profundidade em claimBatch', () => {
  const seedRow = {
    build_command: 'npm run build', test_command: 'npm test', project_layout: 'monorepo',
    repo_path_host: null, git_remote: null, deploy_kind: 'blue-green-api', deploy_script: null,
  }
  const candidate = (id: number, fn: number | null, commit = `commit-${id}`) => ({
    id, task_id: 100 + id, external_id: `task-p2-${100 + id}`, requested_commit: commit,
    project_id: 1, build_command: 'npm run build', test_command: 'npm test', funcionalidade_id: fn,
  })

  function clearancePool(connection: ReturnType<typeof mockConnection>) {
    const pool = {
      getConnection: vi.fn().mockResolvedValue(connection),
      query: vi.fn(async () => [[{ active: 0 }], []]),
    }
    return pool
  }

  it('drena avulsos mantendo bloco não-pronto retido (sem queries quando não há fn)', async () => {
    const connection = mockConnection([
      [{ total: 0 }],                     // busy
      [seedRow],                          // seed
      [candidate(1, null), candidate(2, null)], // candidatos (avulsos: guarda não dispara)
      { affectedRows: 1, insertId: 1 },   // INSERT deploy_batches
      { affectedRows: 2 },                // claim UPDATE
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })
    const claimed = await repository.claimBatch(createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId: 'exec-1',
      payload: { repository: '/repo', baseBranch: 'base', expectedCommit: 'commit-1' },
    }))
    expect(claimed?.members.map(member => member.requestedCommit)).toEqual(['commit-1', 'commit-2'])
    // busy + seed + candidatos + batch + claim = 5 (zero queries de retenção)
    expect(connection.query).toHaveBeenCalledTimes(5)
  })

  it('bloco não-pronto é excluído do lote; avulso do mesmo grupo é claimado', async () => {
    const connection = mockConnection([
      [{ total: 0 }],
      [seedRow], // seed = avulso commit-1
      [candidate(1, null), candidate(2, 7)],
      // guarda: funcionalidades (não autorizada)
      [{ id: 7, status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: BASE_HEAD, deploy_autorizado: 0, base_branch: 'base' }],
      [{ funcionalidade_id: 7, terminal_status: 'completed' }],
      [{ id: 2, status: 'pending', funcionalidade_id: 7 }], // irmãos: só o candidato
      { affectedRows: 1, insertId: 1 },
      { affectedRows: 1 }, // claim só do id 1
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })
    const claimed = await repository.claimBatch(createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId: 'exec-2',
      payload: { repository: '/repo', baseBranch: 'base', expectedCommit: 'commit-1' },
    }))
    expect(claimed?.members.map(member => member.requestedCommit)).toEqual(['commit-1'])
    const claimUpdate = connection.query.mock.calls[7] as [string, unknown[]]
    expect(claimUpdate[0]).toContain("SET status='running'")
    expect(claimUpdate[1]).toEqual([expect.any(String), 1])
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('bloco não-pronto'))).toBe(true)
  })

  it('all-or-nothing: bloco pronto com irmão fora do grupo não é dividido', async () => {
    const connection = mockConnection([
      [{ total: 0 }],
      [seedRow],
      [candidate(1, null), candidate(2, 7)],
      // funcionalidade verde (drainaria) — mas irmão pendente fora dos candidatos
      [{ id: 7, status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: BASE_HEAD, deploy_autorizado: 1, base_branch: 'base' }],
      [{ funcionalidade_id: 7, terminal_status: 'completed' }, { funcionalidade_id: 7, terminal_status: 'verified' }],
      [{ id: 2, status: 'pending', funcionalidade_id: 7 }, { id: 5, status: 'pending', funcionalidade_id: 7 }],
      { affectedRows: 1, insertId: 1 },
      { affectedRows: 1 },
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })
    const claimed = await repository.claimBatch(createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId: 'exec-3',
      payload: { repository: '/repo', baseBranch: 'base', expectedCommit: 'commit-1' },
    }))
    expect(claimed?.members.map(member => member.requestedCommit)).toEqual(['commit-1'])
    const claimUpdate = connection.query.mock.calls[7] as [string, unknown[]]
    expect(claimUpdate[1].slice(1)).toEqual([1]) // id 2 retido: lote não divide o bloco
  })

  it('seed retido e único candidato → rollback sem formar lote', async () => {
    const connection = mockConnection([
      [{ total: 0 }],
      [seedRow],
      [candidate(2, 7)],
      [{ id: 7, status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: 'stale', deploy_autorizado: 1, base_branch: 'base' }],
      [{ funcionalidade_id: 7, terminal_status: 'completed' }],
      [{ id: 2, status: 'pending', funcionalidade_id: 7 }],
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })
    const claimed = await repository.claimBatch(createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId: 'exec-4',
      payload: { repository: '/repo', baseBranch: 'base', expectedCommit: 'commit-2' },
    }))
    expect(claimed).toBeNull()
    expect(connection.rollback).toHaveBeenCalled()
    expect(connection.query.mock.calls.every(call => !String(call[0]).includes('INSERT INTO deploy_batches'))).toBe(true)
  })

  it('flag desligada: candidata com funcionalidade é claimada normalmente (byte a byte atual)', async () => {
    const connection = mockConnection([
      [{ total: 0 }],
      [seedRow],
      [candidate(1, null), candidate(2, 7)],
      { affectedRows: 1, insertId: 1 },
      { affectedRows: 2 },
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => false, baseHeadResolver: async () => BASE_HEAD,
    })
    const claimed = await repository.claimBatch(createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId: 'exec-5',
      payload: { repository: '/repo', baseBranch: 'base', expectedCommit: 'commit-1' },
    }))
    expect(claimed?.members).toHaveLength(2)
    expect(connection.query).toHaveBeenCalledTimes(5) // zero queries de guarda
  })
})
