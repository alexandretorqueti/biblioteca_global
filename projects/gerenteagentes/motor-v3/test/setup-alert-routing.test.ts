import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  chatAlertExists,
  getSetupAlertHandler,
  routeSetupAlert,
  setSetupAlertHandler,
  type SetupAlertRoutingInput,
} from '../src/setup/setupAlertRouting.js'
import { handleSetupGateRecovery, type SetupGateHoldFacts, type SetupGateHold } from '../src/setup/SetupGateRecovery.js'
import { maybeAlertSetupStagnation } from '../src/setup/SetupBlockedVisibility.js'
import { insertSetupReconciliationChatAlert } from '../src/setup/SetupCompletionConsumer.js'
import { GOVERNED_FAILURE_POINTS, governanceFlagKey } from '../src/governance/RolloutPolicy.js'

/**
 * AUDITORIA-CATALOGO-EVENTOS-REACOES §3/§10 (task-p2-1279, subtarefa 2152).
 * D6: os quatro alertas de setup (SetupGateRecovery ×2, estagnação, conciliação)
 * ganham eventos E70/E71/E72 (seed 0132) roteáveis por flag, com o
 * `insertDeduplicatedChatMessage` canônico preservado como fallback. Skip do
 * legado SOMENTE quando `governed && action.success && isTerminal` (idioma
 * 2150/2151). Flag desligada/handler ausente = comportamento byte a byte o
 * mesmo de antes (mesmo marker, mesmo texto, nenhuma escrita extra).
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0132_motor_catalogo_setup_alertas.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const START_FILE = fileURLToPath(new URL('../src/start.ts', import.meta.url))

const terminalSuccess = { governed: true, action: { success: true }, classification: { action: { isTerminal: true } } }
const failedAction = { governed: true, action: { success: false }, classification: { action: { isTerminal: true } } }
const nonTerminal = { governed: true, action: { success: true }, classification: { action: { isTerminal: false } } }
const notGoverned = { governed: false }

interface HandlerCall {
  point: string
  context: Record<string, unknown> & { metadata?: Record<string, unknown> }
  error: { code: string; message: string }
}

function fakeHandler(result: unknown) {
  const calls: HandlerCall[] = []
  const handler = {
    calls,
    handleFailure: async (point: string, context: unknown, error: unknown) => {
      calls.push({ point, context: context as HandlerCall['context'], error: error as HandlerCall['error'] })
      if (result instanceof Error) throw result
      return result
    },
  }
  return handler
}

interface FakePoolOptions {
  /** Simula alerta com o mesmo marcador já existente no chat (dedup legado/pré-checagem). */
  chatExists?: boolean
  /** Simula perda da corrida no gate atômico de janela do alerta. */
  windowClaimed?: boolean
  /** Simula UPDATE condicional do re-disparo sem efeito (outro ciclo ganhou). */
  redispatchLost?: boolean
}

function fakePool(options: FakePoolOptions = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const pool = {
    query: async (sql: unknown, params?: unknown[]) => {
      const text = String(sql)
      calls.push({ sql: text, params: params ?? [] })
      if (/INSERT INTO tarefa_chats/i.test(text)) {
        return [{ affectedRows: options.chatExists ? 0 : 1, insertId: 42 }]
      }
      if (/SELECT 1 AS exists FROM tarefa_chats/i.test(text)) {
        return [options.chatExists ? [{ exists: 1 }] : []]
      }
      if (/SELECT id FROM tarefas/i.test(text)) return [[{ id: 55 }]]
      if (/INSERT INTO motor_outbox/i.test(text)) return [{ affectedRows: 1, insertId: 7 }]
      if (/capacity_wait_since FROM task_runtime_facts/i.test(text)) {
        return [[{ capacity_wait_since: new Date(Date.now() - 90 * 60_000) }]]
      }
      if (/SET setup_alert_last_at/i.test(text)) return [{ affectedRows: options.windowClaimed ? 0 : 1 }]
      if (/SET setup_status = 'queued'/i.test(text)) return [{ affectedRows: options.redispatchLost ? 0 : 1 }]
      return [{ affectedRows: 1, insertId: 1 }]
    },
  } as unknown as Pool
  return { calls, pool }
}

const chatInserts = (calls: Array<{ sql: string }>) => calls.filter(c => /INSERT INTO tarefa_chats/i.test(c.sql))

afterEach(() => {
  setSetupAlertHandler(null)
  expect(getSetupAlertHandler()).toBeNull()
})

describe('migration 0132 — seed do catálogo (D6)', () => {
  const sql = readFileSync(MIGRATION_FILE, 'utf8')

  it('registra E70/E71/E72 com os códigos canônicos em padrões exact/code', () => {
    expect(sql).toContain("'E70_SETUP_GATE_RECOVERED'")
    expect(sql).toContain("'E71_SETUP_BLOCKED'")
    expect(sql).toContain("'E72_SETUP_RECONCILED'")
    expect(sql).toContain("'SETUP_GATE_RECOVERED' AS pattern")
    expect(sql).toContain("UNION ALL SELECT 'E71_SETUP_BLOCKED', 'SETUP_BLOCKED'")
    expect(sql).toContain("UNION ALL SELECT 'E72_SETUP_RECONCILED', 'SETUP_RECONCILED'")
    expect(sql).toContain("'exact', 'code'")
  })

  it('usa prioridades livres 13/14/15 (verificadas por SELECT antes de qualquer contains)', () => {
    expect(sql).toMatch(/'estado', 'projeto', 13, 1/)
    expect(sql).toMatch(/'erro', 'projeto', 14, 1/)
    expect(sql).toMatch(/'estado', 'projeto', 15, 1/)
  })

  it('compõe ação terminal própria com a primitiva real chat_notify (não a ação legada não-terminal)', () => {
    const actionsSection = sql.slice(sql.indexOf('-- 3) Ação terminal'))
    expect(actionsSection).toContain("'A_SETUP_ALERT_CHAT'")
    expect(actionsSection).toContain("JSON_OBJECT('primitive', 'chat_notify')")
    // is_terminal=1 é o que permite dispensar o legado; a ação legada `chat_notify`
    // no banco real é is_terminal=0 (confirmado por SELECT) — usar como reação
    // deixaria a política meia-governada (o desvio que a §4 denuncia).
    expect(actionsSection).toContain("'mark_dirty', 1, 1")
    const reactionsSection = sql.slice(sql.indexOf('-- 4) Reações'))
    expect(reactionsSection).not.toMatch(/SELECT 'E7\d[A-Z_]*', \d+, 'chat_notify'/)
  })

  it('usa mark_dirty (falha de primitiva religa o legado) e jamais `continue` nas ações novas', () => {
    const actionsSection = sql.slice(sql.indexOf('-- 3) Ação terminal'))
    expect(actionsSection).toContain("'mark_dirty'")
    expect(actionsSection).not.toContain("'continue'")
  })

  it('seed aditivo/idempotente: todo INSERT é INSERT IGNORE ou INSERT…SELECT WHERE NOT EXISTS, sem DDL', () => {
    const statements = sql
      .split('--> statement-breakpoint')
      .map(part => part.replace(/^(\s*--[^\n]*\n)+/g, '').trim())
      .filter(part => /^INSERT/i.test(part))
    expect(statements.length).toBeGreaterThanOrEqual(6)
    for (const statement of statements) {
      const ok = /INSERT IGNORE/i.test(statement) || (/SELECT/i.test(statement) && /NOT EXISTS/i.test(statement))
      expect(ok, `INSERT não-idempotente: ${statement.slice(0, 120)}`).toBe(true)
    }
    expect(sql).not.toMatch(/\b(ALTER|CREATE|DROP|UPDATE)\s+(TABLE|INDEX|motor_)/i)
  })

  it('flags novas nascem desligadas (default 0, formato INSERT IGNORE canônico)', () => {
    for (const point of ['setup_gate_recovered', 'setup_gate_blocked', 'setup_stagnation', 'setup_reconciled']) {
      const flag = `governed_failure_${point}`
      const pattern = new RegExp(`'${flag}',\\s*'boolean',\\s*'0',\\s*'0',\\s*'booleano'`)
      expect(sql, `flag ${flag} sem linha com default '0'`).toMatch(pattern)
    }
  })

  it('journal referencia 0132 com idx único', () => {
    const journal = JSON.parse(readFileSync(JOURNAL_FILE, 'utf8')) as { entries: Array<{ idx: number; tag: string }> }
    const entry = journal.entries.find(e => e.tag === '0132_motor_catalogo_setup_alertas')
    expect(entry?.idx).toBe(133)
    expect(journal.entries.filter(e => e.idx === 133)).toHaveLength(1)
  })
})

describe('routeSetupAlert — idioma do skip (2150/2151) e payload da primitiva', () => {
  const baseInput = (pool: Pool): SetupAlertRoutingInput => ({
    point: 'setup_gate_blocked',
    code: 'SETUP_BLOCKED',
    message: 'Setup do projeto retido (projeto=portal-x sub-motivo=setup_failed) — alerta unico por janela.',
    pool,
    databaseTaskId: 777,
    taskId: 'task-p2-1279',
    marker: '[motor-v3:setup-gate-alert:9:setup_failed:30]',
    texto: 'TEXTÃO DO ALERTA',
  })

  it('sem handler registrado = false sem tocar no pool (paridade total com pré-2152)', async () => {
    const { calls, pool } = fakePool()
    await expect(routeSetupAlert(baseInput(pool))).resolves.toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('flag desligada (governed:false) = false, legado decide; ponto/código chegam ao handler', async () => {
    const handler = fakeHandler(notGoverned)
    setSetupAlertHandler(handler)
    const { pool } = fakePool()
    await expect(routeSetupAlert(baseInput(pool))).resolves.toBe(false)
    expect(handler.calls).toHaveLength(1)
    expect(handler.calls[0].point).toBe('setup_gate_blocked')
    expect(handler.calls[0].error.code).toBe('SETUP_BLOCKED')
    // Mensagem roteada é determinística (sem evidência crua que roupe contains de terceiros)
    expect(handler.calls[0].error.message).not.toContain('TEXTÃO')
  })

  it('terminal + sucesso = true; contexto carrega pool, marker, mensagem e databaseTaskId (contrato chat_notify)', async () => {
    const handler = fakeHandler(terminalSuccess)
    setSetupAlertHandler(handler)
    const { pool } = fakePool()
    await expect(routeSetupAlert(baseInput(pool))).resolves.toBe(true)
    const ctx = handler.calls[0].context
    expect(ctx.taskId).toBe('task-p2-1279')
    expect(ctx.subtaskId).toBeNull()
    expect(ctx.executionId).toBe('setup-alert-setup_gate_blocked')
    expect(ctx.generation).toBe(1)
    expect(ctx.pool).toBe(pool) // mesma conexão/pool do ponto de detecção → dedup canônico
    const metadata = ctx.metadata as Record<string, unknown>
    expect(metadata.databaseTaskId).toBe(777)
    expect(metadata.marker).toBe('[motor-v3:setup-gate-alert:9:setup_failed:30]')
    expect(metadata.mensagem).toBe('TEXTÃO DO ALERTA')
    expect(metadata.point).toBe('setup_gate_blocked')
  })

  it('ação falhou (mark_dirty) = false → legado roda (nunca perda silenciosa do alerta)', async () => {
    const handler = fakeHandler(failedAction)
    setSetupAlertHandler(handler)
    const { pool } = fakePool()
    await expect(routeSetupAlert(baseInput(pool))).resolves.toBe(false)
  })

  it('reação não-terminal = false → legado roda e o dedup por marcador absorve a sobreposição', async () => {
    const handler = fakeHandler(nonTerminal)
    setSetupAlertHandler(handler)
    const { pool } = fakePool()
    await expect(routeSetupAlert(baseInput(pool))).resolves.toBe(false)
  })

  it('exceção no roteamento = warn + false (fila/boot nunca perdem o alerta)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handler = fakeHandler(new Error('classifier explodiu'))
    setSetupAlertHandler(handler)
    const { pool } = fakePool()
    await expect(routeSetupAlert(baseInput(pool))).resolves.toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('setupAlertRouting'), expect.anything())
    warn.mockRestore()
  })
})

describe('chatAlertExists — espelho leitura do dedup por marcador', () => {
  it('linha existente = true; ausência = false', async () => {
    const existsPool = fakePool({ chatExists: true })
    const missingPool = fakePool()
    await expect(chatAlertExists(existsPool.pool, 1, 'm')).resolves.toBe(true)
    await expect(chatAlertExists(missingPool.pool, 1, 'm')).resolves.toBe(false)
  })

  it('falha de leitura NUNCA suprime alerta: devolve false (segue o caminho de emissão)', async () => {
    const throwing = { query: async () => { throw new Error('boom') } } as unknown as Pool
    await expect(chatAlertExists(throwing, 1, 'm')).resolves.toBe(false)
  })
})

describe('D6 — SetupGateRecovery: re-disparo (E70) e alerta de janela (E71)', () => {
  const facts: SetupGateHoldFacts = {
    projectId: 9,
    slug: 'portal-x',
    setupStatus: 'failed',
    setupError: 'evidência smoke_test ausente',
    activeGenerations: 0,
    lastGenerationStatus: 'failed',
    lastGenerationError: null,
    redispatchCount: 0,
    redispatchLastAt: null,
  }
  const hold: SetupGateHold = { state: 'setup_failed', error: 'evidência smoke_test ausente', detail: 'x' }
  const input = {
    databaseTaskId: 777,
    taskExternalId: 'task-p2-9999',
    facts,
    hold,
    config: { alertAfterMinutes: 30, alertWindowMinutes: 60, redispatchBackoffMinutes: 30, redispatchMaxAttempts: 3 },
  }

  it('sem handler: caminho legado exato — dois INSERT tarefa_chats (aviso + janela), marcador no texto', async () => {
    const { calls, pool } = fakePool()
    const result = await handleSetupGateRecovery(pool, input as never)
    expect(result.redispatched).toBe(true)
    expect(result.alerted).toBe(true)
    const inserts = chatInserts(calls)
    expect(inserts).toHaveLength(2)
    expect(String(inserts[0].params[1])).toContain('[motor-v3:setup-redispatch:9:1]')
    expect(String(inserts[1].params[1])).toContain('[motor-v3:setup-gate-alert:9:setup_failed:')
  })

  it('flag ligada (terminal): INSERTs de chat diretos desaparecem, demais escritas intocadas, dois pontos roteados', async () => {
    const handler = fakeHandler(terminalSuccess)
    setSetupAlertHandler(handler)
    const { calls: poolCalls, pool } = fakePool()
    const result = await handleSetupGateRecovery(pool, input as never)
    expect(result.redispatched).toBe(true)
    expect(result.alerted).toBe(true)
    expect(chatInserts(poolCalls)).toHaveLength(0)
    // escrita não-alerta (re-disparo real) continua: outbox + UPDATE condicional
    expect(poolCalls.some(c => /INSERT INTO motor_outbox/i.test(c.sql))).toBe(true)
    expect(poolCalls.some(c => /SET setup_status = 'queued'/i.test(c.sql))).toBe(true)
    expect(handler.calls.map(c => c.point)).toEqual(['setup_gate_recovered', 'setup_gate_blocked'])
    expect(handler.calls.map(c => c.error.code)).toEqual(['SETUP_GATE_RECOVERED', 'SETUP_BLOCKED'])
  })

  it('governed:false (flag off no handler real) = fallback legado roda exatamente como antes', async () => {
    const handler = fakeHandler(notGoverned)
    setSetupAlertHandler(handler)
    const { calls, pool } = fakePool()
    await handleSetupGateRecovery(pool, input as never)
    expect(handler.calls).toHaveLength(2)
    expect(chatInserts(calls)).toHaveLength(2)
  })

  it('gate atômico de janela perdido (outro ciclo alertou) = nenhum alerta, nenhum roteamento do E71', async () => {
    const handler = fakeHandler(terminalSuccess)
    setSetupAlertHandler(handler)
    const { calls: poolCalls, pool } = fakePool({ windowClaimed: true })
    const result = await handleSetupGateRecovery(pool, input as never)
    expect(result.alerted).toBe(false)
    expect(handler.calls.map(c => c.point)).toEqual(['setup_gate_recovered'])
    expect(chatInserts(poolCalls)).toHaveLength(0)
  })
})

describe('D6 — estagnação (E71/setup_stagnation): pré-checagem preserva o no-op de janela', () => {
  const row = { task_id: 900, task_external_id: 'setup-portal-x', project_id: 9, blocker_id: 41, setup_error: null }
  const outcome = { status: 'blocked', anchorMs: Date.now() - 5 * 3_600_000 }
  const summary = { blocked: [], restored: [], progress: [], errors: [] }
  const opts = (recorder?: { record: (taskId: string, event: string, origin: string, payload: unknown) => Promise<void> }) =>
    ({ stagnationHours: 2, taskEvents: recorder }) as never

  it('sem handler: INSERT legado + evento de auditoria (paridade)', async () => {
    const { calls, pool } = fakePool()
    const recorded: string[] = []
    await maybeAlertSetupStagnation(
      pool, row as never, 'portal-x', outcome as never, 'test', new Date().toISOString(), summary,
      opts({ record: async (_t, event) => { recorded.push(event) } }),
    )
    expect(chatInserts(calls)).toHaveLength(1)
    expect(recorded).toEqual(['setup_stagnation_alerted'])
  })

  it('marcador já existente + handler registrado = no-op silencioso (sem rotear, sem INSERT, sem evento)', async () => {
    const handler = fakeHandler(terminalSuccess)
    setSetupAlertHandler(handler)
    const { calls: poolCalls, pool } = fakePool({ chatExists: true })
    const recorded: string[] = []
    await maybeAlertSetupStagnation(
      pool, row as never, 'portal-x', outcome as never, 'test', new Date().toISOString(), summary,
      opts({ record: async (_t, event) => { recorded.push(event) } }),
    )
    expect(handler.calls).toHaveLength(0)
    expect(chatInserts(poolCalls)).toHaveLength(0)
    expect(recorded).toHaveLength(0)
  })

  it('catálogo assume (terminal): sem INSERT direto, trilha de evento preservada, ponto/código corretos', async () => {
    const handler = fakeHandler(terminalSuccess)
    setSetupAlertHandler(handler)
    const { calls: poolCalls, pool } = fakePool()
    const recorded: string[] = []
    await maybeAlertSetupStagnation(
      pool, row as never, 'portal-x', outcome as never, 'test', new Date().toISOString(), summary,
      opts({ record: async (_t, event) => { recorded.push(event) } }),
    )
    expect(handler.calls).toHaveLength(1)
    expect(handler.calls[0].point).toBe('setup_stagnation')
    expect(handler.calls[0].error.code).toBe('SETUP_BLOCKED')
    expect(handler.calls[0].context.databaseTaskId ?? handler.calls[0].context.metadata?.databaseTaskId).toBeDefined()
    expect(chatInserts(poolCalls)).toHaveLength(0)
    expect(recorded).toEqual(['setup_stagnation_alerted'])
  })

  it('flag off/ação falhou = INSERT legado continua decidindo (fallback)', async () => {
    const handler = fakeHandler(failedAction)
    setSetupAlertHandler(handler)
    const { calls, pool } = fakePool()
    await maybeAlertSetupStagnation(pool, row as never, 'portal-x', outcome as never, 'test', new Date().toISOString(), summary, opts())
    expect(chatInserts(calls)).toHaveLength(1)
  })
})

describe('D6 — conciliação do setup (verified→E72 / failed→E71)', () => {
  it('sem handler: INSERT legado com marcador slug+outcome (paridade verified e failed)', async () => {
    const { calls, pool } = fakePool()
    await insertSetupReconciliationChatAlert(pool, 900, 'portal-x', 'verified', [])
    await insertSetupReconciliationChatAlert(pool, 900, 'portal-x', 'failed', ['artefato ausente'])
    const inserts = chatInserts(calls)
    expect(inserts).toHaveLength(2)
    expect(String(inserts[0].params[1])).toContain('setup-reconciliation:portal-x:verified')
    expect(String(inserts[1].params[1])).toContain('setup-reconciliation:portal-x:failed')
  })

  it('catálogo assume: verified roteia SETUP_RECONCILED, failed roteia SETUP_BLOCKED, nenhum INSERT direto', async () => {
    const handler = fakeHandler(terminalSuccess)
    setSetupAlertHandler(handler)
    const { calls: poolCalls, pool } = fakePool()
    await insertSetupReconciliationChatAlert(pool, 900, 'portal-x', 'verified', [])
    await insertSetupReconciliationChatAlert(pool, 900, 'portal-x', 'failed', ['gate reprovou'])
    expect(handler.calls.map(c => c.error.code)).toEqual(['SETUP_RECONCILED', 'SETUP_BLOCKED'])
    expect(handler.calls.map(c => c.point)).toEqual(['setup_reconciled', 'setup_reconciled'])
    expect(chatInserts(poolCalls)).toHaveLength(0)
  })

  it('alerta já no chat (marcador estável) = no-op com handler registrado (sem inflar ocorrência)', async () => {
    const handler = fakeHandler(terminalSuccess)
    setSetupAlertHandler(handler)
    const { calls: poolCalls, pool } = fakePool({ chatExists: true })
    await insertSetupReconciliationChatAlert(pool, 900, 'portal-x', 'verified', [])
    expect(handler.calls).toHaveLength(0)
    expect(chatInserts(poolCalls)).toHaveLength(0)
  })

  it('handler ausente + existente no chat = dedup legado (affectedRows 0), função nunca lança', async () => {
    const { calls, pool } = fakePool({ chatExists: true })
    await expect(insertSetupReconciliationChatAlert(pool, 900, 'portal-x', 'verified', [])).resolves.toBeUndefined()
    expect(chatInserts(calls)).toHaveLength(1) // INSERT condicional do legado é o no-op original
  })
})

describe('pontos de rollout e fiação (regra da classe: todos os caminhos de uma porta)', () => {
  it('GOVERNED_FAILURE_POINTS inclui D6 com as chaves de flag da migration 0132', () => {
    const sql = readFileSync(MIGRATION_FILE, 'utf8')
    for (const point of ['setup_gate_recovered', 'setup_gate_blocked', 'setup_stagnation', 'setup_reconciled'] as const) {
      expect(GOVERNED_FAILURE_POINTS).toContain(point)
      expect(sql).toContain(`'${governanceFlagKey(point)}', 'boolean', '0', '0'`)
    }
  })

  it('start.ts registra o handler real no registry de setup (late-bound, após a criação)', () => {
    const source = readFileSync(START_FILE, 'utf8')
    expect(source).toContain("import { setSetupAlertHandler } from './setup/setupAlertRouting.js'")
    expect(source).toContain('setSetupAlertHandler(governedFailureHandler)')
    expect(source.indexOf('setSetupAlertHandler(governedFailureHandler)')).toBeGreaterThan(
      source.indexOf('const governedFailureHandler = new GovernedFailureHandler'),
    )
  })
})
