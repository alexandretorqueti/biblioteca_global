/**
 * `ProvedorRegistry` — registry dinâmico de adapters de geração (macro #11,
 * subtarefa 1 — REQ-F-006/007/008/012, REQ-I-002/003/004/005/008).
 *
 * Invariantes:
 * - A instância concreta (modelo, endpoint, preço, unidade, ponteiro) vem
 *   100% da tabela `provedores_modelos` do banco do projeto (`/config`).
 *   Nenhum nome/URL de provedor existe neste arquivo ou em `contratos.ts`.
 * - Adicionar um MODELO novo de tipo já suportado exige apenas INSERT em
 *   `provedores_modelos` — o registry resolve a linha a cada chamada (sem
 *   cache de config), comprovado por teste.
 * - A credencial é resolvida em tempo de execução por
 *   `CofreService.resolverPonteiro(projetoId, chaveRef)` (porta
 *   `ResolvedorDeCredenciais`); nenhum método do registry devolve o segredo:
 *   para fora só saem a linha projetada e resumos sem valor de credencial.
 * - SQL estático com placeholders `?` (mesma postura do módulo `cofre`);
 *   `RepositorioProvedoresModelosMemoria` sustenta as specs sem MySQL.
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import { executorDoDb } from "../../cofre/cofre-repositorio"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import {
  ErroPermanente,
  custoEmCentavos,
  ehTipoAdapter,
  quantidadeEstimada,
  quantidadeReal,
  TIPOS_ADAPTER,
  type AdapterGeracao,
  type EntradaGeracao,
  type ImplementacaoProtocolo,
  type LinhaProvedorModelo,
  type TipoAdapter,
} from "./contratos"
import { PROTOCOLOS_PADRAO } from "./protocolos"

// ============================================================================
// Tokens e portas (interfaces injetáveis)
// ============================================================================

export const ORQUESTRADOR_REPOSITORIO_RESOLVER = Symbol("ORQUESTRADOR_REPOSITORIO_RESOLVER")
export const ORQUESTRADOR_CREDENCIAIS = Symbol("ORQUESTRADOR_CREDENCIAIS")

/** Leitura/escrita minimalistas em `provedores_modelos` (banco do projeto). */
export interface RepositorioProvedoresModelos {
  buscarPorId(id: number): Promise<LinhaProvedorModelo | undefined>
  listarAtivos(): Promise<LinhaProvedorModelo[]>
  /** Caminho do painel `/config` em teste: INSERT puro, sem código envolvido. */
  inserir(input: NovaLinhaProvedorModelo): Promise<LinhaProvedorModelo>
}

/** Resolve o repositório do banco de cada projeto (mesma forma do cofre). */
export interface ResolvedorRepositorioProvedores {
  paraProjeto(projetoId: number): Promise<RepositorioProvedoresModelos>
}

/** Porta estrutural do cofre: `resolverPonteiro` do CofreService satisfies. */
export interface ResolvedorDeCredenciais {
  resolverPonteiro(projetoId: number, ponteiro: unknown): Promise<string>
}

/** Nova linha aceito pelo registry (validações do contrato de config). */
export interface NovaLinhaProvedorModelo {
  nome: string
  tipo: TipoAdapter
  endpoint?: string | null
  ativo?: boolean | null
  custoUnitarioCentavos?: number | null
  unidadeCusto?: string | null
  chaveRef?: string | null
  /** Parâmetros do pipeline (ex.: `workflow` comfyui); null = sem parâmetros. */
  parametros?: Record<string, unknown> | null
}

/**
 * Visão de inspeção do registry — endireita o shape mas NUNCA traz
 * credencial: `chaveRef` é ponteiro (nome da chave no cofre), não segredo.
 */
export interface ResumoProvedor {
  id: number
  nome: string
  tipo: TipoAdapter
  endpoint: string
  ativo: boolean
  custoUnitarioCentavos: number
  unidadeCusto: string
  chaveRef: string | null
  /** Parâmetros da linha (base do merge em `entrada.parametros`); null = ausente. */
  parametros: Record<string, unknown> | null
  /** Protocolo que atenderia esta linha hoje (`openai_compat` etc.). */
  protocolo: string
}

// ============================================================================
// Validação compartilhada de linha
// ============================================================================

/**
 * `parametros` de qualquer fonte (body CRUD, linha MySQL, fake) → objeto plano
 * ou null. Aceita string JSON (coluna `json` do mysql2 pode vir serializada);
 * array/primitivo/JSON inválido = null (nunca estoura a fila).
 */
export function asParametros(bruto: unknown): Record<string, unknown> | null {
  let valor = bruto
  if (typeof valor === "string") {
    const texto = valor.trim()
    if (!texto) return null
    try {
      valor = JSON.parse(texto)
    } catch {
      return null
    }
  }
  if (valor === null || valor === undefined) return null
  if (typeof valor !== "object" || Array.isArray(valor)) return null
  return valor as Record<string, unknown>
}

function linhaValida(bruto: NovaLinhaProvedorModelo): {
  nome: string
  tipo: TipoAdapter
  endpoint: string
  ativo: boolean
  custoUnitarioCentavos: number
  unidadeCusto: string
  chaveRef: string | null
  parametros: Record<string, unknown> | null
} {
  const nome = typeof bruto.nome === "string" ? bruto.nome.trim() : ""
  if (!nome) throw new ErroPermanente("linha de provedores_modelos sem nome")
  if (!ehTipoAdapter(bruto.tipo)) {
    throw new ErroPermanente(
      `tipo inválido (esperado: ${TIPOS_ADAPTER.join(", ")})`,
    )
  }
  const custo = bruto.custoUnitarioCentavos
  if (custo !== null && custo !== undefined) {
    if (!Number.isInteger(custo) || custo < 0) {
      throw new ErroPermanente("custo_unitario_centavos deve ser inteiro ≥ 0")
    }
  }
  return {
    nome,
    tipo: bruto.tipo,
    endpoint: typeof bruto.endpoint === "string" ? bruto.endpoint.trim() : "",
    ativo: bruto.ativo !== false && bruto.ativo !== null ? true : false,
    custoUnitarioCentavos: Number(custo ?? 0),
    unidadeCusto:
      typeof bruto.unidadeCusto === "string" && bruto.unidadeCusto.trim()
        ? bruto.unidadeCusto.trim()
        : "chamada",
    chaveRef:
      typeof bruto.chaveRef === "string" && bruto.chaveRef.trim()
        ? bruto.chaveRef.trim()
        : null,
    // Objeto plano só: lista/primitivo/lixo vira null (linha sem parâmetros).
    parametros: asParametros(bruto.parametros),
  }
}

/** Rejeita linha inexistente/inativa com erro PERMANENTE (retry não adianta). */
function exigirAtiva(linha: LinhaProvedorModelo | undefined, id: number): LinhaProvedorModelo {
  if (!linha) throw new ErroPermanente(`modelo ${id} não existe em provedores_modelos`)
  if (!linha.ativo) throw new ErroPermanente(`modelo ${id} está inativo`)
  return linha
}

// ============================================================================
// Repositório MySQL (raw SQL parametrizado, padrão do repo)
// ============================================================================

const TABELA = "provedores_modelos"
const COLUNAS =
  "id, nome, tipo, endpoint, ativo, custo_unitario_centavos, unidade_custo, chave_ref, parametros"

const SQL_BUSCAR = `SELECT ${COLUNAS} FROM ${TABELA} WHERE id = ? LIMIT 1`
const SQL_LISTAR_ATIVOS = `SELECT ${COLUNAS} FROM ${TABELA} WHERE ativo = 1 ORDER BY id`
const SQL_INSERIR = `INSERT INTO ${TABELA}
  (nome, tipo, endpoint, ativo, custo_unitario_centavos, unidade_custo, chave_ref, parametros)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`

interface LinhaRaw {
  id: number | string
  nome: string | null
  tipo: string | null
  endpoint: string | null
  ativo: number | boolean | null
  custo_unitario_centavos: number | string | null
  unidade_custo: string | null
  chave_ref: string | null
  parametros?: unknown
}

function comoLinha(raw: LinhaRaw): LinhaProvedorModelo | undefined {
  const tipo = String(raw.tipo ?? "")
  if (!ehTipoAdapter(tipo)) return undefined // linha fora do enum: ignorada
  return {
    id: Number(raw.id),
    nome: String(raw.nome ?? ""),
    tipo,
    endpoint: String(raw.endpoint ?? ""),
    ativo: Boolean(Number(raw.ativo ?? 0)),
    custoUnitarioCentavos: Number(raw.custo_unitario_centavos ?? 0) || 0,
    unidadeCusto: String(raw.unidade_custo ?? "chamada"),
    chaveRef: raw.chave_ref === null || raw.chave_ref === undefined ? null : String(raw.chave_ref),
    parametros: asParametros(raw.parametros),
  }
}

/**
 * Superfície SQL do registry: igual à do cofre, mas com o primeiro elemento
 * do tuple como `unknown` — mysql2 devolve `ResultSetHeader` em INSERT e
 * `RowDataPacket[]` em SELECT (ExecutorSql do cofre é narrowing válido aqui).
 */
export interface ExecutorSqlProvedores {
  execute(
    sql: string,
    params?: readonly unknown[],
  ): Promise<[unknown, unknown]>
}

/** Implementação MySQL — fala só com placeholders; valores nunca no texto SQL. */
export class RepositorioProvedoresModelosMySql implements RepositorioProvedoresModelos {
  constructor(private readonly executor: ExecutorSqlProvedores) {}

  async buscarPorId(id: number): Promise<LinhaProvedorModelo | undefined> {
    const [linhas] = await this.executor.execute(SQL_BUSCAR, [id])
    const raw = (linhas as LinhaRaw[])[0]
    return raw ? comoLinha(raw) : undefined
  }

  async listarAtivos(): Promise<LinhaProvedorModelo[]> {
    const [linhas] = await this.executor.execute(SQL_LISTAR_ATIVOS, [])
    return (linhas as LinhaRaw[])
      .map(comoLinha)
      .filter((l): l is LinhaProvedorModelo => !!l && l.ativo) // filtro duplo: SQL + mapping
  }

  async inserir(input: NovaLinhaProvedorModelo): Promise<LinhaProvedorModelo> {
    const valida = linhaValida(input)
    const [resultado] = await this.executor.execute(SQL_INSERIR, [
      valida.nome,
      valida.tipo,
      valida.endpoint || null,
      valida.ativo ? 1 : 0,
      valida.custoUnitarioCentavos,
      valida.unidadeCusto,
      valida.chaveRef,
      valida.parametros === null ? null : JSON.stringify(valida.parametros),
    ])
    // INSERT: primeiro elemento é ResultSetHeader (insertId), não linhas.
    const insertId = Number((resultado as { insertId?: number | string } | null)?.insertId ?? 0)
    if (!Number.isSafeInteger(insertId) || insertId <= 0) {
      throw new ErroPermanente("falha ao confirmar insert em provedores_modelos")
    }
    const gravado = await this.buscarPorId(insertId)
    if (!gravado) throw new ErroPermanente("falha ao confirmar insert em provedores_modelos")
    return gravado
  }
}

/** Implementação em memória para specs (mesmo contrato, sem MySQL). */
export class RepositorioProvedoresModelosMemoria implements RepositorioProvedoresModelos {
  private readonly linhas = new Map<number, LinhaProvedorModelo>()
  private proximoId = 1

  async buscarPorId(id: number): Promise<LinhaProvedorModelo | undefined> {
    const linha = this.linhas.get(id)
    return linha ? { ...linha } : undefined
  }

  async listarAtivos(): Promise<LinhaProvedorModelo[]> {
    return Array.from(this.linhas.values())
      .filter((l) => l.ativo)
      .sort((a, b) => a.id - b.id)
      .map((l) => ({ ...l }))
  }

  async inserir(input: NovaLinhaProvedorModelo): Promise<LinhaProvedorModelo> {
    const valida = linhaValida(input)
    const linha: LinhaProvedorModelo = { id: this.proximoId++, ...valida }
    this.linhas.set(linha.id, linha)
    return { ...linha }
  }
}

/** Resolvedor de produção: repositório do banco do projeto (factory do CRUD). */
export class ResolvedorRepositorioProvedoresProjectDb implements ResolvedorRepositorioProvedores {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioProvedoresModelos> {
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioProvedoresModelosMySql(executorDoDb(db))
  }
}

export function criarResolvedorProvedoresPadrao(
  factory: ProjectDbFactory,
): ResolvedorRepositorioProvedores {
  return new ResolvedorRepositorioProvedoresProjectDb(factory)
}

// ============================================================================
// ProvedorRegistry
// ============================================================================

@Injectable()
export class ProvedorRegistry {
  private readonly logger = new Logger(ProvedorRegistry.name)
  /** Lista ordenada de protocolos; o primeiro que `detecta` vence. */
  private readonly protocolos: ImplementacaoProtocolo[] = [...PROTOCOLOS_PADRAO]

  constructor(
    // @Inject explícito: funciona sem emitDecoratorMetadata (tsx/esbuild).
    @Inject(ORQUESTRADOR_REPOSITORIO_RESOLVER)
    private readonly resolvedor: ResolvedorRepositorioProvedores,
    @Inject(ORQUESTRADOR_CREDENCIAIS)
    private readonly credenciais: ResolvedorDeCredenciais,
  ) {}

  /**
   * Extensão por código de um NOVO protocolo (raro): modelos novos de tipos
   * já suportados não precisam disto — basta INSERT em provedores_modelos.
   */
  registrarProtocolo(protocolo: ImplementacaoProtocolo, antes = false): void {
    if (antes) this.protocolos.unshift(protocolo)
    else this.protocolos.splice(-1, 0, protocolo) // antes do fallback genérico
  }

  /** Linha ativa por id (erro permanente se ausente/inativa). */
  async linhaAtiva(projetoId: number, id: number): Promise<LinhaProvedorModelo> {
    const repo = await this.repo(projetoId)
    return exigirAtiva(await repo.buscarPorId(id), id)
  }

  /** Adapter para a linha `id` — config lida fresca do banco a cada chamada. */
  async adapterPorId(projetoId: number, id: number): Promise<AdapterGeracao> {
    const linha = await this.linhaAtiva(projetoId, id)
    return this.montarAdapter(projetoId, linha)
  }

  /**
   * Adapter por tipo (e opcionalmente nome exato do modelo): primeira linha
   * ativa que atende, ordem determinística por id. É o ponto de entrada dos
   * presets do pipeline (roteiro/imagem/voz) sem hardcode de fornecedor.
   */
  async adapterPorTipo(projetoId: number, tipo: TipoAdapter, nome?: string): Promise<AdapterGeracao> {
    if (!ehTipoAdapter(tipo)) {
      throw new ErroPermanente(`tipo de adapter inválido: ${String(tipo)}`)
    }
    const repo = await this.repo(projetoId)
    const ativas = (await repo.listarAtivos()).filter((l) => l.tipo === tipo)
    const alvo = nome
      ? ativas.find((l) => l.nome.trim().toLowerCase() === nome.trim().toLowerCase())
      : ativas[0]
    if (!alvo) {
      throw new ErroPermanente(
        nome
          ? `nenhum modelo ativo "${nome}" do tipo ${tipo} em provedores_modelos`
          : `nenhum modelo ativo do tipo ${tipo} em provedores_modelos`,
      )
    }
    return this.montarAdapter(projetoId, alvo)
  }

  /** Inspeção para `/config`/logs: resumo SEM credencial (só ponteiro). */
  async resumoPorId(projetoId: number, id: number): Promise<ResumoProvedor> {
    const linha = await this.linhaAtiva(projetoId, id)
    return this.comoResumo(linha)
  }

  /** Todos os modelos ativos, sem segredos. */
  async listarResumos(projetoId: number): Promise<ResumoProvedor[]> {
    const repo = await this.repo(projetoId)
    return (await repo.listarAtivos()).map((l) => this.comoResumo(l))
  }

  // ── montagem ────────────────────────────────────────────────────────────

  private detectarProtocolo(linha: LinhaProvedorModelo): ImplementacaoProtocolo {
    const encontrado = this.protocolos.find((p) => p.detecta(linha))
    if (!encontrado) {
      // PROTOCOLOS_PADRAO termina em fallback universal; defensivamente:
      throw new ErroPermanente(`nenhum protocolo atende o modelo ${linha.id}`)
    }
    return encontrado
  }

  private montarAdapter(projetoId: number, linha: LinhaProvedorModelo): AdapterGeracao {
    if (!linha.endpoint) {
      throw new ErroPermanente(`modelo ${linha.id} sem endpoint configurado`)
    }
    const protocolo = this.detectarProtocolo(linha)

    // Credencial em tempo de execução, via ponte do cofre — nunca em código.
    const obterCredencial = async (): Promise<string | null> => {
      if (!linha.chaveRef) return null
      const valor = await this.credenciais.resolverPonteiro(projetoId, linha.chaveRef)
      return typeof valor === "string" && valor ? valor : null
    }

    const gerarBruto = protocolo.criar({ linha, obterCredencial })

    return {
      tipo: linha.tipo,
      provedorId: linha.id,
      estimarCusto(entrada: EntradaGeracao): number {
        return custoEmCentavos(
          linha.custoUnitarioCentavos,
          quantidadeEstimada(linha, validarEntrada(entrada)),
        )
      },
      gerar: async (entrada: EntradaGeracao) => {
        const valida = validarEntrada(entrada)
        const estimada = quantidadeEstimada(linha, valida)
        const bruto = await gerarBruto(valida)
        const real = quantidadeReal(linha, bruto, valida, estimada)
        this.logger.log(
          `geracao ok modelo=${linha.id} protocolo=${protocolo.nome} custoReal=${real}un`,
        )
        return {
          artefato: bruto.artefato,
          ...(bruto.tokensUsados !== undefined ? { tokensUsados: bruto.tokensUsados } : {}),
          ...(bruto.duracaoSegundos !== undefined
            ? { duracaoSegundos: bruto.duracaoSegundos }
            : valida.duracaoSegundos !== undefined
              ? { duracaoSegundos: valida.duracaoSegundos }
              : {}),
          custoReal: custoEmCentavos(linha.custoUnitarioCentavos, real),
          promptFinal:
            typeof bruto.promptFinal === "string" && bruto.promptFinal
              ? bruto.promptFinal
              : valida.prompt,
        }
      },
    }
  }

  private comoResumo(linha: LinhaProvedorModelo): ResumoProvedor {
    return {
      id: linha.id,
      nome: linha.nome,
      tipo: linha.tipo,
      endpoint: linha.endpoint,
      ativo: linha.ativo,
      custoUnitarioCentavos: linha.custoUnitarioCentavos,
      unidadeCusto: linha.unidadeCusto,
      chaveRef: linha.chaveRef,
      parametros: asParametros(linha.parametros),
      protocolo: this.detectarProtocolo(linha).nome,
    }
  }

  private async repo(projetoId: number): Promise<RepositorioProvedoresModelos> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new ErroPermanente("projetoId inválido")
    }
    return this.resolvedor.paraProjeto(projetoId)
  }
}

function validarEntrada(entrada: EntradaGeracao): EntradaGeracao {
  if (!entrada || typeof entrada.prompt !== "string" || !entrada.prompt.trim()) {
    throw new ErroPermanente("entrada de geração sem prompt")
  }
  return entrada
}
