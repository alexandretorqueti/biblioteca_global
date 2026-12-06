/**
 * Controller de série programática (UC-06 — subtarefa 4, plano #11).
 *
 * `POST /api/series` — JWT admin/gerente (a série é decisão editorial humana;
 * a face para agentes fica em `/api/agent/v1`, subtarefa 2). Cadeia de guards
 * idêntica à de aprovação: `ChaveApiKeyNegadaGuard` ANTES do JWT — requisição
 * com header `x-api-key` recebe 403 antes de qualquer validação de sessão, e
 * API key nenhuma materializa briefs.
 *
 * Validação de forma do body fica aqui (400 antes de tocar banco/LLM):
 * `temaMestre` texto obrigatório, `nBriefs` inteiro 2..50 (criterio: fora da
 * faixa → 400 e NADA é escrito), `briefOrigemId` inteiro >= 1. O que exige
 * banco (origem inexistente → 404) ou LLM (→ 502) é mapeado do erro de domínio.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  HttpException,
  HttpStatus,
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
  ErroBriefOrigemInexistente,
  ErroLlmIndisponivel,
  ErroLlmVariacoesInsuficientes,
  ErroNForaFaixa,
  SeriesService,
  SerieJaGeradaError,
} from "./series.service"
import { N_BRIEFS_MAXIMO, N_BRIEFS_MINIMO } from "./series-tipos"

const LIMITE_TEMA_MESTRE = 500

/** Inteiro >= 1 aceito como número ou string numérica (mesma regra da agenda). */
function inteiroPositivo(bruto: unknown, campo: string): number {
  const n =
    typeof bruto === "number"
      ? bruto
      : typeof bruto === "string" && bruto.trim() !== ""
        ? Number(bruto)
        : NaN
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

function textoObrigatorio(bruto: unknown, campo: string): string {
  if (typeof bruto !== "string" || !bruto.trim()) {
    throw new BadRequestException(`${campo} é obrigatório (texto não vazio)`)
  }
  const texto = bruto.trim()
  if (texto.length > LIMITE_TEMA_MESTRE) {
    throw new BadRequestException(`${campo} excede ${LIMITE_TEMA_MESTRE} caracteres`)
  }
  return texto
}

/** Domínio → HTTP; 502 = cadeia de geração falhou (config llm/cobrança/parse). */
function paraHttp(erro: unknown): never {
  if (erro instanceof ErroNForaFaixa) throw new BadRequestException(erro.message)
  if (erro instanceof ErroBriefOrigemInexistente) throw new NotFoundException(erro.message)
  if (erro instanceof ErroLlmIndisponivel || erro instanceof ErroLlmVariacoesInsuficientes) {
    throw new HttpException(erro.message, HttpStatus.BAD_GATEWAY)
  }
  if (erro instanceof SerieJaGeradaError) {
    throw new ConflictException({ message: erro.message, details: { codigo: "serie_ja_gerada" } })
  }
  throw erro
}

@Controller("series")
// ChaveApiKeyNegadaGuard ANTES do JWT (mesma lição de geracao/aprovacao/agenda):
// série é gate humano — x-api-key presente = 403 imediato.
@UseGuards(ChaveApiKeyNegadaGuard, JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin", "gerente")
export class SeriesController {
  constructor(private readonly service: SeriesService) {}

  /** UC-06: tema-mestre → N variações via LLM → N briefs rascunho numerados. */
  @Post()
  async criar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: Record<string, unknown>,
  ) {
    const temaMestre = textoObrigatorio(body?.temaMestre, "temaMestre")
    // Shape primeiro: nBriefs fora de 2..50 morre aqui, 400, sem tocar banco/LLM.
    const nBriefs = inteiroPositivo(body?.nBriefs, "nBriefs")
    if (nBriefs < N_BRIEFS_MINIMO || nBriefs > N_BRIEFS_MAXIMO) {
      throw new BadRequestException(
        `nBriefs deve estar entre ${N_BRIEFS_MINIMO} e ${N_BRIEFS_MAXIMO} (recebido: ${nBriefs})`,
      )
    }
    const briefOrigemId = inteiroPositivo(body?.briefOrigemId, "briefOrigemId")
    const ator = atorDaSessao(usuario)

    try {
      const resultado = await this.service.criarVariacoes({
        projetoId: projeto.id,
        ator,
        temaMestre,
        nBriefs,
        briefOrigemId,
      })
      return { ...resultado, temaMestre }
    } catch (erro) {
      return paraHttp(erro) as never
    }
  }
}

/** Ator humano da sessão (mesma forma canônica de aprovação/fluxo). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string {
  if (!usuario) return "usuario:desconhecido"
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}
