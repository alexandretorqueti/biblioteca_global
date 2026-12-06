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
import {
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from "@nestjs/swagger"
import type { ProjetoResumo } from "@biblioteca-global/shared"

import { CurrentProject } from "../../common/decorators/current.decorator"
import { HEADER_API_KEY } from "../../common/guards/chave-api-key-negada.guard"
import { SCHEME_API_KEY } from "../../openapi"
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
  STATUS_JOB_LEITURA,
  type ResultadoBriefCriado,
  type ResultadoJobPronto,
} from "./agenteapi.service"
import { ErroTransicaoRecusada } from "../fluxo/fluxo.service"
import {
  SCHEMA_ARTEFATO,
  SCHEMA_BRIEF_CRIADO,
  SCHEMA_BRIEF_ENTRADA,
  SCHEMA_ERRO,
  SCHEMA_JOB,
  SCHEMA_JOB_PATCH,
  SCHEMA_JOB_PRONTO,
} from "./agenteapi.openapi"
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

@ApiTags("Agentes (facade API key)")
@ApiSecurity(SCHEME_API_KEY)
@ApiHeader({
  name: HEADER_API_KEY,
  required: true,
  description:
    "API key de serviço com papel Produtor (escopo exigido por rota). " +
    "Sem key → 401; key válida sem escopo → 403. Key nunca aparece em logs/auditoria.",
  schema: { type: "string" },
})
@Controller()
@UseGuards(ApiKeyGuard, PrincipalProdutorGuard)
export class AgenteApiController {
  constructor(private readonly service: AgenteApiService) {}

  // ── briefs ───────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: "Criar brief como rascunho (UC-10)",
    description:
      "Cria brief no projeto pinado da key (marketingglobal). `status` do payload é " +
      "ignorado: o brief nasce `rascunho` com `criado_por = agente:<label>`. A key " +
      "NUNCA dispara geração — enfileirar exige aprovação Admin no painel (JWT). " +
      "Escopo exigido: `briefs:criar`.",
  })
  @ApiBody({ description: "Brief do agente.", schema: SCHEMA_BRIEF_ENTRADA })
  @ApiResponse({ status: 201, description: "Brief criado em rascunho.", schema: SCHEMA_BRIEF_CRIADO })
  @ApiResponse({ status: 400, description: "Payload inválido ou referência inexistente (campanhaId/canalId).", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 401, description: "API key ausente/inválida/revogada.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 403, description: "Key sem escopo `briefs:criar` ou projeto indisponível.", schema: SCHEMA_ERRO })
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

  @ApiOperation({
    summary: "Listar jobs (somente leitura)",
    description:
      "Listagem de jobs do projeto da key, sem campos internos da fila (`logs`, " +
      "lease, idempotency). Escopo exigido: `jobs:ler`.",
  })
  @ApiQuery({ name: "status", required: false, schema: { type: "string", enum: [...STATUS_JOB_LEITURA] } })
  @ApiQuery({ name: "briefId", required: false, schema: { type: "integer" } })
  @ApiQuery({ name: "limite", required: false, schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } })
  @ApiResponse({ status: 200, description: "Jobs públicos.", schema: { type: "array", items: SCHEMA_JOB } })
  @ApiResponse({ status: 400, description: "Filtro inválido (status/limite/briefId).", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 401, description: "API key ausente/inválida/revogada.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 403, description: "Key sem escopo `jobs:ler`.", schema: SCHEMA_ERRO })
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

  @ApiOperation({
    summary: "Obter job por id (somente leitura)",
    description: "Mesma projeção pública da listagem. Escopo exigido: `jobs:ler`.",
  })
  @ApiParam({ name: "id", schema: { type: "integer", minimum: 1 } })
  @ApiResponse({ status: 200, description: "Job público.", schema: SCHEMA_JOB })
  @ApiResponse({ status: 400, description: "id não é inteiro >= 1.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 401, description: "API key ausente/inválida/revogada.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 403, description: "Key sem escopo `jobs:ler`.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 404, description: "Job não existe no projeto da key.", schema: SCHEMA_ERRO })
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
  @ApiOperation({
    summary: "Marcar job gerando → pronta (única escrita da facade)",
    description:
      "Aresta única da máquina de estados exposta a agentes, com guard de checklist " +
      "da peça vinculada (§11 do Manual Global). Não é um PATCH genérico: qualquer " +
      "outro destino de status → 409 com motivo. Escopo exigido: `jobs:transicionar`.",
  })
  @ApiParam({ name: "id", schema: { type: "integer", minimum: 1 } })
  @ApiBody({ description: "Corpo opcional; se vier `status`, apenas \"pronta\"/\"pronto\".", schema: SCHEMA_JOB_PATCH })
  @ApiResponse({ status: 200, description: "Job marcado pronto.", schema: SCHEMA_JOB_PRONTO })
  @ApiResponse({ status: 400, description: "id/corpo inválido.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 401, description: "API key ausente/inválida/revogada.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 403, description: "Key sem escopo `jobs:transicionar`.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 404, description: "Job não existe no projeto da key.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 409, description: "Transição recusada pela máquina de estados (motivo no corpo).", schema: SCHEMA_ERRO })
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

  @ApiOperation({
    summary: "Listar artefatos do storage (somente leitura)",
    description:
      "Objetos publicados do projeto no object storage; a facade não expõe escrita " +
      "de storage (upload continua JWT-only). Escopo exigido: `artefatos:ler`.",
  })
  @ApiQuery({ name: "prefixo", required: false, schema: { type: "string" } })
  @ApiQuery({ name: "limite", required: false, schema: { type: "integer", minimum: 1, maximum: 500, default: 100 } })
  @ApiResponse({ status: 200, description: "Artefatos publicados.", schema: { type: "array", items: SCHEMA_ARTEFATO } })
  @ApiResponse({ status: 400, description: "Filtro inválido (prefixo/limite).", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 401, description: "API key ausente/inválida/revogada.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 403, description: "Key sem escopo `artefatos:ler`.", schema: SCHEMA_ERRO })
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

  @ApiOperation({
    summary: "Metadados de um artefato por chave",
    description: "Stat de um objeto do storage (`?chave=` obrigatória). Escopo exigido: `artefatos:ler`.",
  })
  @ApiQuery({ name: "chave", required: true, schema: { type: "string" } })
  @ApiResponse({ status: 200, description: "Metadados do objeto.", schema: SCHEMA_ARTEFATO })
  @ApiResponse({ status: 400, description: "chave ausente.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 401, description: "API key ausente/inválida/revogada.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 403, description: "Key sem escopo `artefatos:ler`.", schema: SCHEMA_ERRO })
  @ApiResponse({ status: 404, description: "Objeto não existe no storage.", schema: SCHEMA_ERRO })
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
