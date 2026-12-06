// @vitest-environment node
/**
 * Suíte da ingestão de métricas YT Analytics (macro #11, tarefa 13 —
 * subtarefa 5; REQ-F-029 — "YT Analytics alimentando /analytics").
 *
 * Mocks: payloads FIXTURE do `youtubeAnalytics/v2/reports` (formato real da
 * API: `columnHeaders` SEM `columnIndex` — alinhamento posicional),
 * transporte fake (`YOUTUBE_TRANSPORTE` — zero rede real em CI, critério),
 * OAuth fake (getValidAccessToken) e serviço de analytics REAL com
 * `mesclarIngestao` canônico do t9 sobre estado em memória — é assim que o
 * contrato de valor ABSOLUTO idempotente é herdado nos testes.
 *
 * Critérios de aceite cobertos:
 *  1. métricas de vídeo publicado chegam em /analytics com fonte='youtube'
 *     (views/curtidas/comentários populados pelo fixture; contatos NUNCA
 *     vem daqui — é do shortlink/manual);
 *  2. idempotência ABSOLUTA (re-ingestão substitui, nunca soma; re-ingestão
 *     com o MESMO payload → MESMO estado, e o contador manual pré-existente
 *     não é duplicado);
 *  3. refresh de token usado na ingestão sem intervenção
 *     (`getValidAccessToken` é a única via); credencial expirada → AVISO,
 *     não crash (uma vez por conta; tick segue; reconectada → ingere);
 *  4. vídeo <24h sem dados → skip silencioso (nada gravado, sem erro);
 *  5. erro injetado de Analytics API (4xx/5xx/rede) → log + próximo tick;
 *     NUNCA altera status de publicação nem peças (o worker só expõe
 *     `marcarContaExpirada` como escrita, e ela não roda em erro de API —
 *     provado com contadores do repositório fake);
 *  6. cadência configurável (env/options, default 6h) + liga/desliga no
 *     ciclo de vida do módulo, com anti-sobreposição;
 *  7. rota admin "sincronizar agora" — guardas reais (401 sem token, 403
 *     não-admin, tenância do token e não do body), resumo sem token;
 *  8. segurança REQ-I-001: token jamais aparece em log/erro/resposta.
 */
import { Controller, Logger, Post } from "@nestjs/common"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { ConfigService } from "@nestjs/config"

import { EnvService } from "../../../config/env.service"
import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import {
  AnalyticsService,
  mesclarIngestao,
} from "../../analytics/analytics.service"
import type {
  PublicacaoMetricasAtual,
  RepositorioAnalytics,
  ResolvedorDeRepositorioAnalytics,
} from "../../analytics/analytics.repositorio"
import { ErroCredencialExpirada } from "../youtube-tipos"
import type { TransporteHttpYouTube, RespostaHttpYouTube } from "../youtube-tipos"
import type { YoutubeOAuthService } from "../youtube-oauth.service"
import {
  API_URL_RELATORIO_ANALYTICS,
  METRICAS_ANALYTICS_YOUTUBE,
  montaQueryRelatorio,
  parseRelatorioAnalyticsYouTube,
} from "../analytics/analytics-tipos"
import {
  RepositorioAnalyticsYouTubeMySql,
  ResolvedorAnalyticsYouTubeProjectDb,
  type PublicacaoIngestaoAnalytics,
  type RepositorioAnalyticsYouTube,
  type ResolvedorDeRepositorioAnalyticsYouTube,
} from "../analytics/analytics.repositorio"
import {
  INTERVALO_ANALYTICS_YT_PADRAO_MS,
  LOTE_PUBLICACOES_INGESTAO,
  IngestaoAnalyticsYouTubeService,
  ListadorProjetosAnalyticsYouTubeCoreDb,
  diaUtcDe,
  periodoRelatorio,
  type ListadorDeProjetosAnalyticsYouTube,
} from "../analytics/ingestao-analytics-youtube.service"
import { AnalyticsSyncController } from "../analytics/analytics-sync.controller"

// ── relógio e constantes determinísticas ────────────────────────────────────

const AGORA = new Date(Date.UTC(2026, 11, 6, 12, 0, 0)) // dom 2026-12-06 12:00Z
const PROJETO = 10
const TOKEN_SECRETO = "tok…9999"

// ── fixtures do Analytics API (formato real: sem columnIndex) ───────────────

/**
 * Resposta canônica de `GET /v2/reports?ids=channel==MINE,video==X` — a API
 * real NÃO devolve `columnIndex`; a posição em `columnHeaders` alinha com a
 * linha. Métricas na ordem pedida por `METRICAS_ANALYTICS_YOUTUBE`.
 */
function fixtureRelatorioCompleto(): unknown {
  return {
    columnHeaders: [
      { name: "views", columnType: "METRIC", dataType: "INTEGER" },
      { name: "estimatedMinutesWatched", columnType: "METRIC", dataType: "DOUBLE" },
      { name: "averageViewDuration", columnType: "METRIC", dataType: "DOUBLE" },
      { name: "likes", columnType: "METRIC", dataType: "INTEGER" },
      { name: "dislikes", columnType: "METRIC", dataType: "INTEGER" },
      { name: "comments", columnType: "METRIC", dataType: "INTEGER" },
    ],
    rows: [[1200, 340.5, 12.4, 96, 3, 17]],
  }
}

/** Fixture com `shares` presente (disponibilidade irregular — capturada). */
function fixtureRelatorioComShares(): unknown {
  const base = fixtureRelatorioCompleto() as {
    columnHeaders: { name: string; columnType?: string; dataType?: string }[]
    rows: number[][]
  }
  base.columnHeaders.push({ name: "shares", columnType: "METRIC", dataType: "INTEGER" })
  base.rows[0]!.push(42)
  return base
}

/** Vídeo <24h: a API responde 200 com `rows` vazia. */
const FIXTURE_SEM_DADOS = {
  columnHeaders: [{ name: "views", columnType: "METRIC", dataType: "INTEGER" }],
  rows: [],
}

// ── fakes ───────────────────────────────────────────────────────────────────

function publicacao(
  overrides: Partial<PublicacaoIngestaoAnalytics> = {},
): PublicacaoIngestaoAnalytics {
  return {
    id: 501,
    pecaId: 71,
    canalId: 9,
    youtubeVideoId: "vid-501",
    publicadaEm: new Date(Date.UTC(2026, 10, 20, 18, 0, 0)),
    ...overrides,
  }
}

/**
 * Repositório fake da seleção de publicações. Além do contrato, CONTA as
 * chamadas de escrita (`marcarContaExpirada`) — é a prova de que erro de
 * API não toca status de publicação/conta: o repositório do worker NÃO TEM
 * nenhum outro método de escrita, e a contagem fica zerada nos cenários de
 * falha.
 */
class RepoIngestaoFake implements RepositorioAnalyticsYouTube {
  publicacoes: PublicacaoIngestaoAnalytics[] = []
  /** canalId → contaId (null = sem vínculo). */
  contas: Record<number, number | null> = { 9: 3 }
  marcarExpiradaChamadas: number[] = []
  listarChamadas: (number | undefined)[] = []

  async listarPublicacoesParaIngestao(limite: number) {
    this.listarChamadas.push(limite)
    return this.publicacoes.slice(0, limite)
  }
  async obterContaIdDoCanal(canalId: number) {
    return this.contas[canalId] ?? null
  }
  async marcarContaExpirada(contaId: number) {
    this.marcarExpiradaChamadas.push(contaId)
    return true
  }
}

/** OAuth fake: `expiradas` dispara ErroCredencialExpirada por conta. */
class OAuthFake {
  chamadas: { projetoId: number; contaId: number; ator?: string }[] = []
  expiradas = new Set<number>()
  async getValidAccessToken(entrada: {
    projetoId: number
    contaId: number
    ator?: string
  }): Promise<string> {
    this.chamadas.push(entrada)
    if (this.expiradas.has(entrada.contaId)) throw new ErroCredencialExpirada()
    return TOKEN_SECRETO
  }
  asService(): YoutubeOAuthService {
    return this as unknown as YoutubeOAuthService
  }
}

/** Transporte fake roteador — zero rede; registra URL/headers de cada GET. */
class TransporteFake implements TransporteHttpYouTube {
  gets: { url: string; headers: Record<string, string> }[] = []
  constructor(
    private readonly handler: (url: string) => RespostaHttpYouTube | Promise<RespostaHttpYouTube>,
  ) {}
  async getJson(url: string, headers: Record<string, string>) {
    this.gets.push({ url, headers })
    return await this.handler(url)
  }
  async postForm(): Promise<RespostaHttpYouTube> {
    throw new Error("postForm não é usado pela ingestão")
  }
}

/**
 * Estado do contrato t9 em memória — o merge é o MESMO `mesclarIngestao`
 * (função pura) que a produção aplica dentro da transação do repositório.
 */
type LinhaT9 = PublicacaoMetricasAtual
class RepoAnalyticsT9Fake implements RepositorioAnalytics {
  estado = new Map<number, LinhaT9>()
  constructor(private readonly agora: () => Date) {}
  async listarPublicacoesAtivas() {
    return []
  }
  async mesclarPublicacao(
    publicacaoId: number,
    calcular: (atual: LinhaT9) => ReturnType<typeof mesclarIngestao>,
  ) {
    const atual: LinhaT9 = this.estado.get(publicacaoId) ?? { contatos: null, metrics: null }
    const escrita = calcular(atual)
    this.estado.set(publicacaoId, {
      // `contatos: null` no merge = coluna intocada (semântica t9).
      contatos: escrita.contatos ?? atual.contatos,
      metrics: escrita.metrics,
    })
    return { gravado: true, escrita }
  }
  /** Fatia o estado gravado: fontes e canônico (o que a tela /analytics lê). */
  ver(publicacaoId: number) {
    const linha = this.estado.get(publicacaoId)
    const fontes = ((linha?.metrics ?? {}) as Record<string, unknown>).fontes as
      | Record<string, Record<string, unknown>>
      | undefined
    return { contatos: linha?.contatos ?? null, fontes: fontes ?? {} }
  }
}

function criarAnalyticsReal(agora: () => Date = () => AGORA) {
  const repoT9 = new RepoAnalyticsT9Fake(agora)
  const resolvedor: ResolvedorDeRepositorioAnalytics = {
    paraProjeto: async () => repoT9,
  }
  const service = new AnalyticsService(resolvedor)
  service.agora = agora
  return { service, repoT9 }
}

// flush de microtasks: todos os fakes resolvem sem timers reais.
async function flushMicrotasks(rodadas = 40): Promise<void> {
  for (let i = 0; i < rodadas; i++) await Promise.resolve()
}

// ── harness do worker (construção direta, como os specs vizinhos) ───────────

interface Cenario {
  worker: IngestaoAnalyticsYouTubeService
  repo: RepoIngestaoFake
  oauth: OAuthFake
  transporte: TransporteFake
  analytics: AnalyticsService
  estadoT9: RepoAnalyticsT9Fake
  logs: { nivel: string; msg: string }[]
}

function criarCenario(opcoes: {
  handler?: (url: string) => RespostaHttpYouTube
  publicacoes?: PublicacaoIngestaoAnalytics[]
  projetos?: number[]
  listeiroErro?: boolean
  resolvedorErro?: boolean
  env?: EnvService | null
  options?: Record<string, unknown>
} = {}): Cenario {
  const repo = new RepoIngestaoFake()
  repo.publicacoes = opcoes.publicacoes ?? [publicacao()]
  const oauth = new OAuthFake()
  const transporte = new TransporteFake(
    opcoes.handler ?? (() => ({ status: 200, corpo: fixtureRelatorioCompleto() })),
  )
  const { service: analytics, repoT9 } = criarAnalyticsReal()
  const resolvedor: ResolvedorDeRepositorioAnalyticsYouTube = {
    paraProjeto: async (projetoId: number) => {
      if (opcoes.resolvedorErro) throw new Error("banco do projeto fora do ar")
      if (projetoId !== PROJETO) throw new Error(`projeto inesperado ${String(projetoId)}`)
      return repo
    },
  }
  const listeiro: ListadorDeProjetosAnalyticsYouTube = {
    listaProjetos: async () => {
      if (opcoes.listeiroErro) throw new Error("core indisponível")
      return opcoes.projetos ?? [PROJETO]
    },
  }
  const worker = new IngestaoAnalyticsYouTubeService(
    resolvedor,
    listeiro,
    analytics,
    oauth.asService(),
    transporte,
    opcoes.env ?? null,
    { now: () => AGORA, ...(opcoes.options ?? {}) },
  )
  return { worker, repo, oauth, transporte, analytics, estadoT9: repoT9, logs: capturaLogs() }
}

function capturaLogs(): { nivel: string; msg: string }[] {
  const logs: { nivel: string; msg: string }[] = []
  for (const nivel of ["log", "error", "warn", "debug"] as const) {
    vi.spyOn(Logger.prototype, nivel).mockImplementation(((msg: unknown) => {
      logs.push({ nivel, msg: String(msg) })
      return undefined as never
    }) as never)
  }
  return logs
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ============================================================================
// 1) Parsing do relatório — fixtures do Analytics API (formato real)
// ============================================================================

describe("parseRelatorioAnalyticsYouTube — fixtures da API v2", () => {
  it("payload real (sem columnIndex): mapeia views/curtidas/comentarios e captura extras", () => {
    const r = parseRelatorioAnalyticsYouTube(fixtureRelatorioCompleto())
    expect(r).not.toBeNull()
    // contadores canônicos do t9 (likes→curtidas, comments→comentarios)
    expect(r!.values).toEqual({ views: 1200, curtidas: 96, comentarios: 17 })
    // extras capturados (limitação t9: não viram contadores canônicos)
    expect(r!.extras.estimatedMinutesWatched).toBe(340.5)
    expect(r!.extras.averageViewDuration).toBe(12.4)
    expect(r!.extras.dislikes).toBe(3)
    // `contatos` NUNCA vem do Analytics (é do shortlink/manual)
    expect(r!.values.contatos).toBeUndefined()
  })

  it("honra columnIndex explícito quando presente (payload normalizado)", () => {
    const corpo = {
      columnHeaders: [
        { name: "comments", columnIndex: 0 },
        { name: "views", columnIndex: 1 },
      ],
      rows: [[7, 100]],
    }
    const r = parseRelatorioAnalyticsYouTube(corpo)
    expect(r!.values).toEqual({ views: 100, comentarios: 7 })
  })

  it("números em string são aceitos; contadores viram inteiros truncados", () => {
    const corpo = {
      columnHeaders: [{ name: "views" }, { name: "likes" }, { name: "averageViewDuration" }],
      rows: [["9999", "8.7", "13.9"]],
    }
    const r = parseRelatorioAnalyticsYouTube(corpo)
    expect(r!.values.views).toBe(9999)
    expect(r!.values.curtidas).toBe(8) // truncado, inteiro
    expect(r!.extras.averageViewDuration).toBe(13.9) // real preservado
  })

  it("shares presente é capturada sem obrigatoriedade (disponibilidade irregular)", () => {
    const r = parseRelatorioAnalyticsYouTube(fixtureRelatorioComShares())
    expect(r!.extras.shares).toBe(42)
    expect(r!.values.views).toBe(1200)
  })

  it("rows vazia/ausente/corpo inválido → null (skip silencioso <24h)", () => {
    expect(parseRelatorioAnalyticsYouTube(FIXTURE_SEM_DADOS)).toBeNull()
    expect(parseRelatorioAnalyticsYouTube({ rows: [] })).toBeNull()
    expect(parseRelatorioAnalyticsYouTube({})).toBeNull()
    expect(parseRelatorioAnalyticsYouTube(null)).toBeNull()
    expect(parseRelatorioAnalyticsYouTube("html de erro")).toBeNull()
    expect(parseRelatorioAnalyticsYouTube({ rows: [["sem headers"]] })).toBeNull()
  })

  it("coluna ausente NÃO zera contador (ausência ≠ zero)", () => {
    const corpo = {
      columnHeaders: [{ name: "views" }, { name: "estimatedMinutesWatched" }],
      rows: [[10, 2]],
    }
    const r = parseRelatorioAnalyticsYouTube(corpo)
    expect(r!.values.views).toBe(10)
    expect("curtidas" in r!.values).toBe(false)
    expect("comentarios" in r!.values).toBe(false)
  })

  it("valores negativos são clampados a 0; NaN/infinito são omitidos", () => {
    const corpo = {
      columnHeaders: [{ name: "views" }, { name: "likes" }],
      rows: [[-5, "não-numero"]],
    }
    const r = parseRelatorioAnalyticsYouTube(corpo)
    expect(r!.values.views).toBe(0)
    expect("curtidas" in r!.values).toBe(false)
  })
})

describe("montaQueryRelatorio / periodoRelatorio", () => {
  it("query determinística: ids, métricas canônicas do escopo, período", () => {
    const q = new URLSearchParams(
      montaQueryRelatorio({
        ids: "channel==MINE,video==abc",
        metrics: METRICAS_ANALYTICS_YOUTUBE.join(","),
        startDate: "2026-11-20",
        endDate: "2026-12-06",
      }),
    )
    expect(q.get("ids")).toBe("channel==MINE,video==abc")
    expect(q.get("metrics")).toBe(
      "views,estimatedMinutesWatched,averageViewDuration,likes,dislikes,comments",
    )
    expect(q.get("startDate")).toBe("2026-11-20")
    expect(q.get("endDate")).toBe("2026-12-06")
  })

  it("período do relatório: dia UTC da publicação até hoje UTC", () => {
    expect(
      periodoRelatorio(new Date(Date.UTC(2026, 10, 20, 23, 30, 0)), AGORA),
    ).toEqual({ startDate: "2026-11-20", endDate: "2026-12-06" })
  })

  it("sem audit de publicação (publicadaEm null) → hoje/hoje; janela amplia no próximo tick", () => {
    expect(periodoRelatorio(null, AGORA)).toEqual({
      startDate: "2026-12-06",
      endDate: "2026-12-06",
    })
    expect(diaUtcDe(AGORA)).toBe("2026-12-06")
  })
})

// ============================================================================
// 2) Worker — tick periódico com OAuth/transporte/serviço t9
// ============================================================================

describe("IngestaoAnalyticsYouTubeService — tick()", () => {
  it("sucesso: ingere com fonte='youtube' e VALORES ABSOLUTOS via AnalyticsService (t9)", async () => {
    const c = criarCenario()
    await c.worker.tick()

    // token obtido pela única via de consumo (refresh preventivo interno do OAuth)
    expect(c.oauth.chamadas).toEqual([{ projetoId: PROJETO, contaId: 3, ator: expect.any(String) }])
    // GET autenticado no endpoint correto, com vídeo e período da publicação
    expect(c.transporte.gets).toHaveLength(1)
    const url = new URL(c.transporte.gets[0]!.url)
    expect(`${url.origin}${url.pathname}`).toBe(API_URL_RELATORIO_ANALYTICS)
    expect(url.searchParams.get("ids")).toBe("channel==MINE,video==vid-501")
    expect(url.searchParams.get("startDate")).toBe("2026-11-20")
    expect(url.searchParams.get("endDate")).toBe("2026-12-06")
    expect(c.transporte.gets[0]!.headers.authorization).toBe(`Bearer ${TOKEN_SECRETO}`)
    // fonte youtube no contrato t9 com os valores absolutos do fixture
    const { fontes } = c.estadoT9.ver(501)
    expect(fontes.youtube).toMatchObject({ views: 1200, curtidas: 96, comentarios: 17 })
    expect("contatos" in (fontes.youtube ?? {})).toBe(false)
  })

  it("IDEMPOTÊNCIA ABSOLUTA (contrato t9): re-ingestão igual → mesmo estado; valor novo → substitui, nunca soma", async () => {
    const c = criarCenario()
    await c.worker.tick()
    const primeiro = structuredClone(c.estadoT9.ver(501))
    await c.worker.tick() // mesmo payload, mesma janela
    expect(c.estadoT9.ver(501)).toEqual(primeiro) // 2ª ingestão não somou nada

    // Relatório cresce (1500 views): o slot youtube SUBSTITUI, não acumula
    c.transporte = new TransporteFake(() => ({
      status: 200,
      corpo: {
        columnHeaders: [{ name: "views" }, { name: "likes" }, { name: "comments" }],
        rows: [[1500, 110, 25]],
      },
    }))
    const c2 = new IngestaoAnalyticsYouTubeService(
      { paraProjeto: async () => c.repo },
      { listaProjetos: async () => [PROJETO] },
      c.analytics,
      c.oauth.asService(),
      c.transporte,
      null,
      { now: () => AGORA },
    )
    await c2.tick()
    const { fontes } = c.estadoT9.ver(501)
    expect(fontes.youtube).toMatchObject({ views: 1500, curtidas: 110, comentarios: 25 })
  })

  it("não duplica contagem manual: fonte manual com contatos permanece intacta e canônica", async () => {
    const { service, repoT9 } = criarAnalyticsReal()
    repoT9.estado.set(501, {
      contatos: 5,
      metrics: {
        fontes: { manual: { contatos: 5, views: 80, em: "2026-12-01T00:00:00.000Z" } },
      },
    })
    const repo = new RepoIngestaoFake()
    repo.publicacoes = [publicacao()]
    const worker = new IngestaoAnalyticsYouTubeService(
      { paraProjeto: async () => repo },
      { listaProjetos: async () => [PROJETO] },
      service,
      new OAuthFake().asService(),
      new TransporteFake(() => ({ status: 200, corpo: fixtureRelatorioCompleto() })),
      null,
      { now: () => AGORA },
    )
    await worker.tick()
    const { contatos, fontes } = repoT9.ver(501)
    expect(contatos).toBe(5) // canônico = max das fontes; manual não dobrou
    expect(fontes.manual).toMatchObject({ contatos: 5, views: 80 })
    expect(fontes.youtube).toMatchObject({ views: 1200, curtidas: 96, comentarios: 17 })
    // o merge t9 é por fonte: 2 slots independentes, soma jamais
    expect(Object.keys(fontes).sort()).toEqual(["manual", "youtube"])
  })

  it("vídeo <24h sem dados (rows vazia) → skip silencioso, sem gravação e sem erro", async () => {
    const c = criarCenario({
      publicacoes: [publicacao({ id: 601, youtubeVideoId: "vid-novo" }), publicacao()],
      handler: (url) =>
        url.includes("vid-novo")
          ? { status: 200, corpo: FIXTURE_SEM_DADOS }
          : { status: 200, corpo: fixtureRelatorioCompleto() },
    })
    await expect(c.worker.tick()).resolves.toBeUndefined()
    expect(c.estadoT9.estado.has(601)).toBe(false) // nada gravado para o <24h
    expect(c.estadoT9.ver(501).fontes.youtube).toMatchObject({ views: 1200 }) // lote seguiu
    expect(c.logs.some((l) => l.nivel === "error")).toBe(false)
    expect(c.repo.marcarExpiradaChamadas).toEqual([])
  })

  it("erro de API injetado (403/500) → log + próximo tick; status de publicação intacto", async () => {
    const c = criarCenario({
      publicacoes: [
        publicacao({ id: 601, youtubeVideoId: "vid-erro" }),
        publicacao({ id: 602, youtubeVideoId: "vid-ok" }),
      ],
      handler: (url) =>
        url.includes("vid-erro")
          ? { status: 500, corpo: { error: { message: TOKEN_SECRETO } } }
          : { status: 200, corpo: fixtureRelatorioCompleto() },
    })
    const snapshotAntes = c.repo.publicacoes.map((p) => ({ ...p }))
    await expect(c.worker.tick()).resolves.toBeUndefined()

    // a publicação do erro NÃO foi ingerida e a do lote continuou
    expect(c.estadoT9.estado.has(601)).toBe(false)
    expect(c.estadoT9.ver(602).fontes.youtube).toMatchObject({ views: 1200 })
    // NENHUMA escrita de status: repositório do worker não tem mutação de
    // publicações e marcarContaExpirada não roda em erro de API.
    expect(c.repo.marcarExpiradaChamadas).toEqual([])
    expect(c.repo.publicacoes).toEqual(snapshotAntes)
    // log de falha existe, é estático e NÃO vaza token/corpo
    expect(c.logs.some((l) => l.nivel === "error" && l.msg.includes("601"))).toBe(true)
    expect(JSON.stringify(c.logs)).not.toContain(TOKEN_SECRETO)
  })

  it("falha de rede no transporte → capturada por publicação, tick resolve, próximo tick reavalia", async () => {
    const repo = new RepoIngestaoFake()
    repo.publicacoes = [publicacao()]
    let chamado = 0
    const transporte: TransporteHttpYouTube = {
      getJson: async () => {
        chamado += 1
        if (chamado === 1) throw new Error("ECONNRESET")
        return { status: 200, corpo: fixtureRelatorioCompleto() }
      },
      postForm: async () => {
        throw new Error("não usado")
      },
    }
    const { service, repoT9 } = criarAnalyticsReal()
    const worker = new IngestaoAnalyticsYouTubeService(
      { paraProjeto: async () => repo },
      { listaProjetos: async () => [PROJETO] },
      service,
      new OAuthFake().asService(),
      transporte,
      null,
      { now: () => AGORA },
    )
    await expect(worker.tick()).resolves.toBeUndefined()
    expect(repoT9.estado.size).toBe(0) // 1º tick falhou limpo
    await worker.tick() // "próximo tick" sem intervenção
    expect(repoT9.ver(501).fontes.youtube).toMatchObject({ views: 1200 })
  })

  it("credencial expirada → AVISO (1x por conta), não crash; conta reconectada volta a ingerir", async () => {
    const repo = new RepoIngestaoFake()
    repo.publicacoes = [
      publicacao({ id: 601, youtubeVideoId: "vid-a" }),
      publicacao({ id: 602, youtubeVideoId: "vid-b" }),
    ]
    const oauth = new OAuthFake()
    oauth.expiradas.add(3)
    const { service, repoT9 } = criarAnalyticsReal()
    const transporte = new TransporteFake(() => ({ status: 200, corpo: fixtureRelatorioCompleto() }))
    const logs = capturaLogs()
    const worker = new IngestaoAnalyticsYouTubeService(
      { paraProjeto: async () => repo },
      { listaProjetos: async () => [PROJETO] },
      service,
      oauth.asService(),
      transporte,
      null,
      { now: () => AGORA },
    )
    await expect(worker.tick()).resolves.toBeUndefined()
    expect(repoT9.estado.size).toBe(0) // nada ingerido com credencial morta
    expect(logs.filter((l) => l.nivel === "warn" && l.msg.includes("expirada"))).toHaveLength(1) // 1x/conta
    expect(repo.marcarExpiradaChamadas).toEqual([3])
    expect(transporte.gets).toHaveLength(0) // sem GET com token inexistente

    // reconectou (o fluxo OAuth resolve; o tick seguinte usa o token novo)
    oauth.expiradas.delete(3)
    await worker.tick()
    expect(repoT9.ver(601).fontes.youtube).toMatchObject({ views: 1200 })
    expect(repoT9.ver(602).fontes.youtube).toMatchObject({ views: 1200 })
  })

  it("canal sem conta vinculada → skip silencioso, sem OAuth e sem erro", async () => {
    const c = criarCenario({ publicacoes: [publicacao({ id: 601, canalId: 99 })] })
    c.repo.contas[99] = null
    await c.worker.tick()
    expect(c.oauth.chamadas).toHaveLength(0)
    expect(c.estadoT9.estado.size).toBe(0)
    expect(c.logs.some((l) => l.nivel === "error")).toBe(false)
  })

  it("defensivo: linha sem youtubeVideoId → ignorada sem crash (ErroSemVideoYouTube)", async () => {
    const c = criarCenario({ publicacoes: [publicacao({ id: 601, youtubeVideoId: "" })] })
    await expect(c.worker.tick()).resolves.toBeUndefined()
    expect(c.estadoT9.estado.size).toBe(0)
    expect(c.logs.some((l) => l.nivel === "error")).toBe(false)
    expect(c.logs.some((l) => l.nivel === "debug" && l.msg.includes("sem vídeo"))).toBe(true)
  })

  it("falhas de infraestrutura não travam a fila: listagem de projetos e banco por projeto", async () => {
    const c1 = criarCenario({ listeiroErro: true })
    await expect(c1.worker.tick()).resolves.toBeUndefined()
    expect(c1.logs.some((l) => l.nivel === "error" && l.msg.includes("projetos"))).toBe(true)

    const c2 = criarCenario({ resolvedorErro: true, projetos: [PROJETO, 11] })
    await expect(c2.worker.tick()).resolves.toBeUndefined()
    expect(c2.logs.filter((l) => l.nivel === "error")).toHaveLength(2) // 1 por projeto, sem crash
  })

  it("lote: LIMIT da seleção = batchSize (default LOTE_PUBLICACOES_INGESTAO)", async () => {
    const c = criarCenario()
    await c.worker.tick()
    expect(c.repo.listarChamadas).toEqual([LOTE_PUBLICACOES_INGESTAO])
  })

  it("anti-sobreposição: tick concorrente entra e sai sem duplicar trabalho", async () => {
    let liberar: ((r: RespostaHttpYouTube) => void) | null = null
    const transporte = new TransporteFake(
      () => new Promise<RespostaHttpYouTube>((res) => { liberar = res }),
    )
    const repo = new RepoIngestaoFake()
    repo.publicacoes = [publicacao()]
    const { service, repoT9 } = criarAnalyticsReal()
    const worker = new IngestaoAnalyticsYouTubeService(
      { paraProjeto: async () => repo },
      { listaProjetos: async () => [PROJETO] },
      service,
      new OAuthFake().asService(),
      transporte,
      null,
      { now: () => AGORA },
    )
    const primeiro = worker.tick()
    const segundo = await worker.tick() // entra com o primeiro em voo
    expect(segundo).toBeUndefined()
    await flushMicrotasks()
    expect(transporte.gets).toHaveLength(1) // o 2º tick NÃO trabalhou
    liberar!({ status: 200, corpo: fixtureRelatorioCompleto() })
    await primeiro
    expect(repoT9.ver(501).fontes.youtube).toMatchObject({ views: 1200 })
  })

  it("REQ-I-001: token jamais aparece em log ou mensagem de erro", async () => {
    const c = criarCenario({
      handler: () => ({ status: 401, corpo: { error: { message: TOKEN_SECRETO } } }),
    })
    await c.worker.tick()
    expect(transporteTemToken(c)).toBe(true) // usado no header (prova de uso)
    expect(JSON.stringify(c.logs)).not.toContain(TOKEN_SECRETO)
    expect(JSON.stringify(c.estadoT9.estado)).not.toContain(TOKEN_SECRETO)
  })
})

function transporteTemToken(c: Cenario): boolean {
  return c.transporte.gets.some((g) => g.headers.authorization === `Bearer ${TOKEN_SECRETO}`)
}

// ============================================================================
// 3) Cadência configurável + ciclo de vida do worker
// ============================================================================

describe("cadência do worker (env/options) e ciclo de vida", () => {
  function spyOnTimeres() {
    const registros: { fn: () => void; ms: number; unrefido: boolean; handle: object }[] = []
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
      const registro = { fn, ms, unrefido: false, handle: {} }
      registro.handle = {
        unref: () => {
          registro.unrefido = true
          return registro.handle
        },
      }
      registros.push(registro)
      return registro.handle as unknown as NodeJS.Timeout
    }) as never)
    const limpos: unknown[] = []
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((h: unknown) => {
      limpos.push(h)
      return undefined as never
    }) as never)
    return { registros, limpos }
  }

  it("onModuleInit: tick imediato + setInterval na cadência; timer unref(); 2º init não duplica", async () => {
    const timers = spyOnTimeres()
    const c = criarCenario()
    c.worker.onModuleInit()
    await flushMicrotasks()
    expect(c.transporte.gets).toHaveLength(1) // tick imediato
    expect(timers.registros).toHaveLength(1) // tick imediato
    expect(timers.registros[0]!.ms).toBe(INTERVALO_ANALYTICS_YT_PADRAO_MS) // 6h default
    expect(timers.registros[0]!.unrefido).toBe(true) // nunca segura o processo

    c.worker.onModuleInit() // segundo init é no-op
    expect(timers.registros).toHaveLength(1)

    // próximo tick do timer roda o mesmo corpo
    timers.registros[0]!.fn()
    await flushMicrotasks()
    expect(c.transporte.gets).toHaveLength(2)

    c.worker.onModuleDestroy()
    expect(timers.limpos).toHaveLength(1)
    expect(timers.registros[0]!.handle).toBe(timers.limpos[0])
  })

  it("cadência vem de YOUTUBE_ANALYTICS_INTERVALO_MS quando env presente", () => {
    const env = new EnvService({
      get: (key: string) => (key === "YOUTUBE_ANALYTICS_INTERVALO_MS" ? "3600000" : undefined),
    } as unknown as ConfigService)
    const timers = spyOnTimeres()
    const c = criarCenario({ env })
    c.worker.onModuleInit()
    expect(timers.registros[0]!.ms).toBe(3_600_000)
    c.worker.onModuleDestroy()
  })

  it("option intervalMs sobrepõe env (determinismo em teste)", () => {
    const env = new EnvService({ get: () => "3600000" } as unknown as ConfigService)
    const timers = spyOnTimeres()
    const c = criarCenario({ env, options: { intervalMs: 60_000 } })
    c.worker.onModuleInit()
    expect(timers.registros[0]!.ms).toBe(60_000)
    c.worker.onModuleDestroy()
  })

  it("EnvService: default 21600000 (6h), inteiro ≥ 1000 validado, erro nomeia a env", () => {
    const ler = (v: string | undefined) =>
      new EnvService({ get: () => v } as unknown as ConfigService).youtubeAnalyticsIntervaloMs
    expect(ler(undefined)).toBe(21_600_000)
    expect(ler("1000")).toBe(1000)
    expect(() => ler("999")).toThrow(/YOUTUBE_ANALYTICS_INTERVALO_MS/)
    expect(() => ler("abc")).toThrow(/YOUTUBE_ANALYTICS_INTERVALO_MS/)
    expect(() => ler("1500.5")).toThrow(/YOUTUBE_ANALYTICS_INTERVALO_MS/)
  })
})

// ============================================================================
// 4) sincronizarProjeto — corpo da rota "sincronizar agora"
// ============================================================================

describe("sincronizarProjeto (gatilho manual admin)", () => {
  it("roda o mesmo corpo do tick e devolve resumo com contadores (sem token)", async () => {
    const c = criarCenario({
      publicacoes: [
        publicacao({ id: 601, youtubeVideoId: "vid-ok" }),
        publicacao({ id: 602, canalId: 77 }), // sem conta → pulada
        publicacao({ id: 603, youtubeVideoId: "vid-err" }), // 502 → falha
      ],
      handler: (url) =>
        url.includes("vid-err")
          ? { status: 502, corpo: {} }
          : { status: 200, corpo: fixtureRelatorioCompleto() },
    })
    c.repo.contas[77] = null
    const resumo = await c.worker.sincronizarProjeto(PROJETO)
    expect(resumo).toEqual({
      projetos: 1,
      publicacoes: 3,
      ingeridas: 1,
      puladas: 1,
      falhas: 1,
    })
    expect(JSON.stringify(resumo)).not.toContain(TOKEN_SECRETO)
    expect(c.estadoT9.ver(601).fontes.youtube).toMatchObject({ views: 1200 })
  })

  it("falha de banco do projeto propaga (a rota decide 500 — não é falha de métrica)", async () => {
    const c = criarCenario({ resolvedorErro: true })
    await expect(c.worker.sincronizarProjeto(PROJETO)).rejects.toThrow(/fora do ar/)
  })
})

// ============================================================================
// 5) Repositórios/listador (SQL de seleção e contract de leitura)
// ============================================================================

describe("RepositorioAnalyticsYouTubeMySql — SQL da seleção elegível", () => {
  it("só 'publicada' COM youtube_video_id, ordem determinística e LIMIT parametrizado", async () => {
    let capturado: { sql: string; params: unknown[] } | null = null
    const pool = {
      async execute(sql: string, params: unknown[]) {
        capturado = { sql, params }
        return [
          [
            {
              id: "501",
              peca_id: "71",
              canal_id: "9",
              youtube_video_id: "vid-x",
              publicada_em: "2026-11-20T18:00:00.000Z",
            },
          ],
          [],
        ]
      },
    }
    const repo = new RepositorioAnalyticsYouTubeMySql(pool as never)
    const linhas = await repo.listarPublicacoesParaIngestao(50)
    expect(capturado!.sql).toContain("pub.status = 'publicada'")
    expect(capturado!.sql).toContain("pub.youtube_video_id IS NOT NULL")
    expect(capturado!.sql).toContain("ORDER BY pub.id ASC")
    expect(capturado!.params).toEqual([50])
    expect(linhas).toEqual([
      {
        id: 501,
        pecaId: 71,
        canalId: 9,
        youtubeVideoId: "vid-x",
        publicadaEm: new Date(Date.UTC(2026, 10, 20, 18, 0, 0)),
      },
    ])
  })

  it("canal→conta: null sem vínculo; marcarContaExpirada é condicional (não atropela corrida)", async () => {
    const chamadas: { sql: string; params: unknown[] }[] = []
    const pool = {
      async execute(sql: string, params: unknown[]) {
        chamadas.push({ sql, params })
        if (sql.startsWith("SELECT")) return [[{ conta_id: null }], []]
        return [{ affectedRows: 0 }, []]
      },
    }
    const repo = new RepositorioAnalyticsYouTubeMySql(pool as never)
    expect(await repo.obterContaIdDoCanal(9)).toBeNull()
    expect(await repo.marcarContaExpirada(3)).toBe(false)
    expect(chamadas[1]!.sql).toContain("status_credencial = 'conectada'")
    expect(chamadas[1]!.params).toEqual([3])
  })

  it("resolvedor por projeto: projetoId inválido → erro; pool mysql2 extraído do db do projeto", async () => {
    const pool = { query: async () => [], getConnection: async () => ({}) }
    const factory = { obter: async () => ({ $client: pool }) }
    const resolvedor = new ResolvedorAnalyticsYouTubeProjectDb(factory)
    await expect(resolvedor.paraProjeto(0)).rejects.toThrow(/inválido/)
    await expect(resolvedor.paraProjeto(-2)).rejects.toThrow(/inválido/)
    const repo = await resolvedor.paraProjeto(10)
    expect(repo).toBeInstanceOf(RepositorioAnalyticsYouTubeMySql)
  })
})

describe("ListadorProjetosAnalyticsYouTubeCoreDb", () => {
  it("filtra pelo slug marketingglobal ativo e sanitize ids", async () => {
    const linhas = [{ id: 10 }, { id: "12" }, { id: 0 }, { id: -3 }, { id: null }]
    const chain: Record<string, unknown> = {}
    for (const m of ["select", "from", "where", "limit"]) {
      chain[m] = vi.fn(() => chain)
    }
    ;(chain.limit as (n: number) => unknown) = vi
      .fn()
      .mockResolvedValue(linhas as never)
    const listeiro = new ListadorProjetosAnalyticsYouTubeCoreDb(chain as never)
    expect(await listeiro.listaProjetos()).toEqual([10, 12])
  })
})

// ============================================================================
// 6) Rota admin POST /api/analytics/sincronizar (guards reais)
// ============================================================================

describe("POST /api/analytics/sincronizar — contrato da rota (admin)", () => {
  const SECRET = "***"
  const ADMIN_ID = 1
  const COMUM_ID = 2
  let app: INestApplication
  let sincronizarProjeto: ReturnType<typeof vi.fn>
  let tokenAdmin = ""
  let tokenComum = ""

  beforeAll(async () => {
    sincronizarProjeto = vi.fn(async () => ({
      projetos: 1,
      publicacoes: 2,
      ingeridas: 2,
      puladas: 0,
      falhas: 0,
    }))
    const authFake = {
      async resolveScope(usuarioId: number, projetoId: number) {
        if (usuarioId !== ADMIN_ID && usuarioId !== COMUM_ID) return undefined
        return {
          usuario: {
            id: usuarioId,
            nome: "u",
            username: `u${String(usuarioId)}`,
            email: "u@global",
            telefone: null,
            cpf: null,
          },
          projeto: {
            id: projetoId,
            nome: "Marketing Global",
            slug: "marketingglobal",
            perfil: usuarioId === ADMIN_ID ? ("admin" as const) : ("visualizador" as const),
          },
        }
      },
    }
    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: SECRET })],
      controllers: [AnalyticsSyncController],
      providers: [
        {
          provide: IngestaoAnalyticsYouTubeService,
          useValue: { sincronizarProjeto },
        },
        { provide: AUTH_REPOSITORY, useValue: authFake },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
    const jwt = app.get(JwtService)
    tokenAdmin = await jwt.signAsync({ sub: ADMIN_ID, projetoId: PROJETO, perfil: "admin" })
    tokenComum = await jwt.signAsync({ sub: COMUM_ID, projetoId: PROJETO, perfil: "visualizador" })
  })

  afterAll(async () => {
    await app?.close()
  })

  it("admin → 201 com resumo puro; tenância vem do TOKEN (body ignorado); sem token na resposta", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/analytics/sincronizar")
      .set("Authorization", `Bearer ${tokenAdmin}`)
      .send({ projetoId: 999 }) // tentativa de cross-tenant — ignorada
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ projetos: 1, publicacoes: 2, ingeridas: 2, puladas: 0, falhas: 0 })
    expect(sincronizarProjeto).toHaveBeenCalledWith(PROJETO) // do escopo, não do body
    expect(JSON.stringify(res.body)).not.toContain("tok-")
  })

  it("não-admin autenticado → 403 antes de tocar o worker", async () => {
    sincronizarProjeto.mockClear()
    const res = await request(app.getHttpServer())
      .post("/api/analytics/sincronizar")
      .set("Authorization", `Bearer ${tokenComum}`)
      .send({})
    expect(res.status).toBe(403)
    expect(sincronizarProjeto).not.toHaveBeenCalled()
  })

  it("sem credencial → 401", async () => {
    const res = await request(app.getHttpServer()).post("/api/analytics/sincronizar").send({})
    expect(res.status).toBe(401)
  })
})

// ─── Precedência da rota (lição de ordem da st1, dump 2026-12-05) ──────────

/**
 * No app real, `POST /api/analytics/sincronizar` (2 segmentos) casa também
 * com o catch-all `:slug/:resource` do CrudModule. A estática só vence porque
 * o YoutubeModule é registrado ANTES do HelpDeskModule (primeiro importador
 * do CrudModule) no array de imports do AppModule — a sentinela reproduz o
 * par exato de rotas; inverter a ordem de registro quebra o 1º teste abaixo.
 */
@Controller(":slug/:resource")
class CatchAllSentinela {
  @Post()
  criar() {
    return { sentinela: "crud" }
  }
}

describe("POST /api/analytics/sincronizar — precedência sobre o catch-all do Crud", () => {
  const SECRET_PREC = "secret-precedencia-ingestao-32-bytes"
  const ADMIN = 1
  let appPrec: INestApplication
  let tokenAdmin = ""

  beforeAll(async () => {
    const authFake = {
      async resolveScope(usuarioId: number, projetoId: number) {
        if (usuarioId !== ADMIN) return undefined
        return {
          usuario: { id: usuarioId, nome: "a", username: "a", email: "a@global", telefone: null, cpf: null },
          projeto: { id: projetoId, nome: "Marketing Global", slug: "marketingglobal", perfil: "admin" as const },
        }
      },
    }
    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: SECRET_PREC })],
      // Ordem real do AppModule: controller de ingestão (YoutubeModule, pos.
      // 169) antes do catch-all do Crud (via HelpDeskModule, pos. 200).
      controllers: [AnalyticsSyncController, CatchAllSentinela],
      providers: [
        {
          provide: IngestaoAnalyticsYouTubeService,
          useValue: {
            sincronizarProjeto: async () => ({ projetos: 1, publicacoes: 3, ingeridas: 3, puladas: 0, falhas: 0 }),
          },
        },
        { provide: AUTH_REPOSITORY, useValue: authFake },
      ],
    }).compile()
    appPrec = moduleRef.createNestApplication()
    configureApp(appPrec)
    await appPrec.init()
    tokenAdmin = await appPrec
      .get(JwtService)
      .signAsync({ sub: ADMIN, projetoId: PROJETO, perfil: "admin" })
  })

  afterAll(async () => {
    await appPrec?.close()
  })

  it("ordem real → a estática cai no worker de ingestão, não na sentinela", async () => {
    const res = await request(appPrec.getHttpServer())
      .post("/api/analytics/sincronizar")
      .set("Authorization", `Bearer ${tokenAdmin}`)
      .send({})
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ projetos: 1, publicacoes: 3, ingeridas: 3, puladas: 0, falhas: 0 })
  })

  it("demais caminhos continuam caindo no catch-all (sentinela não sombreia a estática)", async () => {
    const res = await request(appPrec.getHttpServer())
      .post("/api/marketingglobal/pecas")
      .set("Authorization", `Bearer ${tokenAdmin}`)
      .send({})
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ sentinela: "crud" })
  })
})
