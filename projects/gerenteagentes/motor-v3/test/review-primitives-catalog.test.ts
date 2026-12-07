// @vitest-environment node
/**
 * T9 (task-p2-1214, subtarefa 2) — primitivas envelope do catálogo de revisão §6
 * (`src/primitives/review.ts`): session_send, session_create, audit_log, feed_event.
 *
 * Provas (critérios da subtarefa):
 * 1. `getPrimitiveByCode` retorna as 4 codes novas e `ALL_PRIMITIVES` cresce
 *    exatamente +4 (sem duplicar codes pré-existentes);
 * 2. com o catálogo da subtarefa 1 (seed 0120) carregado,
 *    `ActionExecutor.validateCatalogPrimitives()` retorna ZERO divergências
 *    para as 6 ações novas do §6 (boot sem console.error novo);
 * 3. handlers cobrem caminho feliz, falha com `message` preenchido e
 *    dependência ausente → failure SEM throw (contrato do ActionExecutor,
 *    `result.message ?? fallback`) — tudo com consoleApi/db stubados, sem rede
 *    e sem Console real;
 * 4. resolução de valores na ordem canônica params → metadata → contexto
 *    (o seed §6 chama as primitivas SEM params; o contexto da reação basta).
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ALL_PRIMITIVES, getPrimitiveByCode, registerAllPrimitives } from '../src/primitives/index.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import {
  REVIEW_PRIMITIVES,
  sessionSend,
  sessionCreate,
  auditLog,
  feedEvent,
} from '../src/primitives/review.js'
import { ActionExecutor } from '../src/executor/ActionExecutor.js'
import type { CatalogAction, CatalogLoader } from '../src/catalog/CatalogLoader.js'

const REVIEW_CODES = ['session_send', 'session_create', 'audit_log', 'feed_event'] as const

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

interface QueryCall { sql: string; params: unknown[] }

type QueryHandler = (sql: string, params: unknown[]) => unknown

interface FakePool {
  calls: QueryCall[]
  query: (sql: string, params?: readonly unknown[]) => Promise<unknown>
  rules: Array<{ match: RegExp; handler: QueryHandler }>
  setRule: (match: RegExp, handler: QueryHandler) => void
}

function fakePool(): FakePool {
  const calls: QueryCall[] = []
  const rules: FakePool['rules'] = []
  return {
    calls,
    rules,
    setRule(match, handler) { rules.push({ match, handler }) },
    async query(sql, params = []) {
      calls.push({ sql, params: [...params] })
      const rule = rules.find(r => r.match.test(sql))
      if (!rule) throw new Error(`SQL inesperada no fake pool: ${sql.slice(0, 80)}`)
      return rule.handler(sql, params)
    },
  }
}

const header = (affectedRows: number, insertId = 0) => [{ affectedRows, insertId }]

const ctx = (overrides: Partial<PrimitiveContext> = {}): PrimitiveContext & { metadata?: Record<string, unknown> } => ({
  taskId: 'task-p2-1214',
  executionId: 'exec-review-test',
  generation: 1,
  projectSlug: 'gerenteagentes',
  repoPath: '/repo',
  worktreePath: '/wt',
  branchName: 'feat/teste',
  agentId: 'test-agent',
  db: {},
  ...overrides,
} as PrimitiveContext & { metadata?: Record<string, unknown> })

// ---------------------------------------------------------------------------
// 1. Registro no índice (+4 exatos)
// ---------------------------------------------------------------------------

describe('T9 envelope de revisão — registro no índice', () => {
  it('getPrimitiveByCode retorna as 4 codes novas (mesmas instâncias exportadas)', () => {
    expect(getPrimitiveByCode('session_send')).toBe(sessionSend)
    expect(getPrimitiveByCode('session_create')).toBe(sessionCreate)
    expect(getPrimitiveByCode('audit_log')).toBe(auditLog)
    expect(getPrimitiveByCode('feed_event')).toBe(feedEvent)
    expect(REVIEW_PRIMITIVES).toHaveLength(4)
  })

  it('ALL_PRIMITIVES cresce exatamente +4 e não duplica nenhum code', () => {
    const codes = ALL_PRIMITIVES.map(p => p.code)
    expect(new Set(codes).size, 'há codes duplicados em ALL_PRIMITIVES').toBe(codes.length)
    const withoutReview = ALL_PRIMITIVES.filter(p => !REVIEW_CODES.includes(p.code as typeof REVIEW_CODES[number]))
    expect(codes.length - withoutReview.length).toBe(4)
  })

  it('domínios batem com o seed motor_primitives da migration 0120', () => {
    expect(getPrimitiveByCode('session_send')!.domain).toBe('session')
    expect(getPrimitiveByCode('session_create')!.domain).toBe('session')
    expect(getPrimitiveByCode('audit_log')!.domain).toBe('db')
    expect(getPrimitiveByCode('feed_event')!.domain).toBe('db')
    for (const primitive of REVIEW_PRIMITIVES) {
      expect(typeof primitive.handler).toBe('function')
      expect(primitive.name).toBeTruthy()
    }
  })

  it('review.ts não importa execução de comandos (nenhum canal git/child_process)', async () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const source = await readFile(join(here, '..', 'src', 'primitives', 'review.ts'), 'utf8')
    expect(source).not.toMatch(/child_process|execSync|spawnSync|\bgit\b\s+/)
  })
})

// ---------------------------------------------------------------------------
// 2. Critério de aceite — catálogo da subtarefa 1 sem divergências
// ---------------------------------------------------------------------------

/** As 6 ações novas exatamente como a seed 0120 as publica (primitives_json). */
function seedCatalogActions(): CatalogAction[] {
  const action = (id: number, code: string, primitives: string[]): CatalogAction => ({
    id,
    code,
    name: code,
    description: null,
    primitives: primitives.map(primitive => ({ primitive })),
    onPartialFailure: 'continue' as const,
    compensationActionId: null,
    isTerminal: false,
    version: 1,
    active: true,
  })
  return [
    action(1, 'review_return_to_dev', ['session_send', 'chat_notify', 'audit_log', 'log']),
    action(2, 'review_second_opinion', ['session_create', 'audit_log', 'log']),
    action(3, 'chat_notify_divergence', ['chat_notify', 'log']),
    action(4, 'audit_log', ['audit_log', 'log']),
    action(5, 'review_fail_open', ['audit_log', 'chat_notify', 'feed_event', 'log']),
    action(6, 'calibration_record', ['audit_log', 'log']),
  ]
}

describe('T9 envelope de revisão — ActionExecutor contra o catálogo §6', () => {
  it('validateCatalogPrimitives retorna ZERO divergências para as 6 ações novas', async () => {
    const loader = {
      load: async () => ({ actions: seedCatalogActions() }),
    } as unknown as CatalogLoader
    const executor = new ActionExecutor({} as never, loader)
    registerAllPrimitives(executor)

    const divergences = await executor.validateCatalogPrimitives()
    expect(divergences).toEqual([])
    for (const code of REVIEW_CODES) {
      expect(executor.getRegisteredPrimitives()).toContain(code)
    }
  })
})

// ---------------------------------------------------------------------------
// 3. session_send
// ---------------------------------------------------------------------------

describe('session_send', () => {
  it('caminho feliz: params sessionId+message → consoleApi.sendMessage', async () => {
    const sendMessage = vi.fn(async () => {})
    const result = await sessionSend.handler(
      ctx({ consoleApi: { sendMessage } }),
      { sessionId: 'sess-1', message: 'corrija o ponto 3' },
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ sessionId: 'sess-1', messageLength: 'corrija o ponto 3'.length })
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-1', message: 'corrija o ponto 3' }),
    )
  })

  it('resolve por metadata na ordem params → metadata → contexto (correctiveContext aceito)', async () => {
    const sendMessage = vi.fn(async () => {})
    const context = ctx({
      consoleApi: { sendMessage },
      sessionId: 'ctx-sess',
      metadata: { correctiveContext: 'texto corretivo da reprovação' },
    })
    const result = await sessionSend.handler(context)
    expect(result.success).toBe(true)
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'ctx-sess',
      message: 'texto corretivo da reprovação',
    }))
  })

  it('sessionKey como localizador quando sessionId ausente', async () => {
    const sendMessage = vi.fn(async () => {})
    const result = await sessionSend.handler(
      ctx({ consoleApi: { sendMessage } }),
      { sessionKey: 'dev-model-1-s2', message: 'x' },
    )
    expect(result.success).toBe(true)
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: 'dev-model-1-s2' }))
  })

  it('sem consoleApi → failure com message, sem throw', async () => {
    const result = await sessionSend.handler(ctx({ consoleApi: undefined }), { sessionId: 's', message: 'x' })
    expect(result.success).toBe(false)
    expect(result.message).toContain('session_send')
    expect(result.message).toContain('Console API')
  })

  it('sem sessão resolvível → failure com message', async () => {
    const result = await sessionSend.handler(
      ctx({ consoleApi: { sendMessage: vi.fn() }, sessionId: undefined, sessionKey: undefined }),
      { message: 'x' },
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('sessionId/sessionKey')
  })

  it('message vazio → failure com message', async () => {
    const result = await sessionSend.handler(
      ctx({ consoleApi: { sendMessage: vi.fn() } }),
      { sessionId: 's', message: '   ' },
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('"message"')
  })

  it('consoleApi lança → failure estruturada, exceção não propaga', async () => {
    const result = await sessionSend.handler(
      ctx({ consoleApi: { sendMessage: async () => { throw new Error('Console HTTP 503') } } }),
      { sessionId: 's', message: 'x' },
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('session_send')
    expect(result.message).toContain('Console HTTP 503')
  })
})

// ---------------------------------------------------------------------------
// 4. session_create
// ---------------------------------------------------------------------------

describe('session_create', () => {
  it('caminho feliz: key/model/agentId de params; sessionId/sessionKey devolvidos no contexto', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'novo-1' }))
    const context = ctx({ consoleApi: { createSession }, model: 'openai/gpt-5.6-sol' })
    const result = await sessionCreate.handler(context, {
      key: 'review-model-task-s2',
      model: 'lmstudio/qwen3.8-27b',
      agentId: 'agente-x',
    })
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ sessionId: 'novo-1', sessionKey: 'review-model-task-s2', model: 'lmstudio/qwen3.8-27b' })
    expect(context.sessionId).toBe('novo-1')
    expect(context.sessionKey).toBe('review-model-task-s2')
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      key: 'review-model-task-s2',
      agentId: 'agente-x',
      model: 'lmstudio/qwen3.8-27b',
      metadata: expect.objectContaining({ taskId: 'task-p2-1214', sessionKind: 'review' }),
    }))
  })

  it('fallbacks: model do contexto e key derivada determinística quando não informados', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'novo-2' }))
    const context = ctx({ consoleApi: { createSession }, model: 'lmstudio/llama-70b', subtaskId: 42 })
    const result = await sessionCreate.handler(context)
    expect(result.success).toBe(true)
    // WorkerConsoleAdapter devolve apenas sessionId → mantém a key enviada
    expect(result.data).toMatchObject({ sessionKey: 'review-llama-70b-task-p2-1214-s42' })
    expect(context.sessionKey).toBe('review-llama-70b-task-p2-1214-s42')
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      key: 'review-llama-70b-task-p2-1214-s42',
      agentId: 'test-agent',
      model: 'lmstudio/llama-70b',
    }))
  })

  it('metadata tem precedência sobre o contexto', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'novo-3' }))
    const context = ctx({ consoleApi: { createSession }, metadata: { agentId: 'agente-metadata', nextModel: 'm/next' } })
    const result = await sessionCreate.handler(context, { key: 'k' })
    expect(result.success).toBe(true)
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agente-metadata', model: 'm/next' }))
  })

  it('sem consoleApi → failure com message, sem throw', async () => {
    const result = await sessionCreate.handler(ctx({ consoleApi: undefined }), { key: 'k' })
    expect(result.success).toBe(false)
    expect(result.message).toContain('session_create')
    expect(result.message).toContain('Console API')
  })

  it('sem agentId em lugar nenhum → failure com message', async () => {
    const result = await sessionCreate.handler(
      ctx({ consoleApi: { createSession: vi.fn() }, agentId: '' as string }),
      { key: 'k' },
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('agentId')
  })

  it('Console sem sessionId → failure com message', async () => {
    const result = await sessionCreate.handler(
      ctx({ consoleApi: { createSession: async () => ({}) } }),
      { key: 'k', agentId: 'a' },
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('sessionId')
  })

  it('consoleApi lança → failure estruturada', async () => {
    const result = await sessionCreate.handler(
      ctx({ consoleApi: { createSession: async () => { throw new Error('model not allowed') } } }),
      { key: 'k', agentId: 'a' },
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('model not allowed')
  })
})

// ---------------------------------------------------------------------------
// 5. audit_log
// ---------------------------------------------------------------------------

describe('audit_log', () => {
  it('caminho feliz: append em motor_operation_log com defaults canônicos', async () => {
    const pool = fakePool()
    pool.setRule(/motor_operation_log/, () => header(1))
    const context = ctx({ db: pool, databaseTaskId: 1206, subtaskId: 1902, metadata: { eventCode: 'review_verdict_rejected' } })

    const result = await auditLog.handler(context, { message: 'veredito rejected registrado' })
    expect(result.success).toBe(true)
    expect(pool.calls).toHaveLength(1)
    const { sql, params } = pool.calls[0]
    expect(sql).toContain('INSERT IGNORE INTO motor_operation_log')
    expect(params[2]).toBe('action') // phase default
    expect(params[3]).toBe('executed') // outcome default
    expect(params[4]).toBe('exec-review-test') // message_id = executionId
    expect(params[5]).toBe('review_verdict_rejected') // message_type = eventCode do contexto
    expect(params[8]).toBe('task-p2-1214') // tarefa_id
    expect(params[9]).toBe(1902) // subtarefa_id
    const resultJson = JSON.parse(String(params[16]))
    expect(resultJson).toMatchObject({ message: 'veredito rejected registrado', taskId: 'task-p2-1214', subtaskId: 1902 })
  })

  it('params explícitos sobrepõem; correlações vêm do contexto (padrão GF13)', async () => {
    const pool = fakePool()
    pool.setRule(/motor_operation_log/, () => header(1))
    const context = ctx({
      db: pool,
      correlationId: 'corr-1',
      causationId: 'caus-1',
    } as Partial<PrimitiveContext>)
    const result = await auditLog.handler(context, {
      phase: 'decision',
      outcome: 'succeeded',
      messageId: 'msg-9',
      messageType: 'review_citation_mismatch',
      operationId: 'op-fixo',
      sequence: 2,
      actionCode: 'review_second_opinion',
      reasonCode: 'ghost_citations',
      data: { citations_invalid: ['src/nao-existe.ts'] },
    })
    expect(result.success).toBe(true)
    const { params } = pool.calls[0]
    expect(params[0]).toBe('op-fixo')
    expect(params[1]).toBe(2)
    expect(params[2]).toBe('decision')
    expect(params[3]).toBe('succeeded')
    expect(params[4]).toBe('msg-9')
    expect(params[5]).toBe('review_citation_mismatch')
    expect(params[6]).toBe('corr-1')
    expect(params[7]).toBe('caus-1')
    expect(params[13]).toBe('review_second_opinion') // action_code
    expect(params[17]).toBe('ghost_citations') // reason_code
    expect(JSON.parse(String(params[16])).data).toEqual({ citations_invalid: ['src/nao-existe.ts'] })
  })

  it('aceita queryable com apenas execute (mysql2 Pool) via context.db', async () => {
    const execute = vi.fn(async () => header(1))
    const result = await auditLog.handler(ctx({ db: { execute } }), { message: 'x' })
    expect(result.success).toBe(true)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('phase fora do enum do banco → failure com message e NENHUMA SQL executada', async () => {
    const pool = fakePool()
    const result = await auditLog.handler(ctx({ db: pool }), { phase: 'review_audit' })
    expect(result.success).toBe(false)
    expect(result.message).toContain('phase')
    expect(result.message).toContain('motor_operation_log')
    expect(pool.calls).toHaveLength(0)
  })

  it('outcome fora do enum → failure com message', async () => {
    const pool = fakePool()
    const result = await auditLog.handler(ctx({ db: pool }), { outcome: 'partially_failed' })
    expect(result.success).toBe(false)
    expect(result.message).toContain('outcome')
    expect(pool.calls).toHaveLength(0)
  })

  it('sem db/pool → failure com message, sem throw', async () => {
    const result = await auditLog.handler(ctx({ db: undefined, pool: undefined } as Partial<PrimitiveContext>), { message: 'x' })
    expect(result.success).toBe(false)
    expect(result.message).toContain('audit_log')
    expect(result.message).toContain('pool/db não disponível')
  })

  it('db lança → failure estruturada (sem throw) com causa', async () => {
    const pool = fakePool()
    pool.setRule(/motor_operation_log/, () => { throw new Error('Data too long for column') })
    const result = await auditLog.handler(ctx({ db: pool }), { message: 'x' })
    expect(result.success).toBe(false)
    expect(result.message).toContain('Data too long for column')
  })
})

// ---------------------------------------------------------------------------
// 6. feed_event
// ---------------------------------------------------------------------------

describe('feed_event', () => {
  it('caminho feliz: tarefa numérica resolve por id OU external_id (padrão recorder)', async () => {
    const pool = fakePool()
    pool.setRule(/tarefa_eventos/, () => header(1))
    const result = await feedEvent.handler(
      ctx({ db: pool, databaseTaskId: 1206, subtaskId: 1902 }),
      { evento: 'review_chain_exhausted', message: 'cadeia esgotada — subtarefa segue (D2)' },
    )
    expect(result.success).toBe(true)
    expect(pool.calls).toHaveLength(1)
    const { sql, params } = pool.calls[0]
    expect(sql).toContain('INSERT INTO tarefa_eventos')
    expect(sql).toContain(`'motor'`)
    expect(sql).toContain('external_id = ? OR CAST(id AS CHAR) = ?')
    expect(params[0]).toBe('review_chain_exhausted')
    expect(params[1]).toBe('motor-v3')
    const payload = JSON.parse(String(params[2]))
    expect(payload.message).toContain('D2')
    expect(payload.executionId).toBe('exec-review-test')
    expect(payload.subtaskId).toBe(1902)
    expect(params.slice(3)).toEqual(['1206', '1206'])
  })

  it('tarefa externa usa apenas external_id; evento é recortado a 40 chars (varchar(40))', async () => {
    const pool = fakePool()
    pool.setRule(/tarefa_eventos/, () => header(1))
    const result = await feedEvent.handler(
      ctx({ db: pool, taskId: 'task-p2-1214' }),
      { evento: 'x'.repeat(60), ator: 'motor-revisao' },
    )
    expect(result.success).toBe(true)
    const { sql, params } = pool.calls[0]
    expect(sql).toContain('external_id = ?')
    expect(String(params[0])).toHaveLength(40)
    expect(params[1]).toBe('motor-revisao')
    expect(params.slice(3)).toEqual(['task-p2-1214'])
  })

  it('sem params: evento cai no eventCode do contexto/metadata (seed §6 chama sem args)', async () => {
    const pool = fakePool()
    pool.setRule(/tarefa_eventos/, () => header(1))
    const result = await feedEvent.handler(
      ctx({ db: pool, databaseTaskId: 7, metadata: { eventCode: 'review_chain_exhausted' } }),
    )
    expect(result.success).toBe(true)
    expect(pool.calls[0].params[0]).toBe('review_chain_exhausted')
  })

  it('tarefa inexistente (0 rows) → failure com message, sem throw', async () => {
    const pool = fakePool()
    pool.setRule(/tarefa_eventos/, () => header(0))
    const result = await feedEvent.handler(ctx({ db: pool }), { databaseTaskId: 999999 })
    expect(result.success).toBe(false)
    expect(result.message).toContain('não encontrada')
    expect(result.message).toContain('999999')
  })

  it('sem tarefa resolvível no contexto → failure com message', async () => {
    const pool = fakePool()
    const result = await feedEvent.handler(ctx({ db: pool, taskId: '', databaseTaskId: undefined }), {})
    expect(result.success).toBe(false)
    expect(result.message).toContain('tarefa de destino indisponível')
    expect(pool.calls).toHaveLength(0)
  })

  it('sem db/pool → failure com message', async () => {
    const result = await feedEvent.handler(ctx({ db: undefined, pool: undefined } as Partial<PrimitiveContext>), { evento: 'x' })
    expect(result.success).toBe(false)
    expect(result.message).toContain('pool/db não disponível')
  })

  it('db lança → failure estruturada (feed nunca derruba o fluxo)', async () => {
    const pool = fakePool()
    pool.setRule(/tarefa_eventos/, () => { throw new Error('ER_LOCK_WAIT_TIMEOUT') })
    const result = await feedEvent.handler(ctx({ db: pool }), { databaseTaskId: 1, evento: 'x' })
    expect(result.success).toBe(false)
    expect(result.message).toContain('ER_LOCK_WAIT_TIMEOUT')
  })
})

// ---------------------------------------------------------------------------
// 7. Contrato ActionExecutor: message preenchido em TODAS as falhas
// ---------------------------------------------------------------------------

describe('T9 envelope — contrato de falha do ActionExecutor', () => {
  it('toda falha das 4 primitivas traz `message` e `error` preenchidos (sem throw)', async () => {
    const cases = [
      sessionSend,
      sessionCreate,
      auditLog,
      feedEvent,
    ]
    for (const primitive of cases) {
      // contexto vazio: nenhuma dependência disponível
      const bare = ctx({ db: undefined, consoleApi: undefined, pool: undefined } as Partial<PrimitiveContext>)
      const result = await primitive.handler(bare, {})
      expect(result.success, `${primitive.code} não deveria ter sucesso sem dependências`).toBe(false)
      expect(result.message, `${primitive.code} deve preencher message (fallback do executor)`).toBeTruthy()
      expect(result.error, `${primitive.code} deve preencher error (legado)`).toBeTruthy()
      expect(result.message).toContain(primitive.code)
    }
  })
})
