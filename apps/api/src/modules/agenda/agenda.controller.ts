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
 * ManualPack (subtarefa 2; UC-04/REQ-F-023): `POST /api/agenda/manualpack/
 * :publicacaoId` gera/valida o pack da publicação (rev diferente da aprovada
 * → 409 com motivo) e `GET /api/agenda/manualpack/:publicacaoId/download`
 * serve o pack mais recente da rev, autenticado pelos MESMOS guards.
 *
 * Marcar-publicado (subtarefa 4; UC-04/FR-05.4/FR-05.5):
 * `POST /api/agenda/marcar-publicado` {publicacaoId, urlPublicada} grava a
 * URL e percorre a aresta do publicador (peça `agendada → publicando →
 * publicada` na mesma transação, via interna do FluxoService — a barreira v1
 * do kanban não passa por aqui). URL não-http(s) → 400; recusas de estado
 * (publicação não-marcável/imutável, peça não-agendada, rev ultrapassada,
 * corrida) → 409 com motivo, zero escrita.
 *
 * Erros de domínio do serviço viram HTTP: entidade inexistente → 404; canal
 * sem janela e sem data explícita → 400; peça não-aprovada, data no passado,
 * publicação não-agendada e corrida de estado → 409 com `motivo` legível no
 * corpo — nenhuma escrita ocorre nesses casos (a validação precede a
 * transação em `AgendaService`).
 *
 * Fora daqui: notificação in-app (st3), worker de publicação automática e
 * OAuth YouTube (t13), endpoint público do shortlink/cliques (st5),
 * métricas (t9).
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpException,
  NotFoundException,
  Param,
  Post,
  Res,
  UseGuards,
} from "@nestjs/common"
import type { Response } from "express"
import { pipeline } from "node:stream/promises"
import { ObjetoNaoEncontradoError } from "@biblioteca-global/storage"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { CurrentProject, CurrentUser } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ChaveApiKeyNegadaGuard } from "../../common/guards/chave-api-key-negada.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import {
  AgendaService,
  ErroAgendaNaoEncontrado,
  ErroAgendaRecusada,
  ErroAgendaSemJanela,
} from "./agenda.service"
import { PackService } from "./pack.service"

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

interface BodyMarcarPublicado {
  publicacaoId?: unknown
  urlPublicada?: unknown
}

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** `:publicacaoId` da rota do ManualPack. */
function idDeParam(bruto: string, campo: string): number {
  return inteiroPositivo(bruto, campo)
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

/**
 * URL pública da peça (marcar-publicado, st4): string não-vazia parseável por
 * `new URL` com protocolo http/https — senão 400. Server-side (função, não
 * confiança): é a URL que vira registro canônico do UC-04, então o esquema
 * importa (link relativo, `javascript:` e FTP não entram).
 */
function urlPublicadaValida(valor: unknown): string {
  if (typeof valor !== "string" || !valor.trim()) {
    throw new BadRequestException("urlPublicada é obrigatória (URL http(s) da publicação)")
  }
  const bruta = valor.trim()
  let parseada: URL
  try {
    parseada = new URL(bruta)
  } catch {
    throw new BadRequestException(
      `urlPublicada não é uma URL válida: "${bruta}" (include o esquema http:// ou https://)`,
    )
  }
  if (parseada.protocol !== "http:" && parseada.protocol !== "https:") {
    throw new BadRequestException(
      `urlPublicada precisa ser http(s) — protocolo recebido: "${parseada.protocol}"`,
    )
  }
  return bruta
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

/** Erros do storage (download do pack) → HTTP, sem mascarar falha de infra. */
function erroStorageParaHttp(erro: unknown): HttpException | null {
  if (erro instanceof ObjetoNaoEncontradoError) {
    return new NotFoundException({ message: erro.message, codigo: "nao_encontrado" })
  }
  return null
}

@Controller("agenda")
// ChaveApiKeyNegadaGuard ANTES do JWT (macro #11, subtarefa 2 — UC-10):
// agendamento/publicação são humanos; requisição com header x-api-key recebe
// 403 antes de qualquer validação de sessão. Sem o header, fluxo JWT normal
// (a rota pública GET /api/p/:code do shortlink.controller não passa aqui).
@UseGuards(ChaveApiKeyNegadaGuard, JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class AgendaController {
  constructor(
    private readonly service: AgendaService,
    private readonly pack: PackService,
  ) {}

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

  /**
   * UC-04/st4: grava a URL da publicação manual e fecha o ciclo
   * (peça `agendada → publicando → publicada` numa transação, publicação
   * `→ publicada` com url_publicada na sequência). Publicada é imutável →
   * 409 em qualquer tentativa posterior; shortlink/short_code não mudam.
   */
  @Post("marcar-publicado")
  async marcarPublicado(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyMarcarPublicado,
  ) {
    const publicacaoId = inteiroPositivo(body?.publicacaoId, "publicacaoId")
    const urlPublicada = urlPublicadaValida(body?.urlPublicada)
    try {
      return await this.service.marcarPublicado({
        projetoId: projeto.id,
        publicacaoId,
        urlPublicada,
        ator: atorDaSessao(usuario) ?? null,
      })
    } catch (erro) {
      const http = erroAgendaParaHttp(erro)
      if (http) throw http
      throw erro
    }
  }

  /**
   * UC-04/REQ-F-023: gera/valida o ManualPack da publicação. Rev diferente
   * da aprovada na linhagem → 409 com motivo; pack nunca sobrescreve — a
   * gravação usa chave derivada com sufixo de geração.
   */
  @Post("manualpack/:publicacaoId")
  async manualpack(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("publicacaoId") publicacaoIdBruta: string,
  ) {
    const publicacaoId = idDeParam(publicacaoIdBruta, "publicacaoId")
    try {
      return await this.pack.gerarPack({ projetoId: projeto.id, publicacaoId })
    } catch (erro) {
      const http = erroAgendaParaHttp(erro) ?? erroStorageParaHttp(erro)
      if (http) throw http
      throw erro
    }
  }

  /**
   * Download autenticado do pack da publicação (mesma tríplice de guards).
   * Serve o stream do storage com content-type/disposition; publicação ou
   * pack inexistentes → 404 (sem regerar nada aqui).
   */
  @Get("manualpack/:publicacaoId/download")
  async manualpackDownload(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("publicacaoId") publicacaoIdBruta: string,
    @Res() res: Response,
  ): Promise<void> {
    const publicacaoId = idDeParam(publicacaoIdBruta, "publicacaoId")
    let pack: Awaited<ReturnType<PackService["resolverDownload"]>>
    try {
      pack = await this.pack.resolverDownload({ projetoId: projeto.id, publicacaoId })
    } catch (erro) {
      const http = erroAgendaParaHttp(erro) ?? erroStorageParaHttp(erro)
      if (http) {
        res.status(http.getStatus()).json(http.getResponse())
        return
      }
      throw erro
    }
    res.setHeader("Content-Type", "application/zip")
    res.setHeader("Content-Disposition", `attachment; filename="${pack.nomeArquivo}"`)
    res.setHeader("Content-Length", String(pack.meta.byteSize))
    try {
      await pipeline(pack.stream, res)
    } catch (erro) {
      if (!res.headersSent) {
        res.status(500).json({ message: "falha ao servir o ManualPack" })
        return
      }
      res.destroy()
      throw erro
    }
  }
}
