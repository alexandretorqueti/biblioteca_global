/**
 * VitrineWhatsappService — pareamento QR e alcance do WhatsApp do agente
 * (Vitrine IA — macro #10, posição 8/11 — subtarefa 1). REQ-F-018,
 * REQ-F-019, REQ-I-004, REQ-D-009.
 *
 * Superfície pública por token de acompanhamento (mesma resolução
 * server-side de `vitrine-publica`: slug fixo → core → factory; o payload
 * NUNCA fornece db/token de projeto):
 * - `gerarQr(token)`: garante a linha idempotente de `configuracoes_whatsapp`
 *   (unique `agente_id`), chama `login/start` no gateway com accountId
 *   estável derivada do `openclaw_agente_id` (um número por agente —
 *   multi-número fora do escopo) e persiste `status_pareamento='qr_gerado'`
 *   + `ultimo_qr_gerado_em`. Re-executável após 'expirado' (regeração);
 *   'pareado' não re-gera (409 — não se desfaz um pareamento ativo por QR).
 * - `consultar(token)`: poll NÃO-bloqueante via `status()` do gateway
 *   (nunca `login/wait`): conectada → transiciona a 'pareado' e faz
 *   `provision(accountId→openclaw_agente_id, nome)`; expiração ultrapassada
 *   → 'expirado'; senão mantém 'qr_gerado' e devolve o QR enquanto válido
 *   em cache EFÊMERO de memória (a tabela-fonte não tem coluna para a
 *   string do QR e não ganha uma). Gateway fora do ar não quebra o poll:
 *   devolve o estado persistido (degradação logada, sem efeito no banco).
 * - `definirAlcance(token, corpo)`: valida o request strict
 *   (`whitelist` exige E.164 não vazio; `lista_negra` exige a lista de
 *   bloqueados; `todos` não usa nenhuma das duas), propaga o bloco v2 ao
 *   TOOLS.md do agente via OpenClaw Console (PUT files, aditivo por
 *   arquivo — os 5 contextos do provisionamento permanecem), sincroniza a
 *   política no BFF (`POST /api/whatsapp/policy`, contrato
 *   `whatsappPoliticaRequestSchema`) e SOMENTE então persiste. Falha em
 *   qualquer etapa anterior → nada gravado, 502 claro com o motivo
 *   (indisponibilidade do gateway ≠ configuração ausente ≠ endpoint
 *   inexistente no BFF).
 * - `propagarAlcancePorConfig(db, linha)`: hook pós-escrita do CRUD do
 *   painel (REQ-D-009) — mesma regra de validação
 *   (`validarAlcanceWhatsapp`, 3 modos) e mesma propagação do endpoint
 *   público (TOOLS.md → política BFF), com o db da escrita em mãos
 *   (transições de fluxo seguem bloqueadas pela barreira
 *   `CAMPOS_DE_FLUXO_POR_TABELA`).
 *
 * Máquina de estados (espelho do enum de `schema.ts`):
 *   pendente → qr_gerado → pareado | expirado; expirado → qr_gerado
 *   (regeração via POST); pareado é terminal neste escopo.
 *
 * Superfície do cliente autenticado (tarefa "Associação ao WhatsApp" —
 * subtarefa 4): `gerarQrPorAgente`/`consultarPorAgente`/
 * `definirAlcancePorAgente` recebem o agente JÁ resolvido servidor-side
 * pelo `vitrine-cliente` (sub + e-mail do core → pedido entregue → agente
 * ativo) e reusam o MESMO núcleo dos endpoints públicos — nenhum token de
 * acompanhamento aparece nesta superfície.
 */
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common"
import { and, eq } from "drizzle-orm"
import {
  validarAlcanceWhatsapp,
  vitrineWhatsappAlcanceRequestSchema,
  vitrineWhatsappAlcanceRespostaSchema,
  vitrineWhatsappPollRespostaSchema,
  vitrineWhatsappQrRespostaSchema,
  isVitrineTokenAcompanhamento,
  normalizarListaNumeros,
  whatsappGatewayStatusResponseSchema,
  whatsappLoginStartResponseSchema,
  whatsappPoliticaRequestSchema,
  whatsappProvisionRequestSchema,
  type VitrineWhatsappAlcance,
  type VitrineWhatsappAlcanceResposta,
  type VitrineWhatsappPollResposta,
  type VitrineWhatsappQrResposta,
  type VitrineWhatsappStatusPareamento,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  configuracoesWhatsapp,
  pedidos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../crud/project-db.factory"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"
import { VitrineProvisionamentoService, type RecriacaoAgenteAusenteEntrada } from "../vitrine-provisionamento/provisionamento.service"
import {
  nomeAgenteDoPedido,
  subcaminhoDoPedido,
} from "../vitrine-provisionamento/provisionamento.contexto"
import {
  WHATSAPP_VITRINE_TRANSPORTE,
  WhatsappTransporteError,
  type WhatsappVitrineTransporte,
} from "./whatsapp.tipos"
import { ARQUIVO_TOOLS, comporToolsWhatsapp } from "./tools-whatsapp"

/**
 * Validade do QR quando o `expiresAt` do gateway não está mais em cache
 * (restart do processo): `ultimo_qr_gerado_em` + este prazo determina
 * 'expirado'. Conservador (2 min) — o gateway costuma anunciar ~60s.
 */
export const VITRINE_WHATSAPP_QR_TTL_FALLBACK_MS = 120_000

/**
 * Códigos ApiError por causa dos 502 do fluxo WhatsApp (task-p16-1266).
 * O front discrimina a orientação ao usuário pelo `code`; a `message`
 * nomeia a causa SEM internals — o token do BFF jamais entra em
 * mensagem (a bridge nunca o inclui nos erros que fabrica).
 *
 * - `WHATSAPP_GATEWAY_CONFIG`: variável de ambiente ausente/inválida
 *   (permanente — o nome da variável aparece na mensagem);
 * - `WHATSAPP_GATEWAY_UNAVAILABLE`: rede/timeout/5xx («tente novamente»);
 * - `WHATSAPP_GATEWAY_ENDPOINT_AUSENTE`: o BFF não atende o endpoint
 *   (HTTP 404/405/501 — diferenciação da subtarefa 3/1264 mantida);
 * - os demais nomeiam falhas estruturais do próprio fluxo.
 */
export const CODIGOS_ERRO_WHATSAPP = {
  CONFIG: "WHATSAPP_GATEWAY_CONFIG",
  INDISPONIVEL: "WHATSAPP_GATEWAY_UNAVAILABLE",
  ENDPOINT_AUSENTE: "WHATSAPP_GATEWAY_ENDPOINT_AUSENTE",
  RESPOSTA_INVALIDA: "WHATSAPP_GATEWAY_RESPOSTA_INVALIDA",
  CONTRATO_LOCAL: "WHATSAPP_GATEWAY_CONTRATO",
  CONSOLE: "WHATSAPP_CONSOLE_INDISPONIVEL",
  PERSISTENCIA: "WHATSAPP_CONFIG_PERSISTENCIA_FALHOU",
} as const

/** 404/405/501 do BFF — endpoint que o gateway não atende (mesma regra da política 1264). */
function ehEndpointAusenteWhatsapp(erro: unknown): boolean {
  return (
    erro instanceof WhatsappTransporteError &&
    erro.motivo === "http" &&
    (erro.status === 404 || erro.status === 405 || erro.status === 501)
  )
}

/**
 * Falha de transporte tipada → 502 com corpo `{code, message}` por causa
 * (QR, política e demais chamadas ao gateway). A mensagem do ramo de
 * indisponibilidade permanece a composição anterior — só ganha `code`;
 * config/endpoint ganham orientação própria acionável.
 */
function erroTransporte502(erro: unknown, descricao: string): BadGatewayException {
  if (ehEndpointAusenteWhatsapp(erro)) {
    return new BadGatewayException({
      code: CODIGOS_ERRO_WHATSAPP.ENDPOINT_AUSENTE,
      message:
        `Não foi possível ${descricao}: o gateway WhatsApp não atende o endpoint ` +
        `(${descreverFalha(erro)}). Verifique a configuração/versão do BFF.`,
    })
  }
  if (erro instanceof WhatsappTransporteError && erro.motivo === "config") {
    return new BadGatewayException({
      code: CODIGOS_ERRO_WHATSAPP.CONFIG,
      message:
        `Não foi possível ${descricao}: configuração do gateway WhatsApp ausente ` +
        `(${descreverFalha(erro)}). Ajuste o ambiente e tente novamente.`,
    })
  }
  return new BadGatewayException({
    code: CODIGOS_ERRO_WHATSAPP.INDISPONIVEL,
    message: `Não foi possível ${descricao} agora (${descreverFalha(erro)}). Tente novamente.`,
  })
}

/** Fallback de displayName do provisionamento quando `nome` é nulo. */
function displayNameDoAgente(agente: { id: number; nome: string | null }): string {
  const nome = (agente.nome ?? "").trim()
  return (nome || `Atendente ${agente.id}`).slice(0, 150)
}

/** accountId estável derivada do id OpenClaw (1..100 chars, sem multi-número). */
export function derivarAccountIdWhatsapp(openclawAgenteId: string): string {
  const saneado = openclawAgenteId
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .slice(0, 88)
  return `vitrine-${saneado}`
}

export interface AgenteContexto {
  id: number
  openclawAgenteId: string | null
  nome: string | null
  /**
   * Pedido dono do agente (opcional por compatibilidade): presente quando
   * o resolveu — é o contexto da auto-recriação no console (subtarefa
   * 2/1271); ausente, o serviço busca a coluna por PK antes de gravar.
   */
  pedidoId?: number
}

/** Corpo de PUT .../alcance já validado pelo contrato shared (3 modos). */
interface AlcanceValidado {
  alcance: VitrineWhatsappAlcance
  permitidos: string[] | null
  bloqueados: string[] | null
}

interface LinhaConfig {
  id: number
  statusPareamento: VitrineWhatsappStatusPareamento
  alcance: VitrineWhatsappAlcance
  /** Listas já normalizadas (`lerConfig` é a barreira — colunas JSON cru). */
  numerosPermitidos: string[] | null
  numerosBloqueados: string[] | null
  ultimoQrGeradoEm: Date | string | null
}

/** Cache efêmero do QR em memória (chave = configuracoes_whatsapp.id). */
interface CacheQr {
  qr: string
  expiresAt: string
  validaAteMs: number
}

@Injectable()
export class VitrineWhatsappService {
  private readonly logger = new Logger(VitrineWhatsappService.name)
  /** A string do QR NÃO vai para o banco — só existe aqui enquanto válida. */
  private readonly cacheQr = new Map<number, CacheQr>()

  constructor(
    @Inject(VitrinePublicaService) private readonly vitrine: VitrinePublicaService,
    @Inject(VitrineProvisionamentoService) private readonly consoleBridge: VitrineProvisionamentoService,
    @Inject(WHATSAPP_VITRINE_TRANSPORTE) private readonly transporte: WhatsappVitrineTransporte,
  ) {}

  // ==========================================================================
  // POST .../whatsapp/qr — gerar/regerar QR
  // ==========================================================================

  async gerarQr(token: string): Promise<VitrineWhatsappQrResposta> {
    const db = await this.abrirDb(token)
    const agente = await this.resolverAgente(db, token)
    return this.gerarQrComAgente(db, agente)
  }

  /**
   * Superfície do CLIENTE autenticado (tarefa "Associação ao WhatsApp" —
   * subtarefa 4, `vitrine-cliente`): recebe APENAS o agente resolvido
   * servidor-side por `sub` + e-mail do core — não aceita token de
   * acompanhamento nem qualquer identificador de payload. Mesmo núcleo do
   * fluxo público: linha idempotente, 'pareado' não re-gera (409), gateway
   * persistido + cache efêmero do QR.
   */
  async gerarQrPorAgente(agente: AgenteContexto): Promise<VitrineWhatsappQrResposta> {
    const db = await this.vitrine.obterDbProjeto()
    return this.gerarQrComAgente(db, agente)
  }

  private async gerarQrComAgente(
    db: ProjetoDb,
    agente: AgenteContexto,
  ): Promise<VitrineWhatsappQrResposta> {
    const config = await this.garantirConfig(db, agente.id)

    if (config.statusPareamento === "pareado") {
      throw new ConflictException(
        "O WhatsApp deste atendente já está pareado — gerar um novo QR desligaria o número ativo. " +
          "Remova o vínculo pelo time da Global antes de parear outro número.",
      )
    }
    const openclawAgenteId = this.exigirOpenclawId(agente)
    const accountId = derivarAccountIdWhatsapp(openclawAgenteId)

    const bruto = await this.chamarGateway(
      () => this.transporte.loginStart(accountId),
      "gerar o QR de pareamento",
    )
    const parse = whatsappLoginStartResponseSchema.safeParse(bruto)
    if (!parse.success) {
      throw new BadGatewayException({
        code: CODIGOS_ERRO_WHATSAPP.RESPOSTA_INVALIDA,
        message: "Gateway WhatsApp respondeu um QR fora do contrato (qr/expiresAt). Tente novamente.",
      })
    }
    const { qr, expiresAt } = parse.data

    await db
      .update(configuracoesWhatsapp)
      .set({ statusPareamento: "qr_gerado", ultimoQrGeradoEm: new Date() })
      .where(and(eq(configuracoesWhatsapp.id, config.id), eq(configuracoesWhatsapp.agenteId, agente.id)))

    this.cacheQr.set(config.id, { qr, expiresAt, validaAteMs: Date.parse(expiresAt) })
    this.logger.log(`QR de pareamento gerado para agente ${agente.id} (conta ${accountId})`)
    return vitrineWhatsappQrRespostaSchema.parse({ qr, expiresAt })
  }

  // ==========================================================================
  // GET .../whatsapp — poll não-bloqueante (status() do gateway)
  // ==========================================================================

  async consultar(token: string): Promise<VitrineWhatsappPollResposta> {
    const db = await this.abrirDb(token)
    const agente = await this.resolverAgente(db, token)
    return this.consultarComAgente(db, agente)
  }

  /** Superfície do CLIENTE autenticado — poll do agente resolvido por sessão (sem token). */
  async consultarPorAgente(agente: AgenteContexto): Promise<VitrineWhatsappPollResposta> {
    const db = await this.vitrine.obterDbProjeto()
    return this.consultarComAgente(db, agente)
  }

  private async consultarComAgente(
    db: ProjetoDb,
    agente: AgenteContexto,
  ): Promise<VitrineWhatsappPollResposta> {
    const config = await this.lerConfig(db, agente.id)
    // Sem linha de configuração: nada foi gerado ainda — estado inicial.
    if (!config) {
      return vitrineWhatsappPollRespostaSchema.parse({
        statusPareamento: "pendente",
        qr: null,
        expiresAt: null,
        alcance: "todos",
        numerosPermitidos: null,
        numerosBloqueados: null,
      })
    }

    const cacheBruta = this.cacheQr.get(config.id)
    const agoraMs = Date.now()
    const cacheValida =
      cacheBruta && Number.isFinite(cacheBruta.validaAteMs) && agoraMs <= cacheBruta.validaAteMs
        ? cacheBruta
        : null
    let status: VitrineWhatsappStatusPareamento = config.statusPareamento

    if (status !== "pareado") {
      const conectada = await this.verificarConexao(agente)
      if (conectada) {
        // Pareamento confirmado pelo gateway: provisiona o vínculo ANTES de
        // persistir 'pareado' (falha de provisionamento mantém 'qr_gerado' e
        // o poll seguinte tenta de novo — nada é gravado sem efeito completo).
        if (await this.provisionarVinculo(agente)) {
          await db
            .update(configuracoesWhatsapp)
            .set({ statusPareamento: "pareado" })
            .where(and(eq(configuracoesWhatsapp.id, config.id), eq(configuracoesWhatsapp.agenteId, agente.id)))
          this.cacheQr.delete(config.id)
          status = "pareado"
        }
      } else if (status === "qr_gerado") {
        // "expired/failed → expirado" é temporal aqui: o status() do gateway
        // só reporta conexão; a expiração do QR é o prazo ANUNCIADO na
        // geração (cache — mesmo vencido, é a evidência), ou, após restart
        // sem cache, `ultimo_qr_gerado_em` + TTL conservador.
        const expiraEmMs = cacheBruta?.validaAteMs ?? this.prazoExpiracaoFallback(config)
        if (expiraEmMs !== null && agoraMs > expiraEmMs) {
          await db
            .update(configuracoesWhatsapp)
            .set({ statusPareamento: "expirado" })
            .where(and(eq(configuracoesWhatsapp.id, config.id), eq(configuracoesWhatsapp.agenteId, agente.id)))
          this.cacheQr.delete(config.id)
          status = "expirado"
        }
      }
    }

    return vitrineWhatsappPollRespostaSchema.parse({
      statusPareamento: status,
      qr: status === "qr_gerado" ? cacheValida?.qr ?? null : null,
      expiresAt: status === "qr_gerado" ? cacheValida?.expiresAt ?? null : null,
      alcance: config.alcance,
      numerosPermitidos: config.numerosPermitidos,
      numerosBloqueados: config.numerosBloqueados,
    })
  }

  // ==========================================================================
  // PUT .../whatsapp/alcance — validar → propagar → persistir
  // ==========================================================================

  async definirAlcance(token: string, corpo: unknown): Promise<VitrineWhatsappAlcanceResposta> {
    if (!isVitrineTokenAcompanhamento(token)) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    const dados = validarCorpoAlcance(corpo)
    const db = await this.vitrine.obterDbProjeto()
    const agente = await this.resolverAgente(db, token)
    return this.definirAlcanceComAgente(db, agente, dados)
  }

  /**
   * Superfície do CLIENTE autenticado — mesma validação strict shared dos
   * 3 modos e mesma ordem TOOLS.md → política BFF → persistência; nenhum
   * token/identificador de payload participa.
   */
  async definirAlcancePorAgente(
    agente: AgenteContexto,
    corpo: unknown,
  ): Promise<VitrineWhatsappAlcanceResposta> {
    const dados = validarCorpoAlcance(corpo)
    const db = await this.vitrine.obterDbProjeto()
    return this.definirAlcanceComAgente(db, agente, dados)
  }

  private async definirAlcanceComAgente(
    db: ProjetoDb,
    agente: AgenteContexto,
    dados: AlcanceValidado,
  ): Promise<VitrineWhatsappAlcanceResposta> {
    const { alcance, permitidos, bloqueados } = dados
    const config = await this.garantirConfig(db, agente.id)
    const openclawAgenteId = this.exigirOpenclawId(agente)

    // Propagação PRIMEIRO, na ordem TOOLS.md → política BFF → persistência:
    // nada é gravado sem o TOOLS.md no agente (PUT files é aditivo por
    // arquivo; demais contextos intactos) e sem o BFF ciente da política
    // (falha em qualquer etapa → 502 claro com o motivo).
    const recriacao = await this.recriacaoDoAgente(db, agente, openclawAgenteId)
    const idEfetivo = await this.propagarTools(openclawAgenteId, alcance, permitidos, bloqueados, recriacao)
    await this.propagarPolitica(derivarAccountIdWhatsapp(idEfetivo), alcance, bloqueados)

    await db
      .update(configuracoesWhatsapp)
      .set({
        alcance,
        // 'todos' limpa as duas listas; cada modo carrega apenas a própria.
        numerosPermitidos: alcance === "whitelist" ? (permitidos ?? []) : null,
        numerosBloqueados: alcance === "lista_negra" ? (bloqueados ?? []) : null,
      })
      .where(and(eq(configuracoesWhatsapp.id, config.id), eq(configuracoesWhatsapp.agenteId, agente.id)))

    this.logger.log(`Alcance '${alcance}' propagado (TOOLS.md + política) e persistido para agente ${agente.id}`)
    return vitrineWhatsappAlcanceRespostaSchema.parse({
      alcance,
      numerosPermitidos: alcance === "whitelist" ? [...(permitidos ?? [])] : null,
      numerosBloqueados: alcance === "lista_negra" ? [...(bloqueados ?? [])] : null,
    })
  }

  // ==========================================================================
  // Hook do CRUD do painel (REQ-D-009 — chamado via posEscrita do escopo)
  // ==========================================================================

  /**
   * Propaga o alcance de uma linha JÁ COMITADA de `configuracoes_whatsapp`
   * (create/update do painel), nos 3 modos (todos|whitelist|lista_negra).
   * Tolerante a chaves camel/snake (linha vem do `detalhar`). Mesma ordem
   * do endpoint público (TOOLS.md → política BFF); falha de propagação
   * sobe (sem swallow): o registro do painel já está gravado, mas o agente
   * NÃO recebe a config — o motivo claro chega ao usuário e a edição pode
   * ser repetida.
   */
  async propagarAlcancePorConfig(
    db: ProjetoDb,
    linha: Record<string, unknown>,
  ): Promise<void> {
    const agenteId = Number(linha.agenteId ?? linha.agente_id)
    const alcance = linha.alcance as VitrineWhatsappAlcance | undefined
    const numeros = linha.numerosPermitidos ?? linha.numeros_permitidos
    const bloqueadosBrutos = linha.numerosBloqueados ?? linha.numeros_bloqueados
    if (!Number.isSafeInteger(agenteId) || agenteId <= 0) {
      throw new BadRequestException(
        "configuracoes_whatsapp sem agente_id válido — alcance não propagado",
      )
    }
    if (alcance !== "todos" && alcance !== "whitelist" && alcance !== "lista_negra") {
      // Update parcial que não tocou o alcance: o estado efetivo deste campo
      // não mudou — nada a propagar.
      return
    }
    const problemas = validarAlcanceWhatsapp(alcance, numeros, bloqueadosBrutos)
    if (problemas.length > 0) {
      throw new BadRequestException(problemas.join("; "))
    }
    const agente = (
      await db
        .select({
          id: agentesProvisionados.id,
          openclawAgenteId: agentesProvisionados.openclawAgenteId,
          nome: agentesProvisionados.nome,
          pedidoId: agentesProvisionados.pedidoId,
        })
        .from(agentesProvisionados)
        .where(eq(agentesProvisionados.id, agenteId))
        .limit(1)
    ).at(0)
    if (!agente) {
      throw new NotFoundException(
        `Agente ${agenteId} de configuracoes_whatsapp não encontrado — alcance não propagado`,
      )
    }
    const contexto: AgenteContexto = {
      id: Number(agente.id),
      openclawAgenteId:
        typeof agente.openclawAgenteId === "string" && agente.openclawAgenteId.trim()
          ? agente.openclawAgenteId.trim()
          : null,
      nome: typeof agente.nome === "string" ? agente.nome : null,
      pedidoId: Number(agente.pedidoId),
    }
    const openclawAgenteId = this.exigirOpenclawId(contexto)
    const permitidos = normalizarListaNumeros(numeros) ?? null
    const bloqueados = normalizarListaNumeros(bloqueadosBrutos) ?? null
    const recriacao = await this.recriacaoDoAgente(db, contexto, openclawAgenteId)
    const idEfetivo = await this.propagarTools(openclawAgenteId, alcance, permitidos, bloqueados, recriacao)
    await this.propagarPolitica(derivarAccountIdWhatsapp(idEfetivo), alcance, bloqueados)
  }

  // ==========================================================================
  // Internos
  // ==========================================================================

  /** Abre o db do projeto (token malformado → 404 ANTES de qualquer conexão). */
  private async abrirDb(token: string): Promise<ProjetoDb> {
    if (!isVitrineTokenAcompanhamento(token)) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    return this.vitrine.obterDbProjeto()
  }

  /** token → pedido → agente (404 uniforme p/ token; pedido sem agente tem mensagem própria). */
  private async resolverAgente(db: ProjetoDb, token: string): Promise<AgenteContexto> {
    const pedido = (
      await db
        .select({ id: pedidos.id })
        .from(pedidos)
        .where(eq(pedidos.tokenAcompanhamento, token))
        .limit(1)
    ).at(0)
    if (!pedido) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    const agente = (
      await db
        .select({
          id: agentesProvisionados.id,
          openclawAgenteId: agentesProvisionados.openclawAgenteId,
          nome: agentesProvisionados.nome,
        })
        .from(agentesProvisionados)
        .where(eq(agentesProvisionados.pedidoId, Number(pedido.id)))
        .limit(1)
    ).at(0)
    if (!agente) {
      throw new NotFoundException("Atendente ainda não disponível para este pedido.")
    }
    return {
      id: Number(agente.id),
      openclawAgenteId:
        typeof agente.openclawAgenteId === "string" && agente.openclawAgenteId.trim()
          ? agente.openclawAgenteId.trim()
          : null,
      nome: typeof agente.nome === "string" ? agente.nome : null,
      pedidoId: Number(pedido.id),
    }
  }

  private async lerConfig(db: ProjetoDb, agenteId: number): Promise<LinhaConfig | null> {
    const linha = (
      await db
        .select({
          id: configuracoesWhatsapp.id,
          statusPareamento: configuracoesWhatsapp.statusPareamento,
          alcance: configuracoesWhatsapp.alcance,
          numerosPermitidos: configuracoesWhatsapp.numerosPermitidos,
          numerosBloqueados: configuracoesWhatsapp.numerosBloqueados,
          ultimoQrGeradoEm: configuracoesWhatsapp.ultimoQrGeradoEm,
        })
        .from(configuracoesWhatsapp)
        .where(eq(configuracoesWhatsapp.agenteId, agenteId))
        .limit(1)
    ).at(0)
    if (!linha) return null
    return {
      id: Number(linha.id),
      statusPareamento: linha.statusPareamento as VitrineWhatsappStatusPareamento,
      alcance: linha.alcance as VitrineWhatsappAlcance,
      // Normalizado na leitura: `garantirConfig`/`consultar` devolvem lista
      // ou null — nunca o JSON cru da coluna (driver pode entregar string).
      numerosPermitidos: normalizarListaNumeros(linha.numerosPermitidos) ?? null,
      numerosBloqueados: normalizarListaNumeros(linha.numerosBloqueados) ?? null,
      ultimoQrGeradoEm: (linha.ultimoQrGeradoEm as Date | string | null) ?? null,
    }
  }

  /** Linha idempotente por agente (unique `configuracoes_whatsapp_agente_unico`). */
  private async garantirConfig(db: ProjetoDb, agenteId: number): Promise<LinhaConfig> {
    const existente = await this.lerConfig(db, agenteId)
    if (existente) return existente
    try {
      await db.insert(configuracoesWhatsapp).values({ agenteId })
    } catch (erro) {
      // Corrida (INSERT/INSERT pelo mesmo agente): o unique decide, releio.
      if (!ehDuplicado(erro)) throw erro
    }
    const criada = await this.lerConfig(db, agenteId)
    if (!criada) {
      throw new BadGatewayException({
        code: CODIGOS_ERRO_WHATSAPP.PERSISTENCIA,
        message: "Não foi possível criar a configuração de WhatsApp do atendente. Tente novamente.",
      })
    }
    return criada
  }

  /** `ultimo_qr_gerado_em + TTL` em ms (null quando a coluna está ausente). */
  private prazoExpiracaoFallback(config: LinhaConfig): number | null {
    const valor = config.ultimoQrGeradoEm
    if (valor instanceof Date) return valor.getTime() + VITRINE_WHATSAPP_QR_TTL_FALLBACK_MS
    if (typeof valor === "string") {
      const ms = Date.parse(valor)
      if (Number.isFinite(ms)) return ms + VITRINE_WHATSAPP_QR_TTL_FALLBACK_MS
    }
    return null
  }

  /** Chamada ao gateway com falha tipada → 502 `{code,message}` por causa (sem vazar internals). */
  private async chamarGateway<T>(chamada: () => Promise<T>, descricao: string): Promise<T> {
    try {
      return await chamada()
    } catch (erro) {
      throw erroTransporte502(erro, descricao)
    }
  }

  /** status() do gateway para a conta do agente; indisponibilidade → false. */
  private async verificarConexao(agente: AgenteContexto): Promise<boolean> {
    if (!agente.openclawAgenteId) return false
    const accountId = derivarAccountIdWhatsapp(agente.openclawAgenteId)
    let bruto: unknown
    try {
      bruto = await this.transporte.gatewayStatus()
    } catch (erro) {
      this.logger.warn(
        `Poll: gateway WhatsApp indisponível (${descreverFalha(erro)}) — devolvendo estado persistido`,
      )
      return false
    }
    const parse = whatsappGatewayStatusResponseSchema.safeParse(bruto)
    if (!parse.success) {
      this.logger.warn("Poll: status do gateway WhatsApp fora do contrato — devolvendo estado persistido")
      return false
    }
    return parse.data.some((conta) => conta.accountId === accountId && conta.connected === true)
  }

  /** provision() no gateway; retorno indica sucesso (falha fica logada). */
  private async provisionarVinculo(agente: AgenteContexto): Promise<boolean> {
    const openclawAgenteId = agente.openclawAgenteId
    if (!openclawAgenteId) return false
    const entrada = {
      accountId: derivarAccountIdWhatsapp(openclawAgenteId),
      agentId: openclawAgenteId,
      displayName: displayNameDoAgente(agente),
    }
    const subset = whatsappProvisionRequestSchema.safeParse({
      agentId: entrada.agentId,
      displayName: entrada.displayName,
    })
    if (!subset.success) {
      this.logger.error(
        `Provisionamento WhatsApp recusado localmente para agente ${agente.id}: payload fora do contrato do gateway`,
      )
      return false
    }
    try {
      await this.transporte.provision(entrada)
      this.logger.log(`Vínculo WhatsApp provisionado: ${entrada.accountId} → ${openclawAgenteId}`)
      return true
    } catch (erro) {
      this.logger.warn(
        `Provisionamento WhatsApp falhou para agente ${agente.id} (${descreverFalha(erro)}) — poll seguinte tenta de novo`,
      )
      return false
    }
  }

  /**
   * TOOLS.md do alcance via OpenClaw Console (PUT files aditivo por arquivo).
   * `recriacao` habilita a auto-cura do agente ausente (subtarefa 2/1271) —
   * se o console recriou com id novo, a escrita devolve o id EFETIVO para a
   * política BFF apontar para a conta que existe, não para a fantasma.
   */
  private async propagarTools(
    openclawAgenteId: string,
    alcance: VitrineWhatsappAlcance,
    numeros: string[] | null,
    bloqueados: string[] | null,
    recriacao?: RecriacaoAgenteAusenteEntrada,
  ): Promise<string> {
    const conteudo = comporToolsWhatsapp({
      alcance,
      numerosPermitidos: numeros ?? [],
      numerosBloqueados: bloqueados ?? [],
    })
    try {
      const resposta = await this.consoleBridge.escreverArquivosContexto({
        agentId: openclawAgenteId,
        arquivos: [{ nome: ARQUIVO_TOOLS, conteudo }],
        ...(recriacao ? { recriacao } : {}),
      })
      const devolvido = typeof resposta?.agentId === "string" ? resposta.agentId.trim() : ""
      return devolvido || openclawAgenteId
    } catch (erro) {
      throw new BadGatewayException({
        code: CODIGOS_ERRO_WHATSAPP.CONSOLE,
        message:
          `Falha ao gravar TOOLS.md no agente (${descreverFalha(erro)}). ` +
          "O alcance NÃO foi aplicado. Tente novamente.",
      })
    }
  }

  /**
   * Contexto de auto-recriação (subtarefa 2/1271) no payload canônico do
   * worker: nome persistido (fallback forjado `vitrine-pedido-<id>`),
   * workspace do pedido e persistência GUARDADA do agentId novo (só a
   * coluna, só se ela ainda tem o id velho). Sem pedido resolvível → sem
   * contexto (escrita mantém o comportamento antigo — 502 em falha).
   */
  private async recriacaoDoAgente(
    db: ProjetoDb,
    agente: AgenteContexto,
    openclawAgenteId: string,
  ): Promise<RecriacaoAgenteAusenteEntrada | undefined> {
    let pedidoId = agente.pedidoId
    if (pedidoId === undefined) {
      const linha = (
        await db
          .select({ pedidoId: agentesProvisionados.pedidoId })
          .from(agentesProvisionados)
          .where(eq(agentesProvisionados.id, agente.id))
          .limit(1)
      ).at(0)
      pedidoId = linha ? Number(linha.pedidoId) : undefined
    }
    if (pedidoId === undefined || !Number.isSafeInteger(pedidoId) || pedidoId <= 0) return undefined
    const nome = (agente.nome ?? "").trim() || nomeAgenteDoPedido(pedidoId)
    return {
      nome,
      subcaminho: subcaminhoDoPedido(pedidoId),
      aoRecriar: async (novoAgentId) => {
        await db
          .update(agentesProvisionados)
          .set({ openclawAgenteId: novoAgentId })
          .where(
            and(
              eq(agentesProvisionados.id, agente.id),
              eq(agentesProvisionados.openclawAgenteId, openclawAgenteId),
            ),
          )
      },
    }
  }

  /**
   * Política de alcance no BFF (POST /api/whatsapp/policy) — etapa entre
   * TOOLS.md e persistência. O corpo respeita `whatsappPoliticaRequestSchema`
   * (barreira strict compartilhada, mesmo padrão do subset de
   * `provisionarVinculo`); fora de `lista_negra` a lista vai vazia, o que
   * limpa bloqueios residuais no gateway. Qualquer falha sobe como 502 com
   * motivo DISTINGUÍVEL: configuração local ausente (permanente), endpoint
   * inexistente no BFF (404/405/501) ou indisponibilidade genérica
   * (rede/timeout/5xx — «tente novamente»). Sem swallow: falhou, nada é
   * persistido.
   */
  private async propagarPolitica(
    accountId: string,
    alcance: VitrineWhatsappAlcance,
    bloqueados: string[] | null,
  ): Promise<void> {
    const entrada = { accountId, bloqueados: bloqueados ?? [], alcance }
    const contrato = whatsappPoliticaRequestSchema.safeParse(entrada)
    if (!contrato.success) {
      throw new BadGatewayException({
        code: CODIGOS_ERRO_WHATSAPP.CONTRATO_LOCAL,
        message:
          "Política de alcance fora do contrato do gateway WhatsApp — nada foi gravado. " +
          contrato.error.issues.map((issue) => issue.message).join("; "),
      })
    }
    try {
      await this.transporte.sincronizarPolitica(entrada)
    } catch (erro) {
      if (erro instanceof WhatsappTransporteError && erro.motivo === "config") {
        throw new BadGatewayException({
          code: CODIGOS_ERRO_WHATSAPP.CONFIG,
          message:
            `Configuração do gateway WhatsApp ausente (${descreverFalha(erro)}). ` +
            "O alcance NÃO foi aplicado — ajuste a configuração e tente novamente.",
        })
      }
      if (
        erro instanceof WhatsappTransporteError &&
        erro.motivo === "http" &&
        (erro.status === 404 || erro.status === 405 || erro.status === 501)
      ) {
        throw new BadGatewayException({
          code: CODIGOS_ERRO_WHATSAPP.ENDPOINT_AUSENTE,
          message:
            `O gateway WhatsApp não atende /api/whatsapp/policy (HTTP ${erro.status}). ` +
            "O alcance NÃO foi aplicado — verifique a configuração/versão do BFF.",
        })
      }
      throw new BadGatewayException({
        code: CODIGOS_ERRO_WHATSAPP.INDISPONIVEL,
        message:
          `Falha ao sincronizar a política de alcance com o gateway WhatsApp (${descreverFalha(erro)}). ` +
          "O alcance NÃO foi aplicado. Tente novamente.",
      })
    }
  }

  /** Agente sem id OpenClaw não tem para onde propagar/parear (409 claro). */
  private exigirOpenclawId(agente: AgenteContexto): string {
    if (!agente.openclawAgenteId) {
      throw new ConflictException(
        "Atendente ainda não provisionado no OpenClaw — pareamento e alcance ficam disponíveis após a entrega do agente.",
      )
    }
    return agente.openclawAgenteId
  }
}

/**
 * Validação strict do corpo de alcance (contrato shared dos 3 modos —
 * todos|whitelist|lista_negra, E.164 e limites) — única entrada das duas
 * superfícies (token público e agente do cliente autenticado). 400 com o
 * detalhamento por caminho; normaliza as listas na saída.
 */
function validarCorpoAlcance(corpo: unknown): AlcanceValidado {
  const parse = vitrineWhatsappAlcanceRequestSchema.safeParse(corpo)
  if (!parse.success) {
    throw new BadRequestException({
      message: "Configuração de alcance inválida",
      details: parse.error.issues.map((issue) => ({
        caminho: issue.path.join("."),
        problema: issue.message,
      })),
    })
  }
  const { alcance, numerosPermitidos, numerosBloqueados } = parse.data
  return {
    alcance,
    permitidos: normalizarListaNumeros(numerosPermitidos) ?? null,
    bloqueados: normalizarListaNumeros(numerosBloqueados) ?? null,
  }
}

function ehDuplicado(erro: unknown): boolean {
  const code = (erro as { code?: string } | null)?.code
  const errno = (erro as { errno?: number } | null)?.errno
  return code === "ER_DUP_ENTRY" || errno === 1062
}

function descreverFalha(erro: unknown): string {
  if (erro instanceof Error) return erro.message
  return String(erro)
}
