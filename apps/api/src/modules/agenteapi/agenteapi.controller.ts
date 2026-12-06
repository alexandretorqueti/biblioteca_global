/**
 * AgenteApiController — facade da API de agentes (macro #11, posição 12/14,
 * subtarefa 2 — UC-10/REQ-F-003/REQ-NF-007), sob o prefixo global `api`:
 *
 * - `POST /api/briefs`            (escopo `briefs:criar`) — cria SEMPRE
 *   rascunho; status do payload ignorado com nota; `criado_por=agente:<label>`.
 * - `GET  /api/jobs`              (escopo `jobs:ler`) — listagem leitura,
 *   filtros `?status=&briefId=&limite=`.
 * - `GET  /api/jobs/:id`          (escopo `jobs:ler`) — idem, unitário.
 * - `PATCH /api/jobs/:id`         (escopo `jobs:transicionar`) — só a aresta
 *   `gerando → pronta` da máquina de estados (guard de checklist §11 da peça
 *   vinculada; transição inválida → 409 com motivo).
 * - `GET  /api/artefatos`         (escopo `artefatos:ler`) — listagem do
 *   object storage (`?prefixo=&limite=`); `GET /api/artefatos/stat?chave=`
 *   metadados. Somente leitura: a facade não expõe nenhuma escrita de
 *   storage (upload continua JWT-only na rota `storage/*`).
 *
 * Guarda da classe: `ApiKeyGuard` → `PrincipalProdutorGuard` (401 sem key /
 * key inválida; 403 sem escopo / sem projeto; escopo pinado em
 * `marketingglobal`). Rotas de gatilho de geração, aprovação e publicação
 * NÃO estão aqui e ficam 403 on-key via `ChaveApiKeyNegadaGuard` nos
 * controllers JWT (geracao/aprovacao/agenda).
 *
 * Ordem no app.module: ANTES do HelpDeskModule — o CrudModule (importado
 * por ele) registra `:slug/:resource` e sombrearia `GET /api/jobs/:id`
 * (lição cofre/apikeys/storage).
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo } from "@biblioteca-global/shared"

import { CurrentProject } from "../../common/decorators/current.decorator"
import { ApiKeyGuard } from "./apikey.guard"
import { CurrentApiKey, EscopoApiKey } from "./apikey.decorator"
import { PrincipalProdutorGuard } from "./principal-produtor.guard"
import {
  AgenteApiService,
  ErroBriefInvalido,
  ErroBriefReferenciaInvalida,
  ErroFiltroInvalido,
  ErroJobNaoEncontrado,
  ErroObjetoNaoEncontrado,
  type ResultadoBriefCriado,
  type ResultadoJobPronto,
} from "./agenteapi.service"
import { ErroTransicaoRecusada } from "../fluxo/fluxo.service"
import {
  ESCOPO_ARTEFATOS_LER,
  ESCOPO_BRIEFS_CRIAR,
  ESCOPO_JOBS_LER,
  ESCOPO_JOBS_TRANSICIONAR,
  type JobPublico,
  type PrincipalApiKey,
} from "./agenteapi-tipos"

function inteiroPositivo(bruto: string, campo: string): number {
  const n = Number(bruto)
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** Erros de domínio → HTTP (padrão fluxo.controller: código + motivo). */
function paraHttp(erro: unknown): unknown {
  if (
    erro instanceof ErroBriefInvalido ||
    erro instanceof ErroBriefReferenciaInvalida ||
    erro instanceof ErroFiltroInvalido
  ) {
    return new BadRequestException(erro.message)
  }
  if (erro instanceof ErroJobNaoEncontrado || erro instanceof ErroObjetoNaoEncontrado) {
    return new NotFoundException(erro.message)
  }
  if (erro instanceof ErroTransicaoRecusada) {
    return new ConflictException({
      erro: erro.codigo,
      motivo: erro.motivo,
      de: erro.de,
      para: erro.para,
    })
  }
  return erro
}

@Controller()
@UseGuards(ApiKeyGuard, PrincipalProdutorGuard)
export class AgenteApiController {
  constructor(private readonly service: AgenteApiService) {}

  // ── briefs ───────────────────────────────────────────────────────────────

  @Post("briefs")
  @EscopoApiKey(ESCOPO_BRIEFS_CRIAR)
  async criarBrief(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentApiKey() apiKey: PrincipalApiKey,
    @Body() corpo: unknown,
  ): Promise<ResultadoBriefCriado> {
    try {
      return await this.service.criarBrief({
        projetoId: projeto.id,
        label: apiKey.label,
        corpo,
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  // ── jobs ─────────────────────────────────────────────────────────────────

  @Get("jobs")
  @EscopoApiKey(ESCOPO_JOBS_LER)
  async listarJobs(
    @CurrentProject() projeto: ProjetoResumo,
    @Query("status") status?: string,
    @Query("briefId") briefId?: string,
    @Query("limite") limite?: string,
  ): Promise<JobPublico[]> {
    try {
      return await this.service.listarJobs({ projetoId: projeto.id, status, briefId, limite })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  @Get("jobs/:id")
  @EscopoApiKey(ESCOPO_JOBS_LER)
  async obterJob(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("id") idRaw: string,
  ): Promise<JobPublico> {
    const id = inteiroPositivo(idRaw, "id")
    try {
      return await this.service.obterJob({ projetoId: projeto.id, id })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /**
   * Única escrita de status que a facade expõe. O body é opcional, mas se
   * vier `status` ele precisa ser "pronta"/"pronto" — qualquer outro destino
   * é 409 (a rota não é um PATCH genérico).
   */
  @Patch("jobs/:id")
  @EscopoApiKey(ESCOPO_JOBS_TRANSICIONAR)
  async marcarPronto(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentApiKey() apiKey: PrincipalApiKey,
    @Param("id") idRaw: string,
    @Body() corpo: unknown,
  ): Promise<ResultadoJobPronto> {
    const id = inteiroPositivo(idRaw, "id")
    try {
      return await this.service.marcarJobPronto({
        projetoId: projeto.id,
        jobId: id,
        label: apiKey.label,
        corpo,
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  // ── artefatos (somente leitura) ──────────────────────────────────────────

  @Get("artefatos")
  @EscopoApiKey(ESCOPO_ARTEFATOS_LER)
  async listarArtefatos(
    @Query("prefixo") prefixo?: string,
    @Query("limite") limite?: string,
  ): Promise<unknown> {
    try {
      return await this.service.listarArtefatos({ prefixo, limite })
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  @Get("artefatos/stat")
  @EscopoApiKey(ESCOPO_ARTEFATOS_LER)
  async estatisticasArtefato(@Query("chave") chave?: string): Promise<unknown> {
    try {
      return await this.service.estatisticasArtefato(chave ?? "")
    } catch (erro) {
      throw paraHttp(erro)
    }
  }
}
