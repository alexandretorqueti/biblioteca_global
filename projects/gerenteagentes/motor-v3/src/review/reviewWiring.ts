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

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Pool } from 'mysql2/promise'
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
  /** Flags por ponto (default: `createGovernanceFlagResolver(pool)`). */
  flagResolver?: ReviewPointFlagResolver
  /** Sobrescreve o git diff material (testes sem worktree real). */
  gitDiff?: (worktreePath: string) => Promise<{ material: string; filesChanged: string[]; error?: string }>
  /** Logger dos ecos de auditoria (default: console.warn apenas em falha). */
  logger?: { warn?: (message: string, meta?: Record<string, unknown>) => unknown }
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
    // Campos de execution NÃO disponíveis no PrimitiveContext ficam como
    // defaults seguros; o consumer pode enriquecer via `execution` quando o
    // wiring for montado no pipeline (ver `createReviewWiringCallbackFromExecution`).
    const criterios = (context as PrimitiveContext & { acceptanceCriteria?: readonly string[] }).acceptanceCriteria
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
      agentId: analystAgentIdOf(context),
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
        return {
          ...mapped,
          verdict: 'unavailable',
          error: REVIEW_REJECTION_DISABLED_ERROR,
          warnings: [...(mapped.warnings ?? []), REVIEW_REJECTION_DISABLED_WARNING],
        }
      }
    }

    // ---- (f) mapeamento efetivo --------------------------------------------
    return mapOutcomeToReviewResult(outcome)
  }

  return callback
}

function analystAgentIdOf(context: PrimitiveContext): string {
  const enriched = context as PrimitiveContext & { analystAgentId?: string | null }
  const candidate = enriched.analystAgentId ?? context.agentId
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate.trim() : 'motor-review'
}

function unavailableResult(error: string): AnalystReviewResult {
  return { verdict: 'unavailable', error }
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
  })
}
