/**
 * FluxoController — transições de estado server-side auditadas (macro #11,
 * "Painel de produção", subtarefa 2).
 *
 * `POST /fluxo/peca/transicao` {pecaId, para, motivo?} e
 * `POST /fluxo/brief/status` {briefId, para} — os ÚNICOS caminhos HTTP para
 * mexer `pecas.status`/`briefs.status` pelo painel (a escrita do
 * orquestrador segue pelo pipeline próprio). Tríade de guards idêntica à de
 * `GeracaoController` (JwtAuthGuard + ProjectScopeGuard + RolesGuard,
 * `@Roles("admin")`) e ator da sessão no mesmo padrão textual.
 *
 * Recusa de peça NÃO passa daqui: continua exclusiva de
 * `POST /geracao/revisao` (rev+1 com comentário obrigatório, t8). Erros de
 * domínio do serviço viram HTTP: inexistente → 404; transição recusada
 * (máquina §10/FR-01.4, barreira v1 do publicador, corrida de estado) → 409
 * com `motivo` legível no corpo — nenhuma escrita ocorre nesses casos
 * (validação precede a transação em `FluxoService`).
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
  ErroFluxoNaoEncontrado,
  ErroTransicaoRecusada,
  FluxoService,
} from "./fluxo.service"

interface BodyTransicaoPeca {
  pecaId?: unknown
  para?: unknown
  motivo?: unknown
}

interface BodyStatusBrief {
  briefId?: unknown
  para?: unknown
}

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

function textoObrigatorio(valor: unknown, campo: string): string {
  if (typeof valor !== "string" || valor.trim().length === 0) {
    throw new BadRequestException(`${campo} deve ser string não vazia`)
  }
  return valor.trim()
}

function textoOpcional(valor: unknown, campo: string): string | undefined {
  if (valor == null) return undefined
  if (typeof valor !== "string") throw new BadRequestException(`${campo} deve ser string`)
  const t = valor.trim()
  return t.length > 0 ? t : undefined
}

/** Ator da sessão para auditoria (mesma fonte textual dos demais módulos). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string | undefined {
  if (!usuario) return undefined
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return (
    nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
  )
}

/** Projeção HTTP dos erros de domínio — 404 existe; o resto é 409. */
function erroFluxoParaHttp(erro: unknown): HttpException | null {
  if (erro instanceof ErroFluxoNaoEncontrado) {
    return new NotFoundException({
      message: erro.message,
      codigo: "nao_encontrado",
    })
  }
  if (erro instanceof ErroTransicaoRecusada) {
    const corpo = {
      message: erro.motivo,
      codigo: erro.codigo,
      details: { codigo: erro.codigo, de: erro.de, para: erro.para, motivo: erro.motivo },
    }
    return new ConflictException(corpo)
  }
  // Infra (ex.: INSERT que estourou a transação) NÃO é erro do usuário nem
  // recusa de máquina: propaga para o filtro global como 500 sem mascarar.
  return null
}

@Controller("fluxo")
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class FluxoController {
  constructor(private readonly service: FluxoService) {}

  /** Kanban §10: move a peça para `para` se a aresta vale — auditado. */
  @Post("peca/transicao")
  async transicaoPeca(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyTransicaoPeca,
  ) {
    const pecaId = inteiroPositivo(body?.pecaId, "pecaId")
    const para = textoObrigatorio(body?.para, "para")
    const motivo = textoOpcional(body?.motivo, "motivo")
    try {
      return await this.service.transicionarPeca({
        projetoId: projeto.id,
        pecaId,
        para,
        motivo: motivo ?? null,
        ator: atorDaSessao(usuario) ?? null,
      })
    } catch (erro) {
      const http = erroFluxoParaHttp(erro)
      if (http) throw http
      throw erro
    }
  }

  /** Cadeia FR-01.4 do brief: rascunho → aprovado_geracao → ... — auditado. */
  @Post("brief/status")
  async statusBrief(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyStatusBrief,
  ) {
    const briefId = inteiroPositivo(body?.briefId, "briefId")
    const para = textoObrigatorio(body?.para, "para")
    try {
      return await this.service.transicionarBrief({
        projetoId: projeto.id,
        briefId,
        para,
        ator: atorDaSessao(usuario) ?? null,
      })
    } catch (erro) {
      const http = erroFluxoParaHttp(erro)
      if (http) throw http
      throw erro
    }
  }
}
