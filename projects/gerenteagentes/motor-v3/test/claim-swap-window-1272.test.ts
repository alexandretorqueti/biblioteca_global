// @vitest-environment node
// task-p2-1272 / subtarefa 5 — claims liberados com requests pendentes:
// pausa SOMENTE na janela de swap.
//
// Critérios de aceite provados aqui:
// AC1: `deploy_requests` pendente antigo (>= threshold) SEM lease de swap vivo
//      e flag `motor.deploy.drain.integrationQueue` ativa → claim de análise e
//      reserva DEV são ACEITOS (regressão direta do cenário 600/601 preso
//      atrás das execuções-monstro 2094/2102).
// AC2: lease `global:deploy-swap` vivo (holder `deploy-batch:*`) → claim retido
//      com motivo explícito `'deploy_swap'` (phase analysis/development, scope
//      global); ao liberar o lease, o `OrphanCapacityQueueReconciler` retoma
//      sem intervenção humana e sem tempestade de wake (deduplicação contra
//      comando pendente no outbox demonstrada em ciclos consecutivos).
// AC3: modo legado (flag off/ausente) mantém `evaluateDeployDrain` intacto nos
//      dois pontos de claim.
// AC4: nenhuma espera fica exclusivamente edge-triggered — a retomada é a
//      varredura level-triggered do reconciler, e os waiters de swap/dreno
//      jamais contam como bloqueio do próprio deploy (anti-espera-circular do
//      incidente b3535/1181 estendido ao motivo novo).
//
// Padrão de harness: router fake por fragmento de SQL (mesma topologia de
// `analysis-claim-reserved-pair.test.ts` e `dev-model-cooldown-capacity-wait.test.ts`).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/index.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { OrphanCapacityQueueReconciler } from '../src/execution/OrphanCapacityQueueReconciler.js'
import {
  DEPLOY_SWAP_WAIT_REASON,
  DRAIN_INTEGRATION_QUEUE_CONFIG_KEY,
  integrationQueueFlagFromConfigRows,
  parseIntegrationQueueFlag,
} from '../src/deploy/DeployDrainPolicy.js'
import { DRAIN_INTEGRATION_QUEUE_FLAG } from '../src/deploy/IntegrateOnVerify.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const srcRoot = fileURLToPath(new URL('../src', import.meta.url))

// ---------------------------------------------------------------------------
// Router fake compartilhado
// ---------------------------------------------------------------------------

type Route = { match: string[]; result: () => unknown }

function router(routes: Route[], fallback: () => unknown = () => [[], []]) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const fn = vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    const normalized = String(sql).replace(/\s+/g, ' ').trim()
    calls.push({ sql: normalized, params: (params ?? []) as unknown[] })
    for (const route of routes) {
      if (route.match.every(fragment => normalized.includes(fragment))) return route.result()
    }
    return fallback()
  })
  return { fn, calls }
}

function findCall(calls: Array<{ sql: string; params: unknown[] }>, ...fragments: string[]) {
  return calls.find(call => fragments.every(fragment => call.sql.includes(fragment)))
}

function findParam(calls: Array<{ sql: string; params: unknown[] }>, value: string) {
  return calls.find(call => call.params.some(param => String(param) === value))
}

const connectionMock = (query: ReturnType<typeof router>['fn']) => ({
  beginTransaction: vi.fn(async () => {}),
  commit: vi.fn(async () => {}),
  rollback: vi.fn(async () => {}),
  release: vi.fn(),
  query,
})

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface ClaimScenario {
  /** Flag da fila de integração (`motor.deploy.drain.integrationQueue`). */
  flag: 'on' | 'off' | 'absent'
  /** Pedido de deploy pendente há 120 min (>= threshold 1) — dreno legado ativo. */
  pendingOldRequest: boolean
  /** Lease `global:deploy-swap` vivo nas mãos de um batch. */
  swapActive: boolean
}

function analysisLimitRows(scenario: ClaimScenario) {
  const rows: Array<{ chave: string; limite: number; valor_texto?: string }> = [
    { chave: 'deploy_drain_threshold_minutes', limite: 1 },
    { chave: 'motor.max_workers', limite: 5 },
    { chave: 'motor.max_workers_per_project', limite: 5 },
  ]
  if (scenario.flag === 'on') rows.push({ chave: DRAIN_INTEGRATION_QUEUE_CONFIG_KEY, limite: 1, valor_texto: '1' })
  if (scenario.flag === 'off') rows.push({ chave: DRAIN_INTEGRATION_QUEUE_CONFIG_KEY, limite: 0, valor_texto: '0' })
  return rows
}

function analysisRoutes(scenario: ClaimScenario) {
  const lockedRow = {
    id: 42, external_id: 'task-1', projeto_id: 7, funcionalidade_id: null,
    paused_at: null, auto_start: 1, setup_status: 'verified',
    analysis_started_at: null, analysis_execution_id: null,
    terminal_status: null, subtask_count: 0, blocked_count: 0,
  }
  return [
    { match: ['motor_queue_leadership'], result: () => [[{ active: scenario.swapActive ? 1 : 0 }]] },
    {
      match: ['FROM deploy_requests'],
      result: () => (scenario.pendingOldRequest ? [[{ id: 600, age_minutes: 120 }]] : [[]]),
    },
    { match: ['FROM motor_configuracoes', 'FOR UPDATE'], result: () => [analysisLimitRows(scenario)] },
    { match: ['FOR UPDATE', 'FROM tarefas t'], result: () => [[lockedRow]] },
    { match: ['FROM motor_provider_limits'], result: () => [[]] },
    { match: ['AS analysis_count'], result: () => [[{ analysis_count: 0, development_count: 0, monitor_count: 0 }]] },
    { match: ['project_model_selection'], result: () => [[{ model: null, provider: null }]] },
    { match: ['active_task.projeto_id'], result: () => [[{ total: 0 }]] },
    { match: ['COUNT(*) AS total'], result: () => [[{ total: 0 }]] },
    { match: ['UPDATE task_runtime_facts', 'SET analysis_started_at = NOW()'], result: () => [{ affectedRows: 1 }] },
    { match: ['UPDATE task_runtime_facts', 'capacity_wait_reason_code=?'], result: () => [{ affectedRows: 1 }] },
    { match: ['INSERT INTO task_runtime_facts'], result: () => [{ affectedRows: 1 }] },
  ] satisfies Route[]
}

function analysisRepository(scenario: ClaimScenario) {
  const { fn, calls } = router(analysisRoutes(scenario))
  const connection = connectionMock(fn)
  const pool = {
    getConnection: vi.fn(async () => connection),
    query: vi.fn(async () => [[], []]),
  }
  return { repository: new MySqlTaskCoordinatorRepository(pool as unknown as Pool), calls, connection }
}

const devSource: QueueMessage = {
  messageId: 'ready-1272', type: 'TASK_READY_FOR_PROGRAMMING', taskId: 'task-p1-100',
  executionId: 'exec-1272', payload: {}, timestamp: new Date().toISOString(), attempt: 1,
}

function devPool(scenario: ClaimScenario) {
  const limitRows = [
    { chave: 'deploy_drain_threshold_minutes', limite: 1 },
    { chave: 'motor.max_workers', limite: 4 },
    { chave: 'motor.max_workers_per_project', limite: 2 },
    ...(scenario.flag === 'on'
      ? [{ chave: DRAIN_INTEGRATION_QUEUE_CONFIG_KEY, limite: 1, valor_texto: '1' }]
      : scenario.flag === 'off'
        ? [{ chave: DRAIN_INTEGRATION_QUEUE_CONFIG_KEY, limite: 0, valor_texto: '0' }]
        : []),
  ]
  const routes: Route[] = [
    { match: ['motor_queue_leadership'], result: () => [[{ active: scenario.swapActive ? 1 : 0 }]] },
    { match: ['FROM deploy_requests'], result: () => (scenario.pendingOldRequest ? [[{ id: 601, age_minutes: 120 }]] : [[]]) },
    { match: ['FROM motor_configuracoes', 'FOR UPDATE'], result: () => [limitRows] },
    { match: ['FROM tarefas t', 'FOR UPDATE'], result: () => [[{ id: 100, external_id: 'task-p1-100', projeto_id: 1, tipo: 'desenvolvimento' }]] },
    { match: ['COUNT(*) AS total', 'SUM(status IN'], result: () => [[{ total: 0, finais: null }]] },
    { match: ['AS in_cooldown'], result: () => [[]] },
    { match: ['AS enabled_total'], result: () => [[{ enabled_total: 0, available_total: 0 }]] },
    { match: ['MIN(cooldown.until)'], result: () => [[{ next_available_at: null }]] },
    { match: ['FROM motor_agent_sessions'], result: () => [[{ total: 0 }]] },
    { match: ['COUNT(*) AS total', "'running', 'delivered', 'verifying'", 'projeto_id ='], result: () => [[{ total: 0 }]] },
    { match: ['COUNT(*) AS total', "'running', 'delivered', 'verifying'"], result: () => [[{ total: 0 }]] },
    { match: ['FROM subtarefas s', "s.status = 'pending'"], result: () => [[{ id: 501, seq: 1, titulo: 'Subtask 1', scope: 'scope' }]] },
    { match: ['UPDATE subtarefas', "SET status = 'running'"], result: () => [{ affectedRows: 1 }] },
    { match: ['UPDATE subtarefas', "SET status = 'pending'"], result: () => [{ affectedRows: 1 }] },
    { match: ['FROM motor_provider_limits'], result: () => [[]] },
    { match: ['AS development_count'], result: () => [[{ analysis_count: 0, development_count: 0, monitor_count: 0 }]] },
  ]
  const { fn, calls } = router(routes)
  const connection = connectionMock(fn)
  const pool = {
    query: fn,
    getConnection: vi.fn(async () => connection),
  }
  return { pool: pool as unknown as Pool, calls, connection }
}

// ---------------------------------------------------------------------------
// Contrato da flag (fonte única)
// ---------------------------------------------------------------------------

describe('contrato da flag de integração no claim', () => {
  it('a chave lida no claim é exatamente a mesma flag do IntegrateOnVerify', () => {
    expect(DRAIN_INTEGRATION_QUEUE_CONFIG_KEY).toBe(DRAIN_INTEGRATION_QUEUE_FLAG)
  })

  it('parse tolerante: true/1 booleanos e string; 0/false/undefined desligado', () => {
    expect(parseIntegrationQueueFlag(true)).toBe(true)
    expect(parseIntegrationQueueFlag('1')).toBe(true)
    expect(parseIntegrationQueueFlag('true')).toBe(true)
    expect(parseIntegrationQueueFlag('TRUE')).toBe(true)
    expect(parseIntegrationQueueFlag(1)).toBe(true)
    expect(parseIntegrationQueueFlag(false)).toBe(false)
    expect(parseIntegrationQueueFlag('0')).toBe(false)
    expect(parseIntegrationQueueFlag(undefined)).toBe(false)
    expect(integrationQueueFlagFromConfigRows([{ chave: 'motor.max_workers', limite: 5 }])).toBe(false)
    expect(
      integrationQueueFlagFromConfigRows([
        { chave: DRAIN_INTEGRATION_QUEUE_CONFIG_KEY, valor_texto: '1' },
      ]),
    ).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// AC1/AC2/AC3 — claim de análise
// ---------------------------------------------------------------------------

describe('claimAnalysis — pausa somente na janela de swap (modo fila)', () => {
  it('flag on + request pendente antigo SEM swap ativo: claim aceito (regressão 600/601)', async () => {
    const { repository, calls } = analysisRepository({ flag: 'on', pendingOldRequest: true, swapActive: false })

    await expect(repository.claimAnalysis('task-1', 'exec-1272')).resolves.toEqual({ provider: null, reservedModel: null })

    // A espera de dreno (legada ou swap) não foi registrada; o claim seguiu.
    expect(findParam(calls, DEPLOY_SWAP_WAIT_REASON)).toBeUndefined()
    expect(findCall(calls, 'UPDATE task_runtime_facts', 'SET analysis_started_at = NOW()')).toBeDefined()
  })

  it('flag on + swap ativo: claim retido com motivo explícito deploy_swap (scope global)', async () => {
    const { repository, calls, connection } = analysisRepository({ flag: 'on', pendingOldRequest: false, swapActive: true })

    await expect(repository.claimAnalysis('task-1', 'exec-1272')).resolves.toBe('capacity_waiting')

    const wait = findCall(calls, 'UPDATE task_runtime_facts', 'capacity_wait_reason_code=?')
    expect(wait, 'espera de capacidade registrada com o motivo novo').toBeDefined()
    expect(wait!.params).toContain(DEPLOY_SWAP_WAIT_REASON)
    expect(wait!.params).toContain('analysis')
    expect(wait!.params).toContain('global')
    // O pedido nunca virou execução.
    expect(findCall(calls, 'SET analysis_started_at = NOW()')).toBeUndefined()
    expect(connection.commit).toHaveBeenCalled()
  })

  it('flag on + swap ativo + request pendente (cenário composto): retido por swap, não por dreno', async () => {
    const { repository, calls } = analysisRepository({ flag: 'on', pendingOldRequest: true, swapActive: true })
    await expect(repository.claimAnalysis('task-1', 'exec-1272')).resolves.toBe('capacity_waiting')
    expect(findParam(calls, DEPLOY_SWAP_WAIT_REASON)).toBeDefined()
    expect(findParam(calls, 'deploy_drain')).toBeUndefined()
  })

  it('flag off (legado) + request pendente antigo: comportamento intacto (deploy_drain)', async () => {
    const { repository, calls } = analysisRepository({ flag: 'off', pendingOldRequest: true, swapActive: false })
    await expect(repository.claimAnalysis('task-1', 'exec-1272')).resolves.toBe('capacity_waiting')
    const wait = findCall(calls, 'UPDATE task_runtime_facts', 'capacity_wait_reason_code=?')
    expect(wait!.params).toContain('deploy_drain')
    // swap não é consultado no legado (nenhuma query na tabela de leases).
    expect(findCall(calls, 'motor_queue_leadership')).toBeUndefined()
  })

  it('flag ausente (tabela sem a chave) = legado fail-safe', async () => {
    const { repository, calls } = analysisRepository({ flag: 'absent', pendingOldRequest: true, swapActive: true })
    await expect(repository.claimAnalysis('task-1', 'exec-1272')).resolves.toBe('capacity_waiting')
    expect(findParam(calls, 'deploy_drain')).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// AC1/AC2/AC3 — reserva DEV (caminho sequencial/claim)
// ---------------------------------------------------------------------------

describe('reserveNextSubtask — pausa somente na janela de swap (modo fila)', () => {
  it('flag on + request pendente antigo SEM swap: subtarefa reservada', async () => {
    const repo = new MySqlDevelopmentExecutionRepository(devPool({ flag: 'on', pendingOldRequest: true, swapActive: false }).pool)
    const result = await repo.reserveNextSubtask('task-p1-100', devSource)
    expect(result).not.toBeNull()
    if (!result || 'kind' in result) throw new Error('esperava ReservedSubtask')
    expect(result.subtaskId).toBe(501)
  })

  it('flag on + swap ativo: capacity_waiting com motivo deploy_swap e espera durável registrada', async () => {
    const { pool, calls, connection } = devPool({ flag: 'on', pendingOldRequest: false, swapActive: true })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', devSource)

    expect(result).toEqual({ kind: 'capacity_waiting', reason: DEPLOY_SWAP_WAIT_REASON })
    const queueInsert = findCall(calls, 'INSERT INTO motor_execution_wait_queue')
    expect(queueInsert, 'fila de espera persistida').toBeDefined()
    const factsUpdate = findCall(calls, 'UPDATE task_runtime_facts', 'capacity_wait_reason_code')
    expect(factsUpdate!.params).toContain(DEPLOY_SWAP_WAIT_REASON)
    expect(factsUpdate!.params).toContain('global')
    expect(factsUpdate!.sql).toContain("capacity_wait_phase = 'development'")
    // Nenhuma subtarefa claimada.
    expect(findCall(calls, 'UPDATE subtarefas', "SET status = 'running'")).toBeUndefined()
    expect(connection.commit).toHaveBeenCalled()
  })

  it('flag off (legado) + request pendente antigo: deploy_drain intacto, swap nunca consultado', async () => {
    const { pool, calls } = devPool({ flag: 'off', pendingOldRequest: true, swapActive: false })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', devSource)

    expect(result).toEqual({ kind: 'capacity_waiting', reason: 'deploy_drain' })
    expect(findCall(calls, 'motor_queue_leadership')).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// AC2/AC4 — reconciler: retomada level-triggered, deduplicada, com alerta durável
// ---------------------------------------------------------------------------

interface ReconcilerOptions {
  flag: 'on' | 'off'
  swapActive: boolean
  pendingOldRequest: boolean
  waiters: Array<Record<string, unknown>>
  swapWindowWaiters?: Array<Record<string, unknown>>
}

function reconcilerHarness(options: ReconcilerOptions) {
  const state = { outboxPending: 0, alerted: new Set<number>() }
  const events: Array<{ taskId: string; event: string; payload: Record<string, unknown> }> = []
  const routes: Route[] = [
    { match: ['SELECT valor FROM motor_configuracoes'], result: () => [[{ valor: options.flag === 'on' ? '1' : '0' }]] },
    { match: ['motor_queue_leadership'], result: () => [[{ active: options.swapActive ? 1 : 0 }]] },
    { match: ['deploy_drain_threshold_minutes'], result: () => [[{ valor: 1 }]] },
    { match: ['FROM deploy_requests'], result: () => (options.pendingOldRequest ? [[{ id: 600, age_minutes: 120 }]] : [[]]) },
    // Listagem da janela de swap (observação/alerta) — antes da listagem geral.
    { match: ["capacity_wait_reason_code = 'deploy_swap'", 'FROM motor_execution_wait_queue'], result: () => [options.swapWindowWaiters ?? []] },
    // Listagem geral de esperas de dreno/swap (retomada level-triggered). A
    // restrição ao `FROM` evita sombrear o UPDATE de alerta (que também cita
    // `capacity_wait_reason_code IN (...)`).
    { match: ['capacity_wait_reason_code IN (', 'deploy_swap', 'FROM motor_execution_wait_queue'], result: () => [options.waiters] },
    { match: ['FROM tarefas t', 'LIMIT 1 FOR UPDATE'], result: () => [[{ id: 77, external_id: 'task-x', paused_at: null, terminal_status: null }]] },
    { match: ['FROM motor_outbox'], result: () => [[{ total: state.outboxPending }]] },
    { match: ['INSERT INTO motor_outbox'], result: () => { state.outboxPending++; return [{}] } },
    { match: ['UPDATE motor_execution_wait_queue'], result: () => [{ affectedRows: 1 }] },
    {
      match: ['UPDATE task_runtime_facts', 'capacity_wait_alert_at = NOW()'],
      result: () => {
        const affected = state.alerted.size === 0 ? 1 : 0
        state.alerted.add(77)
        return [{ affectedRows: affected }]
      },
    },
  ]
  const { fn, calls } = router(routes)
  const pool = {
    query: fn,
    getConnection: vi.fn(async () => connectionMock(fn)),
  } as unknown as Pool
  const reconciler = new OrphanCapacityQueueReconciler(pool, {
    cooldownAlertMs: 60_000,
    taskEvents: { record: async (taskId: string, event: string, _source: string, payload: Record<string, unknown>) => { events.push({ taskId, event, payload }) } },
  } as never)
  return { reconciler, calls, events, state }
}

const swapWaitRow = (overrides: Record<string, unknown> = {}) => ({
  tarefa_id: 77,
  projeto_id: 2,
  requested_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  status: 'waiting',
  task_external_id: 'task-p2-1272',
  wait_since: new Date(Date.now() - 5 * 60_000).toISOString(),
  retry_at: null,
  alert_at: null,
  wait_phase: 'development',
  wait_provider: null,
  reason_code: DEPLOY_SWAP_WAIT_REASON,
  wait_reason: DEPLOY_SWAP_WAIT_REASON,
  ...overrides,
})

async function resume(reconciler: OrphanCapacityQueueReconciler): Promise<number> {
  return (reconciler as unknown as { resumeDeployDrainWaits(): Promise<number> }).resumeDeployDrainWaits()
}

describe('OrphanCapacityQueueReconciler — retomada level-triggered das esperas de swap', () => {
  it('swap ativo: nenhuma retomada (sem tempestade de wake), apenas observação', async () => {
    const { reconciler, calls } = reconcilerHarness({
      flag: 'on', swapActive: true, pendingOldRequest: false,
      waiters: [swapWaitRow()], swapWindowWaiters: [],
    })

    expect(await resume(reconciler)).toBe(0)
    expect(findCall(calls, 'INSERT INTO motor_outbox')).toBeUndefined()
  })

  it('swap ativo prolongado: alerta durável único (damping) mesmo com ciclos repetidos', async () => {
    const oldWaiter = swapWaitRow({ wait_since: new Date(Date.now() - 3 * 60 * 60_000).toISOString() })
    const window: Array<Record<string, unknown>> = []
    const { reconciler, events } = reconcilerHarness({
      flag: 'on', swapActive: true, pendingOldRequest: false,
      waiters: [], swapWindowWaiters: window,
    })
    window.push(oldWaiter)

    await resume(reconciler)
    await resume(reconciler)
    await resume(reconciler)

    const alerts = events.filter(entry => entry.event === 'capacity_limit_wait_alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.payload.reasonCode).toBe(DEPLOY_SWAP_WAIT_REASON)
  })

  it('swap liberado: retoma sem intervenção humana; ciclos seguintes não reemitem wake (dedup)', async () => {
    const { reconciler, state } = reconcilerHarness({
      flag: 'on', swapActive: false, pendingOldRequest: true,
      waiters: [swapWaitRow()],
    })

    expect(await resume(reconciler)).toBe(1)
    expect(state.outboxPending).toBe(1)
    // O comando ainda pendente no outbox suprime novos wakes nos ciclos seguintes.
    expect(await resume(reconciler)).toBe(0)
    expect(await resume(reconciler)).toBe(0)
    expect(state.outboxPending).toBe(1)
  })

  it('modo fila: espera legada deploy_drain retoma com a flag on mesmo com pedido pendente (o claim do modo fila não a segura)', async () => {
    const { reconciler } = reconcilerHarness({
      flag: 'on', swapActive: false, pendingOldRequest: true,
      waiters: [swapWaitRow({ reason_code: 'deploy_drain', wait_reason: 'deploy_drain' })],
    })
    expect(await resume(reconciler)).toBe(1)
  })

  it('legado (flag off): dreno ativo segura as retomadas; inativo retoma deploy_drain', async () => {
    const active = reconcilerHarness({
      flag: 'off', swapActive: false, pendingOldRequest: true, waiters: [swapWaitRow({ wait_reason: 'deploy_drain', reason_code: 'deploy_drain' })],
    })
    expect(await resume(active.reconciler)).toBe(0)

    const idle = reconcilerHarness({
      flag: 'off', swapActive: false, pendingOldRequest: false, waiters: [swapWaitRow({ wait_reason: 'deploy_drain', reason_code: 'deploy_drain' })],
    })
    expect(await resume(idle.reconciler)).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// AC4 — caminhos irmãos: nenhuma espera exclusivamente edge-triggered e
// nenhuma contagem circular do motivo novo
// ---------------------------------------------------------------------------

describe('regressão estrutural dos caminhos irmãos (assinatura 1957/1902)', () => {
  const reconcilerSource = readFileSync(`${srcRoot}/execution/OrphanCapacityQueueReconciler.ts`, 'utf8')
  const deployRepositorySource = readFileSync(`${srcRoot}/deploy/DeployRepository.ts`, 'utf8')

  it('resumeDeployDrainWaits varre os dois motivos (level-triggered, não só evento)', () => {
    expect(reconcilerSource).toMatch(/f\.capacity_wait_reason_code IN \('deploy_drain', '\$\{DEPLOY_SWAP_WAIT_REASON}'\)/)
  })

  it('pipelineDrainBlockers exclui deploy_swap da contagem anti-circular (incidente b3535/1181)', () => {
    const occurrences = deployRepositorySource.match(/NOT IN \('deploy_drain', 'deploy_swap'\)/g) ?? []
    expect(occurrences.length).toBe(2) // fila_execucao + dev_pendente
  })

  it('o payload do wake distingue o motivo swap (deploy_swap_released) e o evento durável existe', () => {
    expect(reconcilerSource).toContain("'deploy_swap_released'")
    expect(reconcilerSource).toContain('deploy_swap_resumed')
    expect(reconcilerSource).toContain('deploy_swap_holding_claims')
  })

  it('uniões TS espelham o motivo novo em todos os contratos de espera', () => {
    const coordinator = readFileSync(`${srcRoot}/coordinator/MySqlTaskCoordinatorRepository.ts`, 'utf8')
    const devRepo = readFileSync(`${srcRoot}/execution/DevelopmentExecutionRepository.ts`, 'utf8')
    const projection = readFileSync(`${srcRoot}/coordinator/TaskCoordinator.ts`, 'utf8')
    expect(coordinator).toContain(`'deploy_drain' | 'deploy_swap'`)
    expect(devRepo).toContain(`'deploy_drain' | 'deploy_swap'`)
    expect(projection).toContain(`'deploy_drain' | 'deploy_swap'`)
  })
})
