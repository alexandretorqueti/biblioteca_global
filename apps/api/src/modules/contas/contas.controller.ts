/**
 * ContasController — fluxo de conexão de conta com credencial só no cofre
 * (macro #11, "Contas e canais", subtarefa 1 — REQ-F-027/REQ-NF-001).
 *
 * Rotas estáticas sob o prefixo `contas` — registradas ANTES do CrudModule
 * no app.module (lição do stack Express: `/api/:slug/:resource` sombreia
 * rotas registradas depois; mesma regra de cofre/agenda/aprovacao). A conta
 * em si nasce do CRUD genérico (só label/canalTipo/scopes graváveis —
 * config.ts); estas rotas são a única via de escrita de credencialRef/
 * statusCredencial/verificadoEm, colunas congeladas no CRUD.
 *
 * - `POST /api/contas/:id/conectar` (admin): body `{ credencial }` (token ou
 *   JSON OAuth da fase v1 — OAuth real é t13). Cifra no cofre via
 *   `CofreService.colocar` com a chave canônica `conta/<id>/oauth`; a conta
 *   recebe o PONTEIRO. Resposta: metadados do segredo + conta SEM o segredo.
 *   Exceção (guard-rail H1, tarefa p17-1350): conta `canalTipo=youtube` é
 *   RECUSADA com 400 estático — YouTube conecta somente via OAuth
 *   (`/api/contas/:id/youtube/authorize`), nunca por credencial manual.
 * - `POST /api/contas/:id/desconectar` (admin): status `desconectada`,
 *   ponteiro null, `verificadoEm` now; entrada órfã no cofre permanece
 *   (expurgo é do fluxo OAuth — t13; decisão registrada no service).
 *
 * O corpo chega como `unknown` e é desmontado SEM serialização em erro
 * (padrão `corpoSegredos` do cofre.controller): o valor da credencial nunca
 * aparece em mensagem HTTP, log ou auditoria. Autoria da auditoria vem da
 * SESSÃO (nunca do body).
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  HttpException,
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
import {
  ChaveSegredoInvalidaError,
  SegredoCorrompidoError,
  SegredoNaoEncontradoError,
  ValorSegredoInvalidoError,
} from "../cofre/cofre-tipos"
import {
  ErroConexaoManualYouTube,
  ErroContaNaoEncontrada,
  ErroCorridaEstado,
  ErroCredencialInvalida,
  ContasService,
  type ResultadoConexao,
} from "./contas.service"
import type { ContaPublica } from "./contas.service"

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** Ator da sessão para auditoria (mesma fonte textual de aprovacao/geracao). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string {
  if (!usuario) return "usuario:desconhecido"
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

/**
 * Extrai `credencial` do body SEM serializar o body em erro: shape inválido
 * vira mensagem estática e a validação do conteúdo é do service (que também
 * nunca ecoa o valor).
 */
function corpoCredencial(corpo: unknown): unknown {
  if (typeof corpo !== "object" || corpo === null || Array.isArray(corpo)) {
    throw new BadRequestException("Corpo esperado: { credencial }")
  }
  return (corpo as Record<string, unknown>).credencial
}

/** Erros de domínio → HTTP com mensagem estática (zero material de segredo). */
function paraHttp(erro: unknown): HttpException {
  if (erro instanceof ErroCredencialInvalida) return new BadRequestException(erro.message)
  // H1 (p17-1350): credencial manual recusada para youtube — 400 estático,
  // mensagem fixa do domínio (zero eco do body).
  if (erro instanceof ErroConexaoManualYouTube) return new BadRequestException(erro.message)
  if (erro instanceof ErroContaNaoEncontrada || erro instanceof SegredoNaoEncontradoError) {
    return new NotFoundException(erro.message)
  }
  if (erro instanceof ErroCorridaEstado || erro instanceof SegredoCorrompidoError) {
    return new ConflictException(erro.message)
  }
  if (erro instanceof ChaveSegredoInvalidaError || erro instanceof ValorSegredoInvalidoError) {
    return new BadRequestException(erro.message)
  }
  throw erro
}

@Controller("contas")
@UseGuards(...GUARDS)
@Roles("admin")
export class ContasController {
  constructor(private readonly service: ContasService) {}

  /** Conecta a conta: segredo só no cofre; resposta = metadados + conta. */
  @Post(":id/conectar")
  @Roles("admin")
  async conectar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("id") idRaw: string,
    @Body() corpo: unknown,
  ): Promise<ResultadoConexao> {
    const contaId = inteiroPositivo(idRaw, "id")
    const credencial = corpoCredencial(corpo)
    try {
      return await this.service.conectar({
        projetoId: projeto.id,
        contaId,
        ator: atorDaSessao(usuario),
        credencial,
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /** Desconecta a conta: ponteiro removido; órfã do cofre permanece (t13). */
  @Post(":id/desconectar")
  @Roles("admin")
  async desconectar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("id") idRaw: string,
  ): Promise<{ conta: ContaPublica }> {
    const contaId = inteiroPositivo(idRaw, "id")
    try {
      return await this.service.desconectar({
        projetoId: projeto.id,
        contaId,
        ator: atorDaSessao(usuario),
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }
}
