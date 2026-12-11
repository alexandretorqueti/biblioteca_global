// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { DEPLOY_SWAP_LEASE_KEY } from '../src/deploy/BatchIntegrationWindow.js'
import { DEPLOY_DRAIN_MODE_EVENT, getDeployDiagnostics } from '../src/deploy/DeployDiagnostics.js'

/**
 * task-p2-1272/2122 — observabilidade do dreno com fila de integração.
 *
 * O fake roteia por TRECHO de SQL (nunca por posição): o diagnóstico faz
 * 9+ leituras e um mock posicional quebraria a cada query aditiva — mesma
 * lição dos fakes da subtarefa 4. Defaults: flag desligada, drenagem legado
 * inativa, swap inativo, fila vazia, lock livre, gates de pipeline zerados.
 */
type Rows = Array<Record<string, unknown>>

const NEEDLES = {
  deployCounts: `SUM(status = 'pending')`,
  activeTasks: 'DISTINCT COALESCE(t.external_id',
  failingTests: 'GROUP BY latest.projeto_id',
  queueFlag: 'motor.deploy.drain.integrationQueue',
  drainRequired: 'motor.deploy.require_pipeline_drained',
  drainThreshold: 'deploy_drain_threshold_minutes',
  oldestPending: 'age_minutes',
  swapLease: 'motor_queue_leadership',
  bundle: 'motor_held_integrations',
  deployLock: 'motor_deploy_lock',
} as const

const ZERO_BUNDLE = {
  held_count: 0, held_oldest_seconds: null, pending_blocked: 0,
  waiting_queue: 0, pending_dev: 0, monitor_active: 0, blocks_under_correction: 0,
}

function fakePool(overrides: Partial<Record<keyof typeof NEEDLES, Rows | 'throw'>> = {}) {
  const routes: Rows = []
  const throws = new Set<string>()
  for (const [key, value] of Object.entries(overrides)) {
    const needle = NEEDLES[key as keyof typeof NEEDLES]
    if (value === 'throw') throws.add(needle)
    else routes.push([needle, value ?? []])
  }
  return {
    query: vi.fn(async (sql: string) => {
      for (const [needle, rows] of routes) if (sql.includes(needle)) return [rows]
      for (const needle of throws) if (sql.includes(needle)) throw new Error(`boom: ${needle}`)
      return [[]]
    }),
  } as any
}

describe('getDeployDiagnostics — drainMode e motivo persistido (task-p2-1272/2122)', () => {
  it('cenario-alvo 600/601: DEVs longas vivas + pedido pendente com a fila ativa ⇒ canStart true, modo integration-queue', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 2, running: 0 }],
      activeTasks: [{ task_id: 'task-p2-1241' }, { task_id: 'task-p2-1245' }],
      failingTests: [{ total: 0 }],
      queueFlag: [{ valor: 'true' }],
      // Dreno legado ATINGIDO não pode mais segurar o dispatch no modo novo:
      drainThreshold: [{ valor: 10 }],
      oldestPending: [{ id: 600, age_minutes: 300 }],
      bundle: [{ ...ZERO_BUNDLE, held_count: 2, held_oldest_seconds: 180 }],
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.canStart).toBe(true)
    expect(result.pendingRequests).toBe(2)
    expect(result.drainMode).toBe('integration-queue')
    expect(result.heldIntegrations).toBe(2)
    // 'tarefas ativas' vira nota informativa — nunca bloqueio neste modo.
    expect(result.reasons).toEqual([
      'execuções DEV em voo não seguram o lote no modo fila de integração: task-p2-1241, task-p2-1245',
    ])
    expect(result.drain.mode).toBe('integration-queue')
    expect(result.drain.integrationQueueFlag).toBe(true)
    expect(result.drain.legacyDrain.active).toBe(true) // legado ativo é irrelevante aqui
    expect(result.drain.swapWindow.active).toBe(false)
    expect(result.drain.heldIntegrations).toEqual({ count: 2, oldestAgeSeconds: 180 })
    expect(result.drain.reasons.some(r => r.includes('snapshot atual da base'))).toBe(true)
    expect(result.drain.reasons.some(r => r.includes('2 integração(ões) held'))).toBe(true)
  })

  it('janela de swap viva ⇒ swap-window com dono/idade e dispatch retido', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 1, running: 0 }],
      queueFlag: [{ valor: true }],
      swapLease: [{ holder_id: 'deploy-batch:b9', age_seconds: 45, remaining_seconds: 1155 }],
      bundle: [{ ...ZERO_BUNDLE, held_count: 1, held_oldest_seconds: 10 }],
      deployLock: [{ locked: 1, locked_by: 'deploy-batch:b9', age_seconds: 60 }],
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.canStart).toBe(false)
    expect(result.drainMode).toBe('swap-window')
    expect(result.drain.swapWindow).toEqual({
      active: true, holder: 'deploy-batch:b9', batchId: 'b9', ageSeconds: 45, remainingSeconds: 1155,
    })
    expect(result.reasons.some(r => r.includes('janela de swap ativa (batch b9') && r.includes('45s'))).toBe(true)
    expect(result.drain.reasons.some(r => r.includes(DEPLOY_SWAP_LEASE_KEY))).toBe(true)
    expect(result.reasons.some(r => r.includes('motor_deploy_lock tomado por deploy-batch:b9'))).toBe(true)
  })

  it('flag desligada ⇒ legacy-drain preserva o bloqueio por tarefas ativas e reporta o threshold', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 1, running: 0 }],
      activeTasks: [{ task_id: 'task-monstro-125b' }],
      drainThreshold: [{ valor: 10 }],
      oldestPending: [{ id: 601, age_minutes: 45 }],
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.canStart).toBe(false)
    expect(result.drainMode).toBe('legacy-drain')
    expect(result.reasons).toContain('tarefas ativas: task-monstro-125b')
    expect(result.drain.integrationQueueFlag).toBe(false)
    expect(result.drain.legacyDrain).toMatchObject({ active: true, thresholdMinutes: 10, oldestRequestId: 601 })
    expect(result.drain.reasons[0]).toContain('pedido 601 aguarda 45min')
  })

  it('legacy abaixo do threshold sem tarefas ativas ⇒ motivo legível e sem bloqueio de dreno', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 1, running: 0 }],
      drainThreshold: [{ valor: 30 }],
      oldestPending: [{ id: 602, age_minutes: 5 }],
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.drainMode).toBe('legacy-drain')
    expect(result.canStart).toBe(true)
    expect(result.reasons).toEqual(['deploy pronto para iniciar'])
    expect(result.drain.reasons[0]).toContain('sem threshold atingido')
  })

  it('pedidos retidos por bloqueio + gates de monitor + lock tomado aparecem no porquê', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 3, running: 0 }],
      queueFlag: [{ valor: '1' }],
      bundle: [{ ...ZERO_BUNDLE, pending_blocked: 2, monitor_active: 1, blocks_under_correction: 1 }],
      deployLock: [{ locked: 1, locked_by: 'manual-merge-x', age_seconds: 120 }],
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.canStart).toBe(false)
    expect(result.drain.pending).toEqual({ total: 3, blockedByOpenBlock: 2, eligible: 1 })
    expect(result.reasons.some(r => r.includes('1 bloqueio(s) em correção pelo monitor'))).toBe(true)
    expect(result.reasons.some(r => r.includes('1 missão(ões) do monitor ativa(s)'))).toBe(true)
    expect(result.drain.reasons.some(r => r.includes('retido(s) por bloqueio em aberto'))).toBe(true)
  })

  it('motor.deploy.require_pipeline_drained desligado ⇒ gates de pipeline não bloqueiam', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 1, running: 0 }],
      queueFlag: [{ valor: 'true' }],
      drainRequired: [{ valor: 'false' }],
      bundle: [{ ...ZERO_BUNDLE, monitor_active: 2, blocks_under_correction: 2 }],
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.canStart).toBe(true)
    expect(result.drain.pipelineDrainRequired).toBe(false)
    expect(result.drain.reasons.some(r => r.includes('require_pipeline_drained desligado'))).toBe(true)
  })

  it('tabelas ilegíveis = fallback seguro: modo sai do que é legível e a rota não lança', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 1, running: 0 }],
      queueFlag: [{ valor: 'true' }],
      swapLease: 'throw',
      bundle: 'throw',
      deployLock: 'throw',
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.drainMode).toBe('integration-queue')
    expect(result.canStart).toBe(true)
    expect(result.heldIntegrations).toBe(0)
    expect(result.drain.deployLock).toEqual({ readable: false, locked: false, lockedBy: null, ageSeconds: null })
    expect(result.reasons.some(r => r.includes('ilegível'))).toBe(true)
  })

  it('sem pedidos pendentes ⇒ off com as notas históricas (shape legado preservado)', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 0, running: 1 }],
      activeTasks: [{ task_id: 'task-p6-850' }],
      failingTests: [{ total: 0 }],
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.canStart).toBe(false)
    expect(result.pendingRequests).toBe(0)
    expect(result.drainMode).toBe('off')
    expect(result.reasons).toEqual(['1 deploy(s) em andamento', 'tarefas ativas: task-p6-850'])
  })

  it('gate vermelho continua bloqueando mesmo no modo fila', async () => {
    const pool = fakePool({
      deployCounts: [{ pending: 1, running: 0 }],
      failingTests: [{ total: 2 }],
      queueFlag: [{ valor: 'true' }],
    })

    const result = await getDeployDiagnostics(pool)

    expect(result.canStart).toBe(false)
    expect(result.reasons[0]).toBe('2 projeto(s) com gate de testes vermelho; deploy bloqueado')
  })

  it('o nome canônico do evento de chat é DEPLOY_DRAIN_MODE (contrato da subtarefa 6)', () => {
    expect(DEPLOY_DRAIN_MODE_EVENT).toBe('DEPLOY_DRAIN_MODE')
  })
})
