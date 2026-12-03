// @vitest-environment node
/**
 * GF11 (subtarefa 2, task-p2-1170) — claimBatch: bloco drena como batch único e
 * dedicado (1 funcionalidade = 1 item de deploy).
 *
 * Cobre os critérios de aceite:
 * - bloco de 2+ tarefas com requested_commits diferentes forma UM batch com todos
 *   os membros e `funcionalidade_id` gravada no INSERT de `deploy_batches`;
 * - avulsos do mesmo repo/base/comandos permanecem pending e não entram no batch
 *   do bloco;
 * - duas funcionalidades drenáveis no mesmo repo formam dois batches sequenciais
 *   (busy-check);
 * - flag desligada: comportamento idêntico ao atual (mesma query/INSERT, zero
 *   queries de guarda).
 *
 * Padrão de mock: cadeia estrita de resultados por conexão (mesmo padrão de
 * deploy-block-retention.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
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

const seedRow = {
  build_command: 'npm run build', test_command: 'npm test', project_layout: 'monorepo',
  repo_path_host: null, git_remote: null, deploy_kind: 'blue-green-api', deploy_script: null,
}
const candidate = (id: number, fn: number | null, commit = `commit-${id}`) => ({
  id, task_id: 100 + id, external_id: `task-p2-${100 + id}`, requested_commit: commit,
  project_id: 1, build_command: 'npm run build', test_command: 'npm test', funcionalidade_id: fn,
})
const greenFn = (id: number) => ({
  id, status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: BASE_HEAD,
  deploy_autorizado: 1, base_branch: 'base',
})
const claimMessage = (expectedCommit: string, executionId: string) => createQueueMessage({
  type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId,
  payload: { repository: '/repo', baseBranch: 'base', expectedCommit },
})

function clearancePool(connection: ReturnType<typeof mockConnection>) {
  return {
    getConnection: vi.fn().mockResolvedValue(connection),
    query: vi.fn(async () => [[{ active: 0 }], []]),
  }
}

let logSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('GF11 — claimBatch: batch único e dedicado por funcionalidade', () => {
  it('bloco com requested_commits diferentes forma UM batch com todos os membros e funcionalidade_id no INSERT', async () => {
    const connection = mockConnection([
      [{ total: 0 }],                                        // busy-check
      [seedRow],                                             // seed
      [candidate(2, 7, 'commit-aaa'), candidate(3, 7, 'commit-bbb')], // candidatos (commits diferentes)
      [greenFn(7)],                                          // guarda: funcionalidades
      [{ funcionalidade_id: 7, terminal_status: 'completed' }, { funcionalidade_id: 7, terminal_status: 'verified' }], // tarefas
      [{ id: 2, status: 'pending', funcionalidade_id: 7 }, { id: 3, status: 'pending', funcionalidade_id: 7 }],        // irmãos
      { affectedRows: 1, insertId: 1 },                      // INSERT deploy_batches
      { affectedRows: 2 },                                   // claim UPDATE
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })

    const claimed = await repository.claimBatch(claimMessage('commit-aaa', 'gf11-unico'))
    expect(claimed).not.toBeNull()
    // 1 batch, todos os membros do bloco, independentemente do requested_commit
    expect(claimed!.members.map(m => m.requestedCommit)).toEqual(['commit-aaa', 'commit-bbb'])
    expect(claimed!.batch.funcionalidadeId).toBe(7)

    const insert = connection.query.mock.calls[6] as [string, unknown[]]
    expect(insert[0]).toContain('INSERT INTO deploy_batches')
    expect(insert[0]).toContain('funcionalidade_id')
    expect(insert[1]).toEqual([expect.any(String), '/repo', 'base', 'commit-aaa', 7])

    const claimUpdate = connection.query.mock.calls[7] as [string, unknown[]]
    expect(claimUpdate[0]).toContain("SET status='running'")
    expect(claimUpdate[1].slice(1)).toEqual([2, 3])
    expect(connection.commit).toHaveBeenCalled()
  })

  it('avulsos do mesmo repo/base/comandos permanecem pending fora do batch do bloco', async () => {
    const connection = mockConnection([
      [{ total: 0 }],
      [seedRow], // seed = avulso commit-1
      [candidate(1, null, 'commit-1'), candidate(2, 7, 'commit-2'), candidate(3, 7, 'commit-3')],
      [greenFn(7)],
      [{ funcionalidade_id: 7, terminal_status: 'completed' }, { funcionalidade_id: 7, terminal_status: 'completed' }],
      [{ id: 2, status: 'pending', funcionalidade_id: 7 }, { id: 3, status: 'pending', funcionalidade_id: 7 }],
      { affectedRows: 1, insertId: 1 },
      { affectedRows: 2 }, // claim só dos membros do bloco
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })

    const claimed = await repository.claimBatch(claimMessage('commit-1', 'gf11-avulso'))
    expect(claimed!.members.map(m => m.requestedCommit)).toEqual(['commit-2', 'commit-3'])
    expect(claimed!.batch.funcionalidadeId).toBe(7)

    const claimUpdate = connection.query.mock.calls[7] as [string, unknown[]]
    expect(claimUpdate[1]).toEqual([expect.any(String), 2, 3]) // id 1 (avulso) NÃO é claimado
    // Nenhuma outra query toca o avulso: único UPDATE de pedidos é o do lote
    const requestUpdates = connection.query.mock.calls.filter(call => String(call[0]).includes('UPDATE deploy_requests'))
    expect(requestUpdates).toHaveLength(1)
  })

  it('duas funcionalidades drenáveis no mesmo repo formam dois batches sequenciais (busy-check)', async () => {
    const c1 = mockConnection([
      [{ total: 0 }],
      [seedRow],
      [candidate(4, 7, 'commit-f7'), candidate(5, 8, 'commit-f8')], // mais antigo = fn 7
      [greenFn(7), greenFn(8)],
      [{ funcionalidade_id: 7, terminal_status: 'completed' }, { funcionalidade_id: 8, terminal_status: 'completed' }],
      [{ id: 4, status: 'pending', funcionalidade_id: 7 }, { id: 5, status: 'pending', funcionalidade_id: 8 }],
      { affectedRows: 1, insertId: 1 },
      { affectedRows: 1 },
    ])
    const c2 = mockConnection([[{ total: 1 }]]) // lote do fn 7 ainda pending/running
    const c3 = mockConnection([
      [{ total: 0 }],
      [seedRow],
      [candidate(5, 8, 'commit-f8')],
      [greenFn(8)],
      [{ funcionalidade_id: 8, terminal_status: 'completed' }],
      [{ id: 5, status: 'pending', funcionalidade_id: 8 }],
      { affectedRows: 1, insertId: 2 },
      { affectedRows: 1 },
    ])
    const pool = {
      getConnection: vi.fn().mockResolvedValueOnce(c1).mockResolvedValueOnce(c2).mockResolvedValueOnce(c3),
      query: vi.fn(async () => [[{ active: 0 }], []]),
    }
    const repository = new DeployRepository(pool as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })

    // 1º claim: só a funcionalidade do pedido pendente mais antigo (fn 7)
    const first = await repository.claimBatch(claimMessage('commit-f7', 'gf11-seq-1'))
    expect(first!.batch.funcionalidadeId).toBe(7)
    expect(first!.members.map(m => m.databaseTaskId)).toEqual([104])
    const insert1 = c1.query.mock.calls[6] as [string, unknown[]]
    expect(insert1[1]).toEqual([expect.any(String), '/repo', 'base', 'commit-f7', 7])

    // 2º claim no mesmo repo: busy-check segura o segundo batch
    const second = await repository.claimBatch(claimMessage('commit-f8', 'gf11-seq-2'))
    expect(second).toBeNull()

    // 3º claim (após conclusão/limpeza do 1º lote): fn 8 drena em batch dedicado
    const third = await repository.claimBatch(claimMessage('commit-f8', 'gf11-seq-3'))
    expect(third!.batch.funcionalidadeId).toBe(8)
    expect(third!.members.map(m => m.requestedCommit)).toEqual(['commit-f8'])
    const insert3 = c3.query.mock.calls[6] as [string, unknown[]]
    expect(insert3[1]).toEqual([expect.any(String), '/repo', 'base', 'commit-f8', 8])
  })

  it('flag desligada: lote oportunista atual byte a byte (mesma query, sem vínculo, membros mistos)', async () => {
    const connection = mockConnection([
      [{ total: 0 }],
      [seedRow],
      [candidate(1, null, 'commit-1'), candidate(2, 7, 'commit-2')],
      { affectedRows: 1, insertId: 1 },
      { affectedRows: 2 },
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => false, baseHeadResolver: async () => BASE_HEAD,
    })

    const claimed = await repository.claimBatch(claimMessage('commit-1', 'gf11-flagoff'))
    expect(claimed!.members).toHaveLength(2)
    expect(claimed!.batch.funcionalidadeId).toBeNull()
    expect(connection.query).toHaveBeenCalledTimes(5) // zero queries de guarda/seleção
    const insert = connection.query.mock.calls[3] as [string, unknown[]]
    expect(insert[0]).toContain('INSERT INTO deploy_batches (batch_id,repo_path,base_branch,expected_commit,status,created_at,updated_at)')
    expect(insert[0]).toContain("VALUES (?,?,?,?, 'pending',NOW(),NOW())")
    expect(insert[0]).not.toContain('funcionalidade_id')
    expect(insert[1]).toEqual([expect.any(String), '/repo', 'base', 'commit-1'])
  })

  it('sem membros vinculados no lote: INSERT e fluxo atuais sem a coluna funcionalidade_id', async () => {
    const connection = mockConnection([
      [{ total: 0 }],
      [seedRow],
      [candidate(1, null, 'commit-1'), candidate(2, null, 'commit-2')],
      { affectedRows: 1, insertId: 1 },
      { affectedRows: 2 },
    ])
    const repository = new DeployRepository(clearancePool(connection) as never, '/tmp/worktrees', {
      flagResolver: async () => true, baseHeadResolver: async () => BASE_HEAD,
    })

    const claimed = await repository.claimBatch(claimMessage('commit-1', 'gf11-sem-fn'))
    expect(claimed!.members.map(m => m.requestedCommit)).toEqual(['commit-1', 'commit-2'])
    expect(claimed!.batch.funcionalidadeId).toBeNull()
    expect(connection.query).toHaveBeenCalledTimes(5) // flag nem é lida (fnIds vazio)
    const insert = connection.query.mock.calls[3] as [string, unknown[]]
    expect(insert[0]).not.toContain('funcionalidade_id')
  })
})
