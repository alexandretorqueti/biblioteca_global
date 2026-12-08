// ---------------------------------------------------------------------------
// reviewWiring — Callback de revisão para o WorkerLauncher (T8 — wiring da
// revisão; docs/REVISAO-ANALISTA-SUBTAREFAS.md §3/§5/§6, D2/D3).
//
// Fábrica consumida pelo SubtaskExecutionConsumer: retorna um
// `AnalystReviewCallback` (contrato T7 do WorkerLauncher — agnóstico do
// revisor) que:
//
// (a) monta o material da rodada:
//     - materialKind='diff'      → `git diff --no-color` unificado do
//       worktree (exec seguro com cap de saída; falha de git vira veredito
//       `unavailable` com error — nunca lança, D2);
//     - materialKind='relatorio' → `request.devResponse` (D3 — revisa o
//       relatório do DEV mesmo sem diff, independente de `noCode`);
// (b) critérios = critérios de aceite da subtarefa disponíveis no execution
//     (fallback `'validar o resultado solicitado'`);
// (c) prompt via `buildReviewPrompt` (ST1). PONTOS_DE_INCERTEZA é escopo da
//     T12 — deliberadamente NÃO passados aqui;
// (d) `runReviewRound` (projectSlug/agentId analista/subtaskId/round do
//     request/threshold default) + `persistRound` com o
//     `ReviewRoundRecordContext` completo (executionId/taskId/generation/
//     filesChanged/devJustification — §5);
//     + auditoria por rodada nos 3 destinos (T8/ST3): operationLogger com
//     operationId PRÓPRIO, feed `subtask_review_recorded` e chat da tarefa
//     com marcador estável — tudo melhor-esforço (D2, falha vira warning);
// (e) flags por ponto SEM bypass global: `MOTOR_REVIEW_REJECTION_ENABLED`
//     resolvida via `createGovernanceFlagResolver(pool)` (padrão H1–H5). Com
//     veredito 'reprovado' e flag desligada → o launcher recebe `unavailable`
//     com error 'MOTOR_REVIEW_REJECTION_ENABLED desativada' e warning
//     'rejeicao_desativada'; a persistência (motor_subtask_reviews/motor_
//     agent_sessions/eventos §6 via persistRound) guarda o veredito REAL já
//     ocorrido — rollback sem deploy. 2ª opinião e eventos §6 continuam
//     gateados internamente por runner/emissor (não reimplementados aqui);
// (f) `ReviewRoundOutcome` → `AnalystReviewResult` { verdict, summary,
//     reasons, guidance, confidenceEffective, warnings } e NUNCA lança para o
//     launcher em falhas esperadas (D2 — devolver `unavailable` com error).
//
// Regra de segurança D2: nenhuma exceção propaga para o launcher; toda falha
// vira `{ verdict: 'unavailable', error }` (fail-open registrado).
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Pool } from 'mysql2/promise'
import type { OperationLogEntry } from '../commands/OperationLogger.js'
import type { ReviewChatMessageInput } from '../monitor/HumanNotifier.js'
import type { AnalystReviewCallback, AnalystReviewRequest, AnalystReviewResult } from '../worker-launcher/WorkerLauncher.js'
import type { PrimitiveContext } from '../primitives/types.js'
import { buildReviewPrompt, type ReviewMaterialKind } from './reviewPrompt.js'
import {
  SubtaskReviewRunner,
  type ReviewDb,
  type ReviewRoundOutcome,
  type ReviewRoundRecordContext,
  type RunReviewRoundInput,
} from './SubtaskReviewRunner.js'
import { MOTOR_REVIEW_REJECTION_ENABLED_FLAG } from './review-event-emitter.js'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'

const execFileAsync = promisify(execFile)

/** Cap de saída do `git diff` (material não pode estourar memória do Motor). */
export const REVIEW_DIFF_MAX_CHARS = 400_000
/** Timeout do exec de git (diff e name-only). */
export const REVIEW_GIT_TIMEOUT_MS = 30_000
/** Fallback de critérios quando o execution não traz critérios de aceite. */
export const REVIEW_DEFAULT_CRITERION = 'validar o resultado solicitado'
/** Warning registrado quando a rejeição é desligada por flag (rollback sem deploy). */
export const REVIEW_REJECTION_DISABLED_WARNING = 'rejeicao_desativada'
/** Error canônico devolvido ao launcher quando 'reprovado' + flag desligada. */
export const REVIEW_REJECTION_DISABLED_ERROR = `${MOTOR_REVIEW_REJECTION_ENABLED_FLAG} desativada`

// ---- T8/ST3 — auditoria nos 3 destinos (operationLogger, feed, chat) -------

/** Evento canônico do feed (`tarefa_eventos`) por rodada revisada (D3). */
export const REVIEW_AUDIT_FEED_EVENT = 'subtask_review_recorded'
/** `primitive_code` da trilha por rodada em `motor_operation_log`. */
export const REVIEW_AUDIT_PRIMITIVE_CODE = 'analyst_review'
/** `message_type` da trilha por rodada (convenção da primitiva `audit_log`). */
export const REVIEW_AUDIT_MESSAGE_TYPE = 'review_audit'
/** Warnings canônicos quando um destino de auditoria falha (D2 — o veredito não muda). */
export const REVIEW_AUDIT_LOG_WARNING = 'audit_operation_log_failed'
export const REVIEW_AUDIT_FEED_WARNING = 'audit_feed_failed'
export const REVIEW_AUDIT_CHAT_WARNING = 'audit_chat_failed'
/** Cap do resumo do analista na mensagem de chat (mensagem não pode estourar). */
export const REVIEW_CHAT_SUMMARY_MAX_CHARS = 2000

/** Resultado do material revisado (diff unificado ou relatório do DEV). */
export interface ReviewMaterialResult {
  material: string
  materialKind: ReviewMaterialKind
  /** Preenchido quando a montagem do material falhou (D2 — vira unavailable). */
  error?: string
}

/** Porta do runner consumida pelo wiring (compatível com `SubtaskReviewRunner`). */
export interface ReviewRunnerPort {
  runReviewRound(input: RunReviewRoundInput): Promise<ReviewRoundOutcome>
  persistRound(
    input: RunReviewRoundInput,
    outcome: ReviewRoundOutcome,
    record: ReviewRoundRecordContext,
  ): Promise<unknown>
}

/**
 * Porta de leitura de flags por ponto (compatível com o retorno de
 * `createGovernanceFlagResolver(pool)` e com fakes de teste).
 */
export type ReviewPointFlagResolver = (key: string) => Promise<boolean>

/**
 * T8/ST3 — porta de append em `motor_operation_log` (compatível com
 * `OperationLogger`/`MySqlOperationLogger` e com fakes de teste).
 */
export interface ReviewAuditLogPort {
  append(entry: OperationLogEntry): Promise<void> | void
}

/**
 * T8/ST3 — porta de notificação do chat da tarefa (compatível com
 * `TaskChatHumanNotifier.notifyReview` e com fakes de teste).
 */
export interface ReviewChatNotifierPort {
  notifyReview?(input: ReviewChatMessageInput): Promise<void> | void
}

/**
 * T8/ST3 — registro de feed (`tarefa_eventos`); o consumer injeta a versão
 * com `taskId` da mensagem já vinculado (`recordEvent(taskId, ...)`).
 */
export type ReviewAuditFeedRecorder = (evento: string, payload: Record<string, unknown>) => Promise<void> | void

/**
 * T8/ST3 — dependências de auditoria por rodada nos 3 destinos. Todas
 * melhor-esforço (D2): ausência de uma porta = no-op daquele destino; falha
 * vira warning canônico no resultado devolvido ao launcher.
 */
export interface ReviewAuditConfig {
  /** (a) `motor_operation_log` — append por rodada com operationId PRÓPRIO. */
  log?: ReviewAuditLogPort
  /** (b) `tarefa_eventos` — evento `subtask_review_recorded` por rodada. */
  recordEvent?: ReviewAuditFeedRecorder
  /** (c) `tarefa_chats` — resumo legível deduplicado por marcador da rodada. */
  humanNotifier?: ReviewChatNotifierPort
}

/**
 * Executa `git diff --no-color` (unificado) e `git diff --name-only` no
 * worktree. Nunca lança: falha de git/devolução vazia viram campos de erro/
 * material vazio e o wiring decide o veredito `unavailable` (D2).
 */
export async function collectGitDiffMaterial(
  worktreePath: string,
  options: { maxChars?: number; timeoutMs?: number; exec?: typeof execFileAsync } = {},
): Promise<{ material: string; filesChanged: string[]; error?: string }> {
  const exec = options.exec ?? execFileAsync
  const maxChars = options.maxChars ?? REVIEW_DIFF_MAX_CHARS
  const timeoutMs = options.timeoutMs ?? REVIEW_GIT_TIMEOUT_MS
  try {
    const { stdout } = await exec('git', ['diff', '--no-color'], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: maxChars * 2,
    })
    const text = typeof stdout === 'string' ? stdout : ''
    const material = text.length > maxChars ? `${text.slice(0, maxChars)}\n[diff truncado em ${maxChars} caracteres]` : text
    const filesChanged = await collectFilesChanged(worktreePath, exec, timeoutMs)
    return { material, filesChanged }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { material: '', filesChanged: [], error: `Falha ao gerar git diff do worktree: ${message}` }
  }
}

/** `git diff --name-only` best-effort (insumo `files_changed` do §5). */
async function collectFilesChanged(
  worktreePath: string,
  exec: typeof execFileAsync,
  timeoutMs: number,
): Promise<string[]> {
  try {
    const { stdout } = await exec('git', ['diff', '--name-only'], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: timeoutMs,
    })
    const text = typeof stdout === 'string' ? stdout : ''
    return text.split('\n').map(line => line.trim()).filter(line => line !== '')
  } catch {
    return []
  }
}

export interface ReviewWiringConfig {
  /** Runner real (T6) ou fake em testes. */
  runner: ReviewRunnerPort
  /** Pool MySQL — persistência do runner, emissor §6 e flags por ponto. */
  pool: Pool
  /**
   * Auditoria nos 3 destinos (T8/ST3) — injetada pelo
   * `SubtaskExecutionConsumer` ({ log, recordEvent, humanNotifier }).
   * Ausente = no-op (paridade byte a byte com o fluxo sem auditoria).
   */
  audit?: ReviewAuditConfig
  /** Flags por ponto (default: `createGovernanceFlagResolver(pool)`). */
  flagResolver?: ReviewPointFlagResolver
  /** Sobrescreve o git diff material (testes sem worktree real). */
  gitDiff?: (worktreePath: string) => Promise<{ material: string; filesChanged: string[]; error?: string }>
  /** Logger dos ecos de auditoria (default: console.warn apenas em falha). */
  logger?: { warn?: (message: string, meta?: Record<string, unknown>) => unknown }
  /**
   * T8 — critérios de aceite da subtarefa (V3 + prompt). Injetados pelo
   * consumer a partir do execution; ausente/vazio → fallback canônico
   * (`REVIEW_DEFAULT_CRITERION`). Tem precedência sobre o campo homônimo do
   * `PrimitiveContext` (caminho de teste).
   */
  acceptanceCriteria?: readonly string[]
  /**
   * T8 — `agent_id` do analista da tarefa (sessões revisoras no Mapa, §5).
   * Null/ausente → default `'motor-review'` do wiring (nunca o agente DEV).
   */
  analystAgentId?: string | null
}

/**
 * Fábrica do callback de revisão consumido pelo `WorkerLauncher` (argumento
 * `runAnalystReview` de `executeTask`) e injetado pelo
 * `SubtaskExecutionConsumer`.
 *
 * Invariantes:
 * - NUNCA lança para o launcher (D2): toda falha vira `unavailable` com error;
 * - persiste a rodada (tabela + sessões + eventos §6) com o outcome REAL,
 *   mesmo quando a flag de rejeição está desligada (rollback sem deploy);
 * - 2ª opinião e eventos §6 ficam gateados internamente (runner/emissor T9).
 */
export function createReviewWiringCallback(config: ReviewWiringConfig): AnalystReviewCallback {
  const resolveFlag: ReviewPointFlagResolver =
    config.flagResolver ?? createGovernanceFlagResolver(config.pool)
  const gitDiff = config.gitDiff ?? ((worktreePath: string) => collectGitDiffMaterial(worktreePath))
  // T8/ST3 — operationId PRÓPRIO desta execução da revisão (randomUUID único
  // por factory call): NUNCA reutiliza o operationId do pipeline — a trilha de
  // auditoria convive com a do pipeline na mesma tabela
  // UNIQUE(operation_id,sequence) sem colisão, e o sequence é a própria
  // rodada (rodadas múltiplas não colidem).
  const reviewOperationId = randomUUID()

  const callback: AnalystReviewCallback = async (
    request: AnalystReviewRequest,
    context: PrimitiveContext,
  ): Promise<AnalystReviewResult> => {
    const subtaskId = Number(context.subtaskId)
    if (!Number.isSafeInteger(subtaskId) || subtaskId <= 0) {
      return unavailableResult('subtaskId inválido no contexto do worker — revisão não executada')
    }

    // ---- (a) material ------------------------------------------------------
    const materialKind: ReviewMaterialKind = request.materialKind === 'relatorio' ? 'relatorio' : 'diff'
    let material: string
    let filesChanged: string[]
    if (materialKind === 'diff') {
      const diffResult = await gitDiff(context.worktreePath)
      if (diffResult.error) {
        // Falha de git (D2): veredito unavailable com error; a subtarefa NÃO é
        // bloqueada — o launcher segue fail-open.
        return unavailableResult(diffResult.error)
      }
      material = diffResult.material
      filesChanged = diffResult.filesChanged
    } else {
      // D3: sem diff, revisa o relatório do DEV.
      material = typeof request.devResponse === 'string' ? request.devResponse : ''
      filesChanged = []
    }
    if (material.trim() === '') {      return unavailableResult(materialKind === 'diff'
        ? 'git diff vazio — nada a revisar'
        : 'relatório do DEV vazio — nada a revisar')
    }

    // ---- (b)/(c) prompt + runner -------------------------------------------
    // Critérios: config do consumer (execution.acceptanceCriteria) tem
    // precedência; sem valor utilizável no config, cai no campo homônimo do
    // PrimitiveContext (caminho de teste) e, por fim, no fallback canônico.
    // PONTOS_DE_INCERTEZA é escopo da T12 — deliberadamente NÃO passados aqui.
    const contextCriterios = (context as PrimitiveContext & { acceptanceCriteria?: readonly string[] }).acceptanceCriteria
    const criterios = config.acceptanceCriteria ?? contextCriterios
    const effectiveCriterios = Array.isArray(criterios) && criterios.filter(item => String(item).trim() !== '').length > 0
      ? criterios.filter(item => String(item).trim() !== '')
      : [REVIEW_DEFAULT_CRITERION]
    const prompt = buildReviewPrompt({
      criterios: effectiveCriterios,
      material,
      materialKind,
      // PONTOS_DE_INCERTEZA: escopo da T12 — deliberadamente ausente.
    })

    const runInput: RunReviewRoundInput = {
      projectSlug: context.projectSlug,
      agentId: analystAgentIdOf(context, config),
      subtaskId,
      round: request.round,
      prompt,
      criterios: effectiveCriterios,
      material,
      materialKind,
    }

    // ---- (d) rodada real + persistência ------------------------------------
    let outcome: ReviewRoundOutcome
    try {
      outcome = await config.runner.runReviewRound(runInput)
    } catch (error) {
      // Exceção do runner (D2): unavailable sem propagar throw.
      return unavailableResult(error instanceof Error ? error.message : String(error))
    }

    const record: ReviewRoundRecordContext = {
      executionId: context.executionId,
      taskId: context.taskId ?? null,
      generation: context.generation ?? 1,
      filesChanged,
      devJustification: typeof request.devJustification === 'string' && request.devJustification.trim() !== ''
        ? request.devJustification
        : null,
    }
    try {
      await config.runner.persistRound(runInput, outcome, record)
    } catch (error) {
      // Persistência falhou: o veredito REAL já aconteceu; registra e devolve
      // o outcome mapeado (nunca propaga — D2).
      context.logger?.warn?.('[reviewWiring] Falha ao persistir rodada de revisão (veredito registrado no outcome):', {
        subtaskId,
        round: request.round,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    // ---- auditoria nos 3 destinos (T8/ST3 — D2: melhor-esforço) ------------
    // Rodada REAL executada → 1 append no motor_operation_log + 1 evento no
    // feed + 1 mensagem no chat da tarefa, com subtaskId/round/verdict
    // consistentes com a linha persistida. Falha em qualquer destino vira
    // warning canônico no resultado — o veredito devolvido NUNCA muda (D2).
    const auditWarnings = await recordReviewRoundAudit({
      audit: config.audit,
      operationId: reviewOperationId,
      context,
      subtaskId,
      round: request.round,
      materialKind,
      outcome,
      logger: config.logger,
    })

    // ---- (e) flag por ponto: rejeição desligada → unavailable p/ launcher --
    const resolution = outcome.resolution
    if (resolution.effective_verdict === 'reprovado') {
      let rejectionEnabled: boolean
      try {
        rejectionEnabled = Boolean(await resolveFlag(MOTOR_REVIEW_REJECTION_ENABLED_FLAG))
      } catch {
        rejectionEnabled = false
      }
      if (!rejectionEnabled) {
        // A tabela/sessões/eventos já guardaram o veredito REAL (reprovado);
        // o launcher recebe unavailable para não bloquear a entrega
        // (rollback sem deploy).
        const mapped = mapOutcomeToReviewResult(outcome)
        return withAuditWarnings({
          ...mapped,
          verdict: 'unavailable',
          error: REVIEW_REJECTION_DISABLED_ERROR,
          warnings: [...(mapped.warnings ?? []), REVIEW_REJECTION_DISABLED_WARNING],
        }, auditWarnings)
      }
    }

    // ---- (f) mapeamento efetivo --------------------------------------------
    return withAuditWarnings(mapOutcomeToReviewResult(outcome), auditWarnings)
  }

  return callback
}

function analystAgentIdOf(context: PrimitiveContext, config?: ReviewWiringConfig): string {
  const configured = config?.analystAgentId
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  const enriched = context as PrimitiveContext & { analystAgentId?: string | null }
  const candidate = enriched.analystAgentId ?? context.agentId
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate.trim() : 'motor-review'
}

function unavailableResult(error: string): AnalystReviewResult {
  return { verdict: 'unavailable', error }
}

/** (D2) Falha de auditoria vira warning no resultado — o veredito NÃO muda. */
function withAuditWarnings(result: AnalystReviewResult, auditWarnings: readonly string[]): AnalystReviewResult {
  if (auditWarnings.length === 0) return result
  return { ...result, warnings: [...(result.warnings ?? []), ...auditWarnings] }
}

/**
 * Marcador estável de deduplicação do chat por rodada de revisão:
 * `review-<subtaskId>-<round>`, entre colchetes — a delimitação impede o
 * LIKE de `%review-5-1%` de colidir com a rodada 10 (`[review-5-10]`), no
 * padrão de âncoras do `insertDeduplicatedChatMessage`.
 */
export function reviewChatMarker(subtaskId: number, round: number): string {
  return `[review-${subtaskId}-${round}]`
}

/**
 * Resumo legível da rodada para o chat da tarefa (tarefa_chats): veredito +
 * confiança efetiva + resumo do analista. Reprovação também diz que o DEV
 * foi notificado na própria sessão (D1 — o feedback de correção via
 * correctiveContext na mesma sessão, fora deste registro).
 */
export function buildReviewChatSummary(input: {
  subtaskId: number
  round: number
  verdict: 'aprovado' | 'reprovado' | 'unavailable'
  confidenceEffective?: number
  summary?: string
  divergent?: boolean
  materialKind: ReviewMaterialKind
}): string {
  const confidence = Number.isFinite(input.confidenceEffective)
    ? `${Math.round(Number(input.confidenceEffective))}%`
    : '—'
  const resumo = String(input.summary ?? '').replace(/\s+/g, ' ').trim()
  const resumoCurto = resumo.length > REVIEW_CHAT_SUMMARY_MAX_CHARS
    ? `${resumo.slice(0, REVIEW_CHAT_SUMMARY_MAX_CHARS - 1)}…`
    : resumo
  const lines = [
    `🔍 **Revisão do analista — subtarefa ${input.subtaskId} (rodada ${input.round})**`,
    `**Veredito:** ${input.verdict}`,
    `**Confiança efetiva:** ${confidence}`,
    `**Material:** ${input.materialKind === 'diff' ? 'diff do worktree' : 'relatório do DEV'}`,
    `**Resumo:** ${resumoCurto !== '' ? resumoCurto : '—'}`,
    input.divergent ? '**Observação:** as duas opiniões da rodada divergiram — desempate registrado na trilha.' : null,
    input.verdict === 'reprovado' ? '**DEV notificado na própria sessão.**' : null,
    reviewChatMarker(input.subtaskId, input.round),
  ]
  return lines.filter(line => line !== null).join('\n')
}

/**
 * T8/ST3 — auditoria da rodada nos 3 destinos: (a) `motor_operation_log`,
 * (b) `tarefa_eventos`, (c) `tarefa_chats`. Cada destino tem try/catch
 * próprio: falha vira warning canônico (`audit_*_failed`) + eco em log — o
 * veredito devolvido ao launcher NUNCA muda (D2). Dependência ausente =
 * no-op (paridade com o fluxo sem auditoria).
 */
export async function recordReviewRoundAudit(params: {
  audit?: ReviewAuditConfig
  operationId: string
  context: PrimitiveContext
  subtaskId: number
  round: number
  materialKind: ReviewMaterialKind
  outcome: ReviewRoundOutcome
  logger?: { warn?: (message: string, meta?: Record<string, unknown>) => unknown }
}): Promise<string[]> {
  const warnings: string[] = []
  const audit = params.audit
  if (!audit) return warnings
  const resolution = params.outcome.resolution
  const verdict = resolution.effective_verdict
  const confidenceEffective = Number.isFinite(resolution.effective_confidence)
    ? resolution.effective_confidence
    : undefined
  const executionId = params.context.executionId
  const taskId = typeof params.context.taskId === 'string' ? params.context.taskId : ''
  const round = Number.isFinite(params.round) && params.round >= 1 ? Math.floor(params.round) : 1
  const echo = (message: string, meta: Record<string, unknown>): void => {
    try {
      params.logger?.warn?.(message, meta)
    } catch {
      /* eco de auditoria nunca lança */
    }
  }

  // (a) motor_operation_log — phase/outcome dentro dos enums validados pela
  // primitiva `audit_log` (`primitive`/`succeeded`|`failed`); unavailable
  // (cadeia esgotada/infra) = rodada sem veredito → outcome 'failed'.
  if (audit.log) {
    try {
      const entry: OperationLogEntry = {
        operationId: params.operationId,
        sequence: round,
        phase: 'primitive',
        outcome: verdict === 'unavailable' ? 'failed' : 'succeeded',
        messageId: executionId,
        messageType: REVIEW_AUDIT_MESSAGE_TYPE,
        taskId: taskId !== '' ? taskId : undefined,
        subtaskId: params.subtaskId,
        primitiveCode: REVIEW_AUDIT_PRIMITIVE_CODE,
        result: {
          subtaskId: params.subtaskId,
          executionId,
          round,
          verdict,
          confidenceEffective,
          warnings: Array.isArray(params.outcome.warnings) ? [...params.outcome.warnings] : [],
          materialKind: params.materialKind,
          // task-p2-1234/1981 (b): motivo durável da espera de capacidade (fail-open)
          // visível na trilha do motor_operation_log — `null` fora do gate.
          capacityWaitReason: params.outcome.firstOpinion?.capacityWaitReason
            ?? params.outcome.secondOpinion?.capacityWaitReason ?? null,
        },
      }
      await audit.log.append(entry)
    } catch (error) {
      warnings.push(REVIEW_AUDIT_LOG_WARNING)
      echo('[reviewWiring] Auditoria: falha ao appendar motor_operation_log (veredito não alterado — D2):', {
        subtaskId: params.subtaskId,
        round,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // (b) tarefa_eventos — feed best-effort (a porta injetada pelo consumer já
  // captura internamente; o try/catch cobre a porta usada diretamente).
  if (audit.recordEvent) {
    try {
      await audit.recordEvent(REVIEW_AUDIT_FEED_EVENT, {
        subtaskId: params.subtaskId,
        executionId,
        round,
        verdict,
        confidenceEffective,
        materialKind: params.materialKind,
        divergent: Boolean(resolution.divergent),
      })
    } catch (error) {
      warnings.push(REVIEW_AUDIT_FEED_WARNING)
      echo('[reviewWiring] Auditoria: falha ao registrar tarefa_eventos (veredito não alterado — D2):', {
        subtaskId: params.subtaskId,
        round,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // (c) tarefa_chats — resumo legível, deduplicado pelo marcador estável
  // `review-<subtaskId>-<round>` da rodada.
  if (audit.humanNotifier?.notifyReview) {
    try {
      await audit.humanNotifier.notifyReview({
        taskId,
        marker: reviewChatMarker(params.subtaskId, round),
        summary: buildReviewChatSummary({
          subtaskId: params.subtaskId,
          round,
          verdict,
          confidenceEffective,
          summary: params.outcome.firstOpinion?.parsed?.summary,
          divergent: Boolean(resolution.divergent),
          materialKind: params.materialKind,
        }),
      })
    } catch (error) {
      warnings.push(REVIEW_AUDIT_CHAT_WARNING)
      echo('[reviewWiring] Auditoria: falha ao notificar tarefa_chats (veredito não alterado — D2):', {
        subtaskId: params.subtaskId,
        round,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return warnings
}

/**
 * (f) `ReviewRoundOutcome` → `AnalystReviewResult`. Veredito efetivo da
 * resolução V6 é a ÚNICA política; o mapeamento não decide nada.
 */
export function mapOutcomeToReviewResult(outcome: ReviewRoundOutcome): AnalystReviewResult {
  const resolution = outcome.resolution
  const warnings = Array.isArray(outcome.warnings) ? outcome.warnings.filter(item => typeof item === 'string' && item !== '') : []
  const base: AnalystReviewResult = {
    verdict: resolution.effective_verdict,
    confidenceEffective: Number.isFinite(resolution.effective_confidence) ? resolution.effective_confidence : undefined,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  }
  if (resolution.effective_verdict === 'unavailable') {
    const firstError = outcome.firstOpinion?.error
    return { ...base, error: firstError ?? 'Cadeia de revisão esgotada sem veredito válido' }
  }
  // summary/reasons/guidance: primeira opinião resolvida (opções do parser T2).
  const parsed = outcome.firstOpinion?.parsed
  if (resolution.effective_verdict === 'reprovado' && parsed) {
    const reasons = Array.isArray(parsed.reasons) ? parsed.reasons.filter(item => String(item).trim() !== '') : []
    const guidance = typeof parsed.guidance === 'string' && parsed.guidance.trim() !== ''
      ? parsed.guidance.split('\n').map(line => line.trim()).filter(line => line !== '')
      : []
    return {
      ...base,
      summary: parsed.summary || undefined,
      ...(reasons.length > 0 ? { reasons } : {}),
      ...(guidance.length > 0 ? { guidance } : {}),
    }
  }
  return { ...base, summary: parsed?.summary || undefined }
}

/**
 * Porta construtora de `SubtaskReviewRunner` para o wiring — o consumer
 * recebe apenas a fábrica, mantendo o acoplamento mínimo.
 */
export function buildSubtaskReviewRunner(config: {
  consoleApi: unknown
  pool: Pool
  flagResolver?: (key: string) => boolean | Promise<boolean>
  emitEvent?: (input: import('./review-event-emitter.js').ReviewEventInput) => unknown
}): SubtaskReviewRunner {
  return new SubtaskReviewRunner(config.consoleApi as never, config.pool as unknown as ReviewDb, {
    ...(config.flagResolver ? { flagResolver: config.flagResolver } : {}),
    ...(config.emitEvent ? { emitEvent: config.emitEvent } : {}),
    // task-p2-1234/1979 — gate de capacidade de provider para revisões:
    // porta de conexão transacional (seleção de par com FOR UPDATE em
    // `motor_provider_limits`). O pool real fornece; fakes de teste que não
    // injetam `pool` continuam sem gate (paridade com o fluxo anterior).
    capacityPort: {
      connection: async () => (await (config.pool as Pool).getConnection()) as never,
    },
  })
}
