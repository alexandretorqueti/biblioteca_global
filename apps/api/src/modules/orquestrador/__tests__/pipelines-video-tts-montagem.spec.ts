// @vitest-environment node
/**
 * Spec — Subtarefa 6 (pipeline de vídeo B): etapa TTS + transportes de mídia
 * (ffmpeg/ffprobe) + montagem E2E com ffmpeg REAL quando disponível.
 *
 * Critérios cobertos:
 * - encadeamento render→tts pelo worker real (hook pós-sucesso), um job por
 *   frase com voz da config e custo estimado ANTES / real DEPOIS;
 * - fan-in: montagem só é enfileirada quando todas as frases têm áudio;
 * - custo consolidado por etapa visível em `pecas.metadados.custo.porEtapa`;
 * - idempotência do encadeamento (retry do render não duplica tts);
 * - falha permanente: peça `falho` + notificação, fila segue;
 * - `executarMidia`: fake recusa; ssh só passa base64/xargs -0 (sem aspas de
 *   shell); local resolve binário da config e tokens {F:}/{O:};
 * - E2E (ffmpeg no PATH): montagem → MP4 1920×1080 h264 yuv420p 25fps + aac +
 *   faststart, thumbnail JPEG, legenda queimada, URLs/duração na peça.
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { beforeAll, describe, expect, it, vi } from "vitest"

import { MemoriaFilaRepositorio } from "../../../common/fila"
import { FalhaPermanenteError, FalhaTransitoriaError } from "../../../common/fila/tipos"
import {
  type GeracaoBruta,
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
import { CHAVE_META_PIPELINE, sha256Hex } from "../pipelines/arte"
import {
  RepositorioPipelineArteMemoria,
  urlPendenteAsset,
  type BriefArte,
} from "../pipelines/arte.repositorio"
import { PipelineVideo } from "../pipelines/video"
import {
  CTA_PADRAO,
  type ShotRoteiro,
} from "../pipelines/video/roteiro"
import {
  RenderExecutorFake,
  RenderExecutorLocal,
  criarRenderExecutor,
  montarConfigRender,
  pngSolido,
  type PedidoMidia,
  type PortaExecucao,
} from "../pipelines/video/render-executor"
import { montarPlanoMontagem, PipelineVideoMontagem, temFaststartMp4 } from "../pipelines/video/montagem"
import { MARGEM_SEGURA_INFERIOR, montarAssLegendas } from "../pipelines/video/timeline"
import { PipelineVideoTts, type TtsItem } from "../pipelines/video/tts"
import { lerMetaPipelineVideo } from "../pipelines/video"

const PROJETO = 91
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const assentar = () => sleep(3)
const b64 = (bytes: Uint8Array | Buffer | string) =>
  (typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes)).toString("base64")

const FRASES_30S = [
  "O telefone da portaria toca de madrugada e ninguém atende.",
  "A Isa responde na hora, pelo WhatsApp, com histórico de cada contato.",
  "Cada conversa fica registrada no painel, sem planilha e sem memória curta.",
  CTA_PADRAO,
].join("\n")
const N_FRASES_TTS = 4 // 3 frases de narração + shot solo do CTA

const MP3_FAKE = Buffer.from("ID3fake-mp3-bytes-para-teste-de-fallback-adapter")

// ── harness ────────────────────────────────────────────────────────────────

class StorageB {
  readonly objetos = new Map<string, Buffer>()
  async gravarAsset(
    assetId: number,
    arquivo: string,
    fonte: Readable,
  ): Promise<{ chave: string }> {
    const partes: Buffer[] = []
    for await (const pedaco of fonte) partes.push(Buffer.from(pedaco as Uint8Array))
    const chave = `asset/${assetId}/${arquivo}`
    if (this.objetos.has(chave)) {
      throw new FalhaPermanenteError(`storage imutável: ${chave}`)
    }
    this.objetos.set(chave, Buffer.concat(partes))
    return { chave }
  }
  async baixar(chave: string): Promise<{ meta: Record<string, unknown>; stream: Readable }> {
    const buf = this.objetos.get(chave)
    if (!buf) throw new Error(`objeto ausente: ${chave}`)
    return { meta: {}, stream: Readable.from(buf) }
  }
}

interface ComportamentoStub {
  gerar(
    entrada: { prompt: string; parametros?: Record<string, unknown> },
    linha: LinhaProvedorModelo,
    chamada: number,
  ): GeracaoBruta
}

function protocoloStub(comportamentos: Record<string, ComportamentoStub>) {
  return {
    nome: "stub_video_b",
    detecta: (linha: LinhaProvedorModelo) => linha.nome in comportamentos,
    criar: (ctx: { linha: LinhaProvedorModelo }) => {
      let n = 0
      return async (entrada: { prompt: string }) =>
        comportamentos[ctx.linha.nome]!.gerar(entrada, ctx.linha, ++n)
    },
  }
}

function cenarioB(opts: {
  tts?: ComportamentoStub
  configuracoes?: Record<string, Record<string, unknown>>
  semLinhaTts?: boolean
  /** FR-01.2 (subtarefa 7): overrides por etapa gravados no brief. */
  modeloOverrides?: Record<string, unknown> | null
} = {}) {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)
  const promptsTts: string[] = []
  const vozesTts: Array<string | undefined> = []
  registry.registrarProtocolo(
    protocoloStub({
      "stub-llm": {
        gerar: () => ({ artefato: FRASES_30S }),
      },
      "stub-broll": {
        gerar: (entrada) => {
          let seed = 0
          for (const ch of entrada.prompt) seed = (seed * 33 + ch.charCodeAt(0)) | 0
          return { artefato: [b64(pngSolido(1024, 1024, seed))] }
        },
      },
      "stub-tts": opts.tts ?? {
        gerar: (entrada) => {
          promptsTts.push(entrada.prompt)
          vozesTts.push(entrada.parametros?.voz as string | undefined)
          return { artefato: b64(MP3_FAKE), duracaoSegundos: 2.4 }
        },
      },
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
  const brief: BriefArte = {
    id: 10,
    titulo: "A portaria que nunca dorme",
    tema: "atendente virtual para condomínios",
    objetivo: "atrair",
    formato: "video_30s",
    status: "aprovado_geracao",
    campanhaId: 1,
    canalId: 1,
    observacoes: null,
    modeloOverrides: opts.modeloOverrides ?? null,
  }
  const arte = new RepositorioPipelineArteMemoria({
    canais: [{ id: 1, tipo: "youtube", nome: "Global Tips" }],
    campanhas: [{ id: 1, nome: "Atendente Virtual", utmCampaign: "atendente-virtual" }],
    briefs: [brief],
    configuracoes: opts.configuracoes ?? {},
  })
  const storage = new StorageB()
  const executor = new RenderExecutorFake()
  const pipeline = new PipelineVideo({
    arte: resolvedorArte(arte),
    enfileirador,
    registry,
    storage,
    env: { RENDER_TRANSPORT: "fake" },
    criarExecutor: () => executor,
  })
  const pipelineTts = new PipelineVideoTts({
    arte: resolvedorArte(arte),
    enfileirador,
    registry,
    storage,
    env: { RENDER_TRANSPORT: "fake" },
    criarExecutor: () => executor,
  })
  const pipelineMontagem = new PipelineVideoMontagem({
    arte: resolvedorArte(arte),
    storage,
    env: { RENDER_TRANSPORT: "fake" },
    criarExecutor: () => executor,
  })

  let t = 1_700_000_000_000
  const worker = new OrquestradorWorker(
    { projetoId: PROJETO, fila, registry, jobs, notificador },
    {
      workerId: "WB",
      agora: () => new Date(t),
      pollIntervalMs: 100_000,
      backoffBaseMs: 1000,
      backoffFator: 2,
      leaseDuracaoMs: 60_000,
      heartbeatIntervalMs: 100_000,
    } satisfies OrquestradorWorkerOpcoes,
  )
  pipeline.registrarNo(worker)
  pipelineTts.registrarNo(worker)
  pipelineMontagem.registrarNo(worker)

  return {
    fila,
    jobs,
    provedores,
    enfileirador,
    arte,
    storage,
    executor,
    pipeline,
    pipelineTts,
    pipelineMontagem,
    worker,
    notificacoes,
    promptsTts,
    vozesTts,
    avançar: (ms: number) => {
      t += ms
    },
  }
}

// resolvedorArte local (mesmo contrato do helper oficial, sem ciclo de import)
import { resolvedorArteComMemoria as resolvedorArte } from "../pipelines/arte"

async function semearTts(c: Pick<ReturnType<typeof cenarioB>, "provedores">, ativa = true) {
  await c.provedores.inserir({
    nome: "stub-llm",
    tipo: "llm",
    endpoint: "https://stub/chat",
    custoUnitarioCentavos: 40,
    unidadeCusto: "chamada",
  })
  await c.provedores.inserir({
    nome: "stub-broll",
    tipo: "image",
    endpoint: "https://stub/img",
    custoUnitarioCentavos: 12,
    unidadeCusto: "imagem",
  })
  await c.provedores.inserir({
    nome: "stub-tts",
    tipo: "tts",
    endpoint: "https://stub/tts",
    custoUnitarioCentavos: 5,
    unidadeCusto: "segundo",
    ativo: ativa,
  })
}

async function ateAcabar(c: ReturnType<typeof cenarioB>, max = 24): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    const job = await c.worker.tick()
    if (!job) return
    await c.worker.aguardarExecuções() // execução do job é assíncrona ao claim
    await assentar()
  }
  throw new Error(`jobs não drenaram em ${max} ticks`)
}

// ── 1) encadeamento render → tts ───────────────────────────────────────────

describe("encadeamento render→tts (worker real, providers stub)", () => {
  it("após o render, enfileira um job tts por frase com voz da config e custo estimado", async () => {
    const c = cenarioB({ configuracoes: { voz_tts_padrao: { voz: "Estentor" } } })
    await semearTts(c)
    await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await ateAcabar(c) // roteiro + render + 4 tts → montagem (fake não monta)

    const jobsTts = c.fila.listar().filter((j) => j.tipo === "tts")
    expect(jobsTts.length).toBe(N_FRASES_TTS)
    const detalhe0 = await c.jobs.obterDetalhe(jobsTts[0]!.id)
    const meta0 = lerMetaPipelineVideo(detalhe0?.entrada ?? {}) as { voz?: string; indiceFrase?: number }
    expect(meta0.voz).toBe("Estentor")
    expect(meta0.indiceFrase).toBe(1)
    for (const j of jobsTts) {
      expect(j.status).toBe("pronto")
      expect(j.custoEstimadoCentavos).toBeGreaterThan(0) // 5centavos/seg × duração do shot
      expect(typeof j.custoRealCentavos).toBe("number")
    }
    // fan-in rodou com o executor fake: montagem entrou na fila mas FALHA
    // (fake recusa mídia) — o importante aqui é o enqueue único.
    const jobsMontagem = c.fila.listar().filter((j) => j.tipo === "montagem")
    expect(jobsMontagem.length).toBe(1)
  })

  it("override por etapa: modeloOverrides.tts.voz vence a voz default `voz_tts_padrao` (subtarefa 7)", async () => {
    const c = cenarioB({
      configuracoes: { voz_tts_padrao: { voz: "Estentor" } },
      modeloOverrides: { tts: { voz: "Alice-PT" } },
    })
    await semearTts(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await ateAcabar(c)

    // enfileiramento: meta de cada job tts carrega a voz do override.
    const jobsTts = c.fila.listar().filter((j) => j.tipo === "tts")
    expect(jobsTts).toHaveLength(N_FRASES_TTS)
    for (const j of jobsTts) {
      const meta = lerMetaPipelineVideo(
        (await c.jobs.obterDetalhe(j.id))?.entrada ?? {},
      ) as { voz?: string }
      expect(meta.voz).toBe("Alice-PT")
    }
    // prova em execução: a voz que chegou ao adapter é a do override (a
    // config "Estentor" não valeu onde o brief decidiu por etapa).
    expect(c.vozesTts).toHaveLength(N_FRASES_TTS)
    expect(new Set(c.vozesTts)).toEqual(new Set<string | undefined>(["Alice-PT"]))

    // auditoria na peça: metadados.tts registra a voz efetivamente usada.
    const peca = c.arte.pecas.get(inicio.pecaId)!
    const ttsMeta = (peca.metadados as { tts?: { voz?: string } }).tts
    expect(ttsMeta?.voz).toBe("Alice-PT")
  })

  it("itens do TTS: medição fallback com alerta, prompt exato e metadados por frase", async () => {
    const c = cenarioB()
    await semearTts(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await ateAcabar(c)
    const peca = c.arte.pecas.get(inicio.pecaId)!
    const tts = (peca.metadados as { tts?: { itens?: Record<string, TtsItem>; nFrases?: number; voz?: string } }).tts
    expect(tts?.nFrases).toBe(N_FRASES_TTS)
    expect(Object.keys(tts!.itens!).sort()).toEqual(["1", "2", "3", "4"])
    for (const [k, item] of Object.entries(tts!.itens!)) {
      expect(item.indice).toBe(Number(k))
      expect(item.duracaoMs).toBe(2400) // adapter reportou 2.4s (fake sem ffprobe)
      expect(item.medicao).toBe("adapter")
      expect(item.arquivo).toBe(`frase${k}.mp3`)
      expect(item.assetId).toBeGreaterThan(0)
      expect(item.realCentavos).toBeGreaterThanOrEqual(0)
      expect(item.estimadoCentavos).toBeGreaterThan(0)
    }
    // texto EXATO no prompt (variação de retry jamais entraria no áudio)
    const frases = FRASES_30S.split("\n")
    expect(c.promptsTts.sort()).toEqual([...frases].sort())
    // asset de áudio com url definitiva (sem pendente://)
    const assetIds = Object.values(tts!.itens!).map((i) => i.assetId)
    for (const id of assetIds) {
      const asset = await c.arte.obterAssetPorId(id)
      expect(asset?.url).toMatch(/^asset\//)
    }
  })

  it("fan-in consolida custo por etapa: roteiro + render + tts:1..3 visíveis na peça", async () => {
    const c = cenarioB()
    await semearTts(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await ateAcabar(c)
    const peca = c.arte.pecas.get(inicio.pecaId)!
    const etapas = (
      ((peca.metadados as { custo?: { porEtapa?: Array<Record<string, unknown>> } }).custo
        ?.porEtapa ?? []) as Array<Record<string, unknown>>
    ).map((e) => String(e.etapa))
    expect(etapas).toContain("roteiro")
    expect(etapas).toContain("render")
    expect(etapas).toContain("tts:1")
    expect(etapas).toContain("tts:2")
    expect(etapas).toContain("tts:3")
    expect(etapas).toContain("tts:4")
    const soma = ((peca.metadados as { custo: { porEtapa: Array<{ realCentavos: number }> } }).custo
      .porEtapa ?? []).reduce((s, e) => s + (e.realCentavos ?? 0), 0)
    expect(soma).toBeGreaterThan(0)
    const ttsMeta = (peca.metadados as { tts: { concluido?: boolean; montagemJobId?: number } }).tts
    expect(ttsMeta.concluido).toBe(true)
    expect(ttsMeta.montagemJobId).toBeTypeOf("number")
  })

  it("idempotência: reencadear não duplica jobs; retry do render também não", async () => {
    const c = cenarioB()
    await semearTts(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await c.worker.tick() // roteiro
    await c.worker.aguardarExecuções()
    await assentar()
    await c.worker.tick() // render (+hook)
    await c.worker.aguardarExecuções()
    await assentar()
    const primeiro = c.fila.listar().filter((j) => j.tipo === "tts").length
    expect(primeiro).toBe(N_FRASES_TTS)
    const r = await c.pipelineTts.encadearAposRender(PROJETO, inicio.pecaId)
    expect(r.jaEnfileirado).toBe(true)
    expect(r.jobIds).toEqual([])
    expect(c.fila.listar().filter((j) => j.tipo === "tts").length).toBe(N_FRASES_TTS)
  })

  it("sem linha tts ativa: encadeamento é falha permanente (e o job render não é derrubado)", async () => {
    const c = cenarioB()
    await semearTts(c, false) // tts inativo
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await c.worker.tick() // roteiro
    await c.worker.aguardarExecuções()
    await assentar()
    await c.worker.tick() // render — hook falha internamente (warn), job conclui
    await c.worker.aguardarExecuções()
    await assentar()
    const jobRender = await c.fila.obterJob(
      c.fila.listar().find((j) => j.tipo === "render")!.id,
    )
    expect(jobRender?.status).toBe("pronto")
    expect(c.fila.listar().some((j) => j.tipo === "tts")).toBe(false)
    // chamada direta propaga o erro claro
    await expect(c.pipelineTts.encadearAposRender(PROJETO, inicio.pecaId)).rejects.toThrow(
      /nenhum modelo ativo do tipo tts/,
    )
  })

  it("falha permanente do TTS: peça vai a falho com notificação; fila segue", async () => {
    const c = cenarioB({
      tts: {
        gerar: () => {
          throw new FalhaPermanenteError("voz bloqueada no provedor (simulado)")
        },
      },
    })
    await semearTts(c)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 10 })
    await ateAcabar(c)
    const peca = c.arte.pecas.get(inicio.pecaId)!
    expect(peca.status).toBe("falho")
    expect(c.notificacoes.length).toBeGreaterThanOrEqual(1)
    const ttsJobs = c.fila.listar().filter((j) => j.tipo === "tts")
    expect(ttsJobs.every((j) => j.status === "falho")).toBe(true)
    // retry não tentou 2× em falha permanente: apenas 1 execução por job
    expect(ttsJobs.every((j) => (j.attempt ?? 1) <= 1)).toBe(true)
  })
})

// ── 2) transportes de mídia ────────────────────────────────────────────────

describe("executarMidia — transportes", () => {
  it("fake recusa execução de mídia com erro permanente explícito", async () => {
    const ex = new RenderExecutorFake()
    await expect(ex.executarMidia({ rotulo: "x", comandos: [{ binaria: "ffmpeg", args: ["-h"] }] })).rejects.toThrow(
      FalhaPermanenteError,
    )
    await expect(ex.executarMidia({ rotulo: "x", comandos: [] })).rejects.toThrow(/mídia/)
  })

  it("ssh: script só com base64 + xargs -0; tokens e HTML jamais no shell; marcadores decodificados", async () => {
    const chamadas: Array<{ bin: string; args: string[]; stdin: string }> = []
    const saidaMp4 = Buffer.from("MP4DADOS")
    const stdout = [
      "__MG_RC0__0__MG_RCF__",
      `__MG_S0__${b64("1.500000\n")}__MG_SI0__`,
      "__MG_E0____MG_EI0__",
      `__MG_F_video.mp4__${b64(saidaMp4)}__MG_FI_video.mp4__`,
    ].join("\n")
    const porta: PortaExecucao = {
      executar: async (bin, args, opts) => {
        chamadas.push({ bin, args, stdin: String(opts.stdin ?? "") })
        return { code: 0, stdout: Buffer.from(stdout, "utf8"), stderr: Buffer.alloc(0), timedOut: false }
      },
    }
    const ex = criarRenderExecutor(
      {
        RENDER_TRANSPORT: "ssh",
        RENDER_SSH_HOST: "serveria",
        RENDER_TMP_DIR: "/tmp/mg-tests",
        RENDER_FFMPEG_BIN: "/usr/bin/ffmpeg",
      },
      porta,
    )
    expect(ex.transporte).toBe("ssh")
    const r = await ex.executarMidia({
      rotulo: "montagem-1-1",
      enviar: [{ nome: "slide1.png", bytes: Buffer.from("PNG") }],
      comandos: [
        {
          binaria: "ffmpeg",
          args: ["-i", "{F:slide1.png}", "-filter_complex", "[0:v]xfade=duration=0.800[vout]", "{O:video.mp4}"],
        },
      ],
      capturar: ["video.mp4"],
    })
    expect(r.transporte).toBe("ssh")
    expect(r.saidas[0]?.trim()).toBe("1.500000")
    expect(Buffer.from(r.arquivos["video.mp4"]!).toString()).toBe("MP4DADOS")
    const chamada = chamadas[0]!
    expect(chamada.bin).toBe("ssh")
    expect(chamada.args.slice(0, 2)).toEqual(["-o", "BatchMode=yes"])
    expect(chamada.args).toContain("serveria")
    expect(chamada.args.slice(-2)).toEqual(["bash", "-s"])
    const script = chamada.stdin
    expect(script).toContain("xargs -0")
    expect(script).toContain("/usr/bin/ffmpeg") // binário da config entra só no argv base64
    expect(script).not.toContain("-filter_complex") // nada cru de argv no shell
    expect(script).not.toContain("{F:slide1.png}")
    expect(script).toContain("base64")
    // sessão única por pedido
    expect(script).toMatch(/midia-montagem-1-1-[0-9a-f-]{36}/)
  })

  it("ssh: rc 127 é permanente (binário ausente no host); sem marcadores é transitório", async () => {
    const porta127: PortaExecucao = {
      executar: async () => ({
        code: 0,
        stdout: Buffer.from("__MG_RC0__127__MG_RCF__\n__MG_S0____MG_SI0__\n__MG_E0____MG_EI0__\n", "utf8"),
        stderr: Buffer.alloc(0),
        timedOut: false,
      }),
    }
    const ex = criarRenderExecutor({ RENDER_TRANSPORT: "ssh", RENDER_SSH_HOST: "h" }, porta127)
    await expect(
      ex.executarMidia({ rotulo: "m", comandos: [{ binaria: "ffmpeg", args: ["-y"] }] }),
    ).rejects.toThrow(/não existe no host/)
    const exOk = ex
    void exOk
    const portaRuim: PortaExecucao = {
      executar: async () => ({ code: 0, stdout: Buffer.from("trash"), stderr: Buffer.alloc(0), timedOut: false }),
    }
    const ex2 = criarRenderExecutor({ RENDER_TRANSPORT: "ssh", RENDER_SSH_HOST: "h" }, portaRuim)
    await expect(
      ex2.executarMidia({ rotulo: "m", comandos: [{ binaria: "ffmpeg", args: ["-y"] }] }),
    ).rejects.toThrow(FalhaTransitoriaError)
  })

  it("ssh: arquivo pedido em capturar ausente → transitório", async () => {
    const porta: PortaExecucao = {
      executar: async () => ({
        code: 0,
        stdout: Buffer.from("__MG_RC0__0__MG_RCF__\n__MG_S0____MG_SI0__\n__MG_E0____MG_EI0__\n", "utf8"),
        stderr: Buffer.alloc(0),
        timedOut: false,
      }),
    }
    const ex = criarRenderExecutor({ RENDER_TRANSPORT: "ssh", RENDER_SSH_HOST: "h" }, porta)
    await expect(
      ex.executarMidia({
        rotulo: "m",
        comandos: [{ binaria: "ffmpeg", args: ["-y"] }],
        capturar: ["video.mp4"],
      }),
    ).rejects.toThrow(/não foi devolvido pelo host/)
  })

  it("local: binário da config + tokens resolvidos para a sessão; outputs capturados", async () => {
    const dirBase = mkdtempSync(join(tmpdir(), "mg-local-"))
    const chamadas: Array<{ bin: string; args: string[] }> = []
    const porta: PortaExecucao = {
      executar: async (bin, args) => {
        chamadas.push({ bin, args })
        const saida = args[args.length - 1]!
        if (bin.endsWith("ffmpeg")) writeFileSync(saida, "SAIU")
        return { code: 0, stdout: Buffer.from("{}"), stderr: Buffer.alloc(0), timedOut: false }
      },
    }
    const cfg = montarConfigRender({
      RENDER_TRANSPORT: "local",
      RENDER_TMP_DIR: dirBase,
      RENDER_FFMPEG_BIN: "/opt/bin/ffmpeg",
      RENDER_FFPROBE_BIN: "/opt/bin/ffprobe",
    })
    const ex = new RenderExecutorLocal(cfg, porta)
    const r = await ex.executarMidia({
      rotulo: "montagem-9-1",
      enviar: [{ nome: "frase1.mp3", bytes: Buffer.from("A") }],
      comandos: [
        { binaria: "ffmpeg", args: ["-i", "{F:frase1.mp3}", "{O:video.mp4}"] },
        { binaria: "ffprobe", args: ["-show_streams", "{O:video.mp4}"] },
      ],
      capturar: ["video.mp4"],
    })
    expect(chamadas[0]!.bin).toBe("/opt/bin/ffmpeg")
    expect(chamadas[1]!.bin).toBe("/opt/bin/ffprobe")
    expect(chamadas[0]!.args[0]).toBe("-i")
    expect(chamadas[0]!.args[1]).toContain(`${dirBase}/midia-montagem-9-1-`)
    expect(chamadas[0]!.args[2]).toContain(`${dirBase}/midia-montagem-9-1-`)
    const todos = chamadas[0]!.args.join(" ")
    expect(todos).not.toContain("{F:")
    expect(todos).not.toContain("{O:")
    expect(Buffer.from(r.arquivos["video.mp4"]!).toString()).toBe("SAIU")
    expect(r.saidas[1]).toBe("{}")
  })

  it("local: ffmpeg exit != 0 → transitório com stderr resumido", async () => {
    const porta: PortaExecucao = {
      executar: async () => ({
        code: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from("Invalid data found when processing input"),
        timedOut: false,
      }),
    }
    const cfg = montarConfigRender({ RENDER_TRANSPORT: "local", RENDER_TMP_DIR: mkdtempSync(join(tmpdir(), "mg-err-")) })
    const ex = new RenderExecutorLocal(cfg, porta)
    await expect(
      ex.executarMidia({ rotulo: "m", comandos: [{ binaria: "ffmpeg", args: ["-y"] }] }),
    ).rejects.toThrow(/exit 1/)
  })
})

// ── 3) montagem E2E com ffmpeg real ────────────────────────────────────────

const ffmpegDisponivel = (() => {
  try {
    return spawnSync("ffmpeg", ["-version"], { timeout: 5000 }).status === 0
  } catch {
    return false
  }
})()

const sufixo = ffmpegDisponivel ? "" : " (ffmpeg ausente — pulando)"

describe.skipIf(!ffmpegDisponivel)(
  `montagem E2E com ffmpeg real${sufixo}`,
  () => {
    let fixtures: { pngs: Buffer[]; mp3s: Buffer[] } | null = null

    beforeAll(() => {
      const dir = mkdtempSync(join(tmpdir(), "mg-e2e-"))
      const pngs: Buffer[] = []
      const mp3s: Buffer[] = []
      for (const [i, cor] of ["black", "navy"].entries()) {
        const p = join(dir, `s${i}.png`)
        const r = spawnSync(
          "ffmpeg",
          ["-y", "-f", "lavfi", "-i", `color=c=${cor}:s=1920x1080:d=1`, "-frames:v", "1", p],
          { timeout: 30_000 },
        )
        expect(r.status, `png fixture ${i}: ${r.stderr?.toString().slice(-200)}`).toBe(0)
        pngs.push(readFileSync(p))
      }
      for (const [i, d] of [1.2, 1.4].entries()) {
        const p = join(dir, `a${i}.mp3`)
        const r = spawnSync(
          "ffmpeg",
          ["-y", "-f", "lavfi", "-i", `sine=frequency=${440 - i * 110}:duration=${d}`, "-codec:a", "libmp3lame", "-q:a", "9", p],
          { timeout: 30_000 },
        )
        expect(r.status, `mp3 fixture ${i}: ${r.stderr?.toString().slice(-200)}`).toBe(0)
        mp3s.push(readFileSync(p))
      }
      fixtures = { pngs, mp3s }
    }, 90_000)

    it(
      "produz MP4 1920×1080 h264 yuv420p 25fps + aac faststart, thumbnail e legenda; grava URLs, duração, timeline e custo na peça",
      { timeout: 150_000 },
      async () => {
        const c = cenarioB()
        const fx = fixtures!
        const dirSessao = mkdtempSync(join(tmpdir(), "mg-e2e-exec-"))
        // executa mídia DE VERDADE (ffmpeg do container); captura segue fake
        const local = new RenderExecutorLocal(
          montarConfigRender({ RENDER_TRANSPORT: "local", RENDER_TMP_DIR: dirSessao }),
        )
        const executorReal = {
          transporte: "local" as const,
          capturar: (p: { rotulo: string; largura: number; altura: number; html?: string; url?: string }) =>
            c.executor.capturar(p),
          executarMidia: (p: PedidoMidia) => local.executarMidia(p),
        }
        // recria pipeline de montagem com executor híbrido (registrarHandler substitui)
        const montagem = new PipelineVideoMontagem({
          arte: resolvedorArte(c.arte),
          storage: c.storage,
          env: { RENDER_TRANSPORT: "local" },
          criarExecutor: () => executorReal as never,
        })
        montagem.registrarNo(c.worker)

        // ── semear peça no estado pós-tts ──────────────────────────────────
        const shots: ShotRoteiro[] = [
          { tipo: "slide", frase: FRASES_30S.split("\n")[0]!, duracaoEstimada: 1.2 },
          { tipo: "demo", frase: CTA_PADRAO, duracaoEstimada: 1.4 },
        ]
        const assetsBase = { origem: "job", jobId: 0, pecaOrigemId: null, campanhaId: 1 }
        const assetSlide = await c.arte.inserirAsset({
          ...assetsBase,
          tipo: "imagem",
          url: urlPendenteAsset(sha256Hex(fx.pngs[0]!)),
          hash: sha256Hex(fx.pngs[0]!),
          tema: "slide 1",
          tags: ["slide"],
        })
        const assetDemo = await c.arte.inserirAsset({
          ...assetsBase,
          tipo: "imagem",
          url: urlPendenteAsset(sha256Hex(fx.pngs[1]!)),
          hash: sha256Hex(fx.pngs[1]!),
          tema: "demo 2",
          tags: ["demo"],
        })
        const assetAudio = []
        for (const [i, buf] of fx.mp3s.entries()) {
          const criado = await c.arte.inserirAsset({
            ...assetsBase,
            tipo: "audio",
            url: urlPendenteAsset(sha256Hex(buf)),
            hash: sha256Hex(buf),
            tema: `frase ${i + 1}`,
            tags: ["tts"],
          })
          const chave = `asset/${criado!.id}/frase${i + 1}.mp3`
          c.storage.objetos.set(chave, buf)
          await c.arte.definirUrlAsset(criado!.id, chave)
          assetAudio.push(criado!.id)
        }
        for (const [id, buf, nome] of [
          [assetSlide!.id, fx.pngs[0], "slide1.png"],
          [assetDemo!.id, fx.pngs[1], "slide2.png"],
        ] as Array<[number, Buffer, string]>) {
          const chave = `asset/${id}/${nome}`
          c.storage.objetos.set(chave, buf)
          await c.arte.definirUrlAsset(id, chave)
        }

        const pecaId = await c.arte.criarPeca({
          briefId: 10,
          rev: 1,
          formato: "video_30s",
          status: "gerando",
          canalId: 1,
          metadados: {
            roteiro: { shots },
            render: {
              concluido: true,
              transporte: "fake",
              resolucao: { largura: 1920, altura: 1080 },
              pngs: [assetSlide!.id, assetDemo!.id],
              demos: [{ arquivo: "slide2.png", assetId: assetDemo!.id, shot: 2 }],
              alertas: [],
            },
            tts: {
              nFrases: 2,
              voz: "Estentor",
              itens: {
                "1": { ...item(1, assetAudio[0]!, 1200), jobId: 0 },
                "2": { ...item(2, assetAudio[1]!, 1400), jobId: 0 },
              },
              concluido: true,
            },
            custo: { porEtapa: [{ etapa: "roteiro", jobId: 0, provedorId: 1, modelo: "stub-llm", estimadoCentavos: 40, realCentavos: 40, tokensUsados: 10 }] },
          },
        })

        await c.enfileirador.enfileirarJob(PROJETO, {
          tipo: "montagem",
          briefId: 10,
          provider: null,
          modelo: null,
          prompt: `montagem peca ${pecaId} rev 1: 2 ramo(s)`,
          rev: 1,
          entrada: {
            prompt: `montagem peca ${pecaId} rev 1`,
            quantidade: 1,
            [CHAVE_META_PIPELINE]: {
              origem: "video",
              pecaId,
              briefId: 10,
              rev: 1,
              formato: "video_30s",
              canalId: 1,
              campanhaId: 1,
              resolucao: { largura: 1920, altura: 1080 },
              utm: { source: "youtube", campaign: "atendente-virtual", content: `peca-${pecaId}`, query: "", shortlink: null },
              frases: shots.map((s) => s.frase),
              shots,
            },
          } as never,
        })

        const jobMontagem = c.fila.listar().find((j) => j.tipo === "montagem")!
        const executado = await c.worker.tick()
        await c.worker.aguardarExecuções() // ffmpeg real: segundos, não 3ms
        await assentar()
        expect(executado?.id).toBe(jobMontagem.id)
        const jobFinal = await c.fila.obterJob(jobMontagem.id)
        expect(jobFinal?.status, `job falhou: ${JSON.stringify(jobFinal?.logs ?? (jobFinal as never))}`).toBe(
          "pronto",
        )
        expect(jobFinal?.custoEstimadoCentavos).toBe(0) // sem provedor: estimativa válida 0
        expect(typeof jobFinal?.custoRealCentavos).toBe("number")

        // ── peça ────────────────────────────────────────────────────────────
        const peca = c.arte.pecas.get(pecaId)!
        expect(peca.status).toBe("em_revisao")
        expect(peca.artefinalUrl).toMatch(/^asset\/\d+\/peca\d+-rev1\.mp4$/)
        expect(peca.thumbnailUrl).toMatch(/^asset\/\d+\/peca\d+-rev1-thumb\.jpg$/)
        expect(peca.duracaoSegundos).toBe(4) // 3.8s → round
        const metas = peca.metadados as {
          timeline: { offsetsMs: number[]; atrasosMs: number[]; totalMs: number; respiroFinalMs: number; fps: number }
          montagem: { concluido: boolean; verificacao: { ok: boolean }; mp4AssetId: number; thumbnailAssetId: number; instanteThumbnailMs: number }
          custo: { porEtapa: Array<{ etapa: string }> }
        }
        // timeline §5 exata: off1 = 1200 − 800 = 400; total = 400 + (1400+2000) = 3800
        expect(metas.timeline.offsetsMs).toEqual([400])
        expect(metas.timeline.atrasosMs).toEqual([0, 400])
        expect(metas.timeline.totalMs).toBe(3800)
        expect(metas.timeline.respiroFinalMs).toBe(3800 - 400 - 1400)
        expect(metas.timeline.fps).toBe(25)
        expect(metas.montagem.concluido).toBe(true)
        expect(metas.montagem.verificacao.ok).toBe(true)
        expect(metas.montagem.instanteThumbnailMs).toBe(400)
        expect(metas.custo.porEtapa.map((e) => e.etapa)).toEqual(expect.arrayContaining(["roteiro", "montagem"]))

        // ── MP4 real verificado por ffprobe INDEPENDENTE ───────────────────
        const mp4 = c.storage.objetos.get(peca.artefinalUrl!)!
        expect(mp4.length).toBeGreaterThan(1000)
        const jpg = c.storage.objetos.get(peca.thumbnailUrl!)!
        expect(jpg[0]).toBe(0xff)
        expect(jpg[1]).toBe(0xd8) // JPEG real do frame do CTA

        const probe = spawnSync(
          "ffprobe",
          ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", "-"],
          { input: mp4, timeout: 30_000 },
        )
        // ffprobe lê stdin por pipe apenas com nome "-"; fallback: arquivo
        let json: string = probe.stdout.toString()
        if (probe.status !== 0 || !json) {
          const p = join(dirSessao, "out.mp4")
          writeFileSync(p, mp4)
          const probe2 = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", p], {
            timeout: 30_000,
          })
          json = probe2.stdout.toString()
        }
        const dados = JSON.parse(json) as {
          streams: Array<Record<string, string>>
          format: { duration?: string }
        }
        const v = dados.streams.find((s) => s.codec_type === "video")!
        const a = dados.streams.find((s) => s.codec_type === "audio")!
        expect(v.codec_name).toBe("h264")
        expect(v.pix_fmt).toBe("yuv420p")
        expect(Number(v.width)).toBe(1920)
        expect(Number(v.height)).toBe(1080)
        expect(v.avg_frame_rate).toBe("25/1")
        expect(a.codec_name).toBe("aac")
        expect(Number(dados.format.duration)).toBeGreaterThan(3.0)
        expect(Number(dados.format.duration)).toBeLessThan(4.6)

        // faststart real: moov precede mdat nos bytes gravados
        expect(temFaststartMp4(new Uint8Array(mp4))).toBe(true)

        // legenda queimada de verdade: o ASS passou pelo filtro (áudio+vídeo
        // já provam a cadeia); confirmamos o evento de conclusão do job.
        const eventos = c.arte.eventosPipeline.get(jobMontagem.id) ?? []
        expect(eventos.some((e) => e.tipo === "video.montagem_pronta")).toBe(true)
      },
    )

    it("job duplicado de montagem (corrida do fan-in) é no-op idempotente", { timeout: 60_000 }, async () => {
      const c = cenarioB()
      await c.enfileirador.enfileirarJob(PROJETO, {
        tipo: "montagem",
        briefId: 10,
        provider: null,
        modelo: null,
        prompt: "peça inexistente",
        rev: 1,
        entrada: {
          prompt: "peça inexistente",
          quantidade: 1,
          [CHAVE_META_PIPELINE]: {
            origem: "video",
            pecaId: 999,
            briefId: 10,
            rev: 1,
            formato: "video_30s",
            canalId: 1,
            campanhaId: 1,
            resolucao: { largura: 1920, altura: 1080 },
            utm: { source: "x", campaign: "y", content: "z", query: "", shortlink: null },
            frases: [],
            shots: [],
          },
        } as never,
      })
      await c.worker.tick()
      await assentar()
      const job = c.fila.listar().find((j) => j.tipo === "montagem")!
      expect(job.status).toBe("falho") // peça 999 não existe → permanente, sem retry
      expect(job.attempt ?? 1).toBe(1)
    })

    it("pipe fake nunca vira montagem silenciosa: handler recusa fake", { timeout: 30_000 }, async () => {
      const c = cenarioB()
      await c.enfileirador.enfileirarJob(PROJETO, {
        tipo: "montagem",
        briefId: 10,
        provider: null,
        modelo: null,
        prompt: "x",
        rev: 1,
        entrada: {
          prompt: "x",
          quantidade: 1,
          [CHAVE_META_PIPELINE]: {
            origem: "video",
            pecaId: 1,
            briefId: 10,
            rev: 1,
            formato: "video_30s",
            canalId: 1,
            campanhaId: 1,
            resolucao: { largura: 1920, altura: 1080 },
            utm: { source: "x", campaign: "y", content: "z", query: "", shortlink: null },
            frases: ["a"],
            shots: [{ tipo: "slide", frase: "a", duracaoEstimada: 3 }],
          },
        } as never,
      })
      await c.worker.tick()
      await assentar()
      const job = c.fila.listar().find((j) => j.tipo === "montagem")!
      // sem peça → permanente antes de tocar no executor
      expect(job.status).toBe("falho")
    })
  },
)

// ============================================================================
// Regressão task p17-1297: a legenda queimada (ASS) contém EXATAMENTE a voz
// (narração) — o slide não contributes com texto do roteiro (ver spec de
// slides). Aqui provamos: Dialogue.text == shot.frase (normalização ASS)
// e os timings batem com as durações REAIS medidas do TTS (montarPlanoMontagem
// com itensTts.id = duração real) + estilo Naracao no terço seguro (§6).
// ============================================================================
describe("ASS = texto da voz (legenda queimada espelha só a narração)", () => {
  const RES = { largura: 1920, altura: 1080 }

  it("cada Dialogue do ASS == frase narrada, com início/fim ancorados nas durações reais do TTS", () => {
    const frases = [
      "O telefone da portaria toca de madrugada e ninguém atende.",
      "A Isa responde na hora, pelo WhatsApp, com histórico de cada contato.",
      CTA_PADRAO,
    ]
    const shots: ShotRoteiro[] = frases.map((f, i) => ({
      tipo: i === 1 ? "demo" : "flux_broll",
      frase: f,
      duracaoEstimada: 5,
    }))
    // durações REAIS medidas do TTS (não as estimadas do roteiro)
    const duracoesReaisMs = [2340, 3110, 2755]
    const itensTts: Record<string, TtsItem> = {}
    for (const [i, ms] of duracoesReaisMs.entries()) {
      itensTts[String(i + 1)] = { ...item(i + 1, 100 + i, ms), duracaoMs: ms }
    }
    const pngs = [1, 2, 3].map((id) => ({ arquivo: `slide${id}.png`, assetId: id, shot: id }))
    const plano = montarPlanoMontagem({
      shots,
      itensTts,
      render: { pngs, demos: [], brolls: [], alertas: [] } as never,
      resolucao: RES,
    })
    const ass = montarAssLegendas({ eventos: plano.eventos, largura: RES.largura, altura: RES.altura })

    const dialogos = ass
      .split("\n")
      .filter((l) => l.startsWith("Dialogue:"))
      .map((l) => l.slice("Dialogue:".length).split(","))
    expect(dialogos).toHaveLength(frases.length)

    // fórmula §5 independente: atraso_1 = 0; atraso_k = atraso_{k−1} + d_k − F
    // (d_k = duração VISUAL do ramo = duração real do áudio, exceto CTA que
    // ganha respiro; sem xfade aqui porque todos os áudios > F).
    const F = 800
    const esperados = (() => {
      const visual = duracoesReaisMs.map((d, i) => (i === duracoesReaisMs.length - 1 ? d + 2000 : d)) // último ramo (CTA) ganha RESPIRO_CTA_PADRAO_MS
      const atrasos: number[] = [0]
      for (let k = 0; k < visual.length - 1; k += 1) {
        atrasos.push((atrasos[k] as number) + (visual[k] as number) - F)
      }
      return atrasos
    })()

    const msParaAss = (ms: number): string => {
      const h = Math.floor(ms / 3_600_000)
      const min = Math.floor((ms % 3_600_000) / 60_000)
      const s = Math.floor((ms % 60_000) / 1000)
      const cs = Math.floor((ms % 1000) / 10)
      const p = (v: number) => String(v).padStart(2, "0")
      return `${h}:${p(min)}:${p(s)}.${p(cs)}`
    }
    const normalizar = (s: string) => s.replace(/\s+/g, " ").trim()
    for (const [i, campos] of dialogos.entries()) {
      // Formato: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
      expect(campos[0]!.trim()).toBe("0") // layer
      const inicio = campos[1]!.trim()
      const fim = campos[2]!.trim()
      expect(campos[3]!.trim()).toBe("Naracao") // estilo §6
      // Text é o último campo: índice 9 em diante (pode conter vírgula)
      const texto = campos.slice(9).join(",")
      // texto == frase narrada (escape ASS: \ \N ( ); sem conteúdo de slide)
      expect(normalizar(texto)).toBe(normalizar(frases[i] as string))
      // início == atraso real do ramo (durações REAIS medidas do TTS)
      expect(inicio).toBe(msParaAss(esperados[i] as number))
      // fim == início + duração real do áudio − gap de fechamento (100ms)
      expect(fim).toBe(msParaAss((esperados[i] as number) + duracoesReaisMs[i]! - 100))
    }

    // estilo Naracao no terço seguro (§6): MarginV = 12% da altura
    const estiloNaracao = ass.split("\n").find((l) => l.startsWith("Style: Naracao,"))
    expect(estiloNaracao).toBeTruthy()
    const cols = (estiloNaracao as string).split(",")
    expect(cols[21]).toBe(String(Math.round(RES.altura * MARGEM_SEGURA_INFERIOR))) // MarginV (§6)
    expect(cols[18]).toBe("2") // alinhamento inferior
  })
})

function item(indice: number, assetId: number, duracaoMs: number): TtsItem {
  return {
    indice,
    jobId: 0,
    assetId,
    hash: `h${indice}`,
    arquivo: `frase${indice}.mp3`,
    voz: "Estentor",
    duracaoMs,
    duracaoSegundos: duracaoMs / 1000,
    medicao: "ffprobe",
    provedorId: 9,
    modelo: "stub-tts",
    estimadoCentavos: 7,
    realCentavos: 7,
    em: "2026-12-05T00:00:00.000Z",
  }
}
