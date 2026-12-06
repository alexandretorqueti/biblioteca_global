/**
 * IngestaoAnalyticsYouTubeService — worker periódico de ingestão de métricas
 * do YouTube Analytics (macro #11, tarefa 13 — subtarefa 5; REQ-F-029,
 * YT Analytics alimentando `/analytics`).
 *
 * `onModuleInit` → tick imediato + `setInterval(...).unref()` (mesmo padrão
 * de `agenda/agendador-publicacao.worker.ts` e
 * `contas/expira-credenciais.worker.ts`). Cadência configurável via env
 * `YOUTUBE_ANALYTICS_INTERVALO_MS` (default 6h); `tick()` é determinístico
 * para testes (relógio injetável `options.now` + guarda anti-sobreposição).
 *
 * A cada tick, para cada projeto marketingglobal (listagem no core pelo
 * slug — mesma porta dos demais workers, token próprio):
 *  1. seleciona publicações `status='publicada'` COM `youtube_video_id`
 *     (lote limitado, ordem determinística);
 *  2. resolve a conta do canal (vínculo canal→conta) e o access token via
 *     `YoutubeOAuthService.getValidAccessToken` — ÚNICA via de consumo do
 *     OAuth: refresh PREVENTIVO sem intervenção (critério); credencial
 *     `expirada` → aviso UMA vez por conta por processo (log estático +
 *     marcação condicional da conta) e segue para a próxima publicação;
 *  3. `GET youtubeAnalytics/v2/reports` com `ids=channel==MINE,
 *     video==<id>`, métricas `views,estimatedMinutesWatched,
 *     averageViewDuration,likes,dislikes,comments` (shares capturada quando
 *     presente — disponibilidade documentada em `analytics-tipos.ts`),
 *     `startDate=endDate=<dia UTC da publicação>` (fallback: hoje) — pelo
 *     MESMO transporte injetável `YOUTUBE_TRANSPORTE` (specs fakeiam, zero
 *     rede real);
 *  4. vídeo <24h sem dados (`rows` vazia) → SKIP silencioso (log debug,
 *     nada gravado — o próximo tick tenta de novo);
 *  5. métricas → `AnalyticsService.ingerir` com `fonte='youtube'` e os
 *     contadores canônicos do t9 (`views`/`curtidas`/`comentarios`;
 *     `contatos` NÃO se ingere daqui — é do shortlink/manual, e o merge t9
 *     já é ABSOLUTO idempotente: re-ingestão substitui o slot da fonte,
 *     nunca soma — critério herdado do t9). As métricas não-canônicas
 *     (minutes/duration/dislikes/shares) são LIMITAÇÃO documentada: o
 *     contrato t9 só aceita os 4 campos canônicos no `ingerir` — os extras
 *     são descartados com log debug (expandir o contrato é trabalho de
 *     OUTRA subtarefa, não desta);
 *  6. erro de API (4xx/5xx/rede/relatório não parseável) → LOG estático +
 *     PRÓXIMO TICK; NUNCA `falha_publish` — métrica não bloqueia publicação
 *     (critério da subtarefa). O tick nunca rejeita: falha por publicação,
 *     por projeto e de listagem ficam logadas e o timer sobrevive.
 *
 * Segurança (REQ-I-001/REQ-NF-001): nenhum token em log/erro/auditoria;
 * mensagens de erro são ESTÁTICAS (padrão `youtube-tipos.ts`). O worker não
 * escreve em `publicacoes` diretamente (a escrita é exclusiva do repositório
 * de analytics via `ingerir`) nem toca em `pecas`/status de publicação.
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from "@nestjs/common"
import { and, eq } from "drizzle-orm"

import { projetos } from "../../../../../../database/schema"
import { type CoreDb } from "../../../database/database.module"
import { EnvService } from "../../../config/env.service"
import { SLUG_PROJETO_GUARDRAILS } from "../../guardrails/tipos"
import {
  AnalyticsService,
  type FonteIngestao,
  type ValoresIngestao,
} from "../../analytics/analytics.service"
import {
  ErroCredencialExpirada,
  YOUTUBE_TRANSPORTE,
  type TransporteHttpYouTube,
} from "../youtube-tipos"
import { YoutubeOAuthService } from "../youtube-oauth.service"
import {
  API_URL_RELATORIO_ANALYTICS,
  ErroRelatorioAnalyticsYouTube,
  ErroSemVideoYouTube,
  METRICAS_ANALYTICS_YOUTUBE,
  montaQueryRelatorio,
  parseRelatorioAnalyticsYouTube,
} from "./analytics-tipos"
import {
  YOUTUBE_ANALYTICS_REPOSITORIO_RESOLVEDOR,
  type PublicacaoIngestaoAnalytics,
  type RepositorioAnalyticsYouTube,
  type ResolvedorDeRepositorioAnalyticsYouTube,
} from "./analytics.repositorio"

// ============================================================================
// Tokens e constantes
// ============================================================================

/** Port: ids dos projetos cuja ingestão este worker varre (slug marketingglobal). */
export const ANALYTICS_YT_PROJETOS_LISTEIRO = Symbol("ANALYTICS_YT_PROJETOS_LISTEIRO")

/** Cadência default do tick: 6h (exemplo canônico do escopo da subtarefa). */
export const INTERVALO_ANALYTICS_YT_PADRAO_MS = 6 * 60 * 60 * 1000
/** Publicações processadas por projeto por tick (lote do `LIMIT`). */
export const LOTE_PUBLICACOES_INGESTAO = 50
/** `ator` das escritas/registros gerados por este worker. */
export const ATOR_INGESTAO_ANALYTICS_YT = "worker_ingestao_analytics_youtube"

/** Fonte de ingestão canônica do contrato t9 para este worker. */
export const FONTE_INGESTAO_YOUTUBE: FonteIngestao = "youtube"

// ============================================================================
// Listador de projetos (produção: core pelo slug marketingglobal)
// ============================================================================

export interface ListadorDeProjetosAnalyticsYouTube {
  /** Ids ativos dos projetos de analytics; erro = tick captura, loga e segue. */
  listaProjetos(): Promise<number[]>
}

/** Core DB (drizzle) — mesma fonte/porta usada pelos demais workers. */
export class ListadorProjetosAnalyticsYouTubeCoreDb
  implements ListadorDeProjetosAnalyticsYouTube
{
  constructor(
    private readonly coreDb: CoreDb,
    private readonly slug: string = SLUG_PROJETO_GUARDRAILS,
  ) {}

  async listaProjetos(): Promise<number[]> {
    const linhas = await this.coreDb
      .select({ id: projetos.id })
      .from(projetos)
      .where(and(eq(projetos.slug, this.slug), eq(projetos.ativo, true)))
      .limit(10)
    return linhas
      .map((linha) => Number(linha.id))
      .filter((id) => Number.isSafeInteger(id) && id > 0)
  }
}

export function criarListadorProjetosAnalyticsYouTubePadrao(
  coreDb: CoreDb,
): ListadorDeProjetosAnalyticsYouTube {
  return new ListadorProjetosAnalyticsYouTubeCoreDb(coreDb)
}

// ============================================================================
// Helpers puros (testáveis sem I/O)
// ============================================================================

/** Dia UTC (`AAAA-MM-DD`) de uma data. */
export function diaUtcDe(data: Date): string {
  return data.toISOString().slice(0, 10)
}

/**
 * Período do relatório de UMA publicação: do dia UTC da publicação até hoje
 * (UTC). O YouTube Analytics agrega o total do vídeo no período pedido —
 * para o total acumulado correto o período precisa começar no dia da
 * publicação. Sem data efetiva (audit ausente — caminho raro: o audit
 * `publicacao_marcada_publicada` é escrito pelo fluxo de publicação), usa
 * hoje/hoje: a ingestão segue com o subconjunto e o próximo tick com audit
 * corrigido amplia a janela.
 */
export function periodoRelatorio(
  publicadaEm: Date | null,
  agora: Date,
): { startDate: string; endDate: string } {
  const fim = diaUtcDe(agora)
  if (!publicadaEm) return { startDate: fim, endDate: fim }
  const inicio = diaUtcDe(publicadaEm)
  return { startDate: inicio, endDate: fim }
}

/** Mensagem estática de erro (nunca ecoa corpo/token). */
function mensagemErro(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

/**
 * Resumo de uma sincronização (tick manual ou automático) — devolvido pela
 * rota admin "sincronizar agora". Contadores puros, jamais token/corpo.
 */
export interface ResumoSincronizacao {
  /** Projetos processados no tick (1 na rota manual; N no tick automático). */
  projetos: number
  /** Publicações elegíveis encontradas (com `youtube_video_id`). */
  publicacoes: number
  /** Ingestões concluídas com merge t9 (fonte `youtube`). */
  ingeridas: number
  /** Skips silenciosos (vídeo <24h sem dados / sem conta vinculada). */
  puladas: number
  /** Falhas de API capturadas (log + próximo tick; status intacto). */
  falhas: number
}

// ============================================================================
// Worker
// ============================================================================

export interface IngestaoAnalyticsYouTubeOptions {
  intervalMs?: number
  batchSize?: number
  /** Relógio determinístico para testes. */
  now?: () => Date
}

@Injectable()
export class IngestaoAnalyticsYouTubeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IngestaoAnalyticsYouTubeService.name)
  private timer: NodeJS.Timeout | null = null
  private running = false
  /** Contas já avisadas como expirada neste processo (evita spam de log). */
  private readonly avisadasExpirada = new Set<number>()
  private readonly options: Required<IngestaoAnalyticsYouTubeOptions>

  constructor(
    // @Inject explícito em tudo: funciona sem emitDecoratorMetadata (tsx/esbuild).
    @Inject(YOUTUBE_ANALYTICS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioAnalyticsYouTube,
    @Inject(ANALYTICS_YT_PROJETOS_LISTEIRO)
    private readonly listeiro: ListadorDeProjetosAnalyticsYouTube,
    @Inject(AnalyticsService) private readonly analytics: AnalyticsService,
    @Inject(YoutubeOAuthService) private readonly oauth: YoutubeOAuthService,
    @Inject(YOUTUBE_TRANSPORTE) private readonly transporte: TransporteHttpYouTube,
    // env @Optional: specs constroem direto sem ConfigModule.
    @Optional() @Inject(EnvService)
    private readonly env?: EnvService | null,
    @Optional() optionsInput: IngestaoAnalyticsYouTubeOptions = {},
  ) {
    this.options = {
      intervalMs:
        optionsInput.intervalMs ??
        this.env?.youtubeAnalyticsIntervaloMs ??
        INTERVALO_ANALYTICS_YT_PADRAO_MS,
      batchSize: optionsInput.batchSize ?? LOTE_PUBLICACOES_INGESTAO,
      now: optionsInput.now ?? (() => new Date()),
    }
  }

  onModuleInit(): void {
    if (this.timer) return
    void this.tick()
    this.timer = setInterval(() => {
      void this.tick()
    }, this.options.intervalMs)
    this.timer.unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Ciclo completo do tick. Nunca rejeita: falha de listagem, de banco por
   * projeto ou de uma publicação fica logada e o próximo tick retoma.
   */
  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const agora = this.options.now()
      let projetoIds: number[]
      try {
        projetoIds = await this.listeiro.listaProjetos()
      } catch (erro) {
        this.logger.error(
          `analytics-youtube: falha ao listar projetos: ${mensagemErro(erro)}`,
        )
        return
      }
      for (const projetoId of projetoIds) {
        try {
          await this.tickProjeto(projetoId, agora)
        } catch (erro) {
          this.logger.error(
            `analytics-youtube: projeto ${String(projetoId)} falhou: ${mensagemErro(erro)}`,
          )
        }
      }
    } finally {
      this.running = false
    }
  }

  private async tickProjeto(projetoId: number, agora: Date): Promise<void> {
    const repo = await this.resolvedor.paraProjeto(projetoId)
    const publicacoes = await repo.listarPublicacoesParaIngestao(this.options.batchSize)
    for (const publicacao of publicacoes) {
      try {
        await this.ingerirPublicacao(repo, projetoId, publicacao, agora)
      } catch (erro) {
        // CRITÉRIO: erro de API NUNCA vira falha_publish — log + próximo tick.
        this.registrarFalha(publicacao, erro)
      }
    }
  }

  /**
   * Sincronização IMEDIATA de UM projeto (rota admin `sincronizar agora`).
   * Roda o MESMO corpo do tick automático para o projeto da sessão e
   * devolve o resumo. Nunca lança por falha de publicação/credencial/API —
   * erros ficam no resumo (`falhas`) e no log; só falha de INFRA do projeto
   * (resolvedor de banco) propaga (a rota devolve 500 — não é falha de
   * métrica, é o banco do projeto fora).
   */
  async sincronizarProjeto(projetoId: number): Promise<ResumoSincronizacao> {
    const agora = this.options.now()
    const repo = await this.resolvedor.paraProjeto(projetoId)
    const publicacoes = await repo.listarPublicacoesParaIngestao(this.options.batchSize)
    let ingeridas = 0
    let puladas = 0
    let falhas = 0
    for (const publicacao of publicacoes) {
      try {
        const resultado = await this.ingerirPublicacao(repo, projetoId, publicacao, agora)
        if (resultado === "ingerida") ingeridas += 1
        else puladas += 1
      } catch (erro) {
        falhas += 1
        this.registrarFalha(publicacao, erro)
      }
    }
    return {
      projetos: 1,
      publicacoes: publicacoes.length,
      ingeridas,
      puladas,
      falhas,
    }
  }

  /**
   * Ingestão de UMA publicação: token → relatório → merge t9.
   * Retorna `"ingerida"` quando o merge t9 aconteceu, `"pulada"` nos skips
   * silenciosos (sem conta vinculada / <24h sem dados).
   * Lança `ErroSemVideoYouTube` (defensivo — a seleção já filtra),
   * `ErroCredencialExpirada` (tratada no catch: aviso + skip) e erros de
   * transporte/relatório (log + próximo tick).
   */
  private async ingerirPublicacao(
    repo: RepositorioAnalyticsYouTube,
    projetoId: number,
    publicacao: PublicacaoIngestaoAnalytics,
    agora: Date,
  ): Promise<"ingerida" | "pulada"> {
    if (!publicacao.youtubeVideoId) throw new ErroSemVideoYouTube()

    const contaId = await repo.obterContaIdDoCanal(publicacao.canalId)
    if (contaId === null) {
      this.logger.debug(
        `analytics-youtube: publicação ${String(publicacao.id)} sem conta vinculada ao canal ` +
          `${String(publicacao.canalId)} — skip`,
      )
      return "pulada"
    }

    let accessToken: string
    try {
      accessToken = await this.oauth.getValidAccessToken({
        projetoId,
        contaId,
        ator: ATOR_INGESTAO_ANALYTICS_YT,
      })
    } catch (erro) {
      if (erro instanceof ErroCredencialExpirada) {
        await this.avisoCredencialExpirada(repo, contaId)
        throw erro
      }
      throw erro
    }

    const periodo = periodoRelatorio(publicacao.publicadaEm, agora)
    const url = `${API_URL_RELATORIO_ANALYTICS}?${montaQueryRelatorio({
      ids: `channel==MINE,video==${publicacao.youtubeVideoId}`,
      metrics: METRICAS_ANALYTICS_YOUTUBE.join(","),
      startDate: periodo.startDate,
      endDate: periodo.endDate,
    })}`

    const resposta = await this.transporte.getJson(url, {
      authorization: `Bearer ${accessToken}`,
    })
    if (resposta.status !== 200) {
      // Status da API é metadado (não corpo) — log estático com o número e
      // próximo tick. NUNCA ecoa o corpo do erro.
      throw new ErroRelatorioAnalyticsYouTube(
        `YouTube Analytics respondeu ${String(resposta.status)} para a publicação ` +
          `${String(publicacao.id)}; próximo tick reavalia`,
        resposta.status,
      )
    }

    const relatorio = parseRelatorioAnalyticsYouTube(resposta.corpo)
    if (!relatorio) {
      // Vídeo <24h sem dados (rows vazia) → skip silencioso; corpo não
      // parseável também cai aqui (log debug — o próximo tick reavalia).
      this.logger.debug(
        `analytics-youtube: publicação ${String(publicacao.id)} sem dados de relatório ` +
          `(<24h ou sem rows) — skip silencioso`,
      )
      return "pulada"
    }

    // Contadores canônicos do t9 (`views`/`curtidas`/`comentarios`); os
    // extras (minutes/duration/dislikes/shares) ficam fora do contrato t9 —
    // limitação documentada no cabeçalho (não se inventa campo novo).
    const valores: ValoresIngestao = { ...relatorio.values }
    const resultado = await this.analytics.ingerir({
      projetoId,
      publicacaoId: publicacao.id,
      fonte: FONTE_INGESTAO_YOUTUBE,
      valores,
    })
    this.logger.log(
      `analytics-youtube: publicação ${String(publicacao.id)} (vídeo ` +
        `${publicacao.youtubeVideoId}) ingerida — contatos canônicos=${String(
          resultado.contatos ?? "-",
        )}`,
    )
    return "ingerida"
  }

  /**
   * Aviso de credencial expirada (critério: "expirada → aviso, não crash"):
   * log estático UMA vez por conta por processo + marcação condicional do
   * status (o `getValidAccessToken` já marca; aqui só reforça sem sobrescrever
   * corrida). Nunca lança.
   */
  private async avisoCredencialExpirada(
    repo: RepositorioAnalyticsYouTube,
    contaId: number,
  ): Promise<void> {
    if (this.avisadasExpirada.has(contaId)) return
    this.avisadasExpirada.add(contaId)
    this.logger.warn(
      `analytics-youtube: credencial expirada para a conta ${String(contaId)} — ` +
        `reconecte no fluxo OAuth; ingestão pausada para esta conta até reconectar`,
    )
    try {
      await repo.marcarContaExpirada(contaId)
    } catch {
      // A marcação já foi feita pelo OAuth (mesma decisão); o aviso basta.
    }
  }

  /** Falha por publicação: log estático; NUNCA toca status de publicação. */
  private registrarFalha(publicacao: PublicacaoIngestaoAnalytics, erro: unknown): void {
    if (erro instanceof ErroSemVideoYouTube) {
      this.logger.debug(
        `analytics-youtube: publicação ${String(publicacao.id)} sem vídeo — ignorada`,
      )
      return
    }
    if (erro instanceof ErroCredencialExpirada) {
      // Já avisada em `avisoCredencialExpirada`; aqui só registra o skip.
      this.logger.debug(
        `analytics-youtube: publicação ${String(publicacao.id)} pulada (credencial expirada)`,
      )
      return
    }
    this.logger.error(
      `analytics-youtube: ingestão da publicação ${String(publicacao.id)} falhou ` +
        `(${mensagemErro(erro)}); status de publicação NÃO foi alterado — próximo tick reavalia`,
    )
  }
}
