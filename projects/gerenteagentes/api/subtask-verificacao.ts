/** Resultado da verificação pós-subtarefa por subtarefa — task-p2-1379, subtarefa 1 (implementação real; correção pós-deploy do stub apontado pelo Monitor).
*
* Alimenta o botão "resultado da verificação" no detalhe da tarefa com todas as rodadas/opiniões registradas em `motor_subtask_reviews` para UMA subtarefa via junção lógica `(subtarefas.tarefa_id = :id) AND (subtarefas.seq = :seq)` (`subtarefa_id` é referência LÓGICA sem FK física — decisão 2 do cabeçalho da migration 0119). Módulo próprio seguindo o padrão de `api/calibracao-revisao.ts`: SQL canônica + tipos + normalização pura testável, zero imports NestJS/DB/rede (o `sql` do drizzle aqui é só o tagged template que monta a consulta parametrizada — sem conexão). Os parâmetros vão como placeholders do drizzle (bind do driver, nunca interpolação); zero linhas casando ⇒ array vazio (nunca erro), desejado tanto para "subtarefa nunca verificada" quanto para "task/subtarefa não existe". Ordenação estável round ASC → opinion_index ASC (empates por id). A projeção usa apenas colunas criadas na migration 0119 (nenhuma é nula na criação da tabela), então a mesma SQL funciona em banco com migrations posteriores. Tenant-scoping implícito na conexão do projeto (`dbDoMotor()`). Escopo EXCLUSIVO da revisão pós-subtarefa (`MOTOR_SUBTASK_REVIEW_ENABLED`): nenhum dado de verificação pós-deploy entra aqui.
*/

import { sql } from 'drizzle-orm';

// ---------------------------------------------------------------------------
// SQL canônica
// ---------------------------------------------------------------------------

/**
 * Query canônica — todas as rodadas/opiniões de revisão de UMA subtarefa.
 * Forma textual com placeholders `?` na ordem `[tarefaId, seq]`; o teste
 * `subtask-verificacao.spec.ts` trava a paridade com o objeto executável
 * produzido por `buildSubtaskVerificacaoQuery` (fonte única da SQL).
 *
 * Projeção deliberada: apenas as colunas que a UI lê (veredito, confianças,
 * resumo/motivos/orientação/justificativa do dev, arquivos alterados,
 * desfecho) + `created_at` para ordenação estável/exibição. `execution_id`,
 * `session_key`, `warnings` e os contadores de penalidade (critérios/
 * citações/effort) ficam de fora do contrato de leitura deste endpoint —
 * vivem no painel de calibração (`calibracao-revisao.ts`).
 */
export const SUBTASK_VERIFICACAO_SQL = `SELECT r.round,
       r.opinion_index,
       r.model,
       r.verdict,
       r.confidence,
       r.confidence_effective,
       r.summary,
       r.reasons,
       r.guidance,
       r.dev_justification,
       r.files_changed,
       r.effective_verdict,
       r.divergent,
       r.outcome,
       r.created_at
  FROM motor_subtask_reviews r
  JOIN subtarefas s ON s.id = r.subtarefa_id
 WHERE s.tarefa_id = ?
   AND s.seq = ?
 ORDER BY r.round ASC, r.opinion_index ASC, r.id ASC;`

/**
 * Monta a consulta executável (objeto `Sql` do drizzle) para
 * `db.execute()` em `dbDoMotor()`: mesmo texto de `SUBTASK_VERIFICACAO_SQL`
 * com `?` e `params = [tarefaId, seq]` — os valores seguem SEMPRE como
 * parâmetros preparados do driver, nunca interpolados na string.
 *
 * Guard de entrada: inteiros não-negativos (ids de tarefa/seq); valores
 * inválidos lançam antes de chegar ao banco.
 */
export function buildSubtaskVerificacaoQuery(tarefaId: number, seq: number) {
  if (!Number.isInteger(tarefaId) || tarefaId < 0) {
    throw new Error('tarefaId inválido para a consulta de verificação')
  }
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error('seq inválido para a consulta de verificação')
  }
  return sql`SELECT r.round,
       r.opinion_index,
       r.model,
       r.verdict,
       r.confidence,
       r.confidence_effective,
       r.summary,
       r.reasons,
       r.guidance,
       r.dev_justification,
       r.files_changed,
       r.effective_verdict,
       r.divergent,
       r.outcome,
       r.created_at
  FROM motor_subtask_reviews r
  JOIN subtarefas s ON s.id = r.subtarefa_id
 WHERE s.tarefa_id = ${tarefaId}
   AND s.seq = ${seq}
 ORDER BY r.round ASC, r.opinion_index ASC, r.id ASC`
}

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

/** Linha crua retornada pelo MySQL para `SUBTASK_VERIFICACAO_SQL`. */
export type SubtaskVerificacaoRow = {
  round?: number | string | null
  opinion_index?: number | string | null
  model?: string | null
  verdict?: string | null
  confidence?: number | string | null
  confidence_effective?: number | string | null
  summary?: string | null
  /** Coluna JSON: o driver pode devolver string, array ou NULL. */
  reasons?: unknown
  guidance?: string | null
  dev_justification?: string | null
  /** Coluna JSON: string, array ou NULL. */
  files_changed?: unknown
  effective_verdict?: string | null
  /** tinyint(1): o driver devolve 0/1 (ou true/false conforme flags). */
  divergent?: number | boolean | string | null
  outcome?: string | null
  created_at?: Date | string | null
}

/** Opinião normalizada exposta pelo endpoint (chaves camelCase que a UI lê). */
export type SubtaskVerificacaoItem = {
  /** Rodada da revisão (1-based). */
  round: number
  /** Índice da opinião dentro da rodada (1 = primeira; 2 = second opinion). */
  opinionIndex: number
  /** Veredito da própria opinião (`aprovado`/`reprovado`/`unavailable`). */
  verdict: string | null
  /** Modelo usado na opinião (NULL quando ausente). */
  model: string | null
  /** Confiança bruta da opinião (NULL quando ausente). */
  confidence: number | null
  /** Confiança efetiva (pós-penalidades); NULL em opiniões não-finais. */
  confidenceEffective: number | null
  /** Veredito efetivo da rodada; só a linha final de cada rodada carrega. */
  effectiveVerdict: string | null
  /** Rodada com opiniões divergentes (flag persistida pelo motor). */
  divergent: boolean
  summary: string | null
  /** Motivos (JSON `reasons`) como array de strings; NULL quando ausente. */
  reasons: string[] | null
  guidance: string | null
  /** Justificativa do dev em caso de reprovação (coluna `dev_justification`). */
  devJustification: string | null
  /** Arquivos alterados (JSON `files_changed`); NULL quando ausente. */
  filesChanged: unknown[] | null
  /** Desfecho posterior da entrega (`survived`/`regressed`/NULL pendente). */
  outcome: string | null
  /** `created_at` da linha em ISO-8601; NULL quando ausente/inválida. */
  criadoEm: string | null
}

// ---------------------------------------------------------------------------
// Normalização pura
// ---------------------------------------------------------------------------

/** Converte valor do driver (number/string/null) em número finito ou null. */
function paraNumero(valor: unknown): number | null {
  if (valor === null || valor === undefined) return null
  const n = Number(valor)
  return Number.isFinite(n) ? n : null
}

/** Contagem do driver: number/string/null → inteiro (null/inválido → 0). */
function paraContagem(valor: unknown): number {
  return Math.max(0, Math.round(paraNumero(valor) ?? 0))
}

/** Texto do driver: string preservada (trim só para detectar vazio), não-string → String(); null/undefined → null. */
function paraTexto(valor: unknown): string | null {
  if (valor === null || valor === undefined) return null
  if (typeof valor === 'string') return valor
  return String(valor)
}

/** tinyint/boolean do driver → booleano estrito (0/'0'/false/null → false). */
function paraBooleano(valor: unknown): boolean {
  if (valor === null || valor === undefined) return false
  if (typeof valor === 'boolean') return valor
  if (typeof valor === 'number') return valor !== 0
  if (typeof valor === 'string') return valor !== '' && valor !== '0'
  return Boolean(valor)
}

/**
 * Coluna JSON do driver → array. O mysql2 pode devolver o valor já parseado
 * (array) ou como texto JSON; string que não faz parse vira array-unitário
 * com o texto bruto (robustez — nunca lança). NULL/ausente ⇒ null.
 */
function paraArrayJson(valor: unknown): unknown[] | null {
  if (valor === null || valor === undefined) return null
  if (Array.isArray(valor)) return valor
  if (typeof valor === 'string') {
    const texto = valor.trim()
    if (texto === '') return null
    try {
      const parsed: unknown = JSON.parse(texto)
      return Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      return [valor]
    }
  }
  return [valor]
}

/** `reasons` é JSON de strings; normaliza cada item para string. */
function paraReasons(valor: unknown): string[] | null {
  const arr = paraArrayJson(valor)
  if (arr === null) return null
  return arr.map((item) => (typeof item === 'string' ? item : String(item)))
}

/** Date/string do driver → ISO-8601; inválido/ausente ⇒ null (nunca lança). */
function paraIso(valor: unknown): string | null {
  if (valor === null || valor === undefined) return null
  if (valor instanceof Date) {
    return Number.isNaN(valor.getTime()) ? null : valor.toISOString()
  }
  if (typeof valor === 'string') {
    const data = new Date(valor)
    return Number.isNaN(data.getTime()) ? null : data.toISOString()
  }
  return null
}

/**
 * Normaliza as linhas da consulta em `SubtaskVerificacaoItem[]`:
 *  - valores do driver (number|string|null) viram inteiros/números/textos,
 *    preservando NULL onde o SQL devolve NULL (ex.: `effective_verdict` em
 *    opinião não-final, `confidence_effective` ausente, `outcome` pendente);
 *  - colunas JSON (`reasons`, `files_changed`) são parseadas com robustez;
 *  - `divergent` (tinyint) vira booleano estrito;
 *  - a ordem das linhas é preservada (o SQL ordena round → opinion_index → id).
 * Zero linhas ⇒ array vazio — nunca erro.
 */
export function montarSubtaskVerificacao(
  rows: readonly SubtaskVerificacaoRow[],
): SubtaskVerificacaoItem[] {
  return rows.map((row) => ({
    round: paraContagem(row.round),
    opinionIndex: paraContagem(row.opinion_index),
    verdict: paraTexto(row.verdict),
    model: paraTexto(row.model),
    confidence: paraNumero(row.confidence),
    confidenceEffective: paraNumero(row.confidence_effective),
    effectiveVerdict: paraTexto(row.effective_verdict),
    divergent: paraBooleano(row.divergent),
    summary: paraTexto(row.summary),
    reasons: paraReasons(row.reasons),
    guidance: paraTexto(row.guidance),
    devJustification: paraTexto(row.dev_justification),
    filesChanged: paraArrayJson(row.files_changed),
    outcome: paraTexto(row.outcome),
    criadoEm: paraIso(row.created_at),
  }))
}
