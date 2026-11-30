import { describe, expect, it, vi, afterEach } from 'vitest'

const { connectMock } = vi.hoisted(() => ({ connectMock: vi.fn() }))

vi.mock('amqplib', () => ({
  default: { connect: connectMock },
}))

import { RabbitMqTransport } from '../src/queue/RabbitMqTransport.js'

/**
 * Cenários do incidente de 30/11/2026 00:08 (tarefa 1159).
 *
 * Bug 1 (ghost round): o listener 'close' do canal ANTIGO dispara depois da
 *   nova conexão estabelecida. A correção usa GERAÇÃO DE CONEXÃO: a rodada
 *   aborta somente se uma conexão nova foi estabelecida após o agendamento.
 *   É proibido usar `this.channel != null` como proxy de saúde — quando o
 *   broker cai, o canal morto continua não-nulo e a rodada legítima seria
 *   abortada (o motor nunca reconectaria).
 *
 * Bug 2 (para para sempre): ao esgotar maxReconnectAttempts, o motor deve
 *   agendar nova rodada em 60s com reconnectAttempts=0 — não parar para sempre.
 *
 * Causa raiz real do incidente: `channel.close()` do amqplib REJEITA com
 *   IllegalOperationError ("Channel closed") quando o broker já matou o canal.
 *   O close() antigo lançava antes de `this.channel = null`, então TODAS as
 *   10 tentativas explodiam no close() do canal morto sem nunca chegar ao
 *   connect(). A correção: close() tolerante a falha que sempre limpa o estado.
 *   Por isso os mocks abaixo permitem canal com close() que rejeita.
 */

interface ChannelOpts {
  /** Simula canal já morto pelo broker: amqplib rejeita close() com IllegalOperationError. */
  closeRejects?: boolean
}

function createChannel(opts: ChannelOpts = {}) {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
  return {
    listeners,
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      ;(listeners[event] ??= []).push(fn)
    }),
    off: vi.fn(),
    // Espelha EventEmitter: removeAllListeners zera os handlers registrados.
    removeAllListeners: vi.fn(() => {
      for (const key of Object.keys(listeners)) delete listeners[key]
    }),
    assertExchange: vi.fn().mockResolvedValue(undefined),
    assertQueue: vi.fn().mockResolvedValue({}),
    bindQueue: vi.fn().mockResolvedValue(undefined),
    prefetch: vi.fn().mockResolvedValue(undefined),
    consume: vi.fn().mockResolvedValue(undefined),
    close: opts.closeRejects
      ? vi.fn().mockRejectedValue(new Error('Channel closed'))
      : vi.fn().mockResolvedValue(undefined),
    publish: vi.fn().mockReturnValue(true),
    ack: vi.fn(),
    nack: vi.fn(),
    waitForConfirms: vi.fn().mockResolvedValue(undefined),
  }
}

function createConnection(channel: ReturnType<typeof createChannel>, opts: ChannelOpts = {}) {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
  return {
    listeners,
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      ;(listeners[event] ??= []).push(fn)
    }),
    off: vi.fn(),
    removeAllListeners: vi.fn(() => {
      for (const key of Object.keys(listeners)) delete listeners[key]
    }),
    createConfirmChannel: vi.fn().mockResolvedValue(channel),
    close: opts.closeRejects
      ? vi.fn().mockRejectedValue(new Error('Channel closed'))
      : vi.fn().mockResolvedValue(undefined),
  }
}

function emit(obj: { listeners: Record<string, Array<(...args: unknown[]) => void>> }, event: string, ...args: unknown[]) {
  for (const fn of obj.listeners[event] ?? []) {
    fn(...args)
  }
}

function createTransport(overrides: Partial<ConstructorParameters<typeof RabbitMqTransport>[0]> = {}) {
  return new RabbitMqTransport({
    url: 'amqp://localhost:5672',
    exchange: 'motor',
    prefetch: 5,
    queue: 'motor.commands',
    retryQueue: 'motor.commands.retry',
    deadLetterQueue: 'motor.commands.dlq',
    retryDelayMs: 30_000,
    reconnectDelayMs: 100,
    maxReconnectAttempts: 10,
    initialConnectTimeoutMs: 5000,
    initialConnectRetryDelayMs: 50,
    initialConnectMaxRetryDelayMs: 100,
    ...overrides,
  })
}

function newMessage(overrides: Record<string, unknown> = {}) {
  return {
    messageId: 'msg-test-1',
    correlationId: 'corr-test-1',
    causationId: 'cause-test-1',
    type: 'TEST',
    payload: {},
    attempt: 1,
    ...overrides,
  } as never
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  connectMock.mockReset()
})

describe('RabbitMqTransport reconexão — incidente 1159', () => {
  it('BUG 1: reconecta com sucesso após queda e o close fantasma do canal antigo NÃO derruba a conexão nova', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    // Boot: primeira conexão
    const channel1 = createChannel()
    const connection1 = createConnection(channel1)
    connectMock.mockResolvedValueOnce(connection1)

    const transport = createTransport()
    await transport.connect()
    expect(connectMock).toHaveBeenCalledTimes(1)

    // Broker cai: listeners do canal/conexão antigos disparam.
    // Ponto-chave: channel1 continua NÃO-NULO no estado (ninguém nulifica
    // antes da rodada) — a rodada legítima deve prosseguir mesmo assim.
    emit(channel1, 'close')
    emit(connection1, 'close')

    // Broker voltou: a próxima conexão resolve com channel2/connection2
    const channel2 = createChannel()
    const connection2 = createConnection(channel2)
    connectMock.mockResolvedValue(connection2)

    // Avança o backoff (100ms) + tempo do ciclo assíncrono
    await vi.advanceTimersByTimeAsync(500)

    // Reconexão COMPLETA e BEM-SUCEDIDA (não basta "não reconectar de novo")
    expect(connectMock, 'rodada legítima deve chamar amqp.connect mesmo com canal morto não-nulo').toHaveBeenCalledTimes(2)
    expect(connection2.createConfirmChannel).toHaveBeenCalledTimes(1)
    expect(logSpy.mock.calls.some(c => String(c[0]).includes('reconexão bem-sucedida'))).toBe(true)

    // Os listeners do canal/conexão antigos foram removidos antes do close
    expect(channel1.removeAllListeners).toHaveBeenCalled()
    expect(connection1.removeAllListeners).toHaveBeenCalled()

    // Close fantasma no canal antigo DEPOIS da reconexão (evento atrasado).
    // Com a correção: a rodada é abortada pela GERAÇÃO (conexão nova existe),
    // nunca por `this.channel != null`. A conexão atual não pode ser tocada.
    emit(channel1, 'close')

    await vi.advanceTimersByTimeAsync(5000)

    expect(connectMock.mock.calls.length, 'ghost round não deve disparar novo connect').toBe(2)
    expect(channel2.close, 'ghost round não deve fechar o canal da conexão atual').not.toHaveBeenCalled()
    expect(connection2.close, 'ghost round não deve fechar a conexão atual').not.toHaveBeenCalled()

    // A conexão nova continua viva e operacional (canal atual é o channel2)
    await transport.publish('motor.commands', newMessage())
    expect(channel2.publish).toHaveBeenCalled()
  })

  it('CENÁRIO REAL DO INCIDENTE: channel.close() rejeita (IllegalOperationError) e o transport reconecta mesmo assim', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    // channel1 já está MORTO pelo broker: close() rejeita com
    // IllegalOperationError, exatamente como no log de 30/11 00:08:48.
    const channel1 = createChannel({ closeRejects: true })
    const connection1 = createConnection(channel1)
    connectMock.mockResolvedValueOnce(connection1)

    const transport = createTransport()
    await transport.connect()
    expect(connectMock).toHaveBeenCalledTimes(1)

    // Broker cai (o canal morto dispara 'close' nos listeners)
    emit(channel1, 'close')
    emit(connection1, 'close')

    // Broker volta imediatamente com canal/conexão novos
    const channel2 = createChannel()
    const connection2 = createConnection(channel2)
    connectMock.mockResolvedValue(connection2)

    await vi.advanceTimersByTimeAsync(500)

    // Antes da correção: as 10 tentativas explodiam em "falha na reconexão:
    // IllegalOperationError: Channel closed" e NUNCA chegavam ao connect().
    expect(errorSpy.mock.calls.some(c => String(c).includes('falha na reconexão')), 'close do canal morto não pode derrubar a rodada').toBe(false)
    expect(connectMock, 'reconexão deve chegar ao amqp.connect apesar do close rejeitado').toHaveBeenCalledTimes(2)
    expect(logSpy.mock.calls.some(c => String(c[0]).includes('reconexão bem-sucedida'))).toBe(true)

    // Estado limpo: o canal morto foi substituído (publicação cai no canal novo)
    await transport.publish('motor.commands', newMessage())
    expect(channel2.publish).toHaveBeenCalled()
    expect(channel1.publish, 'canal morto não pode continuar como canal atual').not.toHaveBeenCalled()
  })

  it('BUG 2: ao esgotar maxReconnectAttempts, agenda nova rodada em 60s com contador zerado e reconecta quando o broker volta', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    // initialConnectTimeoutMs CURTO: cada rodada de reconexão esgota o
    // connectWithRetry em ~100ms de tempo fake, sem engolir o cenário todo
    // dentro do loop de bootstrap (orçamento longo consumiria os timers).
    const transport = createTransport({
      maxReconnectAttempts: 3,
      initialConnectTimeoutMs: 100,
      initialConnectRetryDelayMs: 20,
      initialConnectMaxRetryDelayMs: 40,
      reconnectDelayMs: 100,
    })

    // Boot OK
    const channel1 = createChannel()
    const connection1 = createConnection(channel1)
    connectMock.mockResolvedValueOnce(connection1)
    await transport.connect()
    expect(connectMock).toHaveBeenCalledTimes(1)

    // Broker fica indisponível: todo amqp.connect() rejeita
    connectMock.mockRejectedValue(new Error('ECONNREFUSED'))

    // Queda: listeners disparam scheduleReconnect
    emit(channel1, 'close')
    emit(connection1, 'close')

    // Avança até esgotar as 3 tentativas e ver o log de esgotamento
    let sawExhaustion = false
    for (let i = 0; i < 50 && !sawExhaustion; i++) {
      await vi.advanceTimersByTimeAsync(500)
      sawExhaustion = errorSpy.mock.calls.some(c => String(c[0]).includes('máximo de tentativas'))
    }
    expect(sawExhaustion, 'esperava "máximo de tentativas" no console.error').toBe(true)

    const connectCallsAtExhaustion = connectMock.mock.calls.length

    // Broker volta DEPOIS do esgotamento
    const channel2 = createChannel()
    const connection2 = createConnection(channel2)
    connectMock.mockResolvedValueOnce(connection2)

    // A nova rodada deve disparar em ~60s (não "para sempre")
    await vi.advanceTimersByTimeAsync(70_000)

    expect(connectMock.mock.calls.length, 'após esgotar, o motor deve tentar de novo em 60s').toBeGreaterThan(connectCallsAtExhaustion)
    expect(connection2.createConfirmChannel, 'a nova rodada deve estabelecer conexão').toHaveBeenCalled()
    expect(logSpy.mock.calls.some(c => String(c[0]).includes('reconexão bem-sucedida'))).toBe(true)

    // Conexão nova está operacional
    await transport.publish('motor.commands', newMessage())
    expect(channel2.publish).toHaveBeenCalled()
  })
})
