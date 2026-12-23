export interface PlannedSubtask {
  seq: number
  titulo: string
  scope: string
  acceptanceCriteria: string[]
  deliverables: string[]
  requirementsCovered: string[]
  dependsOn: number[]
  completionKind: CompletionKind
  completionKindInference?: { reason: string }
}

export type CompletionKind = 'code_change' | 'analysis' | 'external_operation' | 'no_code_change'

/**
 * Limite da coluna `subtarefas.titulo` (varchar(200)). Títulos maiores que o
 * limite fazem o INSERT do plano falhar com ER_DATA_TOO_LONG e derrubam a
 * análise inteira (todas as tentativas), mesmo com plano válido.
 */
export const SUBTASK_TITLE_MAX_LENGTH = 200

/**
 * Garante que o título de subtarefa caiba em `subtarefas.titulo`.
 * Corta em limite de palavra (quando possível) e sufixa com reticência.
 * A contagem usa code points (spread), alinhada à semântica de caracteres
 * do varchar utf8mb4 no MySQL.
 */
export function clampSubtaskTitle(titulo: string, maxLength: number = SUBTASK_TITLE_MAX_LENGTH): string {
  const normalized = titulo.trim().replace(/\s+/g, ' ')
  const characters = [...normalized]
  if (characters.length <= maxLength) return normalized
  const budget = maxLength - 1 // reserva 1 caractere para a reticência
  let cut = characters.slice(0, budget).join('')
  const lastSpace = cut.lastIndexOf(' ')
  if (lastSpace >= Math.floor(budget / 2)) cut = cut.slice(0, lastSpace)
  return `${cut.trimEnd()}…`
}

const validationVerb = /\b(?:validar|verificar|checar|conferir|testar)\b/i

// Sinais de alteração de código (verbos de criação/modificação). Incidente
// subtarefa 1902 / task-p2-1206 (2026-12-07): scopes de DEV quase sempre contêm
// passos de validação ("conferir", "validar apply/revert"); o verbo de validação
// sozinho classificava a subtarefa como 'analysis' (noCode), pulando a preparação
// do ambiente e a integração do código. Verbos de alteração PRECEDEM os de
// validação: criar/alterar código + validar o resultado = code_change.
// Falso-positivo para code_change é benigno (gate aceita ::NO_CHANGES:: com
// evidência); falso-positivo para analysis perde a entrega silenciosamente.
const codeChangeVerb = /\b(?:criar|crie|adicionar|adicione|acrescentar|acrescente|alterar|altere|implementar|implemente|escrever|escreva|remover|remova|excluir|exclua|atualizar|atualize|corrigir|corrija|refatorar|refatore|modificar|modifique|incluir|inclua|ajustar|ajuste|desenvolver|desenvolva|construir|construa|gerar|gere|renomear|renomeie)\b/i

export interface PlanCoverage {
  requirements: Array<{ id: string; description: string }>
  coverage: Array<{ requirement: string; coveredBy: number[] }>
}

/**
 * Roteamento cross-project opcional do veredito verification (contrato v13,
 * task-p2-1047). Presente quando o analista conclui que o trabalho pertence a
 * OUTRO projeto (caso real task-p6-1029: "o problema não é do Admin; é da
 * Biblioteca Global — packages/ui").
 */
export interface VerificationRouting {
  targetProjectSlug: string
  recommendedTitle?: string
  diagnosis?: string
}

export type AnalysisOutcome =
  | { kind: 'plan'; subtasks: PlannedSubtask[]; coverage: PlanCoverage }
  | { kind: 'verification'; verdict: string; summary: string; evidence: string[]; routing?: VerificationRouting }
  | { kind: 'questions'; summary: string; questions: string[] }

/**
 * Remove blocos de reasoning/thinking que modelos de linguagem podem vazar
 * na resposta (ex.: gpt-5.6-terra com reasoning ativo). Os formatos cobertos
 * são tags XML (`<thinking>...</thinking>`, `<reasoning>...</reasoning>`) e
 * blocos Markdown fenced (```thinking ... ```, ```reasoning ... ```).
 *
 * A sanitização é conservadora: remove SOMENTE blocos estruturados conhecidos.
 * Texto livre de reasoning sem marcadores não é removido — nesse caso, o
 * parser de JSON já falha naturalmente e a falha é classificada pelo
 * `isModelUnavailable` do ConsoleAnalystRunner.
 */
export function sanitizeModelResponse(content: string): string {
  let cleaned = content
  // Tags XML de reasoning/thinking (com ou sem atributos)
  cleaned = cleaned.replace(/<(?:thinking|reasoning|internal_reasoning|chain_of_thought)\b[^>]*>[\s\S]*?<\/(?:thinking|reasoning|internal_reasoning|chain_of_thought)>/gi, '')
  // Blocos Markdown fenced de reasoning/thinking
  cleaned = cleaned.replace(/```(?:thinking|reasoning|internal)\b[\s\S]*?```/gi, '')
  // Normaliza quebras de linha excessivas após remoção de blocos
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n')
  return cleaned.trim()
}

export function parseAnalystReply(content: string, contractSchema?: unknown, taskType?: string): AnalysisOutcome {
  const candidates = extractJsonObjects(sanitizeModelResponse(content))
  if (candidates.length === 0) {
    // Diagnóstico: a resposta pode ser puramente reasoning/thinking sem JSON
    const trimmed = content.trim()
    if (trimmed.length > 0 && candidates.length === 0) {
      throw new Error(`Resposta do analista não contém JSON (conteúdo recebido: ${trimmed.length} caracteres, possível vazamento de reasoning/thinking do modelo)`)
    }
    throw new Error('Resposta do analista não contém JSON')
  }
  let parsed: unknown
  let lastParseError: unknown
  // A resposta pode mencionar objetos/código antes do contrato final. Prefira
  // o último objeto válido com a assinatura de análise esperada.
  for (const jsonText of [...candidates].reverse()) {
    try {
      const candidate = JSON.parse(jsonText) as unknown
      if (isRecord(candidate) && isAnalysisReply(candidate)) {
        parsed = candidate
        break
      }
    } catch (error) {
      lastParseError = error
    }
  }
  if (parsed === undefined) {
    throw new Error(`JSON do analista inválido: ${lastParseError instanceof Error ? lastParseError.message : 'nenhum objeto possui a assinatura esperada'}`)
  }
  if (!isRecord(parsed)) throw new Error('Resposta do analista não é um objeto JSON')
  inferMissingCompletionKinds(parsed)
  if (contractSchema) validateJsonSchema(parsed, contractSchema)

  if (parsed.kind === 'perguntas' || Array.isArray(parsed.perguntas)) {
    const questions = Array.isArray(parsed.perguntas) ? parsed.perguntas.map(String).map(value => value.trim()).filter(Boolean) : []
    if (questions.length === 0) throw new Error('Analista pediu clarificação sem perguntas válidas')
    return { kind: 'questions', summary: typeof parsed.resumo === 'string' ? parsed.resumo.trim() : '', questions }
  }

  if (parsed.kind === 'verification' || parsed.kind === 'verificacao') {
    const verdict = String(parsed.verdict ?? parsed.parecer ?? '').trim()
    const summary = String(parsed.summary ?? parsed.resumo ?? '').trim()
    const evidence = strings(parsed.evidence ?? parsed.evidencias)
    if (!verdict || !summary) throw new Error('Resultado de verificação incompleto')
    const routing = parseVerificationRouting(parsed.routing)
    return { kind: 'verification', verdict, summary, evidence, ...(routing ? { routing } : {}) }
  }

  if (normalizeTaskType(taskType) === 'verificacao') {
    throw new Error('Tarefa de verificação clara deve retornar resultado direto, não subtarefas')
  }

  if (!Array.isArray(parsed.subtarefas) || parsed.subtarefas.length === 0) throw new Error('Analista não retornou subtarefas')
  const subtasks = parsed.subtarefas.map((value, index) => {
    if (!isRecord(value)) throw new Error(`Subtarefa ${index + 1} inválida`)
    const titulo = typeof value.titulo === 'string' ? clampSubtaskTitle(value.titulo) : ''
    const scope = typeof value.scope === 'string' ? value.scope.trim() : ''
    const acceptanceCriteria = strings(value.acceptance_criteria)
    const deliverables = strings(value.deliverables)
    const requirementsCovered = strings(value.requirements_covered)
    if (!titulo || !scope || acceptanceCriteria.length === 0 || deliverables.length === 0) {
      throw new Error(`Subtarefa ${index + 1} incompleta`)
    }
    return {
      seq: integer(value.seq, index + 1), titulo, scope, acceptanceCriteria,
      deliverables, requirementsCovered, dependsOn: integers(value.depends_on),
      completionKind: value.completion_kind as CompletionKind,
      ...(typeof value.completion_kind_inference_reason === 'string'
        ? { completionKindInference: { reason: value.completion_kind_inference_reason } } : {}),
    }
  })

  if (!Array.isArray(parsed.requirements) || !Array.isArray(parsed.coverage)) {
    throw new Error('Plano sem requirements ou coverage')
  }
  const requirements = parsed.requirements.map(value => {
    if (!isRecord(value)) throw new Error('Requisito inválido')
    return { id: String(value.id ?? '').trim(), description: String(value.description ?? '').trim() }
  })
  const coverage = parsed.coverage.map(value => {
    if (!isRecord(value)) throw new Error('Cobertura inválida')
    return {
      // Contratos publicados antes do v3 usavam estes aliases. A
      // normalização mantém a migração compatível sem substituir o contrato.
      requirement: String(value.requirement ?? value.requirement_id ?? '').trim(),
      coveredBy: integers(value.covered_by ?? value.subtasks),
    }
  })
  if (requirements.some(item => !item.id || !item.description) || coverage.some(item => !item.requirement || item.coveredBy.length === 0)) {
    throw new Error('Matriz de cobertura incompleta')
  }
  const requirementIds = new Set(requirements.map(item => item.id))
  const sequences = new Set(subtasks.map(item => item.seq))
  if (sequences.size !== subtasks.length) throw new Error('Sequências de subtarefas duplicadas')
  if (coverage.some(item => !requirementIds.has(item.requirement) || item.coveredBy.some(seq => !sequences.has(seq)))) {
    throw new Error('Matriz de cobertura referencia requisito ou subtarefa inexistente')
  }
  if (requirements.some(requirement => !coverage.some(item => item.requirement === requirement.id))) {
    throw new Error('Matriz de cobertura não cobre todos os requisitos')
  }
  return { kind: 'plan', subtasks, coverage: { requirements, coverage } }
}

/**
 * Interpreta o campo OPCIONAL `routing` do veredito verification (contrato v13).
 *
 * Decisão registrada (task-p2-1047, subtarefa 1): `routing` presente com
 * `target_project_slug` ausente/inválido é REJEITADO com erro claro — não
 * degradado silenciosamente — porque o slug é o dado essencial para o Motor
 * propor/criar a tarefa no projeto de destino; perdê-lo em silêncio repetiria
 * o problema do caso 1029 (recomendação cross-project enterrada). A rejeição
 * cai no fluxo de correção do ConsoleAnalystRunner (o mesmo modelo recebe o
 * erro e reenvia a resposta). `routing` ausente mantém compatibilidade plena
 * com respostas v12 (sem routing).
 *
 * verificacao-confirmada-gera-correcao-1 (subtarefa 1, caso real 1347): o slug
 * pode ser IGUAL ao do projeto de origem — veredito que confirma defeito no
 * próprio projeto roteia a correção para o MESMO projeto (decisão: reusar
 * `target_project_slug`, sem campo novo no contrato). O parse não distingue
 * os casos; quem resolve destino==origem é o applyVerificationRouting.
 */
function parseVerificationRouting(value: unknown): VerificationRouting | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new Error('routing do veredito verification deve ser um objeto JSON')
  const slug = value.target_project_slug
  if (typeof slug !== 'string' || slug.trim() === '') {
    throw new Error('routing.target_project_slug é obrigatório (string não vazia) quando routing está presente no veredito verification')
  }
  const recommendedTitle = optionalString(value.recommended_title, 'routing.recommended_title')
  const diagnosis = optionalString(value.diagnosis, 'routing.diagnosis')
  return {
    targetProjectSlug: slug.trim(),
    ...(recommendedTitle ? { recommendedTitle } : {}),
    ...(diagnosis ? { diagnosis } : {}),
  }
}

/** Campo opcional de routing: ausente/vazio é omitido; tipo inválido é rejeitado. */
function optionalString(value: unknown, field: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(`${field} deve ser string quando presente no routing do veredito verification`)
  return value.trim()
}

/** Compatibiliza respostas de contratos anteriores sem aceitar classificação inválida. */
function inferMissingCompletionKinds(reply: Record<string, any>): void {
  if (!Array.isArray(reply.subtarefas)) return
  for (const value of reply.subtarefas) {
    if (!isRecord(value) || Object.prototype.hasOwnProperty.call(value, 'completion_kind')) continue
    const normalizedText = `${String(value.titulo ?? '')} ${String(value.scope ?? '')}`
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    const hasCodeChange = codeChangeVerb.test(normalizedText)
    const isValidation = !hasCodeChange && validationVerb.test(normalizedText)
    value.completion_kind = isValidation ? 'analysis' : 'code_change'
    value.completion_kind_inference_reason = hasCodeChange
      ? 'completion_kind ausente; título ou scope contém verbo de alteração de código (precede verbos de validação)'
      : isValidation
        ? 'completion_kind ausente; título ou scope contém verbo de validação'
        : 'completion_kind ausente; título e scope não contêm verbo de validação'
  }
}

/** Extrai todos os objetos balanceados; o chamador escolhe a assinatura válida. */
function extractJsonObjects(content: string): string[] {
  const source = content.trim()
  const objects: string[] = []
  let start = -1
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (start < 0) {
      if (character !== '{') continue
      start = index
      depth = 1
      continue
    }
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
      continue
    }
    if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) {
        objects.push(source.slice(start, index + 1))
        start = -1
        inString = false
        escaped = false
      }
    }
  }
  return objects
}

function isAnalysisReply(value: Record<string, any>): boolean {
  return value.kind === 'perguntas' || value.kind === 'verification' || value.kind === 'verificacao'
    || Array.isArray(value.perguntas) || Array.isArray(value.subtarefas)
}

function normalizeTaskType(value: string | undefined): string {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
}

/** Validador do subconjunto de JSON Schema usado pelos contratos publicados. */
function validateJsonSchema(value: unknown, schema: unknown, path = '$'): void {
  if (!isRecord(schema)) return
  if (Array.isArray(schema.enum) && !schema.enum.some(item => item === value)) {
    throw new Error(`${path} deve ser um dos valores permitidos`)
  }
  if (Array.isArray(schema.oneOf)) {
    const errors: string[] = []
    for (const option of schema.oneOf) {
      try { validateJsonSchema(value, option, path); return } catch (error) { errors.push(String((error as Error).message)) }
    }
    throw new Error(`Resposta não atende a nenhuma assinatura do contrato: ${errors.join(' | ')}`)
  }
  if (schema.type === 'object') {
    if (!isRecord(value)) throw new Error(`${path} deve ser objeto`)
    for (const field of Array.isArray(schema.required) ? schema.required.map(String) : []) {
      if (!(field in value)) throw new Error(`${path}.${field} é obrigatório`)
    }
    if (isRecord(schema.properties)) {
      for (const [field, childSchema] of Object.entries(schema.properties)) {
        if (field in value) validateJsonSchema(value[field], childSchema, `${path}.${field}`)
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Error(`${path} deve ser array`)
    if (Number(schema.minItems ?? 0) > value.length) throw new Error(`${path} deve ter ao menos ${schema.minItems} item(ns)`)
    if (schema.items) value.forEach((item, index) => validateJsonSchema(item, schema.items, `${path}[${index}]`))
  } else if (schema.type === 'string' && typeof value !== 'string') {
    throw new Error(`${path} deve ser string`)
  } else if (schema.type === 'integer' && !Number.isInteger(value)) {
    throw new Error(`${path} deve ser inteiro`)
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).map(item => item.trim()).filter(Boolean) : []
}

function integers(value: unknown): number[] {
  return Array.isArray(value) ? value.map(Number).filter(Number.isInteger) : []
}

function integer(value: unknown, fallback: number): number {
  const result = Number(value ?? fallback)
  if (!Number.isInteger(result) || result < 1) throw new Error('Sequência de subtarefa inválida')
  return result
}
