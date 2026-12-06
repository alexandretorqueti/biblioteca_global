/**
 * AssetsService — busca facetada da biblioteca (macro #11, "Biblioteca de
 * assets", subtarefa 2 — REQ-F-033).
 *
 * Camada fina: `montarFiltroAssets` (função PURA exportada) converte a query
 * bruta em `FiltroBuscaAssets` ou levanta 400; o repositório (token
 * `ASSETS_REPOSITORIO_RESOLVEDOR`, resolvido por projeto) faz a leitura.
 * Nenhuma escrita existe aqui — dedup por hash, remix e exclusão segura são
 * das subtarefas seguintes do macro.
 *
 * Casamento com o `CrudService`/`CrudController` (critério da subtarefa):
 *  - `page` default 1, `pageSize` default 20, teto 100; fora disso →
 *    BadRequestException("Paginação inválida") — mesma mensagem;
 *  - `orderBy` na gramática "campo:asc,campo:desc[,v1|v2]" com os MESMOS
 *    erros do parse do CrudController (`orderBy inválido: …`,
 *    `direction inválida: … (use asc ou desc)`) e do service
 *    (`Coluna desconhecida: …` para campo fora da tabela;
 *    `valuesLast de "…" excede o máximo de 20 itens`);
 *  - valores numéricos de faceta inválidos → mensagem no estilo
 *    `Valor numérico inválido para <coluna>` (coluna no nome do banco).
 *
 * Respostas de domínio: aqui só existem 400 (filtro/paginação/orderBy
 * inválidos) e 404 (na controller, para slug fora do projeto). Falha de
 * infra (pool morto) propaga como 500 pelo filtro global — não é erro do
 * usuário.
 */
import { BadRequestException, Injectable, Inject } from "@nestjs/common"

import {
  COLUNAS_DE_ORDEM,
  ORDER_BY_VALUES_LAST_MAX,
  TIPOS_ASSET,
  ASSETS_REPOSITORIO_RESOLVEDOR,
  type CampoOrdemAssets,
  type FiltroBuscaAssets,
  type LinhaAsset,
  type OrdemAssets,
  type ResolvedorDeRepositorioAssets,
  type TipoAsset,
} from "./assets.repositorio"

/** Chaves de query aceitas pela busca — qualquer outra é filtro inválido. */
export const CHAVES_DE_BUSCA_ASSETS = [
  "tags",
  "tema",
  "tipo",
  "campanhaId",
  "inicio",
  "fim",
  "agenteId",
  "search",
  "page",
  "pageSize",
  "orderBy",
] as const

export const PAGE_SIZE_PADRAO = 20
export const PAGE_SIZE_MAXIMO = 100

// ============================================================================
// Validação pura (query bruta → FiltroBuscaAssets | 400)
// ============================================================================

function textoOuIndefinido(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const t = v.trim()
  return t.length > 0 ? t : undefined
}

/** `tags=a,b` (também aceita JSON array em string); AND, deduplicado. */
function tagsValidas(bruto: unknown): string[] | undefined {
  if (bruto === undefined) return undefined
  if (Array.isArray(bruto)) {
    const itens = bruto.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)
    return itens.length > 0 ? [...new Set(itens)] : undefined
  }
  if (typeof bruto !== "string") {
    throw new BadRequestException("tags deve ser lista de textos separada por vírgula")
  }
  const brutoTrim = bruto.trim()
  if (!brutoTrim) return undefined
  if (brutoTrim.startsWith("[")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(brutoTrim)
    } catch {
      throw new BadRequestException("tags deve ser lista de textos separada por vírgula")
    }
    return tagsValidas(parsed)
  }
  const itens = brutoTrim.split(",").map((x) => x.trim()).filter(Boolean)
  return itens.length > 0 ? [...new Set(itens)] : undefined
}

/** Faceta numérica de id (campanhaId/agenteId) — estilo `valorParaColuna`. */
function idDeFaceta(bruto: unknown, coluna: "campanha_id" | "agente_id"): number | undefined {
  if (bruto === undefined) return undefined
  const n = typeof bruto === "string" ? Number(bruto.trim()) : bruto
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`Valor numérico inválido para ${coluna}`)
  }
  return n
}

/** Data ISO da faceta de intervalo — 400 se ilegível (mesma família de erro). */
function dataDeFaceta(bruto: unknown, campo: "inicio" | "fim"): Date | undefined {
  if (bruto === undefined) return undefined
  if (bruto instanceof Date) {
    if (Number.isNaN(bruto.getTime())) {
      throw new BadRequestException(`Data inválida em ${campo}`)
    }
    return bruto
  }
  if (typeof bruto !== "string") {
    throw new BadRequestException(`Data inválida em ${campo}`)
  }
  const t = Date.parse(bruto.trim())
  if (Number.isNaN(t)) {
    throw new BadRequestException(`Data inválida em ${campo}`)
  }
  return new Date(t)
}

function tipoValido(bruto: unknown): TipoAsset | undefined {
  if (bruto === undefined) return undefined
  const t = typeof bruto === "string" ? bruto.trim() : ""
  if (!t) return undefined
  if (!(TIPOS_ASSET as readonly string[]).includes(t)) {
    throw new BadRequestException(`Valor inválido para tipo: use um de: ${TIPOS_ASSET.join(", ")}`)
  }
  return t as TipoAsset
}

/**
 * Parse de `orderBy` espelhando CrudController (gramática + mensagens) com o
 * whitelist de colunas de `assets` (aceita nome do banco e do schema —
 * `criado_em` e `criadoEm`). Sem orderBy → default `criado_em:desc`.
 */
export function parseOrderByAssets(bruto: unknown): OrdemAssets[] {
  const raw = typeof bruto === "string" ? bruto.trim() : undefined
  if (!raw) {
    return [{ campo: "criado_em", direction: "desc" }]
  }
  const itens = raw.split(",").map((item) => {
    const partes = item.trim().split(":")
    if (partes.length < 2 || partes.length > 3) {
      throw new BadRequestException(`orderBy inválido: ${item}`)
    }
    const campo = (partes[0] ?? "").trim()
    const direction = (partes[1] ?? "").toLowerCase()
    if (!campo) {
      throw new BadRequestException(`orderBy inválido: campo vazio em "${item}"`)
    }
    if (direction !== "asc" && direction !== "desc") {
      throw new BadRequestException(`direction inválida: ${partes[1]} (use asc ou desc)`)
    }
    if (!(campo in COLUNAS_DE_ORDEM)) {
      throw new BadRequestException(`Coluna desconhecida: ${campo}`)
    }
    const ordem: OrdemAssets = {
      campo: campo as CampoOrdemAssets,
      direction: direction as "asc" | "desc",
    }
    if (partes[2]) {
      const vals = partes[2].split("|").map((v) => v.trim()).filter(Boolean)
      if (vals.length > ORDER_BY_VALUES_LAST_MAX) {
        throw new BadRequestException(
          `valuesLast de "${campo}" excede o máximo de ${String(ORDER_BY_VALUES_LAST_MAX)} itens`,
        )
      }
      ordem.valuesLast = vals.map((v) => {
        const num = Number(v)
        return !Number.isNaN(num) && v !== "" ? num : v
      })
    }
    return ordem
  })
  return itens
}

/** Chaves não reconhecidas são filtros inválidos (a busca é fechada em facetas). */
function chavesDesconhecidas(query: Record<string, unknown>): string | null {
  for (const chave of Object.keys(query)) {
    if (!(CHAVES_DE_BUSCA_ASSETS as readonly string[]).includes(chave)) {
      return chave
    }
  }
  return null
}

/**
 * Converte query bruta em filtro validado. `undefined` em faceta ausente ou
 * vazia significa "não filtra". Erros são sempre 400 com mensagens casadas
 * com o comportamento do CRUD genérico.
 */
export function montarFiltroAssets(query: Record<string, unknown>): FiltroBuscaAssets {
  const desconhecida = chavesDesconhecidas(query)
  if (desconhecida) {
    throw new BadRequestException(`Filtro inválido: ${desconhecida}`)
  }

  // Paginação — mesma regra/mensagem do CrudService.listar (default 20,
  // teto 100; "abc" é tratado como inválido, não como NaN silencioso).
  const pageBruto = query.page
  const pageSizeBruto = query.pageSize
  const page =
    pageBruto === undefined || (typeof pageBruto === "string" && !pageBruto.trim())
      ? 1
      : Number(pageBruto)
  const pageSize =
    pageSizeBruto === undefined || (typeof pageSizeBruto === "string" && !pageSizeBruto.trim())
      ? PAGE_SIZE_PADRAO
      : Number(pageSizeBruto)
  if (
    typeof page !== "number" ||
    typeof pageSize !== "number" ||
    !Number.isSafeInteger(page) ||
    !Number.isSafeInteger(pageSize) ||
    page < 1 ||
    pageSize < 1 ||
    pageSize > PAGE_SIZE_MAXIMO
  ) {
    throw new BadRequestException("Paginação inválida")
  }

  const inicio = dataDeFaceta(query.inicio, "inicio")
  const fim = dataDeFaceta(query.fim, "fim")
  if (inicio && fim && inicio.getTime() > fim.getTime()) {
    throw new BadRequestException("inicio deve ser anterior ou igual a fim")
  }

  const filtro: FiltroBuscaAssets = { page, pageSize, orderBy: parseOrderByAssets(query.orderBy) }
  const tags = tagsValidas(query.tags)
  if (tags) filtro.tags = tags
  const tema = textoOuIndefinido(query.tema)
  if (tema) filtro.tema = tema
  const tipo = tipoValido(query.tipo)
  if (tipo) filtro.tipo = tipo
  const campanhaId = idDeFaceta(query.campanhaId, "campanha_id")
  if (campanhaId !== undefined) filtro.campanhaId = campanhaId
  if (inicio) filtro.inicio = inicio
  if (fim) filtro.fim = fim
  const agenteId = idDeFaceta(query.agenteId, "agente_id")
  if (agenteId !== undefined) filtro.agenteId = agenteId
  const search = textoOuIndefinido(query.search)
  if (search) filtro.search = search
  return filtro
}

// ============================================================================
// Projeção HTTP
// ============================================================================

export interface AssetNaBiblioteca {
  id: number
  tipo: string | null
  url: string
  hash: string | null
  tags: string[] | null
  origem: string | null
  jobId: number | null
  pecaOrigemId: number | null
  /** Agente do brief de origem (via jobs) — nulável p/ upload sem job. */
  agenteId: number | null
  tema: string | null
  campanhaId: number | null
  /** Cadeia de origem do remix (REQ-F-034) — lida aqui, escrita noutra subtarefa. */
  assetOrigemId: number | null
  criadoEm: string | null
}

export function projecaHttp(linha: LinhaAsset): AssetNaBiblioteca {
  return {
    id: linha.id,
    tipo: linha.tipo,
    url: linha.url,
    hash: linha.hash,
    tags: linha.tags,
    origem: linha.origem,
    jobId: linha.jobId,
    pecaOrigemId: linha.pecaOrigemId,
    agenteId: linha.agenteId,
    tema: linha.tema,
    campanhaId: linha.campanhaId,
    assetOrigemId: linha.assetOrigemId,
    criadoEm: linha.criadoEm,
  }
}

export interface PaginaAssets {
  /** Contrato desta rota: `itens` (não `items`) — ver spec da subtarefa 2. */
  itens: AssetNaBiblioteca[]
  total: number
  page: number
  pageSize: number
}

// ============================================================================
// Service
// ============================================================================

@Injectable()
export class AssetsService {
  constructor(
    @Inject(ASSETS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioAssets,
  ) {}

  /** Busca combinável (AND) paginada — REQ-F-033. */
  async buscar(projetoId: number, query: Record<string, unknown>): Promise<PaginaAssets> {
    const filtro = montarFiltroAssets(query)
    const repositorio = await this.resolvedor.paraProjeto(projetoId)
    const { itens, total } = await repositorio.buscar(filtro)
    return {
      itens: itens.map(projecaHttp),
      total,
      page: filtro.page,
      pageSize: filtro.pageSize,
    }
  }
}
