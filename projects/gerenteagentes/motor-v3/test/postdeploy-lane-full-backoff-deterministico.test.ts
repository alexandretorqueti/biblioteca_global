// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PostDeployVerifier,
  LANE_FULL_PREFIX,
  POSTDEPLOY_LANE_RETRY_DELAY_ENV,
  POSTDEPLOY_LANE_RETRY_MAX_DELAY_ENV,
  resolvePostDeployLaneRetryDelayMs,
  resolvePostDeployLaneRetryMaxDelayMs,
  laneFullDelayMs,
} from '../src/monitor/PostDeployVerifier.js'
import type { QueueMessage } from '../src/queue/index.js'

/**
 * Subtarefa 3 (tarefa pos-deploy postdeploy-2fc137af-1346-high) — TESTES
 * DETERMINÍSTICOS do backoff com teto e da notificação de exaustão.
 *
 * Irmãos de escopo (não substituídos, complementados):
 *  • postdeploy-lane-full-backoff-helpers.test.ts — matemática pura dos helpers;
 *  • postdeploy-lane-full-columns-vivas-mysql.test.ts / -stuck-notification-mysql
 *    .test.ts — integração contra MySQL real (ambiente scratch).
 * Esta spec fecha o mesmo contrato SEM banco e SEM relógio real: pool fake
 * (router por SQL, espelhando postdeploy-verifier-subtask4.test.ts) com as
 * colunas da 0143, e `vi.useFakeTimers()`/`setSystemTime` para o caminho de
 * fallback (setTimeout). Assim o gate fica verde/passivo por valor esperado,
 * não por disponibilidade de disco.
 *
 * Contratos provados (critérios de aceite da subtarefa):
 *  (a) curva laneFullDelayMs 30s→60→120→240→480→900 com teto em steps grandes;
 *      base/teto custom via construtor; env inválido → default (30s / 15min);
 *  (b) N ciclos lane-full com pool fake: atraso gravado = delay do nível do
 *      backoff (NUNCA fixo na base), UMA linha lógica rearmada, exatamente um
 *      evento `postdeploy_lane_stuck` na primeira saturação (ciclos exaustos
 *      seguintes não re-notificam);
 *  (c) fallback sem outbox (postDeployTransport + setTimeout) usa o MESMO delay
 *      exponencial (fire só no instante agora+delay, timestamp da mensagem
 *      = agora + delay do nível);
 *  (d) regressão anti-spam: linhas de auditoria em mudança de estado visível
 *      permanecem ⌊log2 N⌋+1 em N ciclos (a transição stuck coincide com o
 *      passo de nível, não soma linha extra);
 *  (e) `lane_defer_count`/`lane_last_defer_at` gravados a cada ciclo (UPDATE
 *      com NOW() na linha da verificação — fake pool com as colunas da 0143).
 *
 * Anti-regressão por construção: os valores esperados são literais por passo
 * (não importam o estado atual da fórmula), e os eventos/log são contados por
 * nome/razão — se alguém voltar o timestamp para delay fixo, (b)/(c) falham;
 * se remover o produtor de `postdeploy_lane_stuck`, (b) falha.
 */

/** Linha viva do outbox fake (chave lógica type+task_id+correlation_id, 0094). */
interface FakeOutboxRow {
  messageId: string
  executionId: string
  correlationId: string
  deferCount: number
  /** delaySec do último rearm (INTERVAL do DATE_ADD) — o atraso efetivo do ciclo. */
  delaySec: number
}

interface FakeState {
  outbox: Map<string, FakeOutboxRow>
  /** linhas motor_postdeploy_verifications (batch_id → colunas da 0143). */
  verifications: Map<string, { lane_defer_count: number; defer_age_ticks: number }>
  logRows: Array<Record<string, unknown>>
  events: Array<{ taskId: string; evento: string; payload: Record<string, unknown> }>
  updates0143: Array<{ sql: string; params: unknown[] }>
}

function createFakeState(): FakeState {
  return { outbox: new Map(), verifications: new Map(), logRows: [], events: [], updates0143: [] }
}

/**
 * Pool fake com router por SQL cobrindo exatamente as consultas do caminho
 * lane-full de PostDeployVerifier (reemitLaneFull → upsertLaneFullDeferral /
 * persistLaneDeferCount / readVerificationLaneDeferCount / resolveLaneEventTaskId).
 * Sem MySQL: o teste é determinístico e não depende de disco/fuso.
 */
function createFakePool(state: FakeState) {
  const keyOf = (type: string, taskId: string, correlationId: string) => `${type}|${taskId}|${correlationId}`
  return {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const s = sql.toLowerCase()
      const p = (params ?? []) as unknown[]

      // SELECT defer_count ... FROM motor_outbox WHERE ... correlation_id IN (?)
      if (s.includes('select defer_count from motor_outbox')) {
        const [, taskId, correlations] = p as [string, string, string[]]
        const wanted = Array.isArray(correlations) ? correlations : [correlations]
        const matches = [...state.outbox.entries()]
          .filter(([key, row]) => key.endsWith(`|${taskId}|${row.correlationId}`) && wanted.includes(row.correlationId))
          .map(([, row]) => ({ defer_count: row.deferCount }))
          .sort((a, b) => b.defer_count - a.defer_count)
          .slice(0, 1)
        return [matches, []]
      }

      // INSERT ... FROM motor_outbox ... ON DUPLICATE KEY UPDATE (rearm)
      if (s.includes('insert into motor_outbox')) {
        const [messageId, type, , taskId, executionId, , delaySec, correlationId, , deferCountInsert] = p as [
          string, string, string, string, string, string, number, string, string | null, number, number,
        ]
        const key = keyOf(type, taskId, correlationId)
        const existing = state.outbox.get(key)
        if (existing) {
          existing.messageId = messageId
          existing.executionId = executionId
          existing.delaySec = delaySec
          existing.deferCount = existing.deferCount + 1
        } else {
          state.outbox.set(key, {
            messageId, executionId, correlationId,
            delaySec, deferCount: deferCountInsert,
          })
        }
        return [{ affectedRows: existing ? 2 : 1 }, []]
      }

      // DELETE ... motor_outbox ... correlation_id LIKE 'âncora%' AND <> atual
      if (s.includes('delete from motor_outbox')) {
        const [, taskId, , likePattern, notEqual] = p as [string, string, string, string, string]
        const prefix = likePattern.endsWith('%') ? likePattern.slice(0, -1) : likePattern
        for (const [key, row] of [...state.outbox.entries()]) {
          if (!key.endsWith(`|${taskId}|${row.correlationId}`)) continue
          if (row.correlationId.startsWith(prefix) && row.correlationId !== notEqual) {
            state.outbox.delete(key)
          }
        }
        return [{ affectedRows: 0 }, []]
      }

      // UPDATE motor_postdeploy_verifications SET lane_defer_count..., lane_last_defer_at = NOW()
      if (s.includes('update motor_postdeploy_verifications')) {
        const [step, batchId] = p as [number, string]
        state.updates0143.push({ sql, params: p })
        const current = state.verifications.get(batchId) ?? { lane_defer_count: 0, defer_age_ticks: 0 }
        state.verifications.set(batchId, { lane_defer_count: step, defer_age_ticks: current.defer_age_ticks })
        return [{ affectedRows: 1 }, []]
      }

      // SELECT lane_defer_count FROM motor_postdeploy_verifications WHERE batch_id = ?
      if (s.includes('select lane_defer_count from motor_postdeploy_verifications')) {
        const [batchId] = p as [string]
        const row = state.verifications.get(batchId)
        return [row ? [{ lane_defer_count: row.lane_defer_count }] : [], []]
      }

      // resolveLaneEventTaskId: deploy_requests JOIN tarefas → sem tarefa (fail-open batch:<id>)
      if (s.includes('deploy_requests') && s.includes('tarefas')) {
        return [[], []]
      }

      return [[], []]
    }),
  }
}

function createLogger(state: FakeState) {
  return {
    append: vi.fn(async (entry: Record<string, unknown>) => {
      state.logRows.push(entry)
    }),
  }
}

function createEventSink(state: FakeState) {
  return {
    record: vi.fn(async (taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => {
      state.events.push({ taskId, evento, payload: payload ?? {} })
    }),
  }
}

/**
 * Assinatura posicional do construtor (documentada nos testes irmãos):
 * pool, worker, prompts, events, notifier, logger, timeoutMs, maxRetries,
 * maxCorrections, consoleApi, queueName, maxConcurrent, laneRetryDelayMs,
 * transport, timeoutCeiling, rescueConsoleApi, heartbeatStaleSeconds,
 * leaseHeartbeatStaleSeconds, instanceIdOverride, localMissionFloorMs,
 * laneRetryMaxDelayMs.
 */
function verifierArgs(opts: {
  pool: unknown
  events: unknown
  logger: unknown
  laneRetryDelayMs?: number
  laneRetryMaxDelayMs?: number
  postDeployTransport?: unknown
}): never[] {
  return [
    opts.pool,
    { executeTask: async () => ({ success: true, response: '', attempts: 1, model: 'test-model', error: null }) } as never,
    { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as never,
    opts.events as never,
    { notify: async () => undefined } as never,
    opts.logger as never,
    undefined, // timeoutMs
    undefined, // maxRetries
    undefined, // maxCorrectionsPerTask
    undefined, // consoleApi
    'motor.postdeploy', // queueName (explícito: não depender de env no gate)
    1, // maxConcurrent
    opts.laneRetryDelayMs,
    opts.postDeployTransport,
    undefined, undefined, undefined, undefined, undefined, undefined,
    opts.laneRetryMaxDelayMs,
  ] as never[]
}

function createMessage(batchId: string, overrides?: Partial<QueueMessage>): QueueMessage {
  return {
    messageId: `msg-${batchId}-seed`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: '',
    executionId: `exec-${batchId}-seed`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
    ...overrides,
  }
}

/** Acesso ao método privado sob teste (mesmo padrão dos irmãos spam-dedupe/stuck). */
function reemit(verifier: PostDeployVerifier, message: QueueMessage): Promise<void> {
  return (verifier as unknown as {
    reemitLaneFull(message: QueueMessage, state?: { reasonCode?: string; extraTokens?: string[] }): Promise<void>
  }).reemitLaneFull(message)
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('(a) curva de delay: valores literais por passo, construtor e env', () => {
  it('curva canônica base 30s / teto 15min: 30→60→120→240→480→900 e teto em steps grandes', () => {
    const casos: Array<[number, number]> = [
      [1, 30_000], [2, 60_000], [3, 60_000], [4, 120_000], [7, 120_000],
      [8, 240_000], [15, 240_000], [16, 480_000], [31, 480_000],
      [32, 900_000], [33, 900_000], [64, 900_000], [1000, 900_000],
    ]
    for (const [step, esperado] of casos) {
      expect(laneFullDelayMs(step, 30_000, 900_000), `step ${step}`).toBe(esperado)
    }
  })

  it('base e teto custom pelo construtor ficam visíveis nos campos do verifier', () => {
    const state = createFakeState()
    const verifier = new PostDeployVerifier(...verifierArgs({
      pool: createFakePool(state), events: createEventSink(state), logger: createLogger(state),
      laneRetryDelayMs: 5_000, laneRetryMaxDelayMs: 20_000,
    }))
    expect(verifier.laneRetryDelayMs).toBe(5_000)
    expect(verifier.laneRetryMaxDelayMs).toBe(20_000)
  })

  it('env inválido/ausente cai no default (30s base / 15min teto) nos dois slots', () => {
    vi.stubEnv(POSTDEPLOY_LANE_RETRY_DELAY_ENV, 'abc')
    vi.stubEnv(POSTDEPLOY_LANE_RETRY_MAX_DELAY_ENV, '-1')
    const state = createFakeState()
    const verifier = new PostDeployVerifier(...verifierArgs({
      pool: createFakePool(state), events: createEventSink(state), logger: createLogger(state),
    }))
    expect(verifier.laneRetryDelayMs).toBe(30_000)
    expect(verifier.laneRetryMaxDelayMs).toBe(900_000)
    expect(resolvePostDeployLaneRetryDelayMs({})).toBe(30_000)
    expect(resolvePostDeployLaneRetryMaxDelayMs({})).toBe(900_000)
  })

  it('env válido tem prioridade sobre o default quando o construtor não recebe override posicional', () => {
    vi.stubEnv(POSTDEPLOY_LANE_RETRY_DELAY_ENV, '7000')
    vi.stubEnv(POSTDEPLOY_LANE_RETRY_MAX_DELAY_ENV, '45000')
    const state = createFakeState()
    const verifier = new PostDeployVerifier(...verifierArgs({
      pool: createFakePool(state), events: createEventSink(state), logger: createLogger(state),
    }))
    expect(verifier.laneRetryDelayMs).toBe(7_000)
    expect(verifier.laneRetryMaxDelayMs).toBe(45_000)
  })
})

describe('(b) integração fake outbox: atraso por nível, linha única rearmada, lane_stuck com emissão única', () => {
  it('8 ciclos base=1s/teto=4s: delay [1,2,2,4,4,4,4,4]s, 1 linha viva, exactly-one postdeploy_lane_stuck no step 4', async () => {
    const batchId = 'batch-det-backoff'
    const state = createFakeState()
    const pool = createFakePool(state)
    const sink = createEventSink(state)
    const verifier = new PostDeployVerifier(...verifierArgs({
      pool, events: sink, logger: createLogger(state),
      laneRetryDelayMs: 1_000, laneRetryMaxDelayMs: 4_000,
    }))

    // Valores LITERAIS por passo — se o atraso voltar a ser fixo na base, este
    // mapa falha a partir do ciclo 2; se o produtor de stuck sumir, a contagem
    // de eventos falha.
    const esperadoSecPorCiclo = [1, 2, 2, 4, 4, 4, 4, 4]
    let current = createMessage(batchId, { executionId: 'exec-det-backoff-1' })

    for (let ciclo = 1; ciclo <= esperadoSecPorCiclo.length; ciclo++) {
      await reemit(verifier, current)
      const rows = [...state.outbox.values()].filter(r => r.executionId.startsWith(LANE_FULL_PREFIX))
      // (b.1) UMA única linha lógica viva (rearm/dedupe) — nunca cresce por ciclo.
      expect(rows.length, `ciclo ${ciclo}: uma única linha de adiamento`).toBe(1)
      const row = rows[0]!
      // (b.2) atraso = delay do nível do backoff (nunca o fixo da base a partir do ciclo 2).
      expect(row.delaySec, `ciclo ${ciclo}: atraso em segundos`).toBe(esperadoSecPorCiclo[ciclo - 1])
      // (b.3) identidade do ciclo: cauda determinística -n(ciclo-1).
      expect(row.executionId.endsWith(`-n${ciclo - 1}`), `ciclo ${ciclo}: cauda -n${ciclo - 1}`).toBe(true)
      // (b.4) motor_operation_log rearmado com defer_count = ciclo-1 (incremento por reemissão).
      expect(row.deferCount, `ciclo ${ciclo}: defer_count do outbox`).toBe(ciclo - 1)

      // (e) colunas da 0143 espelham o passo do ciclo.
      const verification = state.verifications.get(batchId)
      expect(verification?.lane_defer_count, `ciclo ${ciclo}: lane_defer_count`).toBe(ciclo)

      // alimenta o próximo ciclo com a fila viva (replica o OutboxPublisher)
      current = { ...current, messageId: row.messageId, executionId: row.executionId, correlationId: row.correlationId }
    }

    // (b.5) postdeploy_lane_stuck: EXATAMENTE um, no passo de saturação (4), e só ele carrega o payload de teto.
    const stuck = state.events.filter(e => e.evento === 'postdeploy_lane_stuck')
    expect(stuck.length, 'stuck anunciado uma única vez em 8 ciclos').toBe(1)
    expect(stuck[0]!.payload.deferCount).toBe(4)
    expect(stuck[0]!.payload.backoffLevel).toBe(2)
    expect(stuck[0]!.payload.delayMs).toBe(4_000)
    expect(stuck[0]!.payload.capMs).toBe(4_000)

    // lane_full continua em todo passo visível (potência de 2): ciclos 1,2,4,8.
    const laneFull = state.events.filter(e => e.evento === 'postdeploy_lane_full')
    expect(laneFull.map(e => e.payload.deferCount)).toEqual([1, 2, 4, 8])

    // (d) anti-spam: 4 linhas de auditoria em 8 ciclos = ⌊log2 8⌋+1; a transição
    // stuck coincide com o passo de nível (4) e NÃO soma linha extra.
    const logLaneFull = state.logRows.filter(r => r.reasonCode === 'postdeploy_lane_full')
    expect(logLaneFull.length).toBe(4)
    const comTransition = logLaneFull.filter(r => {
      const result = r.result as { transition?: string } | undefined
      return result?.transition === 'lane_stuck'
    })
    expect(comTransition.length, 'exatamente um log marcado com a transição stuck').toBe(1)
    expect((comTransition[0]!.result as { deferCount: number }).deferCount).toBe(4)
  })

  it('segunda saturação (contador recomeça exausto): nenhum postdeploy_lane_stuck adicional', async () => {
    const batchId = 'batch-det-stuck2'
    const state = createFakeState()
    const pool = createFakePool(state)
    const verifier = new PostDeployVerifier(...verifierArgs({
      pool, events: createEventSink(state), logger: createLogger(state),
      laneRetryDelayMs: 1_000, laneRetryMaxDelayMs: 2_000,
    }))

    // base 1s / teto 2s: satura no step 2; roda até o step 12 (duas janelas de
    // saturação: 2→12 contínuos) — o anúncio é UM só (transição real).
    let current = createMessage(batchId, { executionId: 'exec-det-stuck2-1' })
    for (let ciclo = 1; ciclo <= 12; ciclo++) {
      await reemit(verifier, current)
      const row = [...state.outbox.values()][0]!
      expect(row.delaySec, `ciclo ${ciclo}: teto a partir do step 2`).toBe(ciclo === 1 ? 1 : 2)
      current = { ...current, messageId: row.messageId, executionId: row.executionId, correlationId: row.correlationId }
    }
    const stuck = state.events.filter(e => e.evento === 'postdeploy_lane_stuck')
    expect(stuck.length).toBe(1)
    expect(stuck[0]!.payload.deferCount).toBe(2)
    // (d) 12 ciclos → ⌊log2 12⌋+1 = 4 linhas visíveis (1,2,4,8), sem spam.
    expect(state.logRows.filter(r => r.reasonCode === 'postdeploy_lane_full').length).toBe(4)
  })
})

describe('(c) fallback sem outbox: setTimeout publica exatamente agora+delay do nível', () => {
  it('pool sem query(): steps 1,2,4,8,16 publicam em 1s,2s,4s,8s,8s (teto) com timestamp = agora+delay', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T12:00:00.000Z'))

    const state = createFakeState()
    const publishes: Array<{ queue: string; message: QueueMessage }> = []
    const transport = {
      publish: vi.fn(async (queue: string, message: QueueMessage) => {
        publishes.push({ queue, message })
      }),
    }
    // pool SEM query() → hasOutboxPath()=false → caminho setTimeout.
    const verifier = new PostDeployVerifier(...verifierArgs({
      pool: {} as never,
      events: createEventSink(state),
      logger: createLogger(state),
      laneRetryDelayMs: 1_000,
      laneRetryMaxDelayMs: 8_000,
      postDeployTransport: transport,
    }))

    // passo k vem da cauda -n(k-2) do execution_id (fallback de transporte: o
    // ciclo atual é defer_count+2, espelhando a reentrega do publisher),
    // determinístico sem estado de banco.
    const casos: Array<[number, number]> = [[1, 1_000], [2, 2_000], [4, 4_000], [8, 8_000], [16, 8_000]]
    for (const [step, esperadoMs] of casos) {
      publishes.length = 0
      // relógio do caso: os ciclos anteriores avançaram os timers fake; o
      // timestamp é sempre agora (instante do reemit) + delay do nível.
      const agoraCase = Date.now()
      const seedTail = step >= 2 ? `-n${step - 2}` : ''
      const message = createMessage('batch-det-fallback', { executionId: `exec-det-fallback${seedTail}` })
      await reemit(verifier, message)

      // Nada é publicado antes do atraso do nível (delay nunca fixo na base:
      // para step≥2, 1s não dispara).
      await vi.advanceTimersByTimeAsync(esperadoMs - 1)
      expect(publishes.length, `step ${step}: nada antes de ${esperadoMs - 1}ms`).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(publishes.length, `step ${step}: publicado exatamente em ${esperadoMs}ms`).toBe(1)

      const publicado = publishes[0]!
      expect(publicado.queue).toBe('motor.postdeploy')
      // timestamp da mensagem = agora + delay do nível (exato: relógio fake).
      expect(publicado.message.timestamp).toBe(new Date(agoraCase + esperadoMs).toISOString())
    }
  })
})

describe('(e) persistência das colunas 0143 no caminho lane-full (fake pool com as colunas)', () => {
  it('cada ciclo grava lane_defer_count=step e lane_last_defer_at=NOW() na linha do batch', async () => {
    const batchId = 'batch-det-0143'
    const state = createFakeState()
    const verifier = new PostDeployVerifier(...verifierArgs({
      pool: createFakePool(state), events: createEventSink(state), logger: createLogger(state),
      laneRetryDelayMs: 1_000, laneRetryMaxDelayMs: 900_000,
    }))

    let current = createMessage(batchId, { executionId: 'exec-det-0143-1' })
    for (let ciclo = 1; ciclo <= 5; ciclo++) {
      await reemit(verifier, current)
      const row = [...state.outbox.values()][0]!
      const update = state.updates0143[ciclo - 1]
      expect(update, `ciclo ${ciclo}: UPDATE das colunas 0143 emitido`).toBeDefined()
      expect(update!.sql).toContain('lane_defer_count = ?')
      expect(update!.sql).toContain('lane_last_defer_at = NOW()')
      expect(update!.params[0], `ciclo ${ciclo}: lane_defer_count = step`).toBe(ciclo)
      expect(state.verifications.get(batchId)?.lane_defer_count).toBe(ciclo)
      current = { ...current, messageId: row.messageId, executionId: row.executionId, correlationId: row.correlationId }
    }
  })

  it('âncora quando a linha do outbox não existe: step = lane_defer_count da verificação + 1 (delay segue o nível ancorado)', async () => {
    const batchId = 'batch-det-ancora'
    const state = createFakeState()
    // verificação já com 31 adiamentos, outbox vazio (linha perdida)
    state.verifications.set(batchId, { lane_defer_count: 31, defer_age_ticks: 0 })
    const verifier = new PostDeployVerifier(...verifierArgs({
      pool: createFakePool(state), events: createEventSink(state), logger: createLogger(state),
      laneRetryDelayMs: 30_000, laneRetryMaxDelayMs: 900_000,
    }))

    await reemit(verifier, createMessage(batchId, { executionId: 'exec-det-ancora-1' }))
    // step = 31+1 = 32 → teto (900s), nunca o fixo de 30s; e a âncora avança.
    const row = [...state.outbox.values()][0]!
    expect(row.delaySec).toBe(900)
    expect(state.verifications.get(batchId)?.lane_defer_count).toBe(32)
    // step 32 é a primeira exaustão da âncora → stuck anunciado (uma vez).
    const stuck = state.events.filter(e => e.evento === 'postdeploy_lane_stuck')
    expect(stuck.length).toBe(1)
    expect(stuck[0]!.payload.deferCount).toBe(32)
    expect(stuck[0]!.payload.delayMs).toBe(900_000)
  })
})
