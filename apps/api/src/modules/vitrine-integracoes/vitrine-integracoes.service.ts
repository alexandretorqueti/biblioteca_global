/**
 * VitrineIntegracoesService — execução (proxy) das tools dinâmicas (macro
 * #10, posição 9/11 — subtarefa 3; REQ-F-026, REQ-I-005, REQ-NF-002, RF-26).
 *
 * `executarFerramenta({ pedidoId, integracaoId, parametros, metodo? })`:
 * - resolve a integração no db do PROJETO via proxy lazy
 *   (`VITRINE_INTEGRACOES_DB`, padrão `VITRINE_INGEST_DB` de s1649) — o db
 *   vem sempre do contexto server-side (`VitrinePublicaService.obterDbProjeto`),
 *   NUNCA do payload; o SELECT exige `id` + `pedido_id` (isolamento entre
 *   clientes, lição s1649);
 * - revalida a linha pelo contrato da subtarefa 2 (`montarFerramentas` →
 *   `ferramenta` v1: urlBase/headers/limites/entradaSchema) e valida a
 *   entrada contra o `entradaSchema` da tool (strict — parâmetro não
 *   declarado é recusado);
 * - aplica rate limit em janela deslizante de 1 minuto por integração
 *   (`limiteRequisicoesMinuto`), ANTES de tocar a rede; estado em memória é
 *   aceitável na fase 1 — em múltiplas instâncias o limite vale POR
 *   PROCESSO (limitação registrada aqui e no README da suíte);
 * - decripta a credencial APENAS em memória no momento da chamada
 *   (convenção: `api_key`/`oauth2` → cabeçalho `authorization: Bearer <claro>`;
 *   `headers` fixos cadastrados completam a requisição) e a propaga SOMENTE
 *   por cabeçalho — nunca para log, resposta ou mensagem de erro;
 * - chama a API externa via transporte injetável
 *   (`VITRINE_INTEGRACOES_TRANSPORTE`; produção: `HttpIntegracoesTransporte`
 *   com fetch + `AbortSignal.timeout`); propaga no máximo GET/HEAD — escrita
 *   é bloqueada no serviço E no transporte (defesa em profundidade);
 * - falha externa (rede/timeout/5xx transitórios OU 4xx permanente) aciona o
 *   fallback configurável do RF-26 com VEREDITO TIPADO (nunca exceção crua):
 *   transbordo para humano quando configurado (fonte: `TransbordoService`,
 *   config core por tenant — convenção de slug `vitrine-pedido-<pedidoId>`,
 *   aplicável enquanto o modelo não tem vínculo pedido↔tenant), senão
 *   degradação para a base de conhecimento com o aviso de dado possivelmente
 *   desatualizado, senão falha limpa `sem_fallback`;
 * - `expurgarSegredos` percorre o payload devolvido pela API e substitui
 *   qualquer eco da credencial (clara ou cifrada) por `[redigido]`
 *   (REQ-NF-002 — provado por teste de sanitize).
 *
 * Sem controller/endpoint: quem expõe a tool e consome o veredito é a
 * posição seguinte da cadeia (canais/executor do agente).
 */
import { Inject, Injectable, Logger, Optional } from "@nestjs/common"
import { and, eq } from "drizzle-orm"
import { z } from "zod"
import {
  documentos,
  integracoesExternas,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../crud/project-db.factory"
import { CredenciaisCipherService } from "./credenciais-cipher.service"
import {
  montarFerramentas,
  type LinhaIntegracaoExterna,
} from "./ferramentas-manifesto"
import type { EntradaFerramentaV1, FerramentaIntegracaoV1 } from "./ferramentas-contrato"
import {
  AVISO_BASE_DESATUALIZADO,
  IntegracaoExecucaoError,
  IntegracaoExternaError,
  VITRINE_INTEGRACOES_TRANSPORTE,
  expurgarSegredos,
  type ClasseFalhaExterna,
  type IntegracoesTransporte,
  type MetodoPermitido,
  type VereditoExecucao,
} from "./execucao-tipos"

/**
 * Token do resolvedor de banco do projeto (proxy LAZY para
 * `VitrinePublicaService.obterDbProjeto()` — mesmo padrão `VITRINE_INGEST_DB`;
 * mantém o grafo de módulos acíclico: vitrine-integracoes NÃO importa
 * VitrinePublicaModule).
 */
export const VITRINE_INTEGRACOES_DB = Symbol("VITRINE_INTEGRACOES_DB")

export interface VitrineIntegracoesDb {
  obterDbProjeto(): Promise<ProjetoDb>
}

/** Token da fonte de configuração de transbordo (produção: TransbordoService/core). */
export const VITRINE_INTEGRACOES_TRANSBORDO = Symbol("VITRINE_INTEGRACOES_TRANSBORDO")

/** Informação mínima do transbordo consumível pelo veredito (sem destino bruto). */
export interface IntegracaoTransbordoInfo {
  atendente: string
  destinoTipo: string
}

export interface VitrineIntegracoesTransbordoFonte {
  /**
   * Transbordo configurado E possível para o cliente neste instante, ou
   * `null` (ausente/inativo/fora do horário/indisponível).
   */
  verificarParaCliente(pedidoId: number, agora: Date): Promise<IntegracaoTransbordoInfo | null>
}

/** Token do relógio injetável (ms epoch) — rate limit com tempo controlado em teste. */
export const VITRINE_INTEGRACOES_AGORA = Symbol("VITRINE_INTEGRACOES_AGORA")

/** Janela do rate limit: 60 000 ms deslizante por integração. */
export const JANELA_MS = 60_000

/** Parâmetros da execução de uma tool. `metodo` fora de GET/HEAD é bloqueado. */
export interface ExecutarFerramentaParams {
  /** Cliente dono da integração — SEMPRE presente no WHERE (isolamento). */
  pedidoId: number
  integracaoId: number
  /** Parâmetros declarados no `entradaSchema` da tool (path/query). */
  parametros?: Record<string, unknown>
  /** Default GET; HEAD permitida; qualquer outro valor → `metodo_bloqueado`. */
  metodo?: string
}

/** Linha de `integracoes_externas` mínima para a execução (projeção do SELECT). */
interface LinhaIntegracaoDb {
  id: number
  pedidoId: number
  nome: string
  urlBase: string
  tipoAutenticacao: string
  credenciaisCifradas: string | null
  headers: unknown
  limiteRequisicoesMinuto: number | null
  somenteLeitura: boolean
  ativo: boolean
}

function ehIdValido(valor: unknown): valor is number {
  return typeof valor === "number" && Number.isInteger(valor) && valor > 0
}

/**
 * Schema dinâmico do `entradaSchema` da tool: um campo por parâmetro
 * declarado (tipo do contrato), obrigatoriedade do cadastro, `.strict()` —
 * parâmetro não declarado é recusado (nada de query livre na API do cliente).
 */
export function criarSchemaEntrada(entrada: EntradaFerramentaV1) {
  const shape: Record<string, z.ZodTypeAny> = {}
  for (const parametro of entrada.parametros) {
    let base: z.ZodTypeAny
    switch (parametro.tipo) {
      case "string":
        base = z.string().trim().min(1).max(500)
        break
      case "number":
        base = z.number().finite()
        break
      case "integer":
        base = z.number().int()
        break
      default:
        base = z.boolean()
        break
    }
    shape[parametro.nome] = parametro.obrigatorio ? base : base.optional()
  }
  return z.object(shape).strict()
}

/**
 * Monta a URL final: placeholders `{nome}` do path preenchidos (com
 * `encodeURIComponent`), parâmetros restantes viram query string preservando
 * a query já cadastrada. Recusa credencial embutida na URL (`user:pass@`) e
 * placeholder sem parâmetro correspondente.
 */
export function montarUrlFinal(urlBase: string, parametros: Record<string, unknown>): string {
  let final = urlBase
  const usados = new Set<string>()
  for (const [nome, valor] of Object.entries(parametros)) {
    const marcador = `{${nome}}`
    if (valor === undefined || !final.includes(marcador)) continue
    final = final.split(marcador).join(encodeURIComponent(String(valor)))
    usados.add(nome)
  }
  if (/\{[^{}]*\}/.test(final)) {
    throw new Error("urlBase tem placeholder sem parâmetro correspondente")
  }
  const url = new URL(final)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("urlBase só pode usar http/https")
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("urlBase não pode embutir credencial (user:pass@)")
  }
  const extras = Object.entries(parametros).filter(
    ([nome, valor]) => !usados.has(nome) && valor !== undefined,
  )
  if (extras.length > 0) {
    const separador = url.search === "" ? "?" : "&"
    const query = new URLSearchParams()
    for (const [nome, valor] of extras) query.append(nome, String(valor))
    final = `${final}${separador}${query.toString()}`
  }
  return final
}

/** Cabeçalhos fixos cadastrados (todos os nomes, inclusive os sensíveis — aqui é o request real, não a descrição da tool). */
function cabecalhosFixosDaLinha(headers: unknown): Record<string, string> {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return {}
  const saida: Record<string, string> = {}
  for (const [nome, valor] of Object.entries(headers as Record<string, unknown>)) {
    if (nome.trim() === "" || typeof valor !== "string") continue
    saida[nome.trim()] = valor
  }
  return saida
}

function classeDoErro(erro: unknown): string {
  if (erro instanceof Error) return erro.name || "Error"
  return typeof erro
}

@Injectable()
export class VitrineIntegracoesService {
  private readonly logger = new Logger(VitrineIntegracoesService.name)

  /** Janela deslizante por integração (estado em memória — limitação fase 1). */
  private readonly janelas = new Map<number, number[]>()

  constructor(
    private readonly cipher: CredenciaisCipherService,
    @Inject(VITRINE_INTEGRACOES_DB) private readonly resolutorDb: VitrineIntegracoesDb,
    @Inject(VITRINE_INTEGRACOES_TRANSPORTE) private readonly transporte: IntegracoesTransporte,
    @Inject(VITRINE_INTEGRACOES_TRANSBORDO)
    private readonly fonteTransbordo: VitrineIntegracoesTransbordoFonte,
    @Optional()
    @Inject(VITRINE_INTEGRACOES_AGORA)
    private readonly relogio: () => number = () => Date.now(),
  ) {}

  /**
   * Executa a tool de uma integração ativa do cliente e devolve o veredito
   * tipado (dados da API, fallback configurado ou falha limpa). Recusas de
   * contrato (parâmetros, método, integração inexistente/inativa, limite,
   * credencial) são `IntegracaoExecucaoError` tipada — nunca falha da API
   * externa vira exceção crua.
   */
  async executarFerramenta(params: ExecutarFerramentaParams): Promise<VereditoExecucao> {
    const { pedidoId, integracaoId } = params
    if (!ehIdValido(pedidoId) || !ehIdValido(integracaoId)) {
      throw new IntegracaoExecucaoError({
        motivo: "parametros_invalidos",
        mensagem: "pedidoId e integracaoId devem ser inteiros positivos",
      })
    }

    // ── somente leitura enforced: no máximo GET/HEAD ──
    const metodo = (params.metodo ?? "GET").toUpperCase()
    if (metodo !== "GET" && metodo !== "HEAD") {
      throw new IntegracaoExecucaoError({
        motivo: "metodo_bloqueado",
        mensagem: `método "${metodo}" bloqueado — integrações da fase 1 são somente leitura (GET/HEAD)`,
      })
    }

    // ── db do projeto: resolvido server-side, NUNCA do payload ──
    let db: ProjetoDb
    try {
      db = await this.resolutorDb.obterDbProjeto()
    } catch (erro) {
      throw new IntegracaoExecucaoError({
        motivo: "configuracao_invalida",
        mensagem: "banco do projeto indisponível para executar a integração",
        causa: erro,
      })
    }

    // ── resolução da integração (WHERE id + pedido_id — isolamento) ──
    const linhas = (await db
      .select({
        id: integracoesExternas.id,
        pedidoId: integracoesExternas.pedidoId,
        nome: integracoesExternas.nome,
        urlBase: integracoesExternas.urlBase,
        tipoAutenticacao: integracoesExternas.tipoAutenticacao,
        credenciaisCifradas: integracoesExternas.credenciaisCifradas,
        headers: integracoesExternas.headers,
        limiteRequisicoesMinuto: integracoesExternas.limiteRequisicoesMinuto,
        somenteLeitura: integracoesExternas.somenteLeitura,
        ativo: integracoesExternas.ativo,
      })
      .from(integracoesExternas)
      .where(
        and(eq(integracoesExternas.id, integracaoId), eq(integracoesExternas.pedidoId, pedidoId)),
      )
      .limit(1)) as unknown as LinhaIntegracaoDb[]
    const linha = linhas[0]
    if (!linha) {
      throw new IntegracaoExecucaoError({
        motivo: "integracao_nao_encontrada",
        mensagem: `integração ${integracaoId} não pertence ao pedido ${pedidoId} (ou não existe)`,
      })
    }
    if (linha.ativo !== true) {
      throw new IntegracaoExecucaoError({
        motivo: "integracao_inativa",
        mensagem: "integração desativada — ela também desapareceu do manifesto de tools",
      })
    }
    if (linha.somenteLeitura !== true) {
      throw new IntegracaoExecucaoError({
        motivo: "escrita_bloqueada",
        mensagem:
          "integração cadastrada sem somenteLeitura é bloqueada na fase 1 (nenhuma escrita em APIs externas)",
      })
    }

    // ── ferramenta via contrato da subtarefa 2 (revalida cadastro) ──
    let ferramenta: FerramentaIntegracaoV1
    try {
      const linhaManifesto: LinhaIntegracaoExterna = {
        id: linha.id,
        nome: linha.nome,
        urlBase: linha.urlBase,
        headers: linha.headers,
        limiteRequisicoesMinuto: linha.limiteRequisicoesMinuto,
        somenteLeitura: linha.somenteLeitura,
        ativo: linha.ativo,
        credenciaisCifradas: linha.credenciaisCifradas,
      }
      ferramenta = montarFerramentas([linhaManifesto]).ferramentas[0]!
    } catch (erro) {
      throw new IntegracaoExecucaoError({
        motivo: "configuracao_invalida",
        mensagem: "cadastro da integração fora do contrato — revise urlBase/headers/limite",
        causa: erro,
      })
    }

    // ── entrada validada contra o entradaSchema da tool ──
    const entrada = criarSchemaEntrada(ferramenta.entradaSchema).safeParse(params.parametros ?? {})
    if (!entrada.success) {
      throw new IntegracaoExecucaoError({
        motivo: "parametros_invalidos",
        mensagem: `parâmetros fora do schema da tool "${ferramenta.slug}"`,
        problemas: entrada.error.issues,
      })
    }

    // ── rate limit ANTES de qualquer rede ──
    this.consumirQuota(integracaoId, ferramenta.limiteRequisicoesMinuto)

    // ── credenciais: decriptas SÓ agora, só em memória ──
    const segredos: string[] = []
    if (linha.credenciaisCifradas) segredos.push(linha.credenciaisCifradas)
    const headers: Record<string, string> = {
      accept: "application/json",
      ...cabecalhosFixosDaLinha(linha.headers),
    }
    if (linha.tipoAutenticacao === "api_key" || linha.tipoAutenticacao === "oauth2") {
      if (!linha.credenciaisCifradas) {
        throw new IntegracaoExecucaoError({
          motivo: "credencial_ausente",
          mensagem: `integração usa "${linha.tipoAutenticacao}" mas não tem credencial cadastrada`,
        })
      }
      let claro: string
      try {
        claro = this.cipher.decifrar(linha.credenciaisCifradas)
      } catch (erro) {
        // mensagem fixa: o material cifrado/claro jamais entra aqui (cause só).
        throw new IntegracaoExecucaoError({
          motivo: "credencial_invalida",
          mensagem: "credencial da integração não pôde ser decifrada com a chave atual",
          causa: erro,
        })
      }
      segredos.push(claro)
      // Autoritativo: credencial da integração sobrepõe cabeçalho fixo homônimo.
      headers.authorization = `Bearer ${claro}`
    }

    // ── URL final (placeholders + query) ──
    let url: string
    try {
      url = montarUrlFinal(ferramenta.urlBase, entrada.data)
    } catch (erro) {
      throw new IntegracaoExecucaoError({
        motivo: "configuracao_invalida",
        mensagem: "urlBase cadastrada não produz uma URL executável segura",
        causa: erro,
      })
    }

    // ── chamada externa + fallback tipado ──
    try {
      const resposta = await this.transporte.executar({
        url,
        metodo: metodo as MetodoPermitido,
        headers,
      })
      return {
        ok: true,
        fonte: "api",
        status: resposta.status,
        dados: expurgarSegredos(resposta.dados, segredos),
      }
    } catch (erro) {
      const classe: ClasseFalhaExterna =
        erro instanceof IntegracaoExternaError ? erro.classe : "transitoria"
      // Mensagens de IntegracaoExternaError são construídas sem material
      // sensível por contrato; outros erros citam só a classe do erro.
      const detalhe =
        erro instanceof IntegracaoExternaError
          ? erro.message
          : `falha inesperada no transporte (${classeDoErro(erro)})`
      this.logger.warn(
        `Integração ${integracaoId} (pedido ${pedidoId}) indisponível — classe ${classe}: ${detalhe}`,
      )
      return await this.resolverFallback(db, pedidoId, classe, detalhe)
    }
  }

  /**
   * Janela deslizante de 1 minuto por integração. Excedente →
   * `IntegracaoExecucaoError(limite_excedido)` com `retryAfterMs`, SEM tocar
   * a API externa. `limite === null` = sem limite configurado.
   */
  private consumirQuota(integracaoId: number, limite: number | null): void {
    if (limite === null) return
    const agora = this.relogio()
    const ativos = (this.janelas.get(integracaoId) ?? []).filter((t) => agora - t < JANELA_MS)
    if (ativos.length >= limite) {
      this.janelas.set(integracaoId, ativos)
      const maisAntigo = ativos[0] ?? agora
      throw new IntegracaoExecucaoError({
        motivo: "limite_excedido",
        mensagem: `limite de ${limite} requisições por minuto da integração atingido`,
        retryAfterMs: Math.max(1, maisAntigo + JANELA_MS - agora),
      })
    }
    ativos.push(agora)
    this.janelas.set(integracaoId, ativos)
  }

  /**
   * Ordem do fallback (RF-26): transbordo quando configurado/possível →
   * degradação para base de conhecimento com aviso → falha limpa tipada.
   * Falha na própria resolução do fallback nunca vira exceção crua nem
   * vaza segredo: degrada para o próximo nível.
   */
  private async resolverFallback(
    db: ProjetoDb,
    pedidoId: number,
    classe: ClasseFalhaExterna,
    detalhe: string,
  ): Promise<VereditoExecucao> {
    let transbordo: IntegracaoTransbordoInfo | null = null
    try {
      transbordo = await this.fonteTransbordo.verificarParaCliente(pedidoId, new Date(this.relogio()))
    } catch (erro) {
      this.logger.warn(`Fallback: fonte de transbordo indisponível (${classeDoErro(erro)})`)
    }
    if (transbordo) {
      return {
        ok: false,
        fonte: "fallback",
        modo: "transbordo",
        aviso: `A API externa está indisponível; acione transbordo para atendimento humano (${transbordo.atendente}).`,
        atendente: transbordo.atendente,
        classeFalha: classe,
        detalhe,
      }
    }

    let temBaseConhecimento = false
    try {
      const linhas = (await db
        .select({
          id: documentos.id,
          textoExtraido: documentos.textoExtraido,
        })
        .from(documentos)
        .where(eq(documentos.pedidoId, pedidoId))) as unknown as Array<{
        id: number
        textoExtraido: string | null
      }>
      temBaseConhecimento = linhas.some(
        (doc) => typeof doc.textoExtraido === "string" && doc.textoExtraido.trim() !== "",
      )
    } catch (erro) {
      this.logger.warn(`Fallback: consulta à base de conhecimento falhou (${classeDoErro(erro)})`)
    }
    if (temBaseConhecimento) {
      return {
        ok: false,
        fonte: "fallback",
        modo: "base_conhecimento",
        aviso: AVISO_BASE_DESATUALIZADO,
        classeFalha: classe,
        detalhe,
      }
    }

    return {
      ok: false,
      fonte: "nenhuma",
      motivo: "sem_fallback",
      mensagem: `API externa indisponível e nenhum fallback configurado para o cliente (${detalhe}).`,
      classeFalha: classe,
    }
  }
}
