import { describe, expect, it, vi } from 'vitest'
import {
  CAPACITY_WAIT_VISIBLE_QUERY,
  ORPHAN_RUNNING_SUBTASKS_QUERY,
  buildByStatusPayload,
  classifyRunningEntries,
  fetchCapacityWaitingTasks,
  projectCapacityWait,
  withOrphanRunningQueue,
} from '../src/status/CapacityWaitVisibility.js'

/**
 * task-p2-1382/2449 (subtarefa 3): visibilidade de espera por capacidade nos
 * endpoints do motor. Critérios de aceite cobertos aqui:
 * - payload by-status expõe reason/since/retry_at de tarefas em capacity_wait;
 * - tarefa em capacity_waiting é distinguível de planejada parada;
 * - badge `capacityWaitVisible` para o front (contrato do motor; UI é da
 *   Biblioteca Global/Mapa e fica como lacuna de tarefa separada);
 * - status derivado não muda (DerivedTaskStatusResolver intocado — a suíte
 *   existente derived-task-status.test.ts continua verde).
 */

const SINCE = new Date('2026-12-27T19:46:00.000Z')
const RETRY_AT = new Date('2026-12-27T21:22:00.000Z')

function factRow(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 1378,
    externalId: 'task-p2-1378',
    phase: 'analysis',
    reasonCode: 'capacity_waiting',
    limitScope: 'model',
    limitValue: 1,
    provider: 'vllm',
    since: SINCE,
    retryAt: RETRY_AT,
    setupState: null,
    setupError: null,
    detail: null,
    terminalStatus: null,
    ...overrides,
  }
}

describe('projectCapacityWait', () => {
  it('projeta reason/since/retry_at em ISO para tarefa em espera de capacidade', () => {
    const projection = projectCapacityWait(factRow() as never)
    expect(projection).not.toBeNull()
    expect(projection!.reasonCode).toBe('capacity_waiting')
    expect(projection!.since).toBe('2026-12-27T19:46:00.000Z')
    expect(projection!.retryAt).toBe('2026-12-27T21:22:00.000Z')
  })

  it('não projeta espera sem phase (tarefa planejada parada não tem fila)', () => {
    expect(projectCapacityWait(factRow({ phase: null }) as never)).toBeNull()
    expect(projectCapacityWait(undefined)).toBeNull()
  })

  it('guarda defensiva: tarefa terminal nunca projeta espera mesmo com flags residuais', () => {
    expect(projectCapacityWait(factRow({ terminalStatus: 'deployed' }) as never)).toBeNull()
  })

  it('tolera linha antiga sem relógio `since` (migration 0095 posterior à 0091)', () => {
    const projection = projectCapacityWait(factRow({ since: null }) as never)
    expect(projection!.since).toBeNull()
    expect(projection!.retryAt).toBe('2026-12-27T21:22:00.000Z')
  })
})

describe('CAPACITY_WAIT_VISIBLE_QUERY', () => {
  it('seleciona os flags de capacity_wait persistidos (0091/0095) e filtra fila visível', () => {
    expect(CAPACITY_WAIT_VISIBLE_QUERY).toContain('capacity_wait_phase')
    expect(CAPACITY_WAIT_VISIBLE_QUERY).toContain('capacity_wait_reason_code')
    expect(CAPACITY_WAIT_VISIBLE_QUERY).toContain('capacity_wait_since')
    expect(CAPACITY_WAIT_VISIBLE_QUERY).toContain('capacity_wait_retry_at')
    expect(CAPACITY_WAIT_VISIBLE_QUERY).toContain('capacity_wait_phase IS NOT NULL')
    expect(CAPACITY_WAIT_VISIBLE_QUERY).toContain('terminal_status IS NULL')
  })
})

describe('fetchCapacityWaitingTasks', () => {
  it('retorna apenas tarefas com fila de capacidade visível, com taskId e externalId', async () => {
    const query = vi.fn().mockResolvedValueOnce([[factRow()]])
    const entries = await fetchCapacityWaitingTasks({ query } as never)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      taskId: 1378,
      externalId: 'task-p2-1378',
      reasonCode: 'capacity_waiting',
      since: '2026-12-27T19:46:00.000Z',
      retryAt: '2026-12-27T21:22:00.000Z',
    })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('fila vazia quando ninguém espera (banco devolve zero linhas)', async () => {
    const query = vi.fn().mockResolvedValueOnce([[]])
    await expect(fetchCapacityWaitingTasks({ query } as never)).resolves.toEqual([])
  })
})

describe('buildByStatusPayload — distinguibilidade (critério de aceite)', () => {
  const executions = [{ taskId: 1379, phase: 'development' }]

  it('tarefa em capacity_waiting é distinguível de planejada parada', () => {
    // Evidência real: task-p2-1378 ficou 1h36 em analysis_capacity_waiting
    // (19:46–21:22Z de 27/12) enquanto o Mapa mostrava 'Planejada' idêntica
    // a uma tarefa travada.
    const waiting = buildByStatusPayload(executions, [{
      taskId: 1378, externalId: 'task-p2-1378', phase: 'analysis', reasonCode: 'capacity_waiting',
      limitScope: 'model', limitValue: 1, provider: 'vllm',
      since: '2026-12-27T19:46:00.000Z', retryAt: '2026-12-27T21:22:00.000Z',
      setupState: null, setupError: null, detail: null,
    }])
    const stalled = buildByStatusPayload(executions, [])

    expect(waiting.capacityWaitVisible).toBe(true)
    expect(waiting.capacityWaitQueue).toHaveLength(1)
    expect(waiting.capacityWaitQueue[0].reasonCode).toBe('capacity_waiting')

    expect(stalled.capacityWaitVisible).toBe(false)
    expect(stalled.capacityWaitQueue).toEqual([])

    // O badge é contrato extra: `executions` e a forma do payload não mudam
    // para o consumidor antigo de by-status.
    expect(waiting.executions).toEqual(executions)
    expect(stalled.executions).toEqual(executions)
  })
})

describe('task-p2-1410/2627 — honestidade da fila (rodando / sem dono / aguardando fila)', () => {
  it("subtarefa running SEM lease viva e SEM sessão ativa é exibida como 'sem dono', nunca 'Em execução'", async () => {
    const query = vi.fn().mockResolvedValueOnce([[{
      subtaskId: 2515, taskId: 1410, externalId: 'task-p2-1410', hasActiveSession: 0, hasLiveLease: 0,
    }]])
    const payload = buildByStatusPayload([], [])
    const enriched = await withOrphanRunningQueue(payload, { query } as never)

    expect(enriched.orphanRunningCount).toBe(1)
    expect(enriched.orphanRunningQueue[0]).toMatchObject({
      taskId: 1410,
      subtaskId: 2515,
      state: 'ownerless',
      reason: 'running sem lease e sem sessão ativa / aguardando re-adoção',
    })
    expect(enriched.runningStateCounts?.ownerless).toBe(1)
    // O contrato canônico não muda para o consumidor antigo de by-status.
    expect(enriched.executions).toEqual([])
    expect(enriched.capacityWaitVisible).toBe(false)
  })

  it("subtarefa running com SESSÃO active mas SEM lease é 'sem dono' com motivo de re-adoção (alvo da ST1)", async () => {
    const query = vi.fn().mockResolvedValueOnce([[{
      subtaskId: 2515, taskId: 1410, externalId: null, hasActiveSession: 1, hasLiveLease: 0,
    }]])
    const enriched = await withOrphanRunningQueue(buildByStatusPayload([], []), { query } as never)

    expect(enriched.orphanRunningCount).toBe(1)
    expect(enriched.orphanRunningQueue[0]).toMatchObject({
      state: 'ownerless',
      hasActiveSession: true,
      reason: 'sessão sem lease / aguardando re-adoção',
    })
  })

  it('regressão: running COM lease viva + sessão ativa permanece "Em execução" (nada muda)', async () => {
    const query = vi.fn().mockResolvedValueOnce([[{
      subtaskId: 2600, taskId: 1430, externalId: 'task-p2-1430', hasActiveSession: 1, hasLiveLease: 1,
    }]])
    const executions = [{ taskId: 1430 }]
    const enriched = await withOrphanRunningQueue(buildByStatusPayload(executions, []), { query } as never, executions)

    expect(enriched.orphanRunningCount).toBe(0)
    expect(enriched.runningStateCounts?.running).toBe(1)
    // Fim do descompasso "quem conta × quem usa": a fila reflete a verdade da tabela de leases.
    expect(query.mock.calls[0][0]).toContain("mae.expires_at > NOW()")
  })

  it('classifyRunningEntries é pura e cobre os três ramos (rodando / sem dono / aguardando fila)', () => {
    const rows = [
      { subtaskId: 1, taskId: 10, externalId: null, hasActiveSession: true, hasLiveLease: true },   // concordante → running
      { subtaskId: 2, taskId: 11, externalId: null, hasActiveSession: false, hasLiveLease: false }, // órfã total → ownerless
      { subtaskId: 3, taskId: 12, externalId: 'task-x', hasActiveSession: false, hasLiveLease: true }, // lease viva sem sessão/launcher → queue_wait
    ]
    const result = classifyRunningEntries(rows, [])
    expect(result.counts).toEqual({ running: 1, ownerless: 1, queueWait: 1 })
    expect(result.ownerless.map(e => e.subtaskId)).toEqual([2])
    expect(result.all.find(e => e.subtaskId === 3)?.state).toBe('queue_wait')

    // Launcher vivo em memória conta como concordância quando a lease existe.
    const withLauncher = classifyRunningEntries(
      [{ subtaskId: 4, taskId: 13, externalId: null, hasActiveSession: false, hasLiveLease: true }],
      [{ taskId: 13 }],
    )
    expect(withLauncher.counts.running).toBe(1)
    expect(withLauncher.ownerless).toHaveLength(0)
  })

  it('ORPHAN_RUNNING_SUBTASKS_QUERY traz os DOIS fatos persistidos (lease + sessão)', () => {
    expect(ORPHAN_RUNNING_SUBTASKS_QUERY).toContain("mas.status = 'active'")
    expect(ORPHAN_RUNNING_SUBTASKS_QUERY).toContain("mae.phase = 'development'")
    expect(ORPHAN_RUNNING_SUBTASKS_QUERY).toContain('mae.expires_at > NOW()')
    // Tri-estado exige TODAS as running; o filtro de órfãs é feito em memória contra getActiveExecutions().
    expect(ORPHAN_RUNNING_SUBTASKS_QUERY).not.toContain('AND NOT EXISTS')
  })
})
