/**
 * Contrato JSON `analista.revisao_plano` — validador estrutural COMPLEMENTAR
 * (funcionalidade 9, revisao-de-plano-analista, subtarefa 2470).
 *
 * Módulo PURO — zero I/O (sem fs, child_process, rede, banco, bus) e sem
 * import de outros módulos de review, no mesmo contrato de `structuralChecks.ts`.
 *
 * POR QUE EXISTE
 * O validador estrutural do motor (`validateJsonSchema` em
 * `motor-v3/src/analysis/AnalystReply.ts`) cobre apenas um subconjunto de JSON
 * Schema: `enum`, `oneOf`, `type`, `required`, `properties`, `items`,
 * `minItems`, `string` e `integer`. Ele NÃO cobre `maxItems`, `minimum`,
 * `pattern` nem nenhuma restrição de ORDEM/DEPENDÊNCIA. Este módulo cobre
 * explicitamente o que o validador estrutural não alcança:
 *
 * 1. `subtarefas` com 1..20 itens (o schema declara minItems/maxItems, mas o
 *    validador do motor ignora `maxItems` — a cota de 20 é re-checada aqui);
 * 2. `seq` estritamente crescente a partir de 1, sem buracos, duplicados ou
 *    fora de ordem (rejeita `[2,1]`, `[1,3]` sem 2, `[1,1]`, `[0,...]`);
 * 3. `depends_on` apenas com seqs MENORES que o próprio seq (rejeita
 *    dependência para frente, auto-dependência e seq inexistente);
 * 4. ausência de ciclo no grafo de dependências — consequência direta da regra
 *    anterior, mas validada explicitamente via DFS (cores branco/cinza/preto),
 *    porque o contrato é consumido por um modelo de linguagem e a defesa em
 *    profundidade é barata;
 * 5. `completion_kind` obrigatório em toda subtarefa, restrito aos 4 valores
 *    de `CompletionKind` (`code_change`, `analysis`, `no_code_change`,
 *    `external_operation` — espelho de `motor-v3/src/analysis/AnalystReply.ts`);
 * 6. lista vazia de subtarefas rejeitada (mínimo 1).
 *
 * Tipos básicos (objeto/array/string/inteiro, campos obrigatórios do schema)
 * continuam sendo responsabilidade do schema publicado + ajv/validateJsonSchema;
 * aqui eles são checados de forma defensiva apenas para o validador NUNCA
 * lançar exceção com entrada malformada — sempre retorna `{ ok, issues }`.
 */

export const PLAN_REVIEW_MIN_SUBTASKS = 1
export const PLAN_REVIEW_MAX_SUBTASKS = 20

/** Espelho local e estável de `CompletionKind` (AnalystReply.ts) — sem import cruzado. */
export const PLAN_REVIEW_COMPLETION_KINDS = [
  'code_change',
  'analysis',
  'no_code_change',
  'external_operation',
] as const

export type PlanReviewCompletionKind = (typeof PLAN_REVIEW_COMPLETION_KINDS)[number]

export interface PlanReviewValidationIssue {
  /** Caminho JSON-ish do problema, ex.: `$.subtarefas[1].depends_on`. */
  path: string
  message: string
}

export interface PlanReviewValidationResult {
  ok: boolean
  issues: PlanReviewValidationIssue[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

/**
 * Valida a resposta do revisor de plano (`analista.revisao_plano`) além do
 * que o validador estrutural cobre. Nunca lança: entradas malformadas geram
 * issues descritivas com `ok: false`.
 */
export function validatePlanReviewResponse(value: unknown): PlanReviewValidationResult {
  const issues: PlanReviewValidationIssue[] = []

  if (!isRecord(value)) {
    return { ok: false, issues: [{ path: '$', message: 'resposta deve ser um objeto JSON' }] }
  }

  const subtarefas = value.subtarefas
  if (!Array.isArray(subtarefas)) {
    issues.push({ path: '$.subtarefas', message: 'subtarefas deve ser uma lista' })
    return { ok: false, issues }
  }
  if (subtarefas.length < PLAN_REVIEW_MIN_SUBTASKS) {
    issues.push({
      path: '$.subtarefas',
      message: `plano sem subtarefas: mínimo de ${PLAN_REVIEW_MIN_SUBTASKS} subtarefa`,
    })
  }
  if (subtarefas.length > PLAN_REVIEW_MAX_SUBTASKS) {
    issues.push({
      path: '$.subtarefas',
      message: `plano com ${subtarefas.length} subtarefas: máximo de ${PLAN_REVIEW_MAX_SUBTASKS}`,
    })
  }

  // seq esperado: 1, 2, 3... estritamente crescente e sem buracos.
  let expectedSeq = 1
  const seqsExistentes = new Set<number>()
  const dependencias = new Map<number, number[]>()

  subtarefas.forEach((subtask, index) => {
    const path = `$.subtarefas[${index}]`
    if (!isRecord(subtask)) {
      issues.push({ path, message: 'subtarefa deve ser um objeto' })
      expectedSeq++
      return
    }

    const seq = subtask.seq
    if (!isPositiveInteger(seq)) {
      issues.push({ path: `${path}.seq`, message: `seq deve ser inteiro >= 1 (recebido: ${JSON.stringify(seq) ?? 'indefinido'})` })
    } else {
      if (seqsExistentes.has(seq)) {
        issues.push({ path: `${path}.seq`, message: `seq duplicado: ${seq}` })
      }
      seqsExistentes.add(seq)
      if (seq !== expectedSeq) {
        issues.push({
          path: `${path}.seq`,
          message: `seq fora de ordem: esperado ${expectedSeq}, recebido ${seq} (seq deve ser estritamente crescente a partir de 1, sem buracos)`,
        })
      }
      expectedSeq = Math.max(expectedSeq, seq) + 1

      const dependsOn = subtask.depends_on
      const deps: number[] = []
      if (!Array.isArray(dependsOn)) {
        issues.push({ path: `${path}.depends_on`, message: 'depends_on deve ser uma lista' })
      } else {
        for (const dep of dependsOn) {
          if (!isPositiveInteger(dep)) {
            issues.push({ path: `${path}.depends_on`, message: `depends_on deve conter apenas inteiros >= 1 (recebido: ${JSON.stringify(dep)})` })
            continue
          }
          deps.push(dep)
          if (dep >= seq) {
            issues.push({
              path: `${path}.depends_on`,
              message: `dependência inválida: seq ${seq} não pode depender de ${dep} (depends_on só aponta para seq anteriores; sem ciclo, sem auto-dependência)`,
            })
          } else if (!seqsExistentes.has(dep) && !subtarefas.some((other) => isRecord(other) && other.seq === dep)) {
            issues.push({ path: `${path}.depends_on`, message: `depends_on referencia seq ${dep} inexistente no plano` })
          }
        }
      }
      dependencias.set(seq, deps)
    }

    const completionKind = subtask.completion_kind
    if (completionKind === undefined) {
      issues.push({ path: `${path}.completion_kind`, message: 'completion_kind é obrigatório em toda subtarefa' })
    } else if (!PLAN_REVIEW_COMPLETION_KINDS.includes(completionKind as PlanReviewCompletionKind)) {
      issues.push({
        path: `${path}.completion_kind`,
        message: `completion_kind deve ser um de ${PLAN_REVIEW_COMPLETION_KINDS.join(', ')} (recebido: ${JSON.stringify(completionKind)})`,
      })
    }

    for (const field of ['titulo', 'scope'] as const) {
      if (!isNonEmptyString(subtask[field])) {
        issues.push({ path: `${path}.${field}`, message: `${field} deve ser uma string não vazia` })
      }
    }
    for (const field of ['acceptance_criteria', 'deliverables', 'requirements_covered'] as const) {
      const fieldValue = subtask[field]
      if (!Array.isArray(fieldValue) || fieldValue.length === 0) {
        issues.push({ path: `${path}.${field}`, message: `${field} deve ser uma lista com ao menos 1 item` })
      }
    }
    if (subtask.justificativa !== undefined && typeof subtask.justificativa !== 'string') {
      issues.push({ path: `${path}.justificativa`, message: 'justificativa deve ser string quando presente' })
    }
  })

  // Detecção explícita de ciclo no grafo depends_on (DFS com cores).
  // Com a regra "depends_on < seq" ciclos são impossíveis por construção; a
  // verificação existe porque o contrato é produzido por um modelo e a regra
  // pode ser violada em combinação com seqs fora de ordem aceitas acima.
  const cor = new Map<number, 'branco' | 'cinza' | 'preto'>()
  const pilha: number[] = []
  function visitar(no: number): boolean {
    cor.set(no, 'cinza')
    pilha.push(no)
    for (const dep of dependencias.get(no) ?? []) {
      const estado = cor.get(dep) ?? 'branco'
      if (estado === 'cinza') {
        const inicio = pilha.indexOf(dep)
        const trecho = [...pilha.slice(inicio >= 0 ? inicio : 0), no]
        issues.push({
          path: '$.subtarefas',
          message: `ciclo de dependências detectado: ${trecho.join(' -> ')}`,
        })
        pilha.pop()
        return false
      }
      if (estado === 'branco' && !visitar(dep)) {
        pilha.pop()
        return false
      }
    }
    pilha.pop()
    cor.set(no, 'preto')
    return true
  }
  for (const seq of dependencias.keys()) {
    if ((cor.get(seq) ?? 'branco') === 'branco') visitar(seq)
  }

  return { ok: issues.length === 0, issues }
}
