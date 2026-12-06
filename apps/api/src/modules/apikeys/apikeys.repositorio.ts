/**
 * Repositório da tabela `api_keys` (tarefa macro #11, posição 12/14,
 * subtarefa 1 — UC-10/REQ-NF-007).
 *
 * Persistência do MODELO de API key de serviço: o texto puro da key nunca
 * passa por aqui — apenas o SHA-256 hex (`token_hash`, UNIQUE, lookup de
 * autenticação) e o ponteiro do cofre (`chave_ref`, convenção
 * `apikey/<id>/token`). A cópia cifrada do token vive na tabela `cofre`,
 * escrita pelo `CofreService` (REQ-NF-005/REQ-I-006), nunca por este
 * repositório. Todo SQL é estático com placeholders `?`; `escopos` viaja como
 * JSON serializado em parâmetro.
 *
 * `audit_log` é append-only via helper canônico (`common/logs/audit-sql`) —
 * payload só com metadados (label, escopos, ponteiro), nunca token/hash.
 *
 * Produção: pool do banco do projeto via `PROJECT_DB_FACTORY` (CrudModule é
 * @Global — mesmo padrão de contas/cofre). Spec: memória, zero MySQL.
 */
import type { ProjectDbFactory } from "../crud/project-db.factory"
import { executorDoDb, type ExecutorSql } from "../cofre/cofre-repositorio"
import { inserirAuditLog, type EventoAuditoriaLog } from "../../common/logs/audit-sql"

export const APIKEYS_REPOSITORIO_RESOLVEDOR = Symbol("APIKEYS_REPOSITORIO_RESOLVEDOR")

/** Vocabulário de auditoria do ciclo de vida da API key. */
export const ENTIDADE_API_KEYS = "api_keys"
export const ACAO_APIKEY_CRIADA = "apikey_criada"
export const ACAO_APIKEY_ROTACIONADA = "apikey_rotacionada"
export const ACAO_APIKEY_REVOGADA = "apikey_revogada"

// ============================================================================
// Projeções e portas
// ============================================================================

/** Linha da tabela `api_keys` — `tokenHash` é hash, jamais o valor. */
export interface LinhaApiKey {
  id: number
  label: string
  tokenHash: string
  escopos: string[] | null
  ativo: boolean
  criadoEm: Date
  ultimoUsoAt: Date | null
  revogadoAt: Date | null
  /** Ponteiro do cofre (`apikey/<id>/token`) ou null — nunca o segredo. */
  chaveRef: string | null
}

export interface InsercaoApiKey {
  label: string
  tokenHash: string
  escopos: string[] | null
  chaveRef: string | null
}

export interface RepositorioApiKeys {
  /** INSERT da key (sempre `ativo=true`); devolve a linha criada. */
  inserir(input: InsercaoApiKey): Promise<LinhaApiKey>
  buscarPorId(id: number): Promise<LinhaApiKey | null>
  /**
   * Lookup de autenticação (hook da subtarefa da API para agentes): hash →
   * linha; null quando o token não corresponde a nenhuma key (inclui key
   * rotacionada — o hash antigo deixa de existir na tabela).
   */
  buscarPorTokenHash(tokenHash: string): Promise<LinhaApiKey | null>
  /**
   * Carimba `ultimo_uso_at = NOW()` em key viva (autenticação da API de
   * agentes). False se inexistente/revogada — o chamador NUNCA falha a
   * request por um carimbo de uso mal-sucedido (disponibilidade > métrica).
   */
  marcarUso(id: number): Promise<boolean>
  /** Listagem para gestão/admin — todas as linhas, ordem determinística. */
  listar(): Promise<LinhaApiKey[]>
  /**
   * Grava o PONTEIRO do cofre após o INSERT (a chave canônica
   * `apikey/<id>/token` depende do id gerado). Só ponteiro — nunca valor.
   */
  gravarChaveRef(id: number, chaveRef: string): Promise<boolean>
  /**
   * ROTAÇÃO: troca `token_hash` (+ `chave_ref`) com guarda
   * `revogado_at IS NULL` — invalida o token anterior imediatamente.
   * False se a linha não existe ou foi revogada em corrida.
   */
  gravarRotacao(input: {
    id: number
    tokenHash: string
    chaveRef: string
  }): Promise<boolean>
  /**
   * REVOGAÇÃO: `ativo=false` + `revogado_at=now()` com guarda
   * `revogado_at IS NULL` (idempotência decidida no service). False se
   * inexistente ou já revogada.
   */
  gravarRevogacao(id: number): Promise<boolean>
  /** INSERT append-only em `audit_log` (helper canônico compartilhado). */
  registrarAudit(evento: EventoAuditoriaLog): Promise<void>
}

/** Mapeia um projeto para o repositório do seu banco (ProjectDbFactory). */
export interface ResolvedorDeRepositorioApiKeys {
  paraProjeto(projetoId: number): Promise<RepositorioApiKeys>
}

// ============================================================================
// MySQL (produção)
// ============================================================================

const COLUNAS =
  "id, label, token_hash, escopos, ativo, criado_em, ultimo_uso_at, revogado_at, chave_ref"

const SQL_INSERIR = `INSERT INTO api_keys (label, token_hash, escopos, chave_ref)
  VALUES (?, ?, ?, ?)`

const SQL_BUSCAR_POR_ID = `SELECT ${COLUNAS} FROM api_keys WHERE id = ? LIMIT 1`

const SQL_BUSCAR_POR_HASH = `SELECT ${COLUNAS} FROM api_keys WHERE token_hash = ? LIMIT 1`

const SQL_LISTAR = `SELECT ${COLUNAS} FROM api_keys ORDER BY id`

const SQL_CHAVE_REF = `UPDATE api_keys SET chave_ref = ? WHERE id = ?`

const SQL_ROTACAO = `UPDATE api_keys
     SET token_hash = ?, chave_ref = ?, ativo = TRUE
   WHERE id = ? AND revogado_at IS NULL`

const SQL_REVOGACAO = `UPDATE api_keys
     SET ativo = FALSE, revogado_at = NOW()
   WHERE id = ? AND revogado_at IS NULL`

// Uso (macro #11, subtarefa 2 — API de agentes): `ultimo_uso_at` é carimbado
// pela autenticação da key (ESPEC-CRUD: "carimbado pela autenticação da API
// de agentes"). Key revogada nunca é carimbada (guarda `revogado_at IS NULL`).
const SQL_MARCAR_USO = `UPDATE api_keys SET ultimo_uso_at = NOW() WHERE id = ? AND revogado_at IS NULL`

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoData(v: unknown): Date | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

/** `escopos` aceita coluna JSON já parseada (mysql2) ou string crua. */
function comoEscopos(v: unknown): string[] | null {
  if (v == null) return null
  let bruto = v
  if (typeof bruto === "string") {
    try {
      bruto = JSON.parse(bruto)
    } catch {
      return null
    }
  }
  if (!Array.isArray(bruto)) return null
  return bruto.filter((item): item is string => typeof item === "string")
}

function comoAtivo(v: unknown): boolean {
  return v === true || v === 1 || v === "1"
}

function projecaApiKey(bruto: Record<string, unknown>): LinhaApiKey {
  return {
    id: Number(bruto.id),
    label: comoTexto(bruto.label) ?? "",
    tokenHash: comoTexto(bruto.token_hash) ?? "",
    escopos: comoEscopos(bruto.escopos),
    ativo: comoAtivo(bruto.ativo),
    criadoEm: comoData(bruto.criado_em) ?? new Date(0),
    ultimoUsoAt: comoData(bruto.ultimo_uso_at),
    revogadoAt: comoData(bruto.revogado_at),
    chaveRef: comoTexto(bruto.chave_ref),
  }
}

export class RepositorioApiKeysMySql implements RepositorioApiKeys {
  constructor(private readonly executor: ExecutorSql) {}

  async inserir(input: InsercaoApiKey): Promise<LinhaApiKey> {
    const [res] = await this.executor.execute(SQL_INSERIR, [
      input.label,
      input.tokenHash,
      input.escopos === null ? null : JSON.stringify(input.escopos),
      input.chaveRef,
    ])
    const id = Number((res as { insertId?: number | string }).insertId)
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error("Falha ao confirmar INSERT em api_keys")
    }
    const criada = await this.buscarPorId(id)
    if (!criada) throw new Error("Falha ao confirmar INSERT em api_keys")
    return criada
  }

  async buscarPorId(id: number): Promise<LinhaApiKey | null> {
    const [linhas] = await this.executor.execute(SQL_BUSCAR_POR_ID, [id])
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? projecaApiKey(bruto) : null
  }

  async buscarPorTokenHash(tokenHash: string): Promise<LinhaApiKey | null> {
    const [linhas] = await this.executor.execute(SQL_BUSCAR_POR_HASH, [tokenHash])
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? projecaApiKey(bruto) : null
  }

  async marcarUso(id: number): Promise<boolean> {
    const [res] = await this.executor.execute(SQL_MARCAR_USO, [id])
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async listar(): Promise<LinhaApiKey[]> {
    const [linhas] = await this.executor.execute(SQL_LISTAR, [])
    return (linhas as Record<string, unknown>[]).map(projecaApiKey)
  }

  async gravarChaveRef(id: number, chaveRef: string): Promise<boolean> {
    const [res] = await this.executor.execute(SQL_CHAVE_REF, [chaveRef, id])
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async gravarRotacao(input: {
    id: number
    tokenHash: string
    chaveRef: string
  }): Promise<boolean> {
    const [res] = await this.executor.execute(SQL_ROTACAO, [
      input.tokenHash,
      input.chaveRef,
      input.id,
    ])
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async gravarRevogacao(id: number): Promise<boolean> {
    const [res] = await this.executor.execute(SQL_REVOGACAO, [id])
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    await inserirAuditLog(this.executor, evento)
  }
}

// ============================================================================
// Memória (specs)
// ============================================================================

export class RepositorioApiKeysMemoria implements RepositorioApiKeys {
  private readonly linhas = new Map<number, LinhaApiKey>()
  private proximoId = 1
  /** Trilha append-only — só empilha; sem API de update/delete de linha. */
  readonly auditoria: EventoAuditoriaLog[] = []

  constructor(seed: LinhaApiKey[] = []) {
    for (const l of seed) {
      this.linhas.set(l.id, { ...l })
      this.proximoId = Math.max(this.proximoId, l.id + 1)
    }
  }

  async inserir(input: InsercaoApiKey): Promise<LinhaApiKey> {
    const linha: LinhaApiKey = {
      id: this.proximoId++,
      label: input.label,
      tokenHash: input.tokenHash,
      escopos: input.escopos === null ? null : [...input.escopos],
      ativo: true,
      criadoEm: new Date(),
      ultimoUsoAt: null,
      revogadoAt: null,
      chaveRef: input.chaveRef,
    }
    this.linhas.set(linha.id, linha)
    return { ...linha }
  }

  async buscarPorId(id: number): Promise<LinhaApiKey | null> {
    const l = this.linhas.get(id)
    return l ? { ...l } : null
  }

  async buscarPorTokenHash(tokenHash: string): Promise<LinhaApiKey | null> {
    for (const l of this.linhas.values()) {
      if (l.tokenHash === tokenHash) return { ...l }
    }
    return null
  }

  async marcarUso(id: number): Promise<boolean> {
    const atual = this.linhas.get(id)
    if (!atual || atual.revogadoAt) return false
    this.linhas.set(id, { ...atual, ultimoUsoAt: new Date() })
    return true
  }

  async listar(): Promise<LinhaApiKey[]> {
    return Array.from(this.linhas.values())
      .sort((a, b) => a.id - b.id)
      .map((l) => ({ ...l }))
  }

  async gravarChaveRef(id: number, chaveRef: string): Promise<boolean> {
    const atual = this.linhas.get(id)
    if (!atual) return false
    this.linhas.set(id, { ...atual, chaveRef })
    return true
  }

  async gravarRotacao(input: {
    id: number
    tokenHash: string
    chaveRef: string
  }): Promise<boolean> {
    const atual = this.linhas.get(input.id)
    if (!atual || atual.revogadoAt) return false
    this.linhas.set(input.id, {
      ...atual,
      tokenHash: input.tokenHash,
      chaveRef: input.chaveRef,
      ativo: true,
    })
    return true
  }

  async gravarRevogacao(id: number): Promise<boolean> {
    const atual = this.linhas.get(id)
    if (!atual || atual.revogadoAt) return false
    this.linhas.set(id, { ...atual, ativo: false, revogadoAt: new Date() })
    return true
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    this.auditoria.push({
      ator: evento.ator,
      acao: evento.acao,
      entidade: evento.entidade,
      entidadeId: evento.entidadeId,
      payload: evento.payload ? { ...evento.payload } : undefined,
    })
  }

  /** Inspeção de teste: estado bruto da "tabela" (canary de storage). */
  dump(): LinhaApiKey[] {
    return Array.from(this.linhas.values()).map((l) => ({ ...l }))
  }
}

// ============================================================================
// Resolvedores (produção por projeto / spec em memória)
// ============================================================================

export class ResolvedorApiKeysProjectDb implements ResolvedorDeRepositorioApiKeys {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioApiKeys> {
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioApiKeysMySql(executorDoDb(db))
  }
}

/** Spec: sempre o mesmo repositório em memória, independentemente do projeto. */
export class ResolvedorApiKeysMemoria implements ResolvedorDeRepositorioApiKeys {
  constructor(private readonly repo: RepositorioApiKeys) {}

  async paraProjeto(_projetoId: number): Promise<RepositorioApiKeys> {
    return this.repo
  }
}

/** Fábrica default ligada no ApiKeysModule (token → resolvedor por projeto). */
export function criarResolvedorApiKeysPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeRepositorioApiKeys {
  return new ResolvedorApiKeysProjectDb(factory)
}
