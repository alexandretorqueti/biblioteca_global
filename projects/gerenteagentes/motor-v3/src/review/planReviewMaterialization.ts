/**
 * Validação de invariantes do parecer da revisão de plano ANTES de qualquer persistência + registro fail-open em `task_plan_reviews` (funcionalidade 9 — revisao-de-plano-analista; tarefa task-p2-1400 plano-review-3-draft-materializacao, subtarefa 2486).
 *
 * MÓDULO PURO (zero I/O): não abre conexão nem executa SQL. O consumidor decide quando/como gravar dentro da SUA transação (a materialização das subtarefas pertence à própria transação do chamador — invariante "nunca materializar plano inválido"). Os helpers de leitura aqui espelham os DOIS formatos de plano presentes no repositório: o contrato JSON snake_case publicado (`analista.revisao_plano`, migration 0155) e o draft camelCase {subtasks, coverage} gravado pelo persistAnalysis na subtarefa 2485.
 *
 * POR QUE EXISTE (entregável 3 da descrição da tarefa)
 * Ao receber o parecer do revisor, as invariantes do plano candidato precisam ser verificadas ANTES de virarem linhas em `subtarefas`: seqs contíguas 1..n, depends_on só para seqs anteriores (sem ciclo), acceptance_criteria não vazio em TODA subtarefa, completion_kind válido, 1 <= n <= 20 e requirements_covered coerente com os requisitos do plano do analista (cada requirement tem cobertura; covered_by/coveredBy só referencia seqs existentes). Violação ⇒ veredito 'rejeitado' com motivo persistido; o plano a materializar passa a ser SEMPRE o do ANALISTA (fail-open — nunca o inválido).
 *
 * REUSO DE VALIDADOR: `validatePlanReviewResponse` (planReviewResponse.ts) é a base contratual e cobre estrutura/seq/depends/ciclo/completion_kind/n por completo. Este módulo ACRESCENTA as checagens que ela não alcança por design:
 *   - presence dos requisitos no contexto do analista quando ausentes na resposta;
 *   - COERÊNCIA entre requisitos e cobertura nos DOIS formatos possíveis (snake_case contrato / camelCase draft): sem normalização de caso um parecer válido no contrato seria rejeitado por falso positivo ao comparar com o draft gravado pelo persistAnalysis;
 *   - requisito coberto por lista vazia ou covered_by apontando para seq inexistente (cobertura órfã);
 *   - acceptance_criteria re-checado em TODA subtarefa (defesa em profundidade sobre o validador complementar).
 *
 * VEREDITO: 'identico' quando o plano candidato é deep-equal ao plano do analista comparados pela projeção canônica estrutural (`subtasks`, `requirements`, `coverage` — chaves ordenadas, estável para objetos produzidos por parse/modelo). Campos exclusivos do revisor (`resumo_alteracoes`, `estrategia`) são metadados da revisão e NÃO desclassificam a igualdade. 'alterado' caso contrário.
 *
 * SKIP (runner): status='skipped' ⇒ veredito 'skip' com motivo da assinatura (`capacity_wait|technical_failure|invalid_response|configuration`) registrado como auditável; materializa-se o plano do ANALISTA (fail-open por design do runner). Não hardcodar modelo/CADEIA: consumir exclusivamente o outcome do PlanReviewRunner.
 */

import type { AnalysisOutcome } from '../analysis/AnalystReply.js'
import { buildPlanReviewSkipAssinatura, computePlanReviewDiff, normalizePlanSubtasksForDiff, type PlanReviewStructuredDiff } from './planReviewDiff.js'
import { validatePlanReviewResponse, type PlanReviewValidationIssue } from './planReviewResponse.js'

/** Vereditos persistíveis na coluna `task_plan_reviews.veredito` (ENUM da migration 0160). */
export const TASK_PLAN_REVIEW_VEREDITOS = ['identico', 'alterado', 'skip', 'rejeitado'] as const
export type TaskPlanReviewVeredito = (typeof TASK_PLAN_REVIEW_VEREDITOS)[number]

/** Motivos duráveis de skip devolvidos pelo PlanReviewRunner (espelho local estável de PlanReviewSkipReason — sem import cruzado com o runner). */
export const PLAN_REVIEW_SKIP_REASONS = ['capacity_wait', 'technical_failure', 'invalid_response', 'configuration'] as const
export type PlanReviewSkipReasonLocal = (typeof PLAN_REVIEW_SKIP_REASONS)[number]

/** Outcome consumido deste módulo — espelha os dois ramos de PlanReviewRunOutcome sem acoplamento direto ao arquivo do runner. */
export interface ConsumedPlanReviewOutcome {
  status: 'revised' | 'skipped'
  /** Plano completo devolvido pelo revisor; presente apenas em 'revised'. */
  plan?: Record<string, unknown>
  model?: string | null
  provider?: string | null
  sessionKey?: string | null
  /** Presente apenas em 'skipped': motivo auditável do fail-open. */
  reason?: string | null
  // --- Campos opcionais da auditoria/calibração (task-p2-1402/2497): retrocompatíveis — presentes no PlanReviewRunOutcome e opcional para stubs/testes legados. ---
  /** Assinatura durável devolvida pelo runner (`plan_review_skipped`); espelha `skip_assinatura`. */
  signature?: string | null
  /** Classificação determinística da falha técnica (`shared/failureSignature`). */
  failureSignature?: string | null
  /** Erro resumido registrado no outcome (skip técnico). */
  error?: string | null
  /** Duração REAL da sessão/execução da revisão em ms (coluna `duracao_ms`; insumo do tempo médio de calibração). */
  durationMs?: number | null
  /** Vínculo auditável com `prompts_execucoes.id` da resolução deste run (coluna `prompt_execucao_id`). */
  promptExecutionId?: number | null
}

// ---------------------------------------------------------------------------
// Normalização dos DOIS formatos de plano presentes no repositório (decisão registrada)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface NormalizedCoverageEntry { requirement: string; coveredBy: number[] }

/** Extrai a lista de subtarefas nos dois formatos vigentes ({subtasks|subtarefas}). */
export function normalizePlanSubtasks(plan: unknown): Array<Record<string, unknown>> {
  if (!isRecord(plan)) return []
  const raw = plan.subtasks ?? plan.subtarefas
  return Array.isArray(raw) ? raw.filter(isRecord) : []
}

/** Extrai os requirements id aceitando objeto {id}|{requirement}, string solta ou o array completo do contrato. */
export function normalizeRequirementIds(requirementsValue: unknown): string[] {
  if (!Array.isArray(requirementsValue)) return []
  const ids: string[] = []
  for (const entry of requirementsValue) {
    if (isRecord(entry)) {
      const id = entry.id ?? entry.requirement
      if (typeof id === 'string' && id.length > 0) ids.push(id)
    } else if (typeof entry === 'string' && entry.length > 0) {
      ids.push(entry)
    }
  }
  return ids
}

/** Extrai entradas de cobertura normalizadas (contrato snake_case `covered_by` OU draft camelCase `coveredBy`). */
export function normalizeCoverageEntries(coverageValue: unknown): NormalizedCoverageEntry[] {
  if (!Array.isArray(coverageValue)) return []
  const entries: NormalizedCoverageEntry[] = []
  for (const entry of coverageValue) {
    if (!isRecord(entry)) continue
    const requirement = typeof entry.requirement === 'string' ? entry.requirement : null
    if (requirement == null || requirement.length === 0) continue
    // covered_by (contrato JSON, migration 0155) ou coveredBy (draft do persistAnalysis/PlannedSubtask).
    const rawCoveredBy = Array.isArray(entry.covered_by) ? entry.covered_by : Array.isArray(entry.coveredBy) ? entry.coveredBy : []
    const coveredBy = rawCoveredBy.filter((v): v is number => typeof v === 'number')
    entries.push({ requirement, coveredBy })
  }
  return entries
}

// ---------------------------------------------------------------------------
// Comparação canônica deep-equal ('identico' vs 'alterado')
// ---------------------------------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key])
    return out
  }
  return value ?? null
}

/** Deep-equal estável via serialização canônica (chaves ordenadas; undefined→null). */
export function isDeepEqualJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b))
  } catch {
    return false // estruturas não-serializáveis nunca são tratadas como idênticas.
  }
}

/** Subtarefa normalizada para comparação estrutural entre os formatos (snake_case contrato ↔ camelCase draft). */
interface NormalizedSubtaskForCompare { seq: number; acceptanceCriteria: unknown[]; deliverables: unknown[]; requirementsCovered: string[]; dependsOn: number[]; completionKind?: unknown; justificativa?: string }

function normalizeSubtaskForCompare(raw: Record<string, unknown>): NormalizedSubtaskForCompare {
  return {
    seq: Number(raw.seq),
    acceptanceCriteria: Array.isArray(raw.acceptance_criteria) ? raw.acceptance_criteria : Array.isArray(raw.acceptanceCriteria) ? raw.acceptanceCriteria : [],
    deliverables: Array.isArray(raw.deliverables) ? raw.deliverables : [],
    requirementsCovered: Array.isArray(raw.requirements_covered) ? raw.requirements_covered as string[] : Array.isArray(raw.requirementsCovered) ? raw.requirementsCovered as string[] : [],
    dependsOn: Array.isArray(raw.depends_on) ? raw.depends_on as number[] : Array.isArray(raw.dependsOn) ? raw.dependsOn as number[] : [],
    ...(raw.completion_kind !== undefined || raw.completionKind !== undefined ? { completionKind: raw.completion_kind ?? raw.completionKind } : {}),
    ...(typeof (raw.justificativa ?? '') === 'string' && String((raw.justificativa ?? '')).length > 0 ? { justificativa: String(raw.justificativa ?? '') } : {}),
  }
}

interface ComparablePlanView { subtasks: NormalizedSubtaskForCompare[]; requirements: string[]; coverage: NormalizedCoverageEntry[] }

/** Projeção estrutural comparável entre plano do analista e resposta do revisor — ignora metadados exclusivos do revisor (`resumo_alteracoes`, `estrategia`). */
function comparableView(plan: unknown): ComparablePlanView | null {
  if (!isRecord(plan)) return null
  const subtasksRaw = plan.subtasks ?? plan.subtarefas
  if (!Array.isArray(subtasksRaw)) return null
  // O DRAFT do persistAnalysis aninha {requirements, coverage:[{requirement,coveredBy}]} DENTRO de
  // plan.coverage; o CONTRATO snake_case do revisor os traz no nível raiz (plan.requirements +
  // plan.coverage). Achata as duas formas para a MESMA projeção comparável — sem isso um parecer
  // genuinamente idêntico seria classificado 'alterado' por puro ruído de formato.
  // Formas aceitas:
  //   draft persistAnalysis: {subtasks:[…], coverage:{requirements:[…], coverage:[{requirement,coveredBy}]}} — tudo aninhado.
  //   contrato revisor     : {subtarefas:[…], requirements:[…] na raiz, coverage:[{requirement,covered_by}]} — no nível raiz.
  // As duas leituras são INDEPENDENTES: nunca assumir que uma forma exclui a outra (caso real do candidato snake_case).
  let requirementsSource: unknown[] = []
  let coverageValue: unknown[] = []
  if (isRecord(plan.coverage)) {
    const nested = plan.coverage as Record<string, unknown>
    if (Array.isArray(nested.requirements)) requirementsSource = nested.requirements
    if (Array.isArray(nested.coverage)) coverageValue = nested.coverage
  }
  if (Array.isArray(plan.requirements) && requirementsSource.length === 0) requirementsSource = plan.requirements
  if (Array.isArray(plan.coverage) && coverageValue.length === 0) coverageValue = plan.coverage
  return { subtasks: subtasksRaw.filter(isRecord).map(normalizeSubtaskForCompare), requirements: normalizeRequirementIds(requirementsSource), coverage: normalizeCoverageEntries(coverageValue) }
}


// ---------------------------------------------------------------------------
// Invariantes de materialização (o que validatePlanReviewResponse NÃO cobre por design)
// ---------------------------------------------------------------------------

/** Contexto mínimo do plano do analista para as checagens de coerência de cobertura. */
export interface PlanAnalystContext { requirements?: unknown[]; subtasks?: unknown[]; coverage?: unknown[] }

/** Resultado das invariantes complementares ao validador contratual. */
export interface ValidateMaterializedPlanResult { ok: boolean; issues: PlanReviewValidationIssue[] }

/**
 * Verifica as invariantes de COERÊNCIA COM O PLANO DO ANALISTA antes da persistência/materialização. Nunca lança com entrada malformada — sempre retorna issues descritivas. Chamado pelo consumidor APÓS `validatePlanReviewResponse` (que já cobriu estrutura/seq/depends/ciclo/completion_kind/n); aqui ficam apenas as regras que dependem do contexto externo ou dos formatos vigentes no repositório.
 */
export function checkMaterializationInvariants(candidate: unknown, analystContext?: PlanAnalystContext | null): ValidateMaterializedPlanResult {
  const issues: PlanReviewValidationIssue[] = []
  if (!isRecord(candidate)) {
    return { ok: false, issues: [{ path: '$', message: 'plano candidato deve ser um objeto JSON' }] }
  }

  // Requisitos como fonte de verdade da coerência de cobertura: preferir o CONTEXTO do analista (o contrato permite omitir `requirements` na resposta e a fonte canônica é o plano do analista); fallback para os requisitos presentes no próprio candidato.
  const fromAnalystContext = analystContext != null && Array.isArray(analystContext.requirements) && analystContext.requirements.length > 0
  const requirementIds = new Set(
    normalizeRequirementIds(fromAnalystContext ? analystContext!.requirements! : Array.isArray(candidate.requirements) ? candidate.requirements : []),
  )

  // acceptance_criteria não vazio em TODA subtarefa (re-checado aqui — defesa em profundidade).
  for (const [index, subtask] of normalizePlanSubtasks(candidate).entries()) {
    const ac = subtask.acceptance_criteria ?? subtask.acceptanceCriteria
    if (!Array.isArray(ac) || ac.length === 0) {
      issues.push({ path: `$.subtarefas[${index}].acceptance_criteria`, message: 'acceptance_criteria deve ser uma lista com ao menos 1 item' })
    }
  }

  // Cobertura coerente nos DOIS formatos: cada requirement tem cobertura; covered_by/coveredBy só referencia seqs existentes.
  const coverageEntries = normalizeCoverageEntries(Array.isArray(candidate.coverage) ? candidate.coverage : [])
  const seqsExistentes = new Set<number>(normalizePlanSubtasks(candidate).map(s => Number(s.seq)).filter(v => Number.isInteger(v)))
  for (const entry of coverageEntries) {
    if (requirementIds.size > 0 && !requirementIds.has(entry.requirement)) {
      issues.push({ path: '$.coverage', message: `cobertura órfã: requisito ${entry.requirement} não existe no plano do analista` })
    }
    if (entry.coveredBy.length === 0) {
      issues.push({ path: '$.coverage', message: `requisito ${entry.requirement} sem cobertura (covered_by vazio)` })
    } else {
      for (const seq of entry.coveredBy) {
        if (!seqsExistentes.has(seq)) {
          issues.push({ path: '$.coverage', message: `cobertura de ${entry.requirement} referencia seq inexistente no plano: ${seq}` })
        }
      }
    }
  }

  return { ok: issues.length === 0, issues }
}

// ---------------------------------------------------------------------------
// Validação completa antes da persistência/materialização (ponto único chamado pelo consumidor)
// ---------------------------------------------------------------------------

/** Resultado completo da validação pré-persistência + decisão fail-open. */
export interface ValidatePlanForMaterializationResult extends ValidateMaterializedPlanResult {
  /** Plano a materializar SEMPRE válido: o candidato quando ok; SEMPRE o do ANALISTA em qualquer violação/skip. */
  planToMaterialize: Record<string, unknown> | null
  veredito: TaskPlanReviewVeredito | null
  motivoRejeicao: string | null
  /** true quando a resposta veio 'skipped' do runner (fail-open auditável sem rejeição contratual). */
  skippedFromRunner?: boolean
}

function analystFallbackPlan(source: AnalysisOutcome | PlanAnalystDraft): Record<string, unknown> | null {
  if ('kind' in source && source.kind === 'plan') {
    const outcome = source as Extract<AnalysisOutcome, { kind: 'plan' }>
    // Espelho EXATO do draft gravado pelo persistAnalysis ({subtasks, coverage}) — é este objeto que vira plano de contingência no banco e na fila de materialização.
    return JSON.parse(JSON.stringify({ subtasks: outcome.subtasks, coverage: outcome.coverage })) as Record<string, unknown>
  }
  if (isRecord(source)) return JSON.parse(JSON.stringify(source)) as Record<string, unknown>
  return null
}

/** Draft camelCase tal como persistido por persistAnalysis em `task_plan_reviews.plano_do_analista` (subtarefa 2485): `{subtasks, coverage:{requirements, coverage:[{requirement,coveredBy}]}}`. O formato achatado (coverage/requirements como arrays na raiz) também é aceito. `coverage` tipado como `unknown` porque os DOIS formatos coexistem. */
export interface PlanAnalystDraft { subtasks?: unknown[]; coverage?: unknown; requirements?: unknown[] }

function extractAnalystContext(source: AnalysisOutcome | PlanAnalystDraft): PlanAnalystContext | null {
  if ('kind' in source && source.kind === 'plan') {
    const outcome = source as Extract<AnalysisOutcome, { kind: 'plan' }>
    return { requirements: outcome.coverage.requirements, subtasks: outcome.subtasks, coverage: outcome.coverage.coverage }
  }
  if (!isRecord(source)) return null
  const rec = source as Record<string, unknown>
  // Draft PERSISTIDO por persistAnalysis (2485): coverage é OBJETO {requirements, coverage:[{requirement,coveredBy}]}.
  // Sem este ramo, um chamador que devolva o draft gravado (formato canônico do banco) teria os
  // requisitos do analista perdidos e a checagem de cobertura órfã cairia no fallback (requisitos do
  // próprio candidato) — enfraquecendo a invariante exatamente no caminho de produção.
  const coverage = rec.coverage
  if (isRecord(coverage)) {
    const nestedRequirements = coverage.requirements
    const nestedCoverage = coverage.coverage
    if (Array.isArray(nestedRequirements) || Array.isArray(nestedCoverage)) {
      return {
        requirements: Array.isArray(nestedRequirements) ? nestedRequirements : undefined,
        subtasks: Array.isArray(rec.subtasks) ? rec.subtasks : undefined,
        coverage: Array.isArray(nestedCoverage) ? nestedCoverage : undefined,
      }
    }
  }
  // Formato achatado: coverage/requirements como arrays na raiz.
  if (Array.isArray(coverage) || Array.isArray(rec.requirements)) {
    return rec as PlanAnalystDraft & Partial<PlanAnalystContext>
  }
  return null
}

/** Outcome consumido pelo registro — aceita o formato do runner OU ramos já resolvidos. */
type ConsumedOutcomeInput = ConsumedPlanReviewOutcome

/**
 * Ponto ÚNICO chamado ao receber o parecer do revisor: valida ANTES de qualquer persistência e devolve a decisão completa (veredito + plano a materializar + motivo). Nunca lança com entrada malformada — sempre retorna issues descritivas e aplica fail-open (plano do ANALISTA) em violação ou skip. Quem chama decide quando gravar/atualizar `task_plan_reviews` e quando materializar subtarefas; este módulo não toca banco.
 */
export function validatePlanForMaterialization(
  consumedOutcome: ConsumedOutcomeInput,
  analystSource: AnalysisOutcome | PlanAnalystDraft,
): ValidatePlanForMaterializationResult {
  // Malformação defensiva na ENTRADA (outcome nulo/não-objeto/status inexistente): nunca lança; cai em rejeitado fail-open com o plano do analista íntegro.
  if (!isRecord(consumedOutcome)) {
    const fallbackMalformed = analystFallbackPlan(analystSource)
    return { ok: false, issues: [{ path: '$', message: 'outcome consumido inválido ou malformado — fail-open com o plano do analista' }], planToMaterialize: fallbackMalformed, veredito: 'rejeitado', motivoRejeicao: 'parecer sem estrutura reconhecível de revisão — fail-open com o plano do analista' }
  }

  const fallbackPlan = analystFallbackPlan(analystSource)

  // --- SKIP do runner: veredito 'skip' com motivo auditável; materializa o analista (fail-open por design). ---
  if ('status' in consumedOutcome && consumedOutcome.status === 'skipped') {
    const reason = typeof consumedOutcome.reason === 'string' ? consumedOutcome.reason : 'technical_failure'
    return {
      ok: true,
      issues: [],
      planToMaterialize: fallbackPlan,
      veredito: 'skip',
      motivoRejeicao: `plan_review_skipped:${reason}`,
      skippedFromRunner: true,
    }
  }

  // --- REVISED: valida candidato contra contrato + invariantes de coerência ANTES de persistir. ---
  const candidate = isRecord((consumedOutcome as Record<string, unknown>).plan) ? ((consumedOutcome as Record<string, unknown>).plan as Record<string, unknown>) : null
  if (candidate == null) {
    return { ok: false, issues: [{ path: '$', message: 'outcome revised sem plano no campo .plan' }], planToMaterialize: fallbackPlan, veredito: 'rejeitado', motivoRejeicao: 'parecer revisado sem plano JSON válido — fail-open com o plano do analista' }
  }

  const contractResult = validatePlanReviewResponse(candidate)
  const contextForInvariants = extractAnalystContext(analystSource)
  const invariantResult = checkMaterializationInvariants(candidate, contextForInvariants ?? undefined)

  const allIssues = [...contractResult.issues, ...invariantResult.issues]
  if (!contractResult.ok || !invariantResult.ok) {
    const resumo = allIssues.slice(0, 12).map(i => `${i.path}: ${i.message}`).join(' | ').slice(0, 900)
    return { ok: false, issues: allIssues, planToMaterialize: fallbackPlan, veredito: 'rejeitado', motivoRejeicao: `plano candidato inválido (${allIssues.length} violações): ${resumo}` }
  }

  // --- Válido: decide identico vs alterado pela comparação estrutural canônica (metadados de revisão fora da projeção). ---
  const analystView = comparableView(fallbackPlan)
  const candidateView = comparableView(candidate)
  const identical = analystView != null && candidateView != null && JSON.stringify(canonicalize(analystView)) === JSON.stringify(canonicalize(candidateView))

  return { ok: true, issues: [], planToMaterialize: candidate, veredito: identical ? 'identico' : 'alterado', motivoRejeicao: null }
}

// ---------------------------------------------------------------------------
// Registro auditável em task_plan_reviews (montagem da linha; persistência é do chamador)
// ---------------------------------------------------------------------------

/** Justificativas agregadas do parecer: motivo de skip + resumo_alteracoes + justificativas por subtarefa do plano revisado (quando presentes). Truncagem segura em bytes na coluna TEXT destino. */
function buildJustificativas(outcome: ConsumedOutcomeInput): string | null {
  const partes: string[] = []
  if ('reason' in outcome && typeof outcome.reason === 'string') partes.push(`motivo_skip=${outcome.reason}`)
  // resumo_alteracoes é o campo textual que o contrato exige sempre presente no parecer revisor ("nenhuma" quando igual).
  const outcomeRec = outcome as unknown as Record<string, unknown>
  const plan = isRecord(outcomeRec.plan) ? (outcomeRec.plan as Record<string, unknown>) : {}
  const resumo = plan.resumo_alteracoes ?? plan.summaryAlteracoes
  if (typeof resumo === 'string' && resumo.trim().length > 0) partes.push(truncarJustificativaBytes(resumo, 2000))
  // Justificativas POR SUBTAREFA do plano revisado (entregável 1 da descrição — auditoria item a item).
  for (const sub of normalizePlanSubtasksForDiff(plan)) {
    const j = sub.justificativa
    if (typeof j !== 'string' || j.trim().length === 0) continue
    const seq = Number(sub.seq)
    partes.push(truncarJustificativaBytes(Number.isFinite(seq) ? `sub ${Math.trunc(seq)}: ${j.trim()}` : j.trim(), 600))
    if (partes.length >= 30) break // teto defensivo de agregação; o diff estruturado carrega o detalhe completo.
  }
  return partes.length > 0 ? partes.join(' — ') : null
}

/** Trunca texto em BYTES UTF-8 válidos (coluna TEXT/JSON limitada — regra canônica do repo: nunca .length). */
function truncarJustificativaBytes(texto: string, maxBytes: number): string {
  const buf = Buffer.from(texto, 'utf8')
  if (buf.length <= maxBytes) return texto
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8') + '…'
}


/** Linha de registro pronta para gravar/atualizar na tabela canônica `task_plan_reviews` (migrations 0160 + auditoria/diff da 0160), sem tocar banco. */
export interface TaskPlanReviewRegistrationLine {
  planoRevisadoJson: string | null
  veredito: TaskPlanReviewVeredito | null
  /** Identificadores auditáveis da sessão revisora — espelham modelo/provider/sessao_id da migration 0156. */
  modelo: string | null
  provider: string | null
  sessaoId: string | null
  justificativas: string | null
  motivoRejeicao: string | null
  // --- Campos de auditoria/calibração (migration 0160; task-p2-1402/2497). Quem PERSISTE decide quais colunas gravar — o módulo é puro e sempre preenche estes campos. ---
  /** Diff estruturado serializado (`diff_json`, JSON) entre plano do analista e plano revisado. */
  diffJson: string
  /** Diff estruturado calculado (mesmo conteúdo de `diffJson`). */
  diff: PlanReviewStructuredDiff
  /** Contagem de subtarefas ANTES (coluna `subtarefas_antes`; badge "plano revisado (n→m)"). */
  subtarefasAntes: number
  /** Contagem de subtarefas DEPOIS (coluna `subtarefas_depois`). */
  subtarefasDepois: number
  /** Assinatura durável do skip/rejeição limitada a VARCHAR(120) (coluna `skip_assinatura`); null em identico/alterado. */
  skipAssinatura: string | null
  /** Duração REAL da revisão em ms (coluna `duracao_ms`); null quando o outcome não trouxe medição. */
  duracaoMs: number | null
  /** Vínculo com `prompts_execucoes.id` (coluna `prompt_execucao_id`); null quando indisponível. */
  promptExecucaoId: number | null
}

/** Resultado combinado do registro: decisão validada + linha pronta para persistir. */
export interface PlanReviewRegistration {
  decisao: ValidatePlanForMaterializationResult
  line: TaskPlanReviewRegistrationLine
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Extrai os identificadores auditáveis do outcome consumido com cast único e seguro (mapeia sessionKey→sessao_id da tabela). */
function consumedOutcomeAuditTrail(outcome: ConsumedPlanReviewOutcome): Pick<TaskPlanReviewRegistrationLine, 'modelo' | 'provider' | 'sessaoId'> {
  const rec = outcome as unknown as Record<string, unknown>
  return { modelo: strOrNull(rec.model), provider: strOrNull(rec.provider), sessaoId: strOrNull(rec.sessionKey) }
}

/** Registra um outcome consumido (revised|skipped) como decisão validada + dados da linha auditável. Puro e determinístico; não valida draft existente nem checa idempotência (responsabilidade do chamador/transação). */
export function registerPlanReviewOutcome(
  consumedOutcome: ConsumedOutcomeInput,
  analystSource: AnalysisOutcome | PlanAnalystDraft,
): PlanReviewRegistration {
  const decisao = validatePlanForMaterialization(consumedOutcome, analystSource)
  // plano_revisado só é gravado quando há resposta válida ('identico'/'alterado'); em skip/rejeitado permanece NULL no banco e o plano a materializar é sempre o do analista (coluna plano_do_analista já persistida pela subtarefa anterior).
  const planParaGravar = decisao.veredito === 'identico' || decisao.veredito === 'alterado' ? JSON.stringify(decisao.planToMaterialize ?? null) : null

  // --- Auditoria/calibração (migration 0160; task-p2-1402/2497). Diff SEMPRE calculado sobre os DOIS formatos vigentes:
  // antes = plano do analista efetivamente materializável (fallback fail-open ou draft); depois = candidato validado.
  // Em skip/rejeitado o revisor não entregou plano computável ⇒ diff com contagens coerentes + listas vazias (diff_json NULL no banco pelo consumidor).
  const planoAnalistaBase = analystFallbackPlan(analystSource)
  const diff: PlanReviewStructuredDiff = computePlanReviewDiff(
    planoAnalistaBase,
    decisao.ok && isRecord(consumedOutcome as unknown as Record<string, unknown>) ? ((consumedOutcome as unknown as Record<string, unknown>).plan ?? null) : null,
  )

  const outcomeRec = consumedOutcome as unknown as Record<string, unknown>
  const duracaoBruta = typeof outcomeRec.durationMs === 'number' && Number.isFinite(outcomeRec.durationMs) ? Math.trunc(Math.max(0, outcomeRec.durationMs)) : null
  const promptExecBruto = typeof outcomeRec.promptExecutionId === 'number' && Number.isInteger(outcomeRec.promptExecutionId) ? outcomeRec.promptExecutionId : null

  return {
    decisao,
    line: {
      planoRevisadoJson: planParaGravar,
      veredito: decisao.veredito,
      ...consumedOutcomeAuditTrail(consumedOutcome),
      justificativas: buildJustificativas(consumedOutcome),
      motivoRejeicao: decisao.motivoRejeicao,
      diffJson: JSON.stringify(diff),
      diff,
      subtarefasAntes: diff.beforeCount,
      subtarefasDepois: diff.afterCount,
      skipAssinatura: buildPlanReviewSkipAssinatura(consumedOutcome, decisao.veredito ?? 'rejeitado'),
      duracaoMs: duracaoBruta,
      promptExecucaoId: promptExecBruto,
    },
  }
}
