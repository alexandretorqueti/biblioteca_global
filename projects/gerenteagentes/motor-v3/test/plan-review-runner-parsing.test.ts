// @vitest-environment node
// ---------------------------------------------------------------------------
// plano-review-2-sessao-monitor / subtarefa 2481 — cenário 3 dos 5 do escopo:
// parsing robusto + UMA correção na MESMA sessão (padrão correctiveFeedback do
// ConsoleAnalystRunner). Resposta com JSON dentro de cerca markdown valida;
// JSON inválido gera exatamente UMA mensagem corretiva na mesma sessão; se
// continuar inválido, falha DEFINITIVA do revisor (skipped 'invalid_response'
// com assinatura plan_review_skipped — formato é violação de protocolo, não
// capacidade: sem promoção de modelo, sem cooldown, sem pendurar a tarefa).
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  PlanReviewRunner,
  PLAN_REVIEW_SKIPPED_SIGNATURE,
  parsePlanReviewResponse,
  stripPlanReviewFences,
  type PlanReviewRunInput,
} from '../src/review/PlanReviewRunner.js'
import type { ResolvedPlanReviewPrompt } from '../src/review/PlanReviewPromptResolver.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function subtarefaPlano(seq: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq,
    titulo: `Subtarefa ${seq}`,
    scope: `Escopo da subtarefa ${seq}.`,
    acceptance_criteria: [`Critério verificável da ${seq}`],
    deliverables: [`Entrega ${seq}`],
    requirements_covered: ['REQ-F-001'],
    depends_on: [],
    completion_kind: 'code_change',
    ...overrides,
  }
}

const VALID_PLAN = JSON.stringify({ subtarefas: [subtarefaPlano(1)] })
// Inválido: seq 2 sem o 1 (fora de ordem) + completion_kind ausente.
const INVALID_PLAN = JSON.stringify({
  subtarefas: [{ seq: 2, titulo: 'X', scope: 'y', acceptance_criteria: ['a'], deliverables: ['b'], requirements_covered: ['REQ-F-001'] }],
})

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000, attemptsPerModel: 1 }

function makeDb() {
  const query = vi.fn(async (sql: string) => {
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.includes('project_model_selection')) {
      return [[{ model: 'm1', provider: 'vllm' }], []]
    }
    if (normalized.toUpperCase().startsWith('UPDATE')) return [{ affectedRows: 0 }, []]
    return [{ affectedRows: 1, insertId: 1 }, []]
  })
  return { query }
}

function makePrompt() {
  const prompt: ResolvedPlanReviewPrompt = {
    text: 'PROMPT_ORIGINAL',
    promptId: 10,
    versionId: 20,
    executionRowId: 30,
    contractInstructions: 'Responda somente o JSON do contrato.',
  }
  return { resolve: vi.fn(async (): Promise<ResolvedPlanReviewPrompt> => prompt) }
}

/** Console com fila de respostas por chamada de status (1ª sessão → 1ª resposta...). */
function makeConsole(responses: Array<string | Error>) {
  const sent: string[] = []
  let idx = 0
  const createSession = vi.fn(async (input: { key: string; agentId: string }) => ({
    sessionId: 'sess-1', sessionKey: input.key, agentId: input.agentId,
  }))
  const consoleApi = {
    createSession,
    sendMessage: vi.fn(async (input: { session: unknown; message: string }) => { sent.push(input.message) }),
    getSessionStatus: vi.fn(async () => {
      const produced = responses[Math.min(idx, responses.length - 1)]
      idx += 1
      if (produced instanceof Error) throw produced
      return { isComplete: true, lastResponse: produced }
    }),
  }
  return { consoleApi, sent, createSession }
}

const baseInput: PlanReviewRunInput = {
  projectSlug: 'gerenteagentes',
  agentId: 'agente-analista',
  taskId: 1391,
  executionId: 'exec-parse-1',
  markers: { tarefaTitulo: 'T', tarefaDescricao: 'D', planoAnalista: {}, contextoFuncionalidade: 'C' },
}

// ---------------------------------------------------------------------------
// (3a) Parsing puro — cercas markdown e texto ao redor
// ---------------------------------------------------------------------------

describe('parsePlanReviewResponse — cercas e ruído ao redor do JSON', () => {
  it('JSON dentro de cerca markdown com texto ao redor valida', () => {
    const content = [
      'Analisei o plano. Segue o resultado:',
      '```json',
      VALID_PLAN,
      '```',
      'Qualquer dúvida, me avise.',
    ].join('\n')
    const parsed = parsePlanReviewResponse(content)
    expect(parsed.ok).toBe(true)
    expect(parsed.plan).not.toBeNull()
    expect(parsed.truncated).toBe(false)
  })

  it('prefere o ÚLTIMO objeto com assinatura do contrato (raciocínio JSON-liked antes)', () => {
    const content = `{"nota": "rascunho"}\nexplicação...\n${VALID_PLAN}`
    const parsed = parsePlanReviewResponse(content)
    expect(parsed.ok).toBe(true)
    expect(Array.isArray(parsed.plan?.subtarefas)).toBe(true)
  })

  it('blocos de raciocínio cerca-da (```thinking) são removidos', () => {
    const content = '```thinking\nvou responder...\n```\n' + VALID_PLAN
    expect(stripPlanReviewFences(content)).toContain('subtarefas')
    expect(parsePlanReviewResponse(content).ok).toBe(true)
  })

  it('JSON aberto sem fechamento = truncamento (parede de saída), não formato', () => {
    const parsed = parsePlanReviewResponse('{"subtarefas": [{"seq": 1, "titulo": "incompleto')
    expect(parsed.ok).toBe(false)
    expect(parsed.truncated).toBe(true)
    expect(parsed.issues[0]?.message).toContain('truncada')
  })

  it('resposta sem JSON nenhum → issue descritiva (não lança)', () => {
    const parsed = parsePlanReviewResponse('Acho que o plano está ótimo, parabéns!')
    expect(parsed.ok).toBe(false)
    expect(parsed.truncated).toBe(false)
    expect(parsed.issues.length).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// (3b) UMA correção na mesma sessão; segunda invalidação = falha definitiva
// ---------------------------------------------------------------------------

describe('correção única na MESMA sessão', () => {
  it('1ª resposta inválida + correção aceita (2ª válida) → revised, 1 sessão, 1 mensagem corretiva', async () => {
    const db = makeDb()
    const { consoleApi, sent, createSession } = makeConsole([INVALID_PLAN, VALID_PLAN])
    const runner = new PlanReviewRunner({
      consoleApi: consoleApi as never,
      db: db as never,
      promptResolver: makePrompt(),
      config: fastConfig,
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('revised')
    expect(createSession).toHaveBeenCalledTimes(1) // MESMA sessão — não reabre
    expect(sent).toHaveLength(2)
    expect(sent[0]).toBe('PROMPT_ORIGINAL')
    expect(sent[1]).toContain('não atende ao contrato analista.revisao_plano')
    expect(sent[1]).toContain('$.subtarefas[0].seq') // issues concretas na correção
  })

  it('reinválido após a correção → falha definitiva (skipped invalid_response, assinatura plan_review_skipped), exatamente 1 correção', async () => {
    const db = makeDb()
    const { consoleApi, sent, createSession } = makeConsole([INVALID_PLAN, INVALID_PLAN])
    const signals: Array<{ code: string; payload: Record<string, unknown> }> = []
    const runner = new PlanReviewRunner({
      consoleApi: consoleApi as never,
      db: db as never,
      promptResolver: makePrompt(),
      config: { ...fastConfig, emitSignal: (code, payload) => signals.push({ code, payload }) },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('invalid_response')
    expect(outcome.signature).toBe(PLAN_REVIEW_SKIPPED_SIGNATURE)
    // Exatamente UMA mensagem corretiva (a segunda invalidação encerra — não re-briefa ad infinitum).
    expect(sent).toHaveLength(2)
    // Sem promoção de modelo nem cooldown: formato não é capacidade (lição 2026-12-12).
    expect(createSession).toHaveBeenCalledTimes(1)
    const cooldownSql = db.query.mock.calls.filter(call => {
      const sql = String(call[0])
      return sql.includes('UPDATE motor_model_cooldown') || sql.includes('INSERT INTO motor_model_cooldown')
    })
    expect(cooldownSql).toHaveLength(0)
    expect(signals.some(s => s.code === PLAN_REVIEW_SKIPPED_SIGNATURE && s.payload.reason === 'invalid_response')).toBe(true)
  })
})
