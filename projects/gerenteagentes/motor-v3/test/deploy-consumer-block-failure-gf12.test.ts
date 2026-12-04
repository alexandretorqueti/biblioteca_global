import { describe, expect, it, vi, beforeEach } from 'vitest'

/**
 * GF12 (subtarefa 4, §8.2) — DeployConsumer: gate de lote de bloco nunca isola
 * membros + diagnóstico propagado no reason.
 *
 * Regras cobertas:
 * 1. Gate vermelho em batch COM `funcionalidadeId` → `isolateGateFailureMembers`
 *    NUNCA é chamado (o bloco não se divide; isolamento por cherry-pick é só de
 *    lote avulso) e `completeBatch(false)` recebe reason contendo
 *    'Gate pre_deploy do commit composto' — que `classificarFalhaDeployBloco`
 *    (subtarefa 2) mapeia para a classe 'codigo';
 * 2. Gate vermelho em batch AVULSO (vínculo null/ausente) → isolamento atual
 *    preservado byte a byte (controle de regressão das suítes de gate isolado);
 * 3. `receiveResult` com `payload.diagnostic` / cauda de `payload.output` →
 *    o reason repassado ao repositório contém o diagnóstico, tornando código e
 *    infra distinguíveis pelo classificador; sem diagnóstico, o texto fixo
 *    histórico ('script blue-green informou falha' → infra) permanece.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §8.2.
 */

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
}))

const gitResponses: {
  mergeBase: Record<string, string>
  diffFiles: Record<string, string>
} = { mergeBase: {}, diffFiles: {} }

vi.mock('node:child_process', () => ({
  execFile: vi.fn((command: string, args: string[], _options: unknown, callback: Function) => {
    if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
      return callback(null, { stdout: '/repo\n', stderr: '' })
    }
    if (command === 'git' && args[0] === 'worktree') {
      return callback(null, { stdout: '', stderr: '' })
    }
    if (command === 'git' && args[0] === 'merge-base') {
      const commit = args[2] as string
      return callback(null, { stdout: `${gitResponses.mergeBase[commit] ?? 'f'.repeat(40)}\n`, stderr: '' })
    }
    if (command === 'git' && args[0] === 'diff' && args[1] === '--name-only') {
      const range = args[2] as string
      const commit = range.split('..')[1] ?? ''
      return callback(null, { stdout: `${gitResponses.diffFiles[commit] ?? ''}\n`, stderr: '' })
    }
    return callback(null, { stdout: '', stderr: '' })
  }),
}))

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { classificarFalhaDeployBloco } from '../src/deploy/block-failure.js'
import { createQueueMessage } from '../src/queue/index.js'

const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)

function makeBatch(overrides: Record<string, unknown> = {}) {
  return {
    batchId: 'batch-gf12-gate',
    repoPath: '/repo',
    baseBranch: 'base-desenvolvimento',
    expectedCommit: 'c'.repeat(40),
    status: 'pending' as const,
    remotePid: null,
    remoteStatusPath: null,
    startedAt: null,
    workspacePath: '/repo/.motor-v3-deploy-batch-gf12-gate',
    gateJobId: 975,
    ...overrides,
  }
}

// Evidência inequívoca contra o membro B (mesma topologia da suíte de
// isolamento): se o código NÃO interromper o bloco antes da atribuição, o
// isolamento seria chamado — o teste falha por calledTimes(0).
const TSC_EVIDENCE = {
  exitCode: 2,
  status: 'failed',
  stdout: '\nsrc/start.ts(645,11): error TS2304: Cannot find name \'ConsoleHumanNotifier\'.\n',
  stderr: '',
  buildCommand: 'cd projects/gerenteagentes/motor-v3 && npm ci && npm run build',
  testCommand: 'cd projects/gerenteagentes/motor-v3 && npx vitest run',
  sourceFiles: [] as string[],
}

function buildHarness(batch: Record<string, unknown>) {
  const repository = {
    continueAfterPreDeployGate: vi.fn(async () => ({ accepted: true })),
    enqueuePendingDispatches: vi.fn(async () => 0),
    findPendingBatchByGateJob: vi.fn(async () => batch),
    loadGateFailureEvidence: vi.fn(async () => TSC_EVIDENCE),
    batchMembers: vi.fn(async () => [
      { databaseTaskId: 1, taskId: 'task-p2-1', requestedCommit: COMMIT_A },
      { databaseTaskId: 2, taskId: 'task-p2-2', requestedCommit: COMMIT_B },
    ]),
    isolateGateFailureMembers: vi.fn(async () => ({ isolated: 1, recomposed: 1 })),
    completeBatch: vi.fn(async () => ['task-p2-1', 'task-p2-2']),
  }
  const consumer = new DeployConsumer(repository as never, {} as never, {} as never)
  const message = createQueueMessage({
    type: 'TEST_RUN_COMPLETED',
    taskId: 'task-p2-1',
    executionId: 'exec-gf12-gate',
    payload: { phase: 'pre_deploy', status: 'failed', jobId: 975, testRunId: 965 },
  })
  return { consumer, repository, message }
}

describe('DeployConsumer GF12 — gate de lote de bloco nunca isola membros', () => {
  beforeEach(() => {
    gitResponses.mergeBase = { [COMMIT_A]: 'f'.repeat(40), [COMMIT_B]: 'f'.repeat(40) }
    gitResponses.diffFiles = {
      [COMMIT_A]: 'projects/gerenteagentes/motor-v3/src/notifier.ts',
      [COMMIT_B]: 'projects/gerenteagentes/motor-v3/src/start.ts\nprojects/gerenteagentes/motor-v3/src/other.ts',
    }
  })

  it('batch vinculado (funcionalidadeId) → sem isolamento; completeBatch(false) com reason de gate → classe codigo', async () => {
    const { consumer, repository, message } = buildHarness(makeBatch({ funcionalidadeId: 7 }))
    await expect(consumer.handle(message)).rejects.toThrow(/Gate pre_deploy do commit composto falhou/)

    // O bloco não se divide: nem a atribuição, nem o isolamento são tentados.
    expect(repository.batchMembers).not.toHaveBeenCalled()
    expect(repository.isolateGateFailureMembers).not.toHaveBeenCalled()

    expect(repository.completeBatch).toHaveBeenCalledTimes(1)
    const [batchId, success, reason] = repository.completeBatch.mock.calls[0]!
    expect(batchId).toBe('batch-gf12-gate')
    expect(success).toBe(false)
    expect(String(reason)).toContain('Gate pre_deploy do commit composto falhou')
    // Evidência carregada no reason (exit code + cauda da saída) — §8.2.3 pede
    // o diagnóstico no bloqueio/tarefa de correção.
    expect(String(reason)).toContain('exit=2')
    expect(String(reason)).toContain('TS2304')
    // Classificador da subtarefa 2: este reason mapeia para 'codigo'.
    expect(classificarFalhaDeployBloco(String(reason))).toMatchObject({ classe: 'codigo', blockReason: 'feature_deploy_failed_code' })
  })

  it('batch vinculado sem evidência no banco → mesma regra (falha definitiva, zero isolamento)', async () => {
    const harness = buildHarness(makeBatch({ funcionalidadeId: 7 }))
    harness.repository.loadGateFailureEvidence.mockImplementationOnce(async () => null)
    await expect(harness.consumer.handle(harness.message)).rejects.toThrow(/Gate pre_deploy do commit composto falhou/)
    expect(harness.repository.isolateGateFailureMembers).not.toHaveBeenCalled()
    expect(harness.repository.batchMembers).not.toHaveBeenCalled()
    const [, , reason] = harness.repository.completeBatch.mock.calls[0]!
    expect(classificarFalhaDeployBloco(String(reason))).toMatchObject({ classe: 'codigo' })
  })

  it('controle avulso (vínculo ausente/null) → isolamento por evidência preservado byte a byte', async () => {
    for (const funcionalidadeId of [undefined, null]) {
      const { consumer, repository, message } = buildHarness(makeBatch({ funcionalidadeId }))
      await consumer.handle(message)
      expect(repository.isolateGateFailureMembers).toHaveBeenCalledTimes(1)
      const params = repository.isolateGateFailureMembers.mock.calls[0]![0]
      expect(params.culprits).toEqual([{ databaseTaskId: 2, taskId: 'task-p2-2' }])
      expect(repository.completeBatch).not.toHaveBeenCalled()
    }
  })
})

describe('DeployConsumer GF12 — receiveResult propaga o diagnóstico no reason', () => {
  function buildResultHarness(payload: Record<string, unknown>) {
    const repository = {
      completeBatch: vi.fn(async () => [] as string[]),
    }
    const consumer = new DeployConsumer(repository as never, {} as never, {} as never)
    const message = createQueueMessage({
      type: 'DEPLOY_BATCH_RESULT_RECEIVED',
      taskId: 'system',
      executionId: 'exec-gf12-result',
      payload: { batchId: 'batch-gf12-result', ...payload },
    })
    return { consumer, repository, message }
  }

  it('payload.diagnostic com quebra de build → reason contém o diagnóstico e classifica codigo', async () => {
    const diagnostic = 'npm run build exitou 2: src/deploy/DeployConsumer.ts(120,3): error TS2322: Type mismatch'
    const { consumer, repository, message } = buildResultHarness({ status: 'failed', diagnostic })
    await consumer.handle(message)
    expect(repository.completeBatch).toHaveBeenCalledTimes(1)
    const [, success, reason] = repository.completeBatch.mock.calls[0]!
    expect(success).toBe(false)
    expect(String(reason)).toContain('script blue-green informou falha')
    expect(String(reason)).toContain(diagnostic)
    expect(classificarFalhaDeployBloco(String(reason))).toMatchObject({ classe: 'codigo', blockReason: 'feature_deploy_failed_code' })
  })

  it('payload.diagnostic de host (ssh recusado) → razão permanece classe infraestrutura', async () => {
    const diagnostic = 'ssh: connect to host 192.168.1.13 port 22: Connection refused (ECONNREFUSED)'
    const { consumer, repository, message } = buildResultHarness({ status: 'failed', diagnostic })
    await consumer.handle(message)
    const reason = String(repository.completeBatch.mock.calls[0]![2])
    expect(reason).toContain('ECONNREFUSED')
    expect(classificarFalhaDeployBloco(reason)).toMatchObject({ classe: 'infraestrutura', blockReason: 'feature_deploy_failed_infra' })
  })

  it('sem diagnostic, com payload.output → cauda das últimas linhas anexada ao reason', async () => {
    const output = ['linha 1 inicial', 'linha 2', 'linha 3', 'linha 4', 'linha 5', 'linha 6', 'npm run build: falhou na etapa de compilação']
      .join('\n')
    const { consumer, repository, message } = buildResultHarness({ status: 'failed', output })
    await consumer.handle(message)
    const reason = String(repository.completeBatch.mock.calls[0]![2])
    expect(reason).toContain('compilação')
    expect(reason).not.toContain('linha 1 inicial')
    expect(classificarFalhaDeployBloco(reason).classe).toBe('codigo')
  })

  it('sem diagnóstico → texto fixo histórico intocado (→ infraestrutura, conservador)', async () => {
    const { consumer, repository, message } = buildResultHarness({ status: 'failed' })
    await consumer.handle(message)
    expect(repository.completeBatch.mock.calls[0]![2]).toBe('script blue-green informou falha')
    expect(classificarFalhaDeployBloco('script blue-green informou falha').classe).toBe('infraestrutura')
  })

  it('diagnóstico gigante → reason cortado em 500 chars', async () => {
    const diagnostic = `build inválido: ${'x'.repeat(4000)}`
    const { consumer, repository, message } = buildResultHarness({ status: 'failed', diagnostic })
    await consumer.handle(message)
    const reason = String(repository.completeBatch.mock.calls[0]![2])
    expect(reason.length).toBeLessThanOrEqual(500)
    expect(reason).toContain('build inválido')
  })

  it('sucesso → reason null inalterado (nenhum diagnóstico é anexado a lote verde)', async () => {
    const repository = {
      completeBatch: vi.fn(async () => [] as string[]),
      repoPathForTask: vi.fn(async () => ''),
      integrationBranchesAwaitingBaseSync: vi.fn(async () => []),
    }
    const consumer = new DeployConsumer(repository as never, {} as never, {} as never)
    await consumer.handle(createQueueMessage({
      type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'system', executionId: 'exec-gf12-ok',
      payload: { batchId: 'batch-gf12-result', status: 'success' },
    }))
    expect(repository.completeBatch.mock.calls[0]![1]).toBe(true)
    expect(repository.completeBatch.mock.calls[0]![2]).toBeNull()
  })
})
