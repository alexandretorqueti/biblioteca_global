/**
 * TesteConexaoController — POST /api/contas/:id/teste-conexao (macro #11,
 * "Contas e canais", subtarefa 2; REQ-F-027/REQ-F-028/REQ-NF-001).
 *
 * Controller separado do ContasController (padrão agenda/shortlink) para não
 * tocar no construtor nem no contrato da subtarefa 1. Mesmo prefixo `contas`
 * e mesma tríade de guards (JwtAuthGuard + ProjectScopeGuard + RolesGuard)
 * com `@Roles("admin")`; registrado no ContasModule, que já vem ANTES do
 * CrudModule no app.module — a rota estática vence o catch-all
 * `:slug/:resource` (mesma lição de rotas de cofre/agenda/aprovacao/contas).
 *
 * Contrato da resposta: `{ status, verificadoEm, motivo }` — o segredo não é
 * campo de nada daqui para trás (o service resolve só server-side). Erro de
 * domínio vira HTTP com mensagem estática (404 conta inexistente, 409
 * corrida de estado); nenhum eco de body/segredo/causa interna.
 */
import {
  BadRequestException,
  ConflictException,
  Controller,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { CurrentProject, CurrentUser } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { ErroContaNaoEncontrada, ErroCorridaEstado } from "./contas.service"
import {
  TesteConexaoService,
  type RespostaTesteConexao,
} from "./teste-conexao.service"

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** Ator da sessão para auditoria (mesma fonte textual de contas/conectar). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string {
  if (!usuario) return "usuario:desconhecido"
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

/** Erros de domínio → HTTP com mensagem estática (zero material de segredo). */
function paraHttp(erro: unknown): HttpException {
  if (erro instanceof ErroContaNaoEncontrada) return new NotFoundException(erro.message)
  if (erro instanceof ErroCorridaEstado) return new ConflictException(erro.message)
  throw erro
}

@Controller("contas")
@UseGuards(...GUARDS)
@Roles("admin")
export class TesteConexaoController {
  // @Inject explícito: funciona sem emitDecoratorMetadata (tsx/esbuild).
  constructor(@Inject(TesteConexaoService) private readonly service: TesteConexaoService) {}

  /**
   * Testa a credencial da conta e PERSISTE o resultado (statusCredencial +
   * verificadoEm=now) em TODOS os desfechos: conectada, expirada e erro.
   */
  @Post(":id/teste-conexao")
  @Roles("admin")
  async testarConexao(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("id") idRaw: string,
  ): Promise<RespostaTesteConexao> {
    const contaId = inteiroPositivo(idRaw, "id")
    try {
      return await this.service.testaConta({
        projetoId: projeto.id,
        contaId,
        ator: atorDaSessao(usuario),
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }
}
