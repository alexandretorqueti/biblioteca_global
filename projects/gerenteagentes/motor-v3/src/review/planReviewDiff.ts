/**
 * Diff estruturado entre plano do analista e plano revisado + classificação de mudanças para calibração + formatação das mensagens de chat por veredito (funcionalidade 9 — revisao-de-plano-analista; tarefa task-p2-1402 plano-review-4-auditoria-metricas, subtarefa 2497).
 *
 * MÓDULO PURO (zero I/O): não abre conexão nem executa SQL nem publica em chat — apenas calcula e formata. O consumidor decide quando gravar (`task_plan_reviews`, colunas da migration 0157) e quando publicar no chat/history da tarefa.
 *
 * POR QUE EXISTE (entregáveis 1, 2 e 4 da descrição da tarefa)
 * Tornar a etapa observável e mensurável: o que o revisor mudou (diff estruturado added/removed/modified), quanto cada tipo de mudança custou/ocorrer `changeTypes` (fusão/divisão/adição/remoção/ajuste de escopo/critério — insumo dos contadores de calibração), e como a revisão aparece no chat da tarefa ("Plano revisado: N → M subtarefas…" / silêncio em 'identico' / aviso claro em 'skip'/'rejeitado').
 *
 * FORMATOS ACEITOS: os DOIS formatos de plano presentes no repositório — contrato JSON snake_case publicado (`analista.revisao_plano`, migration 0152: `subtarefas`, `acceptance_criteria`, `requirements_covered`, `depends_on`, `completion_kind`) e draft camelCase do persistAnalysis (`subtasks`, `acceptanceCriteria`, …). A normalização espelha a mesma projeção canônica usada por planReviewMaterialization.ts para decidir 'identico'.
 */

import type { PlanReviewSkipReasonLocal } from './planReviewMaterialization.js'

// ---------------------------------------------------------------------------
// Tipos públicos (contrato da descrição da subtarefa)
// ---------------------------------------------------------------------------

/** Tipos de mudança classificados para os contadores de calibração. */
export const PLAN_REVIEW_CHANGE_TYPES = ['fusao', 'divisao', 'adicao', 'remocao', 'ajuste_escopo_criterio'] as const
export type PlanReviewChangeType = (typeof PLAN_REVIEW_CHANGE_TYPES)[number]

export type PlanReviewChangeCounts = Record<PlanReviewChangeType, number>

/** Item adicionado pelo revisor ao plano. */
export interface PlanReviewDiffAddedItem {
  seq: number
  titulo: string
  completionKind: string | null
  requirementsCovered: string[]
  justificativa: string | null
  /** Origem classificada da adição; ausente em ajustes puros de item pareado que só mudou de posição/seq. */
  origin?: 'divisao' | 'adicao'
  /** Seqs do plano do analista que deram origem a este item (preenchido quando `origin === 'divisao'`). */
  sourceSeqs?: number[]
}

/** Item removido ou absorvido (fusão). */
export interface PlanReviewDiffRemovedItem {
  seq: number
  titulo: string
  completionKind: string | null
  requirementsCovered: string[]
  reason?: 'fusao' | 'remocao'
  /** Para fusões: seq no plano revisado para onde o conteúdo migrou. */
  mergedIntoSeq?: number | null
}

/** Item com ajuste de escopo/critério entre os planos (mesma intenção, campos diferentes). */
export interface PlanReviewDiffModifiedItem {
  beforeSeq: number
  afterSeq: number
  tituloAntes: string
  tituloDepois: string
  changedFields: string[]
  justificativa: string | null
}

/** Diff estruturado completo consumido pelo registro (`task_plan_reviews.diff_json`, migration 0157) e pelos contadores de calibração. */
export interface PlanReviewStructuredDiff {
  beforeCount: number
  afterCount: number
  added: PlanReviewDiffAddedItem[]
  removed: PlanReviewDiffRemovedItem[]
  modified: PlanReviewDiffModifiedItem[]
  changeTypes: PlanReviewChangeCounts
  fusions: Array<{ fromSeqs: number[]; toSeq: number; justificativa: string | null }>
  splits: Array<{ fromSeq: number; toSeqs: number[]; justificativa: string | null }>
}

// ---------------------------------------------------------------------------
// Normalização interna dos DOIS formatos de plano (espelha planReviewMaterialization.ts)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Subtarefa normalizada — guarda também o índice POSICIONAL no plano de origem.
 * O pareamento por seq usa valores distintos do índice porque os planos podem ter seqs
 * não contíguos/renumerados pelo revisor; misturar os dois universos é exatamente a classe
 * de bug que este campo evita (índice = posição na lista; seq = identidade declarada). */
/** Subtarefa normalizada — guarda também o índice POSICIONAL no plano de origem.
 * O pareamento por seq usa valores distintos do índice porque os planos podem ter seqs
 * não contíguos/renumerados pelo revisor; misturar os dois universos é exatamente a classe
 * de bug que este campo evita (índice = posição na lista; seq = identidade declarada). */
interface NormSubtask {
  idx: number
  seq: number
  titulo: string
  scope: string
  acceptanceCriteria: string[]
  deliverables: string[]
  requirementsCovered: string[]
  dependsOn: number[]
  completionKind: string | null
  justificativa?: string | undefined
}

/** Extrai a lista de subtarefas nos dois formatos ({subtasks|subtarefas}); aceita também uma lista crua de itens. */
export function normalizePlanSubtasksForDiff(plan: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(plan)) return plan.filter(isRecord) // lista crua de itens é entrada válida do diff.
  if (!isRecord(plan)) return []
  const raw = plan.subtasks ?? plan.subtarefas
  return Array.isArray(raw) ? raw.filter(isRecord) : []
}

function strList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is string => typeof v === 'string')
}

function numList(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).map(Math.trunc)
}

/** Normaliza UMA subtarefa aceitando snake_case (contrato) e camelCase (draft). */
function normSubtask(raw: Record<string, unknown>): NormSubtask {
  const seqRaw = raw.seq ?? raw.sequence ?? raw.id
  const seq = typeof seqRaw === 'number' ? Math.trunc(seqRaw) : Number.isFinite(Number(seqRaw)) ? Math.trunc(Number(seqRaw)) : NaN
  const justificativa = typeof raw.justificativa === 'string' && raw.justificativa.trim().length > 0 ? raw.justificativa : undefined
  return {
    idx: -1,
    seq: Number.isNaN(seq) ? -1 : seq, // item sem seq legível fica fora do pareamento por seq; entra como adição/remoção pura.
    titulo: typeof raw.titulo === 'string' ? raw.titulo : '',
    scope: typeof raw.scope === 'string' ? raw.scope : '',
    acceptanceCriteria: strList(Array.isArray(raw.acceptance_criteria) ? raw.acceptance_criteria : Array.isArray(raw.acceptanceCriteria) ? raw.acceptanceCriteria : []),
    deliverables: strList(Array.isArray(raw.deliverables) ? raw.deliverables : []),
    requirementsCovered: strList(Array.isArray(raw.requirements_covered) ? raw.requirements_covered : Array.isArray(raw.requirementsCovered) ? raw.requirementsCovered : []),
    dependsOn: numList(Array.isArray(raw.depends_on) ? raw.depends_on : Array.isArray(raw.dependsOn) ? raw.dependsOn : []),
    completionKind: (raw.completion_kind ?? raw.completionKind != null ? String((raw.completion_kind ?? raw.completionKind)) : null) || null,
    ...(justificativa !== undefined ? { justificativa } : {}),
  }
}

/** Normaliza um plano completo (qualquer dos formatos vigentes), carimbando o índice posicional de cada item. */
function normPlan(plan: unknown): NormSubtask[] {
  return normalizePlanSubtasksForDiff(plan).map((raw, i) => ({ ...normSubtask(raw), idx: i }))
}

// ---------------------------------------------------------------------------
// Comparação de conteúdo e detecção determinística de mudanças
// ---------------------------------------------------------------------------

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const sa = [...new Set(a)].sort()
  const sb = [...new Set(b)].sort()
  return sa.every((v, i) => v === sb[i])
}

function intersecaoRequisitos(a: string[], b: string[]): number {
  const setB = new Set(b)
  let n = 0
  for (const r of a) if (setB.has(r)) n++
  return n
}

/** Campos estruturais que definem "mesma intenção" para pareamento. */
function camposIguais(x: NormSubtask, y: NormSubtask): boolean {
  return x.titulo.trim().toLowerCase() === y.titulo.trim().toLowerCase() && sameSet(x.requirementsCovered, y.requirementsCovered) && JSON.stringify(x.dependsOn) === JSON.stringify(y.dependsOn) && x.completionKind === y.completionKind && JSON.stringify(x.acceptanceCriteria) === JSON.stringify(y.acceptanceCriteria) && JSON.stringify(x.deliverables) === JSON.stringify(y.deliverables) && x.scope.trim().toLowerCase() === y.scope.trim().toLowerCase()
}

/** Diferença de escopo/critério entre itens pareados — retorna os campos alterados ou null quando idênticos. */
export function diffCamposEscopoCriterio(antes: NormSubtask, depois: NormSubtask): string[] | null {
  const changed: string[] = []
  if (antes.titulo !== depois.titulo || antes.titulo.trim().toLowerCase() !== depois.titulo.trim().toLowerCase()) changed.push('titulo')
  if (antes.scope !== depois.scope || antes.scope.trim().toLowerCase() !== depois.scope.trim().toLowerCase()) changed.push('scope')
  if (!sameSet(antes.acceptanceCriteria, depois.acceptanceCriteria)) changed.push('acceptance_criteria')
  if (!sameSet(antes.deliverables, depois.deliverables)) changed.push('deliverables')
  if (JSON.stringify(antes.dependsOn) !== JSON.stringify(depois.dependsOn)) changed.push('depends_on')
  if ((antes.completionKind ?? '') !== (depois.completionKind ?? '')) changed.push('completion_kind')
  if (!sameSet(antes.requirementsCovered, depois.requirementsCovered)) changed.push('requirements_covered')
  return changed.length > 0 ? changed : null
}

/** Palavras funcionais PT ignoradas na comparação token-based — sem elas "de", "da", "do" inflariam
 * a similaridade entre itens SEM parentesco real e classificariam adição/remoção como fusão/divisão. */
const PALAVRAS_FUNCIONAIS: ReadonlySet<string> = new Set(['de', 'da', 'do', 'das', 'dos', 'para', 'com', 'sem', 'que', 'uma', 'umas', 'uns', 'nas', 'nos', 'em', 'por'])

function tokensConteudo(texto: string): Set<string> {
  return new Set(
    texto.toLowerCase().split(/\s+/)
      .map(t => t.replace(/[^a-z0-9à-öø-ÿ]/g, ''))
      .filter(t => t.length > 2 && !PALAVRAS_FUNCIONAIS.has(t)),
  )
}

/** Similaridade de conteúdo para o pareamento por fusão/divisão (requisitos primeiro; título-escopo como fallback). Determinística. */
function similaridade(a: NormSubtask, b: NormSubtask): number {
  const reqSim = intersecaoRequisitos(a.requirementsCovered, b.requirementsCovered) / Math.max(1, new Set([...a.requirementsCovered, ...b.requirementsCovered]).size)
  // Jaccard sobre tokens significativos (título+escopo); sem evidência textual ⇒ 0.
  const setA = tokensConteudo(`${a.titulo} ${a.scope}`)
  const setB = tokensConteudo(`${b.titulo} ${b.scope}`)
  let comum = 0
  for (const t of setA) if (setB.has(t)) comum++
  const tituloSim = comum === 0 ? 0 : comum / Math.max(1, new Set([...setA, ...setB]).size)
  return Math.max(reqSim, tituloSim * 0.9) // requisito é evidência mais forte que texto de título/escopo.
}


/** Contagem zerada dos changeTypes — base mutável do diff em construção. */
function emptyCounts(): PlanReviewChangeCounts {
  return { fusao: 0, divisao: 0, adicao: 0, remocao: 0, ajuste_escopo_criterio: 0 }
}

// ---------------------------------------------------------------------------
// computePlanReviewDiff — ponto único da descrição da subtarefa
// ---------------------------------------------------------------------------

/** Calcula o diff estruturado entre plano do analista e plano revisado nos DOIS formatos vigentes. Determinístico; nunca lança com entrada malformada (plano ausente ⇒ beforeCount=afterCount=N do que existir, listas vazias). */
export function computePlanReviewDiff(analystPlan: unknown, revisedPlan: unknown): PlanReviewStructuredDiff {
  const antesList = normPlan(analystPlan)
  // skip/rejeitado ou parecer SEM plano (null/undefined/primitivo) ⇒ sem diff computável. Arrays e objetos seguem para o pareamento normal.
  if (revisedPlan == null || typeof revisedPlan !== 'object') {
    return { beforeCount: antesList.length, afterCount: antesList.length, added: [], removed: [], modified: [], changeTypes: emptyCounts(), fusions: [], splits: [] }
  }
  const depoisList = normPlan(revisedPlan)

  const added: PlanReviewDiffAddedItem[] = []
  const removed: PlanReviewDiffRemovedItem[] = []
  const modified: PlanReviewDiffModifiedItem[] = []
  const fusions: Array<{ fromSeqs: number[]; toSeq: number; justificativa: string | null }> = []
  const splits: Array<{ fromSeq: number; toSeqs: number[]; justificativa: string | null }> = []
  const counts = emptyCounts()

  // Plano idêntico em estrutura e conteúdo ⇒ zero mudanças (mesmo se seq/ordem diferirem apenas em campos não estruturais? NÃO — diff é sobre os campos comparados abaixo).
  let tudoIgual = antesList.length === depoisList.length && antesList.every((a, i) => a.seq === depoisList[i]?.seq && diffCamposEscopoCriterio(a, depoisList[i]!) == null)
  if (tudoIgual) {
    return { beforeCount: antesList.length, afterCount: depoisList.length, added, removed, modified, changeTypes: counts, fusions, splits }
  }

  // --- Passo 1: pareamento exato por seq (conteúdo igual ⇒ nada; diferente ⇒ ajuste de escopo/critério). ---
  // Índices posicionais já consumidos em cada lado (universos SEPARADOS do seq — ver NormSubtask.idx).
  const usadosAntesIdx = new Set<number>()
  const usadosDepoisIdx = new Set<number>()
  for (let di = 0; di < depoisList.length; di++) {
    const d = depoisList[di]!
    if (!Number.isInteger(d.seq)) continue
    const ai = antesList.findIndex((_a, i) => _a.seq === d.seq && !usadosAntesIdx.has(i))
    if (ai < 0) continue
    const par = antesList[ai]!
    usadosAntesIdx.add(ai)
    usadosDepoisIdx.add(di)
    const changedFields = diffCamposEscopoCriterio(par, d)
    if (changedFields != null) {
      modified.push({ beforeSeq: par.seq, afterSeq: d.seq, tituloAntes: par.titulo || `Sub ${par.seq}`, tituloDepois: d.titulo || `Sub ${d.seq}`, changedFields, justificativa: d.justificativa ?? null })
      counts.ajuste_escopo_criterio++
    }
  }

  // --- Passo 2 (heurística): fusões com evidência textual explícita OU união exata dos requisitos cobertos. ---
  const candidatosFusao = depoisList.filter((_d, di) => !usadosDepoisIdx.has(di)).map(d => ({ antes: antesList.filter((_a, i) => !usadosAntesIdx.has(i)), depois: d }))
  for (const c of candidatosFusao) {
    const tituloAlvoTokens = new Set(tokensConteudo(c.depois.titulo)) // evidência textual explícita no título do alvo ("A+B consolidadas").
    let grupo: NormSubtask[] = []
    for (const a of c.antes) {
      if (grupo.some(g => g.seq === a.seq)) continue // nunca duplicar no mesmo grupo.
      const referenciaExplicita = tituloAlvoTokens.size > 0 && [...tokensConteudo(a.titulo)].some(t => tituloAlvoTokens.has(t))
      if (!referenciaExplicita && intersecaoRequisitos(a.requirementsCovered, c.depois.requirementsCovered) === 0) continue
      const reqDoGrupo = [...new Set([...grupo.flatMap(g => g.requirementsCovered), ...a.requirementsCovered])]
      const alvoCobreUniaoExata = reqDoGrupo.length > 0 && reqDoGrupo.every(r => c.depois.requirementsCovered.includes(r)) && c.depois.requirementsCovered.every(r => reqDoGrupo.includes(r))
      if (referenciaExplicita || alvoCobreUniaoExata) grupo.push(a)
    }
    // Fusão exige CONSOLIDAÇÃO REAL: o alvo absorve os itens do grupo E a contagem cai.
    if (grupo.length < 2 || depoisList.length >= antesList.length - grupo.length + 1) continue
    fusions.push({ fromSeqs: grupo.map(g => g.seq), toSeq: c.depois.seq, justificativa: c.depois.justificativa ?? null })
    counts.fusao++
    for (const g of grupo) {
      usadosAntesIdx.add(g.idx)
      removed.push({ seq: g.seq, titulo: g.titulo || `Sub ${g.seq}`, completionKind: g.completionKind, requirementsCovered: g.requirementsCovered, reason: 'fusao', mergedIntoSeq: c.depois.seq })
    }
    usadosDepoisIdx.add(depoisList.indexOf(c.depois))
  }

  // --- Passo 3 (heurística): divisões com expansão de contagem e candidatos textualmente/requisitualmente próximos. ---
  for (let ai = 0; ai < antesList.length; ai++) {
    const a = antesList[ai]!
    if (!Number.isInteger(a.seq)) continue
    if (usadosAntesIdx.has(ai)) continue
    let candidatos = depoisList.filter((_d, di) => {
      if (usadosDepoisIdx.has(di)) return false
      const reqComum = intersecaoRequisitos(a.requirementsCovered, _d.requirementsCovered) > 0
      const tokensA = new Set(tokensConteudo(`${a.titulo} ${a.scope}`))
      // Texto próximo: ≥2 tokens de conteúdo compartilhados com a origem (evita falso-positivo por palavra solta).
      const comuns = [...tokensConteudo(`${_d.titulo} ${_d.scope}`)].filter(t => tokensA.has(t)).length
      const textoProximo = comuns >= 2 && tokensA.size > 0
      return (reqComum || textoProximo) && similaridade(_d, a) >= 0.35
    }).sort((x, y) => similaridade(y, a) - similaridade(x, a)).slice(0, 8)
    // Divisão exige ≥2 destinos com evidência forte; sem redução de contagem no mesmo par origem→destinos um item só se expande, nunca colapsa em múltiplos sem evidência.
    if (candidatos.length < 2) continue
    splits.push({ fromSeq: a.seq, toSeqs: candidatos.map(cd => cd.seq), justificativa: candidatos.find(cd => cd.justificativa != null)?.justificativa ?? null })
    counts.divisao++
    usadosAntesIdx.add(ai)
    removed.push({ seq: a.seq, titulo: a.titulo || `Sub ${a.seq}`, completionKind: a.completionKind, requirementsCovered: a.requirementsCovered })
    for (const cd of candidatos) {
      usadosDepoisIdx.add(depoisList.indexOf(cd))
      added.push({ seq: cd.seq, titulo: cd.titulo || `Sub ${cd.seq}`, completionKind: cd.completionKind, requirementsCovered: cd.requirementsCovered, justificativa: cd.justificativa ?? null, origin: 'divisao', sourceSeqs: [a.seq] })
    }
  }

  // --- Passo Fallback (determinístico): sem evidência textual/requisitos suficiente, classifica pela DELTA DE CONTAGEM. Fusão só quando há menos revisados do que analistas não pareados — evita falso-positivo por simples renumeração. ---
  const restantesAntesIdx: number[] = []
  for (let i = 0; i < antesList.length; i++) if (!usadosAntesIdx.has(i) && Number.isInteger(antesList[i]!.seq)) restantesAntesIdx.push(i)
  const restantesDepoisIdx: number[] = []
  for (let i = 0; i < depoisList.length; i++) if (!usadosDepoisIdx.has(i)) restantesDepoisIdx.push(i)
  if (restantesDepoisIdx.length > 0 && restantesDepoisIdx.length < restantesAntesIdx.length) {
    let cursor = 0
    for (let k = 0; k < restantesDepoisIdx.length && cursor < restantesAntesIdx.length; k++) {
      const alvo = depoisList[restantesDepoisIdx[k]!]!
      // Partition determinística dos remanescentes em N blocos contíguos proporcional às contagens.
      const restoAFTERK = restantesDepoisIdx.length - k - 1
      const tamanhoAlvoBloco = Math.max(2, Math.ceil((restantesAntesIdx.length - cursor) / (restoAFTERK + 1)))
      const fimBloco = Math.min(restantesAntesIdx.length, cursor + tamanhoAlvoBloco)
      const grupoRestante = restantesAntesIdx.slice(cursor, fimBloco).map(i => antesList[i]!)
      usadosDepoisIdx.add(restantesDepoisIdx[k]!)
      if (grupoRestante.length >= 2) {
        fusions.push({ fromSeqs: grupoRestante.map(g => g.seq), toSeq: alvo.seq, justificativa: alvo.justificativa ?? null })
        counts.fusao++
        for (const g of grupoRestante) { usadosAntesIdx.add(g.idx); removed.push({ seq: g.seq, titulo: g.titulo || `Sub ${g.seq}`, completionKind: g.completionKind, requirementsCovered: g.requirementsCovered, reason: 'fusao', mergedIntoSeq: alvo.seq }) }
      } // bloco de 1 item sem par não é fusão — os itens restantes caem na remoção pura do Passo 5.
      cursor = fimBloco
    }
  }

  // --- Passo 4: adição pura — revisados sem par e sem fusão/divisão atribuída. ---
  for (let i = 0; i < depoisList.length; i++) {
    const d = depoisList[i]!
    if (usadosDepoisIdx.has(i)) continue
    usadosDepoisIdx.add(i)
    added.push({ seq: d.seq, titulo: d.titulo || `Sub ${d.seq}`, completionKind: d.completionKind, requirementsCovered: d.requirementsCovered, justificativa: d.justificativa ?? null, origin: 'adicao' })
    counts.adicao++
  }

  // --- Passo 5: remoção pura — analistas sem par restante. ---
  for (let i = 0; i < antesList.length; i++) {
    const a = antesList[i]!
    if (usadosAntesIdx.has(i)) continue
    removed.push({ seq: a.seq, titulo: a.titulo || `Sub ${a.seq}`, completionKind: a.completionKind, requirementsCovered: a.requirementsCovered, reason: 'remocao', mergedIntoSeq: null })
    counts.remocao++
  }

  return { beforeCount: antesList.length, afterCount: depoisList.length, added, removed, modified, changeTypes: counts, fusions, splits }
}

// ---------------------------------------------------------------------------
// Assinatura durável de skip/rejeição (coluna task_plan_reviews.skip_assinatura VARCHAR(120), migration 0157)
// ---------------------------------------------------------------------------

const ASSINATURA_MAX_BYTES = 120

/** Trunca em BYTES preservando limite UTF-8 válido (regra canônica do repo — nunca .length). */
function truncateUtf8Bytes(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, 'utf8')
  if (buf.length <= maxBytes) return value
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end-- // não corta no meio de sequência multibyte.
  return buf.subarray(0, end).toString('utf8')
}

export interface PlanReviewSkipAssinaturaOutcomeView {
  reason?: unknown
  failureSignature?: unknown
}

const PLAN_REVIEW_SKIP_REASONS_LOCAIS: readonly string[] = ['capacity_wait', 'technical_failure', 'invalid_response', 'configuration']

/** Gera a assinatura estruturada e limitada a `VARCHAR(120)` persistível em `task_plan_reviews.skip_assinatura`: skip ⇒ `plan_review_skipped:<reason>` (+`:<failureSignature>` quando presente); rejeitado ⇒ `plan_review_rejected`; identico/alterado ⇒ null. */
export function buildPlanReviewSkipAssinatura(outcome: PlanReviewSkipAssinaturaOutcomeView | null | undefined, veredito: 'identico' | 'alterado' | 'skip' | 'rejeitado'): string | null {
  if (veredito !== 'skip' && veredito !== 'rejeitado') return null
  const rec = isRecord(outcome) ? outcome : {}
  if (veredito === 'rejeitado') return truncateUtf8Bytes('plan_review_rejected', ASSINATURA_MAX_BYTES)
  const reasonRaw = typeof rec.reason === 'string' ? rec.reason.trim() : ''
  const reason: PlanReviewSkipReasonLocal = PLAN_REVIEW_SKIP_REASONS_LOCAIS.includes(reasonRaw as never) ? (reasonRaw as PlanReviewSkipReasonLocal) : 'technical_failure'
  const failureSig = typeof rec.failureSignature === 'string' && rec.failureSignature.length > 0 ? rec.failureSignature : null
  const assinatura = failureSig != null ? `plan_review_skipped:${reason}:${failureSig}` : `plan_review_skipped:${reason}`
  return truncateUtf8Bytes(assinatura, ASSINATURA_MAX_BYTES)
}

// ---------------------------------------------------------------------------
// Formatação do chat da tarefa por veredito (entregável 2 — sem I/O aqui; quem publica é o consumidor)
// ---------------------------------------------------------------------------

export interface FormatPlanReviewChatInput {
  veredito: TaskPlanReviewVereditoLike | null | undefined
  /** Motivo persistido da rejeição (`task_plan_reviews.motivo_rejeicao`), exibido resumido no chat. */
  motivoRejeicao?: string | null
  diff?: PlanReviewStructuredDiff | null
  /** Assinatura estruturada (`buildPlanReviewSkipAssinatura`). */
  signature?: string | null
  /** Motivo legível do skip/rejeição. */
  reason?: string | null
  /** Resumo textual do revisor quando houver (`resumo_alteracoes`/justificativas agregadas). */
  resumoRevisor?: string | null
  /** Erro resumido registrado no outcome (skip técnico). */
  error?: string | null
}

type TaskPlanReviewVereditoLike = 'identico' | 'alterado' | 'skip' | 'rejeitado'

function truncarTexto(texto: string, maxChars = 400): string {
  const limpo = texto.trim()
  if (limpo.length <= maxChars) return limpo
  return `${limpo.slice(0, maxChars - 1)}…` // corte por caracteres com reticência explícita — seguro em bytes para qualquer coluna/chat.
}

const LABEL_MUDANCA: Record<PlanReviewChangeType, string> = { fusao: 'fusão', divisao: 'divisão', adicao: 'adição', remocao: 'remoção', ajuste_escopo_criterio: 'ajuste de escopo/critério' }

/** Monta o resumo legível das mudanças de um diff (usada no chat e nos testes de formatação). Retorna '' quando não há nada a listar. */
export function formatarResumoMudancas(diff: PlanReviewStructuredDiff): string {
  const partes: string[] = []
  for (const f of diff.fusions) {
    partes.push(`Fusão da ${f.fromSeqs.join('+')}${f.justificativa != null ? ` (${truncarTexto(f.justificativa, 200)})` : ''}`)
  }
  for (const s of diff.splits) {
    partes.push(`Divisão da ${s.fromSeq} em ${s.toSeqs.join(', ')}`)
  }
  for (const a of diff.added.filter(x => x.origin === 'adicao')) {
    partes.push(`Nova subtarefa ${a.seq}${a.titulo ? ` — ${truncarTexto(a.titulo, 120)}` : ''}${a.justificativa != null ? ` (${truncarTexto(a.justificativa, 200)})` : ''}`)
  }
  for (const r of diff.removed.filter(x => x.reason !== 'fusao')) {
    partes.push(r.mergedIntoSeq == null && r.reason === undefined ? `Removida a subtarefa ${r.seq}` : `Remoção da subtarefa ${r.seq}`)
  }
  if (diff.modified.length > 0) {
    const campos = [...new Set(diff.modified.flatMap(m => m.changedFields))]
    partes.push(`${diff.modified.length} ajuste(s) de escopo/critério (${campos.slice(0, 5).join(', ')})`)
  }
  return partes.map(p => `${p};`).join(' ').replace(/;$/, '.') || ''
}

/** Gera o texto publicado no chat da tarefa por veredito. RETORNA NULL EM 'identico' (obrigatório — nunca poluir o chat); resumo legível em 'alterado'; aviso claro com motivo/assinatura em 'skip'; aviso claro das invariantes violadas + resumo de motivoRejeicao em 'rejeitado'. */
export function formatPlanReviewChatMessage(input: FormatPlanReviewChatInput): string | null {
  const veredito = input.veredito ?? null
  if (veredito === 'identico') return null // silêncio obrigatório: revisão sem mudança não vai para o chat (telemetria interna cobre auditoria).

  if (veredito === 'alterado') {
    const diff = input.diff ?? null
    const cabecalho = diff != null ? `Plano revisado: ${diff.beforeCount} → ${diff.afterCount} subtarefas.` : 'Plano revisado.'
    const corpo = diff != null && (diff.added.length > 0 || diff.removed.length > 0 || diff.modified.length > 0) ? ` ${formatarResumoMudancas(diff)}` : ''
    const justificativa = typeof input.resumoRevisor === 'string' && input.resumoRevisor.trim().length > 0 && !/^nenhuma$/i.test(input.resumoRevisor.trim()) ? ` Justificativa do revisor: ${truncarTexto(input.resumoRevisor, 600)}` : ''
    return `${cabecalho}${corpo}${justificativa}`.trim()
  }

  if (veredito === 'skip') {
    const motivoLegivel = MOTIVO_SKIP_LEGIVEL[(typeof input.reason === 'string' ? input.reason : '') as keyof typeof MOTIVO_SKIP_LEGIVEL] ?? 'falha técnica não classificada'
    const assinaturaPart = typeof input.signature === 'string' && input.signature.length > 0 ? ` Assinatura: \`${input.signature}\`.` : ''
    const erroPart = typeof input.error === 'string' && input.error.trim().length > 0 ? ` Erro resumido: ${truncarTexto(input.error, 300)}` : ''
    return `⚠️ Revisão de plano pulada (${motivoLegivel}) — fail-open com o plano do analista; a tarefa segue normalmente sem revisão.${assinaturaPart}${erroPart}`
  }

  if (veredito === 'rejeitado') {
    const motivo = typeof input.motivoRejeicao === 'string' && input.motivoRejeicao.trim().length > 0 ? truncarTexto(input.motivoRejeicao, 500) : 'violação das invariantes de validação do parecer revisor'
    return `⚠️ Plano revisado rejeitado pelas invariantes de validação — fail-open com o plano do analista; a tarefa segue normalmente. Motivo: ${motivo}.`
  }

  return null // veredito nulo/desconhecido nunca publica no chat.
}

const MOTIVO_SKIP_LEGIVEL: Record<string, string> = {
  capacity_wait: 'espera por cota de capacidade excedeu o teto',
  technical_failure: 'falha técnica na sessão/execução do revisor',
  invalid_response: 'resposta inválida ou ilegível do modelo revisor',
  configuration: 'configuração indisponível (cadeia MONITOR vazia/ilegível)',
}
