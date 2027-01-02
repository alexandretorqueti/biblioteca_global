/**
 * WorkerLauncher — lança agente em sandbox para executar tarefa
 * 
 * F3: Worker conversacional
 * - Lança agente OpenClaw em sandbox (opção a: raiz de worktrees montada)
 * - Protocolo ::DONE:: (detecta marcador na resposta)
 * - Verificação de realidade (verify_git + run_build)
 * - Gerencia ciclo de vida da sessão (create → send → wait → verify)
 */

import type { PrimitiveContext } from '../primitives/types.js'
import { createSession, sendMessage, waitForCompletion, parseReply, verifyGit, runBuild } from '../primitives/index.js'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'
import type { FeatureFixExhaustedHook } from '../features/feature-fix-exhausted.js'
import type { LoopAbortSignal } from '../execution/ReadLoopGuard.js'
import { buildNoChangesInstruction } from '../shared/noChangesInstruction.js'
import { buildExternalEvidenceRebriefMessage } from '../shared/completionKindBriefing.js'
import {
  classifyFailureSignature,
  hasProvenProviderFailureEvidence,
  isBudgetFailureSignature,
  isLaneBusySelfInflictedText,
  isRecoverableRunInterruptionError,
  budgetResumeLines,
  failureSignatureLabel,
  RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT,
  type FailureSignature,
} from '../shared/failureSignature.js'
import {
  REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON,
  buildReviewRebriefLines,
  type ReviewAttemptOutcome,
} from '../shared/reviewAttemptsBudget.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { derivePairProvider } from '../execution/ProviderCapacity.js'
import {
  LOCAL_MISSION_MIN_BUDGET_ENV,
  isLocalModelRef,
  isLocalProvider,
  resolveLocalMissionBudgetFloorMs,
} from '../shared/localMissionBudget.js'
import { asError, isTransientConsoleError } from '../shared/consoleTransientErrors.js'
import { probePreviousSessionBeforeNew } from '../primitives/session-lane-busy-guard.js'

const execFileAsync = promisify(execFile)

/**
 * Classificação determinística da parede auto-infligida / veredito de espera
 * causada por injeção de mensagem em sessão com run ativo (tarefa
 * baseline-fix-sessao-por-execucao-1, subtarefa 3; bloqueio 5373). A detecção
 * vive na FONTE ÚNICA compartilhada `isLaneBusySelfInflictedText`
 * (failureSignature.ts — tarefa task-p2-1439; o conjunto de marcas é o mesmo
 * do `TAKEOVER_PATTERN` de `shared/sessionTakeover.ts`, promovido pela
 * task-p2-1441 — takeover do Console + marcas canônicas do guard de adiamento
 * `[LANE_BUSY_DEFERRED]` / DEFERRED_LANE_BUSY_ERROR). Nessas condições o modelo
 * NÃO é culpado: não é falha de capacidade/provider, não gera cooldown e não
 * promove a cadeia. Este wrapper só normaliza Error→mensagem para os call sites.
 */
function isLaneBusySelfInflictedError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return isLaneBusySelfInflictedText(text)
}

/**
 * task-p2-1439 subtarefa 3 — assinatura persistida da classe takeover/lane-busy.
 * `classifyFailureSignature` mapeia takeover para a parede canônica
 * `run_interrupted_with_partial_output`; o literal é usado direto aqui para que o
 * valor gravado em `motor_agent_sessions.last_failure_signature` seja determinístico
 * e idêntico ao rótulo do classificador (sem depender de ordem interna do classifier).
 */
const TAKEOVER_SIGNATURE: FailureSignature = RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT

/**
 * Inteiro positivo a partir de env/config, com fallback (nunca 0/negativo/NaN).
 * Equivalente local ao helper privado de `src/review/SubtaskReviewRunner.ts`
 * (lá é module-private; o precedente de semântica é o mesmo).
 */
function positiveInt(raw: unknown, fallback: number): number {
  const value = Number(raw)
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

/**
 * Interface estrutural do guardrail anti-releitura vista pelo launcher.
 * `startRun` registra o run na criação da sessão; `consumeAbortSignal`
 * devolve (uma vez) o sinal de abort emitido pelo guard para a sessão.
 */
export interface LoopGuardHooks {
  startRun(input: { session: { sessionId: string; sessionKey: string; agentId: string }; workspacePath?: string | null; subtaskId?: number | null; generation?: number | null }): void
  consumeAbortSignal(sessionKey?: string | null): LoopAbortSignal | null
}

export interface WorkerLauncherConfig {
  maxAttempts: number // Teto de tentativas (D6: local 2, cloud 3)
  /**
   * Orçamento de tentativas de revisão (tarefa task-p2-1236, política
   * `review_attempts_budget`): substitui o D1
   * original (docs/REVISAO-ANALISTA-SUBTAREFAS.md linha 23 — "sem teto próprio
   * de rodadas"). A reprovação de revisão passa a ter teto dedicado,
   * persistido rodada a rodada em `motor_subtask_review_attempts` (migration
   * 0123), em vez de consumir as tentativas de correção do DEV.
   * Default via env `MOTOR_REVIEW_MAX_ATTEMPTS` (2). NÃO altera a semântica de
   * `maxAttempts` (MOTOR_WORKER_MAX_ATTEMPTS) nem a de
   * `REVIEW_DEFAULT_ATTEMPTS_PER_MODEL` (tentativas internas por modelo da
   * cadeia de revisão). O consumo do teto (contagem, bloqueio durável
   * `review_attempts_exhausted` e re-brief) pertence às subtarefas 2 e 3.
   */
  reviewMaxAttempts?: number
  /**
   * Hook de persistência de cada rodada de revisão (tarefa task-p2-1236,
   * subtarefa 2). O launcher é agnóstico de banco: a escrita em
   * `motor_subtask_review_attempts` (migration 0123) pertence a quem injeta o
   * hook (wiring no SubtaskExecutionConsumer, subtarefa 3). Ausente → o loop de
   * revisão funciona, simplesmente sem registro durável adicional. Erros do
   * hook são registrados e engolidos: nunca derrubam/alteram o run.
   */
  onReviewAttempt?: ReviewAttemptHook
  timeoutMs: number // Timeout por tentativa
  /** Limite total da execução, sempre menor que o timeout do broker. */
  globalTimeoutMs: number
  /**
   * R2 (subtarefa 2515 — hardening verificacao-pos-deploy): piso de orçamento
   * de missão para modelos LOCAIS (provider `llama-*`/`ollama*` derivado da
   * cadeia `project_model_selection`). Default via env
   * `MOTOR_LOCAL_MISSION_MIN_BUDGET_MS` (3h = 10_800_000ms). Configuração
   * explicitamente menor que o piso NÃO corta missão local antes: o piso é
   * aplicado com warn auditado; cortes inferiores só valem quando a sonda de
   * atividade (mecânica de liveness da subtarefa 2) provar sessão parada.
   * Modelos pagos preservam integralmente os valores configurados.
   */
  localMissionFloorMs?: number
  /** DEV pode entregar a sessão ao reconciliador em vez de encerrá-la por timeout. */
  handoffSessionOnTimeout: boolean
  /**
   * Máximo de pedidos de continuação na MESMA sessão quando o run para sem
   * resposta final (ex.: `timeout` recuperável do Gateway), sem consumir
   * tentativa da cadeia. Ao exceder, a tentativa volta a ser consumida.
   */
  maxNoAnswerNudges?: number
  /**
   * Orçamento de retomadas na MESMA sessão quando o run para por parede de
   * orçamento (contexto/compaction, `stop=length`, timeout do Gateway) — a
   * falha NÃO é do modelo e promover pela cadeia só queima slots de
   * capacidade (incidente subtarefa 2134, 2026-12-12). Ao exceder, a
   * tentativa volta a ser consumida e a cadeia pode evoluir (comportamento
   * histórico). Default via env `MOTOR_BUDGET_RECOVERIES` (2).
   */
  maxBudgetRecoveries?: number
  /**
   * Regra Alexandre 2026-12-22 — timeout é sinal, não veredito: quando o
   * `wait_for_completion` expira com a sessão VIVA (agente trabalhando), o
   * launcher estende a espera na MESMA sessão até este limite de extensões
   * (cada extensão respeita o orçamento global restante). Default env
   * `MOTOR_LIVENESS_EXTENSIONS` (2). Sessão interrompida usa o orçamento de
   * nudges existente (`maxNoAnswerNudges`), não este.
   */
  maxLivenessExtensions?: number
  /**
   * Duração (ms) de cada fatia de extensão quando uma sessão sem handoff
   * (Monitor / Pós-deploy) ainda está trabalhando ou precisa continuar após
   * o teto global. Quando omitida, usa min(timeoutMs, max(60s, baseGlobal/2)).
   */
  livenessExtensionWindowMs?: number
  sandboxRoot: string // Raiz de worktrees montada (opção a)
  /** Roteia a decisão terminal H6/H7 pelo catálogo quando fornecido. */
  governedFailureHandler?: GovernedFailureHandler
  /**
   * GF14 §8.1.5 (task-p2-1173, subtarefa 4): hook isolado e opcional chamado no
   * ponto canônico de `worker_exhausted`, APÓS o roteamento governado existente.
   * Default no-op (ausente = nunca chamado; comportamento byte a byte com o
   * atual). A implementação real (`createFeatureFixExhaustedHook`, injetada pelo
   * start.ts com pool) emite `feature_fix_exhausted` para tarefas de correção da
   * funcionalidade (prefixos syncfix- e deployfix-). O launcher envolve a chamada em
   * try/catch com eco `feature_fix_exhausted_hook_failed`: NUNCA altera o
   * resultado de falha do worker nem o fluxo governado vigente.
   */
  onFeatureFixExhausted?: FeatureFixExhaustedHook
  /** Guardrail anti-releitura (ReadLoopGuard) — presente no launcher de DEV. */
  loopGuards?: LoopGuardHooks
  /**
   * task-p2-1440, subtarefa 1 — Desvio 4 "Fantasmas B" (frente B): entrega a posse
   * da sessão anterior ao reconciliador quando ela está com run ativo (laneBusy)
   * e o abort preventivo não é possível/confirmado. Implementação real injetada
   * pelo start.ts (`developmentConsole.releaseLocalOwnership`). Ausente ⇒ caminho
   * histórico preservado após fail-open documentado.
   */
  releaseLocalOwnership?: (sessionId: string | undefined) => void
  /**
   * Frente C do mesmo desvio: persiste o supersede da sessão substituída em
   * `motor_agent_sessions` (close_reason 'superseded_by:*' + assinatura NEUTRA).
   * Melhor esforço — erro vira eco no logger; NUNCA conta como falha de modelo,
   * cooldown ou promoção (consumidores de failureSignature tratam-na como não-classificável).
   */
  onSupersededPreviousSession?: (info: { sessionId: string }) => void
}

export interface WorkerResult {
  success: boolean
  response?: string
  hasChanges?: boolean
  buildPassed?: boolean
  error?: string
  attempts: number
  model?: string
  failures?: Array<{ attempt: number; model?: string; error: string }>
  baselineRunId?: number
  postDevRunId?: number
  preExistingFailureCount?: number
  resolvedFailureCount?: number
  /** A sessão remota permanece ativa e deve ser acompanhada pelo reconciliador. */
  sessionHandedOff?: boolean
  /** O DEV informou explicitamente que a tarefa não exigiu alterações de código (::NO_CHANGES::). */
  noChangesNeeded?: boolean
  /** Fallback legado: completion_kind ausente foi confirmado como sem alteração de código. */
  legacyNoCodeChange?: boolean
  wrongCheckoutDiagnostic?: WrongCheckoutDiagnostic
  /**
   * O run foi interrompido pelo guardrail anti-releitura/anti-loop. NÃO é
   * falha de modelo (sem recordModelFailure/cooldown): o consumidor devolve a
   * subtarefa à fila com nota de diagnóstico.
   */
  loopAbort?: LoopAbortSignal
  /** T7 — resumo do loop de revisão do analista; ausente sem callback injetado. */
  review?: WorkerReviewSummary
  /**
   * Gate de capacidade na escalada (task-p2-1240): a tentativa NÃO iniciou
   * porque o provider de destino não tem cota contada para esta execução. NÃO
   * é falha de modelo (sem recordModelFailure/cooldown, sem tentativa
   * consumida, sem SUBTASK_EXECUTION_FAILED): o consumidor devolve a subtarefa
   * à fila com wait `provider_limit` ou, em `unresolved_provider`, o bloqueio
   * durável já foi persistido na transação da decisão.
   */
  providerHold?: {
    reason: 'provider_limit' | 'unresolved_provider'
    provider?: string | null
    limitValue?: number | null
  }
  /**
   * Falha TRANSITÓRIA de infraestrutura Console/Gateway na criação da sessão
   * DEV (task-p2-1283, bloqueio 5308): a primitiva `create_session` esgotou o
   * backoff interno (sinal `data.transient`) ou a mensagem casa com
   * `isTransientConsoleError` (502/503/504, "Gateway connection closed",
   * ECONN*). NÃO é falha de capacidade do modelo — sem recordModelFailure/
   * cooldown, tentativa estornada (`attempts--`) e nenhum modelo promovido
   * pela cadeia. O consumidor usa a flag para ADIAR a execução (re-fila) sem
   * queimar tentativa e sem bloqueio.
   */
  transientCreateFailure?: { error: string; createAttempts?: number }
  /**
   * Parede auto-infligida por injeção em sessão ocupada (tarefa baseline-fix-
   * sessao-por-execucao-1, subtarefa 3; bloqueio 5373): o motor injetou mensagem
   * numa sessão com run ativo (`laneBusy`) e o run seguinte falhou com evidência
   * de lane ocupada/takeover — NÃO é falha de capacidade do modelo. Sem
   * recordModelFailure/cooldown, tentativa estornada (`attempts--`) e nenhum
   * modelo promovido pela cadeia. O consumidor usa a flag para ADIAR a execução
   * (re-fila level-triggered) sem queimar tentativa e sem bloqueio.
   */
  laneBusySelfInflicted?: { error: string }
  /**
   * Bloqueio 5489 / subtarefa 2760 — o gate de build/teste falhou persistindo
   * assinatura ambiental (`hasEnvironmentFailureSignature` sobre a evidência do
   * `run_build`) MESMO após preparo sob demanda + UMA re-tentativa. NÃO é falha
   * de capacidade do modelo nem erro do DEV: sem recordModelFailure/cooldown e
   * sem promoção pela cadeia; tentativa estornada pelo consumidor, que roteia
   * para bloqueio com recomendação específica (distinta da falha de código).
   */
  environmentGateFailure?: boolean
}

/**
 * Decisão do gate de capacidade pré-start de uma tentativa de escalada
 * (task-p2-1240 — paridade claim/escalada, spec politica-capacidade-provider).
 * Espelha os kinds de `ProviderChainSelection` do claim, com semântica de
 * saída do loop: `selected` (par com cota — usar model/provider efetivos),
 * `provider_hold` (sem cota — reter sem sessão), `unresolved_hold` (bloqueio
 * durável já registrado — encerrar sem sessão) e `defer_chain` (nada a decidir
 * por provider — seguir o comportamento histórico com o candidato).
 */
export type EscalationCapacityDecision =
  | { kind: 'selected'; model: string; provider: string }
  | { kind: 'provider_hold'; provider: string; limitValue: number | null }
  | { kind: 'unresolved_hold' }
  | { kind: 'defer_chain' }

/**
 * Hook injetado pelo SubtaskExecutionConsumer como argumento opcional NO FIM
 * da assinatura de `executeTask` (padrão T7/T8 — posições atuais intocadas).
 * `countedProvider` é o provider atualmente contado para a execução (semente:
 * COALESCE payload.reservedProvider → subtarefas.provider); ausente = hook não
 * é injetado e o loop segue byte-a-byte o comportamento histórico.
 * `providerOf` resolve o provider efetivo do candidato (coluna `provider` da
 * cadeia ?? prefixo `org/model`), e `decide` percorre a sub-cadeia a partir do
 * candidato numa única transação MySQL (contagem + updates + auditoria antes
 * do retorno — zero janela entre contar e usar).
 */
export interface EscalationCapacityHook {
  countedProvider: string
  providerOf?: (model: string) => string | null
  decide: (
    context: PrimitiveContext,
    candidate: string,
    subChain: readonly string[],
    countedProvider: string,
  ) => Promise<EscalationCapacityDecision>
}

export interface WrongCheckoutDiagnostic {
  kind: 'main_repo_related_changes' | 'main_repo_unrelated_changes'
  files: string[]
  summary: string
  diffSummary: string
}

export interface DifferentialGateResult {
  success: boolean
  runId?: number
  error?: string
  newFailureCount?: number
  preExistingFailureCount?: number
  resolvedFailureCount?: number
  retryableByDeveloper?: boolean
}

/**
 * T7 — pedido de uma rodada de revisão do analista. O launcher é agnóstico do
 * revisor: estes tipos NÃO importam `SubtaskReviewRunner` (T6) nem o parser —
 * o callback (injetado pela T8) consome o runner e mapeia para este contrato.
 */
export interface AnalystReviewRequest {
  /** Rodada da revisão no loop corretivo (1, 2, ...). */
  round: number
  /** Resposta atual do DEV (texto completo entregue nesta tentativa). */
  devResponse: string
  /** `verifyGit` detectou alterações no worktree. */
  hasChanges: boolean
  /** Natureza do material revisado (launcher entrega `'diff'`). */
  materialKind: 'diff' | 'relatorio'
  /** DEV declarou `::NO_CHANGES::` nesta entrega. */
  noChangesDeclared?: boolean
  /** Saída de `git diff --stat` (verifyGit). */
  diffStat?: string
  /** Saída de `git status --porcelain` (verifyGit). */
  gitStatus?: string
  /**
   * Resposta do DEV quando o fingerprint (status+diff) está inalterado desde a
   * reprovação anterior — ele discutiu em vez de corrigir; vira
   * `dev_justification` na persistência (T8). `null` quando o diff mudou.
   */
  devJustification?: string | null
  /** Texto de feedback enviado na reprovação anterior (rodada ≥ 2). */
  previousFeedback?: string | null
}

/** T7 — veredito efetivo de uma rodada de revisão (espelha `ReviewVerdict` da T6 sem importar). */
export interface AnalystReviewResult {
  verdict: 'aprovado' | 'reprovado' | 'unavailable'
  summary?: string
  reasons?: string[]
  guidance?: string[]
  confidenceEffective?: number
  warnings?: string[]
  error?: string
  skipped?: string
}

/** T7 — callback injetado no ponto entre o gate diferencial e o sucesso. */
export type AnalystReviewCallback = (
  request: AnalystReviewRequest,
  context: PrimitiveContext,
) => AnalystReviewResult | Promise<AnalystReviewResult>

/**
 * Registro canônico de uma rodada de revisão para persistência (tarefa
 * task-p2-1236). Espelha as colunas de `motor_subtask_review_attempts`
 * (migration 0123): round/model/outcome/feedback; `subtarefa_id` e
 * `execution_id` vêm do contexto pelo hook.
 */
export interface ReviewAttemptRecord {
  /** Rodada da revisão no loop (mesmo `round` do pedido ao revisor). */
  round: number
  outcome: ReviewAttemptOutcome
  model?: string
  /** Feedback enviado como correção (reprovação) ou mensagem de erro (fail-open). */
  feedback?: string
  /** DEV discutiu em vez de corrigir (fingerprint inalterado na reprovação). */
  devJustification?: string | null
  /** true quando ESTA reprovação esgotou o teto dedicado (`reviewMaxAttempts`). */
  budgetExhausted?: boolean
}

/** Hook injetável de gravação de tentativa de revisão (launcher sem banco). */
export type ReviewAttemptHook = (
  record: ReviewAttemptRecord,
  context: PrimitiveContext,
) => void | Promise<void>

/** Resumo da revisão exposto em `WorkerResult.review` (T7). */
export interface WorkerReviewSummary {
  verdict?: 'aprovado' | 'reprovado' | 'unavailable'
  /** Rodadas de revisão executadas até a conclusão do loop. */
  rounds: number
  /** Reprovações acumuladas (orçamento de revisão; presente quando > 0, tarefa task-p2-1236). */
  rejections?: number
  /** Teto dedicado aplicado (`reviewMaxAttempts`); presente só no sumário de esgotamento. */
  reviewMaxAttempts?: number
  /**
   * Motivo durável canônico quando o run encerrou por esgotamento do orçamento
   * de revisão (`review_attempts_exhausted`) — distinto do bloqueio genérico de
   * tentativas do worker. Consumido pela subtarefa 3 (bloqueio único).
   */
  blockReason?: string
  confidenceEffective?: number
  warnings?: string[]
  error?: string
  /** Revisão pulada por exaustão do orçamento global no ponto da revisão (D1). */
  skipped?: 'deadline'
}

/** Missão do programador, com contexto longo separado do comando principal. */
export interface DevelopmentPrompt {
  header: string
  context: string | null
  scopeEvidence?: string[]
}

export class WorkerLauncher {
  private config: WorkerLauncherConfig

  constructor(config: Partial<WorkerLauncherConfig> = {}) {
    this.config = {
      maxAttempts: config.maxAttempts ?? 3,
      reviewMaxAttempts: config.reviewMaxAttempts ?? positiveInt(process.env.MOTOR_REVIEW_MAX_ATTEMPTS, 2),
      timeoutMs: config.timeoutMs ?? 4_800_000, // 80 minutos
      globalTimeoutMs: config.globalTimeoutMs ?? Number(process.env.MOTOR_WORKER_GLOBAL_TIMEOUT_MS ?? 5_100_000), // 85 minutos
      localMissionFloorMs: config.localMissionFloorMs ?? resolveLocalMissionBudgetFloorMs(process.env[LOCAL_MISSION_MIN_BUDGET_ENV]),
      handoffSessionOnTimeout: config.handoffSessionOnTimeout ?? false,
      maxNoAnswerNudges: config.maxNoAnswerNudges ?? 2,
      maxBudgetRecoveries: config.maxBudgetRecoveries ?? positiveInt(process.env.MOTOR_BUDGET_RECOVERIES, 2),
      maxLivenessExtensions: config.maxLivenessExtensions ?? positiveInt(process.env.MOTOR_LIVENESS_EXTENSIONS, 2),
      sandboxRoot: config.sandboxRoot ?? '/data/workspace/agentes/motor-v3/worktrees',
      governedFailureHandler: config.governedFailureHandler,
      onFeatureFixExhausted: config.onFeatureFixExhausted,
      onReviewAttempt: config.onReviewAttempt,
      loopGuards: config.loopGuards,
      releaseLocalOwnership: config.releaseLocalOwnership,
      onSupersededPreviousSession: config.onSupersededPreviousSession,
    }
  }

  /**
   * Executa tarefa completa: create session → send message → wait → verify
   */
  async executeTask(
    context: PrimitiveContext,
    taskDescription: string | DevelopmentPrompt,
    models: readonly string[] = [],
    onModelFailure?: (model: string, error: string) => Promise<void>,
    runDifferentialGate?: (context: PrimitiveContext, phase: 'post_dev' | 'rework') => Promise<DifferentialGateResult>,
    allowNoChanges = false,
    deadlineAt?: number,
    allowLegacyNoCodeEvidence = false,
    completionKind: string | null = null,
    runAnalystReview?: AnalystReviewCallback,
    escalationCapacity?: EscalationCapacityHook,
  ): Promise<WorkerResult> {
    // Deve ser menor que o timeout do RabbitMQ. A espera abaixo é limitada ao
    // orçamento restante da entrega, incluindo preparação e baseline.
    const externalBudgetMs = deadlineAt === undefined ? this.config.globalTimeoutMs : Math.max(1, deadlineAt - Date.now())
    // R2 (subtarefa 2515): piso de 3h para missão em modelo LOCAL. O provider
    // efetivo vem do dono da execução via `context.budgetProvider` (derivado da
    // cadeia project_model_selection — reserved/contado no claim); o fallback
    // por prefixo cobre referências `org/modelo`. Sem evidência de localidade,
    // comportamento histórico intacto (nunca inventar piso). Cortes inferiores
    // só são legítimos com sonda de inatividade — a extensão de liveness abaixo
    // é a mecânica que o exige (Regra Alexandre 2026-12-22).
    const localMission =
      isLocalProvider(context.budgetProvider ?? null)
      || models.some(model => isLocalModelRef(model))
    const budgetFloorMs = localMission ? Math.max(1, this.config.localMissionFloorMs ?? resolveLocalMissionBudgetFloorMs(process.env[LOCAL_MISSION_MIN_BUDGET_ENV])) : 0
    let baseGlobalTimeoutMs = Math.min(this.config.globalTimeoutMs, externalBudgetMs)
    if (budgetFloorMs > 0 && baseGlobalTimeoutMs < budgetFloorMs) {
      context.logger?.warn('[WorkerLauncher] Piso de orçamento local aplicado (R2, subtarefa 2515): missão em modelo local com deadline elevado ao piso de 3h', {
        budgetProvider: context.budgetProvider ?? null,
        configuredGlobalTimeoutMs: baseGlobalTimeoutMs,
        localMissionFloorMs: budgetFloorMs,
        deadlineAt: deadlineAt ?? null,
      })
      baseGlobalTimeoutMs = budgetFloorMs
    }
    let effectiveGlobalTimeoutMs = baseGlobalTimeoutMs
    // Teto de espera POR TENTATIVA: para missão local, o mesmo piso vale sobre
    // `config.timeoutMs` (default 80min cortaria runs legítimos de modelo local
    // antes das 3h); a espera continua limitada ao orçamento global restante.
    const attemptWaitCapMs = budgetFloorMs > 0 ? Math.max(this.config.timeoutMs, budgetFloorMs) : this.config.timeoutMs
    const extensionSliceMs = (): number =>
      this.config.livenessExtensionWindowMs
      ?? Math.min(attemptWaitCapMs, Math.max(60_000, Math.floor(baseGlobalTimeoutMs / 2)))
    const globalStartTime = Date.now()
    
    let attempts = 0
    let lastError = 'Nenhuma tentativa foi executada'
    let lastModel: string | undefined
    const failures: Array<{ attempt: number; model?: string; error: string }> = []
    let correctiveContext = ''
    let continuationPrompt: string | null = null
    let noAnswerNudges = 0
    // Contador PRÓPRIO de extensões de espera por vivacidade (regra Alexandre
    // 2026-12-22): timeout com agente trabalhando ≠ falha — espera mais, sem
    // confundir com nudges de protocolo nem com tentativas da cadeia.
    let livenessExtensions = 0
    // Contador próprio de retomadas por parede de orçamento (não confunde com
    // nudges de protocolo nem consome tentativas da cadeia enquanto houver
    // orçamento — subtarefa 2134).
    let budgetRecoveries = 0
    // Contador PRÓPRIO de re-briefs de evidência external_operation (2147):
    // violação de protocolo com ::DONE:: presente não é falha de capacidade do
    // modelo — merece uma correção na MESMA sessão (tentativa estornada) antes
    // de queimar tentativa da cadeia.
    let externalEvidenceRebriefs = 0
    // Última resposta NÃO-vazia produzida pela sessão nesta execução, mesmo sem
    // ::DONE:: (tarefa 1284, família 7510a9b9): formato violado ≠ capacidade
    // perdida — a exaustão de tentativas preserva a evidência já produzida
    // (ex.: 'VEREDITO:' parseável do monitor pós-deploy, batch 1929) no
    // WorkerResult.response, COEXISTINDO com error/failures.
    let lastNonEmptyResponse = ''
    // Contador PRÓPRIO de re-brief de formato no caminho monitor (tarefa 1284):
    // sessão que encerrou sem ::DONE:: recebe UMA continuação corretiva na MESMA
    // sessão com a tentativa estornada (precedente 7510a9b9/3675); descumprimento
    // reiterado cai no comportamento histórico. Só se aplica a sessionKind
    // 'monitor' — dev/analysis/baseline_fix preservam o caminho vigente.
    let monitorFormatRebriefs = 0
    // Última resposta produzida pela sessão, INCLUSIVE vazia: distingue
    // "sessão respondeu vazio" de "sessão nunca respondeu" para a exaustão
    // não inventar `response` quando não há evidência alguma.
    let lastResponseSeen: string | null = null
    let wrongCheckoutDiagnostic: WrongCheckoutDiagnostic | undefined
    let reusableSessionModel: string | undefined
    let legacyEvidenceRebriefIssued = false
    // T7 — estado do loop de revisão do analista (usado apenas com callback).
    let reviewRound = 0
    let reviewPreviousFeedback: string | null = null
    let reviewFingerprintAtRejection: string | null = null
    let reviewSummary: WorkerReviewSummary | undefined
    // task-p2-1236 (subtarefa 2) — contador PRÓPRIO de reprovações de revisão.
    // Substitui o D1 original: a reprovação não consome mais as tentativas de
    // correção do DEV (`attempts`/`maxAttempts`); o re-work é limitado só por
    // `reviewRejections` < `reviewMaxAttempts` + timeout global existente.
    let reviewRejections = 0
    // Resultado terminal único quando o orçamento de revisão esgota (motivo
    // durável `review_attempts_exhausted`); o chamador apenas o devolve.
    let reviewExhaustedResult: WorkerResult | null = null
    // Leitura do resultado esgotado nos call sites. O pass SEMPRE popula
    // `reviewExhaustedResult` antes de devolver 'exhausted'; o fallback só
    // existe para o tipo (inatingível em runtime) e preserva o motivo durável.
    const takeReviewExhaustedResult = (): WorkerResult => reviewExhaustedResult ?? {
      success: false,
      error: `${REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON}: orçamento de rodadas de revisão esgotado com veredito reprovado pendente (detalhes do pass indisponíveis).`,
      attempts,
      failures,
    }
    // Hook de gravação da rodada (persistência é de quem injeta; launcher é
    // agnóstico de banco). Sem hook → no-op. Erros do hook são engolidos com
    // warn: registro nenhum pode derrubar/desviar o run da revisão.
    const recordReviewAttempt = async (record: ReviewAttemptRecord): Promise<void> => {
      const hook = this.config.onReviewAttempt
      if (!hook) return
      try {
        await hook(record, context)
      } catch (error: unknown) {
        context.logger?.warn('[WorkerLauncher] Falha no hook onReviewAttempt (registro ignorado; revisão segue)', {
          round: record.round,
          outcome: record.outcome,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    // T7/D3 — mecanismo ÚNICO de decisão da revisão do analista. É chamado pelo
    // bloco gate→sucesso (materialKind='diff') e pelas quatro saídas antecipadas
    // sem diff do while (materialKind='relatorio'), sem duplicar o bloco. Sem o
    // callback injetado é no-op ('no-review'): todos os retornos originais
    // permanecem byte-idênticos. 'rejected' significa que a reprovação já foi
    // registrada aqui dentro (failure, lastError, correctiveContext para a
    // MESMA sessão, round++, generation++, re-brief corretivo e estorno da
    // tentativa do while); ao chamador basta `continue`. 'exhausted' significa
    // que o orçamento dedicado de revisão esgotou: o chamador deve ENCERRAR o
    // run imediatamente devolvendo `reviewExhaustedResult` (falha única com
    // motivo durável `review_attempts_exhausted`) — nunca `continue`.
    type AnalystReviewPassOutcome = 'no-review' | 'proceed' | 'rejected' | 'exhausted'
    const runAnalystReviewPass = async (args: {
      response: string
      hasChanges: boolean
      materialKind: 'diff' | 'relatorio'
      noChangesDeclared: boolean
      verifyData?: { status?: unknown; diff?: unknown }
      attempts: number
      model?: string
    }): Promise<AnalystReviewPassOutcome> => {
      if (!runAnalystReview) return 'no-review'
      const gitStatusText = String(args.verifyData?.status ?? '')
      const diffStatText = String(args.verifyData?.diff ?? '')
      const elapsedAtReviewMs = Date.now() - globalStartTime
      if (elapsedAtReviewMs > effectiveGlobalTimeoutMs) {
        // (d) Guard de deadline global: não chama o revisor, registra o
        // skip e deixa a entrega seguir (sem gastar tentativa extra).
        context.logger?.warn('[WorkerLauncher] Revisão do analista pulada: deadline global exaurido no ponto da revisão', {
          elapsedMs: elapsedAtReviewMs,
          globalTimeoutMs: effectiveGlobalTimeoutMs,
          attempts: args.attempts,
        })
        reviewSummary = { rounds: reviewRound, ...(reviewRejections > 0 ? { rejections: reviewRejections } : {}), skipped: 'deadline' }
        return 'proceed'
      }
      // (e) Fingerprint status+diff da entrega atual: inalterado desde a
      // reprovação ⇒ DEV discutiu em vez de corrigir (dev_justification).
      // Em entregas sem diff o fingerprint é vazio→vazio: é isso que também
      // sinaliza a justificativa técnica legítima que mantém o diff vazio (D3).
      const reviewFingerprint = `${gitStatusText}\n${diffStatText}`
      const devJustification =
        reviewFingerprintAtRejection !== null && reviewFingerprint === reviewFingerprintAtRejection
          ? args.response
          : null
      reviewRound += 1
      let reviewOutcome: AnalystReviewResult | null = null
      let reviewError: string | undefined
      try {
        reviewOutcome = await runAnalystReview(
          {
            round: reviewRound,
            devResponse: args.response,
            hasChanges: args.hasChanges,
            materialKind: args.materialKind,
            noChangesDeclared: args.noChangesDeclared,
            diffStat: diffStatText,
            gitStatus: gitStatusText,
            devJustification,
            previousFeedback: reviewPreviousFeedback,
          },
          context,
        )
      } catch (error: unknown) {
        reviewError = error instanceof Error ? error.message : String(error)
      }
      const reviewVerdict =
        reviewOutcome && (reviewOutcome.verdict === 'aprovado' || reviewOutcome.verdict === 'reprovado' || reviewOutcome.verdict === 'unavailable')
          ? reviewOutcome.verdict
          : null
      if (reviewVerdict === null) {
        // Callback lançou/rejeitou ou devolveu veredito inválido: trata como
        // unavailable (fail-open D2), registrado no WorkerResult.
        const failOpenError = reviewError ?? 'Resultado inválido ou ausente do callback de revisão'
        context.logger?.warn('[WorkerLauncher] Revisão do analista indisponível (falha do callback); seguindo em fail-open', {
          round: reviewRound,
          error: failOpenError,
        })
        await recordReviewAttempt({
          round: reviewRound,
          outcome: 'unavailable',
          ...(args.model ? { model: args.model } : {}),
          feedback: failOpenError,
        })
        reviewSummary = {
          verdict: 'unavailable',
          rounds: reviewRound,
          ...(reviewRejections > 0 ? { rejections: reviewRejections } : {}),
          error: failOpenError,
        }
        return 'proceed'
      }
      if (reviewVerdict === 'aprovado') {
        await recordReviewAttempt({
          round: reviewRound,
          outcome: 'approved',
          ...(args.model ? { model: args.model } : {}),
        })
        reviewSummary = {
          verdict: 'aprovado',
          rounds: reviewRound,
          ...(reviewRejections > 0 ? { rejections: reviewRejections } : {}),
          ...(typeof reviewOutcome?.confidenceEffective === 'number' ? { confidenceEffective: reviewOutcome.confidenceEffective } : {}),
          ...(Array.isArray(reviewOutcome?.warnings) && reviewOutcome.warnings.length > 0 ? { warnings: [...reviewOutcome.warnings] } : {}),
        }
        return 'proceed'
      }
      if (reviewVerdict === 'unavailable') {
        // (D2) Fail-open registrado: a persistência (tabela/evento/chat/
        // operationLogger) é do callback (T8); aqui garante o registro no
        // WorkerResult sem mensagem extra à sessão DEV.
        context.logger?.warn('[WorkerLauncher] Revisão do analista indisponível (fail-open registrado)', {
          round: reviewRound,
          error: reviewOutcome?.error,
        })
        await recordReviewAttempt({
          round: reviewRound,
          outcome: 'unavailable',
          ...(args.model ? { model: args.model } : {}),
          ...(reviewOutcome?.error ? { feedback: reviewOutcome.error } : {}),
        })
        reviewSummary = {
          verdict: 'unavailable',
          rounds: reviewRound,
          ...(reviewRejections > 0 ? { rejections: reviewRejections } : {}),
          ...(reviewOutcome?.error ? { error: reviewOutcome.error } : {}),
          ...(Array.isArray(reviewOutcome?.warnings) && reviewOutcome.warnings.length > 0 ? { warnings: [...reviewOutcome.warnings] } : {}),
        }
        return 'proceed'
      }
      // Reprovado: o feedback vira correctiveContext (injetado sob o cabeçalho
      // CORREÇÃO OBRIGATÓRIA existente) e consome o orçamento PRÓPRIO de
      // revisão (task-p2-1236, subtarefa 2) — nunca uma tentativa de correção
      // do DEV: a iteração do while é estornada e o re-work segue limitado só
      // por `reviewRejections`/`reviewMaxAttempts` + timeout global.
      const reasons = (Array.isArray(reviewOutcome?.reasons) ? reviewOutcome.reasons : [])
        .map((item) => String(item).trim())
        .filter((item) => item.length > 0)
      const guidance = (Array.isArray(reviewOutcome?.guidance) ? reviewOutcome.guidance : [])
        .map((item) => String(item).trim())
        .filter((item) => item.length > 0)
      const summaryText = typeof reviewOutcome?.summary === 'string' && reviewOutcome.summary.trim().length > 0
        ? reviewOutcome.summary.trim()
        : 'entrega reprovada pelo revisor.'
      const feedbackLines = [
        `Revisão do analista (rodada ${reviewRound}): ${summaryText}`,
        ...(reasons.length > 0 ? ['Motivos:', ...reasons.map((item) => `- ${item}`)] : []),
        ...(guidance.length > 0 ? ['Orientações do revisor:', ...guidance.map((item) => `- ${item}`)] : []),
      ]
      if (args.materialKind === 'relatorio') {
        // Lição do incidente 1718: nunca exigir correção sem reensinar o
        // marcador. Em entrega sem diff a conclusão válida é relatório +
        // ::DONE:: ::NO_CHANGES::, e uma justificativa técnica que mantém o
        // diff vazio é legítima.
        feedbackLines.push(
          'A cada ponto: corrija ou justifique — aplique as correções no worktree autorizado e conclua com ::DONE::, ou responda na própria sessão com justificativa técnica e evidência para cada item.',
          ...buildNoChangesInstruction(),
        )
      } else {
        feedbackLines.push(
          'A cada ponto: corrija ou justifique — aplique as correções e conclua com ::DONE::, ou responda na própria sessão com justificativa técnica e evidência para cada item.',
        )
      }
      const feedback = feedbackLines.join('\n')
      context.logger?.warn('[WorkerLauncher] Revisão do analista reprovou a entrega; DEV corrige/justifica na mesma sessão', {
        round: reviewRound,
        attempts: args.attempts,
        materialKind: args.materialKind,
      })
      lastError = `Revisão do analista reprovou a entrega (rodada ${reviewRound})`
      failures.push({ attempt: args.attempts, ...(args.model ? { model: args.model } : {}), error: lastError })
      // (a) Contador próprio + registro durável da rodada (hook injetado; o
      // WorkerLauncher não toca no banco). O registro acontece também na
      // reprovação terminal do esgotamento — nenhuma rodada fica invisível.
      reviewRejections += 1
      const reviewMaxAttempts = this.config.reviewMaxAttempts ?? 2
      const budgetExhausted = reviewRejections >= reviewMaxAttempts
      await recordReviewAttempt({
        round: reviewRound,
        outcome: 'rejected',
        ...(args.model ? { model: args.model } : {}),
        feedback,
        devJustification,
        ...(budgetExhausted ? { budgetExhausted: true } : {}),
      })
      if (budgetExhausted) {
        // (a) Esgotado o teto de revisão: NÃO `continue`. O run termina agora
        // com uma ÚNICA falha de motivo durável específico, trazendo o veredito
        // pendente, as rodadas e o modelo — nunca loop silencioso, nunca o
        // bloqueio genérico de tentativas do worker.
        context.logger?.error('[WorkerLauncher] Orçamento de tentativas de revisão esgotado; encerrando run com motivo durável distinto', {
          round: reviewRound,
          rejections: reviewRejections,
          reviewMaxAttempts,
          model: args.model ?? null,
        })
        const errorText = [
          `${REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON}: o revisor reprovou a entrega em ${reviewRejections} rodada(s) de reprovação`,
          `(teto dedicado reviewMaxAttempts=${reviewMaxAttempts}; rodadas totais de revisão: ${reviewRound}; modelo: ${args.model ?? 'indeterminado (modelo único da tentativa)'}).`,
          `Veredito pendente: ${summaryText}`,
          ...(reasons.length > 0 ? [`Motivos: ${reasons.join(' | ')}`] : []),
        ].join(' ')
        reviewExhaustedResult = {
          success: false,
          error: errorText,
          attempts: args.attempts,
          ...(args.model ? { model: args.model } : {}),
          failures,
          review: {
            verdict: 'reprovado',
            rounds: reviewRound,
            rejections: reviewRejections,
            reviewMaxAttempts,
            blockReason: REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON,
          },
        }
        return 'exhausted'
      }
      // (b) Dentro do orçamento: rework na MESMA sessão via correctiveContext,
      // com a tentativa do while estornada (a reprovação não incrementa as
      // tentativas de correção do DEV).
      correctiveContext = feedback
      reusableSessionModel = args.model
      reviewPreviousFeedback = feedback
      reviewFingerprintAtRejection = reviewFingerprint
      attempts--
      context.generation++
      // (c) Re-brief corretivo (lição do incidente 1718: o modelo precisa saber
      // do protocolo que o gate exige ANTES de ser cobrado): linhas canônicas
      // do subtask-1 — marcadores ::DONE::/::NO_CHANGES:: (buildNoChangesInstruction),
      // evidência por item (comandos/resultados) e justificativa técnica —
      // enviadas imediatamente à MESMA sessão, antes do `continue`.
      const rebriefMessage = buildReviewRebriefLines({
        summary: summaryText,
        guidance: guidance.length > 0 ? guidance.join('; ') : null,
      }).join('\n')
      try {
        const rebriefResult = await sendMessage.handler(context, { message: rebriefMessage })
        if (!rebriefResult.success) {
          // Melhor esforço: falha de entrega do re-brief não converte reprovação
          // em falha de worker; o correctiveContext segue no `continue`.
          context.logger?.warn('[WorkerLauncher] Re-brief corretivo da revisão não entregue à sessão', {
            round: reviewRound,
            error: rebriefResult.error,
          })
        }
      } catch (error: unknown) {
        context.logger?.warn('[WorkerLauncher] Exceção ao enviar re-brief corretivo da revisão', {
          round: reviewRound,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return 'rejected'
    }
    // Sem configuração explícita, preserva o comportamento do Console. Com
    // cadeia configurada, cada tentativa recebe seu modelo e sua sessão própria.
    const candidates = models.length > 0 ? models : [undefined]
    // O número de modelos não limita rework. Depois de percorrer a cadeia,
    // o último modelo pode receber o diagnóstico das regressões e corrigi-las
    // até o teto operacional configurado.
    const maximumAttempts = this.config.maxAttempts
    // Gate de capacidade da escalada (task-p2-1240): provider atualmente contado
    // para esta execução. `selected` com cota obtida atualiza o valor (quem conta
    // = quem usa); sem hook, a variável não tem efeito algum no fluxo.
    let escalationCountedProvider = escalationCapacity?.countedProvider.trim() ?? ''

    while (attempts < maximumAttempts) {
      // Verifica timeout global.
      // Bloqueio 5374 (subtarefa 2370, tarefa cockpit-v2-migracao-1): o timeout
      // GLOBAL é parede física de orçamento/tempo — a sessão DEV preserva
      // contexto e worktree. Com handoffSessionOnTimeout ativo, transferir ao
      // reconciliador em vez de quebrar para esgotamento cego: o caminho já
      // existe (`reopenTimedOutExecutionForRecovery` reabre subtarefas failed
      // cujo resultado contém "Timeout global do worker" quando há sessão
      // ativa; `recoverCompletedTask` finaliza a entrega sem novo briefing).
      // Sem isto, um run que estoura o teto global com trabalho legítimo no
      // worktree vira `worker_exhausted` e a cadeia é queimada por uma parede
      // que não é do modelo (mesma classe das paredes c6e66bd7/2134).
      const elapsedMs = Date.now() - globalStartTime
      if (elapsedMs > effectiveGlobalTimeoutMs) {
        context.logger?.warn(`[WorkerLauncher] Timeout global atingido (${Math.round(elapsedMs / 1000)}s > ${Math.round(effectiveGlobalTimeoutMs / 1000)}s)`)
        lastError = `Timeout global do worker atingido após ${Math.round(elapsedMs / 1000)}s (limite: ${Math.round(effectiveGlobalTimeoutMs / 1000)}s)`
        if (
          this.config.handoffSessionOnTimeout
          && context.sessionId
          && budgetRecoveries < (this.config.maxBudgetRecoveries ?? 2)
        ) {
          failures.push({ attempt: attempts, ...(lastModel ? { model: lastModel } : {}), error: lastError })
          budgetRecoveries++
          context.logger?.warn('[WorkerLauncher] Timeout global com sessão DEV viva; transferindo retomada ao reconciliador (sem esgotar a cadeia)', {
            sessionId: context.sessionId,
            budgetRecoveries,
            maxBudgetRecoveries: this.config.maxBudgetRecoveries ?? 2,
          })
          return {
            success: false,
            sessionHandedOff: true,
            error: lastError,
            attempts,
            ...(context.model ? { model: context.model } : {}),
          }
        }
        // Monitor / Pós-deploy (sem handoff): antes de desistir no timeout
        // global, sonda a sessão existente. Se já concluiu com ::DONE::,
        // considera feita; se está viva, estende a espera sem injetar mensagem
        // nem abrir outro modelo; se interrompida sem ::DONE::, pede continuação
        // na MESMA sessão.
        if (
          !this.config.handoffSessionOnTimeout
          && context.sessionId
          && context.consoleApi
          && typeof context.consoleApi.getSessionStatus === 'function'
        ) {
          let probed: { isComplete?: boolean; isFailed?: boolean; lastResponse?: string; laneBusy?: boolean; error?: string } | null = null
          try {
            probed = await context.consoleApi.getSessionStatus(context.sessionId)
          } catch {
            probed = null
          }
          if (probed?.isComplete && probed.lastResponse && /::DONE::/i.test(probed.lastResponse)) {
            if (!context.worktreePath?.trim()) {
              return {
                success: true,
                response: probed.lastResponse,
                hasChanges: false,
                buildPassed: true,
                attempts: Math.max(1, attempts),
                ...(lastModel ? { model: lastModel } : {}),
              }
            }
            return this.recoverCompletedTask(
              context,
              probed.lastResponse,
              runDifferentialGate,
              allowNoChanges,
              [],
              allowLegacyNoCodeEvidence,
              completionKind,
            )
          }
          const maxExtensions = this.config.maxLivenessExtensions ?? 2
          if (probed?.laneBusy === true) {
            let handledActiveWait = false
            while (livenessExtensions < maxExtensions) {
              const slice = extensionSliceMs()
              effectiveGlobalTimeoutMs = (Date.now() - globalStartTime) + slice
              livenessExtensions++
              context.logger?.warn('[WorkerLauncher] Timeout global com sessão ainda trabalhando; estendendo espera na mesma sessão', {
                sessionId: context.sessionId,
                livenessExtensions,
                sliceMs: slice,
              })
              const extResult = await waitForCompletion.handler(context, {
                timeoutMs: Math.min(attemptWaitCapMs, slice),
              })
              if (extResult.success) {
                const extResponse = String(extResult.data?.response ?? '')
                if (/::DONE::/i.test(extResponse)) {
                  if (!context.worktreePath?.trim()) {
                    return {
                      success: true,
                      response: extResponse,
                      hasChanges: false,
                      buildPassed: true,
                      attempts: Math.max(1, attempts),
                      ...(lastModel ? { model: lastModel } : {}),
                    }
                  }
                  return this.recoverCompletedTask(
                    context,
                    extResponse,
                    runDifferentialGate,
                    allowNoChanges,
                    [],
                    allowLegacyNoCodeEvidence,
                    completionKind,
                  )
                }
                probed = { isComplete: true, lastResponse: extResponse }
                handledActiveWait = true
                break
              }
              if (extResult.data?.sessionActive === true) {
                continue
              }
              probed = {
                isComplete: false,
                isFailed: extResult.data?.sessionInterrupted === true ? false : /Run falhou:/i.test(extResult.error ?? ''),
                laneBusy: false,
                error: extResult.error,
              }
              handledActiveWait = true
              break
            }
            if (!handledActiveWait) {
              // Sessão segue viva após todas as extensões: não abre outro modelo.
              failures.push({ attempt: attempts, ...(lastModel ? { model: lastModel } : {}), error: lastError })
              break
            }
          }
          if (
            probed
            && !probed.isFailed
            && (!probed.isComplete || !/::DONE::/i.test(probed.lastResponse ?? ''))
            && noAnswerNudges < (this.config.maxNoAnswerNudges ?? 2)
          ) {
            noAnswerNudges++
            const slice = extensionSliceMs()
            effectiveGlobalTimeoutMs = (Date.now() - globalStartTime) + slice
            continuationPrompt = buildContinuationPrompt(taskDescription, context)
            reusableSessionModel = lastModel ?? candidates[attempts]
            continue
          }
        }
        failures.push({ attempt: attempts, ...(lastModel ? { model: lastModel } : {}), error: lastError })
        break
      }
      
      let model = candidates[attempts] ?? candidates[candidates.length - 1]
      // Gate de capacidade pré-start (task-p2-1240, paridade claim/escalada):
      // nenhuma tentativa pode abrir sessão em provider cuja cota esta execução
      // não tem. Só dispara quando o provider efetivo do candidato difere do
      // contado; hold NÃO consome tentativa, NÃO passa por recordModelFailure e
      // NÃO publica falha — sai com `providerHold` (precedente: loopAbort).
      if (escalationCapacity && model && escalationCountedProvider) {
        const candidateProvider = escalationCapacity.providerOf
          ? escalationCapacity.providerOf(model)
          : derivePairProvider({ model })
        const sameProvider = String(candidateProvider ?? '').trim().toLowerCase() === escalationCountedProvider.toLowerCase()
        if (!sameProvider) {
          const subChain = candidates
            .slice(Math.min(attempts, candidates.length - 1))
            .filter((candidate): candidate is string => Boolean(candidate))
          const decision = await escalationCapacity.decide(context, model, subChain, escalationCountedProvider)
          if (decision.kind === 'provider_hold') {
            context.logger?.warn('[WorkerLauncher] Escalada retida pelo gate de capacidade do provider', {
              candidate: model,
              provider: decision.provider,
              counted: escalationCountedProvider,
            })
            return {
              success: false,
              attempts,
              ...(model ? { model } : {}),
              error: `Sem cota no provider de destino da escalada (${decision.provider}); subtarefa retida em espera de capacidade`,
              providerHold: { reason: 'provider_limit', provider: decision.provider, limitValue: decision.limitValue },
              ...(failures.length > 0 ? { failures } : {}),
            }
          }
          if (decision.kind === 'unresolved_hold') {
            context.logger?.warn('[WorkerLauncher] Escalada bloqueada: cadeia com provider não derivável (bloqueio durável registrado)', {
              candidate: model,
              counted: escalationCountedProvider,
            })
            return {
              success: false,
              attempts,
              ...(model ? { model } : {}),
              error: 'Escalada bloqueada: provider não derivável na cadeia (bloqueio durável registrado na transação da decisão)',
              providerHold: { reason: 'unresolved_provider' },
              ...(failures.length > 0 ? { failures } : {}),
            }
          }
          if (decision.kind === 'selected') {
            escalationCountedProvider = decision.provider
            if (decision.model && decision.model !== model) model = decision.model
          }
          // 'defer_chain' → segue comportamento histórico com o candidato.
        }
      }
      // ── FRENTE B (task-p2-1440, subtarefa 1 — Desvio 4 "Fantasmas B"):
      // Antes de abrir NOVA sessão em outro modelo, sonda a vivacidade da ANTERIOR.
      // laneBusy ⇒ handoff (releaseLocalOwnership) OU abort preventivo aguardado;
      // terminal/idle/unqueryable ⇒ fluxo histórico intacto (fail-open + warn).
      // reuseSession/resumeExistingSession NÃO são sondados (retomadas intocadas).
      if (
        context.sessionId
        && !context.resumeExistingSession
        && !(Boolean((correctiveContext || continuationPrompt)) && context.sessionId && reusableSessionModel === model)
      ) {
        const previousSessionId = context.sessionId
        const probeResult = await probePreviousSessionBeforeNew(context.consoleApi, previousSessionId)
        if (!probeResult.canProceed) {
          // Lane ocupada: NUNCA criar segunda sessão concorrente sobre a mesma execução
          // (padrão-evidência: sessões 914/915 e despacho duplicado da sub #2513).
          // Quando o launcher suporta handoff (DEV / baseline_fix), prefere entregar a
          // sessão VIVA ao reconciliador em vez de abortar trabalho em andamento — e
          // NÃO fecha o registro no banco como superseded (a linha precisa continuar
          // `active` para o DevelopmentSessionRecoveryReconciler acompanhá-la).
          if (this.config.handoffSessionOnTimeout) {
            this.config.releaseLocalOwnership?.(previousSessionId)
            context.logger?.warn('[WorkerLauncher] Sessão anterior ainda está ativa no Gateway na troca de modelo; transferindo ao reconciliador em vez de abortar/abrir sessão concorrente', {
              previousSessionId,
              candidateModel: model ?? null,
              attempt: attempts + 1,
            })
            return {
              success: false,
              attempts,
              ...(model ? { model } : {}),
              error: `Sessão anterior com run ativo durante escalada para ${model ?? '?'}; retomada transferida ao reconciliador`,
              sessionHandedOff: true,
              ...(failures.length > 0 ? { failures } : {}),
            }
          }
          // Sem handoff (Monitor/Pós-deploy): tenta abort preventivo via adapter
          // aguardando aborted===true; se o abort não for confirmado, recua para
          // handoff seguro sem criar segunda sessão concorrente.
          // IMPORTANTE: estas lanes não têm reconciliador automático — elas
          // dependem do tratamento explícito de `sessionHandedOff === true`
          // nos consumidores (MonitorResolutionConsumer e PostDeployVerifier).
          try { this.config.onSupersededPreviousSession?.({ sessionId: previousSessionId }) } catch {}
          let abortOk = false
          const api = context.consoleApi as { abortSession?: unknown } | undefined
          const abortFn = api?.abortSession
          if (typeof abortFn === 'function') {
            try {
              const r = await (abortFn as (id: string) => Promise<{ aborted?: boolean }>).call(api, previousSessionId)
              abortOk = Boolean(r && r.aborted === true)
            } catch { /* abort não confirmado ⇒ cai no handoff abaixo */ }
          }
          if (!abortOk) {
            this.config.releaseLocalOwnership?.(previousSessionId)
            context.logger?.warn('[WorkerLauncher] Sessão anterior com run ativo na troca de modelo; handoff/abort registrados, nenhuma sessão concorrente aberta', {
              previousSessionId,
              candidateModel: model ?? null,
              attempt: attempts + 1,
            })
            return {
              success: false,
              attempts,
              ...(model ? { model } : {}),
              error: `Sessão anterior com run ativo durante escalada para ${model ?? '?'}; supersede registrado e retomada transferida ao reconciliador`,
              sessionHandedOff: true,
              ...(failures.length > 0 ? { failures } : {}),
            }
          }
          context.logger?.info('[WorkerLauncher] Abort preventivo da sessão anterior confirmado antes da nova sessão', {
            previousSessionId,
            candidateModel: model ?? null,
          })
        } else if (probeResult.reason === 'unqueryable') {
          // Status não consultável NÃO prova laneBusy — fail-open com warn (sem parede nova).
          context.logger?.warn('[WorkerLauncher] Vivacidade da sessão anterior não consultável antes da troca de modelo; seguindo fluxo histórico (fail-open)', {
            previousSessionId: context.sessionId,
            candidateModel: model ?? null,
          })
        }
      }

      attempts++
      lastModel = model
      context.model = model
      const reuseSession = Boolean((correctiveContext || continuationPrompt) && context.sessionId && reusableSessionModel === model)
      // Retomada na MESMA sessão pós-yield (task-p2-1397/2489): o dono da
      // execução (PostDeployVerifier) pré-definiu sessionId/sessionKey com a
      // flag `resumeExistingSession` ativa — a sessão pausada sobreviveu no
      // Gateway (sonda canônica provou). Não apagar o sessionId nesta
      // tentativa: a primitiva `create_session` consome a flag e pula a
      // criação (nenhuma sessão nova quando a preservada é retomável). A
      // flag é monouso: tentativas seguintes (escalada de modelo) voltam ao
      // comportamento histórico de sessão própria.
      if (!reuseSession && !context.resumeExistingSession) context.sessionId = undefined

      try {
        // 1. Criar sessão
        const sessionResult = reuseSession
          ? { success: true as const }
          : await createSession.handler(context, { sandboxRoot: this.config.sandboxRoot })

        if (!sessionResult.success) {
          // Tolerância transitória na criação de sessão (task-p2-1283, bloqueio
          // 5308): `Console HTTP 503: Gateway connection closed` e afins são
          // falha de INFRAESTRUTURA no link console↔gateway, não de capacidade
          // do modelo. Sinal da primitiva (`data.transient`, backoff interno já
          // esgotado) ou fallback determinístico sobre a mensagem
          // (`isTransientConsoleError` — fonte única compartilhada com o
          // polling). Neste caso: estorna a tentativa (precedente do
          // budget-recovery), NÃO chama recordModelFailure/onModelFailure (sem
          // cooldown), NÃO incrementa generation, NÃO promove modelo — devolve
          // a flag ao consumidor, que adia a execução sem queima de tentativa.
          // Falha não-transitória (ex.: 4xx) mantém o caminho histórico exato
          // (burn + cadeia) abaixo.
          const createError = sessionResult.error ?? 'Falha ao criar sessão'
          const transientCreate =
            sessionResult.data?.transient === true || isTransientConsoleError(asError(createError))
          if (transientCreate) {
            attempts--
            lastError = createError
            const rawCreateAttempts = Number(sessionResult.data?.createAttempts)
            const createAttempts =
              Number.isFinite(rawCreateAttempts) && rawCreateAttempts > 0 ? rawCreateAttempts : undefined
            context.logger?.warn('[WorkerLauncher] Criação de sessão falhou por erro transitório de infraestrutura; adiando sem queimar tentativa', {
              model: model ?? null,
              attempts,
              createAttempts,
              error: createError.slice(0, 200),
            })
            return {
              success: false,
              attempts,
              error: createError,
              ...(model ? { model } : {}),
              transientCreateFailure: {
                error: createError,
                ...(createAttempts !== undefined ? { createAttempts } : {}),
              },
              ...(failures.length > 0 ? { failures } : {}),
            }
          }
          context.logger?.error('Falha ao criar sessão', { error: sessionResult.error })
          lastError = createError
          failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
          await this.recordModelFailure(model, lastError, onModelFailure)
          context.generation++
          continue
        }

        // Guardrail anti-releitura: registra o run (novo orçamento por attempt —
        // cada tentativa usa uma sessão/chave própria, e o registry substitui o
        // estado anterior da mesma chave).
        if (context.sessionKey && context.sessionId) {
          this.config.loopGuards?.startRun({
            session: { sessionId: String(context.sessionId), sessionKey: String(context.sessionKey), agentId: String(context.agentId ?? '') },
            workspacePath: context.worktreePath ?? null,
            subtaskId: context.subtaskId ?? null,
            generation: context.generation ?? 1,
          })
        }

        // 2. Contextos longos são enviados antes do comando principal, como no
        // v2. O header é a mensagem que dispara a execução do programador.
        const prompt = normalizePrompt(taskDescription)
        if (prompt.context && !reuseSession) {
          const contextResult = await sendMessage.handler(context, { message: prompt.context })
          if (!contextResult.success) {
            // Subtarefa 3 (bloqueio 5373 + task-p2-1439 desvios 2+3): injeção adiada
            // pelo guard de lane ou takeover do Console ⇒ parede auto-infligida —
            // NÃO é falha de modelo. Estende-se a DEV e Monitor (não só baseline_fix):
            // estorna a tentativa, sem cooldown/promoção; handoff ao reconciliador;
            // assinatura persistida em motor_agent_sessions para auditoria cega-free.
            if (isLaneBusySelfInflictedError(contextResult.error)) {
              attempts--
              lastError = contextResult.error ?? 'Mensagem adiada por lane ocupada'
              const sig = classifyFailureSignature({ text: lastError })
              // task-p2-1439 desvio 6(f): assinatura persistida para cada ramo novo.
              if (context.onFailureSignaturePersist) {
                try {
                  await Promise.resolve(context.onFailureSignaturePersist({
                    sessionId: context.sessionId,
                    sessionKey: context.sessionKey,
                    agentId: context.agentId,
                    branch: 'handoff',
                    signature: TAKEOVER_SIGNATURE,
                    reason: `lane-busy pós-injeção (${failureSignatureLabel(sig)})`,
                  }))
                } catch { /* melhor esforço: falha na persistência nunca conta como falha */ }
              }
              const handedOff = Boolean(context.sessionId && this.config.handoffSessionOnTimeout)
              context.logger?.warn('[WorkerLauncher] Parede auto-infligida pós-injeção em sessão ocupada; handoff/reconciliador sem consumo de tentativa nem falha de modelo', {
                attempts,
                sessionId: context.sessionId ?? null,
                signature: TAKEOVER_SIGNATURE,
                kind: context.sessionKind ?? 'dev/monitor',
                handedOff,
              })
              return {
                success: false,
                ...(handedOff ? { sessionHandedOff: true } : {}),
                attempts,
                error: lastError,
                ...(model ? { model } : {}),
                laneBusySelfInflicted: { error: lastError },
                ...(failures.length > 0 ? { failures } : {}),
              }
            }
            context.logger?.error('Falha ao enviar contexto da tarefa', { error: contextResult.error })
            lastError = contextResult.error ?? 'Falha ao enviar contexto da tarefa'
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
            await this.recordModelFailure(model, lastError, onModelFailure)
            context.generation++
            continue
          }
        }

        // 3. Enviar o comando principal da tarefa
        const message = continuationPrompt
          ?? (correctiveContext
            ? `${prompt.header}\n\nCORREÇÃO OBRIGATÓRIA DA TENTATIVA ANTERIOR:\n${correctiveContext}`
            : prompt.header)
        const sendResult = await sendMessage.handler(context, { message })
        continuationPrompt = null

        if (!sendResult.success) {
          // Subtarefa 3 (bloqueio 5373 + task-p2-1439 desvios 2+3): mesma
          // classificação da parede auto-infligida para o comando principal —
          // estende-se a DEV e Monitor: handoff ao reconciliador sem consumo de
          // tentativa nem cooldown; assinatura persistida em motor_agent_sessions.
          if (isLaneBusySelfInflictedError(sendResult.error)) {
            attempts--
            lastError = sendResult.error ?? 'Mensagem adiada por lane ocupada'
            const sig = classifyFailureSignature({ text: lastError })
            // task-p2-1439 desvio 6(f): assinatura persistida para cada ramo novo.
            if (context.onFailureSignaturePersist) {
              try {
                await Promise.resolve(context.onFailureSignaturePersist({
                  sessionId: context.sessionId,
                  sessionKey: context.sessionKey,
                  agentId: context.agentId,
                  branch: 'handoff',
                  signature: TAKEOVER_SIGNATURE,
                  reason: `lane-busy pós-envio (${failureSignatureLabel(sig)})`,
                }))
              } catch { /* melhor esforço: persistência de assinatura nunca altera a execução */ }
            }
            const handedOff = Boolean(context.sessionId && this.config.handoffSessionOnTimeout)
            context.logger?.warn('[WorkerLauncher] Parede auto-infligida pós-envio em sessão ocupada; handoff/reconciliador sem consumo de tentativa nem falha de modelo', {
              attempts,
              sessionId: context.sessionId ?? null,
              signature: TAKEOVER_SIGNATURE,
              kind: context.sessionKind ?? 'dev/monitor',
              handedOff,
            })
            return {
              success: false,
              ...(handedOff ? { sessionHandedOff: true } : {}),
              attempts,
              error: lastError,
              ...(model ? { model } : {}),
              laneBusySelfInflicted: { error: lastError },
              ...(failures.length > 0 ? { failures } : {}),
            }
          }
          context.logger?.error('Falha ao enviar mensagem', { error: sendResult.error })
          lastError = sendResult.error ?? 'Falha ao enviar mensagem'
          failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
          await this.recordModelFailure(model, lastError, onModelFailure)
          context.generation++
          continue
        }

        // 4. Aguardar conclusão com timeout
        const remainingMs = effectiveGlobalTimeoutMs - (Date.now() - globalStartTime)
        if (remainingMs <= 0) {
          lastError = `Timeout global do worker atingido (limite: ${Math.round(effectiveGlobalTimeoutMs / 1000)}s)`
          break
        }
        let waitResult = await waitForCompletion.handler(context, {
          timeoutMs: Math.min(attemptWaitCapMs, remainingMs),
        })

        // Guardrail anti-releitura: se o run foi abortado pelo guard, devolve o
        // sinal ao consumidor imediatamente — não registra falha de modelo, não
        // faz nudge na sessão abortada e não consome tentativa da cadeia.
        let loopAbort = this.config.loopGuards?.consumeAbortSignal(context.sessionKey)

        // Regra Alexandre 2026-12-22: se está trabalhando → aguardar.
        // O deadline do run expirou mas a sonda final da primitiva provou que
        // o agente continua ativo (laneBusy/progresso). Estende a espera na
        // MESMA sessão, limitada por `maxLivenessExtensions`. Para DEV (com
        // handoff) respeita o orçamento global restante; para Monitor/Pós-deploy
        // (sem handoff) estende `effectiveGlobalTimeoutMs` por uma fatia em vez
        // de abandonar a sessão viva.
        const maxExtensions = this.config.maxLivenessExtensions ?? 2
        while (
          !loopAbort
          && !waitResult.success
          && waitResult.data?.sessionActive === true
          && livenessExtensions < maxExtensions
        ) {
          let waitBudgetMs = effectiveGlobalTimeoutMs - (Date.now() - globalStartTime)
          if (waitBudgetMs <= 15_000) {
            if (this.config.handoffSessionOnTimeout) break
            const slice = extensionSliceMs()
            effectiveGlobalTimeoutMs = (Date.now() - globalStartTime) + slice
            waitBudgetMs = slice
          }
          livenessExtensions++
          context.logger?.warn('[WorkerLauncher] Timeout do run com agente ainda trabalhando; estendendo espera na mesma sessão', {
            sessionId: context.sessionId,
            livenessExtensions,
            remainingMs: waitBudgetMs,
          })
          waitResult = await waitForCompletion.handler(context, {
            timeoutMs: Math.min(attemptWaitCapMs, waitBudgetMs),
          })
          loopAbort = loopAbort ?? this.config.loopGuards?.consumeAbortSignal(context.sessionKey)
        }

        // Sem handoff (Monitor/Pós-deploy), quando o run falhou com parede
        // física/timeout, sonda a sessão antes de falhar: se já terminou com
        // ::DONE:: considera concluída; se voltou a trabalhar, estende a espera.
        if (
          !loopAbort
          && !waitResult.success
          && !this.config.handoffSessionOnTimeout
          && context.sessionId
          && context.consoleApi
          && typeof context.consoleApi.getSessionStatus === 'function'
          && waitResult.data?.sessionActive !== true
          && waitResult.data?.sessionInterrupted !== true
          && isBudgetFailureSignature(classifyFailureSignature({ text: waitResult.error }))
        ) {
          try {
            const probe = await context.consoleApi.getSessionStatus(context.sessionId)
            if (probe.isComplete && probe.lastResponse && /::DONE::/i.test(probe.lastResponse)) {
              waitResult = { success: true, data: { response: probe.lastResponse } }
            } else if (probe.laneBusy === true && livenessExtensions < maxExtensions) {
              let waitBudgetMs = effectiveGlobalTimeoutMs - (Date.now() - globalStartTime)
              if (waitBudgetMs <= 15_000) {
                const slice = extensionSliceMs()
                effectiveGlobalTimeoutMs = (Date.now() - globalStartTime) + slice
                waitBudgetMs = slice
              }
              livenessExtensions++
              waitResult = await waitForCompletion.handler(context, {
                timeoutMs: Math.min(attemptWaitCapMs, waitBudgetMs),
              })
              loopAbort = loopAbort ?? this.config.loopGuards?.consumeAbortSignal(context.sessionKey)
              while (
                !loopAbort
                && !waitResult.success
                && waitResult.data?.sessionActive === true
                && livenessExtensions < maxExtensions
              ) {
                let nextBudgetMs = effectiveGlobalTimeoutMs - (Date.now() - globalStartTime)
                if (nextBudgetMs <= 15_000) {
                  const slice = extensionSliceMs()
                  effectiveGlobalTimeoutMs = (Date.now() - globalStartTime) + slice
                  nextBudgetMs = slice
                }
                livenessExtensions++
                waitResult = await waitForCompletion.handler(context, {
                  timeoutMs: Math.min(attemptWaitCapMs, nextBudgetMs),
                })
                loopAbort = loopAbort ?? this.config.loopGuards?.consumeAbortSignal(context.sessionKey)
              }
            }
          } catch {
            // Sonda indisponível: segue o tratamento abaixo.
          }
        }

        if (loopAbort) {
          context.logger?.warn('[WorkerLauncher] Run interrompido pelo guardrail anti-releitura', {
            sessionKey: context.sessionKey,
            motivo: loopAbort.reason,
            contagem: loopAbort.count,
            alvo: loopAbort.path ?? loopAbort.fingerprint,
          })
          return {
            success: false,
            error: loopAbort.message,
            attempts,
            loopAbort,
            ...(model ? { model } : {}),
          }
        }

        if (!waitResult.success) {
          // Monitor / Pós-deploy: sessão segue ativa após todas as extensões —
          // não registrar falha de modelo nem abrir nova sessão com outro modelo.
          if (waitResult.data?.sessionActive === true && !this.config.handoffSessionOnTimeout) {
            lastError = waitResult.error ?? 'Timeout aguardando conclusão do run (sessão ainda ativa após extensões)'
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
            break
          }
          // Regra Alexandre 2026-12-22: se foi interrompida → pedir
          // continuação. A sonda final provou que não há run ativo e não há
          // resposta: o modelo NÃO é o culpado — pede-se continuação na MESMA
          // sessão (tentativa estornada), mesmo mecanismo do nudge 4.5, sem
          // promover a cadeia de modelos antes do orçamento de nudges acabar.
          if (
            waitResult.data?.sessionInterrupted === true
            && context.sessionId
            && noAnswerNudges < (this.config.maxNoAnswerNudges ?? 2)
          ) {
            noAnswerNudges++
            lastError = waitResult.error ?? 'Timeout com sessão interrompida sem resposta'
            context.logger?.warn('Timeout com sessão interrompida; pedindo continuação na mesma sessão (sem consumir tentativa)', {
              attempts,
              noAnswerNudges,
              sessionKey: context.sessionKey,
            })
            const interruptSignature = classifyFailureSignature({
              text: typeof waitResult.data?.lastRunError === 'string' ? waitResult.data.lastRunError : waitResult.error,
              finishReason: typeof waitResult.data?.finishReason === 'string' ? waitResult.data.finishReason : undefined,
            })
            if (effectiveGlobalTimeoutMs - (Date.now() - globalStartTime) <= 15_000) {
              effectiveGlobalTimeoutMs = (Date.now() - globalStartTime) + extensionSliceMs()
            }
            continuationPrompt = buildContinuationPrompt(taskDescription, context, isBudgetFailureSignature(interruptSignature) ? interruptSignature : undefined)
            reusableSessionModel = model
            attempts--
            continue
          }
          if (this.config.handoffSessionOnTimeout && /timeout aguardando conclusão/i.test(waitResult.error ?? '')) {
            context.logger?.warn('Sessão DEV ainda ativa; transferindo acompanhamento ao reconciliador', {
              sessionId: context.sessionId,
              timeoutMs: Math.min(attemptWaitCapMs, remainingMs),
            })
            return {
              success: false,
              sessionHandedOff: true,
              error: waitResult.error ?? 'Timeout aguardando conclusão do run',
              attempts,
              ...(model ? { model } : {}),
            }
          }
          context.logger?.error('Timeout ou erro ao aguardar', { error: waitResult.error })
          lastError = waitResult.error ?? 'Falha aguardando o programador'
          // Parede de orçamento no erro do run (ex.: 'request timed out' do
          // Gateway, compactação não recuperada): a sessão preserva contexto e
          // worktree, e o modelo NÃO é o culpado — não registra falha de modelo
          // (sem cooldown) e transfere o acompanhamento ao reconciliador (DEV)
          // ou pede continuação na MESMA sessão (Monitor/Pós-deploy).
          const waitFailureSignature = classifyFailureSignature({ text: waitResult.error })
          // task-p2-1439 desvios 2+3: takeover/lane-busy auto-infligida é parede
          // PRÓPRIA da lane — tratada ANTES de qualquer parede genérica de
          // `isBudgetFailureSignature` (que agora também inclui
          // `run_interrupted_with_partial_output`). Sem esta precedência o sinal
          // dedicado `laneBusySelfInflicted` (contrato do consumidor level-triggered,
          // regressão do bloqueio 5373) ficaria inalcançável em TODOS os kinds.
          // Estende-se a DEV e Monitor; segue o bloco abaixo.
          if (isLaneBusySelfInflictedError(waitResult.error)) {
            const takeoverSig = classifyFailureSignature({ text: lastError })
            if (context.onFailureSignaturePersist && context.sessionKey != null) {
              try {
                await Promise.resolve(context.onFailureSignaturePersist({
                  sessionId: context.sessionId,
                  sessionKey: context.sessionKey,
                  agentId: context.agentId,
                  branch: 'handoff',
                  signature: TAKEOVER_SIGNATURE,
                  reason: `takeover/lane-busy no run (${failureSignatureLabel(takeoverSig)})`,
                }))
              } catch { /* melhor esforço: persistência de assinatura nunca altera a execução */ }
            }
            attempts--
            // task-p2-1439 desvio 6(b): takeover ⇒ HANDOFF ao reconciliador quando
            // há sessão viva e o launcher suporta handoff (DEV/Monitor); o
            // consumidor libera posse local e o DevelopmentSessionRecovery
            // Reconciler assume a retomada. Nos demais casos devolve o sinal
            // dedicado `laneBusySelfInflicted` (consumidor adia level-triggered).
            const handedOff = Boolean(context.sessionId && this.config.handoffSessionOnTimeout)
            context.logger?.warn('[WorkerLauncher] Run pós-injeção falhou por lane ocupada/takeover; sem consumo de tentativa nem falha de modelo', {
              attempts,
              sessionId: context.sessionId ?? null,
              kind: context.sessionKind ?? 'dev/monitor',
              signature: TAKEOVER_SIGNATURE,
              handedOff,
              error: String(lastError).slice(0, 200),
            })
            return {
              success: false,
              ...(handedOff ? { sessionHandedOff: true } : {}),
              attempts,
              error: lastError,
              ...(model ? { model } : {}),
              laneBusySelfInflicted: { error: lastError },
              ...(failures.length > 0 ? { failures } : {}),
            }
          }
          // task-p2-1439 desvio 6(c): interrupção SEM erro comprovado de provedor
          // (whitelist invertida `isRecoverableRunInterruptionError`) em QUALQUER
          // kind ⇒ continuação na MESMA sessão (caminho budget_resume, tentativa
          // estornada) antes de escalar modelo. Só vale para a assinatura de
          // parede/interrupção `run_interrupted_with_partial_output` (NÃO captura
          // paredes de orçamento já tratadas — timeout/compaction/length têm ramo
          // próprio com handoff) e quando há sessão viva.
          if (
            waitFailureSignature === RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT
            && isRecoverableRunInterruptionError(waitResult.error)
            && context.sessionId
            && budgetRecoveries < (this.config.maxBudgetRecoveries ?? 2)
          ) {
            budgetRecoveries++
            context.logger?.warn('[WorkerLauncher] Interrupção sem erro de provedor; continuação na MESMA sessão antes de escalar modelo', {
              attempts,
              sessionId: context.sessionId,
              signature: waitFailureSignature,
              kind: context.sessionKind ?? 'dev/monitor',
              budgetRecoveries,
              maxBudgetRecoveries: this.config.maxBudgetRecoveries ?? 2,
            })
            if (context.onFailureSignaturePersist && context.sessionKey != null) {
              try {
                await Promise.resolve(context.onFailureSignaturePersist({
                  sessionId: context.sessionId,
                  sessionKey: context.sessionKey,
                  agentId: context.agentId,
                  branch: 'continuation',
                  signature: RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT,
                  reason: `continuação na mesma sessão (${failureSignatureLabel(waitFailureSignature)})`,
                }))
              } catch { /* melhor esforço: persistência de assinatura nunca altera a execução */ }
            }
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: `Interrupção recuperável (${failureSignatureLabel(waitFailureSignature)}): ${lastError}` })
            if (effectiveGlobalTimeoutMs - (Date.now() - globalStartTime) <= 15_000) {
              effectiveGlobalTimeoutMs = (Date.now() - globalStartTime) + extensionSliceMs()
            }
            continuationPrompt = buildContinuationPrompt(taskDescription, context, waitFailureSignature)
            reusableSessionModel = model
            attempts--
            continue
          }
          if (
            this.config.handoffSessionOnTimeout
            && isBudgetFailureSignature(waitFailureSignature)
            && context.sessionId
          ) {
            context.logger?.warn('Falha de orçamento de execução no run DEV; transferindo retomada ao reconciliador (sem promover modelo)', {
              sessionId: context.sessionId,
              signature: waitFailureSignature,
            })
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: `Falha de orçamento (${failureSignatureLabel(waitFailureSignature)}): ${lastError}` })
            return {
              success: false,
              sessionHandedOff: true,
              error: lastError,
              attempts,
              ...(model ? { model } : {}),
            }
          }
          if (
            !this.config.handoffSessionOnTimeout
            && isBudgetFailureSignature(waitFailureSignature)
            && context.sessionId
            && budgetRecoveries < (this.config.maxBudgetRecoveries ?? 2)
          ) {
            budgetRecoveries++
            context.logger?.warn('Falha de orçamento/timeout sem handoff; pedindo continuação na mesma sessão (sem promover modelo)', {
              sessionId: context.sessionId,
              signature: waitFailureSignature,
              budgetRecoveries,
            })
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: `Falha de orçamento (${failureSignatureLabel(waitFailureSignature)}): ${lastError}` })
            if (effectiveGlobalTimeoutMs - (Date.now() - globalStartTime) <= 15_000) {
              effectiveGlobalTimeoutMs = (Date.now() - globalStartTime) + extensionSliceMs()
            }
            continuationPrompt = buildContinuationPrompt(taskDescription, context, waitFailureSignature)
            reusableSessionModel = model
            attempts--
            continue
          }
          failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
          await this.recordModelFailure(model, lastError, onModelFailure)
          context.generation++
          continue
        }

        const response = waitResult.data?.response ?? ''
        // Rastreia a última resposta não-vazia da sessão para o retorno de
        // esgotamento (evidência que não pode ser descartada por formato).
        lastResponseSeen = response
        if (response.trim()) lastNonEmptyResponse = response

        // 4.5. Parada sem resposta final (ex.: `timeout` recuperável do Gateway):
        // a sessão já contém o trabalho e o contexto. Pede-se conclusão na MESMA
        // sessão sem queimar tentativa da cadeia (incidente task-p2-1067). O nudge
        // é limitado para não laçar indefinidamente; excedido o teto, a tentativa
        // volta a ser consumida e a cadeia pode evoluir.
        if (!response.trim()) {
          if (noAnswerNudges >= (this.config.maxNoAnswerNudges ?? 2)) {
            lastError = 'A sessão encerrou sem resposta final após os pedidos de continuação'
            context.logger?.warn('Limite de nudges sem resposta atingido; consumindo tentativa', { attempts, noAnswerNudges })
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
            context.generation++
            continue
          }
          noAnswerNudges++
          context.logger?.warn('Sessão encerrou sem resposta final; pedindo conclusão na mesma sessão', { attempts, noAnswerNudges })
          lastError = 'A sessão encerrou sem resposta final'
          // Paredes sem resposta (ex.: timeout do Gateway registrado no
          // describe como `lastRunError`): ensinar a remediação no nudge.
          const noAnswerSignature = classifyFailureSignature({
            text: typeof waitResult.data?.lastRunError === 'string' ? waitResult.data.lastRunError : undefined,
            finishReason: typeof waitResult.data?.finishReason === 'string' ? waitResult.data.finishReason : undefined,
          })
          continuationPrompt = buildContinuationPrompt(taskDescription, context, isBudgetFailureSignature(noAnswerSignature) ? noAnswerSignature : undefined)
          reusableSessionModel = model
          attempts--
          continue
        }

        // 5. Parse da resposta (detecta ::DONE::)
        const parseResult = await parseReply.handler(context, { response })

        if (!parseResult.success) {
          context.logger?.error('Falha ao parsear resposta', { error: parseResult.error })
          lastError = parseResult.error ?? 'Falha ao interpretar resposta do programador'
          failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
          context.generation++
          continue
        }

        const hasDoneMarker = parseResult.data?.hasDoneMarker ?? false
        const noChangesNeeded = parseResult.data?.noChangesNeeded ?? false

        // 6. Verificação de realidade (se tiver ::DONE::)
        if (hasDoneMarker) {
          // Missão sem workspace (pós-deploy: PostDeployVerifier passa
          // worktreePath:'') — o gate de git/build não tem alvo: verifyGit
          // rodaria `git status --porcelain` com cwd:'' e queimaria a tentativa
          // ('fatal: not a git repository') mesmo com veredito válido (tarefa
          // 1284). Conclui sucesso sem verifyGit/hasCommittedDelivery/runBuild;
          // a revisão do analista é no-op sem callback injetado. Sessões COM
          // worktree (dev/analysis/monitor-resolução/baseline_fix) seguem o
          // fluxo histórico.
          if (!context.worktreePath?.trim()) {
            context.logger?.info('Missão sem workspace (pós-deploy): ::DONE:: conclui sem gate git/build', { attempts })
            return {
              success: true,
              response,
              hasChanges: false,
              buildPassed: true,
              attempts,
              ...(model ? { model } : {}),
            }
          }
          if (completionKind === 'external_operation' && !hasExternalOperationEvidence(response)) {
            lastError = 'external_operation exige evidência estruturada: informe “O que foi feito” e “Como verificar”.'
            // Incidente 2147 (tarefa 1276, 2026-12-12): o agente concluiu o
            // trabalho e emitiu ::DONE::, mas sem os rótulos literais — e o laço
            // queimava a tentativa e promovia modelo, quando o precedente 3675
            // (sessão recuperada) já re-brieFA na mesma sessão. Aqui o trabalho
            // está fresco no contexto: ensina o formato UNA VEZ na MESMA sessão
            // com a tentativa estornada (padrão parede-orçamento/rework-review);
            // descumprimento reiterado cai no comportamento histórico (queima e
            // escala com correctiveContext).
            if (externalEvidenceRebriefs < 1 && context.sessionId) {
              externalEvidenceRebriefs++
              context.logger?.warn('[WorkerLauncher] ::DONE:: de external_operation sem rótulos de evidência; re-brief corretivo na MESMA sessão (tentativa estornada)', {
                attempts,
                model,
              })
              failures.push({ attempt: attempts, ...(model ? { model } : {}), error: `${lastError} (re-brief único na mesma sessão)` })
              continuationPrompt = buildExternalEvidenceRebriefMessage()
              reusableSessionModel = model
              attempts--
              context.generation++
              continue
            }
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
            correctiveContext = lastError
            reusableSessionModel = model
            context.generation++
            continue
          }
          const verifyResult = await verifyGit.handler(context, {})

          if (!verifyResult.success) {
            context.logger?.error('Falha ao verificar git', { error: verifyResult.error })
            lastError = verifyResult.error ?? 'Falha ao verificar alterações Git'
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
            context.generation++
            continue
          }

          const hasChanges = (verifyResult.data?.hasChanges ?? false)
            || await hasCommittedDelivery(context)

          // Se não tem mudanças, verifica se o DEV informou explicitamente ::NO_CHANGES::
          if (!hasChanges) {
            // DEV informou que a tarefa não exigiu alterações de código — sucesso mesmo sem mudanças
            if (noChangesNeeded) {
              context.logger?.info('DEV informou ::NO_CHANGES:: — tarefa não exigiu alterações de código', { attempts })
              // D3: revisão também cobre entregas sem código (relatório).
              const noDiffReview = await runAnalystReviewPass({
                response, hasChanges: false, materialKind: 'relatorio', noChangesDeclared: true,
                verifyData: verifyResult.data, attempts, model,
              })
              if (noDiffReview === 'exhausted') return takeReviewExhaustedResult()
              if (noDiffReview === 'rejected') continue
              return { success: true, response, hasChanges: false, noChangesNeeded: true, buildPassed: true, attempts, ...(model ? { model } : {}), ...(reviewSummary ? { review: reviewSummary } : {}) }
            }
            if (allowNoChanges) {
              const noDiffReview = await runAnalystReviewPass({
                response, hasChanges: false, materialKind: 'relatorio', noChangesDeclared: true,
                verifyData: verifyResult.data, attempts, model,
              })
              if (noDiffReview === 'exhausted') return takeReviewExhaustedResult()
              if (noDiffReview === 'rejected') continue
              return { success: true, response, hasChanges: false, buildPassed: true, attempts, ...(model ? { model } : {}), ...(reviewSummary ? { review: reviewSummary } : {}) }
            }
            if (await isDeliveredCommittedBase(context, response, normalizePrompt(taskDescription))) {
              context.logger?.info('Base do worktree já é a entrega commitada desta subtarefa; ::DONE:: sem diff é válido', { attempts })
              const noDiffReview = await runAnalystReviewPass({
                response, hasChanges: false, materialKind: 'relatorio', noChangesDeclared: true,
                verifyData: verifyResult.data, attempts, model,
              })
              if (noDiffReview === 'exhausted') return takeReviewExhaustedResult()
              if (noDiffReview === 'rejected') continue
              return { success: true, response, hasChanges: false, noChangesNeeded: true, buildPassed: true, attempts, ...(model ? { model } : {}), ...(reviewSummary ? { review: reviewSummary } : {}) }
            }
            wrongCheckoutDiagnostic = await inspectMainRepository(context, normalizePrompt(taskDescription))
            // completion_kind NULL é legado. Só permite a conclusão sem diff
            // quando o checkout principal também está limpo e o DEV documenta
            // a validação na própria sessão (um único re-brief sem tentativa).
            if (allowLegacyNoCodeEvidence && !wrongCheckoutDiagnostic && await isMainRepositoryClean(context)) {
              if (!legacyEvidenceRebriefIssued) {
                legacyEvidenceRebriefIssued = true
                attempts--
                continuationPrompt = [
                  'A subtarefa legada não possui completion_kind e não houve alteração de código.',
                  'Relate agora, de forma objetiva, os comandos de validação executados e os respectivos resultados.',
                  'Não altere o código apenas para produzir diff. Inclua ::DONE:: ao final.',
                ].join('\n')
                reusableSessionModel = model
                continue
              }
              if (hasValidationEvidence(response)) {
                const noDiffReview = await runAnalystReviewPass({
                  response, hasChanges: false, materialKind: 'relatorio', noChangesDeclared: true,
                  verifyData: verifyResult.data, attempts, model,
                })
                if (noDiffReview === 'exhausted') return takeReviewExhaustedResult()
                if (noDiffReview === 'rejected') continue
                return {
                  success: true, response, hasChanges: false, noChangesNeeded: true, legacyNoCodeChange: true,
                  buildPassed: true, attempts, ...(model ? { model } : {}),
                  ...(reviewSummary ? { review: reviewSummary } : {}),
                }
              }
            }
            context.logger?.warn('Agente disse ::DONE:: mas não há mudanças no git')
            lastError = wrongCheckoutDiagnostic?.summary
              ?? 'O programador declarou conclusão, mas não alterou o worktree autorizado'
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
            if (wrongCheckoutDiagnostic) {
              // Bloqueio 5379: o diagnóstico de checkout errado NÃO pode suprimir o
              // ensino das portas sem-diff. Resíduos de sessão resolvedora no repo
              // principal ativavam o diagnóstico, a instrução dizia "mova alterações"
              // que não existem e a sessão jamais era ensinada sobre ::NO_CHANGES:: —
              // as 3 tentativas queimavam na mesma parede.
              correctiveContext = [
                `${lastError}`,
                `Mova ou refaça as alterações exclusivamente no worktree autorizado: ${context.worktreePath}. Não edite o checkout principal (${context.repoPath}).`,
                ...buildNoChangesInstruction(),
                `Entregas sem diff aceitas pelo gate: (a) relatório de validação + ::DONE:: ::NO_CHANGES::; (b) o HEAD do worktree autorizado (${context.worktreePath}) já contém a entrega desta subtarefa commitada (na base ou na própria branch — aponte o commit); (c) subtarefa legada sem completion_kind: validação documentada nesta sessão com o repositório principal limpo.`,
              ].join('\n')
            } else {
              // Re-orientação corretiva (incidente 1718, 2026-12-03): conclusão sem
              // diff pode ser legítima e o DEV pode nunca ter recebido o ensino do
              // marcador. Em vez de apenas repetir "não alterou o worktree" (ou
              // seguir sem contexto algum), explica o ::NO_CHANGES:: e as portas de
              // evidência do gate: marcador, base já entregue e evidência legacy.
              correctiveContext = [
                `${lastError}.`,
                ...buildNoChangesInstruction(),
                `Entregas sem diff aceitas pelo gate: (a) relatório de validação + ::DONE:: ::NO_CHANGES::; (b) o HEAD do worktree autorizado (${context.worktreePath}) já contém a entrega desta subtarefa commitada (na base ou na própria branch — aponte o commit); (c) subtarefa legada sem completion_kind: validação documentada nesta sessão com o repositório principal limpo.`,
              ].join('\n')
              // O re-brief só é útil à sessão que executou a validação; uma sessão
              // nova repetiria o trabalho e o mesmo mal-entendido.
              reusableSessionModel = model
            }
            context.generation++
            continue
          }

          // 7. Rodar build + testes
          const buildResult = runDifferentialGate
            ? await runDifferentialGate(context, attempts === 1 ? 'post_dev' : 'rework')
            : await runBuild.handler(context, { buildCommand: context.buildCommand, testCommand: context.testCommand })

          const buildPassed = buildResult.success

          if (!buildPassed) {
            // Bloqueio 5489 / subtarefa 2760: falha de AMBIENTE persistente no
            // gate (marcada pelo run_build após preparo sob demanda + UMA
            // re-tentativa). Não é capacidade do modelo nem erro de código do
            // DEV: estorna a tentativa (precedente transientCreateFailure),
            // NÃO registra falha de modelo/cooldown, NÃO avança generation nem
            // promove candidato — devolve a flag ao consumidor, que bloqueia
            // com recomendação específica.
            if ('data' in buildResult && buildResult.data?.environmentFailure === true) {
              attempts--
              lastError = buildResult.error ?? 'Falha de ambiente no worktree'
              context.logger?.warn('[WorkerLauncher] Gate falhou por ambiente do worktree; encerrando sem queimar tentativa nem promover modelo', {
                model: model ?? null,
                attempts,
                error: lastError.slice(0, 200),
              })
              return {
                success: false,
                attempts,
                error: lastError,
                hasChanges,
                buildPassed: false,
                environmentGateFailure: true,
                ...(model ? { model } : {}),
                ...(failures.length > 0 ? { failures } : {}),
                ...(context.baselineRunId ? { baselineRunId: context.baselineRunId } : {}),
                ...('runId' in buildResult && buildResult.runId ? { postDevRunId: buildResult.runId as number } : {}),
              }
            }
            context.logger?.warn('Build falhou', { error: buildResult.error })
            lastError = buildResult.error ?? 'Build ou testes falharam'
            correctiveContext = lastError
            reusableSessionModel = model
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
            if ('retryableByDeveloper' in buildResult && buildResult.retryableByDeveloper === false) {
              return {
                success: false, error: lastError, attempts, hasChanges, buildPassed: false,
                ...(model ? { model } : {}), failures,
                ...(context.baselineRunId ? { baselineRunId: context.baselineRunId } : {}),
                ...('runId' in buildResult && buildResult.runId ? { postDevRunId: buildResult.runId } : {}),
              }
            }
            context.generation++
            // Continua para próxima tentativa (agente pode corrigir)
            continue
          }

          // 7.5. REVISÃO DO ANALISTA (T7) — único ponto em que a sessão DEV ainda
          // está viva para receber feedback sem recriar contexto. A decisão usa o
          // mesmo helper compartilhado pelas saídas sem diff do while (D3) — não
          // há segundo bloco de revisão. Sem o callback, nada aqui executa:
          // comportamento byte-idêntico ao fluxo anterior.
          const reviewPass = await runAnalystReviewPass({
            response,
            hasChanges,
            materialKind: 'diff',
            noChangesDeclared: noChangesNeeded,
            verifyData: verifyResult.data,
            attempts,
            model,
          })
          if (reviewPass === 'exhausted') return takeReviewExhaustedResult()
          if (reviewPass === 'rejected') continue

          // Sucesso!
          context.logger?.info('Tarefa executada com sucesso', { attempts })
          return {
            success: true,
            response,
            hasChanges,
            buildPassed,
            attempts,
            ...(model ? { model } : {}),
            ...(failures.length > 0 ? { failures } : {}),
            ...(context.baselineRunId ? { baselineRunId: context.baselineRunId } : {}),
            ...('runId' in buildResult && buildResult.runId ? { postDevRunId: buildResult.runId } : {}),
            ...('preExistingFailureCount' in buildResult && buildResult.preExistingFailureCount ? { preExistingFailureCount: buildResult.preExistingFailureCount } : {}),
            ...('resolvedFailureCount' in buildResult && buildResult.resolvedFailureCount ? { resolvedFailureCount: buildResult.resolvedFailureCount } : {}),
            ...(reviewSummary ? { review: reviewSummary } : {}),
          }
        } else {
          // A sessão já contém o trabalho e o contexto. Nunca abrir outro DEV
          // apenas porque ele encerrou sem cumprir o protocolo de conclusão.
          // A próxima tentativa envia um pedido explícito à mesma sessão.
          //
          // Paredes de orçamento (subtarefa 2134, 2026-12-12): quando a
          // resposta é o aviso de compactação não recuperada, o run parou em
          // `stop=length` ou o texto denuncia timeout do Gateway, promover de
          // modelo é inócuo — a parede é de contexto/saída/tempo, não de
          // qualidade do agente. Pede-se continuação na MESMA sessão (com a
          // remediação ensinada), estourando o orçamento de retomadas antes de
          // voltar a consumir a cadeia.
          const budgetSignature = classifyFailureSignature({
            text: response,
            finishReason: typeof waitResult.data?.finishReason === 'string' ? waitResult.data.finishReason : undefined,
          })
          if (isBudgetFailureSignature(budgetSignature) && budgetRecoveries < (this.config.maxBudgetRecoveries ?? 2)) {
            budgetRecoveries++
            lastError = `Parede de orçamento de execução (${failureSignatureLabel(budgetSignature)}); continuação pedida na mesma sessão`
            context.logger?.warn('Run DEV parou por parede de orçamento; pedindo continuação na mesma sessão (tentativa não consumida)', {
              attempts,
              signature: budgetSignature,
              budgetRecoveries,
              maxBudgetRecoveries: this.config.maxBudgetRecoveries ?? 2,
            })
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
            continuationPrompt = buildContinuationPrompt(taskDescription, context, budgetSignature)
            reusableSessionModel = model
            attempts--
            continue
          }
          // Re-brief ÚNICO de formato na MESMA sessão (tarefa 1284, caminho
          // monitor; precedente 7510a9b9/3675): violação de formato não é
          // falha de capacidade — com MOTOR_POSTDEPLOY_MAX_ATTEMPTS=1 o nudge
          // histórico nunca disparava. Contador PRÓPRIO limita a UMA continuação
          // com a tentativa estornada (attempts--, sem cooldown/promoção de
          // modelo); descumprimento reiterado cai no comportamento histórico
          // (consome tentativa, promotora pela cadeia).
          if (context.sessionKind === 'monitor' && monitorFormatRebriefs < 1 && context.sessionId) {
            monitorFormatRebriefs++
            context.logger?.warn('[WorkerLauncher] Monitor encerrou sem ::DONE::; re-brief de formato na MESMA sessão (tentativa estornada)', {
              attempts,
              model,
            })
            failures.push({ attempt: attempts, ...(model ? { model } : {}), error: `${lastError} (re-brief de formato na mesma sessão)` })
            continuationPrompt = buildContinuationPrompt(taskDescription, context)
            reusableSessionModel = model
            attempts--
            context.generation++
            continue
          }
          context.logger?.info('Agente encerrou sem ::DONE::; solicitando conclusão na mesma sessão', { attempts })
          lastError = 'O programador encerrou sem o marcador ::DONE::'
          failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
          continuationPrompt = buildContinuationPrompt(taskDescription, context)
          reusableSessionModel = model
          context.generation++
          continue
        }
      } catch (error: unknown) {
        lastError = error instanceof Error ? error.message : String(error)
        failures.push({ attempt: attempts, ...(model ? { model } : {}), error: lastError })
        context.logger?.error('Erro inesperado', { error: lastError, attempts })
        await this.recordModelFailure(model, lastError, onModelFailure)
        context.generation++
      }
    }

    // Esgotou tentativas
    context.logger?.error('Esgotado número máximo de tentativas', { maxAttempts: maximumAttempts })
    await this.routeExhaustedFailure(context, lastError, attempts, maximumAttempts, wrongCheckoutDiagnostic)
    return {
      success: false,
      error: `Esgotado número máximo de tentativas (${maximumAttempts}): ${lastError}`,
      attempts,
      ...(lastModel ? { model: lastModel } : {}),
      failures,
      ...(wrongCheckoutDiagnostic ? { wrongCheckoutDiagnostic } : {}),
      // Evidência preservada: a última resposta não-vazia da sessão (mesmo sem
      // ::DONE::) COEXISTE com error/failures — o consumidor (ex. PostDeployVerifier)
      // pode extrair dela o 'VEREDITO:' parseável antes de concluir INCONCLUSIVO.
      // Só quando houve resposta (não inventa `response` para run sem nenhuma).
      ...(lastResponseSeen !== null && lastNonEmptyResponse.trim() ? { response: lastNonEmptyResponse } : {}),
    }
  }

  /**
   * Finaliza uma execução cuja sessão sobreviveu ao restart do Motor.
   * Não cria sessão nem reenvia o briefing: valida exatamente a resposta já
   * produzida pelo Console e executa os mesmos gates do fluxo normal. Antes de
   * bloquear por "conclusão sem diff", emite exatamente um re-brief corretivo
   * na MESMA sessão, ensinando o marcador ::NO_CHANGES:: e os caminhos de
   * evidência aceitos (espelha o correctiveContext do laço principal —
   * incidente 1718, 2026-12-03). O mesmo re-brief único se aplica quando a
   * resposta de uma external_operation chega sem os rótulos de evidência
   * estruturada (incidente 3675, 2026-12-08): os rótulos são ensináveis, e
   * terminava-se o run na primeira tentativa descartando trabalho já feito.
   */
  async recoverCompletedTask(
    context: PrimitiveContext,
    response: string,
    runDifferentialGate?: (context: PrimitiveContext, phase: 'post_dev' | 'rework') => Promise<DifferentialGateResult>,
    allowNoChanges = false,
    scopeEvidence: string[] = [],
    allowLegacyNoCodeEvidence = false,
    completionKind: string | null = null,
  ): Promise<WorkerResult> {
    let parseResult = await parseReply.handler(context, { response })
    if (!parseResult.success || !parseResult.data?.hasDoneMarker) {
      return {
        success: false,
        error: parseResult.error ?? 'A sessão recuperada terminou sem o marcador ::DONE::',
        attempts: 1,
        ...(context.model ? { model: context.model } : {}),
      }
    }
    if (completionKind === 'external_operation' && !hasExternalOperationEvidence(response)) {
      // Incidente 3675 (2026-12-08): o laço principal re-briefa e tenta de novo quando a
      // evidência estruturada falta (correctiveContext); o caminho de recuperação era de
      // tentativa única e bloqueava sem jamais reorientar o DEV — colisão sistêmica quando
      // a própria subtarefa re-deploya a stack e reinicia o Motor no meio do run. Espelha
      // o re-brief corretivo único do ::NO_CHANGES:: (incidente 1718, 2026-12-03).
      const evidenceError = 'external_operation exige evidência estruturada: informe “O que foi feito” e “Como verificar”.'
      const rebriefedResponse = context.sessionId
        ? await this.rebriefRecoveredSessionForExternalEvidence(context)
        : null
      if (!rebriefedResponse) {
        return {
          success: false,
          error: evidenceError,
          attempts: 1,
          ...(context.model ? { model: context.model } : {}),
        }
      }
      const reparsed = await parseReply.handler(context, { response: rebriefedResponse })
      if (!reparsed.success || !reparsed.data?.hasDoneMarker) {
        context.logger?.warn('Sessão recuperada respondeu ao re-brief de evidência sem ::DONE::', { sessionId: context.sessionId })
        return {
          success: false,
          error: reparsed.error ?? evidenceError,
          attempts: 1,
          ...(context.model ? { model: context.model } : {}),
        }
      }
      context.logger?.info('Sessão recuperada acresceu evidência estruturada após re-brief corretivo', { sessionId: context.sessionId, attempts: 1 })
      response = rebriefedResponse
      parseResult = reparsed
    }
    const noChangesNeeded = parseResult.data?.noChangesNeeded ?? false

    const verifyResult = await verifyGit.handler(context, {})
    if (!verifyResult.success) {
      return {
        success: false,
        error: verifyResult.error ?? 'Falha ao verificar alterações Git da sessão recuperada',
        attempts: 1,
        ...(context.model ? { model: context.model } : {}),
      }
    }
    const hasChanges = (verifyResult.data?.hasChanges ?? false)
      || await hasCommittedDelivery(context)

    // DEV informou ::NO_CHANGES:: — tarefa não exigiu alterações de código
    if (!hasChanges && noChangesNeeded) {
      return { success: true, response, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true, ...(context.model ? { model: context.model } : {}) }
    }
    if (!hasChanges && !allowNoChanges) {
      if (await isDeliveredCommittedBase(context, response, { header: '', context: null, scopeEvidence })) {
        return { success: true, response, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true, ...(context.model ? { model: context.model } : {}) }
      }
      const wrongCheckoutDiagnostic = await inspectMainRepository(context, { header: '', context: null, scopeEvidence })
      if (allowLegacyNoCodeEvidence && !wrongCheckoutDiagnostic && await isMainRepositoryClean(context) && hasValidationEvidence(response)) {
        return {
          success: true, response, attempts: 1, hasChanges: false, noChangesNeeded: true, legacyNoCodeChange: true,
          buildPassed: true, ...(context.model ? { model: context.model } : {}),
        }
      }
      const blockError = wrongCheckoutDiagnostic?.summary
        ?? 'A sessão recuperada declarou conclusão, mas não alterou o worktree autorizado'
      // Re-brief corretivo único (incidente 1718, 2026-12-03): o caminho de
      // sessão recuperada era de tentativa única e bloqueava sem jamais
      // re-orientar o DEV — que podia não ter recebido o ensino do marcador
      // ::NO_CHANGES::. Antes do bloqueio, pergunta-se UMA vez à MESMA sessão
      // (nunca se cria outra). Sessão inativa/erro de envio mantém o bloqueio
      // simples; diagnóstico de checkout errado já tem orientação própria e
      // não se re-briefa.
      if (!wrongCheckoutDiagnostic && context.sessionId) {
        const rebriefedResponse = await this.rebriefRecoveredSessionForNoChanges(context, blockError)
        if (rebriefedResponse) {
          context.logger?.info('Sessão recuperada concluiu com ::NO_CHANGES:: após re-brief corretivo', {
            sessionId: context.sessionId,
            attempts: 1,
          })
          return {
            success: true, response: rebriefedResponse, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true,
            ...(context.model ? { model: context.model } : {}),
          }
        }
      }
      return {
        success: false,
        error: blockError,
        attempts: 1,
        hasChanges: false,
        ...(wrongCheckoutDiagnostic ? { wrongCheckoutDiagnostic } : {}),
        ...(context.model ? { model: context.model } : {}),
      }
    }
    if (!hasChanges && allowNoChanges) {
      return { success: true, response, attempts: 1, hasChanges: false, buildPassed: true, ...(context.model ? { model: context.model } : {}) }
    }

    const gate = runDifferentialGate
      ? await runDifferentialGate(context, 'post_dev')
      : await runBuild.handler(context, { buildCommand: context.buildCommand, testCommand: context.testCommand })
    if (!gate.success) {
      // Bloqueio 5489 / subtarefa 2760 (irmão do laço principal): na sessão
      // recuperada a falha ambiental persistente também NÃO vira falha de
      // código/capacidade — flag ao consumidor para bloqueio com recomendação.
      if ('data' in gate && gate.data?.environmentFailure === true) {
        return {
          success: false,
          error: gate.error ?? 'Falha de ambiente no worktree após recuperação da sessão',
          attempts: 1,
          hasChanges,
          buildPassed: false,
          environmentGateFailure: true,
          ...(context.model ? { model: context.model } : {}),
          ...('runId' in gate && gate.runId ? { postDevRunId: gate.runId as number } : {}),
        }
      }
      return {
        success: false,
        error: gate.error ?? 'Build ou testes falharam após recuperação da sessão',
        attempts: 1,
        hasChanges,
        buildPassed: false,
        ...(context.model ? { model: context.model } : {}),
        ...('runId' in gate && gate.runId ? { postDevRunId: gate.runId } : {}),
      }
    }
    return {
      success: true,
      response,
      attempts: 1,
      hasChanges,
      buildPassed: true,
      ...(context.model ? { model: context.model } : {}),
      ...(context.baselineRunId ? { baselineRunId: context.baselineRunId } : {}),
      ...('runId' in gate && gate.runId ? { postDevRunId: gate.runId } : {}),
      ...('preExistingFailureCount' in gate && gate.preExistingFailureCount ? { preExistingFailureCount: gate.preExistingFailureCount } : {}),
      ...('resolvedFailureCount' in gate && gate.resolvedFailureCount ? { resolvedFailureCount: gate.resolvedFailureCount } : {}),
    }
  }

  /**
   * Re-brief corretivo único na sessão recuperada (sem loop, sem sessão nova).
   * Espelha o correctiveContext do laço principal de executeTask: explica o
   * marcador ::NO_CHANGES:: (regex /::NO_CHANGES::/i em parseReply), exige o
   * relatório de validação por extenso e lista os caminhos de evidência
   * aceitos pelo gate. Re-parseia e re-verifica o git com a nova resposta.
   * Retorna a nova resposta somente quando ela conclui com ::DONE::
   * ::NO_CHANGES:: e o worktree continua sem alterações; qualquer outro
   * resultado (envio falho, timeout, sessão morta, resposta sem marcador,
   * erro de parse/git) devolve null e o chamador mantém o bloqueio original.
   */
  private async rebriefRecoveredSessionForNoChanges(
    context: PrimitiveContext,
    blockError: string,
  ): Promise<string | null> {
    const failed = (motivo: string, extra?: Record<string, unknown>): null => {
      context.logger?.warn('Re-brief corretivo da sessão recuperada não concluiu; mantendo bloqueio original', {
        sessionId: context.sessionId,
        motivo,
        ...extra,
      })
      return null
    }
    try {
      const message = [
        `${blockError}.`,
        ...buildNoChangesInstruction(),
        `Entregas sem diff aceitas pelo gate: (a) relatório de validação por extenso + ::DONE:: ::NO_CHANGES::; (b) o HEAD do worktree autorizado (${context.worktreePath}) já contém a entrega desta subtarefa commitada (na base ou na própria branch — aponte o commit).`,
        'Esta é uma reorientação corretiva única nesta sessão. Não repita o trabalho nem altere código apenas para produzir diff: se não havia alteração legítima a fazer, responda agora com o relatório de validação (comandos e resultados) e finalize com ::DONE:: ::NO_CHANGES:: na última linha.',
      ].join('\n')
      const sendResult = await sendMessage.handler(context, { message })
      if (!sendResult.success) return failed('envio', { error: sendResult.error })
      const waitResult = await waitForCompletion.handler(context, { timeoutMs: this.config.timeoutMs })
      if (!waitResult.success) return failed('aguardar', { error: waitResult.error })
      const newResponse = waitResult.data?.response ?? ''
      if (!newResponse.trim()) return failed('resposta vazia')
      const parseResult = await parseReply.handler(context, { response: newResponse })
      if (!parseResult.success) return failed('parse', { error: parseResult.error })
      if (!parseResult.data?.hasDoneMarker || !parseResult.data?.noChangesNeeded) return failed('resposta sem ::NO_CHANGES::')
      const verifyResult = await verifyGit.handler(context, {})
      if (!verifyResult.success) return failed('git', { error: verifyResult.error })
      const hasNewChanges = (verifyResult.data?.hasChanges ?? false) || await hasCommittedDelivery(context)
      if (hasNewChanges) return failed('worktree passou a ter alterações após o re-brief')
      return newResponse
    } catch (error: unknown) {
      return failed('exceção', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Re-brief corretivo único de evidência na sessão recuperada (incidente 3675,
   * 2026-12-08): ensina o contrato do rotulo "O que foi feito" / "Como verificar"
   * exatamente como o correctiveContext do laço principal faz, e aceita apenas uma
   * resposta não vazia que passe em hasExternalOperationEvidence. Não re-executa
   * trabalho nem cria sessão. Qualquer outro resultado (envio falho, timeout,
   * sessão morta, resposta sem rótulos) devolve null e o chamador mantém o
   * bloqueio original.
   */
  private async rebriefRecoveredSessionForExternalEvidence(
    context: PrimitiveContext,
  ): Promise<string | null> {
    const failed = (motivo: string, extra?: Record<string, unknown>): null => {
      context.logger?.warn('Re-brief de evidência external_operation não concluiu na sessão recuperada; mantendo bloqueio original', {
        sessionId: context.sessionId,
        motivo,
        ...extra,
      })
      return null
    }
    try {
      const message = buildExternalEvidenceRebriefMessage()
      const sendResult = await sendMessage.handler(context, { message })
      if (!sendResult.success) return failed('envio', { error: sendResult.error })
      const waitResult = await waitForCompletion.handler(context, { timeoutMs: this.config.timeoutMs })
      if (!waitResult.success) return failed('aguardar', { error: waitResult.error })
      const newResponse = waitResult.data?.response ?? ''
      if (!newResponse.trim()) return failed('resposta vazia')
      if (!hasExternalOperationEvidence(newResponse)) return failed('resposta sem rótulos de evidência')
      return newResponse
    } catch (error: unknown) {
      return failed('exceção', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  private async routeExhaustedFailure(
    context: PrimitiveContext,
    errorMessage: string,
    attempts: number,
    maxAttempts: number,
    wrongCheckoutDiagnostic?: WrongCheckoutDiagnostic,
  ): Promise<void> {
    const handler = this.config.governedFailureHandler
    if (handler) {
      try {
        await handler.handleFailure('worker_exhausted', {
          taskId: context.taskId,
          subtaskId: context.subtaskId ?? null,
          executionId: context.executionId,
          generation: context.generation,
          repoPath: context.repoPath,
          model: context.model,
          metadata: {
            attempts,
            maxAttempts,
            phase: attempts > 1 ? 'rework' : 'worker',
            wrongCheckout: wrongCheckoutDiagnostic,
          },
        }, {
          code: wrongCheckoutDiagnostic?.kind === 'main_repo_related_changes' ? 'INVALID_DELIVERY_WRONG_CHECKOUT' : 'WORKER_EXHAUSTED',
          message: errorMessage,
          actionResult: JSON.stringify({ attempts, maxAttempts, wrongCheckout: wrongCheckoutDiagnostic }),
        })
      } catch (error) {
        // O roteamento governado é best-effort; o resultado de falha do worker
        // continua sendo devolvido ao consumidor para preservar a paridade.
        context.logger?.warn('Falha ao rotear esgotamento do worker pelo catálogo', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // GF14 §8.1.5 — hook 100% isolado: roda depois do roteamento governado,
    // nunca lança, nunca altera o resultado de falha do worker. Sem injeção
    // (default) nenhum custo além da checagem de presença.
    const hook = this.config.onFeatureFixExhausted
    if (!hook) return
    try {
      await hook({ context, errorMessage })
    } catch (error) {
      context.logger?.warn('feature_fix_exhausted_hook_failed', {
        taskId: context.taskId,
        subtaskId: context.subtaskId ?? null,
        executionId: context.executionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async recordModelFailure(
    model: string | undefined,
    error: string,
    callback: ((model: string, error: string) => Promise<void>) | undefined,
  ): Promise<void> {
    if (!model || !callback) return
    // task-p2-1439 desvio 7: cooldown SOMENTE para falha COMPROVADA de provedor/
    // modelo — fonte única `hasProvenProviderFailureEvidence` (failureSignature.ts).
    // A regex local antiga entrava em cooldown para SESSION_FAILED genérico (o
    // fallback sintético do ConsoleHttpApi não é prova), takeover/lane-busy e
    // termos soltos como 'indisponível' sem marcador de modelo/provedor.
    if (!hasProvenProviderFailureEvidence(error)) {
      console.debug('[WorkerLauncher] recordModelFailure suprimido: sem evidência comprovada de falha de provedor/modelo', { model })
      return
    }
    try {
      await callback(model, error)
    } catch (callbackError) {
      // A telemetria/cooldown não pode impedir o failover para o próximo modelo.
      // O erro continua visível no logger da execução.
      const reason = callbackError instanceof Error ? callbackError.message : String(callbackError)
      console.warn('Falha ao registrar cooldown do modelo', { model, error: reason })
    }
  }
}

interface EvidenceLabelLine {
  index: number
  kind: 'what' | 'how'
  rest: string
}

/**
 * Localiza as linhas-rótulo da evidência. O rótulo deve abrir a linha (com
 * tolerância a decorações Markdown usadas pelos programadores: cabeçalhos
 * "## O que foi feito", negrito "**O que foi feito:**", parênteses/apêndices
 * antes dos dois-pontos, ou título sem dois-pontos com conteúdo nas linhas
 * seguintes — incidente b3617). Texto inline após os dois-pontos vai em `rest`.
 */
function findEvidenceLabelLines(response: string): EvidenceLabelLine[] {
  const found: EvidenceLabelLine[] = []
  const lines = response.split(/\r?\n/)
  for (const [i, line] of lines.entries()) {
    const m = line.match(
      /^\s*(?:[-*>+]\s+|\d+[.)]\s+)?(?:#{1,6}\s+)?(?:\*\*|__)?\s*(O que foi feito|What was done|Como verificar|How to verify)\s*(?:\*\*|__)?\s*(?:\([^)]*\))?[^:]{0,40}?(?::[ \t]*(.*))?$/i,
    )
    if (!m) continue
    const kind = /^(?:o que foi feito|what was done)$/i.test(m[1] ?? '') ? 'what' : 'how'
    found.push({ index: i, kind, rest: m[2] ?? '' })
  }
  return found
}

/**
 * external_operation não produz diff Git: a conclusão precisa deixar um fato
 * auditável e um caminho independente para conferi-lo. Os rótulos tornam a
 * evidência estruturada e evitam que ::DONE:: isolado seja aceito.
 *
 * O contrato é semântico — duas seções rotuladas ("O que foi feito" / "Como
 * verificar"), não vazias — e não o layout: a validação anterior exigia
 * "rótulo:" no início da linha e rejeitava evidência completa escrita em
 * Markdown ("## O que foi feito"), esgotando tentativas de subtarefas cujo
 * trabalho externo estava de fato feito (incidente b3617, task-p1-1177/1690).
 */
export function hasExternalOperationEvidence(response: string): boolean {
  const lines = response.split(/\r?\n/)
  const labels = findEvidenceLabelLines(response)
  const what = labels.find((label) => label.kind === 'what')
  const how = labels.find((label) => label.kind === 'how')
  if (!what || !how) return false
  const sectionContent = (label: EvidenceLabelLine): string => {
    const otherKind = label.kind === 'what' ? 'how' : 'what'
    const stop = labels.find((other) => other.kind === otherKind && other.index > label.index)
    const tail = lines.slice(label.index + 1, stop ? stop.index : undefined)
    return [label.rest, ...tail].join('\n').replace(/::DONE::/gi, '').trim()
  }
  return sectionContent(what).length > 0 && sectionContent(how).length > 0
}

/**
 * Pedido de continuação enviado à MESMA sessão DEV: o trabalho e o contexto já
 * estão lá; o agente só precisa concluir, validar e responder com ::DONE::.
 * Usado quando o run para sem resposta final ou sem o marcador de conclusão.
 * Inclui o ensino do ::NO_CHANGES:: (incidente 1718): se não havia alteração a
 * fazer, a conclusão válida é relatório por extenso + ::DONE:: ::NO_CHANGES::.
 */
export function buildContinuationPrompt(
  taskDescription: string | DevelopmentPrompt,
  context: PrimitiveContext,
  signature?: FailureSignature,
): string {
  const original = normalizePrompt(taskDescription)
  return [
    original.context,
    original.header,
    '',
    'Você ainda não terminou a tarefa. Por favor, continue de onde parou nesta mesma sessão até concluir.',
    'A execução anterior foi encerrada sem o protocolo de conclusão.',
    // Quando a parede é conhecida (orçamento), ensinar a remediação específica
    // é o que evita que a retomada esbarre na mesma parede (subtarefa 2134).
    ...(signature ? budgetResumeLines(signature) : []),
    `Revise o trabalho já feito no workspace ${context.worktreePath}, conclua as validações necessárias e responda com um resumo final.`,
    'Inclua obrigatoriamente o marcador ::DONE:: na resposta final.',
    ...buildNoChangesInstruction(),
  ].filter((part): part is string => Boolean(part)).join('\n')
}

function normalizePrompt(prompt: string | DevelopmentPrompt): DevelopmentPrompt {
  return typeof prompt === 'string' ? { header: prompt, context: null } : prompt
}

const DIAGNOSTIC_LIMIT = 4_000

/**
 * Inspeção deliberadamente somente leitura. Falhas de git não mascaram a
 * falha original de entrega: apenas deixam de acrescentar evidência.
 */
async function inspectMainRepository(context: PrimitiveContext, prompt: DevelopmentPrompt): Promise<WrongCheckoutDiagnostic | undefined> {
  if (!context.repoPath || context.repoPath === context.worktreePath) return undefined
  try {
    const [{ stdout: status }, { stdout: diff }] = await Promise.all([
      execFileAsync('git', ['status', '--porcelain'], { cwd: context.repoPath, maxBuffer: DIAGNOSTIC_LIMIT }),
      execFileAsync('git', ['diff', '--stat'], { cwd: context.repoPath, maxBuffer: DIAGNOSTIC_LIMIT }),
    ])
    const files = status.split('\n').map(line => line.slice(3).trim().replace(/^.* -> /, '')).filter(Boolean).slice(0, 40)
    if (files.length === 0) return undefined
    const citedPaths = extractCitedPaths([prompt.header, prompt.context ?? '', ...(prompt.scopeEvidence ?? [])].join('\n'))
    const related = files.filter(file => citedPaths.some(path => file === path || file.endsWith(`/${path}`) || path.endsWith(`/${file}`)))
    const listed = (related.length > 0 ? related : files).join(', ')
    const kind = related.length > 0 ? 'main_repo_related_changes' : 'main_repo_unrelated_changes'
    return {
      kind,
      files,
      diffSummary: diff.slice(0, DIAGNOSTIC_LIMIT),
      summary: related.length > 0
        ? `O programador declarou conclusão, mas não alterou o worktree autorizado. ALTERAÇÕES ENCONTRADAS NO REPOSITÓRIO PRINCIPAL: ${listed} — agente editou o caminho errado. Diff resumido: ${diff.slice(0, 1_500)}`
        : `O programador declarou conclusão, mas não alterou o worktree autorizado. O repositório principal possui alterações não relacionadas ao escopo identificado: ${listed}. Diff resumido: ${diff.slice(0, 1_500)}`,
    }
  } catch {
    return undefined
  }
}

async function isMainRepositoryClean(context: PrimitiveContext): Promise<boolean> {
  if (!context.repoPath || context.repoPath === context.worktreePath) return false
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: context.repoPath, maxBuffer: DIAGNOSTIC_LIMIT })
    return stdout.trim().length === 0
  } catch {
    return false
  }
}

function hasValidationEvidence(response: string): boolean {
  const hasCommand = /\b(?:npx|npm|pnpm|yarn|git|node|tsc|vitest|docker|curl|make|pytest|go test|cargo)\b/i.test(response)
    || /`(?:npx|npm|pnpm|yarn|git|node|tsc|vitest|docker|curl|make|pytest|go test|cargo)\b/i.test(response)
  const hasResult = /\b(?:pass(?:ou|ed)?|ok|sucesso|succeeded|resultado|exit\s*(?:code)?\s*0|sem erros?|falhou|failed)\b/i.test(response)
  return hasCommand && hasResult
}

/**
 * HEAD adiantado em relação ao commit-base registrado É entrega commitada:
 * o verify_git só olha a árvore de trabalho, então um `git merge` concluído
 * (que termina com commit e árvore limpa) é invisível ao gate. Bloqueio 3677
 * (subtarefa 1965, syncfix): sessões DEV comuns queimaram as três tentativas
 * porque o programador COMPLETOU o merge pedido e o gate rotulou a entrega
 * como "não alterou o worktree autorizado".
 *
 * Predicado por tipo de sessão:
 * - `baseline_fix`: comportamento histórico — HEAD != base basta (o Monitor
 *   trabalha direto na integração e deixa a correção commitada por design).
 * - sessões normais: exige branch do workspace vinculada a esta subtarefa
 *   (`-<subtaskId>-`) e que HEAD não esteja contido em nenhum ref além da
 *   branch atual. A segunda exigência separa entrega de SYNC: a preparação do
 *   workspace pode adiantar HEAD para o tip de outro ref (ex.: fast-forward
 *   para o tip da linhagem antes da primeira instrução do DEV — verificado no
 *   reflog da subtarefa 1965: FF 3ecdbf00→316413c1 às 02:13:07, merge do DEV
 *   às 02:14:41). Esse estado é ponto de partida, não entrega; sem o filtro,
 *   um DEV inativo passaria no gate carregando o merge de sync alheio. O
 *   commit do programador vive apenas na branch do worktree — qualquer outro
 *   ref contendo HEAD significa estado pré-existente.
 */
async function hasCommittedDelivery(context: PrimitiveContext): Promise<boolean> {
  if (!context.baseCommitSha) return false
  if (context.sessionKind !== 'baseline_fix') {
    const tiedToSubtask = !!context.subtaskId
      && !!context.branchName
      && context.branchName.includes(`-${context.subtaskId}-`)
    if (!tiedToSubtask) return false
  }
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: context.worktreePath,
      maxBuffer: DIAGNOSTIC_LIMIT,
    })
    const head = stdout.trim()
    if (!head || head === context.baseCommitSha.trim()) return false
    if (context.sessionKind === 'baseline_fix') return true
    return await isCommitLocalToWorktree(context.worktreePath, head)
  } catch {
    return false
  }
}

/**
 * true quando nenhum ref além da branch em checkout contém HEAD — ou seja, o
 * avanço foi produzido dentro deste worktree (entrega), não importado por
 * sync/fast-forward de outra branch. Falha de git → false: o gate continua
 * conservador (erro alto, nunca entrega fantasma).
 */
async function isCommitLocalToWorktree(worktreePath: string, head: string): Promise<boolean> {
  try {
    const { stdout: current } = await execFileAsync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd: worktreePath,
      maxBuffer: DIAGNOSTIC_LIMIT,
    })
    const currentBranch = current.trim()
    const { stdout: refs } = await execFileAsync(
      'git',
      ['for-each-ref', '--contains', head, '--format=%(refname)', 'refs/heads', 'refs/remotes'],
      { cwd: worktreePath, maxBuffer: DIAGNOSTIC_LIMIT },
    )
    return refs.split('\n')
      .map(ref => ref.trim())
      .filter(ref => ref && ref !== `refs/heads/${currentBranch}`)
      .length === 0
  } catch {
    return false
  }
}

/**
 * Laço do re-run pós-entrega externa (b3631/b3634): quando o workspace é
 * re-preparado com base = tip da branch do dev, que já É a entrega commitada
 * desta subtarefa, toda sessão correta produz zero alterações — o `git status`
 * do verify_git fica invisível à entrega e o gate de "não alterou o worktree"
 * bloqueia para sempre. Reconhecimento conservador: HEAD exatamente igual à
 * base registrada, branch do workspace vinculada a esta subtarefa e assunto do
 * commit seguindo a convenção de entrega do motor. A conclusão sem diff então
 * é legítima e fecha como no-code (a entrega já está no histórico do workspace).
 *
 * Laço irmão (b3635): a base re-preparada pode ser um merge de sync da
 * integração (assunto "Merge ..."), cujo lineage já contém a entrega — ela
 * chegou por outra task ou por merge de base, nunca como commit-único no tip.
 * Nesse caso o resgate exige suporte duplo: um commit de entrega na convenção
 * do motor no histórico alcançável E evidência de validação (comando +
 * resultado) na resposta do DEV. Sem um dos dois, o gate segue bloqueando.
 *
 * Porta cross-task (incidente 1718, 2026-12-03): quando o check específico
 * desta subtarefa falha (branch sem `-<subtaskId>-`, ou HEAD cujo assunto não
 * é a entrega desta subtarefa — ex.: base re-preparada cujo tip é um merge/sync
 * posterior), a entrega pode ainda ser legítima: outra tarefa do motor já
 * commitou na base exatamente os paths do escopo desta subtarefa (bootstrap
 * idempotente já satisfeito). Aceitar esse caso é decisão de risco calculado:
 * o falso-positivo fecha uma subtarefa sem diff próprio quando a entrega já
 * está na base e passa pelos gates de deploy/testes; o falso-negativo — o que
 * ocorreu no incidente — produz bloqueios terminais em loop numa subtarefa cujo
 * DEV está certo. Por isso as três condições são cumulativas e conservadoras:
 * (1) HEAD == baseCommitSha; (2) o briefing/scopeEvidence cita ao menos um path
 * e CADA path citado já foi commitado na base por commit com assunto
 * 'motor-v3:' (git log <base> --format=%s -- <path>); (3) a resposta traz
 * evidência de validação (comando + resultado). Escopo de evidência vazio,
 * excesso de paths (não verificável em custo razoável) ou qualquer falha de
 * git mantém o bloqueio existente — a porta nunca amplia o gate por erro.
 */
async function isDeliveredCommittedBase(context: PrimitiveContext, response = '', prompt?: DevelopmentPrompt): Promise<boolean> {
  if (!context.baseCommitSha) return false
  try {
    const { stdout: headOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: context.worktreePath,
      maxBuffer: DIAGNOSTIC_LIMIT,
    })
    const base = context.baseCommitSha.trim()
    if (headOut.trim() === base) {
      if (await isDeliveredByThisSubtask(context, response)) return true
      return await isEquivalentCrossTaskDelivery(context, response, prompt)
    }
    return await isRescuedDeliveryOnBranch(context, headOut.trim(), base)
  } catch {
    return false
  }
}

/**
 * Estado pós-resgate do resolvedor (solução #25, bloqueios 5376–5379): a entrega
 * foi commitada NA BRANCH da própria subtarefa e pushada, enquanto a base
 * permanece ancorada no commit original (fix 7edff12c). Nenhuma das portas
 * existentes aceita esse estado: `hasCommittedDelivery` rejeita porque HEAD está
 * contido no ref remoto da própria branch (push do resgate), e a porta b3634
 * exige HEAD == base. A sessão retomada, corretamente, não altera nada e fecha
 * com ::DONE:: sem diff — e o gate queimava as tentativas até worker_exhausted
 * (assinatura do bloqueio 5379, 9ª ocorrência da família "cobrado por uma porta,
 * ensinado por outra").
 *
 * Reconhecimento conservador, cumulativo: (1) branch do workspace vinculada a
 * esta subtarefa (`-<subtaskId>-`); (2) base é ancestral de HEAD; (3) TODO commit
 * não-merge na **linha first-parent** da branch segue a convenção de entrega do
 * motor PARA ESTA subtarefa.
 *
 * Endereçamento 5510 (subtarefa 2645, task-p2-1463) — duas correções na porta:
 * - a faixa é percorrida por `--first-parent --no-merges`: o reaproveitamento do
 *   worktree (FF da branch dev para o tip da integração) faz merges de SYNC
 *   entrarem na faixa full-history com commits de OUTRAS tarefas pelo segundo
 *   parent; isso é pano de fundo importado, exatamente o que a doc original
 *   queria excluir («histórico linear, sem sync importado») — na leitura ampla,
 *   um DEV correto jamais passaria depois de qualquer sync na base..HEAD.
 *   Commits não-merge na linha da branch fora da convenção continuam fechando a
 *   porta (teste negativo do 5379 preservado).
 * - a entrega é reconhecida por `subtarefa <id>` OU `subtarefa <seq>`: a
 *   convenção canônica do Motor (`GitVerificationIntegrator`) e o briefing do DEV
 *   (NUMSUBTAREFA) escrevem o **seq** da subtarefa na tarefa, nunca o id
 *   bancário; casar só pelo id fechava a porta (b) que o próprio re-brief
 *   corretivo ensina — assinatura da família «ensinado por uma porta, cobrado
 *   por outra». Sem `subtaskSeq` no contexto, comportamento histórico (só id).
 * Qualquer commit fora da convenção fecha a porta; falha de git também.
 */
async function isRescuedDeliveryOnBranch(context: PrimitiveContext, head: string, base: string): Promise<boolean> {
  if (!context.subtaskId || !context.branchName) return false
  if (!context.branchName.includes(`-${context.subtaskId}-`)) return false
  if (!head || !base) return false
  try {
    await execFileAsync('git', ['merge-base', '--is-ancestor', base, head], {
      cwd: context.worktreePath,
      maxBuffer: DIAGNOSTIC_LIMIT,
    })
    const { stdout: rangeOut } = await execFileAsync(
      'git',
      ['log', '--first-parent', '--no-merges', '--format=%s', `${base}..${head}`],
      { cwd: context.worktreePath, maxBuffer: DIAGNOSTIC_LIMIT },
    )
    const subjects = rangeOut.split('\n').map(line => line.trim()).filter(Boolean)
    if (subjects.length === 0) return false
    const numbers = [...new Set([context.subtaskId, context.subtaskSeq]
      .filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0))]
    const deliveryRe = new RegExp(`^motor-v3: tarefa .*, subtarefa (?:${numbers.join('|')})(?:\\D|$)`)
    return subjects.every(subject => deliveryRe.test(subject))
  } catch {
    return false
  }
}

/** Porta original: branch vinculada a esta subtarefa + entrega na convenção do motor no HEAD. */
async function isDeliveredByThisSubtask(context: PrimitiveContext, response: string): Promise<boolean> {
  if (!context.subtaskId || !context.branchName) return false
  if (!context.branchName.includes(`-${context.subtaskId}-`)) return false
  const { stdout: subjectOut } = await execFileAsync('git', ['log', '-1', '--format=%s', 'HEAD'], {
    cwd: context.worktreePath,
    maxBuffer: DIAGNOSTIC_LIMIT,
  })
  const subject = subjectOut.trim()
  if (/^motor-v3: tarefa .*, subtarefa \d+/.test(subject)) return true
  if (!/^Merge\b/.test(subject)) return false
  if (!hasValidationEvidence(response)) return false
  const { stdout: ancestryOut } = await execFileAsync('git', ['log', '--format=%s', '-n', '80', 'HEAD'], {
    cwd: context.worktreePath,
    maxBuffer: DIAGNOSTIC_LIMIT,
  })
  return ancestryOut.split('\n').some(line => /^motor-v3: tarefa .*, subtarefa \d+/.test(line.trim()))
}

/**
 * Acima de CROSS_TASK_MAX_PATHS a verificação deixa de ser barata e o "escopo"
 * citado provavelmente é ruído do briefing, não evidência de entrega: rejeita.
 */
const CROSS_TASK_MAX_PATHS = 40

/** Entrega equivalente cross-task: paths do escopo já commitados na base por OUTRA tarefa motor-v3. */
async function isEquivalentCrossTaskDelivery(context: PrimitiveContext, response: string, prompt?: DevelopmentPrompt): Promise<boolean> {
  // A regex de citação engole pontuação final de frase (ex.: 'path.ts.'), que
  // nunca casaria com pathspec do git; remove e re-deduplica antes de verificar.
  const citedPaths = [...new Set(extractCitedPaths([prompt?.header ?? '', prompt?.context ?? '', ...(prompt?.scopeEvidence ?? [])].join('\n'))
    .map(path => path.replace(/[.,;:]+$/, ''))
    .filter(path => path.includes('/')))]
  if (citedPaths.length === 0 || citedPaths.length > CROSS_TASK_MAX_PATHS) return false
  if (!hasValidationEvidence(response)) return false
  const baseCommitSha = context.baseCommitSha?.trim()
  if (!baseCommitSha) return false
  for (const path of citedPaths) {
    // Path relativo à raiz do repositório do worktree; path que não existe na
    // base retorna log vazio e rejeita (comportamento conservador intencional).
    const { stdout } = await execFileAsync('git', ['log', baseCommitSha, '--format=%s', '--', path], {
      cwd: context.worktreePath,
      maxBuffer: DIAGNOSTIC_LIMIT,
    })
    const delivered = stdout.split('\n').some(line => /^motor-v3:/.test(line.trim()))
    if (!delivered) return false
  }
  return true
}

function extractCitedPaths(text: string): string[] {
  return [...new Set((text.match(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+/g) ?? []).map(path => path.replace(/^\.\//, '')))]
}
