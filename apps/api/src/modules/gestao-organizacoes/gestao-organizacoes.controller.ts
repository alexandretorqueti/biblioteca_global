/**
 * GestaoOrganizacoesController — administração de organizações e
 * colaboradores do gestao-de-tarefas-global (macro #10, subtarefa 1).
 * O service (macro #2, subtarefa 3) concentra as invariantes
 * (REQ-F-016/017, REQ-D-001); este controller apenas traduz a request.
 *
 * Rotas (prefixo /api):
 * - GET  /:slug/admin/organizacoes              lista orgs da sessão + papelDaSessao
 * - POST /:slug/admin/organizacoes              MASTER: cria org + primeiro admin (201)
 * - GET  /:slug/admin/colaboradores             colaboradores da organização da sessão
 * - POST /:slug/admin/colaboradores             cadastro (organizacaoId FORÇADO pela sessão)
 * - PUT  /:slug/admin/colaboradores/:id         edição parcial
 * - PUT  /:slug/admin/colaboradores/:id/usuario vínculo/desvínculo (usuarioId null = desvincular)
 * - GET  /:slug/admin/usuarios-candidatos?q=    busca core.usuarios ativos (id/username/nome/email)
 *
 * Guards: JwtAuthGuard + ProjectScopeGuard (req.scope) +
 * EscopoGestaoOrganizacoesPorSlugGuard (delega ao EscopoOrganizacaoGuard
 * quando o slug da URL é gestao-de-tarefas-global OU a sessão é master —
 * transparente nos demais slugs).
 *
 * Validação slug×sessão:
 * - rotas de colaboradores exigem slug === SLUG_GESTAO_TAREFAS_GLOBAL
 *   (fora disso → 404: a gestão não existe em outro projeto);
 * - bootstrap (POST organizacoes) e listagens master exigem contexto master
 *   (escopo resolvido tipo 'master' ou sessão `biblioteca-global`) COM perfil
 *   admin — não-master → 403;
 * - as demais invariantes (perfil != admin → 409, organizacaoId divergente →
 *   400, fora da organização → 404, vínculo duplicado → 409, usuário
 *   inexistente/inativo → 404/400) são do service e chegam intactas.
 *
 * Registro ANTES do CrudModule no AppModule (lição 2026-11-27): as rotas têm
 * literal `admin` no 2º segmento e 3+ segmentos — não sombreiam
 * `:slug/:resource` do CRUD (ex.: GET :slug/colaboradores?usuarioId=) nem as
 * rotas dos módulos fluxo/visoes/notificações, registrados antes deste.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
  Query,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import { CurrentProject } from "../../common/decorators/current.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import {
  SemColaboradorAtivoError,
  SLUG_MASTER_PLATAFORMA,
  type ContextoEscopoOrganizacao,
  type RequisicaoComEscopoOrganizacao,
} from "../../../../../projects/gestao-de-tarefas-global/src/tenancy/tipos"
import { SLUG_GESTAO_TAREFAS_GLOBAL } from "../crud/escopo/gestao-tarefas-global.escopo"
import { EscopoGestaoOrganizacoesPorSlugGuard } from "./escopo-gestao-organizacoes-por-slug.guard"
import {
  criarOrganizacaoSchema,
  vincularUsuarioSchema,
} from "./dto/gestao-organizacoes.schemas"
import { GestãoOrganizacoesService } from "./gestao-organizacoes.service"

@Controller()
@UseGuards(JwtAuthGuard, ProjectScopeGuard, EscopoGestaoOrganizacoesPorSlugGuard)
export class GestaoOrganizacoesController {
  // @Inject explícito: DI funcional sem emitDecoratorMetadata (tsx/esbuild).
  constructor(
    @Inject(GestãoOrganizacoesService)
    private readonly service: GestãoOrganizacoesService,
  ) {}

  // ==========================================================================
  // Organizações
  // ==========================================================================

  /** Master lista todas; admin da organização recebe apenas a própria. */
  @Get(":slug/admin/organizacoes")
  async listarOrganizacoes(
    @CurrentProject() projeto: ProjetoResumo,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    const contexto = this.exigirContexto(req)
    if (contexto.tipo === "master") this.exigirMaster(projeto)
    return this.service.listarOrganizacoes(contexto)
  }

  /**
   * BOOTSTRAP (master): cria organização + designa o primeiro admin
   * (colaborativo ativo vinculado por usuarioId + perfil admin no pivot
   * projetos_usuarios). Colaborador (mesmo admin da organização) → 403.
   */
  @Post(":slug/admin/organizacoes")
  async criarOrganizacao(
    @CurrentProject() projeto: ProjetoResumo,
    @Body() body: unknown,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    this.exigirContexto(req)
    this.exigirMaster(projeto)
    const parsed = criarOrganizacaoSchema.safeParse(body)
    if (!parsed.success) throw this.erroCorpo(parsed.error.issues)
    return this.service.criarOrganizacaoComAdmin(parsed.data)
  }

  // ==========================================================================
  // Colaboradores (só no slug do projeto — organização sempre é a da sessão)
  // ==========================================================================

  @Get(":slug/admin/colaboradores")
  async listarColaboradores(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    this.exigirSlugDoProjeto(slug)
    const contexto = this.exigirContexto(req)
    return this.sobreErroDeColaborador(() =>
      this.service.listarColaboradoresAdmin(contexto),
    )
  }

  @Post(":slug/admin/colaboradores")
  async criarColaborador(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Body() body: unknown,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    this.exigirSlugDoProjeto(slug)
    const contexto = this.exigirContexto(req)
    const corpo = this.corpoObjeto(body)
    return this.sobreErroDeColaborador(() =>
      this.service.criarColaborador(contexto, corpo),
    )
  }

  @Put(":slug/admin/colaboradores/:id")
  async atualizarColaborador(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Param("id", ParseIntPipe) id: number,
    @Body() body: unknown,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    this.exigirSlugDoProjeto(slug)
    const contexto = this.exigirContexto(req)
    const corpo = this.corpoObjeto(body)
    return this.sobreErroDeColaborador(() =>
      this.service.atualizarColaborador(contexto, id, corpo),
    )
  }

  /** PUT vínculo: usuarioId numérico vincula; null desvincula (registro preservado). */
  @Put(":slug/admin/colaboradores/:id/usuario")
  async vincularUsuario(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Param("id", ParseIntPipe) id: number,
    @Body() body: unknown,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    this.exigirSlugDoProjeto(slug)
    const contexto = this.exigirContexto(req)
    const parsed = vincularUsuarioSchema.safeParse(body)
    if (!parsed.success) throw this.erroCorpo(parsed.error.issues)
    return this.sobreErroDeColaborador(() =>
      this.service.vincularUsuario(contexto, id, parsed.data.usuarioId),
    )
  }

  // ==========================================================================
  // Candidatos ao vínculo (core.usuarios — somente campos não sensíveis)
  // ==========================================================================

  /**
   * GET :slug/admin/usuarios-candidatos?q= — disponível para o master
   * (bootstrap do primeiro admin, chamado em /api/biblioteca-global/...) e
   * para o admin da organização (edição de colaborador). Demais perfis →
   * 409/403 conforme a sessão.
   */
  @Get(":slug/admin/usuarios-candidatos")
  async usuariosCandidatos(
    @CurrentProject() projeto: ProjetoResumo,
    @Query() query: unknown,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    const contexto = this.exigirContexto(req)
    if (contexto.tipo === "master") {
      this.exigirMaster(projeto)
    } else if (contexto.perfil !== "admin") {
      throw new ConflictException(
        "Gestão de colaboradores é exclusiva do perfil admin da organização.",
      )
    }
    return this.service.buscarUsuariosVinculaveis(this.textoDoQuery(query, "q"))
  }

  // ==========================================================================
  // Internos
  // ==========================================================================

  /** Contexto do guard ausente (guard transparente) → sessão não habilitada. */
  private exigirContexto(
    req: RequisicaoComEscopoOrganizacao,
  ): ContextoEscopoOrganizacao {
    if (!req.escopoOrganizacao) {
      throw new ForbiddenException(
        "Contexto de organização não resolvido — sessão inválida para a gestão de organizações.",
      )
    }
    return req.escopoOrganizacao
  }

  /** Fronteira MASTER (header do service): sessão biblioteca-global + perfil admin. */
  private exigirMaster(projeto: ProjetoResumo): void {
    if (projeto.slug !== SLUG_MASTER_PLATAFORMA || projeto.perfil !== "admin") {
      throw new ForbiddenException(
        "Operação exclusiva do master da plataforma (sessão biblioteca-global com perfil admin).",
      )
    }
  }

  /** Rotas de colaboradores só existem no projeto gestao-de-tarefas-global. */
  private exigirSlugDoProjeto(slug: string): void {
    if (slug !== SLUG_GESTAO_TAREFAS_GLOBAL) {
      throw new NotFoundException(
        "A gestão de colaboradores existe apenas no projeto gestao-de-tarefas-global.",
      )
    }
  }

  /**
   * `SemColaboradorAtivoError` do service (master em rota de colaborador —
   * exigirContextoColaborador) → 403, mesmo padrão dos services de
   * visões/fluxo. Demais exceções (400/404/409) passam intactas.
   */
  private async sobreErroDeColaborador<T>(executar: () => Promise<T>): Promise<T> {
    try {
      return await executar()
    } catch (erro) {
      if (erro instanceof SemColaboradorAtivoError) {
        throw new ForbiddenException(erro.message)
      }
      throw erro
    }
  }

  /** Body precisa ser objeto JSON (o service valida os campos). */
  private corpoObjeto(body: unknown): Record<string, unknown> {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new BadRequestException({
        message: "Corpo da requisição inválido",
        details: [{ caminho: "", problema: "esperado um objeto JSON" }],
      })
    }
    return body as Record<string, unknown>
  }

  private textoDoQuery(query: unknown, chave: string): string {
    const valor = (query as Record<string, unknown> | undefined)?.[chave]
    if (typeof valor === "string") return valor
    if (Array.isArray(valor)) return typeof valor[0] === "string" ? valor[0] : ""
    return ""
  }

  /** Zod → mensagem clara em `details` (padrão ocorrencias/dto do service). */
  private erroCorpo(issues: Array<{ path: PropertyKey[]; message: string }>) {
    return new BadRequestException({
      message: "Dados inválidos",
      details: issues.map((issue) => ({
        caminho: issue.path.join("."),
        problema: issue.message,
      })),
    })
  }
}
