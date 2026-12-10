/**
 * VitrineClienteTreinamentoController — superfície "Treinamento" do cliente
 * autenticado (tarefa "Ambiente Administrativo do Cliente" — subtarefa 4).
 *
 * Mesma composição de guards do `VitrineClienteController` (`JwtAuthGuard` +
 * `ProjectScopeGuard`, SEM `RolesGuard` — qualquer perfil do projeto resolve a
 * própria lista; o isolamento é por vínculo usuário↔pedido resolvido
 * server-side). Rotas sob prefixo estático `vitrine/...`, módulo registrado
 * ANTES do CrudModule (mesma lição de ordem da macro #10).
 *
 * Identidade = `authClaims.sub` + `scope.usuario.email` (core, fresh por
 * request). Nenhum `pedidoId`/e-mail do payload tem caminho até o serviço —
 * o corpo do POST texto carrega apenas `conteudo`; o upload de treinamento é
 * multipart com UM campo `arquivo` (.txt; limite por env também aplicado pelo
 * interceptor). A foto da IA (tarefa "Melhorias no chat do atendente virtual")
 * é multipart com UM campo `arquivo` (PNG/JPEG/WEBP até 2 MB — constante
 * própria `VITRINE_FOTO_IA_MAX_BYTES` no interceptor e no service); `DELETE
 * foto` não tem corpo — o destino é sempre o token.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseFilters,
  UseInterceptors,
} from "@nestjs/common"
import { FileInterceptor } from "@nestjs/platform-express"
import { VITRINE_FOTO_IA_MAX_BYTES, type VitrineClienteIa } from "@biblioteca-global/shared"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import type { ApiRequest } from "../../common/types"
import { ErroUploadVitrineFilter } from "../vitrine-publica/erro-upload-vitrine.filter"
import { limiteUploadVitrineBytes } from "../vitrine-publica/vitrine-pedidos.constantes"
import type { ArquivoVitrineMultipart } from "../vitrine-publica/vitrine-pedidos.service"
import {
  VitrineClienteTreinamentoService,
  type VitrineClienteTreinamentoResposta,
} from "./vitrine-cliente-treinamento.service"

@Controller("vitrine/cliente/treinamentos")
@UseGuards(JwtAuthGuard, ProjectScopeGuard)
export class VitrineClienteTreinamentoController {
  constructor(private readonly service: VitrineClienteTreinamentoService) {}

  /** GET — lista dos MEUS pedidos (server-side; sem pedido → itens: []). */
  @Get()
  listar(@Req() request: ApiRequest): Promise<VitrineClienteTreinamentoResposta> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.listar(usuarioId, emailUsuario)
  }

  /** POST (JSON) — acrescenta treinamento como texto livre (`conteudo`). */
  @Post()
  criarTexto(
    @Req() request: ApiRequest,
    @Body() corpo: unknown,
  ): Promise<VitrineClienteTreinamentoResposta> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.criarTexto(usuarioId, emailUsuario, corpo)
  }

  /** POST (multipart) — upload de UM .txt (extensão+MIME+tamanho validados). */
  @Post("upload")
  @UseFilters(ErroUploadVitrineFilter)
  @UseInterceptors(
    FileInterceptor("arquivo", {
      limits: { fileSize: limiteUploadVitrineBytes(), files: 1 },
    }),
  )
  criarUpload(
    @Req() request: ApiRequest,
    @UploadedFile() arquivo: ArquivoVitrineMultipart | undefined,
  ): Promise<VitrineClienteTreinamentoResposta> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.criarUpload(usuarioId, emailUsuario, arquivo)
  }

  /** POST — retry agradado da recomposição (status refletido na resposta). */
  @Post("sincronizar")
  sincronizar(@Req() request: ApiRequest): Promise<VitrineClienteTreinamentoResposta> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.sincronizar(usuarioId, emailUsuario)
  }

  /** GET — identidade atual da minha IA (nome + foto; null = não configurado). */
  @Get("ia")
  obterIa(@Req() request: ApiRequest): Promise<VitrineClienteIa> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.obterIa(usuarioId, emailUsuario)
  }

  /**
   * POST (multipart) — upload da foto da IA (campo `arquivo`). Limite dedicado
   * de 2 MB no multer (constante própria, não o env geral) + validação
   * canônica no service; `ErroUploadVitrineFilter` instanciado com o mesmo
   * teto para o 400 do parse citar 2 MB.
   */
  @Post("foto")
  @UseFilters(new ErroUploadVitrineFilter(VITRINE_FOTO_IA_MAX_BYTES))
  @UseInterceptors(
    FileInterceptor("arquivo", {
      limits: { fileSize: VITRINE_FOTO_IA_MAX_BYTES, files: 1 },
    }),
  )
  criarFoto(
    @Req() request: ApiRequest,
    @UploadedFile() arquivo: ArquivoVitrineMultipart | undefined,
  ): Promise<VitrineClienteIa> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.criarFoto(usuarioId, emailUsuario, arquivo)
  }

  /** DELETE — remove a foto configurada (zera `pedidos.foto_ia`). */
  @Delete("foto")
  excluirFoto(@Req() request: ApiRequest): Promise<VitrineClienteIa> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.excluirFoto(usuarioId, emailUsuario)
  }

  /** Só lê token+scope (nunca body/query/params) — contrato da subtarefa 1. */
  private identidade(request: ApiRequest): { usuarioId: number; emailUsuario: string | null } {
    const usuarioId = request.authClaims?.sub
    if (typeof usuarioId !== "number") {
      throw new BadRequestException("Token sem identificação de usuário")
    }
    return { usuarioId, emailUsuario: request.scope?.usuario.email ?? null }
  }
}
