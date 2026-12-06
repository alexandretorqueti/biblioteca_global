/**
 * ApiKeysController — superfície HTTP de gestão administrativa de API keys
 * de serviço (tarefa macro #11, posição 12/14, subtarefa 1 — UC-10/
 * REQ-NF-007/REQ-F-003).
 *
 * Rotas estáticas sob o prefixo `apikeys` — registradas ANTES do CrudModule
 * no app.module (lição cofre/agenda/aprovacao/contas: `/api/:slug/:resource`
 * sombreia rotas registradas depois; o resource `api_keys` é vetado por
 * completo na extensão de escopo do marketingglobal, então esta é a única
 * superfície de API keys).
 *
 * Superfície deliberada (padrão do módulo cofre):
 * - `POST /api/apikeys` (admin/gerente): criação — body `{ label, escopos? }`.
 *   Resposta: metadados + token em texto puro, EXIBIDO UMA ÚNICA VEZ.
 * - `PATCH /api/apikeys/:id/rotacao` (admin/gerente): rotação — novo token;
 *   o anterior é invalidado imediatamente (hash substituído). Resposta:
 *   metadados + token novo, uma única vez.
 * - `DELETE /api/apikeys/:id` (admin): revogação — soft (`ativo=false`,
 *   `revogado_at`); exige admin, rotação/criação aceitam admin/gerente.
 * - `GET /api/apikeys` (admin/gerente): listagem de METADADOS — nenhuma
 *   leitura devolve valor (criterião "canário": nem token, nem hash).
 *
 * Autoria da auditoria vem da SESSÃO (nunca do body). Corpos chegam como
 * `unknown` e são desmontados sem serialização em erro (padrão
 * `corpoSegredos` do cofre.controller): o valor recebido nunca aparece em
 * mensagem HTTP, log ou auditoria.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Patch,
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
  ChaveCofreConfigError,
  ChaveSegredoInvalidaError,
  SegredoCorrompidoError,
  SegredoNaoEncontradoError,
  ValorSegredoInvalidoError,
} from "../cofre/cofre-tipos"
import {
  ApiKeysService,
  ErroApiKeyNaoEncontrada,
  ErroApiKeyRevogada,
  ErroEscoposInvalidos,
  ErroLabelInvalido,
  type ApiKeyPublica,
  type ResultadoCriacao,
  type ResultadoRevogacao,
  type ResultadoRotacao,
} from "./apikeys.service"

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

/** Gestão de keys: leitura/criação/rotação admin ou gerente; revogação admin. */
const PERFIS_GESTAO = ["admin", "gerente"] as const

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** Ator da sessão para auditoria (mesma fonte textual de contas/aprovacao). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string {
  if (!usuario) return "usuario:desconhecido"
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

/**
 * Extrai `{ label, escopos }` do body SEM serializá-lo em erro: shape
 * inválido vira a MESMA mensagem estática; a validação de conteúdo é do
 * service (que também nunca ecoa valor).
 */
function corpoApiKey(corpo: unknown): { label: unknown; escopos: unknown } {
  if (typeof corpo !== "object" || corpo === null || Array.isArray(corpo)) {
    throw new BadRequestException("Corpo esperado: { label, escopos? }")
  }
  const bruto = corpo as Record<string, unknown>
  return { label: bruto.label, escopos: bruto.escopos }
}

/** Erros de domínio → HTTP com mensagem estática (zero eco de segredo). */
function paraHttp(erro: unknown): HttpException {
  if (
    erro instanceof ErroLabelInvalido ||
    erro instanceof ErroEscoposInvalidos ||
    erro instanceof ChaveSegredoInvalidaError ||
    erro instanceof ValorSegredoInvalidoError
  ) {
    return new BadRequestException(erro.message)
  }
  if (erro instanceof ErroApiKeyNaoEncontrada || erro instanceof SegredoNaoEncontradoError) {
    return new NotFoundException(erro.message)
  }
  if (erro instanceof ErroApiKeyRevogada || erro instanceof SegredoCorrompidoError) {
    return new ConflictException(erro.message)
  }
  if (erro instanceof ChaveCofreConfigError) {
    return new HttpException(erro.message, HttpStatus.SERVICE_UNAVAILABLE)
  }
  throw erro
}

@Controller("apikeys")
@UseGuards(...GUARDS)
export class ApiKeysController {
  constructor(private readonly service: ApiKeysService) {}

  /** Listagem de METADADOS — nunca valor, nunca hash (criterião canário). */
  @Get()
  @Roles(...PERFIS_GESTAO)
  async listar(@CurrentProject() projeto: ProjetoResumo): Promise<ApiKeyPublica[]> {
    try {
      return await this.service.listar(projeto.id)
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /** Criação admin/gerente: token em texto puro sai UMA única vez. */
  @Post()
  @Roles(...PERFIS_GESTAO)
  async criar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() corpo: unknown,
  ): Promise<ResultadoCriacao> {
    const { label, escopos } = corpoApiKey(corpo)
    try {
      return await this.service.criar({
        projetoId: projeto.id,
        ator: atorDaSessao(usuario),
        label,
        escopos,
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /** Rotação admin/gerente: invalida o token anterior imediatamente. */
  @Patch(":id/rotacao")
  @Roles(...PERFIS_GESTAO)
  async rotacionar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("id") idRaw: string,
  ): Promise<ResultadoRotacao> {
    const id = inteiroPositivo(idRaw, "id")
    try {
      return await this.service.rotacionar({
        projetoId: projeto.id,
        ator: atorDaSessao(usuario),
        id,
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /** Revogação — SOMENTE admin (criterião de papel). */
  @Delete(":id")
  @Roles("admin")
  async revogar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("id") idRaw: string,
  ): Promise<ResultadoRevogacao> {
    const id = inteiroPositivo(idRaw, "id")
    try {
      return await this.service.revogar({
        projetoId: projeto.id,
        ator: atorDaSessao(usuario),
        id,
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }
}
