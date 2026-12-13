// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1278 / subtarefa 2 — serializar a lane urgente com o DEV normal em
// voo e bloquear integração na base durante a urgente (item 3).
//
// Cenos travados aqui:
//  (a) urgente DEFINERE enquanto há subtarefa NORMAL running/delivered/
//      verifying no projeto: requeue com reasonCode 'urgent_waiting_dev_drain',
//      SEM adquirir o motor_deploy_lock, SEM queimar tentativa
//      (recordModelFailure/finishExecutionFailure nunca chamados) e SEM
//      promover modelo (worker não roda).
//  (b) urgente inicia normalmente quando não há DEV normal em voo (e após o
//      dreno — segunda entrega do mesmo requeue): lock `urgente-<taskId>`,
//      gate, commit e push de ponta a ponta contra git real.
//  (c) provado no arquivo companheiro `urgent-dev-drain-integration-hold-2156.test.ts`
//      (verified normal sob lock `urgente-*` vira held independente da flag).
//  (d) retomada level-triggered: wakeCapacityWaiters re-arma a linha pendente
//      do requeue urgente; e a próxima subtarefa NORMAL segue retida na fila
//      durante a urgente — comportamento já provado em
//      `urgent-in-flight-gate-2155.test.ts` (gate seq1/park); aqui a retenção
//      é reforçada pelo predicado SQL do gate inverso (hasNormalSubtaskInFlight).
// ---------------------------------------------------------------------------
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const message: QueueMessage = {
  messageId: 'urgent-exec-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-urg-1',
  executionId: 'execution-urgent-1', payload: { subtaskId: 901, seq: 1 },
  timestamp: new Date().toISOString(), correlationId: 'corr-u1', causationId: 'ready-u1', attempt: 1,
}

async function createGitRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'urgent-drain-'))
  const remote = join(dir, 'origin.git')
  const work = join(dir, 'work')
  execFileSync('git', ['init', '--bare', '-q', remote])
  execFileSync('git', ['init', '-q', work])
  const git = (args: string[]) => execFileSync('git', args, { cwd: work })
  git(['config', 'user.email', 'teste@local'])
  git(['config', 'user.name', 'Teste'])
  git(['remote', 'add', 'origin', remote])
  await writeFile(join(work, 'README.md'), 'base\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'baseline'])
  git(['branch', '-M', 'base-desenvolvimento'])
  git(['push', '-q', '-u', 'origin', 'base-desenvolvimento'])
  const head = String(git(['rev-parse', 'HEAD'])).trim()
  return { dir, work, remote, head }
}

function urgentContext(work: string, head: string) {
  return {
    taskId: 'task-urg-1', databaseTaskId: 701, projectId: 6, subtaskId: 901, seq: 1,
    taskTitle: 'Hotfix crítico', taskDescription: 'Corrigir agora', title: 'URGENTE: Hotfix crítico',
    scope: 'Hotfix direto na base', acceptanceCriteria: ['Hotfix commitado e pushado'], deliverables: ['Commit na base'],
    projectSlug: 'projeto', repoPath: work, baseBranch: 'base-desenvolvimento',
    buildCommand: 'exit 0', testCommand: 'exit 0', agentId: 'agent-1',
    workspacePath: work, workspaceBranch: 'base-desenvolvimento', workspaceBaseCommit: head,
    completionKind: 'code_change', urgente: true, generation: 1,
  }
}

function repositoryDouble(context: ReturnType<typeof urgentContext>, opts: { normalInFlight?: boolean } = {}) {
  return {
    getExecutionContext: vi.fn(async () => context),
    getDevelopmentModelChain: vi.fn(async () => ['modelo-a']),
    recordModelFailure: vi.fn(async () => undefined),
    recordWorkspace: vi.fn(async () => undefined),
    getLiveDevelopmentLease: vi.fn(async () => null),
    heartbeatDevelopmentLease: vi.fn(async () => undefined),
    hasNormalSubtaskInFlight: vi.fn(async () => opts.normalInFlight ?? false),
    finishExecution: vi.fn(async () => ({ ...message, messageId: 'failed-1', type: 'SUBTASK_EXECUTION_FAILED' })),
    completeUrgentExecution: vi.fn(async () => ({
      verified: message,
      next: { ...message, messageId: 'deploy-1', type: 'DEPLOY_REQUESTED' },
    })),
    closeDevelopmentSession: vi.fn(async () => undefined),
    clearReadLoopIncidents: vi.fn(async () => undefined),
  }
}

function lockDouble() {
  let owner: string | null = null
  return {
    isDeployLocked: vi.fn(async () => owner !== null),
    requeueForDeployRetry: vi.fn(async () => undefined),
    acquireDeployLock: vi.fn(async (next: string) => {
      if (owner && owner !== next) return false
      owner = next
      return true
    }),
    releaseDeployLock: vi.fn(async (expected: string) => {
      if (owner === expected) owner = null
    }),
    getDeployLockOwner: vi.fn(async () => owner),
    currentOwner: () => owner,
  }
}

function buildConsumer(repository: any, worker: any, lock: any) {
  const logger = { append: vi.fn(async () => undefined) }
  const worktrees = { prepare: vi.fn(), prepareIntegration: vi.fn() }
  const consumer = new SubtaskExecutionConsumer(
    repository, worktrees, worker, {}, {}, logger, undefined, undefined, undefined, lock,
  )
  return { consumer, logger, worktrees }
}

function remoteHead(remote: string): string {
  return String(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/base-desenvolvimento'])).trim()
}

/* ══════════════════════════════════════════════════════════════════════════
 * (a)/(b) — dreno do DEV normal antes da lane urgente
 * ══════════════════════════════════════════════════════════════════════════ */

describe('lane urgente (task-p2-1278/2156) — dreno do DEV normal antes do início', () => {
  it('(a) normal em voo: urgente defere via requeue, sem lock, sem queimar tentativa, sem promover modelo', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context, { normalInFlight: true })
    const lock = lockDouble()
    const worker = {
      executeTask: vi.fn(async () => ({ success: true, response: 'x ::DONE::', attempts: 1 })),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer, logger } = buildConsumer(repository, worker, lock)

    await expect(consumer.handle(message)).resolves.toBeUndefined()

    // deferência canalizada pelo requeue com reasonCode do contrato
    expect(lock.requeueForDeployRetry).toHaveBeenCalledTimes(1)
    expect(lock.requeueForDeployRetry.mock.calls[0][1]).toBe('urgent_waiting_dev_drain')
    // nenhum início de execução: nem lock, nem worker, nem modelo marcado
    expect(lock.acquireDeployLock).not.toHaveBeenCalled()
    expect(lock.currentOwner()).toBeNull()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.completeUrgentExecution).not.toHaveBeenCalled()
    // o gate é CONSULTADO com o contexto da urgente (projeto + auto-isenção por id)
    expect(repository.hasNormalSubtaskInFlight).toHaveBeenCalledTimes(1)
    expect(repository.hasNormalSubtaskInFlight.mock.calls[0][0]).toMatchObject({
      projectId: 6, databaseTaskId: 701, subtaskId: 901,
    })
    // log estruturado com o reasonCode (auditoria do adiamento)
    const logged = logger.append.mock.calls.some(call =>
      String((call[0] as { reasonCode?: string }).reasonCode ?? '') === 'urgent_waiting_dev_drain')
    expect(logged, 'motor_operation_log registra urgent_waiting_dev_drain').toBe(true)
    // git intocado: base remota segue no baseline
    expect(remoteHead(repo.remote)).toBe(repo.head)
  })

  it('(b) sem normal em voo após o dreno: segunda entrega roda a lane inteira (lock, gate, commit, push)', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble()
    const worker = {
      executeTask: vi.fn(async () => {
        await writeFile(join(repo.work, 'hotfix.ts'), 'export const x = 1\n')
        return { success: true, response: 'Pronto ::DONE::', attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer } = buildConsumer(repository, worker, lock)

    // 1ª entrega: normal ainda em voo → adiada (contrato de (a))
    repository.hasNormalSubtaskInFlight = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false) as never
    await consumer.handle(message)
    expect(lock.requeueForDeployRetry).toHaveBeenCalledTimes(1)
    expect(worker.executeTask).not.toHaveBeenCalled()

    // 2ª entrega (requeue redeliverido — retomada level-triggered): dreno
    // concluído → a urgente adquire o lock próprio e entrega na base.
    // Item 3 de vivo: um worktree temporário de integração concorrente
    // (repositório aninhado dentro do diretório-base) NÃO pode ser capturado
    // pelo `git add -A` da urgente — `.gitignore` exclui os padrões do motor.
    await mkdir(join(repo.work, '.motor-v3-integrate-42-deadbeefcafe', 'src'), { recursive: true })
    await writeFile(join(repo.work, '.motor-v3-integrate-42-deadbeefcafe', 'src', 'estranho.ts'), 'nao commitar\n')
    await mkdir(join(repo.work, '.motor-v3-held-int-9-cafebabefeed'), { recursive: true })
    await writeFile(join(repo.work, '.motor-v3-held-int-9-cafebabefeed', '.git'), 'gitdir: /fora\n')
    await consumer.handle(message)
    expect(worker.executeTask).toHaveBeenCalledTimes(1)
    expect(lock.acquireDeployLock).toHaveBeenCalledTimes(1)
    expect(lock.acquireDeployLock.mock.calls[0][0]).toBe('urgente-task-urg-1')
    expect(lock.releaseDeployLock).toHaveBeenCalledWith('urgente-task-urg-1')
    expect(repository.completeUrgentExecution).toHaveBeenCalledTimes(1)
    expect(remoteHead(repo.remote)).not.toBe(repo.head)
    const committed = String(execFileSync('git', ['--git-dir', repo.remote, 'show', '--name-only', '--format=', 'base-desenvolvimento']))
    expect(committed).toContain('hotfix.ts')
    expect(committed, 'git add -A da urgente não captura integração de terceiros').not.toContain('.motor-v3-')
  })
})

/* ══════════════════════════════════════════════════════════════════════════
 * (d) — predicado do gate inverso + retomada level-triggered
 * ══════════════════════════════════════════════════════════════════════════ */

describe('gate inverso hasNormalSubtaskInFlight (task-p2-1278/2156) — predicado canônico', () => {
  function repoWithQuery(result: Array<Record<string, unknown>>) {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params: params ?? [] })
        return [result]
      }),
    }
    return { repo: new MySqlDevelopmentExecutionRepository(pool as never), queries }
  }

  it('projeta o conjunto canônico running/delivered/verifying do projeto, exclui urgente/pausada/bloqueada e a própria tarefa', async () => {
    const { repo, queries } = repoWithQuery([{ in_flight: 1 }])
    const inFlight = await repo.hasNormalSubtaskInFlight({
      projectId: 6, databaseTaskId: 701,
    } as never)

    expect(inFlight).toBe(true)
    const sql = queries[0].sql
    expect(sql).toContain("s.status IN ('running','delivered','verifying')")
    expect(sql).toContain('t.projeto_id = ?')
    expect(sql).toContain('t.id <> ?')
    expect(sql).toContain('COALESCE(t.urgente, 0) = 0')
    expect(sql).toContain('t.paused_at IS NULL')
    expect(sql).toContain('b.resolved_at IS NULL')
    expect(queries[0].params).toEqual([6, 701])
  })

  it('sem linha em voo → false; projeto ausente → false sem query', async () => {
    const empty = repoWithQuery([{ in_flight: 0 }])
    await expect(empty.repo.hasNormalSubtaskInFlight({ projectId: 6, databaseTaskId: 701 } as never))
      .resolves.toBe(false)

    const noProject = repoWithQuery([])
    await expect(noProject.repo.hasNormalSubtaskInFlight({ projectId: null, databaseTaskId: 701 } as never))
      .resolves.toBe(false)
    expect(noProject.queries).toHaveLength(0)
  })

  it('(d) wakeCapacityWaiters re-arma a urgente adiada (level-triggered): UPDATE mirando urgent_waiting_dev_drain futuro', async () => {
    const calls: Array<{ sql: string }> = []
    const connection = {
      query: vi.fn().mockImplementation(async (sql: string) => {
        const normalized = String(sql).replace(/\s+/g, ' ').trim()
        calls.push({ sql: normalized })
        if (normalized.startsWith('SELECT q.tarefa_id')) return [[]]
        return [{ affectedRows: 0 }]
      }),
    }
    const repo = new MySqlDevelopmentExecutionRepository({} as never)

    const woken = await (repo as unknown as {
      wakeCapacityWaiters: (c: unknown, s: { messageId: string }) => Promise<number>
    }).wakeCapacityWaiters(connection, { messageId: 'release-normal-1' })

    expect(woken).toBe(0) // nenhuma tarefa no wait queue — o re-arm acontece assim mesmo
    const rearm = calls.find(c =>
      c.sql.startsWith('UPDATE motor_outbox') && c.sql.includes('urgent_waiting_dev_drain'))
    expect(rearm, 'wake re-arma a linha pendente do requeue urgente').toBeTruthy()
    expect(rearm!.sql).toContain("type = 'SUBTASK_EXECUTION_REQUESTED'")
    expect(rearm!.sql).toContain("status = 'pending'")
    expect(rearm!.sql).toContain('timestamp > NOW()')   // só linhas em backoff — nunca dupla entrega
    expect(rearm!.sql).toContain('timestamp = NOW()')   // publica na maré seguinte
    expect(rearm!.sql).toContain('defer_count = 0')     // wake é oportunidade nova, não continuação
  })
})
