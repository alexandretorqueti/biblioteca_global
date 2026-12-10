/**
 * CofreController — superfície HTTP do cofre (macro #11, subtarefa 4 —
 * REQ-NF-005/REQ-F-027).
 *
 * Rotas sob o prefixo estático `cofre` (casado ANTES do CrudModule — mesma
 * lição de ordem do VitrinePublicaModule; `/api/marketingglobal/cofre` do
 * CRUD genérico é vetado pela extensão de escopo, então esta é a única
 * superfície do cofre). O guard BASE de rate-limit da infra (subtarefa 3)
 * já se aplica por prefixo.
 *
 * Superfície deliberada:
 * - `POST /api/cofre/segredos` (admin): gravação — body `{ chave, valor }`;
 *   responde SOMENTE metadados. Não é PUT por id porque substituição é
 *   semanticamente rotação (versao+1).
 * - `PATCH /api/cofre/segredos/rotacao` (admin): rotação — body
 *   `{ chave, valor? }`; sem `valor` faz reencrypt da cifra existente
 *   (rotação de chave); com `valor` substitui o segredo. Responde metadados.
 * - `GET /api/cofre/segredos`: listagem de METADADOS (chave, algoritmo,
 *   versao, datas) para quem tem acesso ao projeto.
 * - `GET /api/cofre/provedores/:provedorId/chave` (macro #11, subtarefa 1):
 *   status FINO da chave canônica `provedor/<id>/chave` para a tela
 *   `/config` de provedores — responde `{existe, versao, atualizadoEm}`
 *   (chave ausente = `existe: false`, sem 404). Nunca valor, nunca cifra.
 *
 * Nenhuma rota devolve valor decifrado — não existe rota de leitura de
 * valor; decifração é exclusiva do service em contexto server-side
 * (REQ-I-006). Corpos passam como `unknown` e são validados no service com
 * mensagens estáticas (sem eco de valor em erro de validação).
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { Roles } from "../../common/decorators/roles.decorator"
import type { ApiRequest } from "../../common/types"
import {
  ChaveCofreConfigError,
  ChaveSegredoInvalidaError,
  SegredoCorrompidoError,
  SegredoNaoEncontradoError,
  ValorSegredoInvalidoError,
  type MetadadoSegredo,
  type StatusChaveCofre,
} from "./cofre-tipos"
import { CofreService } from "./cofre.service"

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

/** Projeto do token (nunca do payload — mesma regra do CRUD/plataforma). */
function projetoDoToken(request: ApiRequest): number {
  const projetoId = request.scope?.projeto.id ?? request.authClaims?.projetoId
  if (typeof projetoId !== "number" || !Number.isSafeInteger(projetoId) || projetoId <= 0) {
    throw new BadRequestException("Token sem escopo de projeto")
  }
  return projetoId
}

/** Erros de domínio → HTTP com mensagem estática (zero material criptográfico). */
function paraHttp(erro: unknown): HttpException {
  if (erro instanceof ChaveSegredoInvalidaError || erro instanceof ValorSegredoInvalidoError) {
    return new BadRequestException(erro.message)
  }
  if (erro instanceof SegredoNaoEncontradoError) {
    return new HttpException(erro.message, HttpStatus.NOT_FOUND)
  }
  if (erro instanceof SegredoCorrompidoError) {
    return new ConflictException(erro.message)
  }
  if (erro instanceof ChaveCofreConfigError) {
    return new HttpException(erro.message, HttpStatus.SERVICE_UNAVAILABLE)
  }
  throw erro
}

@Controller("cofre")
@UseGuards(...GUARDS)
export class CofreController {
  constructor(private readonly service: CofreService) {}

  /** Listagem de METADADOS — nunca valores, nunca cifra. */
  @Get("segredos")
  async listar(@Req() request: ApiRequest): Promise<MetadadoSegredo[]> {
    try {
      return await this.service.listarMetadados(projetoDoToken(request))
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /**
   * Status da chave de um provedor (tela provedores_modelos): `{existe,
   * versao, atualizadoEm}` na convenção canônica `provedor/<id>/chave`.
   * leitura de metadados — sem valor e sem `valorEncrypted`, para qualquer
   * perfil autenticado no projeto (edição segue exclusiva de admin via
   * POST/PATCH). Id inválido → 400 (validação do service, sem eco).
   */
  @Get("provedores/:provedorId/chave")
  async statusChaveProvedor(
    @Req() request: ApiRequest,
    @Param("provedorId") provedorIdBruto: unknown,
  ): Promise<StatusChaveCofre> {
    try {
      const chave = CofreService.chaveProvedorModelo(Number(provedorIdBruto))
      return await this.service.statusChave(projetoDoToken(request), chave)
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /** Gravação admin: cria ou substitui (versao+1). Resposta: só metadados. */
  @Post("segredos")
  @Roles("admin")
  async gravar(
    @Req() request: ApiRequest,
    @Body() corpo: unknown,
  ): Promise<MetadadoSegredo> {
    const { chave, valor } = corpoSegredos(corpo)
    try {
      return await this.service.colocar(projetoDoToken(request), chave, valor)
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /** Rotação admin: `{chave}` re-cifra (rotação de chave); `{chave, valor}` substitui. */
  @Patch("segredos/rotacao")
  @Roles("admin")
  async rotacionar(
    @Req() request: ApiRequest,
    @Body() corpo: unknown,
  ): Promise<MetadadoSegredo> {
    const bruto = (corpo ?? {}) as Record<string, unknown>
    try {
      return await this.service.rotacionar(
        projetoDoToken(request),
        bruto.chave,
        "valor" in bruto ? bruto.valor : undefined,
      )
    } catch (erro) {
      throw paraHttp(erro)
    }
  }
}

/**
 * Extrai `{chave, valor}` do body SEM serializar o body em erro: campos
 * ausentes viram undefined e a validação de tipo/shape é a do service
 * (mensagens estáticas). `valor` nunca aparece em mensagem de erro.
 */
function corpoSegredos(corpo: unknown): { chave: unknown; valor: unknown } {
  if (typeof corpo !== "object" || corpo === null || Array.isArray(corpo)) {
    throw new BadRequestException("Corpo esperado: { chave, valor }")
  }
  const bruto = corpo as Record<string, unknown>
  return { chave: bruto.chave, valor: bruto.valor }
}
