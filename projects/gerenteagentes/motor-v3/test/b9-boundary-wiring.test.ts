import { describe, expect, it, vi } from 'vitest'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/MySqlTaskCoordinatorRepository.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { RealtimeOutboxDispatcher } from '../src/realtime/RealtimeOutboxDispatcher.js'
import { RealtimeMutationBoundary } from '../src/realtime/RealtimeMutationBoundary.js'

/**
 * task-p2-1298/2214 (B9): wiring honesto — os repositórios do Motor aceitam
 * exclusivamente a fronteira durável. Antes, o construtor aceitava o publisher
 * legado e o CONVERTIA silenciosamente em um `new RealtimeMutationBoundary(pool)`
 * próprio; o start passava justamente o publisher, então (1) o objeto injetado
 * nunca era usado e (2) a projeção B6 de histórico ficava desligada em
 * produção (ramo `if (this.realtimePublisher) return Promise.resolve()`).
 */
function poolStub() {
  return {
    query: vi.fn(async () => [[] as unknown[]]),
    getConnection: vi.fn(async () => ({
      query: vi.fn(async () => [[] as unknown[]]),
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
    })),
  } as any
}

function boundaryFake() {
  return {
    append: vi.fn(async () => undefined),
    appendChatMessage: vi.fn(async () => undefined),
    projetarFatoHistorico: vi.fn(async () => undefined),
  }
}

describe('B9 — construtores honestos (task-p2-1298/2214)', () => {
  it('coordinator usa a instância de fronteira recebida, sem conversão silenciosa', async () => {
    const boundary = boundaryFake()
    const repository = new MySqlTaskCoordinatorRepository(poolStub(), boundary as never)
    expect((repository as any).realtime).toBe(boundary)
    // sem publisher legado: a projeção de histórico passa pela fronteira injetada
    await (repository as any).projetarHistorico({
      insertId: 77, taskId: 42, tarefaExternalId: 'task-p2-42',
      evento: 'started', ator: 'motor', origem: 'motor', payload: {},
    })
    expect(boundary.projetarFatoHistorico).toHaveBeenCalledWith(expect.objectContaining({ insertId: 77, taskId: 42 }))
  })

  it('repository de execução usa a fronteira recebida; sem argumento cai no default durável', () => {
    const pool = poolStub()
    const boundary = boundaryFake()
    const repository = new MySqlDevelopmentExecutionRepository(pool, boundary as never)
    expect((repository as any).realtime).toBe(boundary)
    const autonomo = new MySqlDevelopmentExecutionRepository(pool)
    expect((autonomo as any).realtime).toBeInstanceOf(RealtimeMutationBoundary)
  })

  it('dispatcher só reivindica linhas pendentes/falhas — publicadas nunca são re-entregues (par do B12)', async () => {
    const queries: string[] = []
    const pool = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        return [[] as unknown[]]
      }),
    } as any
    const dispatcher = new RealtimeOutboxDispatcher(pool, { endpoint: 'http://api/ingress', token: 't' })
    await dispatcher.flush()
    const claim = queries.find((sql) => sql.includes('FROM realtime_event_outbox'))
    expect(claim).toBeDefined()
    expect(claim).toContain("delivery_status IN ('pending', 'failed')")
    // task-p2-1359 (subtarefa 1): cadência por linha — next_attempt_at no futuro nunca é selecionada.
    expect(claim).toMatch(/next_attempt_at IS NULL OR o\.next_attempt_at <= NOW\(\)/)
  })
})
