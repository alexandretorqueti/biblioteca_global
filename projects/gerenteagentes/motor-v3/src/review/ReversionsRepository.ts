// ---------------------------------------------------------------------------
// ReversionsRepository — persistência de reversões registradas em
// `reversoes_registradas` (task reversao-formalizada-tarefas-deployadas-1,
// subtarefa 2373/1, migration 0144).
//
// POR QUE
//   Não existia caminho formalizado na aplicação para registrar a reversão de
//   uma entrega já deployada (verificado no controller e nas telas em
//   2026-12-24). Enquanto a reversão fosse fato externo (o script manual de
//   deploy da infra), o sinal V7 do ReviewOutcomeReconciler dependia de sorte e as
//   taxas de sobrevivência saíam infladas por viés de seleção
//   (docs/REVISAO-ANALISTA-SUBTAREFAS.md §8). Esta camada grava o FATO
//   registrado (quem, quando, motivo, sha opcional) e o expõe para a
//   reavaliação imediata dos outcomes — consumers vêm na subtarefa seguinte.
//
// LIMITE DE CAMADA (decisão explícita do escopo da tarefa)
//   Reversão REGISTRADA != rollback técnico EXECUTADO pela app. Este módulo é
//   puramente de persistência: NÃO importa nada de `src/deploy/`, NÃO invoca
//   scripts de deploy da infraestrutura, NÃO spawn processo. Ações sobre o ambiente
//   pertencem a outras subtarefas e consumirão estes registros como insumo.
//
// PRESERVAÇÃO EXATA (aceite da subtarefa)
//   `motivo`, `commit_sha` e `registrador` são gravados e devolvidos
//   exatamente como recebidos. Estouro de limite de coluna é ERRO EXPLÍCITO
//   do chamador — nunca truncate silencioso (lição da classe "Data too long"
//   de 2026-12-07: limites MySQL são em BYTES para TEXT; VARCHAR limita por
//   caracteres). `created_at` vem do banco (DEFAULT CURRENT_TIMESTAMP), lido
//   de volta após o INSERT para o chamador receber o valor persistido.
//
// Padrão de porta `query` (compatível com mysql2 Pool/PoolConnection e fakes
// de teste no formato `[rows, fields]`), o mesmo de `AgentSessionRegistry.ts`
// / `ReviewExecutionLease.ts`.
// ---------------------------------------------------------------------------

import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'

/** Tabela da migration 0144. */
export const REVERSOES_REGISTRADAS_TABLE = 'reversoes_registradas'

/** Limite em bytes da coluna `motivo` (TEXT = 65535 bytes; lição 2026-12-07). */
export const MOTIVO_MAX_BYTES = 65_535
/** Limite em caracteres de `commit_sha` (varchar(64)). */
export const COMMIT_SHA_MAX_CHARS = 64
/** Limite em caracteres de `registrador` (varchar(255)). */
export const REGISTRADOR_MAX_CHARS = 255

/** Porta mínima de banco (compatível com pool/conexão mysql2 e fakes). */
export interface ReversionsDb {
  query(sql: string, params?: unknown[]): Promise<unknown>
}

/** Linha persistida de `reversoes_registradas` (formateada para o domínio). */
export interface ReversaoRegistrada {
  id: number
  tarefaId: number
  /** NULL = reversão da tarefa inteira; número = de uma subtarefa específica. */
  subtarefaId: number | null
  motivo: string
  commitSha: string | null
  registrador: string | null
  /** Valor persistido pelo banco (DEFAULT CURRENT_TIMESTAMP). */
  createdAt: Date
}

/** Entrada do registro de reversão (payload do chamador). */
export interface RegistrarReversaoInput {
  tarefaId: number
  subtarefaId?: number | null
  motivo: string
  commitSha?: string | null
  registrador?: string | null
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** Extrai as linhas de um resultado no formato mysql2 (`[rows, fields]`) ou array direto. */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) {
    const first = result[0]
    if (Array.isArray(first)) return first as T[]
    // Fake pools podem devolver as linhas diretamente como array.
    return result as T[]
  }
  return []
}

/** Extrai `insertId` de um INSERT no formato mysql2 (`[result, fields]`). */
function insertIdOf(result: unknown): number {
  const first = Array.isArray(result) ? result[0] : result
  const value = (first as Partial<ResultSetHeader> | null | undefined)?.insertId
  return typeof value === 'number' ? value : 0
}

/**
 * Valida a entrada e converte para a tupla de colunas da tabela. Erro explícito
 * em violação de contrato (nunca truncar): ver bloco PRESERVAÇÃO EXATA acima.
 */
function toColumns(input: RegistrarReversaoInput): {
  tarefaId: number
  subtarefaId: number | null
  motivo: string
  commitSha: string | null
  registrador: string | null
} {
  if (!isPositiveInt(input?.tarefaId)) {
    throw new TypeError('ReversionsRepository: tarefa_id deve ser inteiro positivo')
  }
  const subtarefaId = input.subtarefaId ?? null
  if (subtarefaId !== null && !isPositiveInt(subtarefaId)) {
    throw new TypeError('ReversionsRepository: subtarefa_id deve ser inteiro positivo ou NULL')
  }
  if (typeof input.motivo !== 'string' || input.motivo.trim() === '') {
    throw new TypeError('ReversionsRepository: motivo e obrigatorio (nao pode ser vazio)')
  }
  if (Buffer.byteLength(input.motivo, 'utf8') > MOTIVO_MAX_BYTES) {
    throw new TypeError(
      `ReversionsRepository: motivo excede ${MOTIVO_MAX_BYTES} bytes da coluna TEXT (${Buffer.byteLength(input.motivo, 'utf8')} bytes)`,
    )
  }
  const commitSha = input.commitSha ?? null
  if (commitSha !== null) {
    if (typeof commitSha !== 'string' || commitSha.trim() === '') {
      throw new TypeError('ReversionsRepository: commit_sha deve ser texto nao-vazio ou NULL')
    }
    if (Array.from(commitSha).length > COMMIT_SHA_MAX_CHARS) {
      throw new TypeError(`ReversionsRepository: commit_sha excede ${COMMIT_SHA_MAX_CHARS} caracteres`)
    }
  }
  const registrador = input.registrador ?? null
  if (registrador !== null) {
    if (typeof registrador !== 'string') {
      throw new TypeError('ReversionsRepository: registrador deve ser texto ou NULL')
    }
    if (Array.from(registrador).length > REGISTRADOR_MAX_CHARS) {
      throw new TypeError(`ReversionsRepository: registrador excede ${REGISTRADOR_MAX_CHARS} caracteres`)
    }
  }
  return { tarefaId: input.tarefaId, subtarefaId, motivo: input.motivo, commitSha, registrador }
}

const SELECT_COLUMNS =
  '`id`, `tarefa_id`, `subtarefa_id`, `motivo`, `commit_sha`, `registrador`, `created_at`'

/** Ordem determinística: mais recente primeiro; empate de segundo -> por id. */
const ORDER_RECENT_FIRST = 'ORDER BY `created_at` DESC, `id` DESC'

function mapRow(row: RowDataPacket): ReversaoRegistrada {
  return {
    id: Number(row.id),
    tarefaId: Number(row.tarefa_id),
    subtarefaId: row.subtarefa_id === null || row.subtarefa_id === undefined ? null : Number(row.subtarefa_id),
    motivo: String(row.motivo),
    commitSha: row.commit_sha === null || row.commit_sha === undefined ? null : String(row.commit_sha),
    registrador: row.registrador === null || row.registrador === undefined ? null : String(row.registrador),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
  }
}

/**
 * Repositório de `reversoes_registradas` (migration 0144): insert do registro
 * de reversão + listagem por tarefa e por subtarefa. Camada de pura
 * persistência — nenhuma execução de deploy/rollback existe aqui (limite do
 * escopo da task reversao-formalizada-tarefas-deployadas-1).
 */
export class ReversionsRepository {
  constructor(private readonly db: ReversionsDb) {}

  /**
   * Registra uma reversão e devolve a linha exatamente como persistida
   * (incluindo `created_at` gerado pelo banco).
   */
  async registrar(input: RegistrarReversaoInput): Promise<ReversaoRegistrada> {
    const cols = toColumns(input)
    const result = await this.db.query(
      `INSERT INTO \`${REVERSOES_REGISTRADAS_TABLE}\`
         (\`tarefa_id\`, \`subtarefa_id\`, \`motivo\`, \`commit_sha\`, \`registrador\`)
       VALUES (?, ?, ?, ?, ?)`,
      [cols.tarefaId, cols.subtarefaId, cols.motivo, cols.commitSha, cols.registrador],
    )
    const id = insertIdOf(result)
    const readback = await this.db.query(
      `SELECT ${SELECT_COLUMNS} FROM \`${REVERSOES_REGISTRADAS_TABLE}\` WHERE \`id\` = ?`,
      [id],
    )
    const stored = rowsOf<RowDataPacket>(readback)
    if (stored.length !== 1) {
      throw new Error(`ReversionsRepository: INSERT nao retornou linha legivel (id=${id})`)
    }
    return mapRow(stored[0]!)
  }

  /** Reversões da tarefa (inteira e de subtarefas), mais recentes primeiro. */
  async listarPorTarefa(tarefaId: number): Promise<ReversaoRegistrada[]> {
    if (!isPositiveInt(tarefaId)) {
      throw new TypeError('ReversionsRepository: tarefa_id deve ser inteiro positivo')
    }
    const rows = await this.db.query(
      `SELECT ${SELECT_COLUMNS} FROM \`${REVERSOES_REGISTRADAS_TABLE}\`
        WHERE \`tarefa_id\` = ? ${ORDER_RECENT_FIRST}`,
      [tarefaId],
    )
    return rowsOf<RowDataPacket>(rows).map(mapRow)
  }

  /** Reversões registradas para uma subtarefa específica, mais recentes primeiro. */
  async listarPorSubtarefa(subtarefaId: number): Promise<ReversaoRegistrada[]> {
    if (!isPositiveInt(subtarefaId)) {
      throw new TypeError('ReversionsRepository: subtarefa_id deve ser inteiro positivo')
    }
    const rows = await this.db.query(
      `SELECT ${SELECT_COLUMNS} FROM \`${REVERSOES_REGISTRADAS_TABLE}\`
        WHERE \`subtarefa_id\` = ? ${ORDER_RECENT_FIRST}`,
      [subtarefaId],
    )
    return rowsOf<RowDataPacket>(rows).map(mapRow)
  }
}

/** Fábrica explícita para composition roots (pool ou conexão/transação). */
export function createReversionsRepository(db: Pool | PoolConnection): ReversionsRepository {
  return new ReversionsRepository(db as ReversionsDb)
}
