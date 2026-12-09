// @vitest-environment node
// Gate de capacidade pré-start da escalada (task-p2-1240, paridade
// claim/escalada — specs/politica-capacidade-provider.md). Cobre a camada de
// persistência da decisão: `selected` grava lease + subtarefas.provider +
// auditoria ANTES do retorno (zero janela entre contar e usar); `provider_limit`
// não escreve nada (rollback) e devolve hold; `unresolved_provider` espelha o
// claim (bloqueio durável + pending + lease removido com wake na MESMA
// transação); o park do consumidor persiste wait `provider_limit` e libera a
// cota. Harness mock-router (precedente: provider-chain-capacity-policy.test.ts)
// — sem MySQL real.
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { RealtimeMutationBoundary } from '../src/realtime/RealtimeMutationBoundary.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const source: QueueMessage = {
  messageId: 'dev-esc-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-esc-1',
  executionId: 'exec-esc-1', payload: { subtaskId: 501, reservedModel: 'vllm/qwen4', reservedProvider: 'vllm' },
  timestamp: new Date().toISOString(), attempt: 1,
}

type Route = { match: string[]; params?: (p: unknown[]) => boolean; result: () => unknown }

function router(routes: Route[], fallback: () => unknown = () => [{}]) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const fn = vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    const normalized = String(sql).replace(/\s+/g, ' ').trim()
    calls.push({ sql: normalized, params: params ?? [] })
    for (const route of routes) {
      if (route.match.every(fragment => normalized.includes(fragment))) {
        if (route.params && !route.params(params ?? [])) continue
        return route.result()
      }
    }
    return fallback()
  })
  return { fn, calls }
}

function findCall(calls: Array<{ sql: string; params: unknown[] }>, ...fragments: string[]) {
  return calls.find(q => fragments.every(fragment => q.sql.includes(fragment)))
}

function providerQuotaRoutes(opts: { saturatedProvider?: string; limit?: number }): Route[] {
  return [
    {
      match: ['FROM motor_provider_limits'],
      params: p => opts.saturatedProvider !== undefined && String(p[0] ?? '') === opts.saturatedProvider,
      result: () => [[{
        limite_execucao_total: opts.limit ?? 1,
        limite_analises: null,
        limite_desenvolvimento: opts.limit ?? 1,
      }]],
    },
    { match: ['FROM motor_provider_limits'], result: () => [[]] },
    {
      match: ['AS analysis_count'],
      params: p => opts.saturatedProvider !== undefined && String(p[0] ?? '') === opts.saturatedProvider,
      result: () => [[{ analysis_count: 0, development_count: opts.limit ?? 1, monitor_count: 0 }]],
    },
    { match: ['AS analysis_count'], result: () => [[{ analysis_count: 0, development_count: 0, monitor_count: 0 }]] },
  ]
}

function decideTest(input: {
  chainRows: Array<Record<string, unknown>>
  saturatedProvider?: string
}) {
  const order: string[] = []
  const routes: Route[] = [
    {
      match: ['AS in_cooldown'],
      result: () => { order.push('chain'); return [input.chainRows] },
    },
    {
      match: ['UPDATE motor_active_executions'],
      result: () => { order.push('lease-update'); return [{ affectedRows: 1 }] },
    },
    {
      match: ['UPDATE subtarefas', 'SET provider = ?'],
      result: () => { order.push('subtask-provider'); return [{ affectedRows: 1 }] },
    },
    {
      match: ['UPDATE subtarefas', "SET status = 'pending'"],
      result: () => { order.push('subtask-pending'); return [{ affectedRows: 1 }] },
    },
    {
      match: ['DELETE FROM motor_active_executions'],
      result: () => { order.push('lease-delete'); return [{ affectedRows: 1 }] },
    },
    { match: ['INSERT INTO bloqueios'], result: () => { order.push('block-insert'); return [{ affectedRows: 1 }] } },
    { match: ['SELECT id FROM bloqueios'], result: () => [[{ id: 91 }]] },
    { match: ['SELECT q.tarefa_id', 'FROM motor_execution_wait_queue q'], result: () => [[]] },
    ...providerQuotaRoutes({ saturatedProvider: input.saturatedProvider }),
  ]
  const { fn, calls } = router(routes)
  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined).mockImplementation(async () => { order.push('commit') }),
    rollback: vi.fn().mockResolvedValue(undefined).mockImplementation(async () => { order.push('rollback') }),
    release: vi.fn(),
    query: fn,
  }
  const pool = { query: fn, getConnection: vi.fn().mockResolvedValue(connection) } as never
  const repo = new MySqlDevelopmentExecutionRepository(pool)
  return { repo, connection, calls, order }
}

const decideInput = {
  databaseTaskId: 77,
  taskId: 'task-esc-1',
  subtaskId: 501,
  executionId: 'exec-esc-1',
  projectSlug: 'proj-x',
  countedProvider: 'vllm',
  source,
}

describe('decideEscalationCapacity (gate pré-start da escalada, task-p2-1240)', () => {
  it('selected com troca efetiva: lease + subtarefas.provider gravados ANTES do commit (zero janela)', async () => {
    const { repo, connection, calls, order } = decideTest({
      chainRows: [{ model: 'alibaba/qwen-ali', provider: 'alibaba', in_cooldown: 0 }],
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const decision = await repo.decideEscalationCapacity({
      ...decideInput, candidate: 'alibaba/qwen-ali', subChain: ['alibaba/qwen-ali'],
    })

    expect(decision).toEqual({ kind: 'selected', model: 'alibaba/qwen-ali', provider: 'alibaba' })
    expect(order.indexOf('lease-update')).toBeGreaterThan(-1)
    expect(order.indexOf('subtask-provider')).toBeGreaterThan(-1)
    // Os dois UPDATEs acontecem DENTRO da transação, antes do commit — o
    // WorkerLauncher só abre sessão após o retorno (gate → updates → start).
    expect(order.indexOf('lease-update')).toBeLessThan(order.indexOf('commit'))
    expect(order.indexOf('subtask-provider')).toBeLessThan(order.indexOf('commit'))
    expect(connection.rollback).not.toHaveBeenCalled()
    const leaseUpdate = findCall(calls, 'UPDATE motor_active_executions')
    expect(leaseUpdate?.params).toEqual(['alibaba/qwen-ali', 'alibaba', 'exec-esc-1'])
    const subtaskUpdate = findCall(calls, 'UPDATE subtarefas', 'SET provider = ?')
    expect(subtaskUpdate?.params).toEqual(['alibaba', 501])
    // Auditoria provider_model_mismatch: reservado × efetivo, JSON estruturado.
    const audit = warnSpy.mock.calls
      .map(([arg]) => { try { return JSON.parse(String(arg)) } catch { return null } })
      .find(entry => entry?.event === 'provider_model_mismatch')
    expect(audit).toMatchObject({
      phase: 'development', taskId: 'task-esc-1', subtaskId: 501, executionId: 'exec-esc-1',
      reservedProvider: 'vllm', effectiveProvider: 'alibaba', effectiveModel: 'alibaba/qwen-ali',
    })
    warnSpy.mockRestore()
  })

  it('provider_limit: rollback sem escrever nada; hold devolvido com provider e limite', async () => {
    const { repo, connection, calls, order } = decideTest({
      chainRows: [{ model: 'openai/gpt-esc', provider: 'openai', in_cooldown: 0 }],
      saturatedProvider: 'openai',
    })

    const decision = await repo.decideEscalationCapacity({
      ...decideInput, candidate: 'openai/gpt-esc', subChain: ['openai/gpt-esc'],
    })

    expect(decision).toEqual({ kind: 'provider_hold', provider: 'openai', limitValue: 1 })
    expect(order).toEqual(['chain', 'rollback'])
    expect(findCall(calls, 'UPDATE motor_active_executions')).toBeUndefined()
    expect(findCall(calls, 'UPDATE subtarefas')).toBeUndefined()
    expect(connection.commit).not.toHaveBeenCalled()
  })

  it('unresolved_provider: bloqueio durável + pending + lease removido na MESMA transação, commit', async () => {
    const { repo, connection, calls, order } = decideTest({
      chainRows: [{ model: 'sem-provider-legivel', provider: null, in_cooldown: 0 }],
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const decision = await repo.decideEscalationCapacity({
      ...decideInput, candidate: 'sem-provider-legivel', subChain: ['sem-provider-legivel'],
    })

    expect(decision).toEqual({ kind: 'unresolved_hold' })
    expect(order).toEqual(['chain', 'block-insert', 'subtask-pending', 'lease-delete', 'commit'])
    expect(connection.rollback).not.toHaveBeenCalled()
    const blockInsert = findCall(calls, 'INSERT INTO bloqueios')
    expect(String(blockInsert?.params[1] ?? '')).toContain('provider_config_unresolved')
    const pending = findCall(calls, 'UPDATE subtarefas', "SET status = 'pending'")
    // provider=NULL desocupa a cota antiga junto com o bloqueio.
    expect(pending?.sql).toContain('provider = NULL')
    const unresolvedAudit = warnSpy.mock.calls
      .map(([arg]) => { try { return JSON.parse(String(arg)) } catch { return null } })
      .find(entry => entry?.event === 'provider_config_unresolved')
    expect(unresolvedAudit).toMatchObject({ phase: 'development', subtaskId: 501 })
    warnSpy.mockRestore()
  })

  it('pares fora da configuração (sem entrada avaliável) → defer_chain sem escrita', async () => {
    const { repo, calls, order } = decideTest({ chainRows: [] })
    const decision = await repo.decideEscalationCapacity({
      ...decideInput, candidate: 'modelo-removido', subChain: ['modelo-removido'],
    })
    expect(decision).toEqual({ kind: 'defer_chain' })
    expect(order).toEqual(['chain', 'rollback'])
    expect(findCall(calls, 'UPDATE motor_active_executions')).toBeUndefined()
  })
})

describe('parkSubtaskForProviderCapacityWait (devolução à fila com wait provider_limit)', () => {
  function parkTest(input: { activeSessions: number; subtaskRunning: boolean }) {
    const order: string[] = []
    const routes: Route[] = [
      {
        match: ['FROM tarefas t', 'FOR UPDATE'],
        result: () => { order.push('task-lock'); return [[{ id: 77, external_id: 'task-esc-1', projeto_id: 5, tipo: 'desenvolvimento' }]] },
      },
      {
        match: ['COUNT(*) AS total', 'FROM motor_agent_sessions'],
        result: () => [[{ total: input.activeSessions }]],
      },
      {
        match: ['UPDATE subtarefas', "SET status = 'pending'"],
        result: () => {
          order.push('subtask-pending')
          return [input.subtaskRunning ? { affectedRows: 1 } : { affectedRows: 0 }]
        },
      },
      {
        match: ['INSERT INTO motor_execution_wait_queue'],
        result: () => { order.push('wait-insert'); return [{ affectedRows: 1, insertId: 900 }] },
      },
      {
        match: ['DELETE FROM motor_active_executions'],
        result: () => { order.push('lease-delete'); return [{ affectedRows: 1 }] },
      },
      { match: ['SELECT q.tarefa_id', 'FROM motor_execution_wait_queue q'], result: () => [[]] },
    ]
    const { fn, calls } = router(routes)
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined).mockImplementation(async () => { order.push('commit') }),
      rollback: vi.fn().mockResolvedValue(undefined).mockImplementation(async () => { order.push('rollback') }),
      release: vi.fn(),
      query: fn,
    }
    const pool = { query: fn, getConnection: vi.fn().mockResolvedValue(connection) } as never
    const repo = new MySqlDevelopmentExecutionRepository(pool)
    return { repo, connection, calls, order }
  }

  const context = { subtaskId: 501, databaseTaskId: 77 } as never

  it('persiste wait provider_limit + pending + DELETE do lease numa só transação e retorna true', async () => {
    const appendSpy = vi.spyOn(RealtimeMutationBoundary.prototype, 'append').mockResolvedValue([] as never)
    const { repo, order, calls } = parkTest({ activeSessions: 0, subtaskRunning: true })

    const parked = await repo.parkSubtaskForProviderCapacityWait(context, source, 'openai', 1)

    expect(parked).toBe(true)
    expect(order).toEqual(['task-lock', 'subtask-pending', 'wait-insert', 'lease-delete', 'commit'])
    const wait = findCall(calls, 'INSERT INTO motor_execution_wait_queue')
    expect(wait).toBeDefined()
    // A espera durável vive em task_runtime_facts (reason/provider/limite):
    // é ela que o reconciler level-triggered reavalia na retomada.
    const facts = findCall(calls, 'UPDATE task_runtime_facts', 'capacity_wait_reason_code')
    expect(facts?.params.map(String)).toContain('provider_limit')
    expect(facts?.params.map(String)).toContain('openai')
    const pending = findCall(calls, 'UPDATE subtarefas', "SET status = 'pending'")
    expect(pending?.sql).toContain('provider = NULL')
    expect(appendSpy).toHaveBeenCalledWith(
      expect.anything(), 77, expect.anything(),
      expect.objectContaining({ type: 'subtask.status.changed', subtaskId: 501, subtaskStatus: 'pending' }),
    )
    appendSpy.mockRestore()
  })

  it('não parka com sessão DEV ativa (corrida protegida) — rollback, false', async () => {
    const { repo, connection, order } = parkTest({ activeSessions: 1, subtaskRunning: true })
    const parked = await repo.parkSubtaskForProviderCapacityWait(context, source, 'openai', 1)
    expect(parked).toBe(false)
    expect(order).toEqual(['task-lock', 'rollback'])
    expect(connection.commit).not.toHaveBeenCalled()
  })

  it('idempotente: subtarefa já fora de running → false sem wait publicado', async () => {
    const { repo, calls, order } = parkTest({ activeSessions: 0, subtaskRunning: false })
    const parked = await repo.parkSubtaskForProviderCapacityWait(context, source, 'openai', 1)
    expect(parked).toBe(false)
    expect(order).toEqual(['task-lock', 'subtask-pending', 'rollback'])
    expect(findCall(calls, 'INSERT INTO motor_execution_wait_queue')).toBeUndefined()
  })
})
