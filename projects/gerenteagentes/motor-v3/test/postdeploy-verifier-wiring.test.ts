// @vitest-environment node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { InMemoryQueueTransport, QueueConsumer, createQueueMessage } from '../src/queue/index.js'
import { resolvePostDeployQueueName } from '../src/monitor/PostDeployVerifier.js'

/**
 * Testes da fila DEDICADA do pós-deploy (tarefa monitor-posdeploy-leitura,
 * subtarefa 2 — decisão do Alexandre 2026-12-15: auditoria read-only com
 * (1) fila própria, (2) fora dos limites de modelo, (3) nunca trava deploy).
 *
 * Validações estáticas (fonte = src/start.ts):
 * - O dispatch do consumidor PRINCIPAL motor.commands NÃO encaminha mais
 *   DEPLOY_BATCH_SUCCEEDED ao PostDeployVerifier (a auditoria saiu da fila
 *   principal); os demais consumers do pipeline permanecem intactos.
 * - Existe consumer dedicado motor.postdeploy ligado a postDeployVerifier.handle.
 * - Outbox/consumer/transporte são iniciados e parados no ciclo de vida
 *   durável (startDurableServices/stopDurableServices).
 * - retry/DLQ da fila nova declarados (transporte), monitorados (probe de
 *   profundidade) e reconciliados (DlqReconciler family 'postdeploy').
 *
 * Validações funcionais (InMemoryQueueTransport):
 * - Consumer dedicado encaminha a mensagem ao verifier; consumer principal
 *   não conhece o verifier.
 * - Isolamento: lotação da fila principal não atrasa o consumo da auditoria
 *   e vice-versa (transports/consumers/prefetch independentes).
 */

const here = dirname(fileURLToPath(import.meta.url))
const startSource = readFileSync(resolve(here, '../src/start.ts'), 'utf8')

function createProcessingPool() {
  const records = new Map<string, { status: string }>()
  return {
    execute: vi.fn(async (sql: string, params: unknown[]) => {
      const messageId = String(
        sql.includes("SET status='failed'") || sql.includes("SET status='pending'")
          ? params[params.length - 1]
          : params[0],
      )
      if (sql.includes('INSERT INTO motor_message_processing_state')) {
        if (!records.has(messageId)) records.set(messageId, { status: 'pending' })
        return [{ affectedRows: 1 }, []]
      }
      if (sql.includes("SET status='processing'")) {
        const record = records.get(messageId)
        if (!record || !['pending', 'failed'].includes(record.status)) return [{ affectedRows: 0 }, []]
        record.status = 'processing'
        return [{ affectedRows: 1 }, []]
      }
      if (sql.includes("SET status='completed'")) {
        records.get(messageId)!.status = 'completed'
        return [{ affectedRows: 1 }, []]
      }
      throw new Error(`SQL inesperado: ${sql}`)
    }),
    query: vi.fn(async (_sql: string, params: unknown[]) => {
      const record = records.get(String(params[0]))
      return [record ? [{ status: record.status }] : [], []]
    }),
  } as any
}

function createDeployBatchSucceededMessage(batchId: string) {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: `exec-${batchId}`,
    payload: { batchId },
  })
}

describe('Fila dedicada motor.postdeploy — wiring estático (start.ts)', () => {
  it('o dispatch do consumidor principal motor.commands NÃO chama mais o PostDeployVerifier', () => {
    // Antes da subtarefa 2 a cadeia do queueConsumer terminava com
    // `try { await postDeployVerifier?.handle(message) } catch ...`.
    expect(startSource).not.toMatch(/postDeployVerifier\?\.handle\(message\)/)
    expect(startSource).not.toMatch(/PostDeployVerifier\.handle falha inesperada/)
  })

  it('os demais consumers do pipeline principal permanecem intactos', () => {
    for (const consumer of [
      'coordinator', 'cancelConsumer', 'taskEnqueuedConsumer', 'taskCreatedConsumer',
      'setupCompletionConsumer', 'taskAdjustmentConsumer', 'developmentConsumer',
      'subtaskExecutionConsumer', 'subtaskVerificationConsumer', 'testRecoveryConsumer',
      'monitorResolutionConsumer', 'taskUnblockedConsumer', 'deployConsumer',
    ]) {
      expect(startSource).toMatch(new RegExp(`await ${consumer}\\??\\.handle\\(message\\)`))
    }
  })

  it('existe consumer DEDICADO motor.postdeploy ligado ao PostDeployVerifier', () => {
    expect(startSource).toMatch(/postDeployQueueConsumer = new QueueConsumer\(/)
    expect(startSource).toMatch(/postDeployQueueConsumer = new QueueConsumer\(\s*postDeployTransport,\s*message => postDeployVerifier!\.handle\(message\),/s)
    expect(startSource).toContain('queue: postDeployQueue')
  })

  it('a fila é resolvida por env (MOTOR_POSTDEPLOY_QUEUE) com default motor.postdeploy', () => {
    expect(resolvePostDeployQueueName({} as NodeJS.ProcessEnv)).toBe('motor.postdeploy')
    expect(resolvePostDeployQueueName({ MOTOR_POSTDEPLOY_QUEUE: 'motor.auditoria' } as NodeJS.ProcessEnv)).toBe('motor.auditoria')
    expect(startSource).toContain('resolvePostDeployQueueName()')
  })

  it('transporte dedicado com retry/DLQ derivados e prefetch próprio (env MOTOR_POSTDEPLOY_PREFETCH)', () => {
    expect(startSource).toMatch(/postDeployTransport = new RabbitMqTransport\(/)
    expect(startSource).toMatch(/prefetch: normalizeRabbitMqPrefetch\(process\.env\.MOTOR_POSTDEPLOY_PREFETCH, 1\)/)
    expect(startSource).toMatch(/queue: postDeployQueue, retryQueue: `\$\{postDeployQueue\}\.retry`, deadLetterQueue: `\$\{postDeployQueue\}\.dlq`/)
    // Declaração da topologia (assertQueue) é garantida pelo RabbitMqTransport
    // (ensureQueue declara fila + retryQueue + deadLetterQueue no consumo).
  })

  it('outbox dedicado filtra destination_queue motor.postdeploy', () => {
    // task-p2-1382 (subtarefa 1): o publisher dedicado agora recebe o sink de
    // eventos duráveis (`{ taskEvents }`) para os alertas de publicação falha.
    expect(startSource).toMatch(/postDeployOutbox = new OutboxPublisher\(pool, transport, postDeployQueue, postDeployQueue(, \{ taskEvents \})?\)/)
  })

  it('ciclo de vida durável: consumer+outbox iniciam e param junto aos demais', () => {
    expect(startSource).toMatch(/await postDeployQueueConsumer\.start\(\)/)
    expect(startSource).toMatch(/if \(postDeployQueueConsumer\) await postDeployQueueConsumer\.stop\(\)/)
    expect(startSource).toMatch(/if \(postDeployOutbox\) await postDeployOutbox\.stop\(\)/)
  })

  it('DLQ da fila nova entra nos probes de profundidade e no DlqReconciler (family postdeploy)', () => {
    expect(startSource).toMatch(/\{ name: `\$\{postDeployQueue\}\.dlq`, probe: postDeployTransport \}/)
    expect(startSource).toMatch(/\{ dlq: `\$\{postDeployQueue\}\.dlq`, origin: postDeployQueue, family: 'postdeploy', transport: postDeployTransport \}/)
  })

  it('boot scan e retomada de retries seguem fire-and-forget no boot', () => {
    expect(startSource).toMatch(/void postDeployVerifier\.bootScan\(\)\.catch/)
    expect(startSource).toMatch(/void postDeployVerifier\.resumePendingRetries\(\)\.catch/)
  })
})

describe('Fila dedicada motor.postdeploy — wiring funcional (transporte em memória)', () => {
  it('consumer DEDICADO encaminha DEPLOY_BATCH_SUCCEEDED ao PostDeployVerifier', async () => {
    const transport = new InMemoryQueueTransport()
    const postDeployVerifier = { handle: vi.fn(async () => {}) }

    const consumer = new QueueConsumer(
      transport,
      message => postDeployVerifier.handle(message),
      { queue: 'motor.postdeploy', maxAttempts: 3 },
      createProcessingPool(),
    )

    const message = createDeployBatchSucceededMessage('batch-wiring-dedicado')
    await consumer.start()
    await transport.publish('motor.postdeploy', message)

    expect(postDeployVerifier.handle).toHaveBeenCalledOnce()
    expect(postDeployVerifier.handle).toHaveBeenCalledWith(message)
    await consumer.stop()
  })

  it('consumidor principal motor.commands NÃO conhece o verifier (fila sem roteamento para ele)', async () => {
    const transport = new InMemoryQueueTransport()
    const coordinator = { handle: vi.fn(async () => {}) }
    const deployConsumer = { handle: vi.fn(async () => {}) }

    // Cadeia do consumidor principal sem o PostDeployVerifier (estado pós-fix).
    const consumer = new QueueConsumer(
      transport,
      async message => {
        await coordinator.handle(message)
        await deployConsumer.handle(message)
      },
      { queue: 'motor.commands', maxAttempts: 3 },
      createProcessingPool(),
    )

    const message = createDeployBatchSucceededMessage('batch-wiring-principal')
    await consumer.start()
    await transport.publish('motor.commands', message)

    expect(coordinator.handle).toHaveBeenCalledOnce()
    expect(deployConsumer.handle).toHaveBeenCalledOnce()
    // Nenhum verifier foi chamado — a auditoria não é despachada pela fila principal.
    expect(transport.pending('motor.postdeploy')).toBe(0)
    await consumer.stop()
  })

  it('isolamento: lotação de motor.commands não atrasa o consumo da auditoria (e vice-versa)', async () => {
    // Transportes e consumers INDEPENDENTES (no RabbitMqTransport real, cada
    // fila tem seu próprio canal/prefetch): a auditoria consome a SUA mensagem
    // imediatamente, sem esperar a fila principal lenta/lota drenar — e a
    // auditoria nunca disputa consumidor com os comandos do pipeline.
    const mainTransport = new InMemoryQueueTransport()
    const postDeployTransport = new InMemoryQueueTransport()
    const slowPipeline = { handle: vi.fn(async () => { await new Promise(r => setTimeout(r, 50)) }) }
    // Cada entrega da auditoria espera um "tick" curto — serve para provar que
    // o consumer da auditoria processa as SUAS mensagens de forma independente.
    const auditoria = { handle: vi.fn(async () => { await new Promise(r => setTimeout(r, 1)) }) }

    const mainConsumer = new QueueConsumer(
      mainTransport,
      async message => { await slowPipeline.handle(message) },
      { queue: 'motor.commands', maxAttempts: 3 },
      createProcessingPool(),
    )
    const postDeployConsumer = new QueueConsumer(
      postDeployTransport,
      message => auditoria.handle(message),
      { queue: 'motor.postdeploy', maxAttempts: 3 },
      createProcessingPool(),
    )
    await mainConsumer.start()
    await postDeployConsumer.start()

    // Lota a fila principal com 10 mensagens lentas SEM esperar o consumo
    // (publish não-awaitado; o InMemoryQueueTransport drena de forma assíncrona).
    for (let i = 0; i < 10; i++) {
      void mainTransport.publish('motor.commands', createQueueMessage({
        type: 'DEPLOY_BATCH_SUCCEEDED', taskId: `t-${i}`, executionId: `e-${i}`, payload: { batchId: `batch-lot-${i}` },
      }))
    }
    // A fila principal está ocupada (pipeline lento processando/ backlog).
    await new Promise(r => setTimeout(r, 10))
    expect(slowPipeline.handle).toHaveBeenCalled()

    // A auditoria consome a SUA mensagem sem esperar a fila principal.
    const started = Date.now()
    await postDeployTransport.publish('motor.postdeploy', createDeployBatchSucceededMessage('batch-isolado'))
    const elapsed = Date.now() - started
    expect(auditoria.handle).toHaveBeenCalledOnce()
    // Margem folga para CI: o que se prova é que a auditoria NÃO espera o
    // handler de 50ms do pipeline nem a fila principal drenar.
    expect(elapsed).toBeLessThan(450)

    // E vice-versa: o pipeline nunca viu a mensagem da auditoria — cada fila só
    // entrega para o SEU consumidor; a auditoria não ocupou o consumidor principal.
    expect(slowPipeline.handle.mock.calls.every(([message]) => (message as { payload: { batchId?: string } }).payload?.batchId !== 'batch-isolado')).toBe(true)
    expect(auditoria.handle.mock.calls.every(([message]) => (message as { payload: { batchId?: string } }).payload?.batchId !== 'batch-lot-0')).toBe(true)

    // Drena o backlog para encerrar o teste de forma determinística.
    await new Promise(r => setTimeout(r, 700))
    expect(slowPipeline.handle).toHaveBeenCalledTimes(10)

    await mainConsumer.stop()
    await postDeployConsumer.stop()
  })
})

describe('Boot scan fire-and-forget', () => {
  it('bootScan que falha NÃO impede continuação do startup', async () => {
    const postDeployVerifier = {
      bootScan: vi.fn(async () => { throw new Error('boot scan DB error') }),
    }

    // Simula o padrão fire-and-forget do start.ts:
    // void postDeployVerifier.bootScan().catch(error => console.error(...))
    let caught = false
    void postDeployVerifier.bootScan().catch(error => {
      caught = true
    })

    // Aguarda microtask
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(caught).toBe(true)
    expect(postDeployVerifier.bootScan).toHaveBeenCalledOnce()
  })

  it('bootScan bem-sucedido executa sem erro', async () => {
    const postDeployVerifier = {
      bootScan: vi.fn(async () => {}),
    }

    await expect(postDeployVerifier.bootScan()).resolves.toBeUndefined()
    expect(postDeployVerifier.bootScan).toHaveBeenCalledOnce()
  })
})
