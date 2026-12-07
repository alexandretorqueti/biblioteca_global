// ---------------------------------------------------------------------------
// SubtaskReviewRunner — sessão de revisão no Console usando a cadeia ANALYST
// (T6/ST2 — docs/REVISAO-ANALISTA-SUBTAREFAS.md §3/§5).
//
// Responsabilidade desta parte: coletar UMA opinião de revisão — cadeia de
// modelos do analista (mesma query de `src/start.ts`, com cooldown e ordem),
// até N tentativas por modelo (default 3, MOTOR_REVIEW_ATTEMPTS_PER_MODEL),
// sessão via porta `consoleApi`, polling tolerante a erros transitórios do
// Console (padrão ConsoleAnalystRunner.waitForResult) e parse com o parser V1
// (`parseReviewVerdict`, T2). Modelo esgotado → cooldown de 10 min no padrão
// start.ts (UPDATE com fallback INSERT). Cadeia inteira esgotada ou vazia →
// resultado explícito `unavailable` — NUNCA aprovação silenciosa.
//
// Sem call-site de produção nesta subtarefa: a orquestração da rodada
// (resolveReviewRound/2ª opinião, T5) e a persistência são ligadas por
// subtarefas subsequentes atrás de flag.
// ---------------------------------------------------------------------------

import { asError, isTransientConsoleError, TRANSIENT_POLL_ERROR_LIMIT } from '../shared/consoleTransientErrors.js'
import { normalizeModelName } from '../shared/modelNameNormalizer.js'
import { parseReviewVerdict, type ParsedVerdict, type ReviewVerdict } from './verdictParser.js'

// ---------------------------------------------------------------------------
// Portas injetáveis (100% stubáveis — nenhum acesso real a Console/DB aqui)
// ---------------------------------------------------------------------------

/** Sessão criada no Console (compatível com `AnalystSession` do analista). */
export interface ReviewConsoleSession {
  sessionId: string
  sessionKey: string
  agentId: string
}

/** Status de sessão exposto pelo Console (compatível com `ConsoleSessionStatus`). */
export interface ReviewConsoleSessionStatus {
  isComplete: boolean
  isFailed?: boolean
  lastResponse?: string
  error?: string
}

/** Porta mínima do Console usada pelo revisor (mesmo formato do AnalystConsole). */
export interface ReviewConsoleApi {
  createSession(input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<ReviewConsoleSession>
  sendMessage(input: { session: ReviewConsoleSession; message: string }): Promise<void>
  getSessionStatus(session: ReviewConsoleSession): Promise<ReviewConsoleSessionStatus>
}

/** Porta mínima de banco (compatível com pool mysql2: resolve para `[rows, fields]`). */
export interface ReviewDb {
  query(sql: string, params?: readonly unknown[]): Promise<unknown>
}

// ---------------------------------------------------------------------------
// Contratos de entrada/saída
// ---------------------------------------------------------------------------

export interface CollectOpinionInput {
  /** Slug do projeto — parametriza a query da cadeia ANALYST. */
  projectSlug: string
  /** `agent_id` do analista do projeto (sessão do revisor aparece no Mapa). */
  agentId: string
  /** Identificador da subtarefa revisada (compõe a session key). */
  subtaskId: string | number
  /** Rodada de revisão (1, 2, ... do loop corretivo — compõe a session key). */
  round: number
  /** Prompt já montado pelo caller (ST1: `buildReviewPrompt` / T5: 2ª opinião). */
  prompt: string
}

/** Resultado da coleta de uma opinião — `available:false` ⇔ `verdict:'unavailable'`. */
export interface ReviewOpinionOutcome {
  /** `true` somente quando um modelo produziu veredito válido (aprovado/reprovado). */
  available: boolean
  /** Veredito parseado; `'unavailable'` quando a cadeia não produziu opinião. */
  verdict: ReviewVerdict
  /** Confiança declarada (0–100) ou `null` quando ausente na resposta. */
  confidence: number | null
  /** Modelo emissor normalizado (`shared/modelNameNormalizer`); `null` se indisponível. */
  model: string | null
  /** Parse completo da resposta (V1) para auditoria/roda da 2ª opinião; `null` se nunca houve resposta. */
  parsed: ParsedVerdict | null
  /** Total de tentativas consumidas na cadeia inteira. */
  attemptsMade: number
  /** Modelos visitados na ordem da cadeia (auditoria). */
  modelsTried: string[]
  /** Mensagem do último erro encontrado (quando indisponível por infraestrutura). */
  error?: string
}

export interface SubtaskReviewRunnerConfig {
  /** Tentativas por modelo; default `MOTOR_REVIEW_ATTEMPTS_PER_MODEL` ou 3 (D1). */
  attemptsPerModel?: number
  /** Deadline por tentativa aguardando a resposta da sessão; default 10 min. */
  timeoutMs?: number
  /** Intervalo do polling de status; default 3 s. */
  pollIntervalMs?: number
}

// ---------------------------------------------------------------------------
// Constantes do fluxo
// ---------------------------------------------------------------------------

/** Tipo da cadeia de modelos do revisor — mesma seleção do analista (D4). */
export const REVIEW_MODEL_TIPO = 'ANALYST'

/** Default de tentativas por modelo — mesmo orçamento de erros do motor (D1). */
export const REVIEW_DEFAULT_ATTEMPTS_PER_MODEL = 3

/**
 * Query da cadeia ANALYST — idêntica à montagem do analista em `src/start.ts`
 * (project_model_selection habilitado, exclusão de modelos em cooldown
 * (`until > NOW()`, com COLLATE explícito para o join das tabelas) e ordem
 * crescente de `ordem`). Slug e tipo entram parametrizados.
 */
const ANALYST_CHAIN_SQL = `SELECT selection.model FROM project_model_selection selection
   WHERE selection.project_slug = ? AND selection.tipo = ? AND selection.enabled = 1
     AND NOT EXISTS (
       SELECT 1 FROM motor_model_cooldown cooldown
        WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
          AND cooldown.until > NOW()
     )
   ORDER BY selection.ordem ASC`

// ---------------------------------------------------------------------------
// Helpers de resultado mysql2 (tolerantes ao formato do fake pool de testes)
// ---------------------------------------------------------------------------

/** Extrai as linhas de um resultado no formato mysql2 (`[rows, fields]`) ou array direto. */
function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    const first = result[0]
    if (Array.isArray(first)) return first as Record<string, unknown>[]
    // Fake pools podem devolver as linhas diretamente como array.
    return result as Record<string, unknown>[]
  }
  return []
}

/** Extrai `affectedRows` de um resultado de UPDATE (mysql2 OkPacket). */
function affectedRowsOf(result: unknown): number {
  const first = Array.isArray(result) ? result[0] : result
  const value = Number((first as { affectedRows?: unknown } | null | undefined)?.affectedRows)
  return Number.isFinite(value) ? value : 0
}

/** Inteiro positivo a partir de env/config, com fallback (nunca 0/negativo/NaN). */
function positiveInt(raw: unknown, fallback: number): number {
  const value = Number(raw)
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export class SubtaskReviewRunner {
  private readonly consoleApi: ReviewConsoleApi
  private readonly db: ReviewDb
  private readonly attemptsPerModel: number
  private readonly timeoutMs: number
  private readonly pollIntervalMs: number

  constructor(consoleApi: ReviewConsoleApi, db: ReviewDb, config: SubtaskReviewRunnerConfig = {}) {
    this.consoleApi = consoleApi
    this.db = db
    this.attemptsPerModel = config.attemptsPerModel
      ?? positiveInt(process.env.MOTOR_REVIEW_ATTEMPTS_PER_MODEL, REVIEW_DEFAULT_ATTEMPTS_PER_MODEL)
    this.timeoutMs = config.timeoutMs ?? positiveInt(process.env.MOTOR_REVIEW_TIMEOUT_MS, 10 * 60 * 1000)
    this.pollIntervalMs = config.pollIntervalMs ?? positiveInt(process.env.MOTOR_REVIEW_POLL_INTERVAL_MS, 3_000)
  }

  /**
   * Coleta uma opinião de revisão percorrendo a cadeia ANALYST do projeto.
   *
   * - Por modelo: até `attemptsPerModel` tentativas (sessão nova por tentativa);
   *   erro de transporte, sessão falha ou resposta sem VEREDITO válido consomem
   *   tentativa (erros transitórios 502/503/504 do polling NÃO consomem).
   * - Modelo esgotado → cooldown de 10 min (padrão start.ts) e próximo da cadeia.
   * - Cadeia vazia/esgotada ou falha de infraestrutura → `verdict:'unavailable'`
   *   explícito (nunca aprovação silenciosa — D2/gate).
   */
  async collectOpinion(input: CollectOpinionInput): Promise<ReviewOpinionOutcome> {
    let models: string[]
    try {
      models = await this.loadAnalystChain(input.projectSlug)
    } catch (error) {
      // Sem cadeia legível não há como revisar: indisponibilidade explícita.
      return this.unavailableOutcome([], 0, asError(error))
    }
    if (models.length === 0) {
      return this.unavailableOutcome([], 0, new Error('Cadeia ANALYST vazia ou integralmente em cooldown'))
    }

    const modelsTried: string[] = []
    let attemptsMade = 0
    let lastError: Error | undefined
    let lastParsed: ParsedVerdict | null = null

    for (const model of models) {
      modelsTried.push(model)
      for (let attempt = 1; attempt <= this.attemptsPerModel; attempt++) {
        attemptsMade++
        try {
          const parsed = await this.tryOpinion(input, model, attempt)
          if (parsed.verdict === 'unavailable') {
            // Resposta sem VEREDITO válido no contrato: tentativa perdida, não
            // opinião. Regra de segurança do parser V1 — nunca interpretar
            // ambiguidade como aprovação.
            lastParsed = parsed
            lastError = new Error(`Resposta do revisor (${model}) sem VEREDITO válido dentro do contrato`)
            continue
          }
          return {
            available: true,
            verdict: parsed.verdict,
            confidence: parsed.confidence,
            // Coluna/identificador de modelo sempre pela forma canônica do projeto.
            model: normalizeModelName(model),
            parsed,
            attemptsMade,
            modelsTried,
          }
        } catch (error) {
          lastError = asError(error)
        }
      }
      // Modelo esgotou as tentativas: cooldown 10 min (padrão start.ts:343) e segue.
      await this.recordModelCooldown(model, lastError ?? new Error('Tentativas esgotadas'))
    }

    return this.unavailableOutcome(modelsTried, attemptsMade, lastError, lastParsed)
  }

  // -------------------------------------------------------------------------
  // Etapas internas
  // -------------------------------------------------------------------------

  private unavailableOutcome(
    modelsTried: string[],
    attemptsMade: number,
    lastError: Error | undefined,
    lastParsed: ParsedVerdict | null = null,
  ): ReviewOpinionOutcome {
    return {
      available: false,
      verdict: 'unavailable',
      confidence: null,
      model: null,
      parsed: lastParsed,
      attemptsMade,
      modelsTried,
      ...(lastError ? { error: lastError.message } : {}),
    }
  }

  /** Lê a cadeia ANALYST do projeto (mesma query do analista, em ordem). */
  private async loadAnalystChain(projectSlug: string): Promise<string[]> {
    const result = await this.db.query(ANALYST_CHAIN_SQL, [projectSlug, REVIEW_MODEL_TIPO])
    return rowsOf(result)
      .map(row => String(row?.model ?? '').trim())
      .filter(model => model !== '')
  }

  /** Uma tentativa: sessão nova → envia o prompt → aguarda → parseia (V1). */
  private async tryOpinion(input: CollectOpinionInput, model: string, attempt: number): Promise<ParsedVerdict> {
    const session = await this.consoleApi.createSession({
      // Padrão da session key do analista (`analysis-{model}-{taskId}`), com a
      // rodada de revisão como sufixo para não colidir entre rodadas.
      key: `review-${model}-${input.subtaskId}-r${input.round}`,
      agentId: input.agentId,
      model,
      metadata: { subtaskId: input.subtaskId, round: input.round, phase: 'review', attempt },
    })
    await this.consoleApi.sendMessage({ session, message: input.prompt })
    const text = await this.waitForResult(session, input)
    // FUNÇÃO PURA (T2): nunca lança; texto malformado vira verdict 'unavailable'.
    return parseReviewVerdict(text)
  }

  /**
   * Polling de status tolerante a oscilação do Console/Gateway — espelha
   * `ConsoleAnalystRunner.waitForResult`: HTTP 502/503/504 e resets contam como
   * erro consecutivo e só matam a tentativa após `TRANSIENT_POLL_ERROR_LIMIT`;
   * qualquer status bem-sucedido zera o contador.
   */
  private async waitForResult(session: ReviewConsoleSession, input: CollectOpinionInput): Promise<string> {
    const deadline = Date.now() + this.timeoutMs
    let transientPollErrors = 0
    while (Date.now() < deadline) {
      let status: ReviewConsoleSessionStatus
      try {
        status = await this.consoleApi.getSessionStatus(session)
        transientPollErrors = 0
      } catch (error) {
        if (!isTransientConsoleError(asError(error)) || ++transientPollErrors > TRANSIENT_POLL_ERROR_LIMIT) throw error
        await sleep(this.pollIntervalMs)
        continue
      }
      if (status.isFailed) throw new Error(status.error ?? `Sessão de revisão falhou (subtarefa ${input.subtaskId})`)
      if (status.isComplete) {
        if (!status.lastResponse) throw new Error('Sessão de revisão concluiu sem resposta')
        return status.lastResponse
      }
      await sleep(this.pollIntervalMs)
    }
    throw new Error(`Timeout aguardando revisão da subtarefa ${input.subtaskId} (sessão ${session.sessionKey})`)
  }

  /**
   * Cooldown de 10 min no padrão `src/start.ts` (modelFailureRecorder): UPDATE
   * do cooldown vivo do modelo; sem linha afetada, INSERT. O nome gravado na
   * coluna `model` passa pelo normalizador do projeto (T1).
   */
  private async recordModelCooldown(model: string, error: Error): Promise<void> {
    const storedModel = normalizeModelName(model)
    const reason = error.message.slice(0, 100)
    try {
      const updateResult = await this.db.query(
        `UPDATE motor_model_cooldown
            SET until = DATE_ADD(NOW(), INTERVAL 10 MINUTE), reason = ?,
                occurrences = occurrences + 1, updated_at = NOW()
          WHERE model = ? AND until > NOW()`,
        [reason, storedModel],
      )
      if (affectedRowsOf(updateResult) === 0) {
        await this.db.query(
          `INSERT INTO motor_model_cooldown (model, reason, until, occurrences, created_at, updated_at)
           VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), 1, NOW(), NOW())`,
          [storedModel, reason],
        )
      }
    } catch {
      // Falha ao registrar cooldown não pode derrubar a coleta da opinião
      // (fail-open de infraestrutura): a cadeia continua e o resultado final
      // continua explícito.
    }
  }
}
