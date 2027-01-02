/**
 * CrudService — CRUD genérico por resource no DATABASE DO PROJETO DO TOKEN
 * (PoC §6.2). Regras:
 * - Whitelist derivada do schema.ts do projeto da sessão (resource fora → 404).
 * - Resources reservados (core) nunca passam pelo CRUD genérico.
 * - Validação Zod derivada do Drizzle: inválido → 400; duplicado → 409.
 *
 * Recursos virtuais (fora do banco, servidos no back):
 * - `__openclaw_agentes__` — agentes reais do OpenClaw (fonte: Console
 *   OpenClaw `GET /api/agents`). O ID retornado é o ID estável do console.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common"
import { ConfigService } from "@nestjs/config"
import { ModuleRef } from "@nestjs/core"
import { and, asc, desc, eq, getTableColumns, inArray, like, or, sql, type Column } from "drizzle-orm"
import type { MySqlColumn, MySqlTable } from "drizzle-orm/mysql-core"
import type { CrudOrderByItem, PaginatedResult, ProjetoResumo } from "@biblioteca-global/shared"
import { request as httpNodeRequest } from "node:http"
import { request as httpsNodeRequest } from "node:https"
import { randomUUID } from "node:crypto"
import {
  ehErroDatabaseAusente,
  ehErroDuplicado,
} from "../../common/erros"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "./project-db.factory"
import { RealtimeMutationBoundaryService } from "../../../../../projects/gerenteagentes/api/realtime-mutation-boundary.service"
import { SCHEMA_REGISTRY, type SchemaRegistry } from "./schema-registry"
import {
  CRUD_ESCOPO_EXTENSIONS,
  type ContextoEscopoCrud,
  type ExtensaoEscopoCrud,
} from "./escopo/escopo-crud.extension"
import {
  camposPivotDoResource,
  zodParaInsert,
  zodParaUpdate,
  type CampoPivot,
} from "@biblioteca-global/schema-tools"
import { projetosCaptados, tarefas, tarefaDependencias } from "../../../../../projects/gerenteagentes/schema"
import { RealtimeService } from "../realtime/realtime.service"

/** Nomes que pertencem ao core/módulos específicos — nunca genéricos. */
export const RESOURCES_RESERVADOS: ReadonlySet<string> = new Set([
  "auth",
  "usuarios",
  "projetos",
  "projetos_usuarios",
  "refresh_tokens",
])

/** Limite máximo de valores no valuesLast de um orderBy. */
export const ORDER_BY_VALUES_LAST_MAX = 20

/** Conexão do banco do projeto (retorno do ProjectDbFactory). */
type DbDoProjeto = Awaited<ReturnType<ProjectDbFactory["obter"]>>

/**
 * Virtual resource do CRUD genérico: lista os agentes reais do OpenClaw.
 * Os agentes não são persistidos neste projeto; POST/PUT/DELETE não aplicam.
 */
export const VIRTUAL_RESOURCE_OPENCLAW_AGENTES = "__openclaw_agentes__"

/**
 * Perfis com permissão padrão de criação no CRUD genérico (mesma lista do
 * `@Roles("admin", "gerente", "operador")` das demais rotas de escrita).
 * Extensões de escopo podem liberar perfis adicionais por resource via
 * `perfilPodeCriar` (ex.: tarefas/visualizador no gestao-de-tarefas-global).
 */
const PERFIS_PODEM_CRIAR: readonly string[] = ["admin", "gerente", "operador"]

export interface CrudListParams {
  page?: number
  pageSize?: number
  /**
   * Alias educativo de `pageSize` (idioma REST limit/offset). Só compete como
   * paginação quando `pageSize` está ausente E a tabela-resolvedora não possui
   * coluna homônima real (match de coluna vence — mesma política ordem→seq).
   */
  limit?: number
  /**
   * Alias derivado: vira página via `floor(offset / pageSizeEfetivo) + 1`
   * quando `page` está ausente E a tabela não possui coluna `offset` real.
   */
  offset?: number
  /** Busca textual: OR LIKE case-insensível nas colunas de texto (text/varchar). */
  search?: string
  /** Filtros por coluna (valores de query string). */
  filters: Record<string, string>
  /** Ordenação por colunas (validada contra a tabela). */
  orderBy?: CrudOrderByItem[]
}

@Injectable()
export class CrudService {
  private readonly schemas = new Map<
    string,
    { insert: ReturnType<typeof zodParaInsert>; update: ReturnType<typeof zodParaUpdate> }
  >()

  // ── Virtual resource: agentes do OpenClaw (Console OpenClaw) ─────────────
  private readonly consoleUrl: string
  private readonly consoleToken: string
  private readonly motorReconciliationUrl: string
  private consoleAgentesCache: { at: number; agents: Record<string, unknown>[] } | null = null
  private static readonly CONSOLE_CACHE_TTL_MS = 60_000
  /** Cache de campos virtuais de pivot por `${slug}:${resource}` (registry é imutável após o boot). */
  private readonly pivotCache = new Map<string, CampoPivot[]>()

  constructor(
    @Inject(SCHEMA_REGISTRY) private readonly registry: SchemaRegistry,
    @Inject(PROJECT_DB_FACTORY) private readonly factory: ProjectDbFactory,
    @Inject(ConfigService) private readonly configService: ConfigService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
    /**
     * Extensões de escopo por projeto (tenancy intra-projeto). Opcionais:
     * sem registro para o slug da sessão → comportamento 100% inalterado.
     */
    @Optional() @Inject(CRUD_ESCOPO_EXTENSIONS)
    private readonly extensoesEscopo?: ExtensaoEscopoCrud[],
    /**
     * task-p2-1298/2214 (B8): referência ao módulo para resolver a fronteira
     * durável de realtime (RealtimeMutationBoundaryService) sem acoplar o
     * grafo de módulos. Opcional: instâncias diretas (testes unitários) ficam
     * sem fronteira e seguem o caminho legado fire-and-forget.
     */
    @Optional() @Inject(ModuleRef)
    private readonly moduleRef?: ModuleRef,
  ) {
    this.consoleUrl =
      this.configService.get<string>("OPENCLAW_CONSOLE_URL") ||
      "https://openclaw-api.webconnect.com.br"
    this.consoleToken = (this.configService.get<string>("OPENCLAW_CONSOLE_TOKEN") || "").trim()
    this.motorReconciliationUrl = (
      this.configService.get<string>("MOTOR_RECONCILIATION_URL") ||
      this.configService.get<string>("MOTOR_DEV_URL") ||
      ""
    ).replace(/\/$/, "")
  }

  /** Extensão de escopo registrada para o slug (undefined = projeto sem tenancy custom). */
  private extensaoPara(slug: string): ExtensaoEscopoCrud | undefined {
    return this.extensoesEscopo?.find((extensao) => extensao.slug === slug)
  }

  /**
   * Contexto de negócio da sessão para projetos com extensão de escopo.
   * `escopoOrganizacao` é o valor injetado pelo guard de tenancy na request
   * (req.escopoOrganizacao) — tipado como unknown aqui para manter o módulo
   * genérico desacoplado dos tipos do projeto; a extensão valida e traduz.
   */
  private contextoDoEscopo(
    projeto: ProjetoResumo,
    escopoOrganizacao: unknown,
  ): { extensao: ExtensaoEscopoCrud; ctx: ContextoEscopoCrud } | undefined {
    const extensao = this.extensaoPara(projeto.slug)
    if (!extensao) return undefined
    return { extensao, ctx: extensao.contextoDaSessao(escopoOrganizacao, projeto.perfil) }
  }

  /** Resolve a tabela na whitelist do projeto; 404 fora dela. */
  resolverTabela(projeto: ProjetoResumo, resource: string): MySqlTable {
    if (resource === VIRTUAL_RESOURCE_OPENCLAW_AGENTES) {
      throw new Error("resolverTabela não suporta recursos virtuais")
    }
    if (RESOURCES_RESERVADOS.has(resource)) {
      throw new NotFoundException("Resource não encontrado")
    }
    const tabelas = this.registry.tabelasDoProjeto(projeto.slug)
    const tabela = tabelas?.[resource]
    if (!tabela) {
      throw new NotFoundException("Resource não encontrado")
    }
    return tabela
  }

  // ============================================================================
  // Virtual resource: agentes do OpenClaw
  // ============================================================================

  /**
   * Consulta os agentes do Console OpenClaw com cache de 60 s (a lista é
   * pequena e muda raramente; o TTL evita martelar o console a cada
   * abertura do formulário). Falha de rede → 503 legível, sem cache.
   */
  private async agentesDoConsole(): Promise<Record<string, unknown>[]> {
    if (
      this.consoleAgentesCache &&
      Date.now() - this.consoleAgentesCache.at < CrudService.CONSOLE_CACHE_TTL_MS
    ) {
      return this.consoleAgentesCache.agents
    }
    const url = new URL(`${this.consoleUrl}/api/agents`)
    const isHttps = url.protocol === "https:"
    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname,
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(this.consoleToken ? { Authorization: `Bearer ${this.consoleToken}` } : {}),
      },
      timeout: 10_000,
    }
    const body = await new Promise<string>((resolve, reject) => {
      const req = (isHttps ? httpsNodeRequest : httpNodeRequest)(options, (res) => {
        let dados = ""
        res.setEncoding("utf8")
        res.on("data", (chunk: string) => (dados += chunk))
        res.on("end", () => resolve(dados))
      })
      req.on("timeout", () => req.destroy(new Error("timeout")))
      req.on("error", reject)
      req.end()
    }).catch((erro: unknown) => {
      throw new BadRequestException(
        `Console OpenClaw indisponível: ${erro instanceof Error ? erro.message : String(erro)}`,
      )
    })
    let parsed: { agents?: Array<Record<string, unknown>> }
    try {
      parsed = JSON.parse(body)
    } catch {
      throw new BadRequestException("Console OpenClaw: resposta inválida")
    }
    const agents = Array.isArray(parsed.agents) ? parsed.agents : []
    this.consoleAgentesCache = { at: Date.now(), agents }
    return agents
  }

  private async listarAgentesMesclados(
    _projeto: ProjetoResumo,
    search?: string,
  ): Promise<Record<string, unknown>[]> {
    const consoleAgents = await this.agentesDoConsole()
    const rows = consoleAgents
      .filter((agent) => String(agent.id ?? ""))
      .map((agent) => ({
        id: String(agent.id),
        name: String(agent.name ?? agent.id),
        model: agent.model,
        status: agent.status,
      }))
    const termo = search?.trim().toLowerCase()
    if (!termo) return rows
    return rows.filter(
      (r) =>
        String(r.name).toLowerCase().includes(termo) ||
        String(r.id).toLowerCase().includes(termo) ||
        String(r.model ?? "").toLowerCase().includes(termo),
    )
  }

  async listarVirtual(
    projeto: ProjetoResumo,
    resource: string,
    params: CrudListParams,
  ): Promise<PaginatedResult<Record<string, unknown>>> {
    if (resource !== VIRTUAL_RESOURCE_OPENCLAW_AGENTES) {
      throw new NotFoundException("Resource não encontrado")
    }
    // Resource virtual: não há tabela, então limit/offset são SEMPRE aliases
    // (mesma extração/validação do listar, com os defaults próprios do virtual).
    const aliasPag = this.extrairAliasLimitOffset(null, params.filters)
    const limiteAlias = this.aliasPaginacaoDe(params.limit, aliasPag.limit, "limit")
    const deslocamentoAlias = this.aliasPaginacaoDe(params.offset, aliasPag.offset, "offset")
    const pageSize = Math.min(params.pageSize ?? limiteAlias ?? 100, 100)
    const page =
      params.page ??
      (deslocamentoAlias !== undefined
        ? Math.floor(deslocamentoAlias / pageSize) + 1
        : 1)
    if (page < 1 || pageSize < 1) {
      throw new BadRequestException("Paginação inválida")
    }
    const todos = await this.listarAgentesMesclados(projeto, params.search)
    const start = (page - 1) * pageSize
    return {
      items: todos.slice(start, start + pageSize),
      total: todos.length,
      page,
      pageSize,
    }
  }

  async detalharVirtual(
    projeto: ProjetoResumo,
    resource: string,
    id: string,
  ): Promise<Record<string, unknown>> {
    if (resource !== VIRTUAL_RESOURCE_OPENCLAW_AGENTES) {
      throw new NotFoundException("Resource não encontrado")
    }
    const rows = await this.listarAgentesMesclados(projeto)
    const linha = rows.find((r) => String(r.id) === id)
    if (!linha) {
      throw new NotFoundException("Registro não encontrado")
    }
    return linha
  }

  // ============================================================================
  // CRUD genérico (banco do projeto)
  // ============================================================================

  private schemasDe(projeto: ProjetoResumo, resource: string) {
    const chave = `${projeto.slug}:${resource}`
    let par = this.schemas.get(chave)
    if (!par) {
      const tabela = this.resolverTabela(projeto, resource)
      par = { insert: zodParaInsert(tabela), update: zodParaUpdate(tabela) }
      this.schemas.set(chave, par)
    }
    return par
  }

  private async dbDoProjeto(projeto: ProjetoResumo) {
    try {
      return await this.factory.obter({ id: projeto.id })
    } catch (erro: unknown) {
      if (ehErroDatabaseAusente(erro)) {
        throw new NotFoundException("Database do projeto indisponível")
      }
      throw erro
    }
  }

  private colunaDaTabela(
    tabela: MySqlTable,
    nome: string,
    contexto?: { projeto: ProjetoResumo; resource: string },
  ): Column {
    const colunas = getTableColumns(tabela)
    const colunaDireta = colunas[nome]
    if (colunaDireta) {
      return colunaDireta as unknown as Column
    }

    const correspondencias = Object.values(colunas).filter(
      (col) => col.name === nome,
    )
    if (correspondencias.length > 1) {
      throw new BadRequestException(`Coluna ambígua: ${nome}`)
    }
    if (correspondencias.length === 1) {
      return correspondencias[0] as unknown as Column
    }

    if (
      nome === "status" &&
      contexto?.resource === "tarefas" &&
      this.ehTarefasDoMotor(tabela)
    ) {
      throw new BadRequestException(
        `tarefas não possuem coluna status (status é derivado pelo motor); use GET /api/${contexto.projeto.slug}/tarefas-com-status[?status=...]`,
      )
    }

    // Alias educativo ordem→seq para subtarefas: a tabela `subtarefas` do
    // GerenteAgentes ordena por `seq` ('ordem da subtarefa', schema.ts) e o
    // chamador ad-hoc costuma enviar `ordem`. O alias só alcança nomes sem
    // correspondência real — match direto por nome drizzle ou col.name
    // snake_case permanece prioritário, então projetos cujo resource
    // `subtarefas` possua uma coluna `ordem` genuína NÃO mudam de
    // comportamento. Sem coluna seq na tabela-resolvedora mantém-se o 400
    // genérico (sem mensagem enganosa).
    if (
      nome === "ordem" &&
      contexto?.resource === "subtarefas"
    ) {
      const colunasComoRegistro = getTableColumns(tabela) as Record<string, Column>
      const seqPorChave = colunasComoRegistro.seq as unknown as Column | undefined
      const seqPorNome = Object.values(colunasComoRegistro).find(
        (col) => col.name === "seq",
      ) as Column | undefined
      const colunaSeq = seqPorChave ?? seqPorNome
      if (colunaSeq) return colunaSeq
    }

    throw new BadRequestException(`Coluna desconhecida: ${nome}`)
  }

  /**
   * Coluna homônima real da tabela: dupla checagem igual à do alias ordem→seq
   * (chave drizzle em getTableColumns E col.name snake_case). Se existir, o
   * parâmetro continua sendo filtro de coluna — nunca paginação.
   */
  private temColunaGenuina(tabela: MySqlTable, nome: string): boolean {
    const colunas = getTableColumns(tabela) as Record<string, Column>
    if (colunas[nome]) return true
    return Object.values(colunas).some((col) => col.name === nome)
  }

  /**
   * Extrai os aliases educativos limit/offset de `filters` quando a tabela
   *-resolvedora NÃO possui coluna homônima real (tabela=null → sempre alias,
   * usado pelo resource virtual). Não muta o objeto do chamador: clona antes
   * de remover as chaves consumidas. Valores violadores → 400 'Paginação
   * inválida' (inteiros; limit em [1,100]; offset >= 0).
   */
  private extrairAliasLimitOffset(
    tabela: MySqlTable | null,
    filters: Record<string, string>,
  ): { filters: Record<string, string>; limit?: number; offset?: number } {
    const podeAliasLimit = !tabela || !this.temColunaGenuina(tabela, "limit")
    const podeAliasOffset = !tabela || !this.temColunaGenuina(tabela, "offset")
    const temLimit = podeAliasLimit && filters.limit !== undefined
    const temOffset = podeAliasOffset && filters.offset !== undefined
    if (!temLimit && !temOffset) {
      return { filters }
    }
    const restantes = { ...filters }
    const limite = temLimit
      ? this.validarAliasPaginacao(restantes.limit as string, "limit")
      : undefined
    const deslocamento = temOffset
      ? this.validarAliasPaginacao(restantes.offset as string, "offset")
      : undefined
    if (temLimit) delete restantes.limit
    if (temOffset) delete restantes.offset
    return { filters: restantes, limit: limite, offset: deslocamento }
  }

  /** Valor explícito no params (número) valida; senão usa o extraído de filters. */
  private aliasPaginacaoDe(
    explicito: number | undefined,
    extraido: number | undefined,
    nome: "limit" | "offset",
  ): number | undefined {
    return explicito !== undefined ? this.validarAliasPaginacao(explicito, nome) : extraido
  }

  private validarAliasPaginacao(
    valor: string | number,
    nome: "limit" | "offset",
  ): number {
    const numero = Number(valor)
    const valido =
      Number.isInteger(numero) &&
      (nome === "limit" ? numero >= 1 && numero <= 100 : numero >= 0)
    if (!valido) {
      throw new BadRequestException("Paginação inválida")
    }
    return numero
  }

  private valorParaColuna(coluna: Column, valor: string): unknown {
    switch (coluna.dataType) {
      case "number":
      case "bigint": {
        const numero = Number(valor)
        if (Number.isNaN(numero)) {
          throw new BadRequestException(
            `Valor numérico inválido para ${coluna.name}`,
          )
        }
        return numero
      }
      case "boolean":
        return valor === "true" || valor === "1"
      default:
        return valor
    }
  }

  private colunaId(tabela: MySqlTable): Column {
    return this.colunaDaTabela(tabela, "id")
  }

  /**
   * Valida valuesLast contra a coluna: máximo de itens e compatibilidade
   * de tipo. Colunas numéricas exigem valores convertíveis para número;
   * colunas booleanas exigem 0/1/true/false; colunas string aceitam
   * qualquer string. Retorna os valores normalizados para o tipo da coluna.
   */
  private validarValuesLast(
    coluna: Column,
    valuesLast: (string | number)[],
    campo: string,
  ): (string | number)[] {
    if (valuesLast.length > ORDER_BY_VALUES_LAST_MAX) {
      throw new BadRequestException(
        `valuesLast de "${campo}" excede o máximo de ${ORDER_BY_VALUES_LAST_MAX} itens`,
      )
    }
    if (valuesLast.length === 0) return valuesLast

    const tipo = coluna.dataType
    if (tipo === "number" || tipo === "bigint") {
      for (const v of valuesLast) {
        if (typeof v === "string" && Number.isNaN(Number(v))) {
          throw new BadRequestException(
            `valuesLast de "${campo}": valor "${v}" incompatível com coluna numérica`,
          )
        }
      }
      return valuesLast.map((v) => (typeof v === "string" ? Number(v) : v))
    }
    if (tipo === "boolean") {
      const validos = new Set(["0", "1", "true", "false", 0, 1])
      for (const v of valuesLast) {
        if (!validos.has(v)) {
          throw new BadRequestException(
            `valuesLast de "${campo}": valor "${String(v)}" incompatível com coluna booleana`,
          )
        }
      }
    }
    // string e outros tipos: aceita qualquer valor como string
    return valuesLast
  }

  /**
   * Gera expressão SQL CASE WHEN segura para valuesLast: coloca os valores
   * especificados no final da ordenação. O SQL resultante é:
   *   CASE WHEN `col` IN (v1, v2, ...) THEN 1 ELSE 0 END
   * Usado como expressão primária de sort; a coluna real (ASC/DESC) fica
   * como expressão secundária para ordenar dentro de cada grupo.
   *
   * Seguro contra SQL injection: valores são passados via parâmetros do
   * drizzle (sql`` template), nunca concatenados como string.
   */
  private caseWhenValuesLast(
    coluna: Column,
    valuesLast: (string | number)[],
  ): ReturnType<typeof sql> {
    const valoresSql = sql.join(
      valuesLast.map((v) => sql`${v}`),
      sql`, `,
    )
    return sql`CASE WHEN ${coluna} IN (${valoresSql}) THEN 1 ELSE 0 END`
  }

  /**
   * Colunas indexáveis por texto para o search (LIKE case-insensível):
   * char, varchar e text (dataType string + columnType texto). JSON é
   * excluído para evitar SQL inválido (JSON não aceita LIKE).
   */
  private colunasDeTexto(tabela: MySqlTable): Column[] {
    const columnas = Object.values(getTableColumns(tabela)) as unknown as Column[]
    return columnas.filter((c) => {
      if (c.dataType !== "string") return false
      const tipo = c.columnType as string
      return tipo === "MySqlText" || tipo.startsWith("MySqlVarChar") || tipo.startsWith("MySqlChar")
    })
  }

  /**
   * Monta a condição de busca: OR de `lower(col) like %termo%` sobre as
   * colunas de texto da tabela.
   *
   * Por que `lower(col) like` e não `ilike`?
   * O Drizzle em MySQL renderiza `ilike` como o token literal `ilike`
   * (não SQL válido — o MySQL não tem operador ILIKE). Para busca
   * case-insensitive real, usamos `lower(col) like %termo%` (termo em
   * minúsculas). O MySQL com collation ci_ já é case-insensitive,
   * mas lower() garante a semântica independentemente da collation.
   * Sem termo ou sem coluna de texto → undefined (sem filtro).
   */
  private condicaoDeBusca(tabela: MySqlTable, search?: string) {
    const termo = search?.trim().toLowerCase()
    if (!termo) return undefined
    const colunas = this.colunasDeTexto(tabela)
    if (colunas.length === 0) return undefined
    const padrao = `%${termo}%`
    const condicoes = colunas.map((c) =>
      like(sql`lower(${c})`, padrao),
    )
    return condicoes.length === 1
      ? condicoes[0]
      : or(...condicoes)
  }

  async listar(
    projeto: ProjetoResumo,
    resource: string,
    params: CrudListParams,
    escopoOrganizacao?: unknown,
  ): Promise<PaginatedResult<Record<string, unknown>>> {
    const tabela = this.resolverTabela(projeto, resource)

    // Aliases educativos limit/offset (idioma REST): só competem como paginação
    // quando a tabela NÃO tem coluna homônima real — match de coluna vence (mesma
    // política ordem→seq). Precedência: pageSize explícito > limit; page explícito >
    // offset (page = floor(offset / pageSizeEfetivo) + 1).
    const aliasPag = this.extrairAliasLimitOffset(tabela, params.filters)
    const limiteAlias = this.aliasPaginacaoDe(params.limit, aliasPag.limit, "limit")
    const deslocamentoAlias = this.aliasPaginacaoDe(params.offset, aliasPag.offset, "offset")
    const pageSize = params.pageSize ?? limiteAlias ?? 20
    const page =
      params.page ??
      (deslocamentoAlias !== undefined
        ? Math.floor(deslocamentoAlias / pageSize) + 1
        : 1)
    if (page < 1 || pageSize < 1 || pageSize > 100) {
      throw new BadRequestException("Paginação inválida")
    }

    // Valida filtros contra a tabela ANTES de abrir conexão.
    const condicoes = Object.entries(aliasPag.filters).map(([nome, valor]) => {
      const coluna = this.colunaDaTabela(tabela, nome, { projeto, resource })
      return eq(coluna as never, this.valorParaColuna(coluna, valor) as never)
    })
    // Tenancy intra-projeto: filtro row-level adicional (extensão por slug).
    const escopo = this.contextoDoEscopo(projeto, escopoOrganizacao)
    if (escopo) {
      // Barreira de LEITURA por resource (macro #11, chave de provedor):
      // extensões que vetam o resource para QUALQUER operação (ex.: a
      // tabela `cofre`) respondem 403 ANTES de abrir conexão — segredos
      // cifrados jamais saem pelo CRUD genérico.
      const bloqueioLeitura = escopo.extensao.operacaoBloqueada(resource, "read")
      if (bloqueioLeitura) throw new ForbiddenException(bloqueioLeitura)
      const condicaoEscopo = escopo.extensao.condicaoLeitura(resource, tabela, escopo.ctx)
      if (condicaoEscopo) condicoes.push(condicaoEscopo as never)
    }
    const busca = this.condicaoDeBusca(tabela, params.search)
    const condicoesFinais = busca ? [...condicoes, busca] : condicoes
    const onde = condicoesFinais.length > 0 ? and(...(condicoesFinais as never[])) : undefined

    // Valida e prepara orderBy contra a tabela ANTES de abrir conexão.
    const orderByCols = params.orderBy?.map((item) => {
      const coluna = this.colunaDaTabela(tabela, item.campo, { projeto, resource })
      const normalizedValuesLast = item.valuesLast
        ? this.validarValuesLast(coluna, item.valuesLast, item.campo)
        : undefined
      return { coluna, direction: item.direction, valuesLast: normalizedValuesLast }
    })

    const db = await this.dbDoProjeto(projeto)
    try {
      const total = await db
        .select({ quantidade: sql<number>`count(*)` })
        .from(tabela)
        .where(onde)

      // Build query with conditional orderBy
      const orderExpressions: unknown[] = []
      if (orderByCols) {
        for (const item of orderByCols) {
          if (item.valuesLast && item.valuesLast.length > 0) {
            // CASE WHEN coloca valuesLast no final; secundária: coluna ASC/DESC
            orderExpressions.push(
              asc(this.caseWhenValuesLast(item.coluna, item.valuesLast)),
            )
          }
          orderExpressions.push(
            item.direction === "desc"
              ? desc(item.coluna as never)
              : asc(item.coluna as never),
          )
        }
      }

      const baseQuery = db.select().from(tabela).where(onde)
      const items = await (
        orderExpressions.length > 0
          ? baseQuery.orderBy(...(orderExpressions as never[])).limit(pageSize).offset((page - 1) * pageSize)
          : baseQuery.limit(pageSize).offset((page - 1) * pageSize)
      )

      const itemsNormalizados = resource === "tarefas" && this.ehTarefasDoMotor(tabela)
        ? await this.anexarDependencias(db, items as Record<string, unknown>[])
        : items as Record<string, unknown>[]
      const itemsComPivots = await this.anexarPivots(
        db,
        projeto,
        resource,
        itemsNormalizados,
      )
      const itemsVisiveis = this.ocultarCamposSensiveis(escopo, resource, tabela, itemsComPivots)
      await this.anexarCamposDerivados(escopo, db, tabela, itemsVisiveis)
      return {
        items: itemsVisiveis,
        total: Number(total.at(0)?.quantidade ?? 0),
        page,
        pageSize,
      }
    } catch (erro: unknown) {
      if (ehErroDatabaseAusente(erro)) {
        throw new NotFoundException("Database do projeto indisponível")
      }
      throw erro
    }
  }

  async detalhar(
    projeto: ProjetoResumo,
    resource: string,
    id: number,
    escopoOrganizacao?: unknown,
  ): Promise<Record<string, unknown>> {
    const tabela = this.resolverTabela(projeto, resource)
    // Tenancy intra-projeto: id de outra organização responde como não encontrado.
    const escopo = this.contextoDoEscopo(projeto, escopoOrganizacao)
    // Barreira de LEITURA por resource (mesma regra de listar): extensões
    // que vetam o resource por completo respondem 403 antes do banco.
    if (escopo) {
      const bloqueioLeitura = escopo.extensao.operacaoBloqueada(resource, "read")
      if (bloqueioLeitura) throw new ForbiddenException(bloqueioLeitura)
    }
    const condicaoEscopo = escopo
      ? escopo.extensao.condicaoLeitura(resource, tabela, escopo.ctx)
      : undefined
    const onde = condicaoEscopo
      ? and(eq(this.colunaId(tabela) as never, id as never), condicaoEscopo)
      : eq(this.colunaId(tabela) as never, id as never)
    const db = await this.dbDoProjeto(projeto)
    const linhas = await db
      .select()
      .from(tabela)
      .where(onde)
      .limit(1)
    const linha = linhas.at(0)
    if (!linha) {
      throw new NotFoundException("Registro não encontrado")
    }
    const resultado = linha as Record<string, unknown>
    const base =
      resource === "tarefas" && this.ehTarefasDoMotor(tabela)
        ? (await this.anexarDependencias(db, [resultado]))[0]!
        : resultado
    const comPivots = (await this.anexarPivots(db, projeto, resource, [base]))[0]!
    const visivel = this.ocultarCamposSensiveis(escopo, resource, tabela, [comPivots])
    await this.anexarCamposDerivados(escopo, db, tabela, visivel)
    return visivel[0]!
  }

  /**
   * Campos derivados readOnly da extensão (tarefa 1269/S5 — C7): acrescenta
   * às linhas serializadas valores CALCULADOS do banco (ex.: usosCount e
   * saldos de cupons, que não existem como colunas). Aplicado depois da
   * barreira de campos sensíveis; hook opcional — sem hook, resposta
   * byte-idêntica à anterior (demais slugs inalterados).
   */
  private async anexarCamposDerivados(
    escopo: { extensao: ExtensaoEscopoCrud; ctx: ContextoEscopoCrud } | undefined,
    db: unknown,
    tabela: MySqlTable,
    linhas: Record<string, unknown>[],
  ): Promise<void> {
    if (!escopo?.extensao.camposDerivadosNaLeitura || linhas.length === 0) return
    await escopo.extensao.camposDerivadosNaLeitura(
      db as never,
      tabela,
      linhas,
      escopo.ctx,
    )
  }

  /**
   * Barreira de leitura por perfil (regra de campo da extensão de escopo):
   * remove da linha serializada os campos que o perfil da sessão não pode
   * ver (ex.: cpf/telefone/email de colaboradores para operador/visualizador
   * no gestao-de-tarefas-global). Sem extensão/regra → linhas intactas.
   * Aplicado em listar/detalhar (e, por consequência, nas respostas de
   * criar/atualizar que releem via detalhar).
   */
  private ocultarCamposSensiveis(
    escopo: { extensao: ExtensaoEscopoCrud; ctx: ContextoEscopoCrud } | undefined,
    resource: string,
    tabela: MySqlTable,
    linhas: Record<string, unknown>[],
  ): Record<string, unknown>[] {
    const campos = escopo?.extensao.camposSensiveisNaLeitura?.(resource, tabela, escopo.ctx)
    if (!campos || campos.length === 0) return linhas
    return linhas.map((linha) => {
      const tem = campos.some((campo) => campo in linha)
      if (!tem) return linha
      const saida = { ...linha }
      for (const campo of campos) delete saida[campo]
      return saida
    })
  }

  /**
   * Converte chaves snake_case (coluna.name, contrato do formulário) para as
   * propriedades TS do schema (camelCase) que o drizzle aceita em values/set.
   * O zodParaInsert valida pelo nome da coluna; o drizzle espera a propriedade
   * (chaves não reconhecidas são ignoradas silenciosamente → default → 1364).
   */
  private paraChavesDoDrizzle(
    tabela: MySqlTable,
    dados: Record<string, unknown>,
  ): Record<string, unknown> {
    const colunas = getTableColumns(tabela)
    const mapa = new Map<string, string>()
    for (const [prop, coluna] of Object.entries(colunas)) {
      mapa.set(coluna.name, prop)
    }
    const saida: Record<string, unknown> = {}
    for (const [chave, valor] of Object.entries(dados)) {
      const prop = mapa.get(chave)
      saida[prop ?? chave] = valor
    }
    return saida
  }

  /**
   * Converte chaves camelCase (propriedades TS do schema, contrato do
   * formulário web) para snake_case (coluna.name, contrato do zod/API).
   * Chaves que já estão em snake_case (API direta) passam intactas;
   * chaves inexistentes permanecem e o zod strict rejeita.
   */
  private normalizarChaves(
    tabela: MySqlTable,
    dados: unknown,
  ): Record<string, unknown> {
    // Corpo não-objeto (null, array, primitivo) segue para o zod rejeitar.
    if (typeof dados !== "object" || dados === null || Array.isArray(dados)) {
      return dados as Record<string, unknown>
    }
    const colunas = getTableColumns(tabela)
    const porProp = new Map<string, string>()
    for (const [prop, coluna] of Object.entries(colunas)) {
      porProp.set(prop, coluna.name)
    }
    const saida: Record<string, unknown> = {}
    for (const [chave, valor] of Object.entries(dados)) {
      saida[porProp.get(chave) ?? chave] = valor
    }
    return saida
  }

  /**
   * task-p2-1298/2214 (B8): resolve a fronteira durável para o CRUD de
   * tarefas/subtarefas do projeto do Motor. `undefined` quando o resource não
   * é dos Motor (homônimos de outros projetos), quando a fronteira não está
   * registrável (instâncias diretas em testes unitários) ou quando o ModuleRef
   * não foi injetado — nesses casos o caminho legado fire-and-forget de
   * `publicarEventoCrud` permanece intacto.
   */
  private bordaDuravelDoCrud(
    projeto: ProjetoResumo,
    resource: string,
  ): RealtimeMutationBoundaryService | undefined {
    if (resource !== "tarefas" && resource !== "subtarefas") return undefined
    const tabelaTarefas = this.registry.tabelasDoProjeto(projeto.slug)?.tarefas
    if (!tabelaTarefas || !this.ehTarefasDoMotor(tabelaTarefas)) return undefined
    if (!this.moduleRef) return undefined
    try {
      return this.moduleRef.get(RealtimeMutationBoundaryService, { strict: false })
    } catch {
      return undefined
    }
  }

  /**
   * task-p2-1298/2214 (B8): grava no outbox, usando a transação do chamador,
   * o MESMO envelope que `publicarEventoCrud` publicaria (paridade de
   * payload/source/roteamento). Retorna a tarefa a que o evento se refere
   * (tarefa pai, no caso de subtarefas) e o eventId agendado — `eventId: null`
   * quando não há evento durável (task.deleted suprimido pelo B7, escopo
   * inválido), `undefined` quando nem o branch legado deveria rodar depois.
   */
  private async agendarEventoCrudNoTx(
    tx: any,
    borda: RealtimeMutationBoundaryService,
    projeto: ProjetoResumo,
    resource: string,
    operacao: "created" | "updated" | "deleted",
    tabela: MySqlTable,
    linhaId: number,
    linhaPrevia?: Record<string, unknown>,
  ): Promise<{ taskId: number; eventId: string | null } | undefined> {
    if (resource === "tarefas") {
      // B7 (2213): a exclusão de tarefas pelo CRUD genérico NÃO emite
      // task.deleted — o caminho canônico é DELETE /api/motor/task/:id.
      if (operacao === "deleted") return { taskId: linhaId, eventId: null }
      const linhas = await tx
        .select()
        .from(tabela)
        .where(eq(this.colunaId(tabela) as never, linhaId as never))
        .limit(1)
      const bruta = linhas.at(0) as Record<string, unknown> | undefined
      if (!bruta) return { taskId: linhaId, eventId: null }
      const comDeps = (await this.anexarDependencias(tx, [bruta]))[0]!
      const managedProjectId = Number(comDeps.projetoId ?? comDeps.projeto_id)
      let eventId: string | null = null
      if (Number.isSafeInteger(managedProjectId) && managedProjectId > 0) {
        // `tarefas.status` não existe mais — status só sai no evento quando há
        // valor real persistente (mesma regra do caminho legado).
        const status = typeof comDeps.status === "string" ? comDeps.status.trim() : ""
        const dependencias = Array.isArray(comDeps.dependsOnTaskIds)
          ? (comDeps.dependsOnTaskIds as unknown[]).map((valor) => Number(valor))
          : []
        const payload: Record<string, unknown> = {
          id: linhaId,
          titulo: String(comDeps.titulo ?? ""),
          descricao: comDeps.descricao == null ? null : String(comDeps.descricao),
          dependsOnTaskIds: dependencias,
          managedProjectId,
          updatedAt: this.dataParaEvento(comDeps.updatedAt ?? comDeps.updated_at),
        }
        if (comDeps.tipo != null) payload.tipo = String(comDeps.tipo)
        if (status) payload.status = status
        eventId = await borda.agendarEvento(tx, {
          taskId: linhaId,
          type: `task.${operacao}`,
          payload,
          projectId: projeto.id,
        })
      }
      return { taskId: linhaId, eventId }
    }

    // subtarefas: a linha pode já estar removida (deleted) — usa a prévia.
    let bruta: Record<string, unknown> | undefined
    if (operacao === "deleted" && linhaPrevia) {
      bruta = linhaPrevia
    } else {
      const linhas = await tx
        .select()
        .from(tabela)
        .where(eq(this.colunaId(tabela) as never, linhaId as never))
        .limit(1)
      bruta = linhas.at(0) as Record<string, unknown> | undefined
    }
    if (!bruta) return undefined
    const tarefaId = Number(bruta.tarefaId ?? bruta.tarefa_id)
    if (!Number.isSafeInteger(tarefaId) || tarefaId <= 0) return undefined
    const tabelaPai = this.registry.tabelasDoProjeto(projeto.slug)?.tarefas
    if (!tabelaPai) return { taskId: tarefaId, eventId: null }
    const colunasPai = getTableColumns(tabelaPai) as Record<string, Column>
    if (!colunasPai.projetoId) return { taskId: tarefaId, eventId: null }
    const pais = await tx
      .select({ projetoId: colunasPai.projetoId as MySqlColumn })
      .from(tabelaPai)
      .where(eq(this.colunaId(tabelaPai) as never, tarefaId as never))
      .limit(1)
    const managedProjectId = Number(pais.at(0)?.projetoId)
    let eventId: string | null = null
    if (Number.isSafeInteger(managedProjectId) && managedProjectId > 0) {
      eventId = await borda.agendarEvento(tx, {
        taskId: tarefaId,
        type: `subtask.${operacao}`,
        subtaskId: linhaId,
        payload: {
          id: linhaId,
          tarefaId,
          seq: Number(bruta.seq),
          titulo: String(bruta.titulo ?? ""),
          status: String(bruta.status ?? ""),
          resultado: bruta.resultado ?? null,
          managedProjectId,
        },
        projectId: projeto.id,
      })
    }
    return { taskId: tarefaId, eventId }
  }

  /**
   * task-p2-1298/2214 (B8/B12): pós-commit do caminho durável — publica em
   * processo via `despachar` (que marca `published`) e mantém o sinal
   * best-effort de reconciliação do Motor. Falha de publicação em processo
   * não perde o evento: a linha segue `pending` e o despachante do Motor a
   * recupera pela esteira HTTP.
   */
  private async concluirPublicacaoDuravel(
    borda: RealtimeMutationBoundaryService,
    duravel: { taskId: number; eventId: string | null },
    db: any,
  ): Promise<void> {
    if (duravel.eventId) {
      await borda.despachar(db, duravel.taskId, [duravel.eventId], "crud")
    }
    await this.solicitarReconciliação(String(duravel.taskId))
  }

  /** Publica o evento somente depois que a operação do CRUD terminou com sucesso. */
  private async publicarEventoCrud(
    projeto: ProjetoResumo,
    resource: string,
    operacao: "created" | "updated" | "deleted",
    linha: Record<string, unknown>,
  ): Promise<void> {
    if (resource !== "tarefas" && resource !== "subtarefas") return

    const id = Number(linha.id)
    if (!Number.isSafeInteger(id) || id <= 0) return

    // "tarefas"/"subtarefas" são homônimos entre projetos: eventos realtime e
    // reconciliação do Motor valem apenas quando a tabela do projeto do token
    // é a do Motor (tarefas com coluna projetoId). Tabelas de negócio homônimas
    // de outros projetos não alimentam o fluxo do Motor.
    const tabelaTarefas = this.registry.tabelasDoProjeto(projeto.slug)?.tarefas
    if (!tabelaTarefas || !this.ehTarefasDoMotor(tabelaTarefas)) return

    if (resource === "tarefas") {
      // task-p2-1298/2213 (B7): a remoção de tarefas do motor pelo CRUD
      // genérico (:slug/tarefas/:id) NÃO confirma a exclusão no motor — a
      // linha Some do banco sem as validações do DELETE /api/motor/task/:id
      // (execução ativa/subtarefas em execução). Nenhum `task.deleted` pode
      // ser publicado sem confirmação: o caminho canônico é
      // GerenteAgentesService.excluirTarefa, que emite via outbox após o ok
      // do motor. Aqui o evento é suprimido (a reconciliação abaixo segue
      // para o motor convergir o estado derivado).
      if (operacao === "deleted") {
        await this.solicitarReconciliação(String(id))
        return
      }
      const managedProjectId = Number(linha.projetoId ?? linha.projeto_id)
      if (this.realtime && Number.isSafeInteger(managedProjectId) && managedProjectId > 0) {
        // `tarefas.status` não existe mais: o status canônico é derivado pelo
        // Motor. Serializar status vazio sobrescreveria (ou esvaziaria) o
        // status exibido no Mapa de Agentes; o campo só sai no evento quando
        // há um valor real persistente.
        const status = typeof linha.status === "string" ? linha.status.trim() : ""
        const dependencias = Array.isArray(linha.dependsOnTaskIds)
          ? (linha.dependsOnTaskIds as unknown[]).map((valor) => Number(valor))
          : []
        const payload: Record<string, unknown> = {
          id,
          titulo: String(linha.titulo ?? ""),
          descricao: linha.descricao == null ? null : String(linha.descricao),
          dependsOnTaskIds: dependencias,
          managedProjectId,
          updatedAt: this.dataParaEvento(linha.updatedAt ?? linha.updated_at),
        }
        if (linha.tipo != null) payload.tipo = String(linha.tipo)
        if (status) payload.status = status
        this.realtime.publicar({
          eventId: randomUUID(),
          occurredAt: new Date().toISOString(),
          source: "crud",
          projectId: projeto.id,
          taskId: id,
          type: `task.${operacao}`,
          payload,
        })
      }
      await this.solicitarReconciliação(String(id))
      return
    }

    const tarefaId = Number(linha.tarefaId ?? linha.tarefa_id)
    if (!Number.isSafeInteger(tarefaId) || tarefaId <= 0) return
    // Subtarefas não carregam projetoId: o escopo realtime é o projeto da
    // tarefa pai, que é resolvido no banco do projeto da sessão.
    const tarefa = this.registry.tabelasDoProjeto(projeto.slug)?.tarefas
    if (!tarefa) {
      await this.solicitarReconciliação(String(tarefaId))
      return
    }
    const colunasTarefa = getTableColumns(tarefa) as Record<string, Column>
    if (!colunasTarefa.projetoId) {
      await this.solicitarReconciliação(String(tarefaId))
      return
    }
    const db = await this.dbDoProjeto(projeto)
    const pai = await db
      .select({ projetoId: colunasTarefa.projetoId as MySqlColumn })
      .from(tarefa)
      .where(eq(this.colunaId(tarefa) as never, tarefaId as never))
      .limit(1)
    const managedProjectId = Number(pai.at(0)?.projetoId)
    if (this.realtime && Number.isSafeInteger(managedProjectId) && managedProjectId > 0) {
      this.realtime.publicar({
        eventId: randomUUID(),
        occurredAt: new Date().toISOString(),
        source: "crud",
        projectId: projeto.id,
        taskId: tarefaId,
        type: `subtask.${operacao}`,
        payload: {
          id,
          tarefaId,
          seq: Number(linha.seq),
          titulo: String(linha.titulo ?? ""),
          status: String(linha.status ?? ""),
          resultado: linha.resultado ?? null,
          managedProjectId,
        },
      })
    }
    await this.solicitarReconciliação(String(tarefaId))
  }

  /**
   * A mutação CRUD é a borda durável da alteração de tarefa/subtarefa. O
   * Motor recebe um sinal best-effort; a decisão e a deduplicação continuam
   * no reconciliador transacional do próprio Motor.
   */
  private async solicitarReconciliação(taskId: string): Promise<void> {
    if (!this.motorReconciliationUrl) return
    try {
      const response = await fetch(
        `${this.motorReconciliationUrl}/api/motor/reconcile/task/${encodeURIComponent(taskId)}`,
        { method: "POST", signal: AbortSignal.timeout(3_000) },
      )
      if (!response.ok) {
        console.warn(`[CrudService] Motor não aceitou reconciliação da tarefa ${taskId}: HTTP ${response.status}`)
      }
    } catch (erro) {
      // A alteração CRUD já foi concluída. O boot seguinte do Motor fará a
      // varredura de segurança caso o processo esteja temporariamente fora.
      console.warn(`[CrudService] Falha ao solicitar reconciliação da tarefa ${taskId}:`, erro instanceof Error ? erro.message : String(erro))
    }
  }

  private dataParaEvento(valor: unknown): unknown {
    return valor instanceof Date ? valor.toISOString() : valor
  }

  /** Extrai o contrato novo sem deixar a lista chegar ao Zod derivado da tabela. */
  private normalizarDependencias(corpo: unknown): { payload: Record<string, unknown>; ids?: number[] } {
    if (typeof corpo !== "object" || corpo === null || Array.isArray(corpo)) return { payload: corpo as Record<string, unknown> }
    const original = corpo as Record<string, unknown>
    const payload = { ...original }
    const lista = original.dependsOnTaskIds ?? original.depends_on_task_ids
    const singular = original.dependsOnTaskId ?? original.depends_on_task_id
    if (lista !== undefined || singular !== undefined) {
      const valores = lista !== undefined ? lista : (singular == null || singular === "" ? [] : [singular])
      if (!Array.isArray(valores)) throw new BadRequestException("dependsOnTaskIds deve ser um array")
      const ids = valores.map((id) => typeof id === "number" ? id : Number(id))
      payload.dependsOnTaskId = ids[0] ?? null
      delete payload.dependsOnTaskIds
      delete payload.depends_on_task_ids
      return { payload, ids }
    }
    return { payload }
  }

  private async validarDependenciasTarefa(db: any, projetoId: number, tarefaId: number | null, ids: number[]): Promise<void> {
    if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
      throw new BadRequestException("dependsOnTaskIds deve conter IDs positivos, inteiros e sem repetição")
    }
    if (tarefaId != null && ids.includes(tarefaId)) throw new BadRequestException("Uma tarefa não pode depender dela mesma")
    const tarefasValidas = ids.length === 0 ? [] : await db.select({ id: tarefas.id, projetoId: tarefas.projetoId }).from(tarefas).where(inArray(tarefas.id, ids))
    if (tarefasValidas.length !== ids.length || tarefasValidas.some((row: { projetoId: number }) => Number(row.projetoId) !== projetoId)) {
      throw new BadRequestException("Toda dependência deve existir e pertencer ao mesmo projeto")
    }
    if (tarefaId == null || ids.length === 0) return
    const todos = await db.select({ id: tarefas.id, projetoId: tarefas.projetoId, legacy: tarefas.dependsOnTaskId }).from(tarefas).where(eq(tarefas.projetoId, projetoId))
    const ligacoes = await db.select({ tarefaId: tarefaDependencias.tarefaId, dependeDeTarefaId: tarefaDependencias.dependeDeTarefaId }).from(tarefaDependencias)
    const edges = new Map<number, number[]>()
    for (const row of todos) edges.set(Number(row.id), row.legacy == null ? [] : [Number(row.legacy)])
    for (const row of ligacoes) {
      const origem = Number(row.tarefaId)
      if (edges.has(origem)) edges.set(origem, [...(edges.get(origem) ?? []), Number(row.dependeDeTarefaId)])
    }
    edges.set(tarefaId, ids)
    const visiting = new Set<number>(), visited = new Set<number>()
    const visit = (node: number): boolean => {
      if (visiting.has(node)) return true
      if (visited.has(node)) return false
      visiting.add(node)
      for (const next of edges.get(node) ?? []) if (visit(next)) return true
      visiting.delete(node); visited.add(node); return false
    }
    if ([...edges.keys()].some(visit)) throw new BadRequestException("A dependência informada forma um ciclo")
  }

  /**
   * Discriminador do Motor: o resource "tarefas" é homônimo entre projetos —
   * as tarefas do Motor (gerenteagentes) têm a coluna projetoId (projeto_id)
   * e external_id; tabelas de negócio homônimas de outros projetos (ex.:
   * gestao-de-tarefas-global) não têm. Os tratamentos exclusivos do Motor
   * (validação de projeto_id/dependências, external_id, tarefa_dependencias,
   * realtime e reconciliação) só valem para a tabela do Motor.
   */
  private ehTarefasDoMotor(tabela: MySqlTable): boolean {
    const colunas = getTableColumns(tabela) as Record<string, Column>
    return Boolean(colunas.projetoId)
  }

  private async anexarDependencias(db: any, linhas: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
    if (linhas.length === 0) return linhas
    const ids = linhas.map((linha) => Number(linha.id)).filter((id) => Number.isSafeInteger(id) && id > 0)
    const ligacoes = ids.length === 0 ? [] : await db.select({ tarefaId: tarefaDependencias.tarefaId, dependeDeTarefaId: tarefaDependencias.dependeDeTarefaId }).from(tarefaDependencias).where(inArray(tarefaDependencias.tarefaId, ids))
    const porTarefa = new Map<number, number[]>()
    for (const ligacao of ligacoes) porTarefa.set(Number(ligacao.tarefaId), [...(porTarefa.get(Number(ligacao.tarefaId)) ?? []), Number(ligacao.dependeDeTarefaId)])
    return linhas.map((linha) => {
      const legado = linha.dependsOnTaskId == null ? [] : [Number(linha.dependsOnTaskId)]
      const dependencias = [...new Set([...(porTarefa.get(Number(linha.id)) ?? []), ...legado])]
      return { ...linha, dependsOnTaskIds: dependencias, dependsOnTaskId: dependencias[0] ?? null }
    })
  }

  /**
   * Campos virtuais de pivot N:N do resource (ex.: "tags" em tarefas via
   * tarefa_tags). Detectados pela convenção do schema-tools (id + 2 FKs para
   * tabelas diferentes, sem outras colunas) — ver detectar-pivots.ts.
   */
  private camposPivotDo(projeto: ProjetoResumo, resource: string): CampoPivot[] {
    const chave = `${projeto.slug}:${resource}`
    const emCache = this.pivotCache.get(chave)
    if (emCache) return emCache
    const tabelas = this.registry.tabelasDoProjeto(projeto.slug)
    const campos = tabelas ? camposPivotDoResource(tabelas, resource) : []
    this.pivotCache.set(chave, campos)
    return campos
  }

  /**
   * Remove do corpo os campos virtuais de pivot (arrays de ids) antes do Zod
   * derivado da tabela (strict). Ausência/null/"" = "não mexer no pivot";
   * array (inclusive vazio) = sincronizar.
   */
  private extrairPivots(
    corpo: unknown,
    campos: CampoPivot[],
  ): { payload: unknown; valores: Map<string, number[]> } {
    const valores = new Map<string, number[]>()
    if (
      campos.length === 0 ||
      typeof corpo !== "object" ||
      corpo === null ||
      Array.isArray(corpo)
    ) {
      return { payload: corpo, valores }
    }
    const original = corpo as Record<string, unknown>
    const payload: Record<string, unknown> = { ...original }
    for (const campo of campos) {
      if (!(campo.campo in payload)) continue
      const bruto = payload[campo.campo]
      delete payload[campo.campo]
      if (bruto === undefined || bruto === null || bruto === "") continue
      if (!Array.isArray(bruto)) {
        throw new BadRequestException(
          `Campo "${campo.campo}" deve ser um array de ids`,
        )
      }
      const ids: number[] = []
      for (const item of bruto) {
        const id = typeof item === "number" ? item : Number(item)
        if (!Number.isSafeInteger(id) || id <= 0) {
          throw new BadRequestException(
            `Campo "${campo.campo}" deve conter apenas ids positivos`,
          )
        }
        if (!ids.includes(id)) ids.push(id)
      }
      valores.set(campo.campo, ids)
    }
    return { payload, valores }
  }

  /**
   * Sincroniza os pivots do registro pai (delete + insert dos vínculos).
   * Valida a existência dos ids do outro lado antes de gravar (FK violada
   * viraria erro 500 opaco).
   */
  private async sincronizarPivots(
    db: DbDoProjeto,
    campos: CampoPivot[],
    valores: Map<string, number[]>,
    paiId: number,
    escopo?: { extensao: ExtensaoEscopoCrud; ctx: ContextoEscopoCrud },
  ): Promise<void> {
    for (const [campoNome, ids] of valores) {
      const campo = campos.find((c) => c.campo === campoNome)
      if (!campo) continue
      const colunaIdOposta = this.colunaId(campo.tabelaOposta)
      if (ids.length > 0) {
        // Tenancy intra-projeto: ids do lado oposto também precisam estar no
        // escopo da sessão (ex.: tags de outra organização são rejeitadas).
        const condicaoOposta = escopo
          ? escopo.extensao.condicaoPivotOposto(campo, escopo.ctx)
          : undefined
        const onde = condicaoOposta
          ? and(inArray(colunaIdOposta as never, ids as never), condicaoOposta)
          : inArray(colunaIdOposta as never, ids as never)
        const existentes = await db
          .select({ id: colunaIdOposta as never })
          .from(campo.tabelaOposta)
          .where(onde)
        if (existentes.length !== ids.length) {
          throw new BadRequestException(
            escopo
              ? `Campo "${campoNome}": há id inexistente ou fora do escopo da organização em ${campo.resourceOposto}`
              : `Campo "${campoNome}": há id inexistente em ${campo.resourceOposto}`,
          )
        }
      }
      const colunasPivot = getTableColumns(campo.tabelaPivot) as Record<string, Column>
      const colunaPai = colunasPivot[campo.fkPaiProp]
      if (!colunaPai) continue
      await db
        .delete(campo.tabelaPivot)
        .where(eq(colunaPai as never, paiId as never))
      if (ids.length > 0) {
        await db
          .insert(campo.tabelaPivot)
          .values(
            ids.map((id) => ({
              [campo.fkPaiProp]: paiId,
              [campo.fkOpostoProp]: id,
            })) as never,
          )
      }
    }
  }

  /**
   * Anexa às linhas os campos virtuais de pivot (arrays de ids do outro
   * lado) — alimenta o prefill da edição e a leitura via API. Uma consulta
   * por pivot, em lote pelos ids da página.
   */
  private async anexarPivots(
    db: DbDoProjeto,
    projeto: ProjetoResumo,
    resource: string,
    linhas: Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]> {
    if (linhas.length === 0) return linhas
    const campos = this.camposPivotDo(projeto, resource)
    if (campos.length === 0) return linhas
    const ids = linhas
      .map((linha) => Number(linha.id))
      .filter((id) => Number.isSafeInteger(id) && id > 0)
    if (ids.length === 0) return linhas
    const porCampo = new Map<string, Map<number, number[]>>()
    for (const campo of campos) {
      const colunasPivot = getTableColumns(campo.tabelaPivot) as Record<string, Column>
      const colunaPai = colunasPivot[campo.fkPaiProp]
      const colunaOposto = colunasPivot[campo.fkOpostoProp]
      if (!colunaPai || !colunaOposto) continue
      const ligacoes = await db
        .select({
          pai: colunaPai as never,
          oposto: colunaOposto as never,
        })
        .from(campo.tabelaPivot)
        .where(inArray(colunaPai as never, ids as never))
      const grupos = new Map<number, number[]>()
      for (const ligacao of ligacoes as Array<Record<string, unknown>>) {
        const pai = Number(ligacao.pai)
        const oposto = Number(ligacao.oposto)
        if (!Number.isSafeInteger(pai) || !Number.isSafeInteger(oposto)) continue
        grupos.set(pai, [...(grupos.get(pai) ?? []), oposto])
      }
      porCampo.set(campo.campo, grupos)
    }
    return linhas.map((linha) => {
      const id = Number(linha.id)
      const extra: Record<string, unknown> = {}
      for (const campo of campos) {
        extra[campo.campo] = porCampo.get(campo.campo)?.get(id) ?? []
      }
      return { ...linha, ...extra }
    })
  }

  async criar(
    projeto: ProjetoResumo,
    resource: string,
    corpo: unknown,
    escopoOrganizacao?: unknown,
  ): Promise<Record<string, unknown>> {
    const tabela = this.resolverTabela(projeto, resource)
    const escopo = this.contextoDoEscopo(projeto, escopoOrganizacao)
    if (escopo) {
      const bloqueio = escopo.extensao.operacaoBloqueada(resource, "create")
      if (bloqueio) throw new ForbiddenException(bloqueio)
    }
    // Regra de perfil para criação: padrão da plataforma (admin/gerente/
    // operador) com liberação por extensão de escopo quando registrada
    // (ex.: tarefas para qualquer perfil do escopo no gestao-de-tarefas-global).
    const liberadoPelaExtensao =
      escopo?.extensao.perfilPodeCriar?.(resource, projeto.perfil) === true
    if (!liberadoPelaExtensao && !PERFIS_PODEM_CRIAR.includes(projeto.perfil)) {
      throw new ForbiddenException("Perfil insuficiente para esta operação")
    }
    const tarefasMotor = resource === "tarefas" && this.ehTarefasDoMotor(tabela)
    const camposPivot = this.camposPivotDo(projeto, resource)
    const pivots = this.extrairPivots(corpo, camposPivot)
    const dependencia = tarefasMotor ? this.normalizarDependencias(pivots.payload) : { payload: pivots.payload as Record<string, unknown> }
    const { insert } = this.schemasDe(projeto, resource)
    // Tenancy intra-projeto: escrita força o escopo da sessão ANTES do Zod
    // (organizacao_id obrigatório nunca depende do body).
    const corpoNormalizado = this.normalizarChaves(tabela, dependencia.payload)
    if (
      escopo &&
      typeof corpoNormalizado === "object" &&
      corpoNormalizado !== null &&
      !Array.isArray(corpoNormalizado)
    ) {
      escopo.extensao.prepararCorpo(tabela, corpoNormalizado, escopo.ctx, "create")
      // Barreira de escrita por perfil: campos sensíveis não podem ser
      // enviados por quem não tem acesso (400 claro, antes do Zod).
      escopo.extensao.rejeitarEscritaDeCamposSensiveis?.(
        tabela,
        corpoNormalizado,
        escopo.ctx,
        "create",
      )
    }
    const parse = insert.safeParse(corpoNormalizado)
    if (!parse.success) {
      throw new BadRequestException({
        message: "Registro inválido",
        details: parse.error.issues.map((issue) => ({
          caminho: issue.path.join("."),
          problema: issue.message,
        })),
      })
    }

    const db = await this.dbDoProjeto(projeto)
    try {
      const valores = this.paraChavesDoDrizzle(tabela, parse.data as Record<string, unknown>)

      // Tenancy intra-projeto: FKs precisam pertencer à organização da sessão.
      if (escopo) {
        await escopo.extensao.validarEscrita(db, tabela, valores, escopo.ctx, "create")
      }
      // Transformação pré-gravação da extensão (ex.: cifra de credenciais de
      // integrações — REQ-F-024). Hook opcional: sem hook, fluxo inalterado.
      if (escopo) {
        escopo.extensao.transformarPreGravacao?.(tabela, valores, escopo.ctx, "create")
      }

      // Tarefas são executadas pelo agente do projeto captado, não pelo
      // projeto da plataforma cujo banco está sendo usado. Conferir apenas a
      // FK do banco permite apontar para a linha da biblioteca-global (ou para
      // qualquer outro projeto) e reproduz a falha do TaQui.
      if (tarefasMotor) {
        // parse.data mantém o corpo validado pelo zod — pode usar
        // projeto_id (snake, direto da coluna) ou projetoId (camel,
        // do formulário). Ler ambos evita a falha de criar tarefa pela
        // tela de Projetos quando o payload só envia uma das chaves.
        const projetoId = Number(
          (parse.data as Record<string, unknown>).projeto_id ??
          (parse.data as Record<string, unknown>).projetoId,
        )
        if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
          throw new BadRequestException(
            "projeto_id inválido: informe o id numérico de projetos_captados do projeto da tarefa",
          )
        }
        const [projetoCaptado] = await db
          .select({ id: projetosCaptados.id, slug: projetosCaptados.slug })
          .from(projetosCaptados)
          .where(eq(projetosCaptados.id, projetoId))
          .limit(1)
        if (!projetoCaptado) {
          throw new BadRequestException(
            `projeto_id=${projetoId} não encontrado em projetos_captados. Verifique o projeto da tarefa.`,
          )
        }
        if (projetoCaptado.slug !== projeto.slug) {
          throw new BadRequestException(
            `projeto_id=${projetoId} aponta para "${projetoCaptado.slug}", ` +
            `mas o escopo atual é "${projeto.slug}". Use o projeto_id correto de projetos_captados.`,
          )
        }
        if (dependencia.ids !== undefined) await this.validarDependenciasTarefa(db, projetoId, null, dependencia.ids)
      }
      const borda = this.bordaDuravelDoCrud(projeto, resource)
      let duravel: { taskId: number; eventId: string | null } | undefined
      let insertId: number
      if (borda) {
        // task-p2-1298/2214 (B8): mutação + linha de outbox no MESMO
        // transaction; a publicação em processo acontece só após o commit.
        const persistido = await db.transaction(async (tx: any) => {
          const resultadoTx = await tx.insert(tabela).values(valores)
          const novoId = Number(resultadoTx[0].insertId)
          if (tarefasMotor && dependencia.ids !== undefined && dependencia.ids.length > 0) {
            await tx.insert(tarefaDependencias).values(dependencia.ids.map((dependeDeTarefaId) => ({ tarefaId: novoId, dependeDeTarefaId })))
          }
          if (tarefasMotor && !valores.external_id) {
            await tx.execute(
              sql`UPDATE tarefas SET external_id = ${`task-biblioteca-${novoId}`} WHERE id = ${novoId}`
            )
          }
          const agendado = await this.agendarEventoCrudNoTx(tx, borda, projeto, resource, "created", tabela, novoId)
          return { novoId, agendado }
        })
        insertId = persistido.novoId
        duravel = persistido.agendado
      } else {
        const resultado = await db.insert(tabela).values(valores)
        insertId = resultado[0].insertId
        if (tarefasMotor && dependencia.ids !== undefined && dependencia.ids.length > 0) {
          await db.insert(tarefaDependencias).values(dependencia.ids.map((dependeDeTarefaId) => ({ tarefaId: Number(insertId), dependeDeTarefaId })))
        }

        // Pós-processamento: preencher external_id automaticamente para tarefas
        // (fallback sem fronteira durável — comportamento legado preservado).
        if (tarefasMotor && !valores.external_id) {
          const externalId = `task-biblioteca-${insertId}`
          await db.execute(
            sql`UPDATE tarefas SET external_id = ${externalId} WHERE id = ${insertId}`
          )
        }
      }

      if (pivots.valores.size > 0) {
        await this.sincronizarPivots(db, camposPivot, pivots.valores, Number(insertId), escopo)
      }

      const linha = await this.detalhar(projeto, resource, insertId, escopoOrganizacao)
      // Hook opcional pós-commit (extensões que propagam efeito de negócio —
      // ex.: alcance de WhatsApp ao agente). Sem hook = fluxo inalterado.
      if (escopo) {
        await escopo.extensao.posEscrita?.(db, tabela, linha, escopo.ctx, "create")
      }
      if (duravel && borda) {
        await this.concluirPublicacaoDuravel(borda, duravel, db)
      } else {
        await this.publicarEventoCrud(projeto, resource, "created", linha)
      }
      return linha
    } catch (erro: unknown) {
      if (ehErroDuplicado(erro)) {
        throw new ConflictException("Registro duplicado")
      }
      if (ehErroDatabaseAusente(erro)) {
        throw new NotFoundException("Database do projeto indisponível")
      }
      throw erro
    }
  }

  async atualizar(
    projeto: ProjetoResumo,
    resource: string,
    id: number,
    corpo: unknown,
    escopoOrganizacao?: unknown,
  ): Promise<Record<string, unknown>> {
    const tabela = this.resolverTabela(projeto, resource)
    const escopo = this.contextoDoEscopo(projeto, escopoOrganizacao)
    if (escopo) {
      const bloqueio = escopo.extensao.operacaoBloqueada(resource, "update")
      if (bloqueio) throw new ForbiddenException(bloqueio)
    }
    const tarefasMotor = resource === "tarefas" && this.ehTarefasDoMotor(tabela)
    const camposPivot = this.camposPivotDo(projeto, resource)
    const pivots = this.extrairPivots(corpo, camposPivot)
    const dependencia = tarefasMotor ? this.normalizarDependencias(pivots.payload) : { payload: pivots.payload as Record<string, unknown> }
    const { update } = this.schemasDe(projeto, resource)
    const corpoNormalizado = this.normalizarChaves(tabela, dependencia.payload)
    if (
      escopo &&
      typeof corpoNormalizado === "object" &&
      corpoNormalizado !== null &&
      !Array.isArray(corpoNormalizado)
    ) {
      escopo.extensao.prepararCorpo(tabela, corpoNormalizado, escopo.ctx, "update")
      // Barreira de escrita por perfil: campos sensíveis não podem ser
      // alterados por quem não tem acesso (400 claro, antes do Zod).
      escopo.extensao.rejeitarEscritaDeCamposSensiveis?.(
        tabela,
        corpoNormalizado,
        escopo.ctx,
        "update",
      )
    }
    const parse = update.safeParse(corpoNormalizado)
    if (!parse.success) {
      throw new BadRequestException({
        message: "Registro inválido",
        details: parse.error.issues.map((issue) => ({
          caminho: issue.path.join("."),
          problema: issue.message,
        })),
      })
    }
    const campos = this.paraChavesDoDrizzle(
      tabela,
      parse.data as Record<string, unknown>,
    )
    if (Object.keys(campos).length === 0 && pivots.valores.size === 0) {
      throw new BadRequestException("Nenhum campo para atualizar")
    }

    // Existe? (404 antes de atualizar — com escopo, id de outra organização é 404)
    const atual = await this.detalhar(projeto, resource, id, escopoOrganizacao)
    // Regra por estado do registro (extensão de escopo): ex.: tarefa fechada
    // só evolui pelo fluxo custom — motivo → 409 claro (antes de gravar).
    if (escopo) {
      const motivo = escopo.extensao.motivoBloqueioAtualizacao?.(
        resource,
        tabela,
        atual,
        escopo.ctx,
      )
      if (motivo) throw new ConflictException(motivo)
    }
    // Validação de domínio do update com o registro atual (extensão de escopo):
    // regras sobre o estado FINAL mesclado — campos enviados + linha atual
    // (ex.: tarefa sem prazo proíbe lembrete). Lança 400 claro ao violar.
    if (escopo) {
      await escopo.extensao.validarAtualizacao?.(
        await this.dbDoProjeto(projeto),
        tabela,
        campos,
        atual,
        escopo.ctx,
      )
    }
    if (tarefasMotor && dependencia.ids !== undefined) {
      await this.validarDependenciasTarefa(await this.dbDoProjeto(projeto), Number(atual.projetoId ?? atual.projeto_id), id, dependencia.ids)
    }

    const db = await this.dbDoProjeto(projeto)
    try {
      // Tenancy intra-projeto: FKs do update precisam pertencer à organização da sessão.
      if (escopo) {
        await escopo.extensao.validarEscrita(db, tabela, campos, escopo.ctx, "update")
      }
      // Transformação pré-gravação da extensão — ver `criar` (opcional,
      // aditivo; sem hook o UPDATE segue exatamente como antes).
      if (escopo) {
        escopo.extensao.transformarPreGravacao?.(tabela, campos, escopo.ctx, "update")
      }
      const borda = this.bordaDuravelDoCrud(projeto, resource)
      let duravel: { taskId: number; eventId: string | null } | undefined
      if (borda) {
        // task-p2-1298/2214 (B8): UPDATE (+ reescrita de dependências) e a
        // linha de outbox partilham o mesmo transaction; publicação após o
        // commit via `despachar`, com marca `published` (B12).
        duravel = await db.transaction(async (tx: any) => {
          if (Object.keys(campos).length > 0) {
            await tx
              .update(tabela)
              .set(campos)
              .where(eq(this.colunaId(tabela) as never, id as never))
          }
          if (tarefasMotor && dependencia.ids !== undefined) {
            await tx.delete(tarefaDependencias).where(eq(tarefaDependencias.tarefaId, id))
            if (dependencia.ids.length > 0) await tx.insert(tarefaDependencias).values(dependencia.ids.map((dependeDeTarefaId) => ({ tarefaId: id, dependeDeTarefaId })))
          }
          return await this.agendarEventoCrudNoTx(tx, borda, projeto, resource, "updated", tabela, id)
        })
      } else {
        if (Object.keys(campos).length > 0) {
          await db
            .update(tabela)
            .set(campos)
            .where(eq(this.colunaId(tabela) as never, id as never))
        }
        if (tarefasMotor && dependencia.ids !== undefined) {
          await db.delete(tarefaDependencias).where(eq(tarefaDependencias.tarefaId, id))
          if (dependencia.ids.length > 0) await db.insert(tarefaDependencias).values(dependencia.ids.map((dependeDeTarefaId) => ({ tarefaId: id, dependeDeTarefaId })))
        }
      }
      if (pivots.valores.size > 0) {
        await this.sincronizarPivots(db, camposPivot, pivots.valores, id, escopo)
      }
      const linha = await this.detalhar(projeto, resource, id, escopoOrganizacao)
      // Hook opcional pós-commit — ver `criar` (aditivo, plataforma preservada).
      if (escopo) {
        await escopo.extensao.posEscrita?.(db, tabela, linha, escopo.ctx, "update")
      }
      if (duravel && borda) {
        await this.concluirPublicacaoDuravel(borda, duravel, db)
      } else {
        await this.publicarEventoCrud(projeto, resource, "updated", linha)
      }
      return linha
    } catch (erro: unknown) {
      if (ehErroDuplicado(erro)) {
        throw new ConflictException("Registro duplicado")
      }
      throw erro
    }
  }

  async remover(
    projeto: ProjetoResumo,
    resource: string,
    id: number,
    escopoOrganizacao?: unknown,
  ): Promise<void> {
    const tabela = this.resolverTabela(projeto, resource)
    const escopo = this.contextoDoEscopo(projeto, escopoOrganizacao)
    if (escopo) {
      const bloqueio = escopo.extensao.operacaoBloqueada(resource, "delete")
      if (bloqueio) throw new ForbiddenException(bloqueio)
    }
    const db = await this.dbDoProjeto(projeto)
    // O registro é necessário para determinar o projeto/pai do evento de
    // exclusão (com escopo, id de outra organização é 404 antes do DELETE).
    const linha = await this.detalhar(projeto, resource, id, escopoOrganizacao)
    // Integridade de vínculo por registro (extensão de escopo): motivo → 409
    // claro ANTES de qualquer remoção (espelho do `motivoBloqueioAtualizacao`
    // no update; ex.: conta com canais vinculados no Marketing Global). Hook
    // opcional: sem hook, o DELETE segue exatamente como antes.
    if (escopo) {
      const motivoExclusao = await escopo.extensao.motivoBloqueioExclusao?.(
        db,
        tabela,
        linha,
        escopo.ctx,
      )
      if (motivoExclusao) throw new ConflictException(motivoExclusao)
    }
    // Cascata declarada pela extensão do projeto (hook opcional — sem hook o
    // DELETE abaixo permanece simples, inalterado para os demais slugs): os
    // filhos apontam FK para a linha-mãe e, sem ON DELETE CASCADE no schema,
    // o MySQL rejeitaria o DELETE do pai (ER 1451). A remoção dos filhos vem
    // antes, na ordem da dependência (mais profundo primeiro); sem filhos
    // vivos, cada DELETE afeta 0 linhas (idempotente).
    if (escopo) {
      const cascata = escopo.extensao.exclusaoCascata?.(tabela)
      if (cascata) {
        for (const [tabelaFilho, colunaPai] of cascata) {
          await db.delete(tabelaFilho).where(eq(colunaPai as never, id as never))
        }
      }
    }
    const borda = this.bordaDuravelDoCrud(projeto, resource)
    let duravel: { taskId: number; eventId: string | null } | undefined
    if (borda) {
      // task-p2-1298/2214 (B8): DELETE de subtarefa do Motor + evento no mesmo
      // tx (task.deleted segue suprimido pelo B7 — apenas reconciliação).
      duravel = await db.transaction(async (tx: any) => {
        const resultadoTx = await tx
          .delete(tabela)
          .where(eq(this.colunaId(tabela) as never, id as never))
        if (resultadoTx[0].affectedRows === 0) {
          throw new NotFoundException("Registro não encontrado")
        }
        return await this.agendarEventoCrudNoTx(tx, borda, projeto, resource, "deleted", tabela, id, linha)
      })
    } else {
      const resultado = await db
        .delete(tabela)
        .where(eq(this.colunaId(tabela) as never, id as never))
      if (resultado[0].affectedRows === 0) {
        throw new NotFoundException("Registro não encontrado")
      }
      await this.publicarEventoCrud(projeto, resource, "deleted", linha)
    }
    if (duravel && borda) {
      await this.concluirPublicacaoDuravel(borda, duravel, db)
    }
  }
}
