import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'

/**
 * PlanReviewPromptResolver — resolve por chave o prompt da etapa de revisão de
 * plano (`analista.revisao_plano`, funcionalidade 9 revisao-de-plano-analista),
 * substitui marcadores de forma tolerante e audita o uso em prompts_execucoes.
 *
 * Espelho de MonitorPromptResolver / ManagedAnalysisPromptResolver: a tabela de
 * prompts é a fonte da verdade — SEM fallback hardcoded e sem BUNDLED_PROMPT_DEFAULTS.
 * Prompt ausente/inativo é erro de configuração (`prompt_configuration_missing`) e
 * impede a execução da fase plan_review. A sessão do revisor e a chamada ao modelo
 * NÃO pertencem a este módulo (tarefas seguintes da funcionalidade).
 */

export const PLAN_REVIEW_PROMPT_KEY = 'analista.revisao_plano'

/** Fase registrada em prompts_execucoes.composicao_json (auditoria). */
export const PLAN_REVIEW_PHASE = 'plan_review' as const

/** Marcadores documentados do prompt v1 (seed migration 0155) — lista canônica exportada. */
export const PLAN_REVIEW_MARKERS = ['tarefa_titulo', 'tarefa_descricao', 'plano_analista', 'contexto_funcionalidade'] as const

export type PlanReviewMarkerName = (typeof PLAN_REVIEW_MARKERS)[number]

/** Placeholder explícito quando um marcador chega sem valor — nunca string vazia silenciosa. */
export function planReviewSemValorPlaceholder(marker: PlanReviewMarkerName | string): string {
  return `[SEM_VALOR:${marker}]`
}

export interface PlanReviewPromptMarkers {
  /** Título da tarefa principal → `{tarefa_titulo}`. */
  tarefaTitulo?: string
  /** Descrição original da tarefa (o pedido real) → `{tarefa_descricao}`. */
  tarefaDescricao?: string
  /** Contexto da funcionalidade em que a tarefa se insere → `{contexto_funcionalidade}`. */
  contextoFuncionalidade?: string
  /** Plano proposto pelo analista → `{plano_analista}`; objeto é serializado com JSON.stringify, aceita também pré-serializado como string. */
  planoAnalista?: unknown
}

export interface ResolvedPlanReviewPrompt {
  text: string
  promptId: number
  versionId: number
  executionRowId: number
  /** Schema do contrato vinculado à versão ativa (prompts_contratos_versoes.schema_json), quando houver. */
  contractSchema?: unknown
  /** Instruções do contrato vinculado (prompts_contratos_versoes.instrucoes), quando houver. */
  contractInstructions?: string
  /** Exemplo do contrato vinculado (prompts_contratos_versoes.exemplo_json), quando houver. */
  contractExample?: unknown
}

function render(template: string, values: Record<string, string>): string {
  return Object.entries(values).reduce((text, [marker, value]) => text.split(marker).join(value), template)
}

function valorTexto(valor: unknown): string {
  if (valor === null || valor === undefined) return ''
  return typeof valor === 'string' ? valor : JSON.stringify(valor) ?? ''
}

/** Substitui cada marcador documentado pelo valor informado; ausente/vazio ⇒ placeholder explícito `[SEM_VALOR:<marcador>]`. */
export function renderPlanReviewMarkers(text: string, markers: PlanReviewPromptMarkers): string {
  const valores: Record<PlanReviewMarkerName, string> = {
    tarefa_titulo: valorTexto(markers.tarefaTitulo),
    tarefa_descricao: valorTexto(markers.tarefaDescricao),
    plano_analista: valorTexto(markers.planoAnalista),
    contexto_funcionalidade: valorTexto(markers.contextoFuncionalidade),
  }
  return render(
    String(text),
    Object.fromEntries(PLAN_REVIEW_MARKERS.map(m => [`{${m}}`, valores[m].trim() || planReviewSemValorPlaceholder(m)])),
  )
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? {}
  try { return JSON.parse(value) } catch { return {} }
}

/** Porta mínima de persistência usada pelos testes com pool fake. */
export interface PlanReviewPromptPoolLike { query(sql: string, params?: unknown[]): Promise<unknown> }

type PlanReviewActiveRow = RowDataPacket & { prompt_id: number; version_id: number; contrato_versao_id?: number | null; texto?: string | null; schema_json?: unknown; instrucoes?: string | null; exemplo_json?: unknown }

/** Resolve a versão ativa do prompt `analista.revisao_plano`, substitui marcadores e audita em prompts_execucoes — sem fallback hardcoded. */
export class PlanReviewPromptResolver {
  constructor(private readonly pool: Pool | PlanReviewPromptPoolLike) {}

  async resolve(taskIdForAudit: string, markers: PlanReviewPromptMarkers): Promise<ResolvedPlanReviewPrompt> {
    const [rows] = await this.pool.query<Array<PlanReviewActiveRow>>(
      `SELECT p.id AS prompt_id, v.id AS version_id, cv.id AS contrato_versao_id, cv.instrucoes, cv.schema_json, cv.exemplo_json, v.texto
         FROM prompts_agentes p
         INNER JOIN prompts_versoes v ON v.id = p.versao_ativa_id
         LEFT JOIN prompts_contratos_versoes cv ON cv.id = v.contrato_versao_id
        WHERE p.chave = ? AND p.status = 'active' LIMIT 1`,
      [PLAN_REVIEW_PROMPT_KEY],
    ) as unknown as [Array<PlanReviewActiveRow>, unknown]
    const row = rows[0]
    if (!row?.texto || !String(row.texto).trim()) {
      throw new Error(`prompt_configuration_missing: prompt ativo não encontrado: ${PLAN_REVIEW_PROMPT_KEY}`)
    }

    const text = renderPlanReviewMarkers(String(row.texto), markers)

    const contratoVersaoIdRaw = Number(row.contrato_versao_id ?? NaN)
    const contratoVersaoId = Number.isInteger(contratoVersaoIdRaw) && contratoVersaoIdRaw > 0 ? contratoVersaoIdRaw : null

    const [result] = await this.pool.query<ResultSetHeader>(
      `INSERT INTO prompts_execucoes
         (prompt_id, versao_id, contrato_versao_id, chave, tarefa_id, fallback_usado, created_at)
       VALUES (?, ?, ?, ?, ?, 0, NOW())`,
      [Number(row.prompt_id), Number(row.version_id), contratoVersaoId, PLAN_REVIEW_PROMPT_KEY, taskIdForAudit],
    ) as unknown as [ResultSetHeader, unknown]

    await this.pool.query(
      'UPDATE prompts_execucoes SET prompt_final = ?, composicao_json = ? WHERE id = ?',
      [text, JSON.stringify({ key: PLAN_REVIEW_PROMPT_KEY, markers, ...(contratoVersaoId !== null ? { contratoVersaoId } : {}), phase: PLAN_REVIEW_PHASE }), result.insertId],
    )

    const contractInstructions = typeof row.instrucoes === 'string' && row.instrucoes.trim() ? row.instrucoes : undefined
    const contractExample = row.exemplo_json === null || row.exemplo_json === undefined ? undefined : jsonValue(row.exemplo_json)
    return {
      text,
      promptId: Number(row.prompt_id),
      versionId: Number(row.version_id),
      executionRowId: Number(result.insertId),
      contractSchema: jsonValue(row.schema_json),
      ...(contractInstructions !== undefined ? { contractInstructions } : {}),
      ...(contractExample !== undefined ? { contractExample } : {}),
    }
  }
}
