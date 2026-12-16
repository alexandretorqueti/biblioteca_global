import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { recordProviderConfigUnresolvedBlock } from '../src/execution/ProviderConfigBlock.js'
import {
  routeDevelopmentBudgetExhausted,
  type BudgetExhaustedRoutingInput,
} from '../src/execution/DevelopmentSessionRecoveryReconciler.js'
import { createProviderBudgetPrimitives } from '../src/primitives/providerBudget.js'
import { GOVERNED_FAILURE_POINTS, governanceFlagKey } from '../src/governance/RolloutPolicy.js'
import { Pool } from 'mysql2/promise'

/**
 * AUDITORIA-CATALOGO-EVENTOS-REACOES §3/§9 (task-p2-1279, subtarefa 2151).
 * D1 (provider_config_unresolved → E68) e D2 (development_budget_exhausted → E69):
 * seed 0131 aditivo/idempotente, roteamento com skip SOMENTE quando
 * `governed && action.success && isTerminal` (idioma de 2150/TaskCoordinator),
 * primitivas nomeadas que reentram nos escritores canônicos (nenhuma SQL
 * reescrita) e flags default desligadas = paridade byte a byte com o legado.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0131_motor_catalogo_provider_budget.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const START_FILE = fileURLToPath(new URL('../src/start.ts', import.meta.url))

const terminalSuccess = { governed: true, action: { success: true }, classification: { action: { isTerminal: true } } }
const failedAction = { governed: true, action: { success: false }, classification: { action: { isTerminal: true } } }
const nonTerminal = { governed: true, action: { success: true }, classification: { action: { isTerminal: false } } }
const notGoverned = { governed: false }

describe('migration 0131 — seed do catálogo (D1 + D2)', () => {
  const sql = readFileSync(MIGRATION_FILE, 'utf8')

  it('registra E68/E69 com os códigos canônicos em padrões exact/code', () => {
    expect(sql).toContain("'E68_PROVIDER_CONFIG_UNRESOLVED'")
    expect(sql).toContain("'E69_DEVELOPMENT_BUDGET_EXHAUSTED'")
    expect(sql).toContain("'PROVIDER_CONFIG_UNRESOLVED' AS pattern")
    expect(sql).toContain("'DEVELOPMENT_BUDGET_EXHAUSTED'")
    expect(sql).toContain("'exact', 'code'")
  })

  it('compõe reações com primitivas nomeadas de verdade (não os stubs block_task/persist_blocker)', () => {
    expect(sql).toContain("'provider_config_block'")
    expect(sql).toContain("'dev_budget_block'")
    expect(sql).toContain('A_PROVIDER_CONFIG_BLOCK')
    expect(sql).toContain('A_DEV_BUDGET_BLOCK')
    expect(sql).toContain('A_DEV_BUDGET_BLOCK_ALERT')
    // Sem primitiva real na reação 1, a flag ligada perderia o bloqueio (stub db.ts).
    expect(sql).not.toMatch(/'A_DEV_BUDGET_BLOCK'[\s\S]*?primitive', 'block_task/)
  })

  it('usa mark_dirty (falha de primitiva religa o legado) e jamais `continue` nas ações novas', () => {
    const actionsSection = sql.slice(sql.indexOf('-- 4) Ações'))
    expect(actionsSection).toContain("'mark_dirty'")
    expect(actionsSection).not.toContain("'continue'")
  })

  it('seed aditivo/idempotente: todo INSERT é INSERT IGNORE ou INSERT…SELECT WHERE NOT EXISTS, sem DDL', () => {
    const statements = sql
      .split('--> statement-breakpoint')
      .map(part => part.replace(/^(\s*--[^\n]*\n)+/g, '').trim())
      .filter(part => /^INSERT/i.test(part))
    expect(statements.length).toBeGreaterThanOrEqual(10)
    for (const statement of statements) {
      const ok = /INSERT IGNORE/i.test(statement) || (/SELECT/i.test(statement) && /NOT EXISTS/i.test(statement))
      expect(ok, `INSERT não-idempotente: ${statement.slice(0, 120)}`).toBe(true)
    }
    expect(sql).not.toMatch(/\b(ALTER|CREATE|DROP|UPDATE)\s+(TABLE|INDEX|motor_)/i)
  })

  it('flags novas nascem desligadas', () => {
    expect(sql).toContain("'governed_failure_provider_config_unresolved', 'boolean', '0', '0'")
    expect(sql).toContain("'governed_failure_development_budget_exhausted', 'boolean', '0', '0'")
  })

  it('journal referencia 0131 com idx único', () => {
    const journal = JSON.parse(readFileSync(JOURNAL_FILE, 'utf8')) as { entries: Array<{ idx: number; tag: string }> }
    const entry = journal.entries.find(e => e.tag === '0131_motor_catalogo_provider_budget')
    expect(entry?.idx).toBe(132)
    expect(journal.entries.filter(e => e.idx === 132)).toHaveLength(1)
  })
})

describe('D1 — recordProviderConfigUnresolvedBlock roteia antes de gravar', () => {
  function fakeConnection(affectedRows = 1) {
    const calls: string[] = []
    const connection = {
      query: async (sql: unknown) => {
        calls.push(String(sql))
        if (/^\s*INSERT INTO bloqueios/i.test(String(sql))) return [{ affectedRows, insertId: 5 }, []]
        if (/SELECT id FROM bloqueios/i.test(String(sql))) return [[{ id: 5 }]]
        return [{ affectedRows: 1, insertId: 9 }, []]
      },
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
    }
    return { calls, connection }
  }

  const baseParams = {
    databaseTaskId: 777,
    taskId: 'task-p2-1279',
    phase: 'development' as const,
    models: ['qwen4-35b-a3b'],
  }

  it('sem ponte = caminho legado exato (nenhuma emissão, INSERT canônico roda)', async () => {
    const { calls, connection } = fakeConnection()
    const blocked = await recordProviderConfigUnresolvedBlock(connection as never, null, baseParams)
    expect(blocked).toBe(true)
    expect(calls.some(c => /INSERT INTO bloqueios/i.test(c))).toBe(true)
  })

  it('ação terminal do catálogo pula a gravação direta e devolve true', async () => {
    const { calls, connection } = fakeConnection()
    const governedFailure = { handleFailure: vi.fn().mockResolvedValue(terminalSuccess) }
    const blocked = await recordProviderConfigUnresolvedBlock(connection as never, null, {
      ...baseParams,
      pool: {} as Pool,
      governedFailure,
    })
    expect(blocked).toBe(true)
    expect(calls).toHaveLength(0)
    expect(governedFailure.handleFailure).toHaveBeenCalledWith(
      'provider_config_unresolved',
      expect.objectContaining({ taskId: 'task-p2-1279', subtaskId: null, generation: 1 }),
      expect.objectContaining({ code: 'PROVIDER_CONFIG_UNRESOLVED' }),
    )
    const context = governedFailure.handleFailure.mock.calls[0][1] as { metadata: Record<string, unknown>; pool: unknown }
    expect(context.metadata.connection).toBe(connection)
    expect(context.metadata.databaseTaskId).toBe(777)
    expect(String(context.metadata.marker)).toBe('provider-config-unresolved-777')
    expect(context.pool).toBeDefined()
  })

  it('flag desligada (governed:false) mantém o legado rodando exatamente como hoje', async () => {
    const { calls, connection } = fakeConnection()
    const governedFailure = { handleFailure: vi.fn().mockResolvedValue(notGoverned) }
    const blocked = await recordProviderConfigUnresolvedBlock(connection as never, null, {
      ...baseParams,
      governedFailure,
    })
    expect(blocked).toBe(true)
    expect(calls.some(c => /INSERT INTO bloqueios/i.test(c))).toBe(true)
  })

  it('primitiva que falha (mark_dirty → success:false) religa o bloqueio legado', async () => {
    const { calls, connection } = fakeConnection()
    const governedFailure = { handleFailure: vi.fn().mockResolvedValue(failedAction) }
    const blocked = await recordProviderConfigUnresolvedBlock(connection as never, null, {
      ...baseParams,
      governedFailure,
    })
    expect(blocked).toBe(true)
    expect(calls.some(c => /INSERT INTO bloqueios/i.test(c))).toBe(true)
  })

  it('reação não terminal (ex.: chat_notify da occurrence 2) mantém o writer legado — dedupe por NOT EXISTS', async () => {
    const { calls, connection } = fakeConnection(0) // bloqueio ativo já existe → false
    const governedFailure = { handleFailure: vi.fn().mockResolvedValue(nonTerminal) }
    const blocked = await recordProviderConfigUnresolvedBlock(connection as never, null, {
      ...baseParams,
      governedFailure,
    })
    expect(blocked).toBe(false)
    expect(calls.some(c => /INSERT INTO bloqueios/i.test(c))).toBe(true)
  })

  it('erro no roteamento nunca perde o bloqueio (best-effort)', async () => {
    const { calls, connection } = fakeConnection()
    const governedFailure = { handleFailure: vi.fn().mockRejectedValue(new Error('banco fora')) }
    const blocked = await recordProviderConfigUnresolvedBlock(connection as never, null, {
      ...baseParams,
      governedFailure,
    })
    expect(blocked).toBe(true)
    expect(calls.some(c => /INSERT INTO bloqueios/i.test(c))).toBe(true)
  })
})

describe('D1 — primitiva provider_config_block (wrapper sem loop)', () => {
  function fakeConnection(affectedRows = 1) {
    const calls: string[] = []
    const connection = {
      query: async (sql: unknown) => {
        calls.push(String(sql))
        if (/^\s*INSERT INTO bloqueios/i.test(String(sql))) return [{ affectedRows, insertId: 5 }, []]
        if (/SELECT id FROM bloqueios/i.test(String(sql))) return [[{ id: 5 }]]
        return [{ affectedRows: 1, insertId: 9 }, []]
      },
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
    }
    return { calls, connection }
  }

  it('reentra no writer canônico com a conexão da fase e SEM governedFailure (nenhuma reemissão)', async () => {
    const { calls, connection } = fakeConnection()
    const [providerConfigBlock] = createProviderBudgetPrimitives({ getRepository: () => null })
    const result = await providerConfigBlock.handler({
      taskId: 'task-p2-1279', subtaskId: null, executionId: 'exec-1', generation: 1,
      metadata: { databaseTaskId: 777, taskId: 'task-p2-1279', phase: 'development', models: ['m1'], connection },
    })
    expect(result.success).toBe(true)
    expect(result.data).toEqual(expect.objectContaining({ blocked: true, deduplicated: false }))
    expect(calls.some(c => /INSERT INTO bloqueios/i.test(c))).toBe(true)
  })

  it('bloqueio deduplicado (affectedRows 0) continua sucesso idempotente', async () => {
    const { connection } = fakeConnection(0)
    const [providerConfigBlock] = createProviderBudgetPrimitives({ getRepository: () => null })
    const result = await providerConfigBlock.handler({
      taskId: 'task-1', subtaskId: null, executionId: 'exec-1', generation: 1,
      metadata: { databaseTaskId: 777, phase: 'analysis', models: ['m1'], connection },
    })
    expect(result.success).toBe(true)
    expect(result.data).toEqual(expect.objectContaining({ blocked: false, deduplicated: true }))
  })

  it('sem connection abre conexão própria no pool (rollback em falha, release sempre)', async () => {
    const { calls, connection } = fakeConnection()
    const tx: string[] = []
    const pool = {
      getConnection: async () => {
        tx.push('getConnection')
        return {
          ...connection,
          beginTransaction: async () => { tx.push('begin') },
          commit: async () => { tx.push('commit') },
          rollback: async () => { tx.push('rollback') },
          release: () => { tx.push('release') },
        }
      },
    } as never
    const [providerConfigBlock] = createProviderBudgetPrimitives({ pool, getRepository: () => null })
    const result = await providerConfigBlock.handler({
      taskId: 'task-1', subtaskId: null, executionId: 'exec-1', generation: 1,
      metadata: { databaseTaskId: 777, phase: 'development', models: ['m1'] },
    })
    expect(result.success).toBe(true)
    expect(tx).toEqual(['getConnection', 'begin', 'commit', 'release'])
  })

  it('metadata incompleto ou runtime sem conexão/pool = success:false (nunca exceção; legado religa)', async () => {
    const [providerConfigBlock] = createProviderBudgetPrimitives({ getRepository: () => null })
    const missingMeta = await providerConfigBlock.handler({
      taskId: 'task-1', subtaskId: null, executionId: 'exec-1', generation: 1, metadata: {},
    })
    expect(missingMeta.success).toBe(false)
    const noRuntime = await providerConfigBlock.handler({
      taskId: 'task-1', subtaskId: null, executionId: 'exec-1', generation: 1,
      metadata: { databaseTaskId: 777, phase: 'development', models: ['m1'] },
    })
    expect(noRuntime.success).toBe(false)
  })
})

describe('D2 — dev_budget_block e roteamento do reconciler', () => {
  function fakeRepository() {
    return { blockIncompleteDevelopmentSession: vi.fn() }
  }

  it('dev_budget_block chama o método existente com taskId/subtaskId/executionId/blockMessage', async () => {
    const repository = fakeRepository()
    const [, devBudgetBlock] = createProviderBudgetPrimitives({ getRepository: () => repository })
    const result = await devBudgetBlock.handler({
      taskId: 'task-p2-1279', subtaskId: 2134, executionId: 'exec-9', generation: 1,
      metadata: { blockMessage: 'Sessão DEV esgotou 2 retomada(s)…' },
    })
    expect(result.success).toBe(true)
    expect(repository.blockIncompleteDevelopmentSession).toHaveBeenCalledWith(
      'task-p2-1279', 2134, 'exec-9', 'Sessão DEV esgotou 2 retomada(s)…',
    )
  })

  it('dev_budget_block sem repositório (fila desligada) ou metadata = success:false', async () => {
    const [, devBudgetBlock] = createProviderBudgetPrimitives({ getRepository: () => null })
    const offline = await devBudgetBlock.handler({
      taskId: 'task-1', subtaskId: 5, executionId: 'exec-1', generation: 1, metadata: { blockMessage: 'x' },
    })
    expect(offline.success).toBe(false)
    const repository = fakeRepository()
    const [, withRepo] = createProviderBudgetPrimitives({ getRepository: () => repository })
    const missing = await withRepo.handler({ taskId: 'task-1', subtaskId: null, executionId: 'exec-1', generation: 1 })
    expect(missing.success).toBe(false)
    expect(repository.blockIncompleteDevelopmentSession).not.toHaveBeenCalled()
  })

  const row = {
    tarefa_id: 909,
    subtarefa_id: 2134,
    execution_id: 'exec-9',
    budget_resume_count: 2,
    completion_nudge_count: 1,
  }

  function routingInput(handler: unknown): BudgetExhaustedRoutingInput {
    return {
      handler: handler as never,
      pool: {} as Pool,
      row,
      taskId: 'task-p2-1279',
      message: 'Sessão DEV esgotou 2 retomada(s) por parede de orçamento (compactação); intervenção necessária.',
      signature: 'compaction',
      budgetResumeLimit: 2,
    }
  }

  it('ação terminal executada dispensa o bloqueio direto duplicado', async () => {
    const handler = { handleFailure: vi.fn().mockResolvedValue(terminalSuccess) }
    expect(await routeDevelopmentBudgetExhausted(routingInput(handler))).toBe(true)
    expect(handler.handleFailure).toHaveBeenCalledWith(
      'development_budget_exhausted',
      expect.objectContaining({ taskId: 'task-p2-1279', subtaskId: 2134, executionId: 'exec-9' }),
      expect.objectContaining({ code: 'DEVELOPMENT_BUDGET_EXHAUSTED' }),
    )
    const context = handler.handleFailure.mock.calls[0][1] as { metadata: Record<string, unknown>; pool: unknown }
    expect(String(context.metadata.marker)).toBe('dev-budget-exhausted-2134')
    expect(context.metadata.blockMessage).toBe(routingInput(handler).message)
    expect(context.pool).toBeDefined()
  })

  it('flag desligada, ação não terminal ou exceção = legado continua decidindo', async () => {
    expect(await routeDevelopmentBudgetExhausted(routingInput({ handleFailure: vi.fn().mockResolvedValue(notGoverned) }))).toBe(false)
    expect(await routeDevelopmentBudgetExhausted(routingInput({ handleFailure: vi.fn().mockResolvedValue(nonTerminal) }))).toBe(false)
    expect(await routeDevelopmentBudgetExhausted(routingInput({ handleFailure: vi.fn().mockRejectedValue(new Error('boom')) }))).toBe(false)
  })

  it('mensagem roteada é determinística e não carrega a evidência crua do provider', async () => {
    const handler = { handleFailure: vi.fn().mockResolvedValue(terminalSuccess) }
    await routeDevelopmentBudgetExhausted(routingInput(handler))
    const error = handler.handleFailure.mock.calls[0][2] as { message: string }
    expect(error.message).toContain('assinatura compaction')
    expect(error.message).not.toContain('última evidência')
  })
})

describe('pontos de rollout e fiação (regra da classe: todos os caminhos de uma porta)', () => {
  it('GOVERNED_FAILURE_POINTS inclui D1/D2 com as chaves de flag da migration 0131', () => {
    expect(GOVERNED_FAILURE_POINTS).toContain('provider_config_unresolved')
    expect(GOVERNED_FAILURE_POINTS).toContain('development_budget_exhausted')
    expect(governanceFlagKey('provider_config_unresolved')).toBe('governed_failure_provider_config_unresolved')
    expect(governanceFlagKey('development_budget_exhausted')).toBe('governed_failure_development_budget_exhausted')
  })

  it('start.ts registra as primitivas e injeta a ponte nos três consumidores', () => {
    const start = readFileSync(START_FILE, 'utf8')
    expect(start).toMatch(/registerProviderBudgetPrimitives\(executor,/)
    // B9 (task-p2-1298/2214): a ponte injetada é a fronteira durável; o nome da
    // variável é `realtimeBoundary` — `realtime\w*` mantém a regressão robusta a
    // renomeações sem aceitar outro objeto que não a ponte de realtime.
    expect(start).toMatch(/new MySqlTaskCoordinatorRepository\(pool, realtime\w*, \{[\s\S]*?\}, governedFailureHandler\)/)
    expect(start).toMatch(/new MySqlDevelopmentExecutionRepository\(pool, realtime\w*, governedFailureHandler\)/)
    expect(start).toMatch(/developmentRepositoryForBudgetPrimitives = developmentRepository/)
    expect(start).toMatch(/DevelopmentSessionRecoveryReconciler\([\s\S]*?governedFailureHandler,\s*\},\s*\)/)
  })
})
