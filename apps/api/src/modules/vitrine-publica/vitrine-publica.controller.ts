/**
 * VitrinePublicaController — endpoints públicos da vitrine (macro #10).
 *
 * Rotas PÚBLICAS (prefixo /api/vitrine), sempre sob o controle deste módulo:
 * - `GET /vitrine/conteudo`  — conteúdo ativo da vitrine (posição 2/11);
 * - `GET /vitrine/agente/:agenteId/identidade` — nome/foto públicos do
 *   agente no chat (tarefa "Melhorias no chat do atendente virtual");
 * - `POST /vitrine/pedidos`  — criação pública do pedido (multipart: campo
 *   `dados` JSON + 0..N arquivos `arquivos` + campo `textoLivre`);
 * - `GET /vitrine/pedidos/:token` — acompanhamento do pedido pelo token;
 * - `POST /vitrine/pedidos/:token/assinatura/cancelar` — cancelamento da
 *   assinatura pelo cliente (tarefa 1268/S7 — R6; token é a credencial).
 *
 * Sem guard de auth (padrão `@Public()` do módulo vendas; o ThrottlerGuard
 * global já protege contra abuso). A resolução do banco é 100% server-side
 * no service (slug fixo → core → ProjectDbFactory) — nada do cliente
 * seleciona projeto, tabela ou campo. **Não existe listagem pública de
 * pedidos** (nenhuma rota `GET /vitrine/pedidos` é registrada).
 *
 * Upload no padrão `gestao-tarefas-global-anexos`: `FilesInterceptor` em
 * memória com `limits.fileSize` lido do env no decorator (defesa de
 * memória; validação canônica no service) + `ErroUploadVitrineFilter`
 * convertendo `MulterError` em 400 claro.
 *
 * Sem colisão de rota: o CRUD dinâmico é `/api/:slug/:resource` e só casa
 * slugs de projetos registrados — `vitrine` não é slug
 * (o projeto é `vitrine-ia-loja-de-atendentes-virtuais`); além disso o
 * VitrinePublicaModule é importado ANTES do CrudModule no AppModule, então a
 * rota estática vence o padrão parametrizado (mesma precedência usada pelos
 * módulos de fluxo/visões de gestao-de-tarefas-global). `/api/vendas/planos`
 * (ISA legado) vive em prefixo próprio e não intercepta `vitrine/...`.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Req,
  UploadedFiles,
  UseFilters,
  UseInterceptors,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common"
import { FilesInterceptor } from "@nestjs/platform-express"
import type { Request } from "express"
import type {
  AgenteIdentidadePublica,
  VitrineAssinaturaCancelarResposta,
  VitrineCheckoutRespostaPossivel,
  VitrineCupomValidacaoResposta,
  VitrinePedidoAcompanhamento,
  VitrinePedidoCriacaoResposta,
  VitrinePublicaConteudo,
} from "@biblioteca-global/shared"
import { Public } from "../../common/decorators/public.decorator"
import { VitrinePublicaService } from "./vitrine-publica.service"
import {
  VitrinePedidosService,
  type ArquivoVitrineMultipart,
} from "./vitrine-pedidos.service"
import { VitrineCuponsService } from "./vitrine-cupons.service"
import {
  VITRINE_MAX_ARQUIVOS_POR_PEDIDO,
  limiteUploadVitrineBytes,
} from "./vitrine-pedidos.constantes"
import { ErroUploadVitrineFilter } from "./erro-upload-vitrine.filter"

@Controller("vitrine")
export class VitrinePublicaController {
  constructor(
    private readonly service: VitrinePublicaService,
    private readonly pedidosService: VitrinePedidosService,
    // Motor de cupons (tarefa 1269/S2 — rota POST /vitrine/cupons/validar).
    // @Optional preserva as construções posicionais em 2 args dos specs
    // anteriores; em runtime o provider vem do VitrinePublicaModule.
    @Optional()
    private readonly cuponsService?: VitrineCuponsService,
  ) {}

  @Public()
  @Get("conteudo")
  conteudo(): Promise<VitrinePublicaConteudo> {
    return this.service.obterConteudo()
  }

  /**
   * Identidade pública do agente (nome + foto) para o widget de chat.
   * Sem login; resposta sempre 200 — agente desconhecido devolve campos
   * `null` (sem enumerar existência). Nenhum dado de cliente sai da rota
   * (allow-list + zod strict no service).
   */
  @Public()
  @Get("agente/:agenteId/identidade")
  identidadeAgente(
    @Param("agenteId") agenteId: string,
  ): Promise<AgenteIdentidadePublica> {
    return this.service.obterIdentidadeAgente(agenteId)
  }

  /**
   * Criação pública do pedido (multipart). `ErroUploadVitrineFilter`:
   * `MulterError` (ex.: LIMIT_FILE_SIZE) → 400 citando o máximo, em vez do
   * 500 do filtro global. Memória (storage padrão do multer) com `maxCount`
   * de arquivos e `fileSize` lidos do env no decorator.
   */
  @Public()
  @Post("pedidos")
  @UseFilters(ErroUploadVitrineFilter)
  @UseInterceptors(
    FilesInterceptor("arquivos", VITRINE_MAX_ARQUIVOS_POR_PEDIDO, {
      limits: { fileSize: limiteUploadVitrineBytes() },
    }),
  )
  criarPedido(
    @Body("dados") dados: unknown,
    @Body("textoLivre") textoLivre: unknown,
    @UploadedFiles() arquivos: ArquivoVitrineMultipart[] | undefined,
  ): Promise<VitrinePedidoCriacaoResposta> {
    return this.pedidosService.criar(dados, textoLivre, arquivos)
  }

  /** Acompanhamento pelo token — somente o pedido do token (404 caso contrário). */
  @Public()
  @Get("pedidos/:token")
  acompanharPedido(
    @Param("token") token: string,
  ): Promise<VitrinePedidoAcompanhamento> {
    return this.pedidosService.acompanhar(token)
  }

  /** Checkout MP do pedido — gera preferência e move para aguardando_pagamento. */
  @Public()
  @Post("pedidos/:token/checkout")
  criarCheckout(
    @Param("token") token: string,
  ): Promise<VitrineCheckoutRespostaPossivel> {
    return this.pedidosService.criarCheckout(token)
  }

  /**
   * Preview público de cupom (tarefa 1269/S2 — C3): valida o código digitado
   * (ativo + validade + usos derivados + anti-abuso pelo e-mail informado) e
   * devolve os descontos/duração e, com `plano`+`ciclo`, o total resultante.
   * Cupom inválido NÃO é erro HTTP — responde `valido=false` com motivo
   * enumerado e mensagem clara; a compra sem cupom jamais é bloqueada. Só
   * entrada fora do contrato (formato) vira 400.
   */
  @Public()
  @HttpCode(200)
  @Post("cupons/validar")
  validarCupom(
    @Body() body: unknown,
  ): Promise<VitrineCupomValidacaoResposta> {
    if (!this.cuponsService) {
      throw new ServiceUnavailableException(
        "Validação de cupom indisponível no momento. A compra pode seguir sem cupom.",
      );
    }
    return this.cuponsService.validarPublico(body)
  }

  /**
   * Cancelamento da assinatura pelo cliente (tarefa 1268/S7 — R6). Token é a
   * credencial (mesma regra das rotas de token: sem JWT, throttler global;
   * token inválido/inexistente → 404 uniforme). O service cancela o
   * preapproval no PSP antes de gravar 'cancelada' — falha do gateway nunca
   * deixa estado local divergente.
   */
  @Public()
  @Post("pedidos/:token/assinatura/cancelar")
  cancelarAssinatura(
    @Param("token") token: string,
  ): Promise<VitrineAssinaturaCancelarResposta> {
    return this.pedidosService.cancelarAssinaturaPorToken(token)
  }

  /**
   * Webhook público do Mercado Pago para pagamentos da vitrine (rota distinta
   * de /api/billing/webhook). Autenticação é a assinatura HMAC — sem JWT.
   * Padrão BillingWebhookController: corpo bruto + JSON.parse defensivo;
   * invalido/ausente → 400 ANTES de qualquer efeito no banco.
   */
  @Public()
  @Post("pagamentos/webhook")
  @HttpCode(200)
  async receberWebhook(
    @Req() request: Request,
    @Headers("x-signature") signature?: string,
    @Headers("x-request-id") requestId?: string,
  ): Promise<{ received: true; duplicate?: boolean }> {
    const rawBody = (request as { rawBody?: Buffer }).rawBody?.toString("utf8")
    if (!rawBody) throw new BadRequestException("Corpo bruto ausente")
    let payload: unknown
    try {
      payload = JSON.parse(rawBody) as unknown
    } catch {
      throw new BadRequestException("JSON inválido")
    }
    return this.pedidosService.receberWebhook(payload, rawBody, signature, requestId)
  }
}
