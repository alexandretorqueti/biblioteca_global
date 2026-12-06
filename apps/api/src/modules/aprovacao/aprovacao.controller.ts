/**
 * Fachada HTTP do gate humano (macro #11, subtarefa 6 — UC-03; REQ-F-016 a
 * REQ-F-019). Rotas estáticas sob `aprovacao` — registradas ANTES do
 * CrudModule no app.module (lição do stack Express: `:slug/:resource`
 * sombreia o que vier depois).
 *
 * - `POST /api/aprovacao/aprovar` {pecasIds:[...]} — aprovação unitária ou
 *   em lote (1 clique, N peças, N logs); lote com peça inválida ⇒ 409 com as
 *   inválidas listadas e NENHUMA escrita (all-or-nothing).
 * - `POST /api/aprovacao/recusar` {pecaId, comentario} — comentário
 *   obrigatório (ausente/vazio/só-espaços ⇒ 400 sem efeito colateral);
 *   recusa válida ⇒ derivada rev+1 com feedback, original `cancelado`, job
 *   de regeneração enfileirado, auditoria `peca_recusada`.
 * - `POST /api/aprovacao/auto-publish` {pecaId, ativo} — ADMIN-ONLY
 *   (REQ-F-019; dupla confirmação é da UI: o booleano estrito aqui é a
 *   segunda barreira). Toda alteração gera `auto_publish_alterado`.
 *
 * Perfis: aprovar/recusar = admin|gerente (quem opera o kanban);
 * auto-publish = admin somente. Autoria da auditoria vem da SESSÃO
 * (usuario.nome/username/email — nunca do body).
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  NotFoundException,
  Post,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { CurrentProject, CurrentUser } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ChaveApiKeyNegadaGuard } from "../../common/guards/chave-api-key-negada.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import {
  ErroComentarioObrigatorio,
  ErroEstadoIncompativel,
  ErroLoteInvalido,
  ErroPecaNaoEncontrada,
  AprovacaoService,
} from "./aprovacao.service"

interface BodyAprovar {
  pecasIds?: unknown
}

interface BodyRecusar {
  pecaId?: unknown
  comentario?: unknown
}

interface BodyAutoPublish {
  pecaId?: unknown
  ativo?: unknown
}

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** Lista de ids do lote: array não-vazio de inteiros positivos (dedup no service). */
function idsDoLote(valor: unknown, campo: string): number[] {
  if (!Array.isArray(valor) || valor.length === 0) {
    throw new BadRequestException(`${campo} deve ser uma lista não-vazia de ids`)
  }
  return valor.map((v, i) => inteiroPositivo(v, `${campo}[${String(i)}]`))
}

/** Comentário da recusa: string não-vazia (só-espaços conta como vazio). */
function comentarioObrigatorio(valor: unknown): string {
  if (typeof valor !== "string" || valor.trim().length === 0) {
    throw new ErroComentarioObrigatorio()
  }
  return valor.trim()
}

/** Booleano estrito (auto-publish): nada de "true"/1/yes — JSON de verdade. */
function booleanoObrigatorio(valor: unknown, campo: string): boolean {
  if (typeof valor !== "boolean") {
    throw new BadRequestException(`${campo} deve ser boolean`)
  }
  return valor
}

/** Ator da sessão para auditoria (mesma fonte textual de geracao.controller). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string {
  if (!usuario) return "usuario:desconhecido"
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

@Controller("aprovacao")
// ChaveApiKeyNegadaGuard ANTES do JWT (macro #11, subtarefa 2 — UC-10):
// aprovação é gate humano; requisição com header x-api-key recebe 403 antes
// de qualquer validação de sessão. Sem o header, fluxo JWT inalterado.
@UseGuards(ChaveApiKeyNegadaGuard, JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin", "gerente")
export class AprovacaoController {
  constructor(private readonly service: AprovacaoService) {}

  /** UC-03: aprovação unitária ou em lote — N peças, N INSERTs em audit_log. */
  @Post("aprovar")
  async aprovar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyAprovar,
  ) {
    const pecasIds = idsDoLote(body?.pecasIds, "pecasIds")
    try {
      return await this.service.aprovarLote({
        projetoId: projeto.id,
        pecaIds: pecasIds,
        ator: atorDaSessao(usuario),
      })
    } catch (erro) {
      if (erro instanceof ErroLoteInvalido) {
        // 409 com as peças inválidas (id + estado real) — nada foi escrito.
        throw new ConflictException({
          message: erro.message,
          details: { invalidas: erro.invalidas },
        })
      }
      throw erro
    }
  }

  /** Recusa: comentário obrigatório → derivada rev+1 instruída + job. */
  @Post("recusar")
  async recusar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyRecusar,
  ) {
    const pecaId = inteiroPositivo(body?.pecaId, "pecaId")
    let comentario: string
    try {
      comentario = comentarioObrigatorio(body?.comentario)
    } catch (erro) {
      if (erro instanceof ErroComentarioObrigatorio) {
        // 400 ANTES de qualquer escrita (validação de entrada).
        throw new BadRequestException(erro.message)
      }
      throw erro
    }
    try {
      return await this.service.recusar({
        projetoId: projeto.id,
        pecaId,
        comentario,
        ator: atorDaSessao(usuario),
      })
    } catch (erro) {
      if (erro instanceof ErroPecaNaoEncontrada) {
        throw new NotFoundException(erro.message)
      }
      if (erro instanceof ErroEstadoIncompativel) {
        throw new ConflictException({
          message: erro.message,
          details: { pecaId: erro.pecaId, status: erro.status },
        })
      }
      if (erro instanceof ErroComentarioObrigatorio) {
        // Defesa em profundidade: vazio jamais gerou efeito — 400.
        throw new BadRequestException(erro.message)
      }
      throw erro
    }
  }

  /** REQ-F-019: ligar/desligar auto-publish — admin-only, sempre auditado. */
  @Post("auto-publish")
  @Roles("admin")
  async autoPublish(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyAutoPublish,
  ) {
    const pecaId = inteiroPositivo(body?.pecaId, "pecaId")
    const ativo = booleanoObrigatorio(body?.ativo, "ativo")
    try {
      return await this.service.alterarAutoPublish({
        projetoId: projeto.id,
        pecaId,
        ativo,
        ator: atorDaSessao(usuario),
      })
    } catch (erro) {
      if (erro instanceof ErroPecaNaoEncontrada) {
        throw new NotFoundException(erro.message)
      }
      throw erro
    }
  }
}
