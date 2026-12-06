/**
 * AnalyticsController — métricas por peça, ranking e ingestão manual/API
 * (macro #11, "Analytics", subtarefa 1; UC-07/FR-07.1/FR-07.2/REQ-F-030/
 * REQ-F-031/REQ-F-032).
 *
 * Rotas (todas autenticadas pela MESMA tríade de `FluxoController`/
 * `AgendaController` — JwtAuthGuard + ProjectScopeGuard + RolesGuard,
 * `@Roles("admin")`; tenancy vem DO TOKEN, nunca do body):
 *  - `GET /api/analytics/pecas` — uma linha por peça publicada com
 *    views/curtidas/comentarios (resolvidas por MAX sobre
 *    `publicacoes.metrics.fontes`), cliques (`publicacoes.cliques`,
 *    contador automático do shortlink) e contatos (`publicacoes.contatos`,
 *    contador canônico), mais tema/formato/campanha/canal via joins
 *    peça→brief→campanha e publicação→canal;
 *  - `GET /api/analytics/ranking` — tema×formato com SUM(contatos),
 *    SUM(cliques), COUNT(peças distintas), ordenado por contatos desc
 *    (alimenta o "transformar em série" da tela — subtarefa web);
 *  - `GET /api/analytics/resumo` — totais + contatos dos últimos 7 dias
 *    (dashboard `/`);
 *  - `GET /api/analytics/export.csv` (subtarefa 2) — CSV UTF-8 com BOM e
 *    separador `;` (abre em planilha pt-BR sem ajuste de coluna única),
 *    uma linha por publicação do MESMO corpus do resumo, colunas fixas
 *    `semana_iso;data_publicacao;peca_id;rev;tema;formato;canal;url_publicada;
 *    shortlink;short_code;views;curtidas;comentarios;cliques;contatos` —
 *    compatível com `contatosSemana` da calculadora-funil (contatos por
 *    semana ISO reproduz o resumo; custo não entra — é do orçamento);
 *  - `PATCH /api/analytics/publicacoes/:id/metricas` — ingestão de
 *    métricas por fonte: body `{views?, curtidas?, comentarios?,
 *    contatos?, fonte?}` com VALORES ABSOLUTOS (NUNCA incrementa — soma é
 *    responsabilidade do MAX por fonte no service, não deste endpoint).
 *    `fonte` ∈ {manual, youtube} (default `manual`; youtube pluga na
 *    tarefa pós-t13 sem mudança de schema). `cliques` no body → 400: o
 *    contador é do shortlink, e aceitá-lo aqui duplicaria a medida.
 *
 * Precedência no Express: rotas estáticas sob `/analytics` (2 segmentos) e
 * `analytics/publicacoes/:id/metricas` (4 segmentos) não colidem com o
 * catch-all `:slug/:resource[/:id]` do CrudController — o `AnalyticsModule`
 * é registrado em `app.module.ts` ANTES do HelpDeskModule (primeiro
 * importador do CrudModule), mesma lição/precedente de
 * `agenda/shortlink.controller.ts` (`p/:code`). Há teste pinando a ordem na
 * fonte do AppModule.
 *
 * Erros: id/parâmetro inválido → 400; publicação inexistente (ou de outro
 * projeto) → 404; nenhum outro estado de domínio — ingestão não transita
 * máquina de estados nenhuma (não toca `publicacoes.status`).
 *
 * Fora daqui: conexão YT Analytics (pós-t13), telas. (O export CSV saiu de
 * "fora" na subtarefa 2 — vive nesta controller/service.)
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpException,
  NotFoundException,
  Param,
  Patch,
  Query,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo } from "@biblioteca-global/shared"

import { CurrentProject } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import {
  AnalyticsService,
  CAMPOS_METRICAS,
  ErroAnalyticsNaoEncontrado,
  FONTES_INGESTAO,
  type CampoMetricas,
  type FonteIngestao,
  type ValoresIngestao,
} from "./analytics.service"

interface BodyIngestao {
  fonte?: unknown
  views?: unknown
  curtidas?: unknown
  comentarios?: unknown
  contatos?: unknown
  [campo: string]: unknown
}

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** `fonte` paramétrica: query `?fonte=` ou body, default `manual`. */
function fonteValida(bruto: unknown): FonteIngestao {
  if (bruto === undefined || bruto === null || bruto === "") return "manual"
  if (typeof bruto !== "string" || !FONTES_INGESTAO.includes(bruto as FonteIngestao)) {
    throw new BadRequestException(
      `fonte deve ser uma de: ${FONTES_INGESTAO.join(", ")}`,
    )
  }
  return bruto as FonteIngestao
}

/**
 * Contadores do body: absolve `cliques` (400 explícito — canônico do
 * shortlink), exige inteiro >= 0 nos aceitos e ao menos um presente.
 * Valores ABSOLUTOS: o endpoint substitui a leitura da fonte, não soma.
 */
function valoresIngestao(body: BodyIngestao | undefined): ValoresIngestao {
  const bruto = (body ?? {}) as Record<string, unknown>
  if (bruto.cliques !== undefined) {
    throw new BadRequestException(
      "cliques não é ingerível: o contador vem automaticamente do shortlink (publicacoes.cliques)",
    )
  }
  const valores: Partial<Record<CampoMetricas, number>> = {}
  for (const campo of CAMPOS_METRICAS) {
    const v = bruto[campo]
    if (v === undefined || v === null) continue
    const n = typeof v === "string" ? Number(v) : v
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
      throw new BadRequestException(`${campo} deve ser inteiro >= 0 (valor ABSOLUTO, não incremento)`)
    }
    valores[campo] = n
  }
  if (Object.keys(valores).length === 0) {
    throw new BadRequestException(
      `informe ao menos um contador absoluto: ${CAMPOS_METRICAS.join(", ")}`,
    )
  }
  return valores
}

/** Projeção HTTP dos erros de domínio — só 404 existe aqui. */
function erroAnalyticsParaHttp(erro: unknown): HttpException | null {
  if (erro instanceof ErroAnalyticsNaoEncontrado) {
    return new NotFoundException({ message: erro.message, codigo: "nao_encontrado" })
  }
  // Infra (pool morto no meio da transação) NÃO é erro do usuário:
  // propaga para o filtro global como 500 sem mascarar.
  return null
}

@Controller("analytics")
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class AnalyticsController {
  constructor(private readonly service: AnalyticsService) {}

  /** FR-07.1/REQ-F-030: desempenho por peça publicada (ordem: contatos desc). */
  @Get("pecas")
  async pecas(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.pecas(projeto.id)
  }

  /** FR-07.3/REQ-F-031: ranking tema×formato×contatos (topo vira série). */
  @Get("ranking")
  async ranking(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.ranking(projeto.id)
  }

  /** REQ-F-030 (dashboard): totais + contatos dos últimos 7 dias. */
  @Get("resumo")
  async resumo(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.resumo(projeto.id)
  }

  /**
   * FR-07.2/REQ-F-031 (subtarefa 2): export CSV para a calculadora-funil.
   * `export.csv` são 2 segmentos estáticos — mesma proteção anti-shadowing
   * das demais rotas (ordem do AppModule já pinada no spec da subtarefa 1).
   * BOM + `;` + CRLF vêm prontos do `montarCsvAnalytics` (função pura).
   */
  @Get("export.csv")
  @Header("Content-Type", "text/csv; charset=utf-8")
  @Header("Content-Disposition", 'attachment; filename="analytics-export.csv"')
  async exportCsv(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.exportCsv(projeto.id)
  }

  /**
   * FR-07.2/REQ-F-032: ingestão manual (e futura API do YouTube, pós-t13)
   * com regra canônica anti-duplicidade — MAX por fonte, nunca soma.
   */
  @Patch("publicacoes/:id/metricas")
  async ingerirMetricas(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("id") idBruto: string,
    @Body() body: BodyIngestao,
    @Query("fonte") fonteQuery?: string,
  ) {
    const publicacaoId = inteiroPositivo(idBruto, "id")
    const fonte = fonteValida(body?.fonte ?? fonteQuery)
    const valores = valoresIngestao(body)
    try {
      return await this.service.ingerir({
        projetoId: projeto.id,
        publicacaoId,
        fonte,
        valores,
      })
    } catch (erro) {
      const http = erroAnalyticsParaHttp(erro)
      if (http) throw http
      throw erro
    }
  }
}
