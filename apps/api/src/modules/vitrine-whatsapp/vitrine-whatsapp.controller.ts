/**
 * VitrineWhatsappController — endpoints públicos de pareamento QR e alcance
 * (Vitrine IA — macro #10, posição 8/11 — subtarefa 1). REQ-F-018,
 * REQ-F-019, REQ-I-004.
 *
 * Mesmo padrão de rota pública de `vitrine-publica`: prefixo `vitrine`,
 * autenticação é o token de acompanhamento embutido na rota
 * (`/api/vitrine/pedidos/:token/whatsapp[...]`), tudo `@Public()` (sem
 * guard de auth; o ThrottlerGuard global protege). O token é resolvido no
 * service (token → pedido → agente); fora do pedido → 404 sem revelar
 * formato ou existência de outro pedido.
 *
 * Sem controller de painel: a gestão administrativa do registro é o CRUD
 * genérico (leitura + alcance com validação/propagação via extensão de
 * escopo); este controller é exclusivamente o fluxo do CLIENTE.
 */
import { Body, Controller, Get, Param, Post, Put } from "@nestjs/common"
import type {
  VitrineWhatsappAlcanceResposta,
  VitrineWhatsappPollResposta,
  VitrineWhatsappQrResposta,
} from "@biblioteca-global/shared"
import { Public } from "../../common/decorators/public.decorator"
import { VitrineWhatsappService } from "./vitrine-whatsapp.service"

@Controller("vitrine")
export class VitrineWhatsappController {
  constructor(private readonly service: VitrineWhatsappService) {}

  /** Gera (ou regera, após expiração) o QR de pareamento do WhatsApp. */
  @Public()
  @Post("pedidos/:token/whatsapp/qr")
  gerarQr(@Param("token") token: string): Promise<VitrineWhatsappQrResposta> {
    return this.service.gerarQr(token)
  }

  /** Poll não-bloqueante do estado: pendente → qr_gerado → pareado|expirado. */
  @Public()
  @Get("pedidos/:token/whatsapp")
  consultar(@Param("token") token: string): Promise<VitrineWhatsappPollResposta> {
    return this.service.consultar(token)
  }

  /** Define o alcance (todos|whitelist|lista_negra) — valida, propaga TOOLS.md + política ao BFF, persiste. */
  @Public()
  @Put("pedidos/:token/whatsapp/alcance")
  definirAlcance(
    @Param("token") token: string,
    @Body() corpo: unknown,
  ): Promise<VitrineWhatsappAlcanceResposta> {
    return this.service.definirAlcance(token, corpo)
  }
}
