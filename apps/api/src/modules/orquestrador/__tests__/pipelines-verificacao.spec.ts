// @vitest-environment node
/**
 * Subtarefa 7 — verificação obrigatória §7/§11 como gate de `pronta`.
 *
 * Cobre os critérios de aceite:
 *  - guard `podeMarcarPronta`: vídeo sem verificação OK permanece FORA de
 *    `pronta` mesmo com todos os jobs de etapa prontos (tentativa de forçar é
 *    bloqueada) — UC-02;
 *  - o handler pega e marca fail: duração divergente da timeline, ausência de
 *    stream de áudio, shot sem corte no offset, item de conteúdo faltante —
 *    com a ação correta (remontagem regenerável × peça `falho`);
 *  - relatório §11 completo persistido em `pecas.metadados.checklist` com rev
 *    + timestamp, legível (criterio/esperado/obtido/motivo por item) e
 *    resultado por item em `jobs.logs`;
 *  - peça publicada/imutável não é re-verificável; verificação sempre aponta
 *    para a rev corrente;
 *  - E2E com ffmpeg real (fixtures mp4 sintéticos, skip condicionado à
 *    ferramenta) medindo ffprobe/scene/astats de verdade;
 *  - custo estimado antes (0) e real depois (0) no job — etapa local.
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { describe, expect, it, vi } from "vitest"

import { MemoriaFilaRepositorio } from "../../../common/fila"
import { FalhaPermanenteError } from "../../../common/fila/tipos"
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
import { NotificadorFalhaAdmin } from "../notificador-falha"
import { OrquestradorWorker, type OrquestradorWorkerOpcoes } from "../orquestrador-worker"
import { CHAVE_META_PIPELINE, resolvedorArteComMemoria as resolvedorArte } from "../pipelines/arte"
import {
  RepositorioPipelineArteMemoria,
  type BriefArte,
} from "../pipelines/arte.repositorio"
import { CTA_PADRAO, type ShotRoteiro } from "../pipelines/video/roteiro"
import {
  montarConfigRender,
  pngSolido,
  RenderExecutorLocal,
  type PedidoMidia,
} from "../pipelines/video/render-executor"
import {
  CHAVE_CONFIG_VERIFICACAO,
  CHAVE_META_VERIFICACAO,
  PipelineVerificacao,
  lerEspelhoChecklist,
  podeMarcarPronta,
  marcarProntaValidada,
  type EspelhoChecklist,
  type MetaJobVerificacao,
} from "../pipelines/verificacao"

const PROJETO = 97
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const assentar = () => sleep(3)

// ============================================================================
// Fixtures de medição (stub do RenderExecutor — determinístico)
// ============================================================================

/** MP4 mínimo com box order real: ftyp → moov → mdat (faststart). */
const MP4_FASTSTART = (() => {
  const buf = Buffer.alloc(24)
  buf.writeUInt32BE(8, 0)
  buf.write("ftyp", 4)
  buf.writeUInt32BE(8, 8)
  buf.write("moov", 12)
  buf.writeUInt32BE(8, 16)
  buf.write("mdat", 20)
  return buf
})()

const MP4_SEM_FASTSTART = (() => {
  const buf = Buffer.alloc(24)
  buf.writeUInt32BE(8, 0)
  buf.write("ftyp", 4)
  buf.writeUInt32BE(8, 8)
  buf.write("mdat", 12) // mdat ANTES de moov
  buf.writeUInt32BE(8, 16)
  buf.write("moov", 20)
  return buf
})()

interface ProbeOpcoes {
  duracaoS?: number
  semAudio?: boolean
  largura?: number
  altura?: number
  fps?: string
  pixFmt?: string
}

function saidaProbe(o: ProbeOpcoes = {}): string {
  const dur = String((o.duracaoS ?? 3.8).toFixed(6))
  const streams: unknown[] = [
    {
      codec_type: "video",
      codec_name: "h264",
      width: o.largura ?? 1920,
      height: o.altura ?? 1080,
      pix_fmt: o.pixFmt ?? "yuv420p",
      avg_frame_rate: o.fps ?? "25/1",
      duration: dur,
    },
  ]
  if (!o.semAudio) {
    streams.push({ codec_type: "audio", codec_name: "aac", duration: dur })
  }
  return JSON.stringify({ streams, format: { duration: dur } })
}

const CORTE_EM_1200 = "frame:0 pts:30 pts_time:1.200000\nlavfi.scene_score=0.050000 lavfi.scene_score=0.050000\n"
const SEM_CORTE = "frame:0 pts:0 pts_time:0.000000\n" // linha sem pts em janela relevante? não: pts 0 fora de [800,2400]
const RMS_OK = "packet:0 pts:0 pts_time:0.001\nlavfi.astats.Overall.RMS_level=-70.1\npacket:9 pts:9\nlavfi.astats.Overall.RMS_level=-20.3\n"
const RMS_SILENCIO = "packet:0 pts:0 pts_time:0.001\nlavfi.astats.Overall.RMS_level=-inf\n"

function executorStub(saidas: [string, string, string], mp4: Buffer = MP4_FASTSTART) {
  const pedidos: PedidoMidia[] = []
  return {
    transporte: "local" as const,
    capturar: async () => ({ arquivos: {} }),
    executarMidia: async (p: PedidoMidia) => {
      pedidos.push(p)
      return { transporte: "local" as const, saidas, arquivos: {} }
    },
    /** Bytes "baixados" o quando o teste quiser controlar presença do mp4. */
    mp4,
    pedidos,
  }
}

// ============================================================================
// Cenário
// ============================================================================

function briefVideo(id: number, formato: string): BriefArte {
  return {
    id,
    titulo: "A portaria que nunca dorme",
    tema: "atendente virtual para condomínios",
    objetivo: "atrair",
    formato,
    status: "aprovado_geracao",
    campanhaId: 1,
    canalId: 1,
    observacoes: null,
    modeloOverrides: null,
  }
}

/** Timeline canônica dos testes: 2 ramos, xfade 800ms, off em 1200ms, total 3800ms. */
const TIMELINE_OK = {
  offsetsMs: [1200],
  atrasosMs: [0, 1200],
  totalMs: 3800,
  fMs: 800,
  fps: 25,
  duracoesRamosMs: [2000, 2600],
  respiroFinalMs: 1800,
}

const SHOTS_OK: ShotRoteiro[] = [
  { tipo: "slide", frase: "A portaria não dá conta do volume de chamados.", duracaoEstimada: 2 },
  { tipo: "demo", frase: CTA_PADRAO, duracaoEstimada: 2.6 },
]

function cenarioV(opts: { configuracoes?: Record<string, Record<string, unknown>> } = {}) {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)

  const notificacoes: unknown[] = []
  const notificador = new NotificadorFalhaAdmin({
    usuarioAdminId: null,
    resolvedorJobs: new ResolvedorJobsMemoria(jobs),
  })
  notificador.notificarFalha = vi.fn(async (args: unknown) => {
    notificacoes.push(args)
  })

  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )
  const arte = new RepositorioPipelineArteMemoria({
    canais: [{ id: 1, tipo: "youtube", nome: "Global Tips" }],
    campanhas: [{ id: 1, nome: "Atendente Virtual", utmCampaign: "atendente-virtual" }],
    briefs: [briefVideo(10, "video_30s"), briefVideo(11, "video_60s")],
    configuracoes: opts.configuracoes ?? {},
  })
  const storage = {
    objetos: new Map<string, Buffer>(),
    async gravarAsset(assetId: number, arquivo: string, fonte: Readable) {
      const partes: Buffer[] = []
      for await (const pedaco of fonte) partes.push(Buffer.from(pedaco as Uint8Array))
      const chave = `asset/${assetId}/${arquivo}`
      this.objetos.set(chave, Buffer.concat(partes))
      return { chave }
    },
    async baixar(chave: string) {
      const buf = this.objetos.get(chave)
      if (!buf) throw new Error(`objeto ausente: ${chave}`)
      return { meta: {}, stream: Readable.from(buf) }
    },
  }

  const stub = executorStub([saidaProbe(), CORTE_EM_1200, RMS_OK])
  const pipeline = new PipelineVerificacao({
    arte: resolvedorArte(arte),
    enfileirador,
    storage,
    filas: new ResolvedorFilasMemoria(fila),
    env: { RENDER_TRANSPORT: "local" },
    criarExecutor: () => stub as never,
  })

  let t = 1_700_000_000_000
  const worker = new OrquestradorWorker(
    { projetoId: PROJETO, fila, registry, jobs, notificador },
    {
      workerId: "WV",
      agora: () => new Date(t),
      pollIntervalMs: 100_000,
      backoffBaseMs: 1000,
      backoffFator: 2,
      leaseDuracaoMs: 60_000,
      heartbeatIntervalMs: 100_000,
    } satisfies OrquestradorWorkerOpcoes,
  )
  pipeline.registrarNo(worker)
  // Handler fake de `montagem`: sucesso trivial p/ exercitar o hook pós-sucesso
  // (pipeline de montagem de verdade é da subtarefa 6 — não re-testada aqui).
  worker.registrarHandler("montagem", () => undefined)

  const metaVideo = (pecaId: number, rev = 1, formato = "video_30s") => ({
    origem: "video" as const,
    pecaId,
    briefId: formato === "video_60s" ? 11 : 10,
    rev,
    formato,
    canalId: 1,
    campanhaId: 1,
    resolucao: { largura: 1920, altura: 1080 },
    utm: {
      source: "youtube",
      campaign: "atendente-virtual",
      content: `peca-${pecaId}`,
      query: "",
      shortlink: null,
    },
    frases: SHOTS_OK.map((s) => s.frase),
    shots: SHOTS_OK,
  })

  async function semearPecaVideo(
    overrides: {
      status?: string
      rev?: number
      formato?: string
      metadados?: Record<string, unknown>
      mp4?: Buffer
    } = {},
  ): Promise<number> {
    const formato = overrides.formato ?? "video_30s"
    const pecaId = await arte.criarPeca({
      briefId: formato === "video_60s" ? 11 : 10,
      rev: overrides.rev ?? 1,
      formato,
      status: overrides.status ?? "em_revisao",
      canalId: 1,
      metadados: overrides.metadados ?? {},
    })
    const chave = `asset/900/peca${pecaId}-rev${overrides.rev ?? 1}.mp4`
    storage.objetos.set(chave, overrides.mp4 ?? MP4_FASTSTART)
    const peca = arte.pecas.get(pecaId)!
    peca.artefinalUrl = chave
    if (Object.keys(overrides.metadados ?? {}).length === 0) {
      peca.metadados = {
        roteiro: { shots: SHOTS_OK },
        render: {
          concluido: true,
          transporte: "local",
          resolucao: { largura: 1920, altura: 1080 },
          pngs: [1, 2],
          brolls: [{ arquivo: "broll1.png", assetId: 3, shot: 1 }],
          demos: [{ arquivo: "demo2.png", assetId: 4, shot: 2 }],
          alertas: [],
        },
        timeline: TIMELINE_OK,
        montagem: {
          concluido: true,
          resolucao: { largura: 1920, altura: 1080 },
          verificacao: { ok: true },
        },
        utm: metaVideo(pecaId, overrides.rev ?? 1, formato).utm,
      }
    }
    return pecaId
  }

  async function enfileirarVerificacao(pecaId: number, rev = 1, formato = "video_30s") {
    const meta: MetaJobVerificacao = {
      origem: "verificacao",
      pecaId,
      briefId: formato === "video_60s" ? 11 : 10,
      rev,
      formato,
      video: formato === "arte" ? null : metaVideo(pecaId, rev, formato),
      especificacao: null,
      motivo: "recheck",
    }
    const enfileirado = await enfileirador.enfileirarJob(PROJETO, {
      tipo: "verificacao",
      briefId: meta.briefId,
      provider: null,
      modelo: null,
      prompt: `verificação §7/§11 peça ${pecaId} rev ${rev}`,
      rev,
      entrada: {
        prompt: `verificação §7/§11 peça ${pecaId} rev ${rev}`,
        quantidade: 1,
        [CHAVE_META_VERIFICACAO]: meta,
      } as never,
    })
    return enfileirado
  }

  async function tick() {
    const executado = await worker.tick()
    await worker.aguardarExecuções()
    await assentar()
    return executado
  }

  return {
    fila,
    jobs,
    enfileirador,
    arte,
    storage,
    pipeline,
    worker,
    notificacoes,
    stub,
    metaVideo,
    semearPecaVideo,
    enfileirarVerificacao,
    tick,
    avançar: (ms: number) => {
      t += ms
    },
  }
}

function espelhoDaPeca(c: ReturnType<typeof cenarioV>, pecaId: number): EspelhoChecklist | null {
  return lerEspelhoChecklist((c.arte.pecas.get(pecaId)!.metadados ?? {}).checklist)
}

// ============================================================================
// 1) Guard de estado
// ============================================================================

describe("podeMarcarPronta — gate §7/§11 da transição 'pronta' (UC-02)", () => {
  it("vídeo com TODOS os jobs de etapa prontos mas SEM verificação fica fora de 'pronta' (forçar é bloqueado)", async () => {
    const c = cenarioV()
    const pecaId = await c.semearPecaVideo()
    // estado de "etapas todas ok": montagem concluída, peça em em_revisao.
    const gate = await podeMarcarPronta(
      { repo: c.arte, obterJob: (id) => c.fila.obterJob(id) },
      pecaId,
      1,
    )
    expect(gate.ok).toBe(false)
    expect(gate.motivos.join("; ")).toMatch(/sem checklist/)

    // Tentativa de forçar via helper oficial não transiciona.
    const forzado = await marcarProntaValidada(
      { repo: c.arte, obterJob: (id) => c.fila.obterJob(id) },
      pecaId,
      1,
    )
    expect(forzado.ok).toBe(false)
    expect(c.arte.pecas.get(pecaId)!.status).toBe("em_revisao")
  })

  it("bloqueia espelho reprovado, rev desatualizada, trilha inline em vídeo e job trilha forjado", async () => {
    const c = cenarioV()

    // espelho ok=false
    const p1 = await c.semearPecaVideo({
      metadados: {
        checklist: {
          rev: 1,
          origem: "job_verificacao",
          jobId: 12345,
          em: new Date().toISOString(),
          formato: "video_30s",
          ok: false,
          itens: [
            { id: "duracao", criterio: "d", esperado: 1, obtido: 2, pass: false, regeneravel: true },
          ],
          resumo: { reprovados: ["duracao"], motivos: ["duracao divergente"] },
        },
      },
    })
    const g1 = await podeMarcarPronta({ repo: c.arte }, p1, 1)
    expect(g1.ok).toBe(false)
    expect(g1.motivos.join("; ")).toMatch(/reprovada/)

    // rev do espelho ≠ rev corrente da peça
    const p2 = await c.semearPecaVideo({
      rev: 1,
      metadados: {
        checklist: {
          rev: 1,
          origem: "job_verificacao",
          jobId: 1,
          em: "2026-12-05T00:00:00.000Z",
          formato: "video_30s",
          ok: true,
          itens: [{ id: "duracao", criterio: "d", esperado: 1, obtido: 1, pass: true, regeneravel: true }],
          resumo: { reprovados: [], motivos: [] },
        },
      },
    })
    c.arte.pecas.get(p2)!.rev = 2 // recusa bumpou a rev
    const g2 = await podeMarcarPronta({ repo: c.arte }, p2, 2)
    expect(g2.ok).toBe(false)
    expect(g2.motivos.join("; ")).toMatch(/rev 1 ≠ rev corrente 2|≠ rev corrente/)

    // vídeo com trilha inline_arte não serve de gate
    const p3 = await c.semearPecaVideo({
      metadados: {
        checklist: {
          rev: 1,
          origem: "inline_arte",
          jobId: 9,
          em: "2026-12-05T00:00:00.000Z",
          formato: "video_30s",
          ok: true,
          itens: [{ id: "x", criterio: "x", esperado: 1, obtido: 1, pass: true, regeneravel: false }],
          resumo: { reprovados: [], motivos: [] },
        },
        verificacao: { ok: true },
      },
    })
    const g3 = await podeMarcarPronta({ repo: c.arte }, p3, 1)
    expect(g3.ok).toBe(false)
    expect(g3.motivos.join("; ")).toMatch(/exige job 'verificacao'/)

    // espelho aponta para job real mas de OUTRO tipo (trilha forjada)
    const enqMont = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "montagem",
      briefId: 10,
      provider: null,
      modelo: null,
      prompt: "iscas de trilha",
      rev: 1,
      entrada: { prompt: "iscas", quantidade: 1 } as never,
    })
    const p4 = await c.semearPecaVideo({
      metadados: {
        checklist: {
          rev: 1,
          origem: "job_verificacao",
          jobId: enqMont.job.id,
          em: "2026-12-05T00:00:00.000Z",
          formato: "video_30s",
          ok: true,
          itens: [{ id: "x", criterio: "x", esperado: 1, obtido: 1, pass: true, regeneravel: true }],
          resumo: { reprovados: [], motivos: [] },
        },
      },
    })
    const g4 = await podeMarcarPronta({ repo: c.arte, obterJob: (id) => c.fila.obterJob(id) }, p4, 1)
    expect(g4.ok).toBe(false)
    expect(g4.motivos.join("; ")).toMatch(/é "montagem", não "verificacao"/)
  })

  it("permite: vídeo com job verificacao 'pronto' na rev corrente; arte inline no tick do próprio job", async () => {
    const c = cenarioV()
    const pecaId = await c.semearPecaVideo()
    const enq = await c.enfileirarVerificacao(pecaId)
    await c.tick() // job roda com stubs → pronta
    expect(c.arte.pecas.get(pecaId)!.status).toBe("pronta")
    const gate = await podeMarcarPronta(
      { repo: c.arte, obterJob: (id) => c.fila.obterJob(id) },
      pecaId,
      1,
    )
    expect(gate.ok).toBe(true)
    expect(gate.espelho?.origem).toBe("job_verificacao")
    expect(gate.espelho?.jobId).toBe(enq.job.id)
  })

  it("peça publicada/imutável nunca é 'pronta' de novo", async () => {
    const c = cenarioV()
    const pecaId = await c.semearPecaVideo({ status: "publicada" })
    const gate = await podeMarcarPronta({ repo: c.arte }, pecaId, 1)
    expect(gate.ok).toBe(false)
    expect(gate.motivos.join("; ")).toMatch(/imutável/)
    await expect(c.pipeline.reexecutarVerificacao({ projetoId: PROJETO, pecaId })).rejects.toThrow(
      /imutável/,
    )
  })
})

// ============================================================================
// 2) Handler do job `verificacao` — caminho feliz e encadeamento
// ============================================================================

describe("job verificacao — handler (executor stub, medições determinísticas)", () => {
  it("UC-02: montagem ok → hook enfileira verificacao → checklist 100% → peça 'pronta' com espelho §11 e custo 0", async () => {
    const c = cenarioV()
    const pecaId = await c.semearPecaVideo()
    // dispara pelo hook pós-sucesso da montagem (caminho automático do pipeline)
    await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "montagem",
      briefId: 10,
      provider: null,
      modelo: null,
      prompt: `montagem peca ${pecaId} rev 1`,
      rev: 1,
      entrada: {
        prompt: "m",
        quantidade: 1,
        [CHAVE_META_PIPELINE]: c.metaVideo(pecaId, 1),
      } as never,
    })
    const jobMontagem = c.fila.listar().find((j) => j.tipo === "montagem")!
    expect(jobMontagem).toBeTruthy()

    await c.tick() // montagem (handler fake) → hook enfileira verificacao
    const jobVerif = c.fila.listar().find((j) => j.tipo === "verificacao")
    expect(jobVerif, "hook pós-sucesso de montagem deve enfileirar verificacao").toBeTruthy()
    expect(jobVerif!.custoEstimadoCentavos).toBe(0) // etapa local: estimado ANTES = 0
    const entrada = (await c.jobs.obterDetalhe(jobVerif!.id))?.entrada ?? {}
    const meta = lerMeta(entrada)
    expect(meta?.motivo).toBe("pos-montagem")
    expect(meta?.rev).toBe(1)

    await c.tick() // verifica com stubs
    const peca = c.arte.pecas.get(pecaId)!
    expect(peca.status).toBe("pronta")

    const espelho = espelhoDaPeca(c, pecaId)
    expect(espelho).not.toBeNull()
    expect(espelho!.ok).toBe(true)
    expect(espelho!.rev).toBe(1)
    expect(espelho!.origem).toBe("job_verificacao")
    expect(espelho!.jobId).toBe(jobVerif!.id)
    expect(typeof espelho!.em).toBe("string")
    expect(Date.parse(espelho!.em)).not.toBeNaN()
    const ids = espelho!.itens.map((i) => i.id)
    for (const esperado of [
      "duracao",
      "stream_video",
      "stream_audio",
      "resolucao",
      "fps",
      "pix_fmt",
      "container_faststart",
      "sincronismo_cortes",
      "audio_nao_silencioso",
      "legibilidade_shots",
      "conteudo_broll",
      "conteudo_demo",
      "conteudo_cta",
    ]) {
      expect(ids, `checklist §11 deve conter "${esperado}"`).toContain(esperado)
    }
    expect(espelho!.itens.every((i) => i.pass)).toBe(true)
    expect(espelho!.resumo.reprovados).toEqual([])

    // jobs.logs: resultado POR ITEM + eventos de fechamento
    const eventos = c.arte.eventosPipeline.get(jobVerif!.id) ?? []
    const itensLog = eventos.filter((e) => e.tipo === "verificacao.item")
    expect(itensLog.length).toBe(espelho!.itens.length)
    expect(itensLog.every((e) => e.dados?.pass === true)).toBe(true)
    expect(eventos.some((e) => e.tipo === "verificacao.concluida")).toBe(true)
    expect(eventos.some((e) => e.tipo === "verificacao.pronta")).toBe(true)

    // custo real DEPOIS = 0 (nunca vazio)
    const jobFinal = await c.fila.obterJob(jobVerif!.id)
    expect(jobFinal?.status).toBe("pronto")
    expect(jobFinal?.custoRealCentavos).toBe(0)

    // comando de cena usou o threshold DA CONFIG (parametrizável, não hardcode)
    const cmdScene = c.stub.pedidos[0]?.comandos?.[1]?.args?.join(" ") ?? ""
    expect(cmdScene).toContain("gt(scene,0.02)")
  })

  it("config altera limiar de cena e tolerância de duração sem tocar no código", async () => {
    const c = cenarioV({
      configuracoes: {
        [CHAVE_CONFIG_VERIFICACAO]: { cenaThreshold: 0.3, toleranciaDuracaoMs: 50 },
      },
    })
    const pecaId = await c.semearPecaVideo()
    await c.enfileirarVerificacao(pecaId)
    await c.tick()
    const cmd = c.stub.pedidos[0]!.comandos[1]!.args.join(" ")
    expect(cmd).toContain("gt(scene,0.3)")
    // com tolerância 50ms e SEM corte ≥0.3 no stub... o corte do stub é parseado
    // independente do limiar (o detector rodaria com 0.3 e ACHA menos); aqui o
    // que importa é a parametrização do comando + reprovação por Δduracao 0ms ok.
    const espelho = espelhoDaPeca(c, pecaId)
    expect(espelho!.itens.find((i) => i.id === "duracao")!.pass).toBe(true)
  })

  it("marcar 'pronta' é IMUTÁVEL por rev: job de re-check grava espelho da rev corrente", async () => {
    const c = cenarioV()
    const pecaId = await c.semearPecaVideo()
    const enq = await c.enfileirarVerificacao(pecaId, 1)
    await c.tick()
    const espelho = espelhoDaPeca(c, pecaId)!
    expect(espelho.rev).toBe(1)
    expect(espelho.jobId).toBe(enq.job.id)
  })
})

function lerMeta(entrada: Record<string, unknown>): MetaJobVerificacao | null {
  const bruto = entrada?.[CHAVE_META_VERIFICACAO] as MetaJobVerificacao | undefined
  return bruto ?? null
}

// ============================================================================
// 3) Reprovações — item pegado + ação correta (remontagem × falho)
// ============================================================================

describe("job verificacao — reprovação pega cada critério do aceite", () => {
  async function rodarCom(
    saidas: [string, string, string],
    opts: { mp4?: Buffer; metadadosExtra?: Record<string, unknown>; peca?: Parameters<typeof cenarioV>[0] } = {},
  ) {
    const c = cenarioV(opts.peca)
    c.stub.executarMidia = async (p: PedidoMidia) => {
      c.stub.pedidos.push(p)
      return { transporte: "local" as const, saidas, arquivos: {} }
    }
    const pecaId = await c.semearPecaVideo(opts as never)
    await c.enfileirarVerificacao(pecaId)
    await c.tick()
    return { c, pecaId }
  }

  it("duração divergente da timeline ⇒ fail do item + remontagem re-enfileirada (regenerável), peça segue em_revisao", async () => {
    const { c, pecaId } = await rodarCom([saidaProbe({ duracaoS: 9.9 }), CORTE_EM_1200, RMS_OK])
    const espelho = espelhoDaPeca(c, pecaId)!
    expect(espelho.ok).toBe(false)
    expect(espelho.resumo.reprovados).toContain("duracao")
    const item = espelho.itens.find((i) => i.id === "duracao")!
    expect(item.motivo).toMatch(/diverggente|divergente/)
    // ação: remontagem ENFILEIRADA, orçamento 1/2
    const jobsMontagem = c.fila.listar().filter((j) => j.tipo === "montagem")
    expect(jobsMontagem.length).toBe(1)
    const metas = c.arte.pecas.get(pecaId)!.metadados as Record<string, unknown>
    expect((metas.verificacaoRemontagens as { count: number }).count).toBe(1)
    expect((metas.montagem as { concluido: boolean }).concluido).toBe(false)
    expect(c.arte.pecas.get(pecaId)!.status).toBe("em_revisao")
    // job de verificação falha PERMANENTE (detectou a falha) com notificação
    const jobVerif = c.fila.listar().find((j) => j.tipo === "verificacao")!
    expect(jobVerif.status).toBe("falho")
    expect(c.notificacoes.length).toBe(1)
  })

  it("ausência de stream de áudio ⇒ fail stream_audio (+audio_nao_silencioso) ⇒ remontagem", async () => {
    const { c, pecaId } = await rodarCom([
      saidaProbe({ semAudio: true }),
      CORTE_EM_1200,
      RMS_SILENCIO,
    ])
    const espelho = espelhoDaPeca(c, pecaId)!
    expect(espelho.resumo.reprovados).toEqual(
      expect.arrayContaining(["stream_audio", "audio_nao_silencioso"]),
    )
    expect(c.fila.listar().some((j) => j.tipo === "montagem")).toBe(true)
  })

  it("shot sem corte no offset ⇒ fail sincronismo_cortes ⇒ remontagem", async () => {
    const { c, pecaId } = await rodarCom([saidaProbe(), SEM_CORTE, RMS_OK])
    const espelho = espelhoDaPeca(c, pecaId)!
    expect(espelho.resumo.reprovados).toContain("sincronismo_cortes")
    expect(espelho.itens.find((i) => i.id === "sincronismo_cortes")!.motivo).toMatch(/1200ms/)
    expect(c.fila.listar().some((j) => j.tipo === "montagem")).toBe(true)
  })

  it("resolução divergente do formato ⇒ fail resolucao; faststart ausente ⇒ fail container", async () => {
    const { c, pecaId } = await rodarCom([saidaProbe({ largura: 1280 }), CORTE_EM_1200, RMS_OK], {
      mp4: MP4_SEM_FASTSTART,
    })
    const espelho = espelhoDaPeca(c, pecaId)!
    expect(espelho.resumo.reprovados).toEqual(
      expect.arrayContaining(["resolucao", "container_faststart"]),
    )
  })

  it("item de conteúdo faltante (sem b-roll / sem demo quando o formato exige) ⇒ peça 'falho' com motivo, sem remontagem", async () => {
    // video_60s exige demo (§3b); render sem brolls e sem demos
    const c = cenarioV()
    c.stub.executarMidia = async (p: PedidoMidia) => {
      c.stub.pedidos.push(p)
      return { transporte: "local" as const, saidas: [saidaProbe(), CORTE_EM_1200, RMS_OK], arquivos: {} }
    }
    const pecaId = await c.semearPecaVideo({
      formato: "video_60s",
      metadados: {
        roteiro: { shots: SHOTS_OK },
        render: { concluido: true, transporte: "local", pngs: [1, 2], brolls: [], demos: [], alertas: [] },
        timeline: TIMELINE_OK,
        montagem: { concluido: true, resolucao: { largura: 1920, altura: 1080 } },
        utm: { source: "youtube", campaign: "atendente-virtual", content: "peca-falte-conteudo", query: "", shortlink: null },
      },
    })
    await c.enfileirarVerificacao(pecaId, 1, "video_60s")
    await c.tick()
    const peca = c.arte.pecas.get(pecaId)!
    expect(peca.status).toBe("falho")
    const falha = (peca.metadados as Record<string, unknown>).falha as { motivo: string }
    expect(falha.motivo).toMatch(/conteudo_broll/)
    expect(falha.motivo).toMatch(/conteudo_demo/)
    expect(c.fila.listar().filter((j) => j.tipo === "montagem").length).toBe(0)
    const espelho = espelhoDaPeca(c, pecaId)!
    expect(espelho.itens.find((i) => i.id === "conteudo_broll")!.regeneravel).toBe(false)
  })

  it("CTA ausente no último shot ⇒ fail conteudo_cta (não-regenerável) ⇒ falho", async () => {
    const c = cenarioV()
    const semCta = SHOTS_OK.map((s, i) => (i === 1 ? { ...s, frase: "Conheça nossos produtos." } : s))
    c.stub.executarMidia = async (p: PedidoMidia) => {
      c.stub.pedidos.push(p)
      return { transporte: "local" as const, saidas: [saidaProbe(), CORTE_EM_1200, RMS_OK], arquivos: {} }
    }
    const pecaId = await c.semearPecaVideo({
      metadados: {
        roteiro: { shots: semCta },
        render: {
          concluido: true,
          brolls: [{ arquivo: "b.png", assetId: 1, shot: 1 }],
          demos: [{ arquivo: "d.png", assetId: 2, shot: 2 }],
        },
        timeline: TIMELINE_OK,
        montagem: { concluido: true, resolucao: { largura: 1920, altura: 1080 } },
      },
    })
    await c.enfileirarVerificacao(pecaId)
    await c.tick()
    expect(c.arte.pecas.get(pecaId)!.status).toBe("falho")
    expect(espelhoDaPeca(c, pecaId)!.resumo.reprovados).toContain("conteudo_cta")
  })

  it("orçamento de remontagem esgotado (config reexecucoesMontagemMax=2) ⇒ peça falho em vez de nova remontagem", async () => {
    const c = cenarioV()
    c.stub.executarMidia = async (p: PedidoMidia) => {
      c.stub.pedidos.push(p)
      return { transporte: "local" as const, saidas: [saidaProbe({ duracaoS: 9.9 }), CORTE_EM_1200, RMS_OK], arquivos: {} }
    }
    const pecaId = await c.semearPecaVideo({
      metadados: {
        roteiro: { shots: SHOTS_OK },
        render: {
          concluido: true,
          brolls: [{ arquivo: "b.png", assetId: 1, shot: 1 }],
          demos: [{ arquivo: "d.png", assetId: 2, shot: 2 }],
        },
        timeline: TIMELINE_OK,
        montagem: { concluido: true, resolucao: { largura: 1920, altura: 1080 } },
        verificacaoRemontagens: { rev: 1, count: 2 },
      },
    })
    await c.enfileirarVerificacao(pecaId)
    await c.tick()
    expect(c.arte.pecas.get(pecaId)!.status).toBe("falho")
    expect(c.fila.listar().filter((j) => j.tipo === "montagem").length).toBe(0)
  })

  it("falha de TRANSPORTE na medição é transitória (retry da fila), não reprovação", async () => {
    const c = cenarioV()
    c.stub.executarMidia = async () => {
      throw new Error("ffmpeg ausente no host")
    }
    const pecaId = await c.semearPecaVideo()
    await c.enfileirarVerificacao(pecaId)
    await c.tick() // attempt 1 → retry agendado
    const job = c.fila.listar().find((j) => j.tipo === "verificacao")!
    expect(job.status).toBe("fila")
    expect(job.attempt).toBe(1)
    expect(c.arte.pecas.get(pecaId)!.status).toBe("em_revisao")
    // esgotou retries (máx. 2) → falho sem tocar a peça (peça em em_revisao)
    c.avançar(5_000)
    await c.tick()
    c.avançar(15_000)
    await c.tick()
    const final = await c.fila.obterJob(job.id)
    expect(final?.status).toBe("falho")
  })
})

// ============================================================================
// 4) rev corrente & re-check isolado (CLI/endpoint interno)
// ============================================================================

describe("reexecutarVerificacao — re-check interno sempre na rev corrente", () => {
  it("enfileira job para a rev CORRENTE mesmo se a peça evoluiu depois do job original", async () => {
    const c = cenarioV()
    const pecaId = await c.semearPecaVideo()
    const { jobId, rev } = await c.pipeline.reexecutarVerificacao({ projetoId: PROJETO, pecaId })
    expect(rev).toBe(1)
    const detalhe = await c.jobs.obterDetalhe(jobId)
    expect(lerMeta(detalhe?.entrada ?? {})?.motivo).toBe("recheck")

    // job antigo da rev 1 roda contra peça em rev 2 ⇒ recusa permanente
    c.arte.pecas.get(pecaId)!.rev = 2
    await c.tick()
    const job = await c.fila.obterJob(jobId)
    expect(job?.status).toBe("falho")
    expect(espelhoDaPeca(c, pecaId)).toBeNull() // nada foi gravado na rev nova
  })

  it("recusa peça publicada/imutável e peça inexistente", async () => {
    const c = cenarioV()
    const pecaId = await c.semearPecaVideo({ status: "aprovada" })
    await expect(
      c.pipeline.reexecutarVerificacao({ projetoId: PROJETO, pecaId }),
    ).rejects.toBeInstanceOf(FalhaPermanenteError)
    await expect(
      c.pipeline.reexecutarVerificacao({ projetoId: PROJETO, pecaId: 999 }),
    ).rejects.toThrow(/não existe/)
  })

  it("arte: re-check pelo MESMO job (verificação mínima da subtarefa 4 vira handler) e grava espelho", async () => {
    const c = cenarioV()
    const png = Buffer.from(pngSolido(1920, 1080, 7))
    const pecaId = await c.arte.criarPeca({
      briefId: 10,
      rev: 1,
      formato: "arte",
      status: "em_revisao",
      canalId: 1,
      metadados: {},
    })
    const chave = `asset/901/peca${pecaId}-rev1.png`
    c.storage.objetos.set(chave, png)
    c.arte.pecas.get(pecaId)!.artefinalUrl = chave

    const enq = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "verificacao",
      briefId: 10,
      provider: null,
      modelo: null,
      prompt: `re-check arte ${pecaId}`,
      rev: 1,
      entrada: {
        prompt: "rc",
        quantidade: 1,
        [CHAVE_META_VERIFICACAO]: {
          origem: "verificacao",
          pecaId,
          briefId: 10,
          rev: 1,
          formato: "arte",
          video: null,
          especificacao: null, // resolve do canal (config) em runtime
          motivo: "recheck",
        } satisfies MetaJobVerificacao,
      } as never,
    })
    await c.tick()
    const espelho = espelhoDaPeca(c, pecaId)!
    expect(espelho.ok).toBe(true)
    expect(espelho.itens.map((i) => i.id)).toEqual([
      "formato",
      "decodificavel",
      "dimensoes",
      "ratio",
      "peso",
    ])
    expect(c.arte.pecas.get(pecaId)!.status).toBe("pronta")
    expect((await c.fila.obterJob(enq.job.id))?.status).toBe("pronto")
  })

  it("arte reprovada no re-check (PNG minúsculo) ⇒ espelho fail + peça falho (conteúdo não-regenerável por montagem)", async () => {
    const c = cenarioV()
    const png = Buffer.from(pngSolido(320, 180, 3)) // abaixo do mínimo 1280×720
    const pecaId = await c.arte.criarPeca({
      briefId: 10,
      rev: 1,
      formato: "arte",
      status: "em_revisao",
      canalId: 1,
      metadados: {},
    })
    const chave = `asset/902/peca${pecaId}-rev1.png`
    c.storage.objetos.set(chave, png)
    c.arte.pecas.get(pecaId)!.artefinalUrl = chave
    await c.enfileirarVerificacao(pecaId, 1, "arte")
    await c.tick()
    const espelho = espelhoDaPeca(c, pecaId)!
    expect(espelho.ok).toBe(false)
    expect(espelho.resumo.reprovados).toContain("dimensoes")
    // arte: reprovação não tem remontagem (não é vídeo) ⇒ caminho é `falho`
    expect(c.arte.pecas.get(pecaId)!.status).toBe("falho")
  })
})

// ============================================================================
// 5) E2E com ffmpeg real (fixture sintético; skip condicionado à ferramenta)
// ============================================================================

const ffmpegDisponivel = (() => {
  try {
    return spawnSync("ffmpeg", ["-version"], { timeout: 5000 }).status === 0
  } catch {
    return false
  }
})()

describe.skipIf(!ffmpegDisponivel)("verificacao E2E com ffmpeg real (fixtures mp4 sintéticos)", () => {
  function gravarMp4(dir: string, nome: string, cor1: string, cor2: string): Buffer {
    const alvo = join(dir, nome)
    const r = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-f", "lavfi", "-i", `color=c=${cor1}:s=1920x1080:d=2:r=25`,
        "-f", "lavfi", "-i", `color=c=${cor2}:s=1920x1080:d=2.6:r=25`,
        "-f", "lavfi", "-i", "sine=frequency=440:duration=3.8",
        "-filter_complex",
        "[0:v][1:v]xfade=transition=fade:duration=0.8:offset=1.2[v];[v]format=yuv420p[outv]",
        "-map", "[outv]", "-map", "2:a",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30",
        "-c:a", "aac", "-b:a", "32k",
        "-movflags", "+faststart",
        "-shortest",
        alvo,
      ],
      { cwd: dir, timeout: 120_000 },
    )
    expect(r.status, `ffmpeg fixture falhou: ${r.stderr?.toString().slice(-300)}`).toBe(0)
    return readFileSync(alvo)
  }

  it(
    "peça com MP4 real (corte de cena branco→preto + áudio) passa em tudo e vira 'pronta'; MP4 monótono preto→preto reprova sincronismo e re-enfileira remontagem",
    { timeout: 240_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "mg-verif-"))
      const mp4Corte = gravarMp4(dir, "corte.mp4", "white", "black")
      const mp4SemCorte = gravarMp4(dir, "monocromo.mp4", "black", "black")
      expect(mp4Corte.length).toBeGreaterThan(1000)

      const mk = (mp4: Buffer, rotulo: string) => {
        const c = cenarioV()
        const local = new RenderExecutorLocal(
          montarConfigRender({ RENDER_TRANSPORT: "local", RENDER_TMP_DIR: join(dir, `ex-${rotulo}`) }),
        )
        c.pipeline = new PipelineVerificacao({
          arte: resolvedorArte(c.arte),
          enfileirador: c.enfileirador,
          storage: c.storage,
          filas: new ResolvedorFilasMemoria(c.fila),
          env: { RENDER_TRANSPORT: "local" },
          criarExecutor: () => local,
        })
        // re-registra handler com o pipeline real (Map.set substitui o handler do stub)
        c.pipeline.registrarNo(c.worker)
        return { c, chave: `asset/903/${rotulo}.mp4`, mp4 }
      }

      // ── caso feliz ───────────────────────────────────────────────────────
      const feliz = mk(mp4Corte, "corte")
      const peca1 = await feliz.c.semearPecaVideo()
      feliz.c.storage.objetos.set(feliz.chave, mp4Corte)
      feliz.c.arte.pecas.get(peca1)!.artefinalUrl = feliz.chave
      await feliz.c.enfileirarVerificacao(peca1)
      await feliz.c.tick()
      const espelho1 = espelhoDaPeca(feliz.c, peca1)!
      expect(espelho1, `itens reprovados: ${JSON.stringify(espelho1?.resumo)}`).not.toBeNull()
      expect(espelho1.ok).toBe(true)
      expect(feliz.c.arte.pecas.get(peca1)!.status).toBe("pronta")

      // ── caso sem corte visual (fade preto→preto é invisível ao detector) ─
      const triste = mk(mp4SemCorte, "mono")
      const peca2 = await triste.c.semearPecaVideo()
      triste.c.storage.objetos.set(triste.chave, mp4SemCorte)
      triste.c.arte.pecas.get(peca2)!.artefinalUrl = triste.chave
      await triste.c.enfileirarVerificacao(peca2)
      await triste.c.tick()
      const espelho2 = espelhoDaPeca(triste.c, peca2)!
      expect(espelho2.ok).toBe(false)
      expect(espelho2.resumo.reprovados).toEqual(["sincronismo_cortes"])
      expect(triste.c.fila.listar().some((j) => j.tipo === "montagem")).toBe(true)
      expect(triste.c.arte.pecas.get(peca2)!.status).toBe("em_revisao")
    },
  )
})
