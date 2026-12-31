// @vitest-environment node
vi.mock('node:child_process', () => {
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) cb(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

import { describe, expect, it, vi } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { buildByStatusPayload } from '../src/status/CapacityWaitVisibility.js'
import { AWAITING_URGENT_TASK_REASON, URGENT_DRAIN_RETENTION_QUERY, fetchAwaitingUrgentWait, isDrainRetentionRow, shortTitle } from '../src/status/UrgentDrainWaitVisibility.js'

/**
 * task-p2-1450 caso 1420 / subtarefa 2621: projeção visível `awaiting_urgent_task` derivada de lock urgente + dreno. Critérios de aceite cobertos aqui (família de test/capacity-wait-visibility-1382.test.ts):
 * - lock urgente ativo + fila de retenção por dreno → motivo com waitingForTaskId/lockedBy/since/título curto;
 * - sem lock ou lock não-urgente (batch/manual) → null (lista vazia);
 * - urgente terminal (lease morto via `urgentLockOwnerActive`) → lista vazia;
 * - o critério de vida é o do próprio repositório (`new DeployRepository(pool)`), sem SQL divergente duplicado;
 * - payload by-status carrega o motivo como campo ADITIVO (`urgentDrainWaits`) sem alterar capacityWaitQueue/capacityWaitVisible.
 */

const URGENT_OWNER = 'urgente-task-p2-1413-deploy-fix'
const RETENTION_ROW = { taskId: 1420, externalId: 'task-p2-1420', reasonCode: 'deploy_drain', since: new Date('2026-12-30T16:06:00.000Z'), terminalStatus: null }

function makePool(opts: { owner?: string | null; liveLeaseExists?: boolean }) {
  return {
    query: vi.fn(async (sql: unknown, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('THEN locked_by')) return [[{ owner: opts.owner ?? null }], []]
      // Consulta de lease da lane urgente (DeployRepository.urgentLockOwnerActive): SELECT 1 AS one FROM tarefas t ... motor_active_executions ae ... s.status='running'
      if (text.includes('SELECT 1 AS one') && text.includes("ae.phase = 'development'")) {
        return [opts.liveLeaseExists ? [{ one: 1 }] : [], []]
      }
      if (text.includes('FROM task_runtime_facts f') && text.includes("'deploy_drain', 'deploy_swap'")) return [[RETENTION_ROW], []]
      if (text.includes('SELECT titulo FROM tarefas WHERE external_id')) return [[{ titulo: 'Corrigir dreno do deploy da urgente' }], []]
      if (text.includes('locked_at AS lockedAt')) return [[{ lockedAt: new Date('2026-12-30T15:58:00.000Z') }], []]
      return [[], []]
    }),
    getConnection: vi.fn(),
  } as never
}

describe('URGENT_DRAIN_RETENTION_QUERY / isDrainRetentionRow', () => {
  it('seleciona a fila retida pelo portão de dreno/swap e filtra tarefa terminal', () => {
    expect(URGENT_DRAIN_RETENTION_QUERY).toContain('capacity_wait_reason_code')
    expect(URGENT_DRAIN_RETENTION_QUERY).toContain("'deploy_drain', 'deploy_swap'")
    expect(URGENT_DRAIN_RETENTION_QUERY).toContain('terminal_status IS NULL')
    expect(isDrainRetentionRow({ ...RETENTION_ROW })).toBe(true)
    expect(isDrainRetentionRow({ ...RETENTION_ROW, reasonCode: 'provider_limit' })).toBe(false)
    expect(isDrainRetentionRow({ ...RETENTION_ROW, terminalStatus: 'verified' })).toBe(false)
  })

  it('shortTitle trunca título longo para o badge e devolve null sem título', () => {
    const long = 'x'.repeat(200)
    expect(shortTitle(long)).toHaveLength(80) // 79 + reticências
    expect(shortTitle(null)).toBeNull()
    expect(shortTitle('   ')).toBeNull()
  })
})

describe('fetchAwaitingUrgentWait — motivo derivado de lock urgente + dreno (level-triggered)', () => {
  it('lock urgente vivo + fila de retenção por dreno → motivo com waitingForTaskId/lockedBy/since/título', async () => {
    const pool = makePool({ owner: URGENT_OWNER, liveLeaseExists: true })
    const repo = new DeployRepository(pool, '/tmp/wt')
    const waits = await fetchAwaitingUrgentWait(pool as never, repo)

    expect(waits).toHaveLength(1)
    expect(waits[0].reasonCode).toBe(AWAITING_URGENT_TASK_REASON)
    expect(waits[0].details.waitingForTaskId).toBe('task-p2-1413-deploy-fix')
    expect(waits[0].details.lockedBy).toBe(URGENT_OWNER)
    expect(waits[0].details.since).toBe('2026-12-30T15:58:00.000Z') // relógio do lock
    expect(waits[0].details.urgentTitle).toContain('dreno do deploy da urgente')
  })

  it('sem lock (owner NULL) → lista vazia; não consulta a fila nem o lease', async () => {
    const pool = makePool({ owner: null })
    const repo = new DeployRepository(pool, '/tmp/wt')
    await expect(fetchAwaitingUrgentWait(pool as never, repo)).resolves.toEqual([])
    const calls = (pool.query as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[0]))
    expect(calls.some(text => text.includes("'deploy_drain', 'deploy_swap'"))).toBe(false)
    expect(calls.some(text => text.includes('SELECT 1 AS one'))).toBe(false)
  })

  it('lock de batch avulso ou merge manual (não urgente) → lista vazia sem consultar o lease', async () => {
    for (const owner of ['deploy-50be8eea-ada1-4e1f-9d5a-a9dbf2340bd7', 'manual-merge-base']) {
      const pool = makePool({ owner, liveLeaseExists: true })
      const repo = new DeployRepository(pool, '/tmp/wt')
      await expect(fetchAwaitingUrgentWait(pool as never, repo)).resolves.toEqual([])
      const calledLease = (pool.query as ReturnType<typeof vi.fn>).mock.calls.some(call => String(call[0]).includes('SELECT 1 AS one'))
      expect(calledLease).toBe(false) // dono não-urgente degrada antes do critério de vida
    }
  })

  it('urgente terminal (lease development morto/ausente) → lista vazia mesmo com fila retida', async () => {
    const pool = makePool({ owner: URGENT_OWNER, liveLeaseExists: false })
    const repo = new DeployRepository(pool, '/tmp/wt')
    await expect(fetchAwaitingUrgentWait(pool as never, repo)).resolves.toEqual([])
  })

  it('sem fila de retenção por dreno (lock urgente vivo mas ninguém retido) → lista vazia', async () => {
    const pool = { query: vi.fn(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('THEN locked_by')) return [[{ owner: URGENT_OWNER }], []]
      if (text.includes("ae.phase = 'development'")) return [[{ one: 1 }], []]
      return [[], []] // fila de retenção e título devolvem vazio
    }), getConnection: vi.fn() } as never
    const repo = new DeployRepository(makePool({ owner: null }) as never, '/tmp/wt') // reader sem dono não interfere; o importante é a fila vazia acima via pool real abaixo
    void repo
    await expect(fetchAwaitingUrgentWait(pool as never, { urgentLockOwnerActive: async () => ({ live: true, owner: URGENT_OWNER }) })).resolves.toEqual([])
  })

  it('reader ausente ou falha de leitura → fail-safe (lista vazia)', async () => {
    const pool = makePool({ owner: URGENT_OWNER, liveLeaseExists: true })
    await expect(fetchAwaitingUrgentWait(pool as never)).resolves.toEqual([]) // sem reader injetado

    const brokenReader = { urgentLockOwnerActive: async (): Promise<never> => { throw new Error('mysql fora') } }
    await expect(fetchAwaitingUrgentWait(pool as never, brokenReader)).resolves.toEqual([])

    const throwingPool = { query: vi.fn(async () => { throw new Error('mysql fora') }), getConnection: vi.fn() } as never
    const repo2 = new DeployRepository(throwingPool, '/tmp/wt')
    await expect(fetchAwaitingUrgentWait(throwingPool as never, repo2)).resolves.toEqual([])
  })

  it('level-triggered: lock liberado entre duas leituras → motivo desaparece sem limpeza explícita', async () => {
    let locked = true
    const pool = { query: vi.fn(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('CASE WHEN locked = TRUE THEN locked_by')) return [[{ owner: locked ? URGENT_OWNER : null }], []]
      if (text.includes("ae.phase = 'development'")) return [[{ one: 1 }], []]
      if (text.includes("'deploy_drain', 'deploy_swap'")) return [[RETENTION_ROW], []]
      return [[], []]
    }), getConnection: vi.fn() } as never
    const reader = { urgentLockOwnerActive: async () => ({ live: true, owner: URGENT_OWNER }) }

    await expect(fetchAwaitingUrgentWait(pool as never, reader)).resolves.toHaveLength(1)
    locked = false // liberação do lock (ou morte da urgente): próxima leitura não projeta nada
    await expect(fetchAwaitingUrgentWait(pool as never, reader)).resolves.toEqual([])
  })
})

describe('buildByStatusPayload — campo aditivo urgentDrainWaits (sem alterar capacityWait*)', () => {
  const executions = [{ taskId: 1420, phase: 'analysis' }]
  const wait = { reasonCode: AWAITING_URGENT_TASK_REASON, details: { waitingForTaskId: 'task-p2-1413-deploy-fix', lockedBy: URGENT_OWNER, since: '2026-12-30T15:58:00.000Z', urgentTitle: 'Corrigir dreno' } }

  it('com motivo → payload carrega urgentDrainWaits e mantém fila/badge legados intactos', () => {
    const withQueue = buildByStatusPayload(executions, [], [wait])
    expect(withQueue.urgentDrainWaits).toEqual([wait])
    expect(withQueue.capacityWaitVisible).toBe(false)
    expect(withQueue.executions).toEqual(executions)

    // capacityWaitQueue existente continua funcionando junto com o novo motivo.
    const both = buildByStatusPayload(executions, [{ taskId: 999, externalId: null, phase: 'development', reasonCode: 'provider_limit', limitScope: null, limitValue: 1, provider: null, since: null, retryAt: null }], [wait])
    expect(both.capacityWaitQueue).toHaveLength(1)
    expect(both.capacityWaitVisible).toBe(true)
    expect(both.urgentDrainWaits).toEqual([wait])
  })

  it('sem motivo (null/omitido/vazio) → payload legado idêntico ao de antes do campo aditivo', () => {
    for (const arg of [undefined, null, []] as const) {
      const legacyShape = buildByStatusPayload(executions, [], arg as never)
      expect(Object.keys(legacyShape)).not.toContain('urgentDrainWaits')
      expect(legacyShape.capacityWaitVisible).toBe(false)
      expect(legacyShape.executions).toEqual(executions)
    }
  })
})
