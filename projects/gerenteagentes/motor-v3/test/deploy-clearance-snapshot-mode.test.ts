// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DRAIN_INTEGRATION_QUEUE_FLAG } from '../src/deploy/IntegrateOnVerify.js'

/**
 * Subtarefa 3 (task-p2-1272/2119) — clearance por SNAPSHOT com a fila de
 * integrações held ativa.
 *
 * Contrato testado (predicado compartilhado claim → re-checagem sob lock):
 * - Flag `motor.deploy.drain.integrationQueue` LIGADA:
 *   * execuções DEV em voo (`isMotorIdle`/`execucoes_ativas`) NÃO contam — e a
 *     query do isMotorIdle nem chega a ser emitida;
 *   * trabalho acionável (`tarefas_aguardando_execucao`,
 *     `subtarefas_pendentes_desenvolvimento`) NÃO bloqueia;
 *   * `blocos_pendentes_correcao` e `missoes_monitor_ativas` PERMANECEM
 *     (correção do monitor em voo sobre a mesma base nunca é cortada).
 * - Flag DESLIGADA/ausente/ilegível: predicado legado idêntico (todos os
 *   bloqueios anteriores), fail-safe por construção.
 * - `deployClearance` resolve a flag UMA vez e passa o mesmo valor para
 *   `pipelineDrainBlockers` (quem conta e quem usam compartilham a decisão —
 *   padrão 2026-12-07); a chamada direta (re-checagem sob o lock no consumer)
 *   resolve por conta própria e chega ao MESMO predicado.
 */

function createRepo(opts: {
  active?: number
  queue?: unknown
  drainFlagRow?: Array<{ valor: unknown }>
  counts?: { fila_execucao?: number; dev_pendente?: number; blocos_abertos?: number; monitor_ativo?: number }
  flagQueryFails?: boolean
} = {}) {
  const queries: string[] = []
  const pool = {
    query: vi.fn(async (sql: unknown, params?: unknown) => {
      const text = String(sql)
      queries.push(text)
      if (text.includes('chave = ?')) {
        if (opts.flagQueryFails) throw new Error('mysql indisponível')
        const key = String((params as unknown[] | undefined)?.[0] ?? '')
        // `queue: undefined` simula a AUSÊNCIA da linha (default seguro do
        // resolver = desligado); `true`/`false` simulam o valor persistido.
        if (key === DRAIN_INTEGRATION_QUEUE_FLAG && opts.queue !== undefined) return [[{ valor: opts.queue }], []]
        return [[], []]
      }
      if (text.includes('AS active')) return [[{ active: opts.active ?? 0 }], []]
      if (text.includes('motor.deploy.require_pipeline_drained')) return [opts.drainFlagRow ?? [], []]
      if (text.includes('fila_execucao')) {
        return [[{
          fila_execucao: opts.counts?.fila_execucao ?? 0,
          dev_pendente: opts.counts?.dev_pendente ?? 0,
          blocos_abertos: opts.counts?.blocos_abertos ?? 0,
          monitor_ativo: opts.counts?.monitor_ativo ?? 0,
        }], []]
      }
      return [[], []]
    }),
    getConnection: vi.fn(),
  }
  const repo = new DeployRepository(pool as never, '/tmp/worktrees')
  return { repo, pool, queries }
}

describe('DeployRepository.deployClearance — modo snapshot (fila de integrações held)', () => {
  it('flag ON: execuções DEV em voo não bloqueiam e isMotorIdle nem é consultado', async () => {
    const { repo, queries } = createRepo({ active: 1, queue: true })
    const clearance = await repo.deployClearance()
    expect(clearance).toEqual({ clear: true, blockers: [] })
    expect(queries.some(q => q.includes('AS active'))).toBe(false)
  })

  it('flag ON: trabalho acionável (fila de execução + subtarefas pendentes) não bloqueia', async () => {
    const { repo } = createRepo({ queue: true, counts: { fila_execucao: 2, dev_pendente: 5 } })
    const clearance = await repo.deployClearance()
    expect(clearance).toEqual({ clear: true, blockers: [] })
  })

  it('flag ON: gates de monitor permanecem (correção em voo e missão ativa)', async () => {
    const { repo } = createRepo({
      active: 9,
      queue: true,
      counts: { fila_execucao: 9, dev_pendente: 9, blocos_abertos: 1, monitor_ativo: 1 },
    })
    const clearance = await repo.deployClearance()
    expect(clearance.clear).toBe(false)
    // Exatamente os dois gates de monitor, na ordem canônica; nada de
    // execucoes_ativas/tarefas_aguardando_execucao/subtarefas_pendentes.
    expect(clearance.blockers).toEqual(['blocos_pendentes_correcao', 'missoes_monitor_ativas'])
  })

  it('flag OFF: predicado legado idêntico (execucoes_ativas + os quatro contadores)', async () => {
    const { repo, queries } = createRepo({
      active: 1,
      queue: false,
      counts: { fila_execucao: 2, dev_pendente: 5, blocos_abertos: 1, monitor_ativo: 1 },
    })
    const clearance = await repo.deployClearance()
    expect(clearance).toEqual({
      clear: false,
      blockers: [
        'execucoes_ativas',
        'tarefas_aguardando_execucao',
        'subtarefas_pendentes_desenvolvimento',
        'blocos_pendentes_correcao',
        'missoes_monitor_ativas',
      ],
    })
    // Legado continua consultando isMotorIdle (a query foi emitida).
    expect(queries.some(q => q.includes('AS active'))).toBe(true)
  })

  it('flag ausente (sem linha em motor_configuracoes) = legado fail-safe', async () => {
    const { repo } = createRepo({ active: 1 })
    // Sem `queue`, o mock não devolve linha alguma para a chave → parseFlag
    // de undefined = false → ramo legado.
    const clearance = await repo.deployClearance()
    expect(clearance.clear).toBe(false)
    expect(clearance.blockers).toContain('execucoes_ativas')
  })

  it('erro de leitura da flag = legado fail-safe (nunca snapshot às cegas)', async () => {
    const { repo } = createRepo({ active: 1, flagQueryFails: true })
    const clearance = await repo.deployClearance()
    expect(clearance.clear).toBe(false)
    expect(clearance.blockers).toContain('execucoes_ativas')
  })

  it('require_pipeline_drained=false + flag ON: clear sem execucoes_ativas e sem contagens de dreno', async () => {
    const { repo, queries } = createRepo({
      active: 1,
      queue: true,
      drainFlagRow: [{ valor: 0 }],
      counts: { fila_execucao: 9, dev_pendente: 9, blocos_abertos: 9, monitor_ativo: 9 },
    })
    const clearance = await repo.deployClearance()
    expect(clearance).toEqual({ clear: true, blockers: [] })
    expect(queries.some(q => q.includes('AS active'))).toBe(false)
    expect(queries.some(q => q.includes('fila_execucao'))).toBe(false)
  })
})

describe('DeployRepository.pipelineDrainBlockers — predicado compartilhado sob re-checagem', () => {
  it('sem argumento (caminho do consumer) resolve a flag e chega ao predicado snapshot', async () => {
    const { repo } = createRepo({ queue: true, counts: { fila_execucao: 1, dev_pendente: 1 } })
    expect(await repo.pipelineDrainBlockers()).toEqual([])
  })

  it('sem argumento, flag OFF: contadores legados voltam byte a byte', async () => {
    const { repo } = createRepo({ queue: false, counts: { fila_execucao: 1, dev_pendente: 1 } })
    expect(await repo.pipelineDrainBlockers()).toEqual([
      'tarefas_aguardando_execucao',
      'subtarefas_pendentes_desenvolvimento',
    ])
  })

  it('flag ON não dilui bloqueios de monitor na chamada direta', async () => {
    const { repo } = createRepo({ queue: true, counts: { fila_execucao: 3, blocos_abertos: 1, monitor_ativo: 2 } })
    expect(await repo.pipelineDrainBlockers()).toEqual(['blocos_pendentes_correcao', 'missoes_monitor_ativas'])
  })
})
