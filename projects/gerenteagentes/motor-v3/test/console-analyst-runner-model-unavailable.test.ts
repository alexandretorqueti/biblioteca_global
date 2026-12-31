// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'

/**
 * O método `isModelUnavailable` é privado, mas podemos testá-lo indiretamente
 * verificando se o `modelFailureRecorder` é chamado quando o modelo falha com
 * erros que indicam indisponibilidade/instabilidade.
 *
 * Para testes diretos, usamos um proxy para acessar o método privado.
 */
describe('ConsoleAnalystRunner — isModelUnavailable', () => {
  const runner = new ConsoleAnalystRunner(
    {
      createSession: async () => ({ sessionId: 's1', sessionKey: 'k1', agentId: 'a1' }),
      sendMessage: async () => {},
      getSessionStatus: async () => ({ isComplete: true, lastResponse: 'ok' }),
    },
    { timeoutMs: 1000, pollIntervalMs: 100 },
  )

  // Acessa o método privado via type assertion
  const isModelUnavailable = (runner as unknown as { isModelUnavailable: (error: Error) => boolean }).isModelUnavailable.bind(runner)

  it('detecta erros HTTP de autenticação/quota', () => {
    expect(isModelUnavailable(new Error('Console HTTP 401: Unauthorized'))).toBe(true)
    expect(isModelUnavailable(new Error('Console HTTP 403: Forbidden'))).toBe(true)
    expect(isModelUnavailable(new Error('Console HTTP 404: Not Found'))).toBe(true)
    expect(isModelUnavailable(new Error('Console HTTP 429: Too Many Requests'))).toBe(true)
  })

  it('detecta erros de quota e billing', () => {
    expect(isModelUnavailable(new Error('quota exceeded'))).toBe(true)
    expect(isModelUnavailable(new Error('rate limit reached'))).toBe(true)
    expect(isModelUnavailable(new Error('credit insufficient'))).toBe(true)
    expect(isModelUnavailable(new Error('billing error'))).toBe(true)
  })

  it("'timed out' sem evidência estruturada NÃO promove (task-urg-phantom-session-5458)", () => {
    // Regra da correção urgente: timeout de run do Gateway é budget/run_timeout, não culpa do provedor.
    expect(isModelUnavailable(new Error('Gateway request timed out: sessions.create'))).toBe(false)
    expect(isModelUnavailable(new Error('timeout waiting for response'))).toBe(false)
    expect(isModelUnavailable(new Error('Timeout aguardando análise da tarefa'))).toBe(false)
  })

  it('detecta modelo indisponível', () => {
    expect(isModelUnavailable(new Error('model not found: deepseek-v4'))).toBe(true)
    expect(isModelUnavailable(new Error('model not allowed for this project'))).toBe(true)
    expect(isModelUnavailable(new Error('modelo indisponível'))).toBe(true)
    expect(isModelUnavailable(new Error('Modelo Indisponível temporariamente'))).toBe(true)
  })

  it('NÃO detecta mais texto ambíguo como culpa do provedor (task-urg-phantom-session-5458)', () => {
    // Regra da correção urgente: 'concluiu sem resposta', 'sem resposta', 'empty response',
    // 'no response' não são evidência de provedor — saíram da regex. Se caírem no catch,
    // seguem a regra 3 (unknown após esgotar continuações), nunca promoção imediata.
    expect(isModelUnavailable(new Error('Analista concluiu sem resposta'))).toBe(false)
    expect(isModelUnavailable(new Error('O modelo retornou sem resposta'))).toBe(false)
    expect(isModelUnavailable(new Error('empty response from model'))).toBe(false)
    expect(isModelUnavailable(new Error('no response received'))).toBe(false)
  })

  it("'timed out' NUNCA promove, nem com evidência estruturada (task-p2-1441 sub 3 / Desvio 5a)", () => {
    // Desvio 5a (complementa a #1434): paredes de tempo/interrupção não são
    // indisponibilidade de provedor — TODAS as patterns de timeout saíram da
    // regex, inclusive a evidência estruturada ('finishReason'/'stop_reason').
    // Parede de tempo é budget (run_timeout) e pertence à MESMA sessão.
    const bareTimeout = new Error('Request timed out after 3600s') as Error & { evidence?: string }
    expect(isModelUnavailable(bareTimeout)).toBe(false)
    const withEvidence = Object.assign(
      new Error('Gateway timeout durante execução'),
      { cause: new Error('finishReason: max_tokens'), evidence: 'stop_reason=max_tokens finishReason=timeout provider=gateway' },
    ) as unknown as Error & { evidence?: string }
    expect(isModelUnavailable(withEvidence)).toBe(false)
    expect(isModelUnavailable(new Error('Run timeout'))).toBe(false)
  })

  it('rejeita erros genéricos de análise', () => {
    expect(isModelUnavailable(new Error('Analista não confirmou o bloco 1/3'))).toBe(false)
    expect(isModelUnavailable(new Error('Resposta não atende ao contrato'))).toBe(false)
    expect(isModelUnavailable(new Error('Console não retornou sessionId'))).toBe(false)
  })
})
