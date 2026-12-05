/**
 * ShortlinkController — GET /api/p/:code público (macro #11, "Agenda
 * editorial", subtarefa 5; UC-04/REQ-F-025/REQ-I-007).
 *
 * Padrão `vendas`/`vitrine-publica`: controller SEM guard de auth com
 * `@Public()` na rota (o `JwtAuthGuard`, quando aplicado globalmente por
 * outro caminho, respeita a marca; aqui a classe simplesmente não declara
 * guards). O `ThrottlerGuard` global da base (APP_GUARD do AppModule) se
 * aplica automaticamente — nenhum wiring extra.
 *
 * Precedência no Express: a rota tem 2 segmentos sob o prefixo global
 * (`p/:code`) e colide com o catch-all `:slug/:resource` do CrudController.
 * Vale a lição empírica do `VitrinePublicaModule`: a ordem de descoberta de
 * módulos define a ordem das rotas — `AgendaModule` (dono deste controller)
 * já é registrado em `apps/api/src/app.module.ts` ANTES do HelpDeskModule
 * (primeiro importador do CrudModule) e do próprio CrudModule, então
 * `p/:code` estática vence o padrão parametrizado. Nenhuma mudança de ordem
 * foi necessária; há teste pinando isso na fonte do AppModule.
 *
 * Respostas (via `@Res()` manual, mesma técnica do download do ManualPack —
 * com `@Res` o pipeline de excessões do handler não é usado):
 *  - 302 + `Location` = url_publicada com as 3 UTMs (canal, campanha,
 *    pecaId), apenas quando a publicação tem URL; o clique (+1) é gravado
 *    antes do redirect em best-effort — falha de contagem não muda a resposta;
 *  - 404 JSON genérico ("shortlink não encontrado") para code desconhecido,
 *    malformado, publicação não-publicada ou projeto ausente — SEM contagem
 *    e sem eco do code na resposta;
 *  - nenhum segredo/PII em log (o service loga apenas warn estático).
 *
 * Fora daqui: métricas/contatos (t9), publicação automática (t13).
 */
import { Controller, Get, Param, Res } from "@nestjs/common"
import type { Response } from "express"

import { Public } from "../../common/decorators/public.decorator"
import { ShortlinkService } from "./shortlink.service"

@Controller("p")
export class ShortlinkController {
  constructor(private readonly service: ShortlinkService) {}

  /** Redirect público do shortlink (sem autenticação). */
  @Public()
  @Get(":code")
  async redirecionar(@Param("code") code: string, @Res() res: Response): Promise<void> {
    const resultado = await this.service.resolver(code)
    if (resultado.tipo === "nao-encontrado") {
      res.status(404).json({ statusCode: 404, message: "shortlink não encontrado" })
      return
    }
    // Best-effort: nunca lança — o redirect sai mesmo se a contagem falhar.
    await this.service.contarClique(resultado.publicacaoId)
    res.redirect(302, resultado.url)
  }
}
