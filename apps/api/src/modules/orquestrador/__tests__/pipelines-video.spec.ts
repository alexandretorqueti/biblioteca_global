// @vitest-environment node
/**
 * Spec E2E — PipelineVideo (macro #11, subtarefa 5).
 *
 * Cobre os critérios de aceite com fila/worker REAIS e providers stub:
 * - roteiro (fixture video_60s) → shot list → asset roteiro.json → job render;
 * - job render com RenderExecutor fake: 1 PNG por slide, B-roll por frase via
 *   adapter image, demo real §3b via DEMO_URL (config, não código);
 * - TODO artefato vira row em `assets` com hash único e origem=job;
 * - custo estimado ANTES e real DEPOIS em 100% dos jobs;
 * - falha: retry 2× → falho + notificação, fila segue; B-roll permanente
 *   degrada para slides com alerta (Manual §0/§10);
 * - transporte/binários só por env: RENDER_TRANSPORT=fake nos testes.
 */
import { Readable } from "node:stream"
import { describe, expect, it, vi } from "vitest"

import { MemoriaFilaRepositorio, type JobFila } from "../../../common/fila"
import { FalhaPermanenteError } from "../../../common/fila/tipos"
import {
  ErroTransitorio,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import { EnfileiradorService } from "../enfileirador.service"
import { ResolvedorFilasMemoria } from "../fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../jobs-orquestrador.repositorio"
import { NotificadorFalhaAdmin, type NotificacaoFalhaArgs } from "../notificador-falha"
import { OrquestradorWorker, type OrquestradorWorkerOpcoes } from "../orquestrador-worker"
import { resolvedorArteComMemoria, sha256Hex, type GravadorArtefato } from "../pipelines/arte"
import {
  RepositorioPipelineArteMemoria,
  type BriefArte,
} from "../pipelines/arte.repositorio"
import {
  PipelineVideo,
  lerMetaPipelineVideo,
  mesclarParametrosVideo,
  textoDoArtefatoLlm,
} from "../pipelines/video"
import { RenderExecutorFake, pngSolido } from "../pipelines/video/render-executor"
import { CTA_PADRAO } from "../pipelines/video/roteiro"

const PROJETO = 77
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const assentar = () => sleep(3)
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const sha = (bytes: Uint8Array) => sha256Hex(bytes)

// ── fixtures de roteiro (números por extenso; frases de 4–9s) ──────────────

const FRASES_30S = [
  "O telefone da portaria toca de madrugada e ninguém atende.",
  "A Isa responde na hora, pelo WhatsApp, com histórico de cada contato.",
  "Cada chamado fica registrado, com hora e assunto, sem planilha.",
].join("\n")

const FRASES_60S = [
  "O telefone da portaria toca e ninguém consegue atender tudo.",
  "Moradores reclamam de espera e o conselho cobra resposta.",
  "A Isa é uma atendente virtual com inteligência artificial.",
  "Ela responde portaria, contas e serviços dos moradores.",
  "Chamados abertos seguem para o responsável com registro.",
  "Veja a própria Isa respondendo na tela do produto.",
  "O atendimento acontece vinte quatro horas por dia.",
  "Os dados ficam no seu servidor, dentro da lei de proteção.",
].join("\n")

const ROTEIRO_LIXO = "Claro! Aqui está o que você pediu:\n\n(espaço reservado)"

// ============================================================================
// Harness (espelho do cenarioArte, com RenderExecutor fake injetado)
// ============================================================================

class StorageVideoFake implements GravadorArtefato {
  readonly objetos = new Map<string, Buffer>()
  chamadas = 0
  async gravarAsset(assetId: number, arquivo: string, fonte: Readable): Promise<{ chave: string }> {
    this.chamadas += 1
    const partes: Buffer[] = []
    for await (const pedaco of fonte) partes.push(Buffer.from(pedaco as Uint8Array))
    const chave = `asset/${assetId}/${arquivo}`
    if (this.objetos.has(chave)) {
      throw new Error(`storage imutável: tentativa de reescrever ${chave}`)
    }
    this.objetos.set(chave, Buffer.concat(partes))
    return { chave }
  }
}

interface ComportamentoStub {
  gerar(
    entrada: { prompt: string; parametros?: Record<string, unknown> },
    linha: LinhaProvedorModelo,
    chamada: number,
  ): GeracaoBruta
}

function protocoloStub(comportamentos: Record<string, ComportamentoStub>): ImplementacaoProtocolo {
  return {
    nome: "stub_video",
    detecta: (linha) => linha.nome in comportamentos,
    criar: (ctx) => {
      let n = 0
      return async (entrada) => comportamentos[ctx.linha.nome]!.gerar(entrada, ctx.linha, ++n)
    },
  }
}

/** B-roll com bytes determinísticos do prompt (retry da 1ª chamada ok). */
function brollStub(
  behaviour: "ok" | "permanente" | "transitorio1",
  sink?: Array<{ prompt: string; parametros?: Record<string, unknown> }>,
): ComportamentoStub {
  let chamadas = 0
  return {
    gerar: (entrada) => {
      chamadas += 1
      sink?.push({ prompt: entrada.prompt, parametros: entrada.parametros })
      if (behaviour === "permanente") {
        throw new FalhaPermanenteError("cota do provedor de imagem estourada (simulado)")
      }
      if (behaviour === "transitorio1" && chamadas === 1) {
        throw new ErroTransitorio("timeout do provedor de imagem (simulado)")
      }
      let seed = 0
      for (const ch of entrada.prompt) seed = (seed * 33 + ch.charCodeAt(0)) | 0
      return { artefato: [b64(pngSolido(1024, 1024, seed))] }
    },
  }
}

interface CenarioVideo {
  fila: MemoriaFilaRepositorio
  jobs: RepositorioJobsOrquestradorMemoria
  provedores: RepositorioProvedoresModelosMemoria
  enfileirador: EnfileiradorService
  arte: RepositorioPipelineArteMemoria
  storage: StorageVideoFake
  executor: RenderExecutorFake
  pipeline: PipelineVideo
  worker: OrquestradorWorker
  notificacoes: NotificacaoFalhaArgs[]
  chamadasBroll: Array<{ prompt: string; parametros?: Record<string, unknown> }>
  relogio: { agora: () => Date; avançar: (ms: number) => void }
}

function cenarioVideo(opts: {
  /** saída do roteirista; função permite comportamento seletivo por prompt. */
  roteiro?: string | ((entrada: { prompt: string }, chamada: number) => string)
  broll?: "ok" | "permanente" | "transitorio1"
  env?: Record<string, string | undefined>
  briefs?: BriefArte[]
  configuracoes?: Record<string, Record<string, unknown>>
  semLinhaLlmAtiva?: boolean
}): CenarioVideo {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)
  let nLlm = 0
  const chamadasBroll: CenarioVideo["chamadasBroll"] = []
  registry.registrarProtocolo(
    protocoloStub({
      "stub-llm": {
        gerar: (entrada) => {
          nLlm += 1
          const saida =
            typeof opts.roteiro === "function" ? opts.roteiro(entrada, nLlm) : opts.roteiro ?? FRASES_30S
          return { artefato: saida }
        },
      },
      "stub-broll": brollStub(opts.broll ?? "ok", chamadasBroll),
    }),
    true,
  )

  const notificacoes: NotificacaoFalhaArgs[] = []
  const notificador = new NotificadorFalhaAdmin({
    usuarioAdminId: null,
    resolvedorJobs: new ResolvedorJobsMemoria(jobs),
  })
  notificador.notificarFalha = vi.fn(async (args: NotificacaoFalhaArgs) => {
    notificacoes.push(args)
  })

  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )
  const arte = new RepositorioPipelineArteMemoria({
    canais: [
      { id: 1, tipo: "youtube", nome: "Global Tips" },
      { id: 2, tipo: "instagram", nome: "Reels Global" },
    ],
    campanhas: [{ id: 1, nome: "Atendente Virtual", utmCampaign: "atendente-virtual" }],
    briefs: opts.briefs ?? [],
    configuracoes: opts.configuracoes ?? {},
  })
  const storage = new StorageVideoFake()
  const executor = new RenderExecutorFake()
  const pipeline = new PipelineVideo({
    arte: resolvedorArteComMemoria(arte),
    enfileirador,
    registry,
    storage,
    env: { RENDER_TRANSPORT: "fake", ...opts.env },
    criarExecutor: () => executor,
  })

  let t = 1_700_000_000_000
  const relogio = {
    agora: () => new Date(t),
    avançar: (ms: number) => {
      t += ms
    },
  }
  const worker = new OrquestradorWorker(
    { projetoId: PROJETO, fila, registry, jobs, notificador },
    {
      workerId: "WVideo",
      agora: relogio.agora,
      pollIntervalMs: 100_000,
      backoffBaseMs: 1000,
      backoffFator: 2,
      leaseDuracaoMs: 60_000,
      heartbeatIntervalMs: 100_000,
    } satisfies OrquestradorWorkerOpcoes,
  )
  pipeline.registrarNo(worker)
  return { fila, jobs, provedores, enfileirador, arte, storage, executor, pipeline, worker, notificacoes, chamadasBroll, relogio }
}

function briefVideo(overrides: Partial<BriefArte> = {}): BriefArte {
  return {
    id: 10,
    titulo: "A portaria que nunca dorme",
    tema: "atendente virtual para condomínios",
    objetivo: "atrair",
    formato: "video_30s",
    status: "aprovado_geracao",
    campanhaId: 1,
    canalId: 1,
    observacoes: "faceless, sem números não medidos",
    modeloOverrides: null,
    ...overrides,
  }
}

async function semearLinhas(
  c: Pick<CenarioVideo, "provedores">,
  opts: {
    llmAtiva?: boolean
    /** `parametros` da linha image (ex.: workflow comfyui) — task p17. */
    parametrosImage?: Record<string, unknown> | null
  } = {},
): Promise<{ llm: LinhaProvedorModelo; image: LinhaProvedorModelo }> {
  const llm = await c.provedores.inserir({
    nome: "stub-llm",
    tipo: "llm",
    endpoint: "https://stub.exemplo.com/chat",
    custoUnitarioCentavos: 40,
    unidadeCusto: "chamada",
    ativo: opts.llmAtiva ?? true,
  })
  const image = await c.provedores.inserir({
    nome: "stub-broll",
    tipo: "image",
    endpoint: "https://stub.exemplo.com/img",
    custoUnitarioCentavos: 12,
    unidadeCusto: "imagem",
    parametros: opts.parametrosImage ?? undefined,
  })
  return { llm, image }
}

async function tick(c: CenarioVideo, esperaRetry = true): Promise<void> {
  await c.worker.tick()
  await c.worker.aguardarExecuções()
  await assentar()
  if (esperaRetry) c.relogio.avançar(5_000)
}

const jobsDaFila = (c: CenarioVideo, tipo: string): JobFila[] =>
  c.fila.listar().filter((j) => j.tipo === tipo)

/** asset de um artefato pelo tema gravado na entrada (busca simples). */
function assetPor(c: CenarioVideo, pred: (tipo: string, tema: string, tags: string[]) => boolean) {
  for (const a of c.arte.assets.values()) {
    const e = c.arte.entradasAsset.get(a.id)
    if (e && pred(e.tipo, e.tema, e.tags)) return { asset: a, entrada: e }
  }
  return null
}

function chavePorArquivo(c: CenarioVideo, assetId: number, arquivo: string): string {
  const k = [...c.storage.objetos.keys()].find((x) => x === `asset/${assetId}/${arquivo}`)
  if (!k) throw new Error(`asset ${assetId} sem ${arquivo} no storage`)
  return k
}

// ============================================================================
// iniciar — guards e custo estimado antes de tudo
// ============================================================================

describe("PipelineVideo.iniciar — guards do brief e do /config", () => {
  it("sem linha llm ATIVA em /config → recusa ANTES de criar peça/job", async () => {
    const c = cenarioVideo({ briefs: [briefVideo()] })
    await semearLinhas(c, { llmAtiva: false })
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })).rejects.toThrow(
      /nenhum modelo ativo do tipo llm/,
    )
    expect(c.arte.pecas.size).toBe(0)
    expect(c.fila.listar()).toHaveLength(0)
  })

  it("sem linha image ativa → recusa também (B-roll é escopo do render)", async () => {
    const c = cenarioVideo({ briefs: [briefVideo()] })
    await c.provedores.inserir({
      nome: "stub-llm",
      tipo: "llm",
      endpoint: "https://stub.exemplo.com/chat",
      custoUnitarioCentavos: 40,
      unidadeCusto: "chamada",
    })
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })).rejects.toThrow(
      /nenhum modelo ativo do tipo image/,
    )
    expect(c.arte.pecas.size).toBe(0)
  })

  it("brief de formato arte / não aprovado → recusa sem escrever", async () => {
    const c = cenarioVideo({
      briefs: [
        briefVideo(),
        briefVideo({ id: 11, formato: "arte" }),
        briefVideo({ id: 12, status: "rascunho" }),
      ],
    })
    await semearLinhas(c)
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 11 })).rejects.toThrow(
      /não um formato de vídeo/,
    )
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 12 })).rejects.toThrow(
      /aprovado_geracao/,
    )
    expect(c.arte.pecas.size).toBe(0)
  })

  it("rev > 1 exige pecaOrigemId", async () => {
    const c = cenarioVideo({ briefs: [briefVideo()] })
    await semearLinhas(c)
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10, rev: 2 })).rejects.toThrow(
      /rev > 1 exige pecaOrigemId/,
    )
  })
})

// ============================================================================
// Caminho feliz video_30s — roteiro → render com executor fake
// ============================================================================

describe("PipelineVideo — video_30s roteiro→render (executor fake)", () => {
  it("happy path: assets com hash único/origem=job, 1 PNG por slide, custo estimado antes e real depois em 100% dos jobs", async () => {
    const c = cenarioVideo({
      briefs: [briefVideo()],
      configuracoes: { "shortlink.base": { base: "https://lnk.teste/" } },
    })
    const { llm, image } = await semearLinhas(c)

    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    expect(inicio.formato).toBe("video_30s")
    expect(inicio.custoEstimadoCentavos).toBe(40) // llm chamada — ANTES do job rodar
    expect(inicio.utm.query).toContain(`utm_content=${inicio.pecaId}`)

    const pecaFila = c.arte.pecas.get(inicio.pecaId)
    expect(pecaFila).toMatchObject({ status: "fila", formato: "video_30s", rev: 1 })
    const jobRoteiro = await c.fila.obterJob(inicio.jobId)
    expect(jobRoteiro).toMatchObject({ tipo: "roteiro", status: "fila" })
    expect(jobRoteiro?.custoEstimadoCentavos).toBe(40)
    expect(jobRoteiro?.custoRealCentavos).toBeNull()
    expect(await c.arte.obterBrief(10)).toMatchObject({ status: "em_producao" })

    // ── tick 1: job roteiro → asset roteiro.json + job render enfileirado
    await tick(c)
    const jobsRender = jobsDaFila(c, "render")
    expect(jobsRender).toHaveLength(1)
    const jobRender = jobsRender[0]!
    const detalheRender = await c.jobs.obterDetalhe(jobRender.id)
    expect(detalheRender?.provider).toBe(String(image.id)) // linha image = B-roll
    expect(jobRender.custoEstimadoCentavos).toBe(36) // 3 B-rolls × 12 — estimado ANTES
    expect(jobRender.custoRealCentavos).toBeNull()

    const roteiro = assetPor(c, (tipo) => tipo === "roteiro")!
    expect(roteiro.entrada).toMatchObject({
      origem: "job",
      jobId: inicio.jobId,
      pecaOrigemId: inicio.pecaId,
      campanhaId: 1,
    })
    const chaveJson = chavePorArquivo(c, roteiro.asset.id, "roteiro.json")
    const bytesJson = c.storage.objetos.get(chaveJson)!
    const json = JSON.parse(bytesJson.toString("utf8"))
    expect(json.shots.map((s: { tipo: string }) => s.tipo)).toEqual([
      "flux_broll",
      "flux_broll",
      "flux_broll",
      "slide",
    ])
    expect(json.shots.at(-1).frase).toBe(CTA_PADRAO) // CTA final fixo do template
    expect(json.formato).toBe("video_30s")
    expect(roteiro.asset.hash).toBe(sha(bytesJson))

    const jobRoteiroDepois = await c.fila.obterJob(inicio.jobId)
    expect(jobRoteiroDepois?.status).toBe("pronto")
    expect(jobRoteiroDepois?.custoRealCentavos).toBe(40) // real DEPOIS

    // ── tick 2: job render → slides html + 1 PNG por slide + B-rolls
    await tick(c)
    const jobRenderDepois = await c.fila.obterJob(jobRender.id)
    expect(jobRenderDepois?.status).toBe("pronto")
    expect(jobRenderDepois?.custoRealCentavos).toBe(36) // 3 imagens × 12, real DEPOIS

    // fake: exatamente 1 PNG por slide; sem pedido de URL (30s não tem demo)
    expect(c.executor.pedidos).toHaveLength(4)
    expect(c.executor.pedidos.map((p) => p.rotulo)).toEqual(["slide1", "slide2", "slide3", "slide4"])
    expect(c.executor.pedidos.every((p) => p.largura === 1920 && p.altura === 1080)).toBe(true)
    expect(c.executor.transporte).toBe("fake")

    // ── assets: tudo gravado, hash ÚNICO, origem=job, tipo coerente
    const assets = [...c.arte.assets.values()]
    const hashes = assets.map((a) => a.hash)
    expect(new Set(hashes).size).toBe(hashes.length)
    for (const a of assets) {
      expect(c.arte.entradasAsset.get(a.id)?.origem).toBe("job")
      expect(a.url).not.toMatch(/^pendente:/)
    }
    const porTipo = new Map<string, number>()
    for (const a of assets) {
      const t = c.arte.entradasAsset.get(a.id)?.tipo ?? "?"
      porTipo.set(t, (porTipo.get(t) ?? 0) + 1)
    }
    expect(porTipo.get("roteiro")).toBe(1)
    expect(porTipo.get("slide_html")).toBe(4)
    expect(porTipo.get("imagem")).toBe(7) // 4 PNG de slide + 3 B-roll

    // ── peça: estado, custo por etapa e metadados de render
    const peca = c.arte.pecas.get(inicio.pecaId)!
    expect(peca.status).toBe("gerando") // etapa B (TTS/montage) continua daqui
    const meta = peca.metadados as Record<string, any>
    expect(meta.render).toMatchObject({ concluido: true, transporte: "fake" })
    expect(meta.render.pngs).toHaveLength(4)
    expect(meta.render.brolls).toHaveLength(3)
    expect(meta.custo.porEtapa.map((e: { etapa: string }) => e.etapa)).toEqual(["roteiro", "render"])
    expect(meta.custo.porEtapa[0]).toMatchObject({ estimadoCentavos: 40, realCentavos: 40 })
    expect(meta.custo.porEtapa[1]).toMatchObject({ estimadoCentavos: 36, realCentavos: 36 })
    expect(meta.provedor.roteiro).toMatchObject({ id: llm.id, modelo: "stub-llm" })

    // rastro de eventos por job
    expect((c.arte.eventosPipeline.get(inicio.jobId) ?? []).map((e) => e.tipo)).toContain(
      "video.roteiro_pronto",
    )
    expect((c.arte.eventosPipeline.get(jobRender.id) ?? []).map((e) => e.tipo)).toContain(
      "video.render_pronto",
    )
  })

  it("brand kit de /config entra nos parâmetros do adapter de B-roll; sem brandkit, entrada inalterada (subtarefa 7 — REQ-F-037)", async () => {
    const BRANDKIT = { paleta: { primaria: "#0E7C7B", destaque: "#F59E0B" }, tom: "direto" }
    const c = cenarioVideo({
      briefs: [briefVideo()],
      configuracoes: { brandkit: BRANDKIT },
    })
    await semearLinhas(c)
    await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c) // roteiro → job render
    await tick(c) // render → B-rolls pelo adapter image

    // video_30s: 3 shots flux_broll — todos recebem o kit do config.
    expect(c.chamadasBroll).toHaveLength(3)
    for (const b of c.chamadasBroll) {
      expect(b.parametros).toMatchObject({ brandkit: BRANDKIT, paleta: BRANDKIT.paleta })
      expect(b.parametros?.size).toBe("1024x1024") // demais chaves preservadas
    }

    // Sem brandkit gravado → mesma entrada de antes (comportamento atual).
    const c2 = cenarioVideo({ briefs: [briefVideo({ id: 11 })] })
    await semearLinhas(c2)
    await c2.pipeline.iniciar({ projetoId: PROJETO, briefId: 11 })
    await tick(c2)
    await tick(c2)
    expect(c2.chamadasBroll.length).toBeGreaterThan(0)
    for (const b of c2.chamadasBroll) {
      expect(b.parametros).toEqual({ size: "1024x1024" })
    }
  })

  it("artefatos idênticos em duas peças: dedup por hash, zero uploads novos na rev irmã", async () => {
    const c = cenarioVideo({ briefs: [briefVideo(), briefVideo({ id: 13, titulo: "Peça irmã" })] })
    await semearLinhas(c)
    const a1 = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c)
    await tick(c)
    const uploadsAteA1 = c.storage.chamadas
    const a2 = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 13 })
    await tick(c)
    await tick(c)
    expect(a2.pecaId).not.toBe(a1.pecaId)
    // mesmos bytes → mesmo hash → reuso total: nenhum upload novo
    expect(c.storage.chamadas).toBe(uploadsAteA1)
    const hashes = [...c.arte.assets.values()].map((x) => x.hash)
    expect(new Set(hashes).size).toBe(hashes.length)
    // e as duas peças apontam para os mesmos assets de slide
    const m1 = (c.arte.pecas.get(a1.pecaId)!.metadados as Record<string, any>).render.pngs
    const m2 = (c.arte.pecas.get(a2.pecaId)!.metadados as Record<string, any>).render.pngs
    expect(m2).toEqual(m1)
  })
})

// ============================================================================
// video_60s com demo real §3b (DEMO_URL vinda de env/config)
// ============================================================================

describe("PipelineVideo — video_60s com demo real (§3b método A)", () => {
  const cenario60 = (opts: { env?: Record<string, string | undefined>; configuracoes?: CenarioVideo["arte"] extends never ? never : Record<string, Record<string, unknown>> } = {}) =>
    cenarioVideo({
      roteiro: FRASES_60S,
      briefs: [briefVideo({ formato: "video_60s" })],
      env: opts.env,
      configuracoes: opts.configuracoes,
    })

  it("beat 6 vira captura da DEMO_URL; print entra no slide como <img> data-URL e vira asset", async () => {
    const c = cenario60({ env: { DEMO_URL: "https://isa.example.com/demo" } })
    await semearLinhas(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c) // roteiro
    await tick(c) // render

    const roteiro = assetPor(c, (tipo) => tipo === "roteiro")!
    const json = JSON.parse(
      c.storage.objetos.get(chavePorArquivo(c, roteiro.asset.id, "roteiro.json"))!.toString("utf8"),
    )
    expect(json.shots[5].tipo).toBe("demo")
    expect(json.shots).toHaveLength(9) // 8 frases + CTA

    // executor recebeu a URL CONFIGURADA (não hardcoded) + 9 capturas html
    const deUrl = c.executor.pedidos.filter((p) => p.url)
    expect(deUrl).toHaveLength(1)
    expect(deUrl[0]).toMatchObject({ rotulo: "demo6", url: "https://isa.example.com/demo" })
    expect(c.executor.pedidos.filter((p) => p.html)).toHaveLength(9)

    // slide6 embute o print como data URL
    const chaveSlide6 = [...c.storage.objetos.keys()].find((k) => k.endsWith("/slide6.html"))!
    const html = c.storage.objetos.get(chaveSlide6)!.toString("utf8")
    expect(html).toContain('<img src="data:image/png;base64,')
    // regressão task p17-1297: slide sem texto do roteiro — a demo mantém o
    // print + legenda-demo; nada de `.frase`/kicker (a voz vive na legenda ASS).
    expect(html).toContain("legenda-demo")
    expect(html).not.toContain('class="frase')
    expect(html).not.toContain("Demostração real")

    // asset do print demo existe, origem=job, hash dos bytes gravados
    const demo = assetPor(c, (_t, _tema, tags) => tags.includes("demo"))!
    expect(demo).toBeTruthy()
    expect(demo.entrada.origem).toBe("job")
    const chaveDemo = chavePorArquivo(c, demo.asset.id, "demo6.png")
    expect(demo.asset.hash).toBe(sha(c.storage.objetos.get(chaveDemo)!))

    const meta = c.arte.pecas.get(inicio.pecaId)!.metadados as Record<string, any>
    expect(meta.render.demos).toEqual([demo.asset.id])
    expect(meta.render.brolls).toHaveLength(7)
    expect(meta.render.pngs).toHaveLength(9)
  })

  it("sem DEMO_URL configurada: alerta + slide de fallback textual (nunca HTML quebrado)", async () => {
    const c = cenario60()
    await semearLinhas(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c)
    await tick(c)
    expect(c.executor.pedidos.some((p) => p.url)).toBe(false)
    const meta = c.arte.pecas.get(inicio.pecaId)!.metadados as Record<string, any>
    expect(meta.render.demos).toHaveLength(0)
    expect(meta.render.alertas.join(" ")).toContain("DEMO_URL não configurada")
    const chaveSlide6 = [...c.storage.objetos.keys()].find((k) => k.endsWith("/slide6.html"))!
    const html = c.storage.objetos.get(chaveSlide6)!.toString("utf8")
    expect(html).not.toContain("data:image/png;base64")
    expect(html).toContain("A tela real da Isa respondendo moradores")
  })

  it("DEMO_URL do config (banco) também vale quando env está ausente", async () => {
    const c = cenario60({ configuracoes: { "demo.url": { url: "https://painel.config.exemplo/isa" } } })
    await semearLinhas(c)
    await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c)
    await tick(c)
    expect(c.executor.pedidos.find((p) => p.url)?.url).toBe("https://painel.config.exemplo/isa")
  })
})

// ============================================================================
// task p17: `parametros` da linha image do /config (ex.: workflow comfyui)
// entram na base do merge do adapter de B-roll (precedência linha < size <
// brandkit), como o pipeline de arte já faz (`mesclarParametrosArte`).
// ============================================================================

describe("PipelineVideo — parametros.workflow da linha image (§3a/§7)", () => {
  it("linha image com parametros → adapter de B-roll recebe o workflow da linha (precedência linha < computados < brandkit)", async () => {
    const BRANDKIT = { paleta: { primaria: "#0E7C7B" }, tom: "direto" }
    const c = cenarioVideo({
      briefs: [briefVideo()],
      configuracoes: { brandkit: BRANDKIT },
    })
    await semearLinhas(c, {
      parametrosImage: {
        workflow: { "3": { class_type: "KSampler", inputs: { seed: 42 } } },
        noPrompt: "",
        largura: 1280,
        altura: 720,
      },
    })
    await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c) // roteiro → job render (provider = linha image)
    await tick(c) // render → B-rolls pelo adapter image

    // video_30s: 3 shots flux_broll — todos herdam os parametros da linha.
    expect(c.chamadasBroll).toHaveLength(3)
    for (const b of c.chamadasBroll) {
      expect(b.parametros).toMatchObject({
        workflow: { "3": { class_type: "KSampler", inputs: { seed: 42 } } },
        noPrompt: "",
        largura: 1280,
        altura: 720,
        // computados vencem a linha: size do formato continua valendo.
        size: "1024x1024",
        // brandkit vencem tudo (mesma precedência de mesclarParametrosArte).
        brandkit: BRANDKIT,
        paleta: BRANDKIT.paleta,
      })
    }

    // e o render conclui com B-roll (não degrada para slide) — §7 tem corte.
    const pecaId = [...c.arte.pecas.keys()][0]!
    const meta = (c.arte.pecas.get(pecaId)!.metadados as Record<string, any>).render
    expect(meta.concluido).toBe(true)
    expect(meta.brolls).toHaveLength(3)
    expect(meta.alertas.filter((a: string) => a.includes("broll"))).toHaveLength(0)
  })

  it("linha image sem parametros → comportamento anterior (size puro; sem brandkit, entrada inalterada)", async () => {
    const c = cenarioVideo({ briefs: [briefVideo({ id: 21 })] })
    await semearLinhas(c) // sem parametrosImage = linha sem parametros
    await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 21 })
    await tick(c)
    await tick(c)
    expect(c.chamadasBroll.length).toBeGreaterThan(0)
    for (const b of c.chamadasBroll) {
      expect(b.parametros).toEqual({ size: "1024x1024" })
    }
    const pecaId = [...c.arte.pecas.keys()][0]!
    const meta = (c.arte.pecas.get(pecaId)!.metadados as Record<string, any>).render
    expect(meta.concluido).toBe(true)
    expect(meta.brolls.length).toBeGreaterThan(0)
  })

  it("mesclarParametrosVideo — precedência linha < computados < brandkit; linha inválida = base vazia", () => {
    const computados = { size: "1024x1024" }
    const brandkit = { paleta: { primaria: "#0E7C7B" } }
    const merged = mesclarParametrosVideo(
      { workflow: { n: 1 }, size: "linha-vence-computados?nao", noPrompt: "" },
      computados,
      brandkit,
    )
    expect(merged).toMatchObject({
      workflow: { n: 1 },
      noPrompt: "",
      size: "1024x1024", // computados vencem a linha
      paleta: { primaria: "#0E7C7B" }, // brandkit vence tudo
    })
    expect(mesclarParametrosVideo(null, computados, null)).toEqual({ size: "1024x1024" })
    expect(mesclarParametrosVideo(undefined, computados, undefined)).toEqual({ size: "1024x1024" })
    expect(
      mesclarParametrosVideo([] as unknown as Record<string, unknown>, computados, null),
    ).toEqual({ size: "1024x1024" })
    expect(
      mesclarParametrosVideo("workflow" as unknown as Record<string, unknown>, computados, null),
    ).toEqual({ size: "1024x1024" })
  })
})

// ============================================================================
// Falhas: retry da fila, degradação de B-roll, peça falho + notificação
// ============================================================================

describe("PipelineVideo — política de falha", () => {
  it("roteiro lixo: retry 2× → job falho, peça falho com motivo da etapa, notificação ao Admin", async () => {
    const c = cenarioVideo({ roteiro: ROTEIRO_LIXO, briefs: [briefVideo()] })
    await semearLinhas(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    for (let i = 0; i < 3; i += 1) await tick(c)
    const job = await c.fila.obterJob(inicio.jobId)
    expect(job?.status).toBe("falho")
    expect(job?.attempt).toBe(3) // 1 + 2 retries (maxAttempts=2 — fila nunca trava)
    const peca = c.arte.pecas.get(inicio.pecaId)!
    expect(peca.status).toBe("falho")
    const falha = (peca.metadados as Record<string, any>).falha
    expect(falha.etapa).toBe("roteiro")
    expect(falha.motivo).toMatch(/\[roteiro\]/)
    expect(c.notificacoes.length).toBeGreaterThanOrEqual(1)
    expect(jobsDaFila(c, "render")).toHaveLength(0) // nada encadeado a partir do lixo
  })

  it("falha de uma peça não trava a fila: peça seguinte no mesmo worker conclui", async () => {
    const c = cenarioVideo({
      // seletivo por conteúdo do prompt: só a peça ruim recebe lixo
      roteiro: ({ prompt }) =>
        prompt.includes("Segunda peça") ? FRASES_30S : ROTEIRO_LIXO,
      briefs: [briefVideo(), briefVideo({ id: 21, titulo: "Segunda peça" })],
    })
    await semearLinhas(c)
    const ruim = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    const boa = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 21 })
    for (let i = 0; i < 5; i += 1) await tick(c)
    expect((await c.fila.obterJob(ruim.jobId))?.status).toBe("falho")
    expect((await c.fila.obterJob(boa.jobId))?.status).toBe("pronto")
    const metaBoa = (c.arte.pecas.get(boa.pecaId)!.metadados as Record<string, any>)
    expect(metaBoa.render.concluido).toBe(true)
  })

  it("B-roll com erro PERMANENTE: degrada para slides, render conclui com alerta, custo real 0", async () => {
    const c = cenarioVideo({ broll: "permanente", briefs: [briefVideo()] })
    await semearLinhas(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c)
    await tick(c)
    const peca = c.arte.pecas.get(inicio.pecaId)!
    const meta = peca.metadados as Record<string, any>
    expect(peca.status).toBe("gerando")
    expect(meta.render.concluido).toBe(true)
    expect(meta.render.brolls).toHaveLength(0)
    expect(meta.render.alertas.join(" ").toLowerCase()).toContain("provider falhou em definitivo")
    expect(jobsDaFila(c, "render")[0]!.custoRealCentavos).toBe(0) // nada cobrado
    expect(meta.render.pngs).toHaveLength(4) // slides seguiram
  })

  it("B-roll transitório na 1ª chamada: job retria e slides determinísticos são dedupados", async () => {
    const c = cenarioVideo({ broll: "transitorio1", briefs: [briefVideo()] })
    await semearLinhas(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c) // roteiro ok
    await tick(c) // render: 1ª chamada de broll explode → transitório
    const jobRender = jobsDaFila(c, "render")[0]!
    expect(jobRender.status).not.toBe("pronto")
    const uploadsAte1 = c.storage.chamadas
    await tick(c) // retry: broll ok
    expect((await c.fila.obterJob(jobRender.id))?.status).toBe("pronto")
    // slides idênticos na tentativa 2 → dedup por hash: só os B-rolls subiram
    expect(c.storage.chamadas).toBeLessThan(uploadsAte1 + 9)
    const pngsSlide = [...c.arte.assets.values()].filter(
      (a) => (c.arte.entradasAsset.get(a.id)?.tags ?? []).includes("slide_png"),
    )
    expect(pngsSlide).toHaveLength(4) // não duplicou
    const meta = c.arte.pecas.get(inicio.pecaId)!.metadados as Record<string, any>
    expect(meta.render.brolls.length).toBeGreaterThanOrEqual(1)
  })
})

// ============================================================================
// Revisão (rev+1), convivência com jobs alheios e utilitários
// ============================================================================

describe("PipelineVideo — revisão, convivência e utilitários", () => {
  it("rev 2 a partir de peça recusada: peça/job novos e rev 1 intacta", async () => {
    const c = cenarioVideo({ briefs: [briefVideo()] })
    await semearLinhas(c)
    const r1 = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await tick(c)
    await tick(c)
    await c.arte.transicionarPeca(r1.pecaId, { de: ["gerando"], para: "em_revisao" })
    const r2 = await c.pipeline.iniciar({
      projetoId: PROJETO,
      briefId: 10,
      rev: 2,
      pecaOrigemId: r1.pecaId,
    })
    expect(r2.pecaId).not.toBe(r1.pecaId)
    expect(c.arte.pecas.get(r2.pecaId)).toMatchObject({ rev: 2, pecaOrigemId: r1.pecaId })
    expect(c.arte.pecas.get(r1.pecaId)!.rev).toBe(1) // imutável
    await tick(c)
    await tick(c)
    const meta2 = c.arte.pecas.get(r2.pecaId)!.metadados as Record<string, any>
    expect(meta2.render.concluido).toBe(true)
    expect(meta2.custo.porEtapa.length).toBe(2) // custos da rev 2 não poluem a rev 1
  })

  it("job sem marcador de vídeo passa pelo caminho padrão do worker (sem sequestro)", async () => {
    const c = cenarioVideo({ briefs: [] })
    const { image } = await semearLinhas(c)
    const { job } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(image.id),
      modelo: "stub-broll",
      prompt: "arte comum, não vídeo",
      rev: 1,
      entrada: { quantidade: 1 },
    })
    await tick(c)
    const depois = await c.fila.obterJob(job.id)
    expect(depois?.status).toBe("pronto")
    expect(depois?.custoRealCentavos).toBe(12)
  })

  it("prompt override do pedido vence o template e a meta viaja no job", async () => {
    const c = cenarioVideo({ briefs: [briefVideo()] })
    await semearLinhas(c)
    const inicio = await c.pipeline.iniciar({
      projetoId: PROJETO,
      briefId: 10,
      prompt: "Reescreva citando cobertura noturna, sem mencionar preço.",
    })
    const detalhe = await c.jobs.obterDetalhe(inicio.jobId)
    expect(detalhe?.prompt).toContain("Reescreva citando cobertura noturna")
    const meta = lerMetaPipelineVideo(detalhe?.entrada as Record<string, unknown>)
    expect(meta?.formato).toBe("video_30s")
    expect(meta?.utm.query).toContain("utm_campaign=atendente-virtual")
  })

  it("lerMetaPipelineVideo: só meta de vídeo materializa handler", () => {
    expect(lerMetaPipelineVideo({ pipeline: { origem: "arte", pecaId: 1 } })).toBeNull()
    expect(lerMetaPipelineVideo(null)).toBeNull()
    expect(
      lerMetaPipelineVideo({ pipeline: { origem: "video", pecaId: 3, formato: "video_30s" } })?.pecaId,
    ).toBe(3)
    expect(
      lerMetaPipelineVideo({ pipeline: { origem: "video", pecaId: 3, formato: "carrossel" } }),
    ).toBeNull()
  })

  it("textoDoArtefatoLlm cobre os formatos de resposta dos adapters", () => {
    expect(textoDoArtefatoLlm("oi")).toBe("oi")
    expect(textoDoArtefatoLlm({ response: "a" })).toBe("a")
    expect(textoDoArtefatoLlm({ choices: [{ message: { content: "b" } }] })).toBe("b")
    expect(textoDoArtefatoLlm([{ text: "c" }])).toBe("c")
    expect(textoDoArtefatoLlm({ nada: 1 })).toBe("")
    expect(textoDoArtefatoLlm(null)).toBe("")
  })
})
