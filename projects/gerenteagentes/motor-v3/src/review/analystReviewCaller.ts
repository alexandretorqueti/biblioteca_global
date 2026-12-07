/**
 * T12/D8 · subtarefa 3 — caller do ciclo de revisão consolidado (injeção dos
 * PONTOS_DE_INCERTEZA do DEV na 1ª e na 2ª opiniões).
 *
 * Este módulo é o PONTO DE CHAMADA que o loop da T7 (`WorkerLauncher`, bloco
 * entre o gate diferencial e o sucesso) consome via `AnalystReviewCallback`:
 * recebe a RESPOSTA BRUTA do DEV (`request.devResponse`, entregue pelo loop),
 * chama `parseDevUncertaintySection` (T12/ST1) e repassa o array como
 * `pontosDeIncerteza` para:
 *  - `buildReviewPrompt` (T6) — prompt da 1ª opinião;
 *  - `runReviewRound` (T6) — que já propaga a `resolveReviewRound` (T5) e ao
 *    prompt da 2ª opinião (`buildSecondOpinionPrompt` via
 *    `prompt_context.pontos_de_incerteza`).
 *
 * REGRA DE OURO (D8): `PONTOS_DE_INCERTEZA` NUNCA é gate. Não existe aqui
 * nenhum ramo condicionado à presença/quantidade dos pontos — o fluxo de
 * decisão (veredito, limiar, penalidades, bloqueios) pertence exclusivamente a
 * `resolveReviewRound` (T5) e ao loop da T7, que NÃO são editados por este
 * módulo (consumidos como estão). Array vazio → prompts byte-idênticos aos
 * atuais (garantia da T6 em `secaoIncerteza`).
 *
 * O wiring de produção (flags, auditoria chat/feed, `git diff` completo) pertence
 * à T8; `resolveMaterial` existe exatamente para o wiring injetar o diff
 * unificado real. Sem ele, o material cai no `diffStat` (diff) ou na própria
 * resposta do DEV (relatório — D3), preservando o contrato da rodada.
 *
 * Imports de `../worker-launcher/WorkerLauncher.js` são do tipo `import type`
 * (erados em runtime): nenhum ciclo de importação é criado — o launcher não
 * importa este módulo.
 */
import type {
  AnalystReviewCallback,
  AnalystReviewRequest,
  AnalystReviewResult,
} from '../worker-launcher/WorkerLauncher.js'
import { parseDevUncertaintySection } from './devUncertainty.js'
import { buildReviewPrompt, type ReviewMaterialKind } from './reviewPrompt.js'
import type { ReviewRoundOutcome, RunReviewRoundInput, SubtaskReviewRunner } from './SubtaskReviewRunner.js'

/**
 * Porta estrutural do runner da T6 (100% stubável em teste).
 * `SubtaskReviewRunner` satisfaz esta forma sem qualquer edição.
 */
export interface AnalystReviewRoundRunner {
  runReviewRound(input: RunReviewRoundInput): Promise<ReviewRoundOutcome>
}

/** Dependências do caller (injetadas pelo wiring da T8; stubáveis em teste). */
export interface AnalystReviewCallerDeps {
  /** Runner da T6 — único executor da rodada (este módulo só monta e repassa). */
  runner: AnalystReviewRoundRunner
  /** Slug do projeto (cadeia ANALYST do revisor). */
  projectSlug: string
  /** `agent_id` do analista do projeto (sessões revisoras no Mapa). */
  agentId: string
  /** `subtarefas.id` revisada. */
  subtaskId: string | number
  /** Critérios de aceite da subtarefa (V3 + prompt da 1ª/2ª opiniões). */
  criterios: readonly string[]
  /**
   * Material bruto da rodada (diff unificado completo no `materialKind='diff'`;
   * relatório no `'relatorio'`). Ausente → fallback do contrato: `diffStat`
   * (diff) ou `devResponse` (relatório). A T8 injeta `git diff` real aqui.
   */
  resolveMaterial?: (request: AnalystReviewRequest) => string | Promise<string>
  /** Limiar de confiança efetiva; ausente → default do runner (T5/T6). */
  threshold?: number
}

/**
 * Mapeia o resultado da rodada (T5/T6) para o contrato da T7
 * (`AnalystReviewResult`). Os textos do revisor (resumo/motivos/orientações)
 * vêm da opinião DOMINANTE da rodada: a 2ª quando coletada com sucesso, senão
 * a 1ª — última palavra auditorial registrada; a política de veredito continua
 * sendo única e exclusivamente `resolveReviewRound` (nenhuma decisão aqui).
 */
export function mapReviewRoundOutcome(outcome: ReviewRoundOutcome): AnalystReviewResult {
  const resolution = outcome.resolution
  const verdict = resolution.effective_verdict
  const dominant = outcome.secondOpinion?.available ? outcome.secondOpinion : outcome.firstOpinion
  const parsed = dominant?.parsed ?? null

  const result: AnalystReviewResult = {
    verdict,
    confidenceEffective: resolution.effective_confidence,
    ...(outcome.warnings.length > 0 ? { warnings: [...outcome.warnings] } : {}),
  }
  if (parsed) {
    if (parsed.summary !== '') result.summary = parsed.summary
    if (parsed.reasons.length > 0) result.reasons = [...parsed.reasons]
    if (parsed.guidance !== '') result.guidance = [parsed.guidance]
  }
  if (verdict === 'unavailable') {
    result.error =
      outcome.firstOpinion?.error ??
      outcome.secondOpinion?.error ??
      'Cadeia de revisores indisponível (rodada sem veredito)'
  }
  return result
}

/**
 * Fabrica o callback de revisão consumido pelo loop da T7
 * (`WorkerLauncher.executeTask`, parâmetro `runAnalystReview`).
 *
 * Fluxo ÚNICO (sem ramo por incerteza — D8):
 * 1. extrai `pontosDeIncerteza` da resposta bruta do DEV (parser puro T12);
 * 2. monta o prompt da 1ª opinião com `buildReviewPrompt` (T6);
 * 3. delega a rodada inteira a `runReviewRound` (T6), repassando os pontos
 *    (o runner os encaminha a `resolveReviewRound` — T5 — e ao prompt da 2ª
 *    opinião já coberto pelos testes da T5);
 * 4. mapeia o resultado para `AnalystReviewResult`.
 *
 * Erros do runner PROPAGAM de propósito: o loop da T7 trata exceção como
 * `unavailable` fail-open (D2) e registra no `WorkerResult.review` — capturar
 * aqui duplicaria/ocultaria a política existente.
 */
export function createAnalystReviewCallback(deps: AnalystReviewCallerDeps): AnalystReviewCallback {
  return async (request: AnalystReviewRequest): Promise<AnalystReviewResult> => {
    const materialKind: ReviewMaterialKind = request.materialKind === 'relatorio' ? 'relatorio' : 'diff'
    const material = deps.resolveMaterial
      ? await deps.resolveMaterial(request)
      : materialKind === 'relatorio'
        ? request.devResponse
        : (request.diffStat ?? '')

    // D8: caminho único — a presença ou não da seção jamais seleciona ramos.
    const pontosDeIncerteza = parseDevUncertaintySection(request.devResponse)

    const prompt = buildReviewPrompt({
      criterios: deps.criterios,
      material,
      materialKind,
      pontosDeIncerteza,
    })

    const input: RunReviewRoundInput = {
      projectSlug: deps.projectSlug,
      agentId: deps.agentId,
      subtaskId: deps.subtaskId,
      round: request.round,
      prompt,
      criterios: deps.criterios,
      material,
      materialKind,
      pontosDeIncerteza,
    }
    if (deps.threshold !== undefined) input.threshold = deps.threshold

    const outcome = await deps.runner.runReviewRound(input)
    return mapReviewRoundOutcome(outcome)
  }
}

/** Conveniência de tipo para o wiring futuro da T8 (sem editar o runner). */
export type ReviewRunnerLike = Pick<SubtaskReviewRunner, 'runReviewRound'>
