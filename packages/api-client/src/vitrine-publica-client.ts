/**
 * VitrinePublicaClient (macro #10, posições 2/11, 3/11 e 8/11 — subtarefas
 * 2, 3 e a superfície de WhatsApp da subtarefa 2/8).
 *
 * Cliente público da vitrine: consome `GET /api/vitrine/conteudo`, as
 * rotas de pedido (`POST /api/vitrine/pedidos` multipart, criação
 * autoatendida; `GET /api/vitrine/pedidos/:token`, acompanhamento;
 * `POST/GET/PUT .../whatsapp[...]`, pareamento QR e alcance — REQ-F-018/
 * REQ-F-019) e a identidade pública do agente
 * (`GET /api/vitrine/agente/:agenteId/identidade` — "Melhorias no chat do
 * atendente virtual", subtarefa 3) — todas
 * `@Public()` da API, SEM token: `auth: "none"`, mesmo precedente de
 * `TenantsChatClient`. A UI nunca faz fetch cru: o transporte passa pelo
 * ApiHttpClient e a resposta é validada contra os contratos Zod-first
 * (`vitrinePublicaConteudoSchema`, `vitrinePedidoCriacaoRespostaSchema`,
 * `vitrinePedidoAcompanhamentoSchema`) antes de chegar à tela — resposta
 * fora do contrato vira erro explícito (estados honestos), nunca dado
 * inventado. O multipart de criação espelha exatamente o contrato do
 * backend (subtarefa 1): campo `dados` = JSON string do
 * `VitrinePedidoDados`, campo `textoLivre` (só quando não vazio) e N
 * arquivos no campo `arquivos`; nenhum `Content-Type` manual — o browser
 * define o boundary do FormData.
 */
import {
  agenteIdentidadePublicaSchema,
  type AgenteIdentidadePublica,
  vitrineAssinaturaCancelarRespostaSchema,
  vitrineCheckoutCupomPagoRespostaSchema,
  vitrineCheckoutRespostaSchema,
  vitrineCupomValidacaoInputSchema,
  vitrineCupomValidacaoRespostaSchema,
  vitrinePedidoAcompanhamentoSchema,
  vitrinePedidoCriacaoRespostaSchema,
  vitrinePublicaConteudoSchema,
  vitrineWhatsappAlcanceRequestSchema,
  vitrineWhatsappAlcanceRespostaSchema,
  vitrineWhatsappPollRespostaSchema,
  vitrineWhatsappQrRespostaSchema,
  type VitrineCheckoutRespostaPossivel,
  type VitrineAssinaturaCancelarResposta,
  type VitrineCupomValidacaoInput,
  type VitrineCupomValidacaoResposta,
  type VitrinePedidoAcompanhamento,
  type VitrinePedidoCriacaoResposta,
  type VitrinePedidoDados,
  type VitrinePublicaConteudo,
  type VitrineWhatsappAlcanceRequest,
  type VitrineWhatsappAlcanceResposta,
  type VitrineWhatsappPollResposta,
  type VitrineWhatsappQrResposta,
} from "@biblioteca-global/shared"
import { ApiClientError } from "./errors"
import type { ApiHttpClient } from "./http"

/** Payload da criação pública do pedido (multipart montado pelo cliente). */
export interface VitrinePedidoCriacaoInput {
  /**
   * Dados do pedido no contrato strict — o tipo já exige
   * `consentimentoLgpd: true` (sem aceite não há envio) e proíbe campos de
   * fluxo; a autoridade de validação continua server-side.
   */
  dados: VitrinePedidoDados
  /** Arquivos de conhecimento (.pdf/.docx/.txt) no campo `arquivos`. */
  arquivos?: readonly File[]
  /** Texto livre (vira documento `texto_livre` no backend); vazio não sai. */
  textoLivre?: string
}

export class VitrinePublicaClient {
  constructor(private readonly http: ApiHttpClient) {}

  /** Conteúdo ativo da vitrine (planos, FAQ, métricas, segmentos, textos). */
  async obterConteudo(): Promise<VitrinePublicaConteudo> {
    const dados = await this.http.request<unknown>("GET", "/vitrine/conteudo", {
      auth: "none",
    })
    const resultado = vitrinePublicaConteudoSchema.safeParse(dados)
    if (!resultado.success) {
      throw new ApiClientError(
        500,
        "INVALID_RESPONSE",
        "Resposta inválida do endpoint público da vitrine",
        resultado.error.issues,
      )
    }
    return resultado.data
  }

  /**
   * Cria pedido público (POST multipart, auth "none") e devolve SOMENTE o
   * contrato de confirmação (`vitrinePedidoCriacaoRespostaSchema`). Erros
   * 400 do backend (validação strict, upload, plano inativo) chegam como
   * `ApiClientError` com a mensagem clara do servidor.
   */
  async criarPedido(
    input: VitrinePedidoCriacaoInput,
  ): Promise<VitrinePedidoCriacaoResposta> {
    const form = new FormData()
    form.append("dados", JSON.stringify(input.dados))
    if (input.textoLivre !== undefined && input.textoLivre.trim() !== "") {
      form.append("textoLivre", input.textoLivre)
    }
    for (const arquivo of input.arquivos ?? []) {
      form.append("arquivos", arquivo, arquivo.name)
    }
    const dados = await this.http.request<unknown>("POST", "/vitrine/pedidos", {
      body: form,
      auth: "none",
    })
    const resultado = vitrinePedidoCriacaoRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw new ApiClientError(
        500,
        "INVALID_RESPONSE",
        "Resposta inválida na criação do pedido da vitrine",
        resultado.error.issues,
      )
    }
    return resultado.data
  }

  /**
   * Acompanhamento do pedido pelo token de acompanhamento (GET, auth
   * "none"). Resposta fora do contrato vira erro explícito; 404 (token
   * inválido/inexistente) chega como `ApiClientError` com status 404.
   */
  async obterPedidoPorToken(
    token: string,
  ): Promise<VitrinePedidoAcompanhamento> {
    const dados = await this.http.request<unknown>(
      "GET",
      `/vitrine/pedidos/${encodeURIComponent(token)}`,
      { auth: "none" },
    )
    const resultado = vitrinePedidoAcompanhamentoSchema.safeParse(dados)
    if (!resultado.success) {
      throw new ApiClientError(
        500,
        "INVALID_RESPONSE",
        "Resposta inválida no acompanhamento do pedido da vitrine",
        resultado.error.issues,
      )
    }
    return resultado.data
  }

  /**
   * Cria checkout do pedido (POST, auth "none") e devolve a união possível
   * dos dois contratos (tarefa 1269/S2): fluxo MP normal
   * (`vitrineCheckoutRespostaSchema` — `checkoutUrl` +
   * `aguardando_pagamento`, o cliente redireciona via
   * `window.location.assign`) OU parcela zero paga por cupom
   * (`vitrineCheckoutCupomPagoRespostaSchema` — `status: "pago"`, SEM
   * `checkoutUrl`: o PSP foi pulado e a venda já está paga; o consumidor
   * discrimina por `status` e NUNCA redireciona). Erros 409 (checkout já
   * existe), 403 (vínculo de cupom revalidado e recusado), 500 ou resposta
   * fora dos contratos chegam como `ApiClientError` — a UI trata sem
   * perder o token.
   */
  async criarCheckout(
    token: string,
  ): Promise<VitrineCheckoutRespostaPossivel> {
    const dados = await this.http.request<unknown>(
      "POST",
      `/vitrine/pedidos/${encodeURIComponent(token)}/checkout`,
      { auth: "none" },
    )
    // Ordem determinística: o contrato legado primeiro (fluxo MP dominante);
    // o contrato de cupom-pago só é aceito quando o legado rejeita (sem
    // `checkoutUrl`, strict não passa) — nenhum corpo ambíguo satura.
    const resultado = vitrineCheckoutRespostaSchema.safeParse(dados)
    if (resultado.success) return resultado.data
    const cupomPago = vitrineCheckoutCupomPagoRespostaSchema.safeParse(dados)
    if (cupomPago.success) return cupomPago.data
    throw new ApiClientError(
      500,
      "INVALID_RESPONSE",
      "Resposta inválida na criação do checkout da vitrine",
      resultado.error.issues,
    )
  }

  /**
   * Valida um código de cupom digitado no formulário público (POST
   * ` /vitrine/cupons/validar`, auth "none" — tarefa 1269/S2, C3). O corpo é
   * validado localmente por `vitrineCupomValidacaoInputSchema` antes de
   * sair; a resposta (motivo enumerado + mensagem para exibição + preview
   * monetário quando há plano/ciclo) atravessa
   * `vitrineCupomValidacaoRespostaSchema` — desvio de forma vira
   * `ApiClientError` INVALID_RESPONSE. 400/503 do backend (motor de cupons
   * indisponível) chegam como `ApiClientError` com a mensagem canônica.
   */
  async validarCupom(
    input: VitrineCupomValidacaoInput,
  ): Promise<VitrineCupomValidacaoResposta> {
    const corpo = vitrineCupomValidacaoInputSchema.safeParse(input)
    if (!corpo.success) {
      throw new ApiClientError(
        400,
        "INVALID_REQUEST",
        "Dados de validação do cupom inválidos",
        corpo.error.issues,
      )
    }
    const dados = await this.http.request<unknown>("POST", "/vitrine/cupons/validar", {
      body: corpo.data,
      auth: "none",
    })
    const resultado = vitrineCupomValidacaoRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw new ApiClientError(
        500,
        "INVALID_RESPONSE",
        "Resposta inválida na validação do cupom",
        resultado.error.issues,
      )
    }
    return resultado.data
  }

  /**
   * Cancela a assinatura recorrente do pedido pela página de acompanhamento
   * (POST, auth "none" — o token é a credencial, tarefa 1268/S7/S9). A
   * resposta é validada por `vitrineAssinaturaCancelarRespostaSchema` (strict:
   * nenhum id do PSP ou campo interno atravessa). Recusas claras do backend
   * chegam como `ApiClientError`: 409 (sem assinatura / já cancelada /
   * expirada) e 400 (gateway sem suporte ou falha no PSP — nada foi
   * gravado). Sem estorno automático: a `mensagem` do contrato explica a
   * regra dos lançamentos já confirmados (R6).
   */
  async cancelarAssinatura(
    token: string,
  ): Promise<VitrineAssinaturaCancelarResposta> {
    const dados = await this.http.request<unknown>(
      "POST",
      `/vitrine/pedidos/${encodeURIComponent(token)}/assinatura/cancelar`,
      { auth: "none" },
    )
    const resultado = vitrineAssinaturaCancelarRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw new ApiClientError(
        500,
        "INVALID_RESPONSE",
        "Resposta inválida no cancelamento da assinatura da vitrine",
        resultado.error.issues,
      )
    }
    return resultado.data
  }

  // ── WhatsApp: pareamento QR e alcance (macro #10, posição 8/11 — subtarefa 2)

  /**
   * Gera (ou regera, após expiração) o QR de pareamento do WhatsApp do
   * atendente (POST, auth "none"). Resposta validada contra
   * `vitrineWhatsappQrRespostaSchema` — QR fora do formato data URL vira
   * `ApiClientError` INVALID_RESPONSE. 409 (já pareado) e 502 (gateway)
   * chegam como `ApiClientError` com a mensagem clara do servidor.
   */
  async iniciarPareamentoWhatsapp(
    token: string,
  ): Promise<VitrineWhatsappQrResposta> {
    const dados = await this.http.request<unknown>(
      "POST",
      `/vitrine/pedidos/${encodeURIComponent(token)}/whatsapp/qr`,
      { auth: "none" },
    )
    const resultado = vitrineWhatsappQrRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw new ApiClientError(
        500,
        "INVALID_RESPONSE",
        "Resposta inválida na geração do QR do WhatsApp",
        resultado.error.issues,
      )
    }
    return resultado.data
  }

  /**
   * Poll não-bloqueante do estado de pareamento (GET, auth "none") —
   * pendente → qr_gerado → pareado|expirado, com alcance efetivo no mesmo
   * payload (`vitrineWhatsappPollRespostaSchema` strict).
   */
  async obterWhatsapp(token: string): Promise<VitrineWhatsappPollResposta> {
    const dados = await this.http.request<unknown>(
      "GET",
      `/vitrine/pedidos/${encodeURIComponent(token)}/whatsapp`,
      { auth: "none" },
    )
    const resultado = vitrineWhatsappPollRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw new ApiClientError(
        500,
        "INVALID_RESPONSE",
        "Resposta inválida na consulta do WhatsApp da vitrine",
        resultado.error.issues,
      )
    }
    return resultado.data
  }

  /**
   * Define o alcance do atendente (PUT, auth "none"). O request é validado
   * localmente por `vitrineWhatsappAlcanceRequestSchema` ANTES de sair
   * (whitelist sem números nunca vira requisição); a resposta strict
   * devolve o estado efetivamente gravado e propagado ao agente. Erros 400
   * do backend chegam como `ApiClientError` com a mensagem do servidor.
   */
  async definirAlcanceWhatsapp(
    token: string,
    corpo: VitrineWhatsappAlcanceRequest,
  ): Promise<VitrineWhatsappAlcanceResposta> {
    const request = vitrineWhatsappAlcanceRequestSchema.safeParse(corpo)
    if (!request.success) {
      throw new ApiClientError(
        400,
        "INVALID_REQUEST",
        request.error.issues[0]?.message ?? "Configuração de alcance inválida",
        request.error.issues,
      )
    }
    const dados = await this.http.request<unknown>(
      "PUT",
      `/vitrine/pedidos/${encodeURIComponent(token)}/whatsapp/alcance`,
      { body: request.data, auth: "none" },
    )
    const resultado = vitrineWhatsappAlcanceRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw new ApiClientError(
        500,
        "INVALID_RESPONSE",
        "Resposta inválida ao definir o alcance do WhatsApp",
        resultado.error.issues,
      )
    }
    return resultado.data
  }
}

export function createVitrinePublicaClient(http: ApiHttpClient): VitrinePublicaClient {
  return new VitrinePublicaClient(http)
}

/**
 * Identidade pública do agente (nome + foto) para o widget de chat —
 * `GET /api/vitrine/agente/:agenteId/identidade`, rota `@Public()` sem
 * token (`auth: "none"`, mesmo precedente das rotas acima). A resposta é
 * sempre validada por `agenteIdentidadePublicaSchema`: desvio de forma vira
 * `ApiClientError` INVALID_RESPONSE; campos `null` significam "não
 * configurado" (o widget mantém o padrão robô/nome do negócio) — nunca dado
 * inventado no cliente. Agente desconhecido responde 200 com `null`s (a
 * rota não enumera existência), então não há tratamento de 404 aqui.
 */
export async function buscarIdentidadeAgentePublica(
  http: ApiHttpClient,
  agenteId: string,
): Promise<AgenteIdentidadePublica> {
  const dados = await http.request<unknown>(
    "GET",
    `/vitrine/agente/${encodeURIComponent(agenteId)}/identidade`,
    { auth: "none" },
  )
  const resultado = agenteIdentidadePublicaSchema.safeParse(dados)
  if (!resultado.success) {
    throw new ApiClientError(
      500,
      "INVALID_RESPONSE",
      "Resposta inválida na identidade pública do agente",
      resultado.error.issues,
    )
  }
  return resultado.data
}
