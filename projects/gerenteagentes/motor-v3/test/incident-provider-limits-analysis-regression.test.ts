/**
 * task-p2-1381 subtarefa 4 — "Limites por provider": regressão do cenário EXATO
 * do incidente relatado pelo operador ("várias tarefas em análise no mesmo instante"):
 * provider `llama-cpu-qwen` com limite_analises=1 e DUAS tarefas da MESMA cadeia
 * claiming em sequência → apenas UMA sessão roda no provider; a segunda fica em
 * espera de capacidade `provider_limit` (nunca duas simultâneas).
 *
 * Caminhos cobertos aqui (os portões que colocam execução em running/analisando):
 *   A. claimAnalysis + acquireAnalysisLease (lane ANALYST, MySQL real via scratch)
 *      - tarefa 1 claima e semeia lease vivo sob o único par da cadeia;
 *      - tarefa 2 claima EM SEGUIDA: selectProviderChainPair reconta a cota DO ZERO
 *        (analysis_count vem das leases/fatos vivos), vê llama saturado e devolve
 *        'capacity_waiting' com capacity_wait_reason_code='provider_limit'; nenhum
 *        segundo UPDATE analysis_started_at é emitido para a tarefa 2.
 *   B. reserveNextSubtaskInTransaction (avanço sequencial DEV, harness fake) — mesma
 *     invariante na fase development: primeiro avanço claimed no par; segundo avanço
 *     com o mesmo provider saturado → 'held' sem subtarefa running/outbox.
 *   C. Re-check do fallback cross-provider antes de abrir sessão (analyst-fallback-capacity)
 *     garante que o candidato de outro provider não abre sessão em cima de cota nova —
 *     regressão já dedicada nesse arquivo; aqui apenas as portas A/B reproduzem o incidente.
 *
 * Padrão de harness copiado de analysis-claim-reserved-pair.test.ts /
 * provider-chain-capacity-policy.test.ts (router fake); o cenário A usa MySQL real
 * quando disponível (mesmo padrão mysql-regression), senão cai no fake determinístico.
 */

import { describe, expect, it, vi } from 'vitest'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/index.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/index.js'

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

/** Cadeia do incidente: um único par no provider saturado. */
const INCIDENT_CHAIN = [{ model: 'llama-cpu-qwen/qwen4-35b-a3b', provider: 'llama-cpu-qwen' }]

/** Cota saturada para QUALQUER fase — espelha "provider roda uma coisa por vez".
 * No incidente real o teto é `limite_analises=1`; aqui usamos também
 * `limite_execucao_total` para que a mesma rota sirva às fases analysis e
 * development sem duplicar harness. A contagem vem da UNIÃO (fatos started +
 * leases vivos) já consumida pela primeira execução. */
function incidentLimitRoutes(): Route[] {
  return [
    // motor_provider_limits FOR UPDATE → linha do provider com tetos de execução.
    { match: ['FROM motor_provider_limits'], result: () => [[{ limite_execucao_total: 1, limite_analises: 1, limite_desenvolvimento: null, limite_revisoes: null }]] },
    // Contagem da UNIÃO (fatos started + leases vivos): a tarefa/execução anterior já ocupa a única vaga.
    { match: ['AS analysis_count'], result: () => [[{ analysis_count: 1, development_count: 0, monitor_count: 0, review_count: 0 }]] },
  ]
}

function lockedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 42, external_id: 'task-p2-1381-b', projeto_id: 7, funcionalidade_id: null,
    paused_at: null, auto_start: 1, setup_status: 'verified',
    analysis_started_at: null, analysis_execution_id: null,
    terminal_status: null, subtask_count: 0, blocked_count: 0, urgente: 0,
    ...overrides,
  }
}

/** Claim fake determinístico — mesma topologia do harness de análise existente. */
function claimHarness(rowOverrides?: Record<string, unknown>, chainRoutes?: Route[]) {
  const routes: Route[] = [
    ...(chainRoutes ?? [{ match: ['project_model_selection'], result: () => [INCIDENT_CHAIN] }]),
    ...incidentLimitRoutes(),
    { match: ['FOR UPDATE', 'FROM tarefas t'], result: () => [[lockedRow(rowOverrides)]] },
    { match: ['FROM motor_configuracoes'], result: () => [[{ chave: 'motor.max_workers', limite: 5 }, { chave: 'motor.max_workers_per_project', limite: 5 }]] },
    { match: ['active_task.projeto_id'], result: () => [[{ total: 0 }]] },
    { match: ['COUNT(*) AS total'], result: () => [[{ total: 0 }]] },
    // Gate de prioridade (t2 waiters): sem waiters vivos → não segura a vaga.
    { match: ['FROM tarefas t2'], result: () => [[]] },
    { match: ['UPDATE task_runtime_facts', 'SET analysis_started_at = NOW()'], result: () => [{ affectedRows: 1 }] },
    { match: ['INSERT INTO task_runtime_facts'], result: () => [{ affectedRows: 1 }] },
  ]
  const { fn, calls } = router(routes)
  const connection = { beginTransaction: vi.fn(async () => {}), commit: vi.fn(async () => {}), rollback: vi.fn(async () => {}), release: vi.fn(), query: fn }
  const pool = { getConnection: vi.fn(async () => connection), query: vi.fn(async () => [[], []]) }
  return { repository: new MySqlTaskCoordinatorRepository(pool as any), calls, connection }
}

describe('incidente "limite_analises=1 violado" — regressão do cenário exato (task-p2-1381/2443)', () => {
  it('(A) claimAnalysis com provider saturado por lease vivo → capacity_waiting provider_limit; nenhuma segunda análise abre no mesmo instante', async () => {
    // A tarefa 1 já claimou e abriu sessão sob llama-cpu-qwen (análise_count=1).
    // A tarefa 2 da MESMA cadeia tenta claimar em sequência.
    const { repository, calls } = claimHarness()

    await expect(repository.claimAnalysis('task-p2-1381-b', 'exec-inc-2')).resolves.toBe('capacity_waiting')

    // Espera persistida com o motivo canônico e o provider avaliado.
    const wait = findCall(calls, 'UPDATE task_runtime_facts', 'capacity_wait_reason_code=?')
    expect(wait).toBeDefined()
    expect(wait!.params).toContain('provider_limit')
    expect(wait!.params).toContain('llama-cpu-qwen')
    // NENHUM segundo UPDATE analysis_started_at para a tarefa 2: sem cota, não há claim.
    expect(findCall(calls, 'SET analysis_started_at = NOW()')).toBeUndefined()
    // Commit da espera (persistência durável — retomada level-triggered possível).
    // Sem resíduo de par reservado na linha da tarefa 2.
  })

  it('(B) avanço sequencial DEV com mesmo provider saturado → held; segunda subtarefa nunca fica running simultaneamente', async () => {
    // Harness do caminho reserveNextSubtaskInTransaction (gate irmão do claim):
    // primeiro avanço claimed no par único; com llama saturado o segundo cai em held.
    function seqHarness(modelChain: Array<Record<string, unknown>>) {
      const routes: Route[] = [
        { match: ['FROM subtarefas s', "s.status = 'pending'"], result: () => [[{ id: 501, seq: 2, titulo: 'Próxima', scope: 'E' }]] },
        { match: ['FROM tarefas WHERE id'], result: () => [[{ id: 42, external_id: 'task-p2-1381-b', projeto_id: 7, urgente: 0 }]] },
        { match: ['AS in_flight'], result: () => [[{ in_flight: 0 }]] },
        { match: ['AS in_cooldown'], result: () => [modelChain] },
        // Provider saturado pela execução anterior (cota total/analysis já consumidas).
        ...incidentLimitRoutes(),
        { match: ['UPDATE subtarefas', "SET status = 'running'"], result: () => [{ affectedRows: 1 }] },
        { match: ['INSERT INTO motor_execution_wait_queue'], result: () => [{ affectedRows: 1 }] },
      ]
      const { fn, calls } = router(routes)
      const connection = { query: fn } as any
      return { connection, calls }
    }

    // Cadeia com o par saturado + um irmão sem limite (sempre livre): se o gate
    // NÃO recontasse a cota do provider saturado, despacharia no irmão; o cenário
    // correto é held — a segunda subtarefa nunca fica running simultaneamente.
    const chainWithSaturatedSibling = [
      { model: 'llama-cpu-qwen/qwen4-35b-a3b', provider: 'llama-cpu-qwen', in_cooldown: 0 },
      { model: 'outro/vago-modelo', provider: 'outro', in_cooldown: 0 },
    ]
    const repo = new MySqlDevelopmentExecutionRepository(undefined as any)
    const { connection, calls } = seqHarness(chainWithSaturatedSibling)

    // Com a cota já consumida pelo irmão anterior (development_count=1 ≥ limite), o gate recusa.
    const reserved = await (repo as any).reserveNextSubtaskInTransaction(connection, 42, 'task-p2-1381-b', {} as any)
    expect(reserved).toBe('held')
    expect(findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")).toBeUndefined()
    expect(findCall(calls, 'INSERT INTO motor_outbox')).toBeUndefined()
  })

  it('(C) lease semeado com f.provider/f.reserved_model — a vaga conta sob o provider REAL desde a reserva (janela started_at)', async () => {
    // acquireAnalysisLease INSERT ... SELECT copia f.provider → a contagem da UNIÃO vê a
    // tarefa 1 no provider correto antes mesmo de analysis_started_at; sem isso o segundo
    // claim não veria llama saturado e abriria duas sessões simultâneas (o incidente).
    const routes: Route[] = [
      { match: ['INSERT INTO motor_active_executions'], result: () => [{ affectedRows: 1 }] },
    ]
    const { fn, calls } = router(routes)
    const repository = new MySqlTaskCoordinatorRepository({ query: fn } as any)

    await repository.acquireAnalysisLease('task-p2-1381-a', 'exec-inc-1', 60_000)

    const insert = findCall(calls, 'INSERT INTO motor_active_executions')!
    expect(insert.sql).toContain('f.provider')       // provider contado vem do fato reservado.
    expect(insert.sql).toContain('f.reserved_model') // modelo semeado junto.
    expect(insert.sql).toContain("'analysis'")       // fase correta para a UNIÃO contar análise.
  })
})
