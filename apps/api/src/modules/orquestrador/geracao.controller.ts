/**
 * Fachada HTTP de geração (macro #11, subtarefa 8) — entrada única do motor:
 * `POST /geracao/solicitar` (UC-01/UC-02), `POST /geracao/revisao` (recusa →
 * rev+1) e `GET /geracao/status?briefId=` (status consolidado jobs+peça+custo
 * para o kanban da t5 consumir depois). Sem UI aqui; admin-only.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo } from "@biblioteca-global/shared"

import { CurrentProject } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { GeracaoService } from "./geracao.service"
import { TELAS_MAXIMAS, TELAS_MINIMAS } from "./pipelines/carrossel"

interface BodySolicitar {
  briefId?: unknown
  prompt?: unknown
  totalTelas?: unknown
  agenteId?: unknown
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

@Controller("geracao")
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class GeracaoController {
  constructor(private readonly service: GeracaoService) {}

  /** UC de solicitação: valida brief aprovado e enfileira a cadeia do formato. */
  @Post("solicitar")
  async solicitar(
    @CurrentProject() projeto: ProjetoResumo,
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
    try {
      return await this.service.solicitarGeracao({
        projetoId: projeto.id,
        briefId,
        prompt: textoOpcional(body?.prompt, "prompt"),
        totalTelas,
        agenteId:
          body?.agenteId == null ? null : inteiroPositivo(body.agenteId, "agenteId"),
      })
    } catch (erro) {
      throw new BadRequestException(erro instanceof Error ? erro.message : String(erro))
    }
  }

  /** Recusa → rev+1: nova peça derivada; a anterior nunca é sobrescrita. */
  @Post("revisao")
  async revisao(
    @CurrentProject() projeto: ProjetoResumo,
    @Body() body: BodyRevisao,
  ) {
    const briefId = inteiroPositivo(body?.briefId, "briefId")
    const pecaOrigemId = inteiroPositivo(body?.pecaOrigemId, "pecaOrigemId")
    const totalTelas =
      body?.totalTelas == null ? undefined : inteiroPositivo(body.totalTelas, "totalTelas")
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
      })
    } catch (erro) {
      throw new BadRequestException(erro instanceof Error ? erro.message : String(erro))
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
}
