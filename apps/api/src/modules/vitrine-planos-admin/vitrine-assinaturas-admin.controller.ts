/**
 * VitrineAssinaturasAdminController — cancelamento de assinatura pelo painel
 * (tarefa 1268/S7 — R6): `POST /api/vitrine/assinaturas/:pedidoId/cancelar`.
 *
 * Rota DEDICADA do admin — o CRUD dinâmico jamais transiciona
 * `status_assinatura` (regra do schema). Wiring idêntico ao
 * `PlanosProdutoAdminController` (pricing-ssot R3): `JwtAuthGuard` →
 * `ProjectScopeGuard` → `RolesGuard` com `@Roles("admin")`; nenhuma rota é
 * pública. O db físico é resolvido server-side pelo
 * `VitrinePedidosService` (slug fixo → core → factory), nunca do payload.
 *
 * Semântica do cancelamento (R6, centralizada no service): preapproval
 * cancelado no PSP ANTES de gravar 'cancelada'; falha do gateway → 400 sem
 * estado divergente; sem estorno e sem apagar lançamentos — o lançamento
 * manual do admin segue possível. Provisionamento intacto (o atendente do
 * pedido cancelado não é suspenso nem excluído; apenas renovações cessam).
 *
 * Superfície da tela de assinaturas (tarefa 1268/S8 — R7), mesma trilogia
 * de guards e prefixo:
 * - `GET  /api/vitrine/assinaturas` — lista paginada (+`?somenteAtrasadas`)
 * - `POST /api/vitrine/assinaturas/lancar-pagamento` — PIX avulso manual
 *   (auditável; ator = claims `sub` resolvido no core, nunca do body)
 * - `POST /api/vitrine/assinaturas/comprovantes` — upload multipart do
 *   comprovante via módulo de assets (responde o `assetId` anexável)
 * - `GET  /api/vitrine/assinaturas/comprovantes/:assetId` — preview (meta +
 *   base64) do binário lido do storage pela chave gravada.
 * Rotas estáticas são declaradas antes das parametrizadas para o roteador
 * nunca interpretar `lancar-pagamento`/`comprovantes` como `:pedidoId`.
 */
import { Body, Controller, Get, Param, Post, Query, Req, UploadedFiles, UseFilters, UseGuards, UseInterceptors } from "@nestjs/common"
import { FilesInterceptor } from "@nestjs/platform-express"
import type {
  VitrineAssinaturaCancelarResposta,
  VitrineAssinaturaAdminLista,
  VitrineComprovanteAsset,
  VitrineComprovanteConteudo,
  VitrineLancamentoManualResposta,
} from "@biblioteca-global/shared"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { Roles } from "../../common/decorators/roles.decorator"
import type { ApiRequest } from "../../common/types"
import { ErroUploadVitrineFilter } from "../vitrine-publica/erro-upload-vitrine.filter"
import { limiteUploadVitrineBytes } from "../vitrine-publica/vitrine-pedidos.constantes"
import type { ArquivoVitrineMultipart } from "../vitrine-publica/vitrine-pedidos.service"
import { VitrinePedidosService } from "../vitrine-publica/vitrine-pedidos.service"
import { VitrineAssinaturasAdminService } from "./vitrine-assinaturas-admin.service"

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

@Controller("vitrine/assinaturas")
@UseGuards(...GUARDS)
@Roles("admin")
export class VitrineAssinaturasAdminController {
  constructor(
    private readonly pedidosService: VitrinePedidosService,
    private readonly adminService: VitrineAssinaturasAdminService,
  ) {}

  /** Lista paginada de assinaturas (R7); `?somenteAtrasadas=true` filtra. */
  @Get()
  listar(@Query() query: Record<string, unknown>): Promise<VitrineAssinaturaAdminLista> {
    return this.adminService.listarAssinaturas(query)
  }

  /**
   * Lançamento manual de PIX avulso (R7). O ator da auditoria vem das
   * claims autenticadas (`sub`), nunca do corpo — admin não pode lançar
   * "em nome de" outro usuário.
   */
  @Post("lancar-pagamento")
  lancar(
    @Req() request: ApiRequest,
    @Body() corpo: unknown,
  ): Promise<VitrineLancamentoManualResposta> {
    const sub = request.authClaims?.sub
    const usuarioId = typeof sub === "number" && Number.isSafeInteger(sub) && sub > 0 ? sub : null
    return this.adminService.lancarPagamentoManual(corpo, usuarioId)
  }

  /**
   * Upload do comprovante (multipart, campo `arquivo`, 1 via). Filtro
   * reutilizado do pedido da vitrine converte estouro de limite multer em
   * 400 claro; validação canônica (MIME/tamanho) é do service.
   */
  @Post("comprovantes")
  @UseFilters(ErroUploadVitrineFilter)
  @UseInterceptors(
    FilesInterceptor("arquivo", 1, { limits: { fileSize: limiteUploadVitrineBytes() } }),
  )
  enviarComprovante(
    @Req() request: ApiRequest,
    @UploadedFiles() arquivos?: ArquivoVitrineMultipart[],
  ): Promise<VitrineComprovanteAsset> {
    const sub = request.authClaims?.sub
    const ator = typeof sub === "number" && sub > 0 ? `usuario:${String(sub)}` : "usuario:desconhecido"
    return this.adminService.criarComprovante(arquivos?.[0], ator)
  }

  /** Preview admin do comprovante (metadados + conteúdo base64). */
  @Get("comprovantes/:assetId")
  obterComprovante(
    @Param("assetId") assetId: string,
  ): Promise<VitrineComprovanteConteudo> {
    return this.adminService.obterComprovante(assetId)
  }

  /** Cancela a assinatura do pedido pelo painel (admin). */
  @Post(":pedidoId/cancelar")
  cancelar(
    @Param("pedidoId") pedidoId: string,
  ): Promise<VitrineAssinaturaCancelarResposta> {
    return this.pedidosService.cancelarAssinaturaPorPedidoId(pedidoId)
  }
}
