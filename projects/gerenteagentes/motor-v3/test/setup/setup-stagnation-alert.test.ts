// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  SETUP_STAGNATION_DEFAULT_HOURS,
  buildSetupStagnationAlertText,
  computeSetupStagnation,
  reconcileSetupBlockedVisibility,
  setupStagnationMarker,
} from '../../src/setup/SetupBlockedVisibility.js'
import type { TaskEventSink } from '../../src/coordinator/TaskEventRecorder.js'

/**
 * Tarefa 1202 (subtarefa 3) — alerta de estagnação do setup (critério 4).
 *
 * Projetos com `setup_status IN ('queued','running','blocked')` parados no
 * mesmo estado por mais do limiar (`MOTOR_SETUP_STAGNATION_HOURS`, default
 * 6h) recebem alerta idempotente no chat da missão de setup
 * (insertDeduplicatedChatMessage, marcador `[motor-v3:setup-stagnation:
 * <projectId>:<janela>]`) + evento `setup_stagnation_alerted`.
 *
 * Cenários (relógio fake, pool fake com dedup de chat por marcador):
 * 1. antes do limiar → silêncio absoluto;
 * 2. no limiar exato → exatamente 1 alerta + 1 evento (payload completo);
 * 3. redelivery dentro da janela → dedup (1 mensagem; nada de evento novo);
 * 4. janela expirada com estagnação persistente → re-alerta (marcador novo);
 * 5. 'verified'/'failed'/'pending' → nunca alertam;
 * 6. 'blocked' entra na detecção com motivo (setup_error) e blockId;
 * 7. âncora: statusSince → setup_last_attempt_at → created_at → sem âncora;
 * 8. limiar configurável (stagnationHours);
 * 9. transição na MESMA passagem (statusSince=now) → falso-positivo proibido;
 * 10. isolamento: falha de chat/evento é logada e nunca derruba a reconciliação.
 */

const SLUG = 'marketingglobal'
const EXTERNAL_ID = `setup-${SLUG}`
const DB_TASK_ID = 1181
const PROJECT_ID = 42
const BLOCK_ID = 3631
const NOW = new Date('2026-12-04T12:00:00.000Z')
const HOUR_MS = 3_600_000

const iso = (hoursBeforeNow: number, from: Date = NOW): string =>
  new Date(from.getTime() - hoursBeforeNow * HOUR_MS).toISOString()

interface StagnationRowFixture {
  slug?: string
  setup_status: string
  setup_evidence?: unknown
  project_id?: number | null
  setup_error?: string | null
  setup_last_attempt_at?: Date | string | null
  project_created_at?: Date | string | null
  task_id?: number | null
  task_external_id?: string
  terminal_status?: string | null
  blocker_id?: number | null
  block_reason?: string | null
  block_excerpt?: string | null
  blocker_created_at?: Date | string | null
  has_active_execution?: number
}

interface FakeState {
  rows: StagnationRowFixture[]
  /** INSERT de chat lança (isolamento). */
  failChatInsert?: boolean
  /** limiar em horas injetado no reconciliador. */
  stagnationHours?: number
  /** relógio inicial (default NOW). */
  now?: Date
}

/**
 * Pool fake: devolve os candidatos da visibilidade (mesmo heurístico do
 * teste da subtarefa 1), simula o INSERT deduplicado de `tarefa_chats` por
 * marcador (LIKE %marker%) e aplica UPDATEs condicionais de transição.
 */
function createFakePool(state: FakeState) {
  const defaults = {
    slug: SLUG,
    setup_status: 'queued',
    setup_evidence: null,
    project_id: PROJECT_ID,
    setup_error: null,
    setup_last_attempt_at: null,
    project_created_at: null,
    task_id: DB_TASK_ID,
    task_external_id: EXTERNAL_ID,
    terminal_status: null,
    blocker_id: null,
    block_reason: null,
    block_excerpt: null,
    blocker_created_at: null,
    has_active_execution: 0,
  }
  const rows = state.rows.map(row => ({ ...defaults, ...row }))
  const messages: string[] = []
  const updates: Array<{ sql: string; params: unknown[] }> = []
  let clock = state.now ?? NOW

  const events: Array<{ taskId: string; evento: string; payload: Record<string, unknown> | null }> = []
  const taskEvents = {
    record: vi.fn(async (taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => {
      events.push({ taskId, evento, payload: payload ?? null })
    }),
  } as unknown as TaskEventSink & { record: ReturnType<typeof vi.fn> }

  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO tarefa_chats')) {
        if (state.failChatInsert) throw new Error('chat offline')
        const texto = String(params[1] ?? '')
        const markerLike = String(params[3] ?? '')
        const marker = markerLike.replace(/^%+|%+$/g, '')
        if (messages.some(m => m.includes(marker))) return [{ affectedRows: 0, insertId: 0 }, []]
        messages.push(texto)
        return [{ affectedRows: 1, insertId: 500 + messages.length }, []]
      }
      if (sql.includes('FROM projetos_captados pc') && sql.includes('CONCAT(')) {
        return [rows.map(r => ({ ...r })), []]
      }
      if (sql.includes("SET setup_status='blocked'")) {
        const [setupError, evidence, slug, expectedStatus] = params as [string, string, string, string]
        updates.push({ sql, params })
        const idx = rows.findIndex(r => r.slug === slug)
        if (idx >= 0 && rows[idx].setup_status === expectedStatus) {
          rows[idx] = { ...rows[idx], setup_status: 'blocked', setup_evidence: evidence, setup_error: setupError }
          return [{ affectedRows: 1 }, []]
        }
        return [{ affectedRows: 0 }, []]
      }
      if (sql.includes("SET setup_status='running'")) {
        const [evidence, slug] = params as [string, string]
        updates.push({ sql, params })
        const idx = rows.findIndex(r => r.slug === slug)
        if (idx >= 0 && rows[idx].setup_status === 'queued') {
          rows[idx] = { ...rows[idx], setup_status: 'running', setup_evidence: evidence }
        }
        return [{ affectedRows: 1 }, []]
      }
      return [[], []]
    }),
  }

  return {
    pool: pool as never,
    rows,
    messages,
    updates,
    events,
    taskEvents,
    /** Avança o relógio fake a partir do instante atual (redelivery/janela expirada). */
    advance(hours: number) {
      clock = new Date(clock.getTime() + hours * HOUR_MS)
    },
    options: () =>
      ({
        origin: 'test',
        now: () => clock,
        taskEvents,
        ...(state.stagnationHours != null ? { stagnationHours: state.stagnationHours } : {}),
      }) as never,
  }
}

describe('alerta de estagnação — limiar e primeira janela (critérios 1, 2 e 4)', () => {
  it('antes do limiar (5h9m < 6h) → silêncio: zero chat, zero evento, zero UPDATE', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: { statusSince: iso(5 + 9 / 60) } }],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, fake.options())

    expect(fake.messages).toHaveLength(0)
    expect(fake.events).toHaveLength(0)
    expect(summary.errors).toEqual([])
  })

  it('no limiar exato (6h) → exatamente 1 alerta no chat da missão + evento setup_stagnation_alerted', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: { statusSince: iso(6) } }],
    })

    await reconcileSetupBlockedVisibility(fake.pool, fake.options())

    expect(fake.messages).toHaveLength(1)
    expect(fake.events).toHaveLength(1)
    const evento = fake.events[0]
    expect(evento.taskId).toBe(EXTERNAL_ID)
    expect(evento.evento).toBe('setup_stagnation_alerted')
    expect(evento.payload).toMatchObject({
      projectId: PROJECT_ID,
      slug: SLUG,
      status: 'queued',
      hours: 6,
      thresholdHours: SETUP_STAGNATION_DEFAULT_HOURS,
      blockId: null,
      taskId: DB_TASK_ID,
      taskExternalId: EXTERNAL_ID,
    })
    // Janela 1 abre em âncora + limiar = NOW → marcador determinístico.
    const marker = setupStagnationMarker(PROJECT_ID, NOW.getTime())
    expect(fake.messages[0]).toContain(marker)
    expect(fake.messages[0]).toContain(`[motor-v3:setup-stagnation:${PROJECT_ID}:`)
    // Texto pt-BR: status, horas paradas, limiar, tarefa vinculada e próxima ação.
    expect(fake.messages[0]).toContain("Setup estagnado — 6,0h sem mudanca de estado (status 'queued')")
    expect(fake.messages[0]).toContain('**Status atual:** queued desde')
    expect(fake.messages[0]).toContain('MOTOR_SETUP_STAGNATION_HOURS')
    expect(fake.messages[0]).toContain(`'${EXTERNAL_ID}' (tarefa ${DB_TASK_ID})`)
    expect(fake.messages[0]).toContain('**Proxima acao:**')
  })

  it('redelivery dentro da janela (6h→7,5h) = dedup; janela expirada (12,5h) com estagnação = re-alerta', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: { statusSince: iso(6) } }],
    })

    // 1ª passagem: cruza o limiar → alerta (janela 1).
    await reconcileSetupBlockedVisibility(fake.pool, fake.options())
    expect(fake.messages).toHaveLength(1)

    // 2ª passagem +1,5h: mesma janela (floor(7,5/6)=1) → dedup total.
    fake.advance(1.5)
    await reconcileSetupBlockedVisibility(fake.pool, fake.options())
    expect(fake.messages).toHaveLength(1)
    expect(fake.events).toHaveLength(1)

    // 3ª passagem em 12,5h: janela 2 (floor(12,5/6)=2) → re-alerta com marcador novo.
    fake.advance(5)
    await reconcileSetupBlockedVisibility(fake.pool, fake.options())
    expect(fake.messages).toHaveLength(2)
    expect(fake.events).toHaveLength(2)
    const anchorMs = new Date(iso(6)).getTime()
    const thresholdMs = SETUP_STAGNATION_DEFAULT_HOURS * HOUR_MS
    const window2Marker = setupStagnationMarker(PROJECT_ID, anchorMs + 2 * thresholdMs)
    expect(fake.messages[1]).toContain(window2Marker)
    expect(fake.messages[1]).not.toContain(setupStagnationMarker(PROJECT_ID, NOW.getTime()))
    expect(fake.events[1].payload).toMatchObject({ windowStart: new Date(anchorMs + 2 * thresholdMs).toISOString() })
  })
})

describe('alerta de estagnação — candidatos e âncora', () => {
  it("'blocked' entra na detecção com motivo (setup_error) e blockId no texto e no evento", async () => {
    const evidence = {
      statusSince: iso(10),
      bloqueado: { blockId: BLOCK_ID, tarefaId: DB_TASK_ID, tarefaExternalId: EXTERNAL_ID, motivo: 'subtask_terminal_failure', desde: iso(10) },
    }
    const fake = createFakePool({
      rows: [{
        setup_status: 'blocked',
        setup_evidence: evidence,
        setup_error: 'Setup bloqueado: missao de setup \'setup-marketingglobal\' (tarefa 1181) aguardando intervencao humana — bloqueio #3631 (subtask_terminal_failure)',
        blocker_id: BLOCK_ID,
        block_reason: 'subtask_terminal_failure',
      }],
    })

    // Mesmo bloqueio registrado → rama (a) é no-op (sem UPDATE) mas a
    // estagnação de 10h dispara o alerta com o motivo.
    const summary = await reconcileSetupBlockedVisibility(fake.pool, fake.options())

    expect(summary.blocked).toEqual([])
    expect(fake.updates).toHaveLength(0)
    expect(fake.messages).toHaveLength(1)
    expect(fake.messages[0]).toContain('**Bloqueio em aberto:** #3631')
    expect(fake.messages[0]).toContain('**Motivo:** Setup bloqueado:')
    expect(fake.messages[0]).toContain('Resolva o bloqueio da missao de setup no Mapa de agentes')
    expect(fake.events[0].payload).toMatchObject({ status: 'blocked', blockId: BLOCK_ID, hours: 10 })
  })

  it("'running' estagnado também alerta (âncora statusSince)", async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'running', setup_evidence: { statusSince: iso(7) } }],
    })
    await reconcileSetupBlockedVisibility(fake.pool, fake.options())
    expect(fake.messages).toHaveLength(1)
    expect(fake.messages[0]).toContain("status 'running'")
    expect(fake.messages[0]).toContain('Verifique a sessao DEV da missao de setup')
  })

  it("'verified'/'failed'/'pending' nunca alertam (nem com âncora milenar)", async () => {
    for (const status of ['verified', 'failed', 'pending']) {
      const fake = createFakePool({
        rows: [{ setup_status: status, setup_evidence: { statusSince: iso(100) } }],
      })
      await reconcileSetupBlockedVisibility(fake.pool, fake.options())
      expect(fake.messages, status).toHaveLength(0)
      expect(fake.events, status).toHaveLength(0)
    }
    expect(computeSetupStagnation({ status: 'verified', anchorMs: 0, nowMs: 1_000 * HOUR_MS, thresholdHours: 6 })).toBeNull()
  })

  it('âncora: statusSince ausente → setup_last_attempt_at → created_at; sem nenhuma → silêncio', async () => {
    const byLastAttempt = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: null, setup_last_attempt_at: iso(7) }],
    })
    await reconcileSetupBlockedVisibility(byLastAttempt.pool, byLastAttempt.options())
    expect(byLastAttempt.messages).toHaveLength(1)

    const byCreated = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: null, setup_last_attempt_at: null, project_created_at: new Date(iso(8)) }],
    })
    await reconcileSetupBlockedVisibility(byCreated.pool, byCreated.options())
    expect(byCreated.messages).toHaveLength(1)
    expect(byCreated.messages[0]).toContain('8,0h')

    const semAncora = createFakePool({ rows: [{ setup_status: 'queued' }] })
    await reconcileSetupBlockedVisibility(semAncora.pool, semAncora.options())
    expect(semAncora.messages).toHaveLength(0)
    expect(semAncora.events).toHaveLength(0)
  })
})

describe('alerta de estagnação — configuração e falsos positivos', () => {
  it('limiar configurável: stagnationHours=2 alerta em 3h; o mesmo cenário fica mudo no default 6h', async () => {
    const curto = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: { statusSince: iso(3) } }],
      stagnationHours: 2,
    })
    await reconcileSetupBlockedVisibility(curto.pool, curto.options())
    expect(curto.messages).toHaveLength(1)
    expect(curto.events[0].payload).toMatchObject({ thresholdHours: 2, hours: 3 })

    const default6 = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: { statusSince: iso(3) } }],
    })
    await reconcileSetupBlockedVisibility(default6.pool, default6.options())
    expect(default6.messages).toHaveLength(0)
    expect(SETUP_STAGNATION_DEFAULT_HOURS).toBe(6)
  })

  it('transição na MESMA passagem (queued→blocked com statusSince antigo) NÃO gera falso alerta', async () => {
    const fake = createFakePool({
      rows: [{
        setup_status: 'queued',
        setup_evidence: { statusSince: iso(10) },
        blocker_id: BLOCK_ID,
        block_reason: 'subtask_terminal_failure',
      }],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, fake.options())

    // A visibilidade transiticionou agora (statusSince=now): contador reinicia.
    expect(summary.blocked).toEqual([SLUG])
    expect(fake.messages).toHaveLength(0)
    expect(fake.events).toHaveLength(0)
  })

  it('queued→running por execução ativa nesta passagem também reinicia a âncora (sem alerta)', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: { statusSince: iso(24) }, has_active_execution: 1 }],
    })
    const summary = await reconcileSetupBlockedVisibility(fake.pool, fake.options())
    expect(summary.progress).toEqual([SLUG])
    expect(fake.messages).toHaveLength(0)
  })
})

describe('alerta de estagnação — isolamento (falha nunca interrompe a reconciliação)', () => {
  it('INSERT de chat que lança → erro logado em summary.errors, reconciliação conclui e não propaga', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: { statusSince: iso(9) } }],
      failChatInsert: true,
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, fake.options())

    // Nunca lança (o await acima completou); falha fica visível no resumo.
    expect(summary.errors).toHaveLength(1)
    expect(summary.errors[0]).toContain(`${SLUG}: alerta-estagnacao: chat offline`)
  })

  it('falha do TaskEventSink não invalida o alerta nem derruba a passada', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'queued', setup_evidence: { statusSince: iso(9) } }],
    })
    ;(fake.taskEvents.record as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('event sink offline'))

    const summary = await reconcileSetupBlockedVisibility(fake.pool, fake.options())

    expect(fake.messages).toHaveLength(1)
    expect(summary.errors).toEqual([])
  })
})

describe('helpers — contratos puros', () => {
  it('computeSetupStagnation: abaixo do limiar = null; no limiar = janela 1; floor por janela', () => {
    const anchor = 0
    expect(computeSetupStagnation({ status: 'queued', anchorMs: anchor, nowMs: 6 * HOUR_MS - 1, thresholdHours: 6 })).toBeNull()
    expect(computeSetupStagnation({ status: 'queued', anchorMs: anchor, nowMs: 6 * HOUR_MS, thresholdHours: 6 }))
      .toEqual({ hours: 6, windowIndex: 1, windowStartMs: 6 * HOUR_MS })
    expect(computeSetupStagnation({ status: 'blocked', anchorMs: anchor, nowMs: 13.5 * HOUR_MS, thresholdHours: 6 }))
      .toMatchObject({ windowIndex: 2, windowStartMs: 12 * HOUR_MS })
    expect(computeSetupStagnation({ status: 'queued', anchorMs: null, nowMs: 100 * HOUR_MS, thresholdHours: 6 })).toBeNull()
    // Relógio atrasado (elapsed negativo) jamais alerta.
    expect(computeSetupStagnation({ status: 'running', anchorMs: 10 * HOUR_MS, nowMs: 0, thresholdHours: 6 })).toBeNull()
  })

  it('marcador tem o formato do brief e fecha com ] (sem colisão de prefixo no LIKE)', () => {
    const marker = setupStagnationMarker(PROJECT_ID, NOW.getTime())
    expect(marker).toBe(`[motor-v3:setup-stagnation:${PROJECT_ID}:${NOW.toISOString()}]`)
    expect(marker.endsWith(']')).toBe(true)
  })

  it('texto do alerta carrega status, horas, limiar, tarefa e marcador — e nunca motivo fora de blocked', () => {
    const marker = setupStagnationMarker(PROJECT_ID, NOW.getTime())
    const texto = buildSetupStagnationAlertText({
      slug: SLUG,
      status: 'queued',
      hours: 6.5,
      thresholdHours: 6,
      desdeIso: iso(6.5),
      taskId: DB_TASK_ID,
      taskExternalId: EXTERNAL_ID,
      blockId: null,
      setupError: 'não deve aparecer em queued',
      marker,
    })
    expect(texto).toContain('6,5h')
    expect(texto).toContain('**Limiar configurado:** 6h')
    expect(texto).not.toContain('não deve aparecer em queued')
    expect(texto.endsWith(marker)).toBe(true)
  })
})
