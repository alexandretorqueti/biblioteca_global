/**
 * Fachada HTTP de geração (macro #11, subtarefa 8) — entrada única do motor:
 * `POST /geracao/solicitar` (UC-01/UC-02), `POST /geracao/revisao` (recusa →
 * rev+1) e `GET /geracao/status?briefId=` (status consolidado jobs+peça+custo
 * para o kanban da t5 consumir depois). Sem UI aqui; admin-only.
 *
 * Subtarefa 5 (guard-rails UC-09): `confirmarEstouro` no body de solicitar/
 * revisao (modal de estouro sem tela de config), bloqueios de guard-rail
 * transportados no corpo de erro padronizado (`details.codigo` + valores da
 * semana) e `GET /geracao/orcamento` — situação da semana ISO corrente na
 * MESMA fonte das decisões do gancho (SUM de custo_real).
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpException,
  Post,
  Query,
  UnprocessableEntityException,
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
  ErroPreGeracaoGuardrail,
  type DetalhesBloqueioFaceless,
  type DetalhesBloqueioOrcamento,
  type MotivoBloqueioGuardrail,
} from "../guardrails/ganchos"
import { GeracaoService } from "./geracao.service"
import { TELAS_MAXIMAS, TELAS_MINIMAS } from "./pipelines/carrossel"

interface BodySolicitar {
  briefId?: unknown
  prompt?: unknown
  totalTelas?: unknown
  agenteId?: unknown
  /** UC-09 (t5): confirmação explícita do estouro pelo Admin (booleano puro). */
  confirmarEstouro?: unknown
}

interface BodyRevisao extends BodySolicitar {
  pecaOrigemId?: unknown
  comentario?: unknown
}

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

function textoOpcional(valor: unknown, campo: string): string | undefined {
  if (valor == null) return undefined
  if (typeof valor !== "string") throw new BadRequestException(`${campo} deve ser string`)
  const t = valor.trim()
  return t.length > 0 ? t : undefined
}

/**
 * Booleano estrito (UC-09): nada de "true"/1/yes — o modal envia JSON de
 * verdade, e uma confirmação ambígua nunca libera gasto. Ausente = false.
 */
function booleanoOpcional(valor: unknown, campo: string): boolean {
  if (valor == null) return false
  if (typeof valor !== "boolean") {
    throw new BadRequestException(`${campo} deve ser boolean`)
  }
  return valor
}

/** Código estável por motivo — o front distingue alerta/estouro/esgotado. */
const CODIGO_BLOQUEIO: Record<MotivoBloqueioGuardrail, string> = {
  faceless: "faceless_termo",
  orcamento_estouro: "orcamento_estouro",
  orcamento_esgotado: "orcamento_esgotado",
}

/**
 * Bloqueio de guard-rail → HttpException com corpo padronizado do app
 * (`{ message, details }` — o ApiExceptionFilter projeta `details` na
 * ApiError). `details.codigo` + valores da semana reproduzem o modal UC-09
 * sem parsear mensagem. Estouro/esgotado → 409 (conflito de estado: a
 * repetição com confirmação resolve); faceless → 422 (conteúdo vetado).
 *
 * Os pipelines de t3 embrulham a recusa do gancho em `ErroPreGeracaoArte`
 * (cause = `ErroPreGeracaoGuardrail`) — o mapeador destrava a cadeia de
 * causas SEM alterar o contrato de erro do pipeline.
 */
function guardrailDoErro(erro: unknown): ErroPreGeracaoGuardrail | null {
  let atual: unknown = erro
  for (let profundidade = 0; profundidade < 8 && atual instanceof Error; profundidade++) {
    if (atual instanceof ErroPreGeracaoGuardrail) return atual
    atual = (atual as { cause?: unknown }).cause
  }
  return null
}

function erroDeBloqueioParaHttp(erro: unknown): HttpException | null {
  const bloqueio = guardrailDoErro(erro)
  if (!bloqueio) return null
  const codigo = CODIGO_BLOQUEIO[bloqueio.motivo]
  const detalhes =
    bloqueio.motivo === "faceless"
      ? (bloqueio.detalhes as DetalhesBloqueioFaceless)
      : (bloqueio.detalhes as DetalhesBloqueioOrcamento)
  const corpo = {
    message: bloqueio.message,
    codigo,
    // `detalhes` já carrega `motivo` + todos os valores da semana (t3).
    details: { codigo, ...detalhes },
  }
  return bloqueio.motivo === "faceless"
    ? new UnprocessableEntityException(corpo)
    : new ConflictException(corpo)
}

/** Ator da sessão para auditoria (mesma fonte textual dos demais módulos). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string | undefined {
  if (!usuario) return undefined
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return (
    nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
  )
}

@Controller("geracao")
// ChaveApiKeyNegadaGuard ANTES do JWT (macro #11, subtarefa 2 — UC-10): quem
// se apresenta com credencial de agente (header x-api-key) recebe 403 aqui —
// gatilho de geração é humano; sem o header, o guard é nulo e o fluxo JWT
// segue inalterado.
@UseGuards(ChaveApiKeyNegadaGuard, JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class GeracaoController {
  constructor(private readonly service: GeracaoService) {}

  /** UC de solicitação: valida brief aprovado e enfileira a cadeia do formato. */
  @Post("solicitar")
  async solicitar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodySolicitar,
  ) {
    const briefId = inteiroPositivo(body?.briefId, "briefId")
    const totalTelas =
      body?.totalTelas == null ? undefined : inteiroPositivo(body.totalTelas, "totalTelas")
    if (
      totalTelas !== undefined &&
      (totalTelas < TELAS_MINIMAS || totalTelas > TELAS_MAXIMAS)
    ) {
      throw new BadRequestException(
        `totalTelas deve estar entre ${TELAS_MINIMAS} e ${TELAS_MAXIMAS}`,
      )
    }
    const confirmarEstouro = booleanoOpcional(body?.confirmarEstouro, "confirmarEstouro")
    try {
      return await this.service.solicitarGeracao({
        projetoId: projeto.id,
        briefId,
        prompt: textoOpcional(body?.prompt, "prompt"),
        totalTelas,
        agenteId:
          body?.agenteId == null ? null : inteiroPositivo(body.agenteId, "agenteId"),
        confirmarEstouro,
        confirmarEstouroAtor: atorDaSessao(usuario),
      })
    } catch (erro) {
      throw erroDeBloqueioParaHttp(erro) ?? new BadRequestException(erro instanceof Error ? erro.message : String(erro))
    }
  }

  /** Recusa → rev+1: nova peça derivada; a anterior nunca é sobrescrita. */
  @Post("revisao")
  async revisao(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyRevisao,
  ) {
    const briefId = inteiroPositivo(body?.briefId, "briefId")
    const pecaOrigemId = inteiroPositivo(body?.pecaOrigemId, "pecaOrigemId")
    const totalTelas =
      body?.totalTelas == null ? undefined : inteiroPositivo(body.totalTelas, "totalTelas")
    const confirmarEstouro = booleanoOpcional(body?.confirmarEstouro, "confirmarEstouro")
    try {
      return await this.service.solicitarNovaRevisao({
        projetoId: projeto.id,
        briefId,
        pecaOrigemId,
        comentario: textoOpcional(body?.comentario, "comentario"),
        prompt: textoOpcional(body?.prompt, "prompt"),
        totalTelas,
        agenteId:
          body?.agenteId == null ? null : inteiroPositivo(body.agenteId, "agenteId"),
        confirmarEstouro,
        confirmarEstouroAtor: atorDaSessao(usuario),
      })
    } catch (erro) {
      throw erroDeBloqueioParaHttp(erro) ?? new BadRequestException(erro instanceof Error ? erro.message : String(erro))
    }
  }

  /** Status consolidado (jobs + peças + custo acumulado) por brief. */
  @Get("status")
  async status(
    @CurrentProject() projeto: ProjetoResumo,
    @Query("briefId") briefIdRaw: string,
  ) {
    const briefId = inteiroPositivo(briefIdRaw, "briefId")
    return this.service.statusConsolidado({ projetoId: projeto.id, briefId })
  }

  /**
   * UC-09 (t5): situação do orçamento da semana ISO corrente (limite, gasto,
   * percentual, alerta80, estouroPrevisto, esgotado, semanaIso) — a UI monta
   * o modal de confirmação a partir daqui; mesma fonte das decisões do
   * gancho (`OrcamentoSemanalService`, gasto = SUM custo_real da janela).
   */
  @Get("orcamento")
  async orcamento(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.situacaoOrcamentoAtual(projeto.id)
  }
}
