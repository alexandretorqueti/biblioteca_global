/**
 * AgendaController — agenda editorial por canal com janela fixa (macro #11,
 * "Agenda editorial", subtarefa 1; UC-04/FR-05.1/FR-05.2/REQ-I-007).
 *
 * `POST /api/agenda/agendar` {pecaId, canalId, agendadoPara?},
 * `POST /api/agenda/reagendar` {publicacaoId, agendadoPara} e
 * `POST /api/agenda/proxima-janela` {canalId} (lote FR-05.2). A tríade de
 * guards é idêntica à de `FluxoController` (JwtAuthGuard + ProjectScopeGuard
 * + RolesGuard, `@Roles("admin")`) e o tenancy vem DO TOKEN (banco do
 * projeto da sessão), nunca do body.
 *
 * Erros de domínio do serviço viram HTTP: entidade inexistente → 404; canal
 * sem janela e sem data explícita → 400; peça não-aprovada, data no passado,
 * publicação não-agendada e corrida de estado → 409 com `motivo` legível no
 * corpo — nenhuma escrita ocorre nesses casos (a validação precede a
 * transação em `AgendaService`).
 *
 * Fora daqui: ZIP/ManualPack, notificação in-app, worker de publicação,
 * OAuth YouTube (t13) e métricas/cliques (t9) — pertencem às subtarefas
 * seguintes da macro.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  HttpException,
  NotFoundException,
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
  AgendaService,
  ErroAgendaNaoEncontrado,
  ErroAgendaRecusada,
  ErroAgendaSemJanela,
} from "./agenda.service"

interface BodyAgendar {
  pecaId?: unknown
  canalId?: unknown
  agendadoPara?: unknown
}

interface BodyReagendar {
  publicacaoId?: unknown
  agendadoPara?: unknown
}

interface BodyProximaJanela {
  canalId?: unknown
}

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** Data ISO 8601 (string) ou epoch-ms (number) → Date; inválida → 400. */
function dataDoBody(valor: unknown, campo: string, obrigatorio: boolean): Date | null {
  if (valor == null || valor === "") {
    if (obrigatorio) {
      throw new BadRequestException(`${campo} é obrigatório (data ISO 8601)`)
    }
    return null
  }
  if (typeof valor !== "string" && typeof valor !== "number") {
    throw new BadRequestException(`${campo} deve ser string ISO 8601 ou epoch em ms`)
  }
  const d = new Date(valor)
  if (Number.isNaN(d.getTime())) {
    throw new BadRequestException(`${campo} deve ser data ISO 8601 válida`)
  }
  return d
}

/** Ator da sessão para auditoria (mesma fonte textual dos demais módulos). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string | undefined {
  if (!usuario) return undefined
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

/** Projeção HTTP dos erros de domínio — 404/400 existem; o resto é 409. */
function erroAgendaParaHttp(erro: unknown): HttpException | null {
  if (erro instanceof ErroAgendaNaoEncontrado) {
    return new NotFoundException({ message: erro.message, codigo: "nao_encontrado" })
  }
  if (erro instanceof ErroAgendaSemJanela) {
    return new BadRequestException({
      message: erro.message,
      codigo: "janela_nao_configurada",
    })
  }
  if (erro instanceof ErroAgendaRecusada) {
    return new ConflictException({
      message: erro.motivo,
      codigo: erro.codigo,
      details: { codigo: erro.codigo, motivo: erro.motivo, ...erro.detalhes },
    })
  }
  // Infra (ex.: pool morto no meio da transação) NÃO é erro do usuário nem
  // recusa de agenda: propaga para o filtro global como 500 sem mascarar.
  return null
}

@Controller("agenda")
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class AgendaController {
  constructor(private readonly service: AgendaService) {}

  /** FR-05.1: só peça aprovada agenda; sem data, vale a janela do canal. */
  @Post("agendar")
  async agendar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyAgendar,
  ) {
    const pecaId = inteiroPositivo(body?.pecaId, "pecaId")
    const canalId = inteiroPositivo(body?.canalId, "canalId")
    const agendadoPara = dataDoBody(body?.agendadoPara, "agendadoPara", false)
    try {
      return await this.service.agendar({
        projetoId: projeto.id,
        pecaId,
        canalId,
        agendadoPara,
        ator: atorDaSessao(usuario) ?? null,
      })
    } catch (erro) {
      const http = erroAgendaParaHttp(erro)
      if (http) throw http
      throw erro
    }
  }

  /** Reagendar publicação `agendada`; a peça permanece `agendada`. */
  @Post("reagendar")
  async reagendar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyReagendar,
  ) {
    const publicacaoId = inteiroPositivo(body?.publicacaoId, "publicacaoId")
    const agendadoPara = dataDoBody(body?.agendadoPara, "agendadoPara", true)!
    try {
      return await this.service.reagendar({
        projetoId: projeto.id,
        publicacaoId,
        agendadoPara,
        ator: atorDaSessao(usuario) ?? null,
      })
    } catch (erro) {
      const http = erroAgendaParaHttp(erro)
      if (http) throw http
      throw erro
    }
  }

  /** FR-05.2: lote — agenda TODAS as aprovadas do canal na próxima janela. */
  @Post("proxima-janela")
  async proximaJanelaLote(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyProximaJanela,
  ) {
    const canalId = inteiroPositivo(body?.canalId, "canalId")
    try {
      return await this.service.agendarProximaJanela({
        projetoId: projeto.id,
        canalId,
        ator: atorDaSessao(usuario) ?? null,
      })
    } catch (erro) {
      const http = erroAgendaParaHttp(erro)
      if (http) throw http
      throw erro
    }
  }
}
