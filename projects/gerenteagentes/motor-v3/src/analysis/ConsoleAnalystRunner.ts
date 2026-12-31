import { randomUUID } from 'node:crypto'
import { access, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { AnalysisRunner, TaskSnapshot } from '../coordinator/TaskCoordinator.js'
import type { ClarificationResumeInput } from '../coordinator/ClarificationCheckpoints.js'
import { mapHostRepoPathToContainer } from '../execution/GitWorktreePreparer.js'
import { asError, isTransientConsoleError, TRANSIENT_POLL_ERROR_LIMIT } from '../shared/consoleTransientErrors.js'
import { budgetResumeLines, classifyFailureSignature, failureSignatureLabel, isBudgetFailureSignature, TAKEOVER_PATTERN, type FailureSignature } from '../shared/failureSignature.js'
import { isSessionTakeoverError } from '../shared/sessionTakeover.js'
import {
  LOCAL_MISSION_MIN_BUDGET_ENV,
  resolveLocalMissionBudgetFloorMs,
  resolveLocalMissionBudgetMs,
} from '../shared/localMissionBudget.js'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'
import type { Pool as MySqlPool } from 'mysql2/promise'
import {
  AnalystProviderCapacityHeldError,
  analystFallbackEffectiveProvider,
  isCrossProviderFallback,
  recheckAnalystFallbackCapacity,
  type AnalystFallbackCandidatePair,
  type ProviderCapacityDecideFn,
} from '../shared/providerCapacityWait.js'
import type { AnalystChainPair } from './AnalystModelChain.js'
import { parseAnalystReply, type AnalysisOutcome } from './AnalystReply.js'
import {
  buildAnalysisAcknowledgementCorrection,
  buildAnalysisContextConfirmation,
  buildAnalysisContextMessage,
  buildAnalysisDescriptionReference,
  buildAnalysisPromptActivation,
  buildAnalysisPromptBlock,
  buildClarificationAnswerConfirmation,
  buildClarificationContinuation,
  buildClarificationDescriptionReference,
  isContextAcknowledgement,
  splitAnalysisDescription,
  splitAnalysisPrompt,
} from './PromptChunking.js'

export interface AnalysisPromptResolver {
  resolve(task: TaskSnapshot, executionId: string, context?: { descriptionReference: string; confirmation: string; chunkCount: number; descriptionLength: number }): Promise<{ text: string; contractText: string; contractSchema: unknown }>
}

export interface AnalystConsole {
  createSession(input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<AnalystSession>
  sendMessage(input: { session: AnalystSession; message: string }): Promise<void>
  getSessionStatus(session: AnalystSession): Promise<ConsoleSessionStatus>
  archiveSession?(sessionKey: string): Promise<{ archived: boolean; error?: string }>
  abortSession?(session: AnalystSession): Promise<{ aborted: boolean; error?: string }>
}

export interface ConsoleSessionStatus {
  isComplete: boolean
  isFailed?: boolean
  lastResponse?: string
  error?: string
  activity?: { fingerprint?: string; repeatedToolCalls: number }
  /**
   * `stopReason` da última mensagem assistant quando o run concluiu (ex.:
   * 'length' = resposta cortada pelo limite de saída — subtarefa 2134,
   * 2026-12-12). Consumidores de continuação distinguem parede de orçamento
   * de violação de protocolo sem reconsultar o histórico.
   */
  finishReason?: string
  /**
   * Nota de erro do próprio describe quando o run terminou SEM resposta final
   * (ex.: 'request timed out' do Gateway). Preserva a evidência da parede de
   * tempo no estado completo, onde antes só existia `{ isComplete: true }`.
   */
  lastRunError?: string
  /**
   * Lane da sessão ocupada: o Console expõe um run ainda em execução
   * (`hasActiveRun === true`). Sinal já detectado internamente por
   * `getSessionStatus` e antes descartado. Consumidores de retomada (ex.:
   * AnalysisSessionRecoveryReconciler) NÃO devem enviar mensagem enquanto a
   * lane está ocupada: em agente congestionado (queued_behind_active_work) o
   * novo prompt no meio do run ativo provoca EmbeddedAttemptSessionTakeoverError
   * ("session file changed while embedded prompt lock was released") e mata a
   * sessão de recuperação (incidente 1137, 2026-11-27). Campo opcional: a
   * ausência equivale a "lane livre" para consumidores existentes.
   */
  laneBusy?: boolean
}

export interface AnalystSession {
  sessionId: string
  sessionKey: string
  agentId: string
}

export interface AnalystSessionAuditContext {
  taskId: string
  executionId: string
  analysisAttemptId: string
  modelAttempt: number
  model?: string
  /**
   * Provider do PAR da cadeia para o modelo executado (coluna
   * `project_model_selection.provider`, ou prefixo `org/model` no fluxo
   * legado). Bug B (tarefa fix-analyst-reserva-pre-claim, subtarefa 2): sem
   * ele uma sessão em `qwen4-35b-a3b-cpu` não tem provider derivável e o par
   * efetivo nunca é persistido. Ausente quando a cadeia não veio em pares.
   */
  provider?: string
  phase: string
  messageKey?: string
  /**
   * Subtarefa 4 (task-p2-1441, Desvio 6): deadline EFETIVO de espera do
   * candidato corrente (ms) após o piso de missão local — resolução
   * recalculada por PAR (model, provider), nunca capturada uma única vez do
   * config. Registrado na auditoria como evidência de qual parede cada
   * tentativa usou.
   */
  timeoutMs?: number
  /** true quando o par do candidato foi classificado como provider local. */
  budgetLocal?: boolean
  /** true quando o piso local foi aplicado sobre valor configurado menor. */
  budgetFloored?: boolean
}

export class AnalystSessionStillActiveError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AnalystSessionStillActiveError'
  }
}

export class AnalystSessionInterruptedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AnalystSessionInterruptedError'
  }
}

/**
 * Parede física de orçamento esgotada na análise (tarefa
 * task-urg-phantom-session-5458 / evidência task-p2-1428): a sessão do analista
 * morreu por contexto/saída/tempo — ou por takeover auto-infligido
 * (`EmbeddedAttemptSessionTakeoverError`) — e o teto de retomadas na MESMA
 * sessão acabou. Propagado para o coordinator decidir bloqueio honesto com a
 * assinatura embutida (padrão `development_budget_exhausted` do WorkerLauncher,
 * commit c6e66bd7); NUNCA dispara promoção de modelo nem cooldown.
 */
export class AnalystBudgetWallExhaustedError extends Error {
  readonly signature: string
  /** Evidência da última falha detectada antes/durante as retomadas. */
  readonly evidence?: string
  constructor(signature: string, message: string, options?: { cause?: unknown; evidence?: string }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'AnalystBudgetWallExhaustedError'
    this.signature = signature
    if (options?.evidence) this.evidence = options.evidence
  }
}

// Subtarefa 3 (task-p2-1441, 5c) + task-p2-1439 (desvio 3): a assinatura canônica
// de takeover vive na fonte única compartilhada; o alias mantém o mesmo conjunto
// de marcas de `TAKEOVER_PATTERN` (failureSignature.ts) para consumidores
// existentes (start.ts) — sem redefinir o conjunto localmente.
export const SESSION_TAKEOVER_PATTERN: RegExp = TAKEOVER_PATTERN

/** Predicate shared da parede auto-infligida/takeover (fonte única). */
export { isSessionTakeoverError } from '../shared/sessionTakeover.js'

export interface ConsoleAnalystRunnerConfig {
  timeoutMs: number
  pollIntervalMs: number
  /** Extensões máximas de espera quando a sessão ainda está ativa após timeout. Default 2. */
  maxLivenessExtensions?: number
  /** Pedidos máximos de continuação na mesma sessão após interrupção sem resposta. Default 2. */
  maxContinuationNudges?: number
  /**
   * Teto de retomadas por parede física (orçamento/takeover auto-infligido) na
   * MESMA sessão do analista — espelho de `budgetResumeLimit` do WorkerLauncher.
   * Env `MOTOR_ANALYST_WALL_RESUMES`, default 2 (tarefa task-urg-phantom-session-
   * 5458). Esgotado → bloqueio honesto com assinatura; nunca promoção de modelo.
   */
  budgetResumeLimit?: number
  /**
   * Subtarefa 4 (task-p2-1441, Desvio 6): piso de orçamento para missão em
   * provider local aplicado ao timeout da Análise por PAR (model, provider).
   * Default: env `MOTOR_LOCAL_MISSION_MIN_BUDGET_MS` (ausente/inválido ⇒ 3h).
   * `timeoutMs` (MOTOR_ANALYSIS_TIMEOUT_MS) permanece como TETO configurado —
   * nunca piso — para pares pagos.
   */
  localMissionFloorMs?: number
  workspacePreflight: boolean
  workspacePathMapper?: (repoPath: string) => string | null
  modelResolver?: (task: TaskSnapshot) => Promise<string | undefined>
  modelChainResolver?: (task: TaskSnapshot) => Promise<readonly string[]>
  /**
   * Bug B (tarefa fix-analyst-reserva-pre-claim, subtarefa 2): resolvedor de
   * PARES (modelo+provider) da cadeia. Tem precedência sobre
   * `modelChainResolver` quando presente — modelos de nome puro
   * (`qwen4-35b-a3b-cpu`) só têm provider na coluna
   * `project_model_selection.provider`, e sem o par o re-check cross-provider
   * (`isCrossProviderFallback`) fica inoperante. Ausente → comportamento
   * legado idêntico (cadeia de nomes, provider derivado do prefixo).
   */
  modelChainPairResolver?: (task: TaskSnapshot) => Promise<readonly AnalystChainPair[]>
  /**
   * task-p2-1381 subtarefa 1 — "Limites por provider": pool MySQL para o
   * re-check transacional de capacidade antes do fallback cruzar provider.
   * Quando ausente, o comportamento é idêntico ao legado (sem gate novo).
   */
  capacityPool?: MySqlPool
  /** Injetável nos testes unitários; default chama `providerCapacityDecision`. */
  decideCapacity?: ProviderCapacityDecideFn
  promptResolver?: AnalysisPromptResolver
  modelFailureRecorder?: (model: string, error: Error) => Promise<void>
  /** Roteia falhas H2/H3/H4 pelo catálogo quando a flag correspondente está ativa. */
  governedFailureHandler?: GovernedFailureHandler
  onSessionCreated?: (session: AnalystSession, context: AnalystSessionAuditContext) => Promise<void>
  /** Vincula uma sessão já persistida antes de uma retomada pós-restart. */
  onSessionResumed?: (session: AnalystSession, context: AnalystSessionAuditContext) => Promise<void>
  onMessageSent?: (session: AnalystSession, message: string, context: AnalystSessionAuditContext) => Promise<void>
  onResponseReceived?: (session: AnalystSession, response: string, context: AnalystSessionAuditContext) => Promise<void>
  onSessionCompleted?: (session: AnalystSession, context: AnalystSessionAuditContext) => Promise<void>
  onSessionFailure?: (session: AnalystSession | undefined, error: Error, context: AnalystSessionAuditContext) => Promise<void>
  /**
   * Emitido quando o analista devolve perguntas: a sessão permanece aberta
   * aguardando a resposta do usuário (checkpoint de clarificação) em vez de
   * ser concluída. A persistência do checkpoint em si acontece no
   * repositório (persistAnalysis), na mesma transação do chat.
   */
  onClarificationCheckpoint?: (session: AnalystSession, outcome: { summary: string; questions: string[] }, context: AnalystSessionAuditContext) => Promise<void>
}

/** Assinatura usada quando a parede é takeover auto-infligido sem assinatura de orçamento. */
export const SESSION_TAKEOVER_SIGNATURE = 'session_takeover'

export class ConsoleAnalystRunner implements AnalysisRunner {
  private readonly config: ConsoleAnalystRunnerConfig
  /** Teto efetivo de retomadas por parede física (env MOTOR_ANALYST_WALL_RESUMES). */
  private readonly wallResumeLimit: number
  /** Piso de missão local (ms) para o deadline da Análise (env MOTOR_LOCAL_MISSION_MIN_BUDGET_MS). */
  private readonly localMissionFloorMs: number

  constructor(private readonly consoleApi: AnalystConsole, config: Partial<ConsoleAnalystRunnerConfig> = {}) {
    this.config = {
      timeoutMs: config.timeoutMs ?? 30 * 60 * 1000,
      pollIntervalMs: config.pollIntervalMs ?? 5_000,
      // Os testes unitários usam workspaces sintéticos; o processo real liga
      // explicitamente o gate na montagem do Motor.
      workspacePreflight: config.workspacePreflight ?? true,
      workspacePathMapper: config.workspacePathMapper ?? mapHostRepoPathToContainer,
      modelResolver: config.modelResolver,
      modelChainResolver: config.modelChainResolver,
      modelChainPairResolver: config.modelChainPairResolver,
      capacityPool: config.capacityPool,
      decideCapacity: config.decideCapacity,
      promptResolver: config.promptResolver,
      modelFailureRecorder: config.modelFailureRecorder,
      governedFailureHandler: config.governedFailureHandler,
      onSessionCreated: config.onSessionCreated,
      onSessionResumed: config.onSessionResumed,
      onMessageSent: config.onMessageSent,
      onResponseReceived: config.onResponseReceived,
      onSessionCompleted: config.onSessionCompleted,
      onSessionFailure: config.onSessionFailure,
      onClarificationCheckpoint: config.onClarificationCheckpoint,
    }
    // task-urg-phantom-session-5458 — espelho do budgetResumeLimit do WorkerLauncher.
    this.wallResumeLimit = Math.max(1, Math.floor(config.budgetResumeLimit ?? Number(process.env.MOTOR_ANALYST_WALL_RESUMES ?? 2)))
    this.localMissionFloorMs = Math.max(
      1,
      Math.floor(config.localMissionFloorMs ?? resolveLocalMissionBudgetFloorMs(process.env[LOCAL_MISSION_MIN_BUDGET_ENV])),
    )
  }

  /**
   * Subtarefa 4 (task-p2-1441, Desvio 6): resolve o deadline de espera de um
   * candidato. O valor configurado (`timeoutMs`, hoje MOTOR_ANALYSIS_TIMEOUT_MS
   * ≈ 25min em produção) é TETO, não piso: pares em provider local
   * (`llama-*`/`ollama*`) recebem o piso de 3h
   * (`MOTOR_LOCAL_MISSION_MIN_BUDGET_MS`) com warn auditado; pares pagos
   * preservam integralmente o configurado. Recalculado a CADA candidato — a
   * cadeia single-pass da política de capacidade pode misturar
   * providers/pisos. Fonte única: `shared/localMissionBudget.ts` (sub 2515) —
   * quem conta e quem usa a parede compartilham a mesma decisão.
   */
  private resolveCandidateBudgetMs(
    model?: string | null,
    provider?: string | null,
  ): { budgetMs: number; local: boolean; floored: boolean } {
    const resolution = resolveLocalMissionBudgetMs({
      configuredMs: this.config.timeoutMs,
      provider: provider ?? null,
      model: model ?? null,
      floorMs: this.localMissionFloorMs,
      onWarn: warnMessage => {
        console.warn('[ConsoleAnalystRunner]', warnMessage, JSON.stringify({
          model: model ?? null,
          provider: provider ?? null,
          configuredMs: this.config.timeoutMs,
          floorMs: this.localMissionFloorMs,
        }))
      },
    })
    // `budgetMs` só é null quando não-local e configurado inválido — mantém o
    // comportamento histórico do config (sem inventar localidade).
    return { ...resolution, budgetMs: resolution.budgetMs ?? this.config.timeoutMs }
  }

  async start(task: TaskSnapshot, executionId: string): Promise<AnalysisOutcome> {
    if (this.config.workspacePreflight) await this.preflightWorkspace(task)
    // Uma nova entrega da mensagem pode reutilizar o mesmo executionId. O
    // identificador abaixo impede que o Console devolva uma sessão/histórico
    // de uma tentativa anterior como se fosse desta execução.
    const analysisAttemptId = randomUUID()
    const descriptionChunks = splitAnalysisDescription(task.description)
    const context = {
      descriptionReference: buildAnalysisDescriptionReference(descriptionChunks.length),
      confirmation: buildAnalysisContextConfirmation(task.description, descriptionChunks.length),
      chunkCount: descriptionChunks.length,
      descriptionLength: (task.description || 'N/A').trim().length || 3,
    }
    const resolvedPrompt = this.config.promptResolver
      ? await this.config.promptResolver.resolve(task, executionId, context)
      : { text: `${this.prompt(task, context.descriptionReference)}\n\n${context.confirmation}`, contractText: '', contractSchema: undefined }
    const modelChainPairs = this.config.modelChainPairResolver ? await this.config.modelChainPairResolver(task) : null
    let candidates: AnalystFallbackCandidatePair[]
    if (modelChainPairs && modelChainPairs.length > 0) {
      candidates = modelChainPairs.map(pair => ({ model: pair.model, provider: pair.provider ?? null }))
    } else {
      const models = this.config.modelChainResolver
        ? await this.config.modelChainResolver(task)
        : [await this.config.modelResolver?.(task)].filter((model): model is string => Boolean(model))
      const list: ReadonlyArray<string | undefined> = models.length > 0 ? [...models] : [undefined]
      candidates = list.map(model => ({ model: model ?? null, provider: null }))
    }
    // task-p2-1381 subtarefa 1 — "Limites por provider": candidatos cujo provider
    // efetivo difere do reservado precisam re-verificar cota ANTES da sessão;
    // se a cadeia inteira esgotar em saturação, propaga erro de CAPACIDADE para
    // o coordinator re-enfileirar (nunca bloqueia nem consome tentativa).
    const heldProviderLimits: Array<{ model: string | undefined; provider: string }> = []
    let lastError: Error | null = null
    // Subtarefa 3 (task-p2-1441, 5b): sessão do candidato anterior a ser
    // abortada preventivamente antes de createSession do próximo candidato —
    // somente quando a falha é promotora de cadeia (provider indisponível) e
    // a sessão anterior NÃO segue ativa/laneBusy (caminho
    // AnalystSessionStillActiveError nunca aborta: handoff ao reconciliador).
    let pendingAbortSession: AnalystSession | undefined

    for (const [index, candidate] of candidates.entries()) {
      if (pendingAbortSession && this.consoleApi.abortSession) {
        const stale = pendingAbortSession
        pendingAbortSession = undefined
        try { await this.consoleApi.abortSession(stale) } catch { /* best-effort: nunca impede o próximo candidato */ }
      }
      const model = candidate.model ?? undefined
      const pair = { model: candidate.model, provider: candidate.provider ?? null }
      if (this.config.capacityPool && isCrossProviderFallback(pair, task.reservedProvider)) {
        const decisionResult = await this.checkCandidateCapacity(task, pair)
        if (decisionResult === 'saturated') {
          const effectiveProvider = analystFallbackEffectiveProvider(pair) ?? ''
          heldProviderLimits.push({ model, provider: effectiveProvider })
          continue // sem cota → não abre sessão neste candidato; segue a cadeia
        }
      }
      let phase = 'create_session'
      const modelAttempt = index + 1
      let session: AnalystSession | undefined
      let sequence = 0
      let lastMessageKey: string | undefined
      // Subtarefa 4 (Desvio 6): deadline POR PAR do candidato corrente — piso
      // local (3h) para llama-*/ollama*, configurado preservado para pagos.
      const candidateBudget = this.resolveCandidateBudgetMs(candidate.model, pair.provider)
      const candidateTimeoutMs = candidateBudget.budgetMs
      const audit = (currentPhase: string, messageKey?: string): AnalystSessionAuditContext => ({
        taskId: task.taskId, executionId, analysisAttemptId, modelAttempt, ...(model ? { model } : {}), ...(pair.provider ? { provider: pair.provider } : {}), phase: currentPhase, timeoutMs: candidateTimeoutMs, budgetLocal: candidateBudget.local, budgetFloored: candidateBudget.floored, ...(messageKey ? { messageKey } : {}),
      })
      const send = async (currentPhase: string, message: string): Promise<void> => {
        const messageKey = `${analysisAttemptId}:${modelAttempt}:${++sequence}`
        lastMessageKey = messageKey
        await this.consoleApi.sendMessage({ session: session!, message })
        await this.config.onMessageSent?.(session!, message, audit(currentPhase, messageKey))
      }
      const wait = async (currentPhase: string): Promise<string> => {
        const response = await this.waitWithContinuation(session!, task, send, currentPhase, candidateTimeoutMs)
        await this.config.onResponseReceived?.(session!, response, audit(currentPhase, lastMessageKey))
        return response
      }
      try {
        session = await this.consoleApi.createSession({
          // O formato da sessionKey é `analysis-{model}-{taskId}`. O Console
          // normaliza automaticamente via toAgentStoreSessionKey, portanto o
          // prefixo `agent:` não é mais necessário. O AnalysisSessionRecoveryReconciler
          // lê session_key direto do banco, sendo transparente à mudança de formato.
          key: `analysis-${model ?? 'console-default'}-${task.taskId}`,
          agentId: task.agentId,
          ...(model ? { model } : {}),
          metadata: { taskId: task.taskId, executionId, analysisAttemptId, phase: 'analysis', attempt: modelAttempt },
        })
        await this.config.onSessionCreated?.(session, audit('create_session'))
        phase = 'context'
        await this.sendDescriptionContext(session, task, descriptionChunks, send, wait)
        phase = 'prompt'
        await this.sendAnalysisPrompt(resolvedPrompt.text, send, wait)
        phase = 'response'
        const content = await wait(phase)
        try {
          const outcome = parseAnalystReply(content, resolvedPrompt.contractSchema, task.taskType)
          await this.announceOutcome(session, outcome, audit, lastMessageKey)
          return outcome
        } catch (parseError) {
          // Mesmo modelo recebe uma única oportunidade de reparar a resposta
          // com o contrato ativo; somente então há fallback na cadeia.
          const error = asError(parseError)
          phase = 'correction'
          await send(phase, this.correctiveFeedback(error, resolvedPrompt.contractText))
          phase = 'corrected_response'
          const outcome = parseAnalystReply(await wait(phase), resolvedPrompt.contractSchema, task.taskType)
          await this.announceOutcome(session, outcome, audit, lastMessageKey)
          return outcome
        }
      } catch (error) {
        const rawError = asError(error)
        lastError = this.annotateError(rawError, { task, executionId, analysisAttemptId, modelAttempt, model, phase })
        await this.config.onSessionFailure?.(session, lastError, audit(phase))
        if (rawError instanceof AnalystSessionStillActiveError) {
          // Sessão segue viva após todas as extensões: jamais abrir outro modelo
          // nem registrar falha de modelo (bloqueio 5441, 2026-12-30).
          break
        }
        // task-urg-phantom-session-5458 (evidência task-p2-1428): a cadeia de
        // candidatos promovia modelo para QUALQUER erro que não fosse sessão
        // ativa/falha governada terminal — sem nunca consultar o classificador
        // compartilhado. A linha 915 abriu qwen3.8-flash um segundo depois da
        // 914 morrer por takeover auto-infligido e ninguém leu o resultado.
        // Regra de ouro do projeto (failureSignature.ts / subtarefa 2134):
        // falha de ORÇAMENTO pertence à MESMA sessão; só provider_unavailable/
        // unknown evoluem a cadeia. Classificar ANTES de qualquer avanço.
        const signature = classifyFailureSignature({ text: rawError.message })
        // Subtarefa 3 (task-p2-1441, 5d): takeover house em shared
        // (`isSessionTakeoverError`, subtarefa 2 — inclui as marcas canônicas
        // de laneBusy), sem drift da cópia local.
        const takeover = isSessionTakeoverError(rawError)
        const wall = isBudgetFailureSignature(signature) || takeover
          || rawError instanceof AnalystSessionInterruptedError || this.isTerminalWithoutResponse(rawError)
        if (wall && session) {
          // Parede física/takeover: tentar continuação na MESMA sessão com teto
          // próprio antes de considerar o candidato culpado. Nunca abrir segunda
          // sessão enquanto a primeira existir no gateway (laneBusy ⇒ handoff ao
          // AnalysisSessionRecoveryReconciler, padrão AnalystSessionStillActive).
          // NUNCA abrir segunda sessão para a mesma execução enquanto a primeira
          // existir no gateway: lane ocupada ⇒ handoff ao AnalysisSessionRecovery-
          // Reconciler (padrão AnalystSessionStillActiveError — break sem promover).
          let laneAlive = false
          try { laneAlive = (await this.consoleApi.getSessionStatus(session)).laneBusy === true } catch { /* fail-open */ }
          if (laneAlive) {
            console.warn('[ConsoleAnalystRunner] Parede com sessão ainda ativa no gateway; handoff ao reconciliador de recuperação', { taskId: task.taskId, sessionKey: session.sessionKey })
            throw new AnalystSessionStillActiveError(`Sessão do analista segue ativa após falha de parede física (tarefa ${task.taskId}); handoff ao AnalysisSessionRecoveryReconciler`)
          }
          const wallOutcome = await this.tryWallContinuation(task, executionId, analysisAttemptId, modelAttempt, model, pair.provider ?? null, session, phase, lastError, candidateTimeoutMs, resolvedPrompt.contractSchema)
          if (wallOutcome) return wallOutcome
          // task-p2-1439 (desvio 3) × task-p2-1441 (5d): o classificador agora casa
          // takeover como parede (`run_interrupted_with_partial_output`); o token
          // de auditoria `session_takeover` permanece PRIORITÁRIO quando a marca
          // é takeover/laneBusy — sem drift com os testes promovidos da 1441.
          const wallSignature = takeover ? SESSION_TAKEOVER_SIGNATURE : signature
          throw new AnalystBudgetWallExhaustedError(
            wallSignature === 'unknown' ? SESSION_TAKEOVER_SIGNATURE : wallSignature,
            `Análise interrompida por parede física (${failureSignatureLabel(wallSignature as FailureSignature)}${wallSignature === 'unknown' ? ' / takeover auto-infligido' : ''}) após esgotar ${this.wallResumeLimit} retomada(s) na mesma sessão; tarefa ${task.taskId}`,
            { cause: rawError, evidence: lastError.message.slice(0, 500) },
          )
        }
        const governed = await this.handleGovernedFailure(task, executionId, analysisAttemptId, modelAttempt, model, session, phase, lastError)
        if (governed?.terminal) break
        // Sub 3 (5d): ANTES de qualquer promoção, sondar a sessão corrente no
        // gateway. Se ainda ativa/laneBusy, jamais abrir uma 2ª sessão
        // concorrente — handoff ao reconciliador (padrão
        // AnalystSessionStillActiveError, break sem promote/cooldown). Só quando
        // a promoção é possível (falha não-governada e promotora).
        const promotable = !!model && !wall && this.isModelUnavailable(lastError) && !governed?.handled
        if (session && promotable) {
          let laneAlive = false
          try { laneAlive = (await this.consoleApi.getSessionStatus(session)).laneBusy === true } catch { /* fail-open */ }
          if (laneAlive) {
            console.warn('[ConsoleAnalystRunner] Sessão do analista ainda ativa no gateway após falha; handoff ao reconciliador de recuperação', { taskId: task.taskId, sessionKey: session.sessionKey })
            throw new AnalystSessionStillActiveError(`Sessão do analista segue ativa após falha (tarefa ${task.taskId}); handoff ao AnalysisSessionRecoveryReconciler`)
          }
        }
        // Regra 3 (sub 3 / Desvio 5a): promoção SOMENTE com indisponibilidade
        // ESTRUTURADA de provedor — nenhuma pattern de tempo/interrupção promove.
        // Parede/budget NUNCA chega aqui — foi tratada acima via
        // tryWallContinuation ou bloqueio honesto.
        if (promotable) {
          await this.config.modelFailureRecorder?.(model!, lastError)
          // 5b: só a falha PROMOTORA (provider_unavailable estruturado) agenda o
          // abort preventivo da sessão anterior antes do próximo candidato.
          if (session) pendingAbortSession = session
        }
      }
    }
    if (heldProviderLimits.length > 0) {
      // Cadeia esgotada com ao menos um candidato cross-provider pulado por
      // saturação: o resultado honesto é retenção de CAPACIDADE (capacity_wait),
      // não uma falha do trabalho — mesmo quando um candidato anterior também
      // falhou, pois nenhum ponto da cadeia tinha cota para rodar. O
      // coordinator trata esta instância como requeue durável; a mensagem do
      // último erro real vai no detalhe para diagnóstico.
      const saturated = heldProviderLimits.map(h => `${h.model}@${h.provider}`).join(', ')
      throw new AnalystProviderCapacityHeldError(
        `fallback_analysis_provider_saturated: candidatos cross-provider sem cota (${saturated})`,
        {
          reasonCode: 'provider_limit_held',
          deferredReason: 'analysis_provider_capacity_held',
          heldCandidates: heldProviderLimits,
          ...(lastError ? { lastErrorMessage: lastError.message.slice(0, 300) } : {}),
        },
      )
    }
    throw lastError ?? new Error(`Nenhum modelo configurado para análise da tarefa ${task.taskId}`)
  }

  /**
   * O contexto do projeto é um pré-requisito do Analista, não uma pergunta
   * de produto. Falhe antes de resolver prompt ou criar sessão quando o
   * projeto ainda não foi materializado.
   */
  /** Re-check transacional de um candidato antes de criar sessão (pool injetado). */
  private async checkCandidateCapacity(task: TaskSnapshot, candidate: AnalystFallbackCandidatePair): Promise<'available' | 'saturated'> {
    const pool = this.config.capacityPool!
    let connection
    try {
      connection = await pool.getConnection()
      await connection.beginTransaction()
      return await recheckAnalystFallbackCapacity(connection, candidate, { decide: this.config.decideCapacity }) === 'saturated'
        ? 'saturated'
        : 'available'
    } finally {
      if (connection) {
        try { await connection.commit() } catch { /* rollback implícito na liberação */ }
        connection.release()
      }
    }
  }

  private async preflightWorkspace(task: TaskSnapshot): Promise<void> {
    const workspace = (task.repoPath ?? '').trim()
    const fail = (reason: string): never => {
      throw new Error(`project_setup_preflight_failed: projeto sem setup concluído (${reason})`)
    }
    if (!workspace) {
      // Incidente 27/11 (projeto 16 / tarefa 1138 / bloqueio 3568): linha em
      // projeto_motor_config inexistente deixa repoPath vazio — isso NÃO é
      // repo inacessível, é config do motor faltando. Mensagem canônica sem
      // 'repo_inacessivel' para o TaskCoordinator classificar como
      // 'setup_faltando' (sem tocar setup_status) e notificar o Monitor.
      if (task.motorConfigPresent === false) {
        throw new Error(`project_setup_preflight_failed: projeto_motor_config ausente para projeto_id=${task.projetoId ?? 'desconhecido'} (registrar config do motor)`)
      }
      fail('repo_inacessivel: repoPath/workspace vazio')
    }
    const mappedWorkspace = this.config.workspacePathMapper?.(workspace)
    const candidates = [...new Set([workspace, mappedWorkspace].filter((path): path is string => Boolean(path)))]
    let lastError: unknown
    let repositoryFound = false
    for (const candidate of candidates) {
      try {
        if (!(await stat(candidate)).isDirectory()) continue
        repositoryFound = true
        // Snapshots vindos do banco sempre carregam o default monorepo. O
        // fallback para raiz preserva runners/testes legados que ainda não
        // projetam projectLayout.
        // Fix incidente 19/11 (regressão task-p2-1092): repo_path dos projetos
        // monorepo existentes JÁ aponta para o diretório do projeto (ou para a
        // raiz, no caso da plataforma), então `<repo_path>/projects/<slug>`
        // quebra o preflight de TODOS os projetos monorepo. Tenta os dois:
        // projects/<slug> (convenção nova) e o próprio candidate (legado).
        const projectDirs = task.projectLayout === 'standalone'
          ? [candidate]
          : task.projectLayout === 'monorepo'
            ? [...new Set([resolve(candidate, 'projects', task.projectSlug ?? ''), candidate])]
            : [candidate]
        for (const projectDir of projectDirs) {
          try {
            if (!(await stat(projectDir)).isDirectory()) continue
            await access(resolve(projectDir, 'docs', 'CONTEXTO-ANALISTA.md'))
            return
          } catch (error) {
            lastError = error
          }
        }
      } catch (error) {
        lastError = error
      }
    }
    const code = lastError && typeof lastError === 'object' && 'code' in lastError ? String(lastError.code) : 'inacessível'
    if (!repositoryFound) fail(`repo_inacessivel: repoPath/workspace inacessível (${code})`)
    fail(code === 'ENOENT' ? 'repoPath/workspace inexistente ou sem docs/CONTEXTO-ANALISTA.md' : `repoPath/workspace inacessível (${code})`)
  }

  /**
   * Retoma uma sessão existente sem recriar contexto, tentativa ou worktree.
   * O resultado continua passando pelo mesmo parser/contrato da análise nova.
   */
  async resume(task: TaskSnapshot, executionId: string, session: AnalystSession, context: AnalystSessionAuditContext): Promise<AnalysisOutcome> {
    let sequence = 0
    // Subtarefa 4 (Desvio 6): retomada usa o deadline resolvido para o PAR da
    // sessão recuperada (piso local incluso) — nunca o config cru.
    const candidateBudget = this.resolveCandidateBudgetMs(context.model, context.provider)
    const candidateTimeoutMs = candidateBudget.budgetMs
    const audit = (phase: string, messageKey?: string): AnalystSessionAuditContext => ({ ...context, phase, timeoutMs: candidateTimeoutMs, budgetLocal: candidateBudget.local, budgetFloored: candidateBudget.floored, ...(messageKey ? { messageKey } : {}) })
    const send = async (phase: string, message: string): Promise<string> => {
      const messageKey = `${context.analysisAttemptId}:recovery:${++sequence}`
      await this.consoleApi.sendMessage({ session, message })
      await this.config.onMessageSent?.(session, message, audit(phase, messageKey))
      return messageKey
    }
    try {
      await this.config.onSessionResumed?.(session, audit('recovery_claimed'))
      const resolvedPrompt = this.config.promptResolver
        ? await this.config.promptResolver.resolve(task, executionId)
        : { text: '', contractText: '', contractSchema: undefined }
      let messageKey = await send('recovery', [
        '[RECOVERY] O Motor foi reiniciado enquanto esta análise estava em andamento.',
        'Continue exatamente desta sessão; não reinicie a análise nem crie outra abordagem.',
        'Se você já concluiu, reenvie agora somente o JSON final completo conforme o contrato.',
      ].join('\n'))
      let response = await this.waitWithContinuation(session, task, send, 'recovery', candidateTimeoutMs)
      await this.config.onResponseReceived?.(session, response, audit('recovery_response', messageKey))
      try {
        const outcome = parseAnalystReply(response, resolvedPrompt.contractSchema, task.taskType)
        await this.announceOutcome(session, outcome, audit, messageKey)
        return outcome
      } catch (error) {
        messageKey = await send('recovery_correction', this.correctiveFeedback(asError(error), resolvedPrompt.contractText))
        response = await this.waitWithContinuation(session, task, send, 'recovery_correction', candidateTimeoutMs)
        await this.config.onResponseReceived?.(session, response, audit('recovery_corrected_response', messageKey))
        const outcome = parseAnalystReply(response, resolvedPrompt.contractSchema, task.taskType)
        await this.announceOutcome(session, outcome, audit, messageKey)
        return outcome
      }
    } catch (error) {
      const failure = this.annotateError(asError(error), { task, executionId, analysisAttemptId: context.analysisAttemptId, modelAttempt: context.modelAttempt, model: context.model, phase: 'recovery' })
      await this.config.onSessionFailure?.(session, failure, audit('recovery'))
      throw failure
    }
  }

  /**
   * Retomada incremental após clarificação (task-p2-1040): continua a análise
   * NA MESMA sessão do analista a partir do checkpoint persistido, sem
   * recriar sessão nem reenviar os blocos de descrição/investigação. A
   * mensagem de retomada instrui a continuação contextual e veda a repetição
   * de perguntas já respondidas, salvo justificativa explícita.
   */
  async resumeClarification(task: TaskSnapshot, executionId: string, input: ClarificationResumeInput): Promise<AnalysisOutcome> {
    const session: AnalystSession = { sessionId: input.runtimeSessionId, sessionKey: input.sessionKey, agentId: task.agentId }
    const analysisAttemptId = input.analysisAttemptId ?? randomUUID()
    const modelAttempt = Number(input.modelAttempt) || 1
    // Subtarefa 4 (Desvio 6): retomada de clarificação também resolve o piso
    // pelo par conhecido da sessão (provider ausente ⇒ heurística do modelRef,
    // nunca localidade inventada).
    const candidateBudget = this.resolveCandidateBudgetMs(input.model, null)
    const baseContext: AnalystSessionAuditContext = {
      taskId: task.taskId, executionId, analysisAttemptId, modelAttempt,
      ...(input.model ? { model: input.model } : {}), phase: 'clarification_resume',
      timeoutMs: candidateBudget.budgetMs, budgetLocal: candidateBudget.local, budgetFloored: candidateBudget.floored,
    }
    let sequence = 0
    let lastMessageKey: string | undefined
    const audit = (phase: string, messageKey?: string): AnalystSessionAuditContext => ({ ...baseContext, phase, ...(messageKey ? { messageKey } : {}) })
    const send = async (phase: string, message: string): Promise<string> => {
      const messageKey = `${analysisAttemptId}:clarification:${++sequence}`
      lastMessageKey = messageKey
      await this.consoleApi.sendMessage({ session, message })
      await this.config.onMessageSent?.(session, message, audit(phase, messageKey))
      return messageKey
    }
    try {
      await this.config.onSessionResumed?.(session, audit('clarification_resume_claimed'))
      const resolvedPrompt = this.config.promptResolver
        ? await this.config.promptResolver.resolve(task, executionId, {
            descriptionReference: buildClarificationDescriptionReference(),
            confirmation: buildClarificationAnswerConfirmation(input),
            chunkCount: 0,
            descriptionLength: (task.description || '').trim().length,
          })
        : { text: buildClarificationContinuation(task, input), contractText: '', contractSchema: undefined }
      let messageKey = await send('clarification_resume', resolvedPrompt.text)
      let response = await this.waitWithContinuation(session, task, send, 'clarification_resume', candidateBudget.budgetMs)
      await this.config.onResponseReceived?.(session, response, audit('clarification_response', messageKey))
      let outcome: AnalysisOutcome
      try {
        outcome = parseAnalystReply(response, resolvedPrompt.contractSchema, task.taskType)
      } catch (parseError) {
        messageKey = await send('clarification_correction', this.correctiveFeedback(asError(parseError), resolvedPrompt.contractText))
        response = await this.waitWithContinuation(session, task, send, 'clarification_correction', candidateBudget.budgetMs)
        await this.config.onResponseReceived?.(session, response, audit('clarification_corrected_response', messageKey))
        outcome = parseAnalystReply(response, resolvedPrompt.contractSchema, task.taskType)
      }
      await this.announceOutcome(session, outcome, audit, lastMessageKey)
      return outcome
    } catch (error) {
      const failure = this.annotateError(asError(error), { task, executionId, analysisAttemptId, modelAttempt, model: input.model ?? undefined, phase: 'clarification_resume' })
      await this.config.onSessionFailure?.(session, failure, audit('clarification_resume'))
      throw failure
    }
  }

  /**
   * Desfecho da análise: perguntas mantêm a sessão aberta aguardando resposta
   * (checkpoint de clarificação); plano/verificação concluem a sessão. Sem o
   * callback de checkpoint (consumidores legados), preserva o comportamento
   * anterior de concluir a sessão.
   */
  private async announceOutcome(
    session: AnalystSession,
    outcome: AnalysisOutcome,
    audit: (phase: string, messageKey?: string) => AnalystSessionAuditContext,
    messageKey?: string,
  ): Promise<void> {
    if (outcome.kind === 'questions' && this.config.onClarificationCheckpoint) {
      await this.config.onClarificationCheckpoint(session, { summary: outcome.summary, questions: outcome.questions }, audit('clarification_checkpoint', messageKey))
      return
    }
    await this.config.onSessionCompleted?.(session, audit('completed', messageKey))
  }

  /**
   * Continuação na MESMA sessão após parede física/takeover auto-infligido no
   * catch do laço de candidatos (tarefa task-urg-phantom-session-5458 / evidência
   * task-p2-1428). Retorna `true` quando a retomada produziu um resultado parseável;
   * `false` quando o teto está esgotado ou a sessão não responde mais ao nudge —
   * quem chamou decide entre bloqueio honesto e cadeia. Sem cooldown de modelo:
   * parede não é culpa do provedor. A assinatura persistida em motor_agent_sessions/
   * analyst_task_sessions fica a cargo dos hooks de auditoria injetados (start.ts),
   * que recebem este erro com `.signature`.
   */
  private async tryWallContinuation(
    task: TaskSnapshot, executionId: string, analysisAttemptId: string, modelAttempt: number,
    model: string | undefined, provider: string | null, session: AnalystSession, phase: string, wallError: Error, timeoutMs: number, contractSchema?: unknown,
  ): Promise<AnalysisOutcome | null> {
    const signature = classifyFailureSignature({ text: asError(wallError).message }) || 'unknown'
    let sequence = 1_000 // espaço de messageKey separado das tentativas normais do laço
    for (let resume = 0; resume < this.wallResumeLimit; resume++) {
      const wallPhase = `${phase}_wall_recovery_${resume + 1}`
      try {
        const messageKey = `${analysisAttemptId}:${modelAttempt}:w${++sequence}`
        const nudge = [
          '[CONTINUAÇÃO OBRIGATÓRIA — MESMA SESSÃO]',
          `A execução anterior foi interrompida por uma parede física (${failureSignatureLabel(signature)}), não por falha do modelo.`,
          ...budgetResumeLines(signature),
          'Retome exatamente de onde parou e envie a resposta final completa conforme o contrato.',
        ].join('\n')
        await this.consoleApi.sendMessage({ session, message: nudge })
        await this.config.onMessageSent?.(session, nudge, { taskId: task.taskId, executionId, analysisAttemptId, ...(model ? { model } : {}), ...(provider ? { provider } : {}), modelAttempt, phase: wallPhase, messageKey })
        const content = await this.waitWithContinuation(session, task, async () => undefined, wallPhase, timeoutMs)
        await this.config.onResponseReceived?.(session, content, { taskId: task.taskId, executionId, analysisAttemptId, ...(model ? { model } : {}), ...(provider ? { provider } : {}), modelAttempt, phase: wallPhase, messageKey })
        const outcome = parseAnalystReply(content, contractSchema ?? undefined, task.taskType)
        await this.announceOutcome(session, outcome, (currentPhase: string) => ({ taskId: task.taskId, executionId, analysisAttemptId, ...(model ? { model } : {}), ...(provider ? { provider } : {}), modelAttempt, phase: currentPhase }), messageKey)
        return outcome
      } catch (error) {
        console.warn('[ConsoleAnalystRunner] Retomada por parede sem sucesso:', asError(error).message.slice(0, 200))
      }
    }
    return null
  }

  private async waitWithContinuation(
    session: AnalystSession,
    task: TaskSnapshot,
    send: (phase: string, message: string) => Promise<unknown>,
    currentPhase: string,
    timeoutMs: number,
  ): Promise<string> {
    const maxNudges = Math.max(0, Math.floor(this.config.maxContinuationNudges ?? 2))
    let nudges = 0
    while (true) {
      try {
        return await this.waitForResult(session, task, timeoutMs)
      } catch (error) {
        const err = asError(error)
        // task-urg-phantom-session-5458: parede física/takeover NÃO consome os
        // nudges de protocolo aqui — propaga para o catch do laço aplicar a regra
        // de ouro (continuação na MESMA sessão via tryWallContinuation ou bloqueio
        // honesto). Só interrupção/ausência-de-resposta retentável continua este loop.
        const wallHere = isBudgetFailureSignature(classifyFailureSignature({ text: err.message })) || isSessionTakeoverError(err)
        if (wallHere) throw err
        const recoverable = err instanceof AnalystSessionInterruptedError || this.isTerminalWithoutResponse(err)
        if (!recoverable || nudges >= maxNudges) throw error
        nudges++
        await send(`${currentPhase}_terminal_recovery`, [
          '[CONTINUAÇÃO OBRIGATÓRIA]',
          'Você ainda não terminou a execução anterior. Por favor, continue nesta mesma sessão de onde parou, sem reiniciar a análise.',
          'Se você já concluiu, envie agora a resposta final completa conforme o contrato.',
          'Não encerre após ferramentas: envie a resposta final completa.',
        ].join('\n'))
      }
    }
  }

  /**
   * Espera pela resposta com deadline EXPLÍCITO do candidato corrente
   * (Subtarefa 4, Desvio 6): nenhuma leitura residual de `config.timeoutMs`
   * neste caminho — a janela de extensão de vivacidade também é relativa ao
   * deadline do par (local ⇒ piso de 3h).
   */
  private async waitForResult(session: AnalystSession, task: TaskSnapshot, timeoutMs: number): Promise<string> {
    let deadline = Date.now() + timeoutMs
    let transientPollErrors = 0
    let lastFingerprint: string | undefined
    let progressCount = 0
    let lastProgressAt = Date.now()
    let livenessExtensions = 0
    const maxExtensions = Math.max(0, Math.floor(this.config.maxLivenessExtensions ?? 2))
    while (true) {
      while (Date.now() < deadline) {
        let status: ConsoleSessionStatus
        try {
          status = await this.consoleApi.getSessionStatus(session)
          transientPollErrors = 0
        } catch (error) {
          // Sobrecarga transitória do Console/Gateway (HTTP 502/503/504, reset de
          // conexão) não deve consumir a tentativa do modelo: no incidente
          // task-p2-1060 um `sessions.describe` 504 queimou a cadeia inteira de
          // modelos. Tolere até o limite de erros consecutivos; além dele,
          // propague para o tratamento existente de falha de modelo.
          if (!isTransientConsoleError(asError(error)) || ++transientPollErrors > TRANSIENT_POLL_ERROR_LIMIT) throw error
          await new Promise(resolve => setTimeout(resolve, this.config.pollIntervalMs))
          continue
        }
        if (status.isFailed) {
          if (status.laneBusy === true) {
            await new Promise(resolve => setTimeout(resolve, this.config.pollIntervalMs))
            continue
          }
          if (isBudgetFailureSignature(classifyFailureSignature({ text: status.error }))) {
            throw new AnalystSessionInterruptedError(status.error ?? 'Sessão do analista interrompida por parede física')
          }
          throw new Error(status.error ?? 'Sessão do analista falhou')
        }
        if (status.isComplete) {
          if (!status.lastResponse) throw new Error('Analista concluiu sem resposta')
          return status.lastResponse
        }
        if (status.activity?.fingerprint !== undefined && status.activity.fingerprint !== lastFingerprint) {
          if (lastFingerprint !== undefined) progressCount++
          lastFingerprint = status.activity.fingerprint
          lastProgressAt = Date.now()
        }
        await new Promise(resolve => setTimeout(resolve, this.config.pollIntervalMs))
      }
      // Sonda final de vivacidade antes de declarar timeout (bloqueio 5441,
      // 2026-12-30): nunca abandonar sessão trabalhando nem descartar resposta
      // já concluída.
      let final: ConsoleSessionStatus
      try {
        final = await this.consoleApi.getSessionStatus(session)
      } catch {
        throw new Error(`Timeout aguardando análise da tarefa ${task.taskId}`)
      }
      if (final.isComplete) {
        if (final.lastResponse) return final.lastResponse
        throw new AnalystSessionInterruptedError('Analista concluiu sem resposta')
      }
      if (final.isFailed && final.laneBusy !== true) {
        if (isBudgetFailureSignature(classifyFailureSignature({ text: final.error }))) {
          throw new AnalystSessionInterruptedError(final.error ?? 'Sessão do analista interrompida por parede física')
        }
        throw new Error(final.error ?? 'Sessão do analista falhou')
      }
      const progressedNow =
        final.activity?.fingerprint !== undefined && final.activity.fingerprint !== lastFingerprint
      const recentWindowMs = Math.min(120_000, Math.max(this.config.pollIntervalMs * 3, Math.floor(timeoutMs / 2)))
      const hadRecentProgress = progressCount > 0 && (Date.now() - lastProgressAt) <= recentWindowMs
      if (final.laneBusy === true || progressedNow || hadRecentProgress) {
        if (final.activity?.fingerprint !== undefined) {
          lastFingerprint = final.activity.fingerprint
          lastProgressAt = Date.now()
        }
        if (livenessExtensions < maxExtensions) {
          livenessExtensions++
          console.warn('[ConsoleAnalystRunner] Timeout com sessão do analista ainda trabalhando; estendendo espera na mesma sessão', {
            taskId: task.taskId,
            sessionKey: session.sessionKey,
            livenessExtensions,
            maxExtensions,
          })
          deadline = Date.now() + timeoutMs
          continue
        }
        throw new AnalystSessionStillActiveError(
          `Sessão do analista ainda ativa após ${maxExtensions} extensões (tarefa ${task.taskId})`,
        )
      }
      throw new AnalystSessionInterruptedError(
        `Timeout aguardando análise da tarefa ${task.taskId} (sessão interrompida sem resposta)`,
      )
    }
  }

  private correctiveFeedback(error: Error, contract: string): string {
    return [
      'A resposta anterior não atende ao contrato de análise.',
      `Erro de validação: ${error.message}`,
      'Responda novamente somente com o JSON completo, sem texto adicional.',
      ...(contract ? ['CONTRATO DE SAÍDA OBRIGATÓRIO:', contract] : []),
    ].join('\n')
  }

  private async sendDescriptionContext(session: AnalystSession, task: TaskSnapshot, chunks: readonly string[], send: (phase: string, message: string) => Promise<void>, wait: (phase: string) => Promise<string>): Promise<void> {
    for (const [index, chunk] of chunks.entries()) {
      await send('context', buildAnalysisContextMessage(chunk, index, chunks.length))
      let acknowledgement = await wait('context_acknowledgement')
      if (!isContextAcknowledgement(acknowledgement)) {
        // Modelos mais fracos podem antecipar a análise já no bloco de contexto
        // (incidente task-p2-984/attempt-3). Uma única correção de protocolo na
        // mesma sessão recupera a tentativa sem queimar o modelo inteiro.
        await send('context_ack_correction', buildAnalysisAcknowledgementCorrection(index, chunks.length))
        acknowledgement = await wait('context_acknowledgement_retry')
        if (!isContextAcknowledgement(acknowledgement)) {
          throw new Error(`Analista não confirmou o bloco ${index + 1}/${chunks.length}: resposta recebida: ${acknowledgement.slice(0, 200) || '(vazia)'}`)
        }
      }
    }
  }

  private async sendAnalysisPrompt(prompt: string, send: (phase: string, message: string) => Promise<void>, wait: (phase: string) => Promise<string>): Promise<void> {
    const chunks = splitAnalysisPrompt(prompt)
    if (chunks.length === 1) {
      await send('prompt', prompt)
      return
    }
    for (const [index, chunk] of chunks.entries()) {
      await send('prompt_context', buildAnalysisPromptBlock(chunk, index, chunks.length))
      let acknowledgement = await wait('prompt_context_acknowledgement')
      if (!isContextAcknowledgement(acknowledgement)) {
        await send('prompt_context_ack_correction', buildAnalysisAcknowledgementCorrection(index, chunks.length))
        acknowledgement = await wait('prompt_context_acknowledgement_retry')
        if (!isContextAcknowledgement(acknowledgement)) {
          throw new Error(`Analista não confirmou o bloco de instruções ${index + 1}/${chunks.length}: resposta recebida: ${acknowledgement.slice(0, 200) || '(vazia)'}`)
        }
      }
    }
    await send('prompt', buildAnalysisPromptActivation(chunks.length))
  }

  private annotateError(error: Error, context: { task: TaskSnapshot; executionId: string; analysisAttemptId: string; modelAttempt: number; model?: string; phase: string }): Error {
    const model = context.model ?? 'modelo-padrão-do-Console'
    return new Error(
      `[analysis task=${context.task.taskId} execution=${context.executionId} attempt=${context.analysisAttemptId} model_attempt=${context.modelAttempt} model=${model} phase=${context.phase}] ${error.message}`,
      { cause: error },
    )
  }

  private isModelUnavailable(error: Error): boolean {
    if (error instanceof AnalystSessionStillActiveError || error.cause instanceof AnalystSessionStillActiveError) return false
    // Antigravity Bridge devolve a quota individual como texto da resposta
    // (fase `context`), sem código HTTP 429 — sem esta assinatura o modelo
    // nunca entra em cooldown e a cadeia ANALYST cai sempre nele
    // (bloqueio 5427 / task-p2-1401).
    if (/\[Erro Antigravity Bridge\]/i.test(error.message) && /(?:quota|quota reached|quota exceeded|rate.?limit|upgrade your subscription)/i.test(error.message)) return true
    // Subtarefa 3 (task-p2-1441, 5a — completo, além da #1434): SOMENTE
    // indisponibilidade ESTRUTURADA de provedor promove modelo. Saíram
    // definitivamente da regex todas as paredes de tempo/interrupção e textos
    // ambíguos ('timed?.?out', 'timeout', 'concluiu sem resposta',
    // 'sem resposta', 'empty response', 'no response', 'vazamento de
    // reasoning'). Parede de tempo é budget (run_timeout ⇒ mesma sessão via
    // failureSignature.classifyFailureSignature), nunca falha do provedor.
    return /(?:401|403|404|429|INVALID_REQUEST|quota|rate.limit|credit|billing|indispon[ií]vel|model.+not found|model.not.allowed|not.allowed)/i.test(error.message)
  }

  private isTerminalWithoutResponse(error: Error): boolean {
    return /Analista concluiu sem resposta/i.test(error.message)
  }

  private async handleGovernedFailure(
    task: TaskSnapshot,
    executionId: string,
    analysisAttemptId: string,
    modelAttempt: number,
    model: string | undefined,
    session: AnalystSession | undefined,
    phase: string,
    error: Error,
  ): Promise<{ handled: boolean; terminal: boolean } | undefined> {
    const handler = this.config.governedFailureHandler
    if (!handler) return undefined

    const timeout = /timeout/i.test(error.message)
    const invalidReply = phase === 'corrected_response' || /invalid|contract|json/i.test(error.message)
    const code = invalidReply ? 'invalid_json' : timeout ? 'model_timeout' : 'model_unavailable'
    const message = timeout && !/idle timeout/i.test(error.message)
      ? `${error.message}; LLM idle timeout`
      : error.message
    const point = invalidReply
      ? 'analysis_invalid_reply'
      : timeout
        ? 'analysis_timeout'
        : 'analysis_model_fallback'
    const context = {
      taskId: task.taskId,
      subtaskId: null,
      executionId,
      generation: modelAttempt,
      sessionId: session?.sessionId,
      sessionKey: session?.sessionKey,
      model,
      agentId: task.agentId,
      repoPath: task.repoPath,
      metadata: { analysisAttemptId, modelAttempt, phase },
    }

    try {
      const result = await handler.handleFailure(point, context, { code, message, stack: error.stack })
      const handled = Boolean(result.governed && result.action?.success)
      const terminal = Boolean(handled && result.classification?.action.isTerminal)
      return { handled, terminal }
    } catch (handlerError) {
      console.warn('[ConsoleAnalystRunner] falha no roteamento governado da análise:', handlerError instanceof Error ? handlerError.message : String(handlerError))
      return { handled: false, terminal: false }
    }
  }

  private prompt(task: TaskSnapshot, description: string): string {
    return [
      'Você é o analista técnico do Motor v3.',
      `Tarefa: ${task.title}`,
      `ID: ${task.taskId}`,
      `Repositório autorizado para leitura: ${task.repoPath}`,
      '', 'Descrição da tarefa:', description, '',
      'Crie a menor quantidade de subtarefas necessária para executar a tarefa com clareza e segurança.',
      'Para alterações triviais, localizadas e independentes, crie apenas uma subtarefa.',
      'Não divida automaticamente a tarefa em preparar, implementar e validar.',
      'Crie múltiplas subtarefas somente quando houver entregas independentes, dependências técnicas reais, arquivos ou domínios distintos, execução paralela ou etapas que possam ser desenvolvidas separadamente.',
      'Escolha validações proporcionais ao risco e ao tipo da alteração.',
      'Não crie teste unitário automaticamente para toda tarefa. Para alterações triviais, a revisão do diff, a validação visual, git diff --check ou testes já existentes podem ser suficientes.',
      'Responda somente em JSON. Se estiver claro, retorne subtarefas, requirements, coverage e estrategia.',
      'Se faltar informação, retorne kind="perguntas", resumo e perguntas.',
      'Cada subtarefa deve conter seq, titulo, scope, acceptance_criteria, deliverables, requirements_covered e depends_on.',
      'O titulo de cada subtarefa deve ser curto e direto: no máximo 200 caracteres (títulos maiores são truncados).',
    ].join('\n')
  }
}
