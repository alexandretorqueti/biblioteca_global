// @vitest-environment node
// Regressão da política global→min(global,provider)→troca de provider por
// `ordem` (specs/politica-capacidade-provider.md). Casos da spec:
//  (a) cadeia com par1 saturado → dispatch no par2 (provider efetivo gravado);
//  (b) provider não derivável com modelo habilitado → bloqueio durável, sem dispatch;
//  (c) lease DEV e de análise gravam o provider efetivo em motor_active_executions.
// Extra: o OrphanCapacityQueueReconciler reavalia waiters provider_limit contra
// a cadeia inteira (par1 saturado + par2 livre → acorda).
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/MySqlTaskCoordinatorRepository.js'
import { OrphanCapacityQueueReconciler } from '../src/execution/OrphanCapacityQueueReconciler.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const source: QueueMessage = {
  messageId: 'ready-chain-1', type: 'TASK_READY_FOR_PROGRAMMING', taskId: 'task-p1-100',
  executionId: 'exec-chain-1', payload: {}, timestamp: new Date().toISOString(), attempt: 1,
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

// Cota por provider avaliada em `motor_provider_limits` (LOCK) + contagens.
// openai: limite total 1 com 1 desenvolvimento ativo → saturado.
// vllm: sem linha de limite → sempre com capacidade.
function providerQuotaRoutes(): Route[] {
  return [
    {
      match: ['FROM motor_provider_limits'],
      params: p => String(p[0] ?? '') === 'openai',
      result: () => [[{ limite_execucao_total: 1, limite_analises: null, limite_desenvolvimento: null }]],
    },
    { match: ['FROM motor_provider_limits'], result: () => [[]] },
    {
      match: ['AS analysis_count'],
      params: p => String(p[0] ?? '') === 'openai',
      result: () => [[{ analysis_count: 0, development_count: 1, monitor_count: 0 }]],
    },
    {
      match: ['AS analysis_count'],
      result: () => [[{ analysis_count: 0, development_count: 0, monitor_count: 0 }]],
    },
  ]
}

function reservePool(modelChain: Array<Record<string, unknown>>, extraRoutes: Route[] = []) {
  const routes: Route[] = [
    ...extraRoutes,
    { match: ['FROM tarefas t', 'FOR UPDATE'], result: () => [[{ id: 100, external_id: 'task-p1-100', projeto_id: 1, tipo: 'desenvolvimento' }]] },
    { match: ['COUNT(*) AS total', 'SUM(status IN'], result: () => [[{ total: 0, finais: null }]] },
    { match: ['FROM motor_configuracoes', 'FOR UPDATE'], result: () => [[
      { chave: 'motor.max_workers', limite: 4 },
      { chave: 'motor.max_workers_per_project', limite: 2 },
    ]] },
    { match: ['AS in_cooldown'], result: () => [modelChain] },
    { match: ['AS enabled_total'], result: () => [[{ enabled_total: modelChain.length, available_total: modelChain.length }]] },
    { match: ['COUNT(*) AS total', "'running', 'delivered', 'verifying'"], result: () => [[{ total: 0 }]] },
    { match: ['FROM subtarefas s', "s.status = 'pending'"], result: () => [[{ id: 501, seq: 1, titulo: 'Sub', scope: 'E' }]] },
    { match: ['UPDATE subtarefas', "SET status = 'running'"], result: () => [{ affectedRows: 1 }] },
    { match: ['INSERT INTO motor_outbox'], result: () => [{ affectedRows: 1 }] },
    ...providerQuotaRoutes(),
  ]
  const { fn, calls } = router(routes)
  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: fn,
  }
  return { pool: { query: fn, getConnection: vi.fn().mockResolvedValue(connection) } as any, calls, connection }
}

describe('política de cadeia — (a) troca de provider seguindo `ordem`', () => {
  it('dispatcha no par 2 (vllm) quando o provider do par 1 (openai) está saturado, gravando o provider efetivo na subtarefa', async () => {
    const { pool, calls } = reservePool([
      { model: 'openai/gpt-5.6-sol', provider: 'openai', in_cooldown: 0 },
      { model: 'qwen4-35b-a3b', provider: 'vllm', in_cooldown: 0 },
    ])
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', source)

    expect(result).toBeTruthy()
    if (!result || 'kind' in result) throw new Error('esperava ReservedSubtask')
    expect(result.subtaskId).toBe(501)
    // Claim grava o provider do par SELECIONADO (vllm), não o do primeiro par
    const claim = findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")
    expect(claim).toBeDefined()
    expect(claim!.params[0]).toBe('vllm')
    // Sem espera de capacidade: havia vaga na cadeia
    expect(findCall(calls, 'INSERT INTO motor_execution_wait_queue')).toBeUndefined()
    // A cota saturada foi de fato consultada antes da troca (nenhuma isenção)
    const openaiLimit = calls.find(q => q.sql.includes('FROM motor_provider_limits') && q.params[0] === 'openai')
    expect(openaiLimit).toBeDefined()
  })

  it('todos os pares saturados → espera provider_limit persistida no primeiro provedor avaliado', async () => {
    const { pool, calls } = reservePool([
      { model: 'openai/gpt-5.6-sol', provider: 'openai', in_cooldown: 0 },
      { model: 'openai/gpt-5.6-terra', provider: 'openai', in_cooldown: 0 },
    ])
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', source)

    expect(result).toEqual({ kind: 'capacity_waiting', reason: 'provider_limit' })
    expect(findCall(calls, 'INSERT INTO motor_execution_wait_queue')).toBeDefined()
    expect(findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")).toBeUndefined()
  })

  it('par em cooldown não bloqueia a troca: par1 em cooldown e par2 livre → dispatch no par2', async () => {
    const { pool, calls } = reservePool([
      { model: 'openai/gpt-5.6-sol', provider: 'openai', in_cooldown: 1 },
      { model: 'qwen4-35b-a3b', provider: 'vllm', in_cooldown: 0 },
    ])
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', source)

    if (!result || 'kind' in result) throw new Error('esperava ReservedSubtask')
    const claim = findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")
    expect(claim!.params[0]).toBe('vllm')
    // openai em cooldown nem é consultado (par não acionável agora)
    expect(calls.some(q => q.sql.includes('FROM motor_provider_limits') && q.params[0] === 'openai')).toBe(false)
  })
})

describe('política de cadeia — (b) provider não derivável → bloqueio durável', () => {
  it('modelo habilitado sem provider derivável: sem dispatch, bloqueios + TASK_BLOCKED no outbox, retorno null', async () => {
    const routes: Route[] = [
      { match: ['INSERT INTO bloqueios'], result: () => [{ affectedRows: 1, insertId: 777 }] },
      { match: ['SELECT id FROM bloqueios'], result: () => [[{ id: 777 }]] },
      { match: ['INSERT INTO tarefa_chats'], result: () => [{ affectedRows: 1, insertId: 91 }] },
    ]
    const { pool, calls } = reservePool([{ model: 'qwen4-35b-a3b', provider: null, in_cooldown: 0 }], routes)
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', source)

    // Sem isenção do gate e sem dispatch: a reserva é rejeitada
    expect(result).toBeNull()
    expect(findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")).toBeUndefined()
    expect(findCall(calls, 'INSERT INTO motor_execution_wait_queue')).toBeUndefined()
    // Bloqueio DURÁVEL na tarefa (subtarefa NULL), reason e comando da fase DEV
    const block = findCall(calls, 'INSERT INTO bloqueios')
    expect(block).toBeDefined()
    expect(block!.params).toContain('provider_config_unresolved')
    expect(block!.params).toContain('SUBTASK_EXECUTION_REQUESTED')
    expect(block!.sql).toContain('subtarefa_id')
    expect(block!.sql).toContain('NOT EXISTS')
    // TASK_BLOCKED para o Monitor-Resolvedor na MESMA transação
    const outbox = findCall(calls, 'INSERT INTO motor_outbox')
    expect(outbox).toBeDefined()
    expect(outbox!.params[1]).toBe('TASK_BLOCKED')
    // Alerta ao operador no chat da tarefa
    expect(findCall(calls, 'INSERT INTO tarefa_chats')).toBeDefined()
  })

  it('redelivery não duplica o bloqueio (INSERT idempotente por NOT EXISTS)', async () => {
    const routes: Route[] = [
      { match: ['INSERT INTO bloqueios'], result: () => [{ affectedRows: 0 }] },
    ]
    const { pool, calls } = reservePool([{ model: 'qwen4-35b-a3b', provider: null, in_cooldown: 0 }], routes)
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', source)

    expect(result).toBeNull()
    // Bloqueio já existente: nenhum TASK_BLOCKED/alerta de chat reemitido
    expect(findCall(calls, 'INSERT INTO motor_outbox')).toBeUndefined()
    expect(findCall(calls, 'INSERT INTO tarefa_chats')).toBeUndefined()
  })
})

describe('política de cadeia — (c) lease grava o provider efetivo', () => {
  it('lease DEV sem provider explícito deriva de subtarefas.provider (verdade do claim)', async () => {
    const { fn, calls } = router([
      { match: ['SELECT provider FROM subtarefas'], result: () => [[{ provider: 'vllm' }]] },
      { match: ['INSERT INTO motor_active_executions'], result: () => [{ affectedRows: 1 }] },
    ])
    const repo = new MySqlDevelopmentExecutionRepository({ query: fn } as any)

    await repo.registerDevelopmentLease({
      executionId: 'exec-sub-1', taskDatabaseId: 100, subtaskId: 501,
      ttlMs: 60_000, model: 'qwen4-35b-a3b', // modelo sem prefixo org/
    })

    const insert = findCall(calls, 'INSERT INTO motor_active_executions', 'provider')
    expect(insert).toBeDefined()
    expect(insert!.params).toContain('vllm')
  })

  it('lease DEV usa o provider do par selecionado quando informado', async () => {
    const { fn, calls } = router([
      { match: ['INSERT INTO motor_active_executions'], result: () => [{ affectedRows: 1 }] },
    ])
    const repo = new MySqlDevelopmentExecutionRepository({ query: fn } as any)

    await repo.registerDevelopmentLease({
      executionId: 'exec-sub-2', taskDatabaseId: 100, subtaskId: 501,
      ttlMs: 60_000, model: 'openai/gpt-5.6-sol', provider: 'openai',
    })

    const insert = findCall(calls, 'INSERT INTO motor_active_executions', 'provider')
    expect(insert!.params).toContain('openai')
  })

  it('lease de análise insere provider a partir de task_runtime_facts.provider', async () => {
    const { fn, calls } = router([
      { match: ['INSERT INTO motor_active_executions'], result: () => [{ affectedRows: 1 }] },
    ])
    const repo = new MySqlTaskCoordinatorRepository({ query: fn } as any)

    await repo.acquireAnalysisLease('task-p1-100', 'exec-analysis-1', 60_000)

    const insert = findCall(calls, 'INSERT INTO motor_active_executions')
    expect(insert).toBeDefined()
    expect(insert!.sql).toContain('provider')
    expect(insert!.sql).toContain('f.provider')
    // Block 3672 (07/12): `provider` sem qualificar no ON DUPLICATE colide com
    // `f.provider` do SELECT (ambos em "field list") → MySQL 1052 em runtime.
    // A atribuição precisa qualificar a tabela de destino; a forma antiga é
    // regressão proibida (prova real em analysis-lease-provider-mysql-regression.test.ts).
    expect(insert!.sql).toContain(
      'motor_active_executions.provider = COALESCE(VALUES(provider), motor_active_executions.provider)',
    )
    expect(insert!.sql).not.toMatch(/[\s(]provider = COALESCE/) // forma ambígua (block 3672)
  })
})

describe('política de cadeia — reconciliador reavalia waiter provider_limit na cadeia inteira', () => {
  it('waiter registrado em openai (saturado) acorda quando o par 2 da cadeia (vllm) tem capacidade', async () => {
    const waiterRow = {
      tarefa_id: 100, projeto_id: 1, requested_at: new Date(), status: 'waiting',
      task_external_id: 'task-p1-100', wait_since: new Date(), retry_at: null, alert_at: null,
      wait_phase: 'development', wait_provider: 'openai', reason_code: 'provider_limit',
    }
    const poolRoutes: Route[] = [
      { match: ['FROM motor_execution_wait_queue q', "'provider_limit', 'global_limit', 'project_limit'"], result: () => [[waiterRow]] },
      { match: ['FROM project_model_selection'], result: () => [[
        { model: 'openai/gpt-5.6-sol', provider: 'openai' },
        { model: 'qwen4-35b-a3b', provider: 'vllm' },
      ]] },
      { match: ['SET capacity_wait_retry_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE)'], result: () => [{ affectedRows: 1 }] },
    ]
    const connRoutes: Route[] = [
      { match: ['FROM tarefas t', 'FOR UPDATE'], result: () => [[{ id: 100, external_id: 'task-p1-100', paused_at: null, terminal_status: null }]] },
      { match: ['COUNT(*) AS total', 'FROM motor_outbox o'], result: () => [[{ total: 0 }]] },
      { match: ['INSERT INTO motor_outbox'], result: () => [{ affectedRows: 1 }] },
      { match: ['UPDATE motor_execution_wait_queue'], result: () => [{ affectedRows: 1 }] },
      { match: ['UPDATE task_runtime_facts'], result: () => [{ affectedRows: 1 }] },
      ...providerQuotaRoutes(),
    ]
    const { fn: poolQuery, calls } = router(poolRoutes)
    const { fn: connQuery } = router(connRoutes)
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: connQuery,
    }
    const pool = {
      query: poolQuery,
      getConnection: vi.fn().mockResolvedValue(connection),
    } as any
    const events = { record: vi.fn().mockResolvedValue(undefined) } as any
    const reconciler = new OrphanCapacityQueueReconciler(pool, { taskEvents: events })

    const summary = await (reconciler as unknown as {
      resumeCapacityLimitWaits(): Promise<{ resumed: number; alerts: number }>
    }).resumeCapacityLimitWaits()

    expect(summary.resumed).toBe(1)
    expect(summary.alerts).toBe(0)
    // Os dois provedores da cadeia são consultados: openai saturado → vllm
    const checked = connQuery.mock.calls
      .filter((c: unknown[]) => String(c[0]).includes('FROM motor_provider_limits'))
      .map((c: unknown[]) => String((c[1] as unknown[])?.[0] ?? ''))
    expect(checked).toContain('openai')
    expect(checked).toContain('vllm')
    // Requeue emitiu a retomada pela conexão transacional
    const requeue = connQuery.mock.calls.find((c: unknown[]) => String(c[0]).includes('INSERT INTO motor_outbox'))
    expect(requeue).toBeDefined()
  })
})

describe('propagação reserved→runner (par efetivo da reserva)', () => {
  it('claim no par 2 grava reservedModel/reservedProvider do par 2 no payload da mensagem', async () => {
    const { pool, calls } = reservePool([
      { model: 'openai/gpt-5.6-sol', provider: 'openai', in_cooldown: 0 },
      { model: 'qwen4-35b-a3b', provider: 'vllm', in_cooldown: 0 },
    ])
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', source)
    if (!result || 'kind' in result) throw new Error('esperava ReservedSubtask')

    const outbox = findCall(calls, 'INSERT INTO motor_outbox')
    expect(outbox).toBeDefined()
    const payloadParam = outbox!.params.find(
      p => typeof p === 'string' && p.startsWith('{') && p.includes('subtaskId'),
    )
    expect(typeof payloadParam).toBe('string')
    const payload = JSON.parse(String(payloadParam))
    // O runner deve começar pelo par cuja cota foi contada (vllm), não o par 1
    expect(payload.reservedModel).toBe('qwen4-35b-a3b')
    expect(payload.reservedProvider).toBe('vllm')
  })

  it('orderChainFromReserved: move o reservado para a cabeça, mantém ordem relativa e é estável', async () => {
    const { orderChainFromReserved } = await import('../src/execution/ProviderCapacity.js')
    const chain = ['a/m1', 'b/m2', 'c/m3']
    expect(orderChainFromReserved(chain, 'c/m3')).toEqual(['c/m3', 'a/m1', 'b/m2'])
    expect(orderChainFromReserved(chain, 'a/m1')).toEqual(chain)
    expect(orderChainFromReserved(chain, null)).toEqual(chain)
    expect(orderChainFromReserved(chain, 'inexistente')).toEqual(chain)
    expect(orderChainFromReserved([], 'c/m3')).toEqual([])
  })
})

// ── Avanço SEQUENCIAL (regressão 2026-12-07, subtarefa 1957) ─────────────
// `reserveNextSubtaskInTransaction` é chamado logo após uma subtarefa
// verified/no-code e precisa obedecer à MESMA política de cadeia do claim:
// sem gate, o motor despacha às cegas no par 1 (vllm saturado) e o runner
// colide com o limite — foi a violação observada em produção.
describe('avanço sequencial — gate de cadeia também na continuação de tarefa', () => {
  const verifiedSource: QueueMessage = {
    messageId: 'verified-1956', type: 'SUBTASK_VERIFIED', taskId: 'task-p1-100',
    executionId: 'exec-chain-0', payload: { subtaskId: 500 }, timestamp: new Date().toISOString(), attempt: 1,
  }

  function sequentialHarness(modelChain: Array<Record<string, unknown>>) {
    const routes: Route[] = [
      { match: ['FROM subtarefas', "status = 'pending'"], result: () => [[{ id: 501, seq: 2, titulo: 'Próxima', scope: 'E' }]] },
      { match: ['FROM tarefas WHERE id'], result: () => [[{ id: 100, external_id: 'task-p1-100', projeto_id: 1 }]] },
      { match: ['AS in_cooldown'], result: () => [modelChain] },
      { match: ['UPDATE subtarefas', "SET status = 'running'"], result: () => [{ affectedRows: 1 }] },
      { match: ['INSERT INTO motor_outbox'], result: () => [{ affectedRows: 1 }] },
      ...providerQuotaRoutes(),
    ]
    const { fn, calls } = router(routes)
    const connection = { query: fn } as any
    const repo = new MySqlDevelopmentExecutionRepository({ query: fn } as any)
    return { repo, connection, calls }
  }

  it('par 1 saturado → avança no par 2 gravando provider efetivo + reserved no payload', async () => {
    const { repo, connection, calls } = sequentialHarness([
      { model: 'openai/gpt-5.6-sol', provider: 'openai', in_cooldown: 0 },
      { model: 'qwen4-35b-a3b', provider: 'vllm', in_cooldown: 0 },
    ])
    const reserved = await (repo as any).reserveNextSubtaskInTransaction(connection, 100, 'task-p1-100', verifiedSource)
    expect(reserved).not.toBe('held')
    expect(reserved.subtaskId).toBe(501)
    const claim = findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")
    expect(claim!.params[0]).toBe('vllm')
    const outbox = findCall(calls, 'INSERT INTO motor_outbox')
    const blob = JSON.stringify(outbox!.params)
    expect(blob).toContain('reservedModel')
    expect(blob).toMatch(/reservedModel[^,]*qwen4-35b-a3b/)
    expect(blob).toMatch(/reservedProvider[^,]*vllm/)
  })

  it('todos os pares saturados → held: sem running, sem outbox, espera provider_limit persistida', async () => {
    const { repo, connection, calls } = sequentialHarness([
      { model: 'openai/gpt-5.6-sol', provider: 'openai', in_cooldown: 0 },
      { model: 'openai/gpt-5.6-terra', provider: 'openai', in_cooldown: 0 },
    ])
    const reserved = await (repo as any).reserveNextSubtaskInTransaction(connection, 100, 'task-p1-100', verifiedSource)
    expect(reserved).toBe('held')
    expect(findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")).toBeUndefined()
    expect(findCall(calls, 'INSERT INTO motor_outbox')).toBeUndefined()
    expect(findCall(calls, 'INSERT INTO motor_execution_wait_queue')).toBeDefined()
  })

  it('sem cadeia configurada (defer) → comportamento histórico: avança sem sobrescrever provider', async () => {
    const { repo, connection, calls } = sequentialHarness([])
    const reserved = await (repo as any).reserveNextSubtaskInTransaction(connection, 100, 'task-p1-100', verifiedSource)
    expect(reserved).not.toBe('held')
    expect(reserved.subtaskId).toBe(501)
    const claim = findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")
    // COALESCE(?, provider): null preserva o provider anterior da subtarefa
    expect(claim!.params[0]).toBeNull()
    expect(claim!.sql).toContain('COALESCE')
  })
})
