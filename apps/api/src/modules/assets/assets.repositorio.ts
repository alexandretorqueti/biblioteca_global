/**
 * Repositório da BIBLIOTECA de assets (macro #11, "Biblioteca de assets",
 * subtarefa 2 — REQ-F-033).
 *
 * Só LÊ entidades existentes de `projects/marketingglobal/schema.ts`
 * (`assets` ⋈ `jobs` ⋈ `briefs`) — NENHUMA tabela nova e NENHUMA escrita:
 * criação/dedup por hash pertencem à geração (t3) e ao pipeline; exclusão
 * segura é da subtarefa de dedup/limpeza. A busca facetada é a surface de
 * leitura da biblioteca: reuso "usar como referência" e "remixar" partem do
 * resultado daqui.
 *
 * Facetas (todas combináveis em AND, REQ-F-033):
 *  - `tags`: `JSON_CONTAINS(a.tags, JSON_ARRAY(?))` — um por tag pedida
 *    (o asset precisa conter TODAS; coerente com "filtros combináveis AND");
 *  - `tema`: LIKE case-insensitive (`LOWER(a.tema) LIKE %…%` — mesma técnica
 *    de `CrudService.condicaoDeBusca`, que usa `lower(col) like`);
 *  - `tipo`: igualdade no enum (`imagem|video|audio|roteiro|slide_html|outro`);
 *  - `campanhaId`: igualdade;
 *  - `inicio`/`fim`: range sobre `assets.criado_em` (data de entrada no
 *    acervo — coluna criada exatamente para esta faceta);
 *  - `agenteId`: via `LEFT JOIN assets → jobs → briefs` e
 *    `briefs.agente_id = ?` — asset sem job fica naturalmente fora quando o
 *    filtro está ativo (o LEFT JOIN só preserva a linha quando a faceta não
 *    é usada);
 *  - `search`: textual sobre url/tema/tags (`CAST(tags AS CHAR)` no MySQL;
 *    `JSON.stringify` na memória — mesma semântica de substring).
 *
 * ORDER BY é montado exclusivamente a partir do whitelist `COLUNAS_DE_ORDEM`
 * (nome → coluna SQL qualified): nada do usuário entra cru no SQL — só
 * placeholders `?`. `valuesLast` replicado do CrudService (CASE WHEN … IN
 * (…) THEN 1 ELSE 0 END ASC antes da direção) com o mesmo teto
 * `ORDER_BY_VALUES_LAST_MAX = 20`.
 *
 * `construirSqlBuscaAssets` é função PURA exportada (SQL + params) — os
 * specs pinam o SQL gerado sem precisar de MySQL real, e o harness HTTP roda
 * o `RepositorioAssetsMemoria` com a MESMA semântica de filtro.
 */
import type { ExecutorSql } from "../cofre/cofre-repositorio"
import type { ProjectDbFactory } from "../crud/project-db.factory"

export const ASSETS_REPOSITORIO_RESOLVEDOR = Symbol("ASSETS_REPOSITORIO_RESOLVEDOR")

/**
 * Teto de `valuesLast` no orderBy — MESMO valor e mensagem de
 * `ORDER_BY_VALUES_LAST_MAX`/validação do `CrudService` (constante local de
 * propósito: importar `crud.service` aqui acoplaria o grafo de carga do CRUD
 * a este módulo; o valor é contrato copiado, não dependência).
 */
export const ORDER_BY_VALUES_LAST_MAX = 20

/** Enum de `assets.tipo` (schema.ts — mesma lista, validada no service). */
export const TIPOS_ASSET = [
  "imagem",
  "video",
  "audio",
  "roteiro",
  "slide_html",
  "outro",
] as const
export type TipoAsset = (typeof TIPOS_ASSET)[number]

// ============================================================================
// Filtro validado (contrato interno service → repositório)
// ============================================================================

/** Colunas ordenáveis da busca, com nome do usuário → coluna SQL. */
export const COLUNAS_DE_ORDEM = {
  id: "a.id",
  tipo: "a.tipo",
  url: "a.url",
  hash: "a.hash",
  tema: "a.tema",
  origem: "a.origem",
  criado_em: "a.criado_em",
  criadoEm: "a.criado_em",
  campanha_id: "a.campanha_id",
  campanhaId: "a.campanha_id",
  job_id: "a.job_id",
  jobId: "a.job_id",
  peca_origem_id: "a.peca_origem_id",
  pecaOrigemId: "a.peca_origem_id",
  asset_origem_id: "a.asset_origem_id",
  assetOrigemId: "a.asset_origem_id",
} as const

export type CampoOrdemAssets = keyof typeof COLUNAS_DE_ORDEM

export interface OrdemAssets {
  campo: CampoOrdemAssets
  direction: "asc" | "desc"
  valuesLast?: (string | number)[]
}

/** Filtro JÁ validado — o service converte query bruta nisto (ou 400). */
export interface FiltroBuscaAssets {
  tags?: string[]
  tema?: string
  tipo?: TipoAsset
  campanhaId?: number
  inicio?: Date
  fim?: Date
  agenteId?: number
  search?: string
  page: number
  pageSize: number
  /** Sempre não-vazio: default `criado_em:desc` aplicado pelo service. */
  orderBy: OrdemAssets[]
}

/** Projeção de `assets` (+ `agenteId` resolvido pelo JOIN da faceta). */
export interface LinhaAsset {
  id: number
  tipo: string | null
  url: string
  hash: string | null
  tags: string[] | null
  origem: string | null
  jobId: number | null
  pecaOrigemId: number | null
  tema: string | null
  campanhaId: number | null
  assetOrigemId: number | null
  /** ISO-8601 (null só em seed degenerado; a coluna é NOT NULL no schema). */
  criadoEm: string | null
  /** Agente do BRIEF de origem via jobs (null quando sem job/brief). */
  agenteId: number | null
}

export interface ResultadoBuscaAssets {
  itens: LinhaAsset[]
  total: number
}

export interface RepositorioAssets {
  buscar(filtro: FiltroBuscaAssets): Promise<ResultadoBuscaAssets>
}

// ============================================================================
// MySQL (produção) — builder puro + executor
// ============================================================================

export interface SqlBuscaAssets {
  select: string
  count: string
  /** params do WHERE (compartilhados por select e count). */
  whereParams: unknown[]
  selectParams: unknown[]
  countParams: unknown[]
}

const BASE_FROM =
  "FROM assets a" +
  " LEFT JOIN jobs j ON j.id = a.job_id" +
  " LEFT JOIN briefs br ON br.id = j.brief_id"

function comoLike(termo: string): string {
  return `%${termo.toLowerCase()}%`
}

function condicoesDeBusca(f: FiltroBuscaAssets): { clausulas: string[]; params: unknown[] } {
  const clausulas: string[] = []
  const params: unknown[] = []

  if (f.tags && f.tags.length > 0) {
    // AND entre tags: o asset precisa conter todas as facetas pedidas.
    for (const tag of f.tags) {
      clausulas.push("JSON_CONTAINS(a.tags, JSON_ARRAY(?))")
      params.push(tag)
    }
  }
  if (f.tema) {
    clausulas.push("LOWER(a.tema) LIKE ?")
    params.push(comoLike(f.tema))
  }
  if (f.tipo) {
    clausulas.push("a.tipo = ?")
    params.push(f.tipo)
  }
  if (f.campanhaId !== undefined) {
    clausulas.push("a.campanha_id = ?")
    params.push(f.campanhaId)
  }
  if (f.inicio) {
    clausulas.push("a.criado_em >= ?")
    params.push(f.inicio)
  }
  if (f.fim) {
    clausulas.push("a.criado_em <= ?")
    params.push(f.fim)
  }
  if (f.agenteId !== undefined) {
    clausulas.push("br.agente_id = ?")
    params.push(f.agenteId)
  }
  if (f.search) {
    clausulas.push("(LOWER(a.url) LIKE ? OR LOWER(a.tema) LIKE ? OR LOWER(CAST(a.tags AS CHAR)) LIKE ?)")
    const like = comoLike(f.search)
    params.push(like, like, like)
  }
  return { clausulas, params }
}

function ordemDeBuscaSql(orderBy: OrdemAssets[]): { sql: string; params: unknown[] } {
  const itens: string[] = []
  const params: unknown[] = []
  for (const item of orderBy) {
    const col = COLUNAS_DE_ORDEM[item.campo]
    if (item.valuesLast && item.valuesLast.length > 0) {
      const marcadores = item.valuesLast.map(() => "?").join(", ")
      itens.push(`CASE WHEN ${col} IN (${marcadores}) THEN 1 ELSE 0 END ASC`)
      params.push(...item.valuesLast)
    }
    itens.push(`${col} ${item.direction === "desc" ? "DESC" : "ASC"}`)
  }
  return { sql: itens.join(", "), params }
}

/** Builder PURA do SQL da busca (spec pinam texto + params sem MySQL). */
export function construirSqlBuscaAssets(f: FiltroBuscaAssets): SqlBuscaAssets {
  const { clausulas, params: whereParams } = condicoesDeBusca(f)
  const where = clausulas.length > 0 ? ` WHERE ${clausulas.join(" AND ")}` : ""
  const ordem = ordemDeBuscaSql(f.orderBy)
  const offset = (f.page - 1) * f.pageSize

  const select =
    "SELECT a.id, a.tipo, a.url, a.hash, a.tags, a.origem, a.job_id," +
    " a.peca_origem_id, a.tema, a.campanha_id, a.asset_origem_id, a.criado_em," +
    " br.agente_id AS agente_id " +
    BASE_FROM +
    where +
    ` ORDER BY ${ordem.sql}` +
    " LIMIT ? OFFSET ?"
  const count = `SELECT COUNT(*) AS total ${BASE_FROM}${where}`

  return {
    select,
    count,
    whereParams,
    // mysql2 binda `?` em ordem textual: WHERE → (CASE WHEN do ORDER BY) →
    // LIMIT/OFFSET. `whereParams` alimenta também o COUNT (sem ORDER BY).
    selectParams: [...whereParams, ...ordem.params, f.pageSize, offset],
    countParams: [...whereParams],
  }
}

// -- projeção de linhas cruas -------------------------------------------------

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoInteiro(v: unknown): number | null {
  if (v == null) return null
  const n = typeof v === "number" ? v : Number(v)
  return Number.isSafeInteger(n) ? n : null
}

function comoDataIso(v: unknown): string | null {
  if (v == null) return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  const t = Date.parse(String(v))
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

/** Coluna JSON: mysql2 devolve array pronto; string é parseada com tolerância. */
function comoTags(v: unknown): string[] | null {
  if (v == null) return null
  if (Array.isArray(v)) return v.map((x) => String(x))
  if (typeof v === "string" && v.trim()) {
    try {
      const parsed: unknown = JSON.parse(v)
      return Array.isArray(parsed) ? parsed.map((x) => String(x)) : null
    } catch {
      return null
    }
  }
  return null
}

export function projecaAsset(bruto: Record<string, unknown>): LinhaAsset {
  return {
    id: Number(bruto.id),
    tipo: comoTexto(bruto.tipo),
    url: comoTexto(bruto.url) ?? "",
    hash: comoTexto(bruto.hash),
    tags: comoTags(bruto.tags),
    origem: comoTexto(bruto.origem),
    jobId: comoInteiro(bruto.job_id),
    pecaOrigemId: comoInteiro(bruto.peca_origem_id),
    tema: comoTexto(bruto.tema),
    campanhaId: comoInteiro(bruto.campanha_id),
    assetOrigemId: comoInteiro(bruto.asset_origem_id),
    criadoEm: comoDataIso(bruto.criado_em),
    agenteId: comoInteiro(bruto.agente_id),
  }
}

export class RepositorioAssetsMySql implements RepositorioAssets {
  constructor(private readonly executor: ExecutorSql) {}

  async buscar(filtro: FiltroBuscaAssets): Promise<ResultadoBuscaAssets> {
    const sql = construirSqlBuscaAssets(filtro)
    const [contagens] = await this.executor.execute(sql.count, sql.countParams)
    const total = Number((contagens as Record<string, unknown>[])[0]?.total ?? 0)
    if (total === 0) return { itens: [], total: 0 }
    const [linhas] = await this.executor.execute(sql.select, sql.selectParams)
    return {
      itens: (linhas as Record<string, unknown>[]).map(projecaAsset),
      total,
    }
  }
}

// ============================================================================
// Memória (specs e fallback de teste) — MESMA semântica do SQL acima
// ============================================================================

/** Row de `assets` no seed em memória (colunas do schema.ts, camelCase). */
export interface AssetMemoria {
  id: number
  tipo?: string | null
  url: string
  hash?: string | null
  tags?: string[] | null
  origem?: string | null
  jobId?: number | null
  pecaOrigemId?: number | null
  tema?: string | null
  campanhaId?: number | null
  assetOrigemId?: number | null
  /** Date ou ISO-8601 (coluna `criado_em` NOT NULL no schema). */
  criadoEm: Date | string
}

/** Mínimo de `jobs` para a faceta de agente: job → brief. */
export interface JobMemoria {
  id: number
  briefId: number | null
}

/** Mínimo de `briefs`: brief → agente (FK para `agentes_config.id`). */
export interface BriefMemoria {
  id: number
  agenteId: number | null
}

export interface SeedAssetsMemoria {
  assets: AssetMemoria[]
  jobs?: JobMemoria[]
  briefs?: BriefMemoria[]
}

function paraIso(v: Date | string | null | undefined): string | null {
  if (v == null) return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

function valorDaOrdem(asset: LinhaAsset, campo: CampoOrdemAssets): string | number | null {
  switch (campo) {
    case "id":
      return asset.id
    case "tipo":
      return asset.tipo
    case "url":
      return asset.url
    case "hash":
      return asset.hash
    case "tema":
      return asset.tema
    case "origem":
      return asset.origem
    case "criado_em":
    case "criadoEm":
      return asset.criadoEm
    case "campanha_id":
    case "campanhaId":
      return asset.campanhaId
    case "job_id":
    case "jobId":
      return asset.jobId
    case "peca_origem_id":
    case "pecaOrigemId":
      return asset.pecaOrigemId
    case "asset_origem_id":
    case "assetOrigemId":
      return asset.assetOrigemId
    default:
      return null
  }
}

/** Comparador total determinístico: null por último no asc (espelha MySQL). */
function comparar(a: string | number | null, b: string | number | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  if (typeof a === "number" && typeof b === "number") return a - b
  return String(a) < String(b) ? -1 : 1
}

export class RepositorioAssetsMemoria implements RepositorioAssets {
  private readonly jobs: Map<number, JobMemoria>
  private readonly briefs: Map<number, BriefMemoria>

  constructor(private readonly seed: SeedAssetsMemoria) {
    this.jobs = new Map((seed.jobs ?? []).map((j) => [j.id, j]))
    this.briefs = new Map((seed.briefs ?? []).map((b) => [b.id, b]))
  }

  /** assets.job_id → jobs.brief_id → briefs.agente_id (mesma cadeia do JOIN SQL). */
  private agenteDe(asset: AssetMemoria): number | null {
    if (asset.jobId == null) return null
    const job = this.jobs.get(asset.jobId)
    if (!job || job.briefId == null) return null
    return this.briefs.get(job.briefId)?.agenteId ?? null
  }

  private projetar(asset: AssetMemoria): LinhaAsset {
    return {
      id: asset.id,
      tipo: asset.tipo ?? null,
      url: asset.url,
      hash: asset.hash ?? null,
      tags: asset.tags ?? null,
      origem: asset.origem ?? null,
      jobId: asset.jobId ?? null,
      pecaOrigemId: asset.pecaOrigemId ?? null,
      tema: asset.tema ?? null,
      campanhaId: asset.campanhaId ?? null,
      assetOrigemId: asset.assetOrigemId ?? null,
      criadoEm: paraIso(asset.criadoEm),
      agenteId: this.agenteDe(asset),
    }
  }

  private casa(asset: AssetMemoria, f: FiltroBuscaAssets): boolean {
    if (f.tags && f.tags.length > 0) {
      const tags = asset.tags ?? []
      // AND entre tags — mesmo JSON_CONTAINS por tag do SQL.
      if (!f.tags.every((t) => tags.includes(t))) return false
    }
    if (f.tema) {
      const tema = (asset.tema ?? "").toLowerCase()
      if (!tema.includes(f.tema.toLowerCase())) return false
    }
    if (f.tipo && asset.tipo !== f.tipo) return false
    if (f.campanhaId !== undefined && asset.campanhaId !== f.campanhaId) return false
    if (f.inicio || f.fim) {
      const iso = paraIso(asset.criadoEm)
      if (!iso) return false
      const t = Date.parse(iso)
      if (f.inicio && t < f.inicio.getTime()) return false
      if (f.fim && t > f.fim.getTime()) return false
    }
    if (f.agenteId !== undefined && this.agenteDe(asset) !== f.agenteId) return false
    if (f.search) {
      const s = f.search.toLowerCase()
      const alvoUrl = asset.url.toLowerCase()
      const alvoTema = (asset.tema ?? "").toLowerCase()
      const alvoTags = JSON.stringify(asset.tags ?? null).toLowerCase()
      if (!alvoUrl.includes(s) && !alvoTema.includes(s) && !alvoTags.includes(s)) return false
    }
    return true
  }

  async buscar(f: FiltroBuscaAssets): Promise<ResultadoBuscaAssets> {
    const filtrados = this.seed.assets
      .filter((a) => this.casa(a, f))
      .map((a) => this.projetar(a))

    // Ordem multi-chave estável: valuesLast primeiro (mesmo CASE WHEN do
    // SQL), depois a direção da coluna — desempate final por id crescente
    // para paginação determinística (SQL tem a mesma garantia implícita só
    // com coluna única; aqui é explícito).
    filtrados.sort((x, y) => {
      for (const item of f.orderBy) {
        if (item.valuesLast && item.valuesLast.length > 0) {
          const vx = valorDaOrdem(x, item.campo)
          const vy = valorDaOrdem(y, item.campo)
          const lastX = item.valuesLast.some((v) => String(v) === String(vx)) ? 1 : 0
          const lastY = item.valuesLast.some((v) => String(v) === String(vy)) ? 1 : 0
          if (lastX !== lastY) return lastX - lastY
        }
        const cmp = comparar(valorDaOrdem(x, item.campo), valorDaOrdem(y, item.campo))
        if (cmp !== 0) return item.direction === "desc" ? -cmp : cmp
      }
      return x.id - y.id
    })

    const start = (f.page - 1) * f.pageSize
    return { itens: filtrados.slice(start, start + f.pageSize), total: filtrados.length }
  }
}

// ============================================================================
// Resolvedores (produção por projeto / spec em memória)
// ============================================================================

/** Port: repositório de assets do banco de cada projeto. */
export interface ResolvedorDeRepositorioAssets {
  paraProjeto(projetoId: number): Promise<RepositorioAssets>
}

/** Produção: pool/conexão do projeto via PROJECT_DB_FACTORY (mesma da analytics/agenda). */
export class ResolvedorAssetsProjectDb implements ResolvedorDeRepositorioAssets {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioAssets> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para a biblioteca de assets: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioAssetsMySql(executorDoDbParaAssets(db))
  }
}

/**
 * Extração do executor SQL do db do projeto. `import` estático de
 * `executorDoDb` (cofre) acoplaria módulos; a superfície é minúscula e o
 * precedente de duplicação proposital está documentado em
 * `analytics.repositorio.ts` (`poolDoDb`).
 *
 * Exportado (subtarefa 3): a superfície de escrita (`assets.escrita.ts`)
 * extrai o executor do MESMO jeito — duplicar a função criaria dois
 * caminhos de conexão para a mesma tabela.
 */
export function executorDoDbParaAssets(db: unknown): ExecutorSql {
  const client = (db as { $client?: { execute?: ExecutorSql["execute"] } })?.$client
  const exec = client?.execute
  if (typeof exec === "function") {
    // `exec.call(client, …)` é obrigatório: o `execute` do pool mysql2 depende
    // do `this` (usa `this.pool`). Extraída e chamada solta, a função perdia o
    // receptor → "Cannot read properties of undefined (reading 'pool')" → 500
    // em GET /api/marketingglobal/assets/busca e tela Assets quebrada (mesmo
    // bug do cofre, produção 2026-12-12; aqui a regressão voltou no reset do
    // deploy 2026-12-14). Regressão coberta em
    // __tests__/assets-repositorio.bind.spec.ts.
    return { execute: (sql, params) => exec.call(client, sql, params ?? []) }
  }
  const bruto = db as { query?: unknown }
  if (typeof bruto.query === "function") {
    const query = bruto.query as ExecutorSql["execute"]
    // `query.call(bruto, …)`: o método do pool mysql2 depende do `this`
    // (mesmo bind obrigatório do ramo `execute` acima — regressão 2026-12-12/14).
    return { execute: (sql, params) => query.call(bruto, sql, params ?? []) }
  }
  throw new Error("Conexão do projeto sem superfície SQL executável para a biblioteca de assets")
}

export function criarResolvedorAssetsPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeRepositorioAssets {
  return new ResolvedorAssetsProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}

/** Spec: mesmo repositório em memória para todos os projetos (ou por id). */
export class ResolvedorAssetsMemoria implements ResolvedorDeRepositorioAssets {
  private readonly porProjeto = new Map<number, RepositorioAssetsMemoria>()

  constructor(
    private readonly compartilhado?: RepositorioAssetsMemoria,
    private readonly porId?: Map<number, SeedAssetsMemoria>,
  ) {}

  async paraProjeto(projetoId: number): Promise<RepositorioAssets> {
    if (this.compartilhado) return this.compartilhado
    const existente = this.porProjeto.get(projetoId)
    if (existente) return existente
    const criado = new RepositorioAssetsMemoria(this.porId?.get(projetoId) ?? { assets: [] })
    this.porProjeto.set(projetoId, criado)
    return criado
  }
}
