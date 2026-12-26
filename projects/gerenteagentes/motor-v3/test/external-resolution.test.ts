// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { ExternalResolutionError, ExternalResolutionHandler } from '../src/monitor/ExternalResolutionHandler.js'

interface FakeOptions {
  task?: { id: number; external_id: string | null; tipo: string } | null
  blockersResolved?: number
  subtaskUpdateAffected?: number
  subtaskExists?: boolean
  counts?: { total: number; finais: number | null }
  terminalStatus?: string | null
  factsRowExists?: boolean
  /** Tarefa 972: request failed existente para reativação. */
  failedRequest?: { id: number; repo_path: string; base_branch: string; requested_commit: string } | null
  /** Tarefa 972: tombstone administrativo existente. */
  hasTombstone?: boolean
  /** Tarefa 972: idempotência — request já pending existe. */
  hasPendingRequest?: boolean
  blocks?: Array<{ id: number; subtarefa_id: number | null; block_reason: string }>
}

function fakePool(options: FakeOptions = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql: String(sql), params })
      // task-p2-1359/2394: SELECTs da projeção realtime da adjudicação
      // (DerivedTaskStatusResolver + identidade do append) — vazias no mock,
      // o append não grava evento (o diff real é provado em MySQL).
      if (/SELECT\s+t\.id,\s+t\.paused_at/.test(sql)) return [[], []]
      if (/SELECT id, external_id, projeto_id FROM tarefas WHERE id = \?/.test(sql)) return [[], []]
      if (/SELECT t\.id, t\.external_id, t\.tipo/.test(sql)) {
        const task = options.task === undefined
          ? { id: 820, external_id: 'task-p2-820', tipo: 'desenvolvimento' }
          : options.task
        return [task ? [task] : []]
      }
      if (/SELECT id, subtarefa_id, block_reason FROM bloqueios/.test(sql)) {
        return [options.blocks ?? []]
      }
      if (/UPDATE bloqueios/.test(sql)) return [{ affectedRows: options.blockersResolved ?? 0 }]
      if (/UPDATE subtarefas/.test(sql)) return [{ affectedRows: options.subtaskUpdateAffected ?? 1 }]
      if (/SELECT id FROM subtarefas WHERE id = \? AND tarefa_id/.test(sql)) {
        return [options.subtaskExists === false ? [] : [{ id: 1 }]]
      }
      if (/SUM\(status IN \('verified', 'superseded'\)\)/.test(sql)) {
        const counts = options.counts ?? { total: 5, finais: 5 }
        return [[{ total: counts.total, finais: counts.finais }]]
      }
      if (/SELECT terminal_status FROM task_runtime_facts/.test(sql)) {
        if (options.factsRowExists === false) return [[]]
        return [[{ terminal_status: options.terminalStatus ?? null }]]
      }
      // Tarefa 972: query de request failed para reativação
      if (/FROM deploy_requests[\s\S]*status = 'failed'/.test(sql)) {
        if (options.failedRequest) {
          return [[{
            id: options.failedRequest.id,
            status: 'failed',
            last_error: 'Deploy failed: merge conflict',
            batch_id: 'batch-123',
            repo_path: options.failedRequest.repo_path,
            base_branch: options.failedRequest.base_branch,
            requested_commit: options.failedRequest.requested_commit,
          }]]
        }
        return [[]]
      }
      // Tarefa 972: query de tombstone administrativo
      if (/Adjudicação administrativa sem deploy/.test(sql)) {
        return [[{ has_tombstone: options.hasTombstone ? 1 : 0 }]]
      }
      // Tarefa 972: UPDATE deploy_requests para reativação
      if (/UPDATE deploy_requests[\s\S]*SET status = 'pending'/.test(sql)) {
        return [{ affectedRows: 1 }]
      }
      return [{ affectedRows: 1 }]
    }),
  }
  const pool = { getConnection: vi.fn(async () => connection) }
  const outboxMessages = () => calls
    .filter(call => /INSERT INTO motor_outbox/.test(call.sql))
    .map(call => ({ type: String(call.params[1]), taskId: String(call.params[3]), payload: JSON.parse(String(call.params[5])) }))
  return { pool, connection, calls, outboxMessages }
}

describe('ExternalResolutionHandler (camada C — resolução externa governada)', () => {
  it('reconcilia a conclusão quando todas as subtarefas já estão finais (caso 820)', async () => {
    const fake = fakePool({ blockersResolved: 0, counts: { total: 5, finais: 5 }, terminalStatus: null })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-820',
      motivo: 'Merge conflict + mocks corrigidos e deployados manualmente (commit 43aa19c)',
      resolvedBy: 'external_monitor_resolution',
    })

    expect(result.ok).toBe(true)
    expect(result.completed).toBe(true)
    expect(result.deployRequested).toBe(false)
    expect(result.requeued).toBe(false)
    // Fatos de conclusão gravados na transação
    expect(fake.calls.some(call => /INSERT INTO task_runtime_facts/.test(call.sql))).toBe(true)
    // Outbox: TASK_EXECUTION_COMPLETED emitido, sem DEPLOY_REQUESTED (requestDeploy ausente)
    const types = fake.outboxMessages().map(message => message.type)
    expect(types).toContain('TASK_EXECUTION_COMPLETED')
    expect(types).not.toContain('DEPLOY_REQUESTED')
    // Zumbi da fila de capacidade removido
    expect(fake.calls.some(call => /DELETE FROM motor_execution_wait_queue/.test(call.sql))).toBe(true)
    // Auditoria na trilha da tarefa
    expect(fake.calls.some(call => /INSERT INTO tarefa_eventos/.test(call.sql) && /external_resolution/.test(call.sql))).toBe(true)
    expect(fake.connection.commit).toHaveBeenCalled()
    // Supressão do trigger (camada A) definida e liberada na conexão
    expect(fake.calls.some(call => /SET @motor_completing := 1/.test(call.sql))).toBe(true)
    expect(fake.calls.some(call => /SET @motor_completing := NULL/.test(call.sql))).toBe(true)
  })

  it('emite DEPLOY_REQUESTED quando requestDeploy=true e a tarefa é de desenvolvimento', async () => {
    const fake = fakePool({ counts: { total: 2, finais: 2 } })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-820', motivo: 'conclusão', resolvedBy: 'teste', requestDeploy: true,
    })

    expect(result.deployRequested).toBe(true)
    const types = fake.outboxMessages().map(message => message.type)
    expect(types).toContain('DEPLOY_REQUESTED')
    expect(types).toContain('TASK_EXECUTION_COMPLETED')
  })

  it('dispensa deploys antigos sem requestDeploy e preserva o fluxo explícito quando solicitado', async () => {
    const withoutDeploy = fakePool({ counts: { total: 1, finais: 1 } })
    await new ExternalResolutionHandler(withoutDeploy.pool as never).handle({
      taskId: 'task-p2-820', motivo: 'já deployada externamente', resolvedBy: 'monitor',
    })
    const cancelled = withoutDeploy.calls.find(call => /UPDATE deploy_requests dr/.test(call.sql))
    expect(cancelled?.sql).toContain("dr.status='cancelled'")
    expect(cancelled?.params[0]).toContain('blocker=external_resolution')
    expect(cancelled?.params[0]).toContain('resolvedBy=monitor')
    expect(withoutDeploy.calls.some(call => /SELECT COUNT\(\*\) AS total[\s\S]*deploy_requests/.test(call.sql))).toBe(true)
    // Incidente 911: sem request prévio, a adjudicação precisa materializar um
    // tombeau cancelled na mesma transação para falhar o NOT EXISTS do recovery.
    const tombstones = withoutDeploy.calls.filter(call => /INSERT INTO deploy_requests/.test(call.sql))
    expect(tombstones).toHaveLength(1)
    expect(tombstones[0]?.sql).toContain("'cancelled'")
    expect(tombstones[0]?.sql).toContain('COALESCE(pmc.repo_path')
    expect(tombstones[0]?.params[0]).toContain('Adjudicação administrativa sem deploy')
    expect(tombstones[0]?.params[0]).toContain('blocker=external_resolution')

    const withDeploy = fakePool({ counts: { total: 1, finais: 1 } })
    await new ExternalResolutionHandler(withDeploy.pool as never).handle({
      taskId: 'task-p2-820', motivo: 'deploy explícito', resolvedBy: 'monitor', requestDeploy: true,
    })
    expect(withDeploy.calls.some(call => /UPDATE deploy_requests dr/.test(call.sql))).toBe(false)
    expect(withDeploy.calls.some(call => /INSERT INTO deploy_requests/.test(call.sql))).toBe(false)
  })

  it('devolve a tarefa ao fluxo normal quando ainda há subtarefas pendentes', async () => {
    const fake = fakePool({
      blockersResolved: 2,
      counts: { total: 5, finais: 2 },
      blocks: [
        { id: 3400, subtarefa_id: null, block_reason: 'deploy_failed' },
        { id: 3401, subtarefa_id: 1400, block_reason: 'subtask_terminal_failure' },
      ],
    })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-829', motivo: 'bloqueio sistêmico resolvido', resolvedBy: 'teste',
    })

    expect(result.completed).toBe(false)
    expect(result.requeued).toBe(true)
    expect(result.blockersResolved).toBe(2)
    const messages = fake.outboxMessages()
    const types = messages.map(message => message.type)
    expect(types).toContain('TASK_READY_FOR_PROGRAMMING')
    expect(types).toContain('TASK_UNBLOCKED')
    expect(types).not.toContain('TASK_EXECUTION_COMPLETED')
    // Uma mensagem por motivo distinto, com o motivo ORIGINAL de cada bloqueio
    const unblocked = messages.filter(message => message.type === 'TASK_UNBLOCKED')
    expect(unblocked).toHaveLength(2)
    expect(unblocked.map(message => message.payload.blockReason).sort()).toEqual(['deploy_failed', 'subtask_terminal_failure'])
    expect(fake.calls.some(call => /INSERT INTO task_runtime_facts/.test(call.sql))).toBe(false)
  })

  it('bug 1047: TASK_UNBLOCKED carrega o motivo original do bloqueio (retomada não pode cair no noop)', async () => {
    const fake = fakePool({
      blockersResolved: 1,
      counts: { total: 5, finais: 0 },
      blocks: [{ id: 3456, subtarefa_id: 1441, block_reason: 'subtask_terminal_failure' }],
    })

    await new ExternalResolutionHandler(fake.pool as never).handle({
      taskId: 'task-p2-1047',
      motivo: 'causa raiz corrigida (lock órfão)',
      resolvedBy: 'alexandre-via-gerente-agentes',
      blockIds: [3456],
    })

    const unblocked = fake.outboxMessages().find(message => message.type === 'TASK_UNBLOCKED')
    expect(unblocked).toBeDefined()
    expect(unblocked!.payload.blockReason).toBe('subtask_terminal_failure')
    expect(unblocked!.payload.blockId).toBe(3456)
    expect(unblocked!.payload.databaseTaskId).toBe(820)
    expect(String(unblocked!.payload.verdictOrigin)).toBe('external_resolution:alexandre-via-gerente-agentes')
  })

  it('chamada repetida com blockIds explícitos reemite a retomada mesmo com bloqueio já resolvido (idempotente)', async () => {
    const fake = fakePool({
      blockersResolved: 0, // UPDATE não conta: já estava resolvido
      counts: { total: 5, finais: 0 },
      blocks: [{ id: 3456, subtarefa_id: 1441, block_reason: 'subtask_terminal_failure' }],
    })

    const result = await new ExternalResolutionHandler(fake.pool as never).handle({
      taskId: 'task-p2-1047', motivo: 'retomada', resolvedBy: 'teste', blockIds: [3456],
    })

    expect(result.blockersResolved).toBe(0)
    const unblocked = fake.outboxMessages().filter(message => message.type === 'TASK_UNBLOCKED')
    expect(unblocked).toHaveLength(1)
    expect(unblocked[0]!.payload.blockReason).toBe('subtask_terminal_failure')
  })

  it('bloqueios duplicados do mesmo motivo geram uma única mensagem de retomada', async () => {
    const fake = fakePool({
      blockersResolved: 2,
      counts: { total: 5, finais: 0 },
      blocks: [
        { id: 3500, subtarefa_id: 1500, block_reason: 'subtask_terminal_failure' },
        { id: 3501, subtarefa_id: 1501, block_reason: 'subtask_terminal_failure' },
      ],
    })

    await new ExternalResolutionHandler(fake.pool as never).handle({
      taskId: 'task-p2-829', motivo: 'motivo único', resolvedBy: 'teste',
    })

    const unblocked = fake.outboxMessages().filter(message => message.type === 'TASK_UNBLOCKED')
    expect(unblocked).toHaveLength(1)
    expect(unblocked[0]!.payload.blockId).toBe(3500)
  })

  it('reabre a subtarefa bloqueada quando resolve falha de baseline', async () => {
    const fake = fakePool({
      blockersResolved: 0,
      counts: { total: 4, finais: 0 },
      blocks: [{ id: 3370, subtarefa_id: 1394, block_reason: 'baseline_preflight_failed' }],
    })

    const result = await new ExternalResolutionHandler(fake.pool as never).handle({
      taskId: 'task-p2-829',
      motivo: 'baseline corrigido',
      resolvedBy: 'monitor',
      blockIds: [3370],
    })

    expect(result.requeued).toBe(true)
    const reopen = fake.calls.find(call => /UPDATE subtarefas[\s\S]*status = 'pending'/.test(call.sql))
    expect(reopen).toBeDefined()
    expect(reopen?.params).toEqual([820, 1394])
    expect(fake.outboxMessages().map(message => message.type)).toContain('TASK_READY_FOR_PROGRAMMING')
  })

  it('marca a subtarefa informada como verified de forma idempotente', async () => {
    const fake = fakePool({ subtaskUpdateAffected: 0, subtaskExists: true, counts: { total: 1, finais: 1 } })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-820', motivo: 'ok', resolvedBy: 'teste', subtaskId: 1050,
    })

    expect(result.subtaskVerified).toBe(false) // já estava finalizada
    expect(result.completed).toBe(true)
  })

  it('rejeita subtarefa que não pertence à tarefa', async () => {
    const fake = fakePool({ subtaskUpdateAffected: 0, subtaskExists: false })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    await expect(handler.handle({
      taskId: 'task-p2-820', motivo: 'ok', resolvedBy: 'teste', subtaskId: 999999,
    })).rejects.toMatchObject({ code: 'subtask_not_found' })
    expect(fake.connection.rollback).toHaveBeenCalled()
  })

  it('sem subtarefas (total=0) retoma a análise em vez de disparar programação', async () => {
    const fake = fakePool({ blockersResolved: 1, counts: { total: 0, finais: 0 } })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-899', motivo: 'analista não gerou plano', resolvedBy: 'teste',
    })

    expect(result.completed).toBe(false)
    expect(result.requeued).toBe(true)
    const messages = fake.outboxMessages()
    const types = messages.map(message => message.type)
    expect(types).toContain('TASK_RESUME_REQUESTED')
    expect(types).not.toContain('TASK_READY_FOR_PROGRAMMING')
    const resume = messages.find(message => message.type === 'TASK_RESUME_REQUESTED')
    expect(resume?.payload.resumeAnalysis).toBe(true)
    expect(resume?.payload.reason).toBe('external_resolution')
  })

  it('retorna not_found para tarefa inexistente', async () => {
    const fake = fakePool({ task: null })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    await expect(handler.handle({
      taskId: 'task- fantasma', motivo: 'ok', resolvedBy: 'teste',
    })).rejects.toBeInstanceOf(ExternalResolutionError)
    await expect(handler.handle({ taskId: 'x', motivo: 'ok', resolvedBy: 'teste' })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('exige motivo e resolvedBy', async () => {
    const fake = fakePool()
    const handler = new ExternalResolutionHandler(fake.pool as never)

    await expect(handler.handle({ taskId: 'task-p2-820', motivo: '', resolvedBy: 'teste' }))
      .rejects.toMatchObject({ code: 'invalid_input' })
    await expect(handler.handle({ taskId: 'task-p2-820', motivo: 'ok', resolvedBy: '' }))
      .rejects.toMatchObject({ code: 'invalid_input' })
  })

  // === Tarefa 972: retry governado de request failed ===

  it('972: reativa request failed para pending com requestDeploy=true e enfileira dispatch', async () => {
    const fake = fakePool({
      counts: { total: 3, finais: 3 },
      failedRequest: {
        id: 42,
        repo_path: '/home/alexandre/codigofonte/biblioteca-global',
        base_branch: 'main',
        requested_commit: 'abc123def456',
      },
      hasTombstone: false,
    })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-966',
      motivo: 'Conflito resolvido manualmente pelo Monitor',
      resolvedBy: 'monitor',
      requestDeploy: true,
    })

    expect(result.ok).toBe(true)
    expect(result.completed).toBe(true)
    expect(result.deployRequested).toBe(true)
    expect(result.failedRequestReactivated).toBe(true)

    // Verificar UPDATE do deploy_request para pending
    const updateCall = fake.calls.find(call => /UPDATE deploy_requests[\s\S]*SET status = 'pending'/.test(call.sql))
    expect(updateCall).toBeDefined()
    expect(updateCall?.sql).toContain("last_error = NULL")
    expect(updateCall?.sql).toContain("finished_at = NULL")
    expect(updateCall?.params[0]).toBe(42)

    // Verificar dispatch enfileirado (não DEPLOY_REQUESTED, mas DEPLOY_BATCH_DISPATCH_REQUESTED)
    const messages = fake.outboxMessages()
    const types = messages.map(m => m.type)
    expect(types).toContain('DEPLOY_BATCH_DISPATCH_REQUESTED')
    expect(types).not.toContain('DEPLOY_REQUESTED') // não emite novo DEPLOY_REQUESTED

    const dispatch = messages.find(m => m.type === 'DEPLOY_BATCH_DISPATCH_REQUESTED')
    expect(dispatch?.payload.reason).toBe('external_resolution_retry')
    expect(dispatch?.payload.reactivatedFromFailed).toBe(true)
    expect(dispatch?.payload.repository).toBe('/home/alexandre/codigofonte/biblioteca-global')
    expect(dispatch?.payload.baseBranch).toBe('main')
    expect(dispatch?.payload.expectedCommit).toBe('abc123def456')

    // Auditoria inclui failedRequestReactivated
    const auditCall = fake.calls.find(call => /INSERT INTO tarefa_eventos/.test(call.sql))
    const auditPayload = JSON.parse(String(auditCall?.params[3]))
    expect(auditPayload.failedRequestReactivated).toBe(true)

    expect(fake.connection.commit).toHaveBeenCalled()
  })

  // === Incidente task-p2-1056: fast-forward do requested_commit obsoleto na reativação ===

  it('1056: reativação faz fast-forward do requested_commit obsoleto para o HEAD da integração', async () => {
    const fake = fakePool({
      task: { id: 1056, external_id: 'task-p2-1056', tipo: 'desenvolvimento' },
      counts: { total: 6, finais: 6 },
      failedRequest: {
        id: 387,
        repo_path: '/home/alexandre/codigofonte/biblioteca-global',
        base_branch: 'base-desenvolvimento',
        requested_commit: 'abc1234',
      },
      hasTombstone: false,
    })
    const gitCalls: Array<{ args: string[]; cwd: string }> = []
    const git = vi.fn(async (args: string[]) => {
      gitCalls.push({ args, cwd: '' })
      if (args[0] === 'rev-parse') return { ok: true, stdout: 'fff999aaa\n' }
      if (args[0] === 'merge-base') return { ok: true, stdout: '' }
      return { ok: false, stdout: '' }
    })
    const handler = new ExternalResolutionHandler(fake.pool as never, git as never)

    const result = await handler.handle({
      taskId: 'task-p2-1056',
      motivo: 'Correção commitada na branch de integração pelo Monitor',
      resolvedBy: 'monitor',
      requestDeploy: true,
    })

    expect(result.ok).toBe(true)
    expect(result.failedRequestReactivated).toBe(true)

    // Git consultado: HEAD da branch de integração + ancestralidade
    expect(gitCalls[0]!.args).toEqual(['rev-parse', '--verify', 'motor-v3-work/integration-task-p2-1056^{commit}'])
    expect(gitCalls[1]!.args).toEqual(['merge-base', '--is-ancestor', 'abc1234', 'fff999aaa'])

    // UPDATE do requested_commit na mesma transação (pedido já reativado para pending)
    const refreshCall = fake.calls.find(call => /SET requested_commit=\?/.test(call.sql))
    expect(refreshCall).toBeDefined()
    expect(refreshCall!.params).toEqual(['fff999aaa', 1056, 'abc1234'])

    // Dispatch usa o commit NOVO — sem isso o gate recompõe a cadeia obsoleta e reprova em loop
    const dispatch = fake.outboxMessages().find(m => m.type === 'DEPLOY_BATCH_DISPATCH_REQUESTED')
    expect(dispatch?.payload.expectedCommit).toBe('fff999aaa')

    // Auditoria registra o refresh
    const auditCall = fake.calls.find(call => /INSERT INTO tarefa_eventos/.test(call.sql))
    const auditPayload = JSON.parse(String(auditCall?.params[3]))
    expect(auditPayload.requestedCommitRefresh).toEqual({ from: 'abc1234', to: 'fff999aaa' })
  })

  it('1056: branch divergente (não-ancestral) mantém o requested_commit gravado', async () => {
    const fake = fakePool({
      task: { id: 1056, external_id: 'task-p2-1056', tipo: 'desenvolvimento' },
      counts: { total: 6, finais: 6 },
      failedRequest: {
        id: 387,
        repo_path: '/home/alexandre/codigofonte/biblioteca-global',
        base_branch: 'base-desenvolvimento',
        requested_commit: 'abc1234',
      },
      hasTombstone: false,
    })
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse') return { ok: true, stdout: 'div555ergent\n' }
      if (args[0] === 'merge-base') return { ok: false, stdout: '' } // não-ancestral
      return { ok: false, stdout: '' }
    })
    const handler = new ExternalResolutionHandler(fake.pool as never, git as never)

    const result = await handler.handle({
      taskId: 'task-p2-1056',
      motivo: 'Retomada com branch de integração rebaseada',
      resolvedBy: 'monitor',
      requestDeploy: true,
    })

    expect(result.ok).toBe(true)
    expect(result.failedRequestReactivated).toBe(true)

    // Sem UPDATE do requested_commit
    expect(fake.calls.some(call => /SET requested_commit=\?/.test(call.sql))).toBe(false)

    // Dispatch preserva o commit gravado (conflito de composição segue o fluxo deploy_member_conflict)
    const dispatch = fake.outboxMessages().find(m => m.type === 'DEPLOY_BATCH_DISPATCH_REQUESTED')
    expect(dispatch?.payload.expectedCommit).toBe('abc1234')

    const auditCall = fake.calls.find(call => /INSERT INTO tarefa_eventos/.test(call.sql))
    const auditPayload = JSON.parse(String(auditCall?.params[3]))
    expect(auditPayload.requestedCommitRefresh).toBeNull()
  })

  it('972: NÃO reativa request quando existe tombstone administrativo (cancelled)', async () => {
    const fake = fakePool({
      counts: { total: 2, finais: 2 },
      failedRequest: {
        id: 50,
        repo_path: '/repo',
        base_branch: 'main',
        requested_commit: 'xyz789',
      },
      hasTombstone: true, // Adjudicação administrativa existe
    })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-955',
      motivo: 'Tentativa de retry sobre adjudicação',
      resolvedBy: 'monitor',
      requestDeploy: true,
    })

    expect(result.ok).toBe(true)
    expect(result.completed).toBe(true)
    // Tombstone preservado — nem reativação nem dispatch
    expect(result.failedRequestReactivated).toBe(false)
    expect(result.deployRequested).toBe(false)

    // Nenhum UPDATE deploy_requests para pending
    const updateCall = fake.calls.find(call => /UPDATE deploy_requests[\s\S]*SET status = 'pending'/.test(call.sql))
    expect(updateCall).toBeUndefined()

    // Nenhum dispatch enfileirado
    const messages = fake.outboxMessages()
    const types = messages.map(m => m.type)
    expect(types).not.toContain('DEPLOY_BATCH_DISPATCH_REQUESTED')
    expect(types).not.toContain('DEPLOY_REQUESTED')
  })

  it('972: sem request failed e sem tombstone, emite DEPLOY_REQUESTED normalmente', async () => {
    const fake = fakePool({
      counts: { total: 2, finais: 2 },
      failedRequest: null, // nenhum request failed
      hasTombstone: false,
    })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-820',
      motivo: 'Deploy explícito',
      resolvedBy: 'monitor',
      requestDeploy: true,
    })

    expect(result.ok).toBe(true)
    expect(result.deployRequested).toBe(true)
    expect(result.failedRequestReactivated).toBe(false)

    const messages = fake.outboxMessages()
    const types = messages.map(m => m.type)
    expect(types).toContain('DEPLOY_REQUESTED') // caminho normal
    expect(types).not.toContain('DEPLOY_BATCH_DISPATCH_REQUESTED')
  })

  it('972: sem requestDeploy mantém semântica de cancelamento e tombstone', async () => {
    const fake = fakePool({
      counts: { total: 2, finais: 2 },
      failedRequest: {
        id: 60,
        repo_path: '/repo',
        base_branch: 'main',
        requested_commit: 'aaa111',
      },
      hasTombstone: false,
    })
    const handler = new ExternalResolutionHandler(fake.pool as never)

    const result = await handler.handle({
      taskId: 'task-p2-820',
      motivo: 'Conclusão sem deploy',
      resolvedBy: 'monitor',
      // requestDeploy ausente
    })

    expect(result.ok).toBe(true)
    expect(result.deployRequested).toBe(false)
    expect(result.failedRequestReactivated).toBe(false)

    // cancelUnstartedDeployRequests deve ser chamado (UPDATE deploy_requests ... cancelled)
    const cancelCall = fake.calls.find(call => /UPDATE deploy_requests dr/.test(call.sql))
    expect(cancelCall).toBeDefined()
    expect(cancelCall?.sql).toContain("dr.status='cancelled'")

    // Tombstone criado
    const tombstoneCall = fake.calls.find(call => /INSERT INTO deploy_requests[\s\S]*'cancelled'/.test(call.sql))
    expect(tombstoneCall).toBeDefined()
  })

  it('972: rollback em falha de atualização do deploy_request', async () => {
    const fake = fakePool({
      counts: { total: 2, finais: 2 },
      failedRequest: {
        id: 70,
        repo_path: '/repo',
        base_branch: 'main',
        requested_commit: 'bbb222',
      },
      hasTombstone: false,
    })
    // Simular falha no UPDATE deploy_requests
    const originalQuery = fake.connection.query.getMockImplementation()
    fake.connection.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (/UPDATE deploy_requests[\s\S]*SET status = 'pending'/.test(sql)) {
        throw new Error('DB connection lost')
      }
      return originalQuery!(sql, params)
    })

    const handler = new ExternalResolutionHandler(fake.pool as never)

    await expect(handler.handle({
      taskId: 'task-p2-820',
      motivo: 'Retry com falha de DB',
      resolvedBy: 'monitor',
      requestDeploy: true,
    })).rejects.toThrow('DB connection lost')

    expect(fake.connection.rollback).toHaveBeenCalled()
    expect(fake.connection.commit).not.toHaveBeenCalled()
  })
})
