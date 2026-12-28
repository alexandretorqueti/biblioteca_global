// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/**
 * Tarefa Detalhes em Verificação pós deploy — resolução DINÂMICA do limite da lane:
 * precedência override posicional > linha válida persistida > env > default 1, com
 * leitura tolerante a erro (tabela ausente/falha não derruba a auditoria). Testado
 * via pool stub (sem MySQL): o método privado resolveMaxConcurrentEfetivo é chamado
 * por cast — contrato público preservado (campo maxConcurrent inalterado).
 */

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'

function createStubPool(rowsForConfig: unknown[] | null, opts: { throwOnQuery?: boolean } = {}): Pool & { queries: string[] } {
  const queries: string[] = []
  return Object.assign({
    queries,
    query: async (sql: string) => {
      queries.push(String(sql))
      if (opts.throwOnQuery) throw new Error('Table doesn\'t exist')
      if (/motor_configuracoes/i.test(String(sql))) return [rowsForConfig ?? [], []] as never
      return [[], []] as never
    },
  }, {}) as unknown as Pool & { queries: string[] }
}

function buildVerifier(pool: Pool, maxConcurrent?: number): PostDeployVerifier {
  const worker = { executeTask: async () => ({ success: true, response: CONSISTENT, attempts: 1, model: 'm', error: null }) } as unknown as Pick<WorkerLauncher, 'executeTask'>
  const prompts = { resolve: async () => ({ text: 'p', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
  const events = { record: async () => undefined } as unknown as TaskEventSink
  const notifier = { notify: async () => undefined } as unknown as MonitorHumanNotifier
  // Assinatura posicional canônica até maxConcurrent (slot 12).
  return new PostDeployVerifier(
    pool, worker, prompts, events, notifier,
    undefined, undefined, undefined, undefined, undefined, undefined,
    maxConcurrent,
  )
}

async function efetivo(v: PostDeployVerifier): Promise<number> {
  return (v as unknown as { resolveMaxConcurrentEfetivo(): Promise<number> }).resolveMaxConcurrentEfetivo()
}

describe('limite dinâmico da lane pós-deploy (MOTOR_POSTDEPLOY_MAX_CONCURRENT)', () => {
  it('banco válido vence env/default quando não há override posicional', async () => {
    delete process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT
    const pool = createStubPool([{ valor: 3 }])
    const v = buildVerifier(pool) // fallback determinístico = default 1 (sem env)
    expect(v.maxConcurrent).toBe(1) // campo público preservado como snapshot do fallback
    expect(await efetivo(v)).toBe(3) // banco > env > default por avaliação, sem cache
    expect(pool.queries.some(q => q.includes("chave = 'MOTOR_POSTDEPLOY_MAX_CONCURRENT'"))).toBe(true)
  })

  it('aceita string numérica persistida e rejeita valor fora de 1..100 caindo no fallback', async () => {
    delete process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT
    expect(await efetivo(buildVerifier(createStubPool([{ valor: '4' }])))).toBe(4)
    expect(await efetivo(buildVerifier(createStubPool([{ valor: 999 }])))).toBe(1) // inválido → default
    expect(await efetivo(buildVerifier(createStubPool([{ valor: true }])))).toBe(1) // não-numérico → default
  })

  it('env vence o default quando a linha está ausente ou inválida', async () => {
    process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT = '7'
    try {
      const v = buildVerifier(createStubPool([])) // linha ausente
      expect(v.maxConcurrent).toBe(7) // construtor já captura o env no campo (comportamento histórico)
      expect(await efetivo(v)).toBe(7)
      const corrompida = buildVerifier(createStubPool([{ valor: 'abc' }]))
      expect(corrompida.maxConcurrent).toBe(7) // fallback determinístico carrega o env do momento da construção
      expect(await efetivo(corrompida)).toBe(7) // banco inválido ⇒ cai no env/default, nunca em NaN/0
    } finally {
      delete process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT
    }
  })

  it('override posicional explícito tem prioridade máxima e nem consulta o banco', async () => {
    const pool = createStubPool([{ valor: 50 }])
    const v = buildVerifier(pool, 2)
    expect(await efetivo(v)).toBe(2) // override > banco (preserva testes/adaptadores que fixam o limite)
    expect(pool.queries.filter(q => /motor_configuracoes/i.test(q))).toHaveLength(0) // sem query desnecessária
  })

  it('falha de leitura é tolerante: tabela ausente não derruba a auditoria', async () => {
    delete process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT
    const v = buildVerifier(createStubPool(null, { throwOnQuery: true }))
    await expect(efetivo(v)).resolves.toBe(1) // fail-open para o fallback determinístico (default 1)
  })

  it('leitura por avaliação: mudança na linha persistida vale para o próximo ciclo (sem cache)', async () => {
    delete process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT
    let atual: unknown[] = [{ valor: 1 }]
    const pool = Object.assign({
      queries: [] as string[],
      query: async (sql: string) => { if (/motor_configuracoes/i.test(String(sql))) return [atual, []] as never; return [[], []] as never },
    }, {}) as unknown as Pool & { queries: string[] }
    const v = buildVerifier(pool)
    expect(await efetivo(v)).toBe(1)
    atual = [{ valor: 8 }] // "edição" na tela refletida no banco
    expect(await efetivo(v)).toBe(8) // mesma instância, sem cache — efeito imediato no guard da lane
  })
})
