/**
 * VitrineClienteWhatsappService — WhatsApp do CLIENTE autenticado
 * (tarefa "Associação ao WhatsApp" — subtarefa 4).
 *
 * Resolve servidor-side o agente DO USUÁRIO e delega ao núcleo de
 * `VitrineWhatsappService` pelas novas superfícies `*PorAgente` — nenhum
 * token de acompanhamento, `agenteId` ou `pedidoId` do payload tem caminho
 * até aqui:
 * - identidade = `authClaims.sub` (JwtAuthGuard) + e-mail `scope.usuario.email`
 *   (core, fresh por request via ProjectScopeGuard) — mesma composição do
 *   controller `me`;
 * - matching = MESMO de `listarMeusPedidos` (vínculo persistido
 *   `pedidos.usuario_id = sub` vence; e-mail casa pedido `entregue` com
 *   agente `ativo` ainda sem vínculo e persiste o vínculo lazy) — aqui,
 *   entre os pedidos do usuário, valem apenas agente `ativo` em pedido
 *   `entregue`;
 * - por enquanto 1 agente: zero → 404 com estado explícito ('nenhum
 *   atendente ativo', sem revelar nada de terceiros); mais de um por
 *   anomalia → escolhe o MAIS RECENTE determinístico (maior id de
 *   `agentes_provisionados`, desempate maior pedido) e LOGA.
 *
 * Estados de pareamento (pendente|qr_gerado|pareado|expirado), QR +
 * expiração, 409 no pareado e a ordem validar→propagar→persistir do
 * alcance vêm todas do núcleo reusado — este service só troca a RESOLUÇÃO
 * do agente (token → sub/e-mail).
 */
import { Injectable, Logger, NotFoundException } from "@nestjs/common"
import { and, eq, inArray } from "drizzle-orm"
import type {
  VitrineWhatsappAlcanceResposta,
  VitrineWhatsappPollResposta,
  VitrineWhatsappQrResposta,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  pedidos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"
import {
  VitrineWhatsappService,
  type AgenteContexto,
} from "../vitrine-whatsapp/vitrine-whatsapp.service"
import { VitrineClienteService } from "./vitrine-cliente.service"

/** 404 explícito e uniforme: nada sobre pedidos/agentes de terceiros vaza. */
const MENSAGEM_SEM_ATENDENTE_ATIVO =
  "Nenhum atendente ativo vinculado ao seu usuário — o WhatsApp fica disponível após a entrega do agente na vitrine."

/** Projeção da consulta de agentes (linhas candidatas ao papel de "meu agente"). */
const SELECAO_AGENTE = {
  id: agentesProvisionados.id,
  openclawAgenteId: agentesProvisionados.openclawAgenteId,
  nome: agentesProvisionados.nome,
  pedidoId: agentesProvisionados.pedidoId,
} as const

type LinhaAgente = {
  id: number | string
  openclawAgenteId: string | null
  nome: string | null
  pedidoId: number | string
}

@Injectable()
export class VitrineClienteWhatsappService {
  private readonly logger = new Logger(VitrineClienteWhatsappService.name)

  constructor(
    private readonly vitrinePublica: VitrinePublicaService,
    private readonly clienteService: VitrineClienteService,
    private readonly whatsapp: VitrineWhatsappService,
  ) {}

  /** GET /vitrine/cliente/whatsapp — poll (estado + alcance + listas). */
  async consultar(
    usuarioId: number,
    emailUsuario: string | null,
  ): Promise<VitrineWhatsappPollResposta> {
    const agente = await this.resolverMeuAgente(usuarioId, emailUsuario)
    return this.whatsapp.consultarPorAgente(agente)
  }

  /** POST /vitrine/cliente/whatsapp/qr — gerar/regerar QR (409 se pareado). */
  async gerarQr(
    usuarioId: number,
    emailUsuario: string | null,
  ): Promise<VitrineWhatsappQrResposta> {
    const agente = await this.resolverMeuAgente(usuarioId, emailUsuario)
    return this.whatsapp.gerarQrPorAgente(agente)
  }

  /** PUT /vitrine/cliente/whatsapp/alcance — 3 modos, validação shared. */
  async definirAlcance(
    usuarioId: number,
    emailUsuario: string | null,
    corpo: unknown,
  ): Promise<VitrineWhatsappAlcanceResposta> {
    const agente = await this.resolverMeuAgente(usuarioId, emailUsuario)
    return this.whatsapp.definirAlcancePorAgente(agente, corpo)
  }

  // ==========================================================================
  // Resolução servidor-side (sub + e-mail do core; nunca do payload)
  // ==========================================================================

  private async resolverMeuAgente(
    usuarioId: number,
    emailUsuario: string | null,
  ): Promise<AgenteContexto> {
    // Matching canônico do cliente (inclusive o vínculo lazy por e-mail).
    const meus = await this.clienteService.listarMeusPedidos(usuarioId, emailUsuario)
    const pedidoIds = meus.pedidos.map((pedido) => pedido.pedidoId)
    if (pedidoIds.length === 0) {
      throw new NotFoundException(MENSAGEM_SEM_ATENDENTE_ATIVO)
    }

    const db = await this.vitrinePublica.obterDbProjeto()
    const linhas = (await db
      .select(SELECAO_AGENTE)
      .from(agentesProvisionados)
      .innerJoin(pedidos, eq(agentesProvisionados.pedidoId, pedidos.id))
      .where(
        and(
          inArray(agentesProvisionados.pedidoId, pedidoIds),
          eq(agentesProvisionados.status, "ativo"),
          eq(pedidos.status, "entregue"),
        ),
      )) as LinhaAgente[]

    if (linhas.length === 0) {
      throw new NotFoundException(MENSAGEM_SEM_ATENDENTE_ATIVO)
    }

    // "mais recente determinístico": maior id de agente (auto-incremento =
    // ordem de criação), desempate por pedido. Ordenação em JS — estável
    // independente do driver e testável sem ORDER BY no fake.
    const ordenadas = [...linhas].sort(
      (a, b) => Number(b.id) - Number(a.id) || Number(b.pedidoId) - Number(a.pedidoId),
    )
    const alvo = ordenadas[0]!
    if (ordenadas.length > 1) {
      this.logger.warn(
        `Usuário ${usuarioId}: ${ordenadas.length} atendentes ativos sobre os pedidos do cliente (anomalia — esperado 1) ` +
          `— usando o mais recente (agente ${Number(alvo.id)} do pedido ${Number(alvo.pedidoId)}; ` +
          `descartados: ${ordenadas.slice(1).map((l) => Number(l.id)).join(", ")})`,
      )
    }

    return {
      id: Number(alvo.id),
      openclawAgenteId:
        typeof alvo.openclawAgenteId === "string" && alvo.openclawAgenteId.trim()
          ? alvo.openclawAgenteId.trim()
          : null,
      nome: typeof alvo.nome === "string" ? alvo.nome : null,
    }
  }
}
