import { createHash } from 'node:crypto'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
// Subtarefa 1 da tarefa monitor-solucoes-contagem-reuso-1 (2026-12-23): assinatura
// determinística por classe vive no FailureSignature compartilhado.
import { computeStableErrorSignature } from '../shared/failureSignature.js'

/**
 * Catálogo de soluções do Monitor (task-p2-1180 — "documentação de soluções").
 *
 * Implementa o contrato de serviço sobre `motor_error_solutions` e
 * `motor_solution_applications` (migration 0014, docs/MONITOR-REGISTRO-SOLUCOES.md):
 *
 * - `normalizeErrorSignature(texto)` — minusculo, colapso de whitespace,
 *   remoção de UUIDs/paths/timestamps e SHA1; variantes do mesmo erro
 *   (ids/caminhos/horas diferentes) produzem a mesma assinatura.
 * - Assinatura determinística por classe (`computeStableErrorSignature`,
 *   tarefa monitor-solucoes-contagem-reuso-1): material estável = categoria/
 *   block_reason normalizados + token do FailureSignature compartilhado sobre o
 *   texto disponível; a prosa livre fica só em `error_summary`. Texto legível é
 *   preservado e variantes do mesmo erro convergem para UMA linha.
 * - `registerResolution(...)` — upsert com dedupe por assinatura: duplicado
 *   incrementa `resolved_count`, atualiza `last_resolved_at` e os campos da
 *   solução vigente na linha existente (sem criar linha nova); idempotente por
 *   `block_event_id` — re-registrar o MESMO bloqueio não conta duas vezes.
 * - `lookupSimilar(...)` — top 5 soluções conhecidas: assinatura exata primeiro,
 *   depois correspondências por categoria/texto ordenadas das mais recentes.
 * - `recordApplication(...)` — histórico de aplicações (tarefa/subtarefa onde
 *   a solução resolveu, `used_existing`).
 *
 * **Contrato de robustez (requisito):** nenhum método lança exceção para o
 * chamador. Falha de registro/aplicação é logada como warning e o fluxo do
 * Monitor segue — o registro jamais pode travar o desbloqueio de uma tarefa.
 * `registerResolution`/`lookupSimilar` retornam `null` em falha;
 * `recordApplication` retorna `false`.
 */

// ---------------------------------------------------------------------------
// Normalização da assinatura
// ---------------------------------------------------------------------------

/** UUID canônico (8-4-4-4-12 hex), já em texto minúsculo. */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
/** Caminho POSIX com 2+ segmentos (`/a/b`, `~/a/b`, `./a/b`, URLs parciais). */
const POSIX_PATH_RE = /(?:~|\.)?(?:\/[\w.\-@]+){2,}/g
/** Caminho Windows (`c:\users\foo\bar.txt`). */
const WINDOWS_PATH_RE = /[a-z]:(?:\\[\w.\-$@]+)+/g
/** Data ISO-8601 com ou sem hora/timezone (`2026-12-02`, `2026-12-02t19:27:00-03:00`). */
const ISO_TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}(?:[t ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:z|[+-]\d{2}:?\d{2})?)?/g
/** Relógio puro `hh:mm:ss` (sem colar em frações de segundos/hex já tratados). */
const CLOCK_RE = /(?<![\d:])\d{1,2}:\d{2}:\d{2}(?![\d:])/g

/**
 * Normaliza o texto de um erro e devolve a assinatura SHA1 usada como chave
 * de dedupe/recorrência no catálogo.
 *
 * Ordem intencional: UUIDs → paths → timestamps. Paths contêm datas e horas
 * que devem ser absorvidas pelo placeholder de caminho; se timestamps fossem
 * primeiro, o `<ts>` inserido quebraria o padrão de caminho.
 */
export function normalizeErrorSignature(texto: string): string {
  const raw = typeof texto === 'string' ? texto : String(texto ?? '')
  const normalized = raw
    .toLowerCase()
    .replace(UUID_RE, '<uuid>')
    .replace(WINDOWS_PATH_RE, '<path>')
    .replace(POSIX_PATH_RE, '<path>')
    .replace(ISO_TIMESTAMP_RE, '<ts>')
    .replace(CLOCK_RE, '<ts>')
    .replace(/\s+/g, ' ')
    .trim()
  return createHash('sha1').update(normalized).digest('hex')
}

// ---------------------------------------------------------------------------
// Tipos públicos
// ---------------------------------------------------------------------------

export interface RegisterResolutionInput {
  /** Texto resumido do erro (base da assinatura quando `signature` ausente). */
  erro: string
  /** Resumo simplificado da solução que resolveu o problema. */
  solucao: string
  /** Causa raiz detalhada (opcional). */
  causa?: string | null
  /** Correção aplicada em detalhe (opcional). */
  correcao?: string | null
  /** Agente que resolveu. */
  agente?: string | null
  /** Modelo usado na resolução. */
  modelo?: string | null
  /** Classificação (model, git, db, queue, infra...). */
  category?: string | null
  /** Tarefa que originou o registro. */
  task_id?: string | number | null
  /** Subtarefa que originou o registro. */
  subtask_id?: string | number | null
  /** Motivo do bloqueio relacionado, se houver. */
  block_reason?: string | null
  /** Evento de bloqueio relacionado, se houver. Chave de idempotência do registro. */
  block_event_id?: string | number | null
  /**
   * Assinatura pré-computada (SHA1 hex). Quando ausente/inválida, a assinatura
   * determinística é derivada da CLASSE (`category` + `block_reason` + token do
   * FailureSignature compartilhado sobre `erro`) — não mais da prosa livre.
   */
  signature?: string | null
}

export interface RegisterResolutionResult {
  /** `id` da linha do catálogo (nova ou incrementada). */
  solution_id: number
  /** true quando uma linha nova foi criada; false quando houve dedupe. */
  created: boolean
  /** Valor efetivo de `resolved_count` após a operação. */
  resolved_count: number
  /** Assinatura SHA1 usada no dedupe. */
  signature: string
}

export interface LookupSimilarInput {
  /** Termo(s) de busca por texto (LIKE em resumo do erro/solução). */
  termos?: string | string[] | null
  /** Filtra/ranqueia por categoria. */
  category?: string | null
  /** Assinação exata procurada primeiro, quando conhecida. */
  signature?: string | null
  /** Máximo de resultados (limitado a 5 pelo contrato do catálogo). */
  limit?: number
}

export interface SolutionCatalogRow extends RowDataPacket {
  id: number
  error_signature: string
  error_summary: string
  solution_summary: string
  cause_detail: string | null
  correction_detail: string | null
  category: string | null
  resolved_by_agent: string | null
  resolved_by_model: string | null
  source_task_id: string | null
  source_subtask_id: number | null
  block_reason: string | null
  resolved_count: number
  first_seen_at: string | Date | null
  last_resolved_at: string | Date | null
}

export interface RecordApplicationInput {
  /** id da solução do catálogo (`motor_error_solutions.id`). */
  solution_id: number | string
  /**
   * Id do bloqueio que motivou a aplicação (subtarefa 2 da tarefa
   * monitor-solucoes-contagem-reuso-1). Persistido em `applied_block_event_id`
   * e usado como chave de dedupe do incremento de reuso por bloqueio.
   */
  applied_block_event_id?: string | number | null
  /** Tarefa onde a solução foi aplicada. */
  task_id?: string | number | null
  /** Subtarefa onde a solução foi aplicada. */
  subtask_id?: string | number | null
  /** true quando reaproveitou solução já catalogada. */
  used_existing?: boolean | number | null
  /** Agente que aplicou. */
  agente?: string | null
  /** Modelo usado na aplicação. */
  modelo?: string | null
  /** Observação do registro (evidência, link para a solução na tarefa). */
  note?: string | null
}

const SOLUTION_COLUMNS = `id, error_signature, error_summary, solution_summary, cause_detail,
   correction_detail, category, resolved_by_agent, resolved_by_model,
   source_task_id, source_subtask_id, block_reason, resolved_count,
   first_seen_at, last_resolved_at`

const MAX_RESULTS = 5

// ---------------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------------

export class MonitorSolutionCatalog {
  constructor(private readonly pool: Pool) {}

  /**
   * Registra uma resolução com dedupe por assinatura determinística.
   *
   * Ordem: (1) idempotência por `block_event_id` — linha do catálogo já existe
   * para o MESMO bloqueio → retorna sem tocar em nada; (2) assinatura derivada
   * da CLASSE (`category` + `block_reason` + token do FailureSignature sobre o
   * texto), ou override explícito quando `signature` é SHA1 hex válido;
   * (3) linha existente para a assinatura → `UPDATE` único que incrementa
   * `resolved_count`, move `last_resolved_at` para agora, preenche
   * `block_event_id` ausente e substitui os campos da solução vigente.
   * Assinatura nova → `INSERT` com `resolved_count = 1`. A prosa livre fica só
   * em `error_summary`; variantes do mesmo erro convergem para UMA linha.
   *
   * Nunca lança: falha de consulta/escrita → `console.warn` + retorno `null`.
   */
  async registerResolution(input: RegisterResolutionInput): Promise<RegisterResolutionResult | null> {
    try {
      const erro = text(input.erro, 500)
      const solucao = text(input.solucao)
      if (!erro || !solucao) {
        console.warn('[MonitorSolutionCatalog] registerResolution ignorado: erro/solucao vazios', JSON.stringify({ task_id: input.task_id ?? null, subtask_id: input.subtask_id ?? null }))
        return null
      }
      // Idempotência por block_event_id: o mesmo bloqueio re-registrado não pode
      // contar duas vezes — retorna a linha já existente sem tocar em nada.
      const blockEventIdNum = nullableNumericId(input.block_event_id)
      if (blockEventIdNum != null) {
        const [byBlock] = await this.pool.query<Array<RowDataPacket & { id: number | string; resolved_count: number | string }>>(
          `SELECT id, resolved_count FROM motor_error_solutions
            WHERE block_event_id = ? AND error_signature IS NOT NULL
            ORDER BY last_resolved_at DESC, id DESC LIMIT 1`,
          [blockEventIdNum],
        )
        const alreadyRegistered = byBlock[0]
        if (alreadyRegistered) {
          return {
            solution_id: Number(alreadyRegistered.id),
            created: false,
            resolved_count: Number(alreadyRegistered.resolved_count ?? 0),
            signature: resolveRegisterSignature(input, erro),
          }
        }
      }

      // Assinatura determinística por classe (override explícito em formato
      // SHA1 hex ainda é aceito; sem ele deriva de category/block_reason + token).
      const signature = resolveRegisterSignature(input, erro)

      const [existing] = await this.pool.query<Array<RowDataPacket & { id: number | string; resolved_count: number | string }>>(
        `SELECT id, resolved_count FROM motor_error_solutions
          WHERE error_signature = ?
          ORDER BY last_resolved_at DESC, id DESC LIMIT 1`,
        [signature],
      )
      const found = existing[0]

      if (found) {
        const nextCount = Number(found.resolved_count ?? 0) + 1
        await this.pool.query<ResultSetHeader>(
          `UPDATE motor_error_solutions
              SET solution_summary = ?, cause_detail = ?, correction_detail = ?,
                  category = COALESCE(?, category),
                  resolved_by_agent = ?, resolved_by_model = ?,
                  block_reason = COALESCE(?, block_reason),
                  block_event_id = COALESCE(block_event_id, ?),
                  resolved_count = resolved_count + 1,
                  last_resolved_at = NOW()
            WHERE id = ?`,
          [
            solucao,
            nullableText(input.causa),
            nullableText(input.correcao),
            nullableText(input.category, 80),
            nullableText(input.agente, 100),
            nullableText(input.modelo, 120),
            nullableText(input.block_reason, 120),
            blockEventIdNum,
            Number(found.id),
          ],
        )
        return { solution_id: Number(found.id), created: false, resolved_count: nextCount, signature }
      }

      const [result] = await this.pool.query<ResultSetHeader>(
        `INSERT INTO motor_error_solutions
           (error_signature, error_summary, solution_summary, cause_detail, correction_detail,
            category, resolved_by_agent, resolved_by_model, source_task_id, source_subtask_id,
            block_event_id, block_reason, resolved_count, first_seen_at, last_resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())`,
        [
          signature,
          erro,
          solucao,
          nullableText(input.causa),
          nullableText(input.correcao),
          nullableText(input.category, 80),
          nullableText(input.agente, 100),
          nullableText(input.modelo, 120),
          nullableText(input.task_id, 80),
          nullableNumericId(input.subtask_id),
          nullableNumericId(input.block_event_id),
          nullableText(input.block_reason, 120),
        ],
      )
      const insertId = Number((result as { insertId?: number | string } | undefined)?.insertId ?? 0)
      return { solution_id: insertId, created: true, resolved_count: 1, signature }
    } catch (error) {
      // Registro jamais bloqueia o fluxo do Monitor (contrato da subtarefa 2).
      console.warn('[MonitorSolutionCatalog] falha ao registrar solucao:', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /**
   * Busca soluções conhecidas para um problema: assinatura exata primeiro,
   * depois correspondências por categoria/termos de texto, das mais recentes.
   * Top 5 garantido. Nunca lança: falha de consulta → `console.warn` + `null`
   * (o chamador trata `null` como "catálogo indisponível" e segue a análise).
   */
  async lookupSimilar(input: LookupSimilarInput = {}): Promise<SolutionCatalogRow[] | null> {
    try {
      const limit = clampLimit(input.limit)
      const merged: SolutionCatalogRow[] = []
      const seen = new Set<number>()

      const signature = /^[0-9a-f]{40}$/i.test(String(input.signature ?? ''))
        ? String(input.signature).toLowerCase()
        : null

      if (signature) {
        const [rows] = await this.pool.query<SolutionCatalogRow[]>(
          `SELECT ${SOLUTION_COLUMNS} FROM motor_error_solutions
            WHERE error_signature = ?
            ORDER BY last_resolved_at DESC, id DESC LIMIT ${limit}`,
          [signature],
        )
        for (const row of rows) {
          if (!seen.has(row.id)) { seen.add(row.id); merged.push(row) }
        }
      }

      const category = nullableText(input.category, 80)
      const terms = termsFrom(input.termos)
      if (merged.length < limit && (category || terms.length > 0)) {
        const or: string[] = []
        const params: unknown[] = []
        if (category) {
          or.push('category = ?')
          params.push(category)
        }
        for (const term of terms) {
          or.push('(error_summary LIKE ? OR solution_summary LIKE ? OR cause_detail LIKE ? OR correction_detail LIKE ?)')
          const like = `%${likeEscape(term)}%`
          params.push(like, like, like, like)
        }
        const remaining = limit - merged.length
        const [rows] = await this.pool.query<SolutionCatalogRow[]>(
          `SELECT ${SOLUTION_COLUMNS} FROM motor_error_solutions
            WHERE (${or.join(' OR ')})
            ORDER BY COALESCE(last_resolved_at, created_at) DESC, resolved_count DESC, id DESC
            LIMIT ${remaining}`,
          params,
        )
        for (const row of rows) {
          if (merged.length >= limit) break
          if (!seen.has(row.id)) { seen.add(row.id); merged.push(row) }
        }
      }

      return merged.slice(0, MAX_RESULTS)
    } catch (error) {
      console.warn('[MonitorSolutionCatalog] falha na consulta de solucoes:', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /**
   * Registra a aplicação de uma solução (nova ou reaproveitada) em uma
   * tarefa/subtarefa. Nunca lança: falha → `console.warn` + `false`.
   */
  async recordApplication(input: RecordApplicationInput): Promise<boolean> {
    try {
      const solutionId = Number(input.solution_id)
      if (!Number.isInteger(solutionId) || solutionId <= 0) {
        console.warn('[MonitorSolutionCatalog] recordApplication ignorado: solution_id invalido', String(input.solution_id ?? null))
        return false
      }
      const usedExisting = input.used_existing === true || Number(input.used_existing) === 1 ? 1 : 0
      // Subtarefa 2 da tarefa monitor-solucoes-contagem-reuso-1: persiste o id
      // do bloqueio que motivou a aplicação — trilha de dedupe do incremento de
      // reuso por bloqueio (`applied_block_event_id`, migration 0015).
      const appliedBlockEventId = nullableNumericId(input.applied_block_event_id)
      await this.pool.query<ResultSetHeader>(
        `INSERT INTO motor_solution_applications
           (solution_id, task_id, subtask_id, used_existing, applied_block_event_id, agent_name, model, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          solutionId,
          nullableText(input.task_id, 80),
          nullableNumericId(input.subtask_id),
          usedExisting,
          appliedBlockEventId,
          nullableText(input.agente, 100),
          nullableText(input.modelo, 120),
          nullableText(input.note),
        ],
      )
      return true
    } catch (error) {
      console.warn('[MonitorSolutionCatalog] falha ao registrar aplicacao:', error instanceof Error ? error.message : String(error))
      return false
    }
  }

  /**
   * Subtarefa 2 da tarefa monitor-solucoes-contagem-reuso-1: incrementa a
   * contagem de reuso (`resolved_count` + `last_resolved_at`) da linha que foi
   * REAPLICADA quando o Monitor resolveu um bloqueio usando uma solução já
   * catalogada (`used_existing = 1`). Idempotência por bloqueio: só incrementa
   * se ainda não existir aplicação anterior com o mesmo par
   * `(solution_id, applied_block_event_id)` — segunda entrega do MESMO
   * block_event_id não conta duas vezes. O incremento da própria resolução nova
   * continua sendo responsabilidade exclusiva do `registerResolution`
   * (assinatura determinística da subtarefa 1), então nunca há dupla contagem:
   * este método atua APENAS no caminho de reuso.
   *
   * **Ordem de chamada obrigatória:** deve ser invocado ANTES do
   * `recordApplication` do mesmo par `(solution_id, applied_block_event_id)`.
   * Quando chamado depois do INSERT, a própria aplicação recém-gravada faz a
   * checagem de dedupe retornar total > 0 e o incremento é abortado — motivo da
   * correção pós-deploy que moveu a chamada no MonitorResolutionConsumer.
   *
   * Best-effort por contrato do catálogo: qualquer falha é logada como warning e
   * retornam-se `false`/`null`; jamais propaga exceção ao chamador.
   */
  async recordReapplicationCount(input: {
    solution_id?: number | string | null
    /** Id do bloqueio que motivou o reuso (chave de dedupe). */
    block_event_id?: string | number | null
  }): Promise<boolean> {
    try {
      const solutionId = Number(input.solution_id)
      if (!Number.isInteger(solutionId) || solutionId <= 0) {
        console.warn('[MonitorSolutionCatalog] recordReapplicationCount ignorado: solution_id invalido', JSON.stringify({ solution_id: input.solution_id ?? null }))
        return false
      }
      // Sem id de bloqueio não há chave de dedupe confiável: pular o incremento
      // evita contar duas vezes a mesma ocorrência em redelivery sem id.
      const blockEventId = nullableNumericId(input.block_event_id)
      if (blockEventId == null) return false

      const [prior] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total FROM motor_solution_applications
          WHERE solution_id = ? AND applied_block_event_id = ?`,
        [solutionId, blockEventId],
      )
      if (Number(prior[0]?.total ?? 0) > 0) return false // já contabilizado para este bloqueio

      const [result] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_error_solutions
            SET resolved_count = resolved_count + 1,
                last_resolved_at = NOW()
          WHERE id = ?`,
        [solutionId],
      )
      return Number((result as { affectedRows?: number | string } | undefined)?.affectedRows ?? 0) > 0
    } catch (error) {
      console.warn('[MonitorSolutionCatalog] falha ao incrementar reuso:', error instanceof Error ? error.message : String(error))
      return false
    }
  }
}

/**
 * Assinatura usada no dedupe/recorrência: override explícito quando for SHA1
 * hex válido; senão a assinatura determinística por classe. Extraída como
 * helper puro para o caminho de idempotência reportar exatamente a mesma
 * assinatura sem recomputação divergente.
 */
function resolveRegisterSignature(input: RegisterResolutionInput, erro: string): string {
  return /^[0-9a-f]{40}$/i.test(String(input.signature ?? ''))
    ? String(input.signature).toLowerCase()
    : computeStableErrorSignature({ category: input.category ?? null, blockReason: input.block_reason ?? null, text: erro })
}

// ---------------------------------------------------------------------------
// Helpers puros
// ---------------------------------------------------------------------------

function text(value: unknown, maxLength?: number): string {
  if (value == null) return ''
  const s = String(value).replace(/\s+/g, ' ').trim()
  return maxLength ? s.slice(0, maxLength) : s
}

function nullableText(value: unknown, maxLength?: number): string | null {
  const s = text(value, maxLength)
  return s || null
}

/** Normaliza um id numérico não-negativo (ou string numérica) para `number`; inválido → null. */
export function parseNullableNumericId(value: unknown): number | null {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 ? n : null
}

function nullableNumericId(value: unknown): number | null {
  return parseNullableNumericId(value)
}

function clampLimit(limit: number | undefined): number {
  if (limit == null) return MAX_RESULTS
  const n = Math.floor(Number(limit))
  if (!Number.isFinite(n) || n <= 0) return MAX_RESULTS
  return Math.min(n, MAX_RESULTS)
}

/** Termos de busca: até 5 trechos relevantes (frase inteira ou lista). */
function termsFrom(termos: string | string[] | null | undefined): string[] {
  const raw = Array.isArray(termos) ? termos : termos != null ? String(termos).split(/\s+/) : []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const t = text(item, 100).toLowerCase()
    if (!t || t.length < 3 || seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length >= 5) break
  }
  return out
}

/** Escapa curingas do LIKE (o escape padrão do MySQL é a barra invertida). */
function likeEscape(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}
