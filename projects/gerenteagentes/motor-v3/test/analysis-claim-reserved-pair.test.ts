// @vitest-environment node
// Par reservado da análise (task-p2-1239, subtarefa 2): o claim de análise
// persiste o PAR (provider+modelo) selecionado por `selectProviderChainPair`
// em `task_runtime_facts.provider`/`reserved_model` (migration 0122) no MESMO
// UPDATE condicional do claim, o TaskSnapshot expõe `reservedProvider`/
// `reservedModel`, o release limpa o modelo reservado e o lease de análise
// nasce semeado com o modelo reservado (sem regravidar o COALESCE qualificado
// do incidente 3672). Reproduz o cenário do incidente 08/12 ~11:40 (tarefas
// 1234-1237): gate reservava slots em providers diferentes mas o runner resolvia
// o modelo sozinho — o modelo reservado não chegava a lugar nenhum.
// Padrão de harness: router fake de `provider-chain-capacity-policy.test.ts`.
import { describe, expect, it, vi } from 'vitest'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/index.js'

type Route = { match: string[]; params?: (p: unknown[]) => boolean; result: () => unknown }

function router(routes: Route[], fallback: () => unknown = () => [[], []]) {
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

function lockedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 42, external_id: 'task-1', projeto_id: 7, funcionalidade_id: null,
    paused_at: null, auto_start: 1, setup_status: 'verified',
    analysis_started_at: null, analysis_execution_id: null,
    terminal_status: null, subtask_count: 0, blocked_count: 0,
    ...overrides,
  }
}

// openai: limite_analises=1 já consumido → saturado. vllm: sem linha de limite
// → sempre com capacidade (mesma topologia do teste da política de cadeia).
function providerQuotaRoutes(): Route[] {
  return [
    {
      match: ['FROM motor_provider_limits'],
      params: p => String(p[0] ?? '') === 'openai',
      result: () => [[{ limite_execucao_total: null, limite_analises: 1, limite_desenvolvimento: null }]],
    },
    { match: ['FROM motor_provider_limits'], result: () => [[]] },
    {
      match: ['AS analysis_count'],
      params: p => String(p[0] ?? '') === 'openai',
      result: () => [[{ analysis_count: 1, development_count: 0, monitor_count: 0 }]],
    },
    {
      match: ['AS analysis_count'],
      result: () => [[{ analysis_count: 0, development_count: 0, monitor_count: 0 }]],
    },
  ]
}

function claimHarness(row: Record<string, unknown>, chainRoutes: Route[] = []) {
  const routes: Route[] = [
    ...chainRoutes,
    { match: ['FOR UPDATE', 'FROM tarefas t'], result: () => [[row]] },
    { match: ['FROM motor_configuracoes'], result: () => [[
      { chave: 'motor.max_workers', limite: 5 },
      { chave: 'motor.max_workers_per_project', limite: 5 },
    ]] },
    { match: ['active_task.projeto_id'], result: () => [[{ total: 0 }]] },
    { match: ['COUNT(*) AS total'], result: () => [[{ total: 0 }]] },
    { match: ['UPDATE task_runtime_facts', 'SET analysis_started_at = NOW()'], result: () => [{ affectedRows: 1 }] },
    { match: ['UPDATE task_runtime_facts', 'capacity_wait_reason_code=?'], result: () => [{ affectedRows: 1 }] },
    { match: ['INSERT INTO task_runtime_facts'], result: () => [{ affectedRows: 1 }] },
    ...providerQuotaRoutes(),
  ]
  const { fn, calls } = router(routes)
  const connection = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(),
    query: fn,
  }
  const pool = { getConnection: vi.fn(async () => connection), query: vi.fn(async () => [[], []]) }
  return { repository: new MySqlTaskCoordinatorRepository(pool as any), calls, connection }
}

describe('claim de análise — persistência do par reservado (provider+modelo)', () => {
  it('seleção na cadeia grava provider E reserved_model do par selecionado no mesmo UPDATE condicional', async () => {
    const { repository, calls, connection } = claimHarness(lockedRow(), [
      { match: ['project_model_selection'], result: () => [[
        { model: 'openai/gpt-5.6-sol', provider: 'openai' },
        { model: 'qwen4-35b-a3b', provider: 'vllm' },
      ]] },
    ])

    const reserved = await repository.claimAnalysis('task-1', 'exec-1')
    expect(reserved).toEqual({ provider: 'vllm', reservedModel: 'qwen4-35b-a3b' })

    const claim = findCall(calls, 'UPDATE task_runtime_facts', 'SET analysis_started_at = NOW()')
    expect(claim).toBeDefined()
    // Atômica: o par entra no MESMO statement condicional do claim.
    expect(claim!.sql).toContain('reserved_model = ?')
    expect(claim!.sql).toContain('WHERE tarefa_id = ? AND analysis_started_at IS NULL')
    // Par 2 (vllm/qwen4-35b-a3b): o modelo selecionado pela cadeia é gravado
    // junto do provider — nunca o da cabeça da cadeia por construção.
    expect(claim!.params).toEqual(['exec-1', 'vllm', 'qwen4-35b-a3b', 42])
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.rollback).not.toHaveBeenCalled()
  })

  it('sem par selecionado (projeto sem cadeia) → reserved_model NULL e fluxo idêntico ao atual', async () => {
    const { repository, calls, connection } = claimHarness(lockedRow(), [
      { match: ['project_model_selection'], result: () => [[{ model: null, provider: null }]] },
    ])

    await expect(repository.claimAnalysis('task-1', 'exec-1')).resolves.toEqual({ provider: null, reservedModel: null })

    const claim = findCall(calls, 'UPDATE task_runtime_facts', 'SET analysis_started_at = NOW()')
    expect(claim).toBeDefined()
    expect(claim!.sql).toContain('reserved_model = ?')
    expect(claim!.params).toEqual(['exec-1', null, null, 42])
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('todos os pares saturados → capacity_waiting provider_limit sem escrever o claim (sem resíduo de par)', async () => {
    const { repository, calls, connection } = claimHarness(lockedRow(), [
      { match: ['project_model_selection'], result: () => [[
        { model: 'openai/gpt-5.6-sol', provider: 'openai' },
        { model: 'openai/gpt-5.6-terra', provider: 'openai' },
      ]] },
    ])

    await expect(repository.claimAnalysis('task-1', 'exec-1')).resolves.toBe('capacity_waiting')

    expect(findCall(calls, 'SET analysis_started_at = NOW()')).toBeUndefined()
    const wait = findCall(calls, 'UPDATE task_runtime_facts', 'capacity_wait_reason_code=?')
    expect(wait).toBeDefined()
    expect(wait!.params).toContain('provider_limit')
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.rollback).not.toHaveBeenCalled()
  })

  it('tarefa sem projeto não passa pela cadeia: provider/reserved_model NULL no claim', async () => {
    const { repository, calls } = claimHarness(lockedRow({ projeto_id: null, setup_status: null }))

    await expect(repository.claimAnalysis('task-1', 'exec-1')).resolves.toEqual({ provider: null, reservedModel: null })

    const claim = findCall(calls, 'UPDATE task_runtime_facts', 'SET analysis_started_at = NOW()')
    expect(claim).toBeDefined()
    expect(claim!.params).toEqual(['exec-1', null, null, 42])
  })
})

describe('release de claim de análise — limpeza do par reservado', () => {
  it('releaseAnalysisClaim zera reserved_model na mesma cláusula WHERE por analysis_execution_id', async () => {
    const { fn, calls } = router([
      { match: ['UPDATE task_runtime_facts'], result: () => [{ affectedRows: 1 }] },
    ])
    // task-p2-1359/2395 (c): o release passou a ser transacional (lock da tarefa
    // + append do diff na MESMA transação do UPDATE). Lock sem linha no mock ⇒
    // nenhum append tentado — o diff real é provado no suite MySQL.
    const connection = {
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(),
      query: fn,
    }
    const repository = new MySqlTaskCoordinatorRepository({
      query: fn,
      getConnection: vi.fn(async () => connection),
    } as any)

    await repository.releaseAnalysisClaim('task-1', 'exec-1')

    const release = findCall(calls, 'UPDATE task_runtime_facts')
    expect(release).toBeDefined()
    expect(release!.sql).toContain('f.reserved_model = NULL')
    expect(release!.sql).toContain('f.analysis_execution_id = ?')
    expect(release!.params).toEqual(['task-1', 'task-1', 'exec-1'])
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.rollback).not.toHaveBeenCalled()
  })
})

describe('lease de análise — modelo reservado semeado sem retrabalhar o incidente 3672', () => {
  it('INSERT do lease copia f.provider e f.reserved_model (coluna model) para motor_active_executions', async () => {
    const { fn, calls } = router([
      { match: ['INSERT INTO motor_active_executions'], result: () => [{ affectedRows: 1 }] },
    ])
    const repository = new MySqlTaskCoordinatorRepository({ query: fn } as any)

    await repository.acquireAnalysisLease('task-p1-100', 'exec-analysis-1', 60_000)

    const insert = findCall(calls, 'INSERT INTO motor_active_executions')
    expect(insert).toBeDefined()
    expect(insert!.sql).toContain('f.provider')
    expect(insert!.sql).toContain('f.reserved_model')
    expect(insert!.sql).toContain('(execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)')
    // Block 3672 (07/12): a atribuição qualificada do provider é intocável.
    expect(insert!.sql).toContain(
      'motor_active_executions.provider = COALESCE(VALUES(provider), motor_active_executions.provider)',
    )
    expect(insert!.sql).not.toMatch(/[\s(]provider = COALESCE/) // forma ambígua (block 3672)
    // `model` NÃO é atribuído no ON DUPLICATE (não colide com o field list e
    // preserva o modelo efetivo gravado pelo runner em re-novações do lease).
    const onDuplicate = insert!.sql.slice(insert!.sql.indexOf('ON DUPLICATE KEY UPDATE'))
    expect(onDuplicate).not.toMatch(/[\s(]model = /)
    expect(onDuplicate).not.toContain('reserved_model')
  })
})

describe('TaskSnapshot — exposição reservedModel/reservedProvider', () => {
  function getTaskHarness(taskRow: Record<string, unknown>) {
    const routes: Route[] = [
      { match: ['resource_wait_key'], result: () => [[{
        id: 42, paused_at: null, resource_wait_key: null, task_type: 'desenvolvimento',
        analysis_started_at: new Date(), clarification_pending_at: null,
        integration_confirmed_at: null, terminal_status: null,
        awaiting_interaction: 0, has_active_blocker: 0,
        deploy_succeeded: 0, deploy_failed: 0, administrative_deploy_cancelled: 0,
        active_monitor_fix: 0,
      }]] },
      { match: ['FROM tarefa_dependencias'], result: () => [[]] },
      { match: ['FROM subtarefas WHERE tarefa_id'], result: () => [[{ status: 'pending', completion_kind: 'code_change', workspace_status: null }]] },
      { match: ['FROM tarefas t', 'LEFT JOIN agentes a'], result: () => [[taskRow]] },
    ]
    const { fn } = router(routes)
    return new MySqlTaskCoordinatorRepository({ query: fn } as any)
  }

  const baseRow = {
    id: 42, external_id: 'task-1', titulo: 'T', descricao: null, tipo: 'desenvolvimento',
    repo_path: '/repo', project_layout: 'monorepo', paused_at: null, auto_start: 1,
    setup_status: 'verified', projeto_id: 7, motor_config_present: 1,
    depends_on_task_id: null, agente_id: 'agente', project_slug: 'gerenteagentes',
    analysis_started_at: new Date(), analysis_execution_id: 'exec-1', terminal_status: null,
    capacity_wait_phase: null, capacity_wait_reason_code: null, capacity_wait_limit_scope: null,
    capacity_wait_limit_value: null, capacity_wait_provider: null, capacity_wait_retry_at: null,
    capacity_wait_setup_state: null, capacity_wait_setup_error: null, capacity_wait_detail: null,
    subtask_count: 1, blocked_count: 0,
    dependency_external_id: null, dependency_id: null, dependency_tipo: null,
    dependency_terminal_status: null, dependency_deploy_status: null,
  }

  it('getTask projeta f.provider/f.reserved_model como reservedProvider/reservedModel', async () => {
    const repository = getTaskHarness({ ...baseRow, provider: 'vllm', reserved_model: 'qwen4-35b-a3b' })

    const snapshot = await repository.getTask('task-1')

    expect(snapshot).not.toBeNull()
    expect(snapshot!.reservedProvider).toBe('vllm')
    expect(snapshot!.reservedModel).toBe('qwen4-35b-a3b')
  })

  it('projeção NULL materializa campos NULL (sem par reservado)', async () => {
    const repository = getTaskHarness({ ...baseRow, provider: null, reserved_model: null })

    const snapshot = await repository.getTask('task-1')

    expect(snapshot).not.toBeNull()
    expect(snapshot!.reservedProvider).toBeNull()
    expect(snapshot!.reservedModel).toBeNull()
  })

  it('fixtures legados sem as colunas não materializam os campos (contrato opcional)', async () => {
    const repository = getTaskHarness({ ...baseRow })

    const snapshot = await repository.getTask('task-1')

    expect(snapshot).not.toBeNull()
    expect('reservedProvider' in snapshot!).toBe(false)
    expect('reservedModel' in snapshot!).toBe(false)
  })
})
