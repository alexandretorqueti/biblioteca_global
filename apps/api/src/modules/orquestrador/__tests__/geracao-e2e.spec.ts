// @vitest-environment node
/**
 * Spec E2E — costura de integração da geração (macro #11, subtarefa 8).
 *
 * Cobre os critérios de aceite da macro pela FACHADA (`GeracaoService`), com
 * fila/worker REAIS e adapters/executor determinísticos:
 * - UC-01: brief arte → 1 job `imagem` com custo estimado ANTES de executar →
 *   peça `pronta` com custo real e status consolidado (jobs+peça+custo);
 * - UC-02: brief video_60s → cadeia roteiro → render → N×tts → montagem →
 *   verificacao; peça só vira `pronta` com checklist §7/§11 ok; recusa
 *   simulada ⇒ rev+1 SEM sobrescrever a rev1;
 * - carrossel: N jobs `imagem` (telas 1080×1350, mesma identidade no prompt);
 * - precedência: `briefs.modeloOverrides` > `agentes_config.modelo_default_id`
 *   > 1ª linha ativa de `provedores_modelos` (adapter novo só via config);
 * - falha simulada: adapter sempre falha ⇒ 2 retries ⇒ `falho` + notificação,
 *   e a fila segue processando o próximo job da sequência;
 * - revisão (subtarefa 3 da task 12-14): origem `falho` SEM comentário → rev+1
 *   em fila com origem preservada e nenhuma instrução injetada (guard
 *   confirmado inalterado) + regressão (d) de aprovação/recusa intactas.
 *
 * O `RenderExecutor` fake é determinístico: devolve PNGs sólidos na captura e
 * emula ffmpeg/ffprobe por conteúdo de argv (`-t` → duração do MP4, xfade
 * `offset=` → cortes de cena, astats → RMS), gravando um MP4 sintético com
 * boxes `ftyp/moov/mdat` (faststart real p/ `temFaststartMp4`).
 */
import { Readable, Writable } from "node:stream"
import { describe, expect, it, vi } from "vitest"
import type { Response } from "express"
import { ChaveInvalidaError, ObjetoNaoEncontradoError } from "@biblioteca-global/storage"
import { HttpStatus, NotFoundException } from "@nestjs/common"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"
import type { StorageService } from "../../storage/storage.service"

import { MemoriaFilaRepositorio } from "../../../common/fila"
import {
  ErroTransitorio,
  type EntradaGeracao,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import { montarPromptFlux } from "../adapters/concretos/flux-comfy"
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
import { GeracaoController } from "../geracao.controller"
import { GeracaoService } from "../geracao.service"
import {
  PipelineArte,
  resolvedorArteComMemoria,
  type GravadorArtefato,
} from "../pipelines/arte"
import {
  RepositorioPipelineArteMemoria,
  type BriefArte,
} from "../pipelines/arte.repositorio"
import { PipelineCarrossel } from "../pipelines/carrossel"
import { PipelineVideo } from "../pipelines/video"
import { pngSolido } from "../pipelines/video/render-executor"
import type {
  PedidoCaptura,
  PedidoMidia,
  RenderExecutorMidia,
  ResultadoCaptura,
  ResultadoMidia,
} from "../pipelines/video/render-executor"
import { PipelineVideoTts } from "../pipelines/video/tts"
import { PipelineVideoMontagem, type LeitorArtefato } from "../pipelines/video/montagem"
import { PipelineVerificacao } from "../pipelines/verificacao"

const PROJETO = 91
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const assentar = () => sleep(3)
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")

const MP3_FAKE = Buffer.from("ff-fb-90-00-fake-mp3-para-testes".repeat(3), "utf8")

/** Roteiro video_60s (8 frases de 4–9s; mesma fixture do spec do vídeo). */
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

// ============================================================================
// Helpers de bytes (PNG fake com IHDR válido; mesmos do spec de verificação)
// ============================================================================

function chunkPng(tipo: string, payload: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length, 0)
  const crc = Buffer.alloc(4)
  return Buffer.concat([len, Buffer.from(tipo, "ascii"), payload, crc])
}

function pngFake(largura: number, altura: number, padding = 0): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(largura, 0)
  ihdr.writeUInt32BE(altura, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const partes = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunkPng("IHDR", ihdr),
  ]
  if (padding > 0) partes.push(chunkPng("tEXt", Buffer.alloc(padding, 0x20)))
  partes.push(chunkPng("IEND", Buffer.alloc(0)))
  return new Uint8Array(Buffer.concat(partes))
}

// ============================================================================
// RenderExecutor fake determinístico (captura + ffmpeg/ffprobe emulados)
// ============================================================================

class ExecutorDeterministico implements RenderExecutorMidia {
  readonly transporte = "fake" as const
  readonly capturas: PedidoCaptura[] = []
  readonly midia: PedidoMidia[] = []
  private seq = 0
  /** Estado da última montagem (duração/fps/resolução/cortes) — usado pelos probes. */
  private estado: {
    duracaoMs: number
    fps: number
    largura: number
    altura: number
    offsetsMs: number[]
  } | null = null

  async capturar(pedido: PedidoCaptura): Promise<ResultadoCaptura> {
    this.capturas.push(pedido)
    const alvo = pedido.html ?? pedido.url ?? ""
    let semente = 0
    for (const ch of `${pedido.rotulo}|${alvo}`) semente = (semente * 31 + ch.charCodeAt(0)) | 0
    return {
      bytes: pngSolido(pedido.largura, pedido.altura, semente),
      transporte: this.transporte,
      largura: pedido.largura,
      altura: pedido.altura,
      alvo: pedido.html != null ? "html" : "url",
    }
  }

  async executarMidia(pedido: PedidoMidia): Promise<ResultadoMidia> {
    this.midia.push(pedido)
    const saidas: string[] = []
    for (const cmd of pedido.comandos) {
      const texto = cmd.args.join(" ")
      if (cmd.binaria === "ffprobe") {
        // probe de duração do MP3 do TTS (`-of csv=p=0`) → 2.400s fixo.
        if (texto.includes("csv=p=0")) {
          saidas.push("2.400")
          continue
        }
        saidas.push(this.probeJson())
        continue
      }
      if (texto.includes("astats")) {
        saidas.push("[Parsed_ametadata_0 @ 0x0] lavfi.astats.Overall.RMS_level=-23.5")
        continue
      }
      if (texto.includes("select=") && texto.includes("metadata=print")) {
        // Detector de cena: devolve um corte exatamente em cada off_k do timeline.
        saidas.push(
          (this.estado?.offsetsMs ?? [])
            .map((ms) => `frame:0    pts:${ms}    pts_time:${(ms / 1000).toFixed(3)}`)
            .join("\n"),
        )
        continue
      }
      // ffmpeg de montagem: `-t <total>` + zoompan `fps=`/`s=WxH` + xfade `offset=`.
      const iT = cmd.args.indexOf("-t")
      if (iT >= 0 && cmd.args[iT + 1] !== undefined) {
        const total = Number(String(cmd.args[iT + 1]).replace(",", "."))
        const fpsBruto = texto.match(/fps=(\d+(?:[.,]\d+)?)/)?.[1]?.replace(",", ".")
        const fps = fpsBruto === undefined ? 25 : Number(fpsBruto)
        const res = texto.match(/s=(\d+)x(\d+)/)
        const offsets = [...texto.matchAll(/xfade=transition=fade:duration=[\d.,]+:offset=(\d+(?:[.,]\d+)?)/g)].map(
          (m) => Math.round(Number(m[1]!.replace(",", ".")) * 1000),
        )
        this.estado = {
          duracaoMs: Number.isFinite(total) ? Math.round(total * 1000) : 60_000,
          fps: Number.isFinite(fps) ? fps : 25,
          largura: res ? Number(res[1]) : 1920,
          altura: res ? Number(res[2]) : 1080,
          offsetsMs: offsets,
        }
      }
      saidas.push("")
    }
    const arquivos: Record<string, Uint8Array> = {}
    for (const nome of pedido.capturar ?? []) {
      this.seq += 1
      arquivos[nome] = nome.endsWith(".mp4") ? this.mp4Fake(this.seq) : this.jpgFake(this.seq)
    }
    return { transporte: this.transporte, saidas, arquivos }
  }

  private probeJson(): string {
    const e = this.estado ?? { duracaoMs: 60_000, fps: 25, largura: 1920, altura: 1080 }
    const seg = (e.duracaoMs / 1000).toFixed(3)
    return JSON.stringify({
      streams: [
        {
          codec_type: "video",
          codec_name: "h264",
          width: e.largura,
          height: e.altura,
          pix_fmt: "yuv420p",
          avg_frame_rate: `${e.fps}/1`,
          r_frame_rate: `${e.fps}/1`,
          duration: seg,
        },
        { codec_type: "audio", codec_name: "aac", duration: seg },
      ],
      format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: seg },
    })
  }

  /** MP4 sintético com boxes ftyp→moov→mdat (faststart detectável nos bytes). */
  private mp4Fake(seq: number): Uint8Array {
    const box = (tipo: string, payload: Uint8Array) => {
      const cab = Buffer.alloc(8)
      cab.writeUInt32BE(8 + payload.length, 0)
      cab.write(tipo, 4, "ascii")
      return Buffer.concat([cab, Buffer.from(payload)])
    }
    const ruido = Buffer.alloc(16, (seq * 37) % 251)
    return new Uint8Array(
      Buffer.concat([
        box("ftyp", Buffer.from("isom", "ascii")),
        box("moov", ruido),
        box("mdat", Buffer.concat([ruido, Buffer.from(String(seq), "utf8")])),
      ]),
    )
  }

  private jpgFake(seq: number): Uint8Array {
    return new Uint8Array(
      Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        Buffer.alloc(24, (seq * 53) % 251),
        Buffer.from([0xff, 0xd9]),
      ]),
    )
  }
}

// ============================================================================
// Harness
// ============================================================================

class StorageE2E implements GravadorArtefato, LeitorArtefato {
  readonly objetos = new Map<string, Buffer>()
  async gravarAsset(assetId: number, arquivo: string, fonte: Readable): Promise<{ chave: string }> {
    const partes: Buffer[] = []
    for await (const pedaco of fonte) partes.push(Buffer.from(pedaco as Uint8Array))
    const chave = `asset/${assetId}/${arquivo}`
    if (this.objetos.has(chave)) {
      throw new Error(`storage imutável: tentativa de reescrever ${chave}`)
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

function protocoloStub(comportamentos: Record<string, ComportamentoStub>): ImplementacaoProtocolo {
  return {
    nome: "stub_geracao_e2e",
    detecta: (linha) => linha.nome in comportamentos,
    criar: (ctx) => {
      let n = 0
      return async (entrada) => comportamentos[ctx.linha.nome]!.gerar(entrada, ctx.linha, ++n)
    },
  }
}

interface Chamadas {
  imagens: Array<{ linha: LinhaProvedorModelo; prompt: string; parametros?: Record<string, unknown> }>
  llm: number
  tts: number
}

interface CenarioGeracao {
  fila: MemoriaFilaRepositorio
  jobs: RepositorioJobsOrquestradorMemoria
  provedores: RepositorioProvedoresModelosMemoria
  registry: ProvedorRegistry
  enfileirador: EnfileiradorService
  arte: RepositorioPipelineArteMemoria
  storage: StorageE2E
  executor: ExecutorDeterministico
  service: GeracaoService
  worker: OrquestradorWorker
  notificacoes: NotificacaoFalhaArgs[]
  chamadas: Chamadas
  relogio: { agora: () => Date; avancar: (ms: number) => void }
}

function cenarioGeracao(
  opts: {
    briefs?: BriefArte[]
    configuracoes?: Record<string, Record<string, unknown>>
    falhaImagemQuando?: (prompt: string) => boolean
    roteiro?: string
  } = {},
): CenarioGeracao {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)

  const chamadas: Chamadas = { imagens: [], llm: 0, tts: 0 }
  const imagemStub: ComportamentoStub = {
    gerar: (entrada, linha) => {
      chamadas.imagens.push({ linha, prompt: entrada.prompt, parametros: entrada.parametros })
      if (opts.falhaImagemQuando?.(entrada.prompt)) {
        throw new ErroTransitorio("timeout do provedor de imagem (falha simulada e2e)")
      }
      // carrossel → telas 1080×1350; demais artes → piso do canal 1280×720.
      const dims = entrada.prompt.includes("carrossel tela") ? [1080, 1350] : [1280, 720]
      return { artefato: b64(pngFake(dims[0]!, dims[1]!, 64)) }
    },
  }
  registry.registrarProtocolo(
    protocoloStub({
      "stub-llm": {
        gerar: () => {
          chamadas.llm += 1
          return { artefato: opts.roteiro ?? FRASES_60S }
        },
      },
      "stub-img": imagemStub,
      "stub-img-b": imagemStub,
      "stub-img-c": imagemStub,
      // Flux-comfy SIMULADO sem rede: monta o prompt final com a lógica REAL
      // do adapter (montarPromptFlux lê `parametros.paleta`/`brandkit`) — é o
      // contrato que a subtarefa 7 precisa provar ponta a ponta.
      "stub-flux": {
        gerar: (entrada, linha) => {
          chamadas.imagens.push({ linha, prompt: entrada.prompt, parametros: entrada.parametros })
          return {
            artefato: b64(pngFake(1280, 720, 64)),
            promptFinal: montarPromptFlux(entrada as EntradaGeracao),
          }
        },
      },
      "stub-broll": {
        gerar: (entrada) => {
          let seed = 0
          for (const ch of entrada.prompt) seed = (seed * 33 + ch.charCodeAt(0)) | 0
          return { artefato: [b64(pngSolido(1024, 1024, seed))] }
        },
      },
      "stub-tts": {
        gerar: () => {
          chamadas.tts += 1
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
  const arte = new RepositorioPipelineArteMemoria({
    canais: [
      { id: 1, tipo: "youtube", nome: "Global Tips" },
      { id: 2, tipo: "instagram", nome: "Carrossel Global" },
    ],
    campanhas: [{ id: 1, nome: "Atendente Virtual", utmCampaign: "atendente-virtual" }],
    briefs: opts.briefs ?? [],
    configuracoes: {
      voz_tts_padrao: { voz: "Estentor" },
      ...(opts.configuracoes ?? {}),
    },
  })
  const storage = new StorageE2E()
  const executor = new ExecutorDeterministico()
  const env = {
    RENDER_TRANSPORT: "fake",
    DEMO_URL: "https://app.exemplo.com/demo",
  }
  const resolvedorArte = resolvedorArteComMemoria(arte)
  const criarExecutor = () => executor

  const pipelineArte = new PipelineArte({
    arte: resolvedorArte,
    enfileirador,
    registry,
    storage,
    ganchos: [],
  })
  const pipelineVideo = new PipelineVideo({
    arte: resolvedorArte,
    enfileirador,
    registry,
    storage,
    env,
    criarExecutor,
  })
  const pipelineTts = new PipelineVideoTts({
    arte: resolvedorArte,
    enfileirador,
    registry,
    storage,
    env,
    criarExecutor,
  })
  const pipelineMontagem = new PipelineVideoMontagem({
    arte: resolvedorArte,
    storage,
    env,
    criarExecutor,
  })
  const pipelineVerificacao = new PipelineVerificacao({
    arte: resolvedorArte,
    enfileirador,
    storage,
    filas: new ResolvedorFilasMemoria(fila),
    env,
    criarExecutor,
  })
  const pipelineCarrossel = new PipelineCarrossel({
    arte: resolvedorArte,
    enfileirador,
    registry,
    storage,
    ganchos: [],
  })
  // F-UI-2: fachada com um StorageService-fake que devolve meta real
  // (contentType/byteSize/etag) — a rota de artefato consome essa meta.
  const storageFachada = {
    baixar: async (chave: string) => {
      const buf = storage.objetos.get(chave)
      if (!buf) throw new ObjetoNaoEncontradoError(chave)
      return {
        meta: {
          chave,
          byteSize: buf.length,
          contentType: chave.endsWith(".png") ? "image/png" : "application/octet-stream",
          etag: `fake-${chave}`,
        },
        stream: Readable.from(buf),
      }
    },
  } as unknown as StorageService
  const service = new GeracaoService(
    pipelineArte,
    pipelineVideo,
    pipelineTts,
    pipelineMontagem,
    pipelineVerificacao,
    pipelineCarrossel,
    registry,
    resolvedorArte,
    new ResolvedorFilasMemoria(fila),
    // orcamentoSemana + workers omitidos (@Optional); storage da fachada por
    // último — posição do parâmetro `storage` na fachada (F-UI-2).
    undefined,
    undefined,
    storageFachada,
  )

  let t = 1_700_000_000_000
  const relogio = {
    agora: () => new Date(t),
    avancar: (ms: number) => {
      t += ms
    },
  }
  const worker = new OrquestradorWorker(
    { projetoId: PROJETO, fila, registry, jobs, notificador },
    {
      workerId: "WGeracaoE2E",
      agora: relogio.agora,
      pollIntervalMs: 100_000,
      backoffBaseMs: 1000,
      backoffFator: 2,
      leaseDuracaoMs: 60_000,
      heartbeatIntervalMs: 100_000,
    } satisfies OrquestradorWorkerOpcoes,
  )
  // Costura sob teste: a fachada registra TODOS os pipelines no worker
  // (dispatcher `imagem`: carrossel → arte → adapter padrão).
  service.registrarPipelines(worker)

  return {
    fila,
    jobs,
    provedores,
    registry,
    enfileirador,
    arte,
    storage,
    executor,
    service,
    worker,
    notificacoes,
    chamadas,
    relogio,
  }
}

function briefBase(overrides: Partial<BriefArte> = {}): BriefArte {
  return {
    id: 10,
    titulo: "A portaria que nunca dorme",
    tema: "atendente virtual para condomínios",
    objetivo: "atrair",
    formato: "arte",
    status: "aprovado_geracao",
    campanhaId: 1,
    canalId: 1,
    observacoes: null,
    modeloOverrides: null,
    agenteId: null,
    ...overrides,
  }
}

async function semear(
  c: Pick<CenarioGeracao, "provedores">,
  opts: { imagens?: number; llm?: boolean; tts?: boolean } = {},
): Promise<{ llm: LinhaProvedorModelo | null; imagens: LinhaProvedorModelo[]; tts: LinhaProvedorModelo | null }> {
  const out: { llm: LinhaProvedorModelo | null; imagens: LinhaProvedorModelo[]; tts: LinhaProvedorModelo | null } = {
    llm: null,
    imagens: [],
    tts: null,
  }
  if (opts.llm) {
    out.llm = await c.provedores.inserir({
      nome: "stub-llm",
      tipo: "llm",
      endpoint: "https://stub.exemplo.com/chat",
      custoUnitarioCentavos: 40,
      unidadeCusto: "chamada",
    })
  }
  const nomes = ["stub-img", "stub-img-b", "stub-img-c"].slice(0, opts.imagens ?? 1)
  for (const nome of nomes) {
    out.imagens.push(
      await c.provedores.inserir({
        nome,
        tipo: "image",
        endpoint: "https://stub.exemplo.com/img",
        custoUnitarioCentavos: 12,
        unidadeCusto: "imagem",
      }),
    )
  }
  if (opts.tts) {
    out.tts = await c.provedores.inserir({
      nome: "stub-tts",
      tipo: "tts",
      endpoint: "https://stub.exemplo.com/tts",
      custoUnitarioCentavos: 8,
      unidadeCusto: "frase",
    })
  }
  return out
}

const TERMINAIS = new Set(["pronto", "falho", "cancelado"])

/** Drena a fila (com relógio manual p/ retries) até não haver job pendente. */
async function ateAcabar(c: CenarioGeracao, max = 80): Promise<void> {
  for (let i = 0; i < max; i++) {
    const pendentes = c.fila.listar().filter((j) => !TERMINAIS.has(j.status))
    if (pendentes.length === 0) return
    await c.worker.tick()
    await c.worker.aguardarExecuções()
    await assentar()
    c.relogio.avancar(5_000)
  }
  throw new Error(
    `fila não drenou: ${JSON.stringify(
      c.fila.listar().map((j) => [j.id, j.tipo, j.status]),
    )}`,
  )
}

const pecaUnica = async (c: CenarioGeracao, briefId: number) => {
  const pecas = await c.arte.listarPecasPorBrief(briefId)
  if (pecas.length !== 1) throw new Error(`esperava 1 peça p/ brief ${briefId}, vieram ${pecas.length}`)
  return pecas[0]!
}

/** provider/modelo/prompt do job vivem na linha do orquestrador (não no JobFila). */
function detalheJob(c: CenarioGeracao, jobId: number) {
  const linha = c.jobs.ver(jobId)
  if (!linha) throw new Error(`job ${String(jobId)} ausente do repositório do orquestrador`)
  return linha.detalhe
}

// ============================================================================
// Guards da fachada
// ============================================================================

describe("GeracaoService.solicitarGeracao — guards", () => {
  it("brief inexistente / não aprovado / formato não gerável → recusa sem escrever", async () => {
    const c = cenarioGeracao({
      briefs: [
        briefBase({ id: 11, status: "rascunho" }),
        briefBase({ id: 12, formato: "podcast" as never }),
      ],
    })
    await semear(c, { imagens: 1 })
    await expect(c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 999 })).rejects.toThrow(
      /não existe/,
    )
    await expect(c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 11 })).rejects.toThrow(
      /aprovado_geracao/,
    )
    await expect(c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 12 })).rejects.toThrow(
      /não é gerável/,
    )
    expect(c.arte.pecas.size).toBe(0)
    expect(c.fila.listar()).toHaveLength(0)
  })
})

// ============================================================================
// UC-01 — arte de ponta a ponta pela fachada
// ============================================================================

describe("UC-01 e2e — brief arte → peça pronta com custo", () => {
  it("1 imagem + 1 verificacao encadeado; custo estimado ANTES de executar; execução → pronta + custo real + status consolidado", async () => {
    const c = cenarioGeracao({ briefs: [briefBase({ id: 10, formato: "arte" })] })
    await semear(c, { imagens: 1 })

    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 10 })
    expect(r.formato).toBe("arte")
    expect(r.rev).toBe(1)
    expect(r.jobIds).toHaveLength(1)
    expect(r.custoEstimadoCentavos).toBeGreaterThan(0)
    expect(r.utm.shortlink ?? r.utm.content).toBeTruthy()

    // ANTES de qualquer execução: job em fila com custo estimado preenchido.
    const jobInicial = c.fila.listar()[0]!
    expect(jobInicial.tipo).toBe("imagem")
    expect(jobInicial.status).toBe("fila")
    expect(jobInicial.custoEstimadoCentavos).toBeGreaterThan(0)

    await ateAcabar(c)

    const jobFinal = (await c.fila.obterJob(jobInicial.id))!
    expect(jobFinal.status).toBe("pronto")
    expect(jobFinal.custoRealCentavos).not.toBeNull()
    expect(jobFinal.custoRealCentavos).toBeGreaterThanOrEqual(0)

    // Cadeia do aceite (arte): 1 `imagem` + 1 `verificacao` encadeado pela
    // fachada — o re-check roda depois do gate inline e mantém a peça pronta.
    const cadeia = c.fila.listar()
    expect(cadeia.map((j) => j.tipo)).toEqual(["imagem", "verificacao"])
    const recheck = (await c.fila.obterJob(cadeia[1]!.id))!
    expect(recheck.status).toBe("pronto")
    expect(recheck.custoEstimadoCentavos).not.toBeNull()
    expect(recheck.custoRealCentavos).not.toBeNull()

    const peca = await pecaUnica(c, 10)
    expect(peca.status).toBe("pronta")
    expect(peca.artefinalUrl).toBeTruthy()
    // verificação da arte é INLINE no job imagem (origem inline_arte, t4/t7;
    // o espelho do checklist fica nos metadados) + job `verificacao` de
    // re-check encadeado pela fachada no aceite UC-01.
    const meta = peca.metadados as { checklist?: { ok: boolean; itens: Array<{ pass: boolean }> } }
    expect(meta.checklist?.ok).toBe(true)
    expect(meta.checklist?.itens.every((i) => i.pass)).toBe(true)
    expect(c.chamadas.imagens).toHaveLength(1)

    // Status consolidado (kanban t5 consome depois).
    const st = await c.service.statusConsolidado({ projetoId: PROJETO, briefId: 10 })
    expect(st.brief).toMatchObject({ id: 10, formato: "arte" })
    expect(st.pecas).toHaveLength(1)
    expect(st.jobs).toHaveLength(2)
    expect(st.jobs[0]).toMatchObject({ tipo: "imagem", status: "pronto", rev: 1 })
    expect(st.custo.realCentavos).toBeGreaterThan(0)
    expect(st.custo.acumuladoCentavos).toBe(st.custo.realCentavos)
  })
})

// ============================================================================
// F-UI-2 — rota de artefato da peça (preview do kanban): service + controller
// ============================================================================

describe("F-UI-2 artefatoPeca — bytes do artefato pela fachada (só leitura)", () => {
  interface ResFake extends Writable {
    headers: Record<string, string>
    statusCode: number
    partes: Buffer[]
    status(c: number): ResFake
    setHeader(k: string, v: string): void
  }

  /** Response fake fiel ao contrato Express usado pela rota de artefato. */
  function responseFakeRes(): ResFake {
    const partes: Buffer[] = []
    const res = new Writable({
      write(chunk, _enc, cb) {
        partes.push(chunk as Buffer)
        cb()
      },
    }) as ResFake
    res.headers = {}
    res.statusCode = 200
    res.partes = partes
    res.status = (c: number) => {
      res.statusCode = c
      return res
    }
    res.setHeader = (k: string, v: string) => {
      res.headers[k.toLowerCase()] = String(v)
    }
    return res
  }

  async function pecaComArte() {
    const c = cenarioGeracao({ briefs: [briefBase({ id: 10, formato: "arte" })] })
    await semear(c, { imagens: 1 })
    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 10 })
    await ateAcabar(c)
    const chaveGravada = (await pecaUnica(c, 10))!.artefinalUrl!
    return { c, pecaId: r.pecaId, chave: chaveGravada }
  }

  it("artefato final: meta.contentType + bytes idênticos aos gravados", async () => {
    const { c, pecaId, chave } = await pecaComArte()
    const a = await c.service.artefatoPeca({ projetoId: PROJETO, pecaId })
    expect(a.meta.chave).toBe(chave)
    expect(a.meta.contentType).toBe("image/png")
    expect(a.meta.byteSize).toBeGreaterThan(0)
    const partes: Buffer[] = []
    for await (const p of a.stream) partes.push(Buffer.from(p as Uint8Array))
    expect(Buffer.concat(partes)).toEqual(c.storage.objetos.get(chave))
  })

  // (O escopo cross-projeto é garantido pelo ProjectScopeGuard + repo por
  // projeto — coberto no spec de guards HTTP: geracao-artefato-guards.spec.ts.)

  it("peça sem artefinal e sem thumbnail → 404; chave inválida → 400", async () => {
    const { c, pecaId } = await pecaComArte()
    // Remove as chaves de arte para simular peça sem artefato.
    const peca = (await pecaUnica(c, 10))!
    peca.artefinalUrl = null
    peca.thumbnailUrl = null
    await expect(c.service.artefatoPeca({ projetoId: PROJETO, pecaId })).rejects.toBeInstanceOf(
      NotFoundException,
    )

    // Chave canônica inválida (traversal) gravada na peça → 400.
    peca.artefinalUrl = "asset/../../etc/passwd"
    await expect(c.service.artefatoPeca({ projetoId: PROJETO, pecaId })).rejects.toThrow(
      ChaveInvalidaError,
    )
  })

  it("tipo=thumbnail com arte final presente ignora thumbnail; thumbnail servida quando arte é null", async () => {
    const { c, pecaId, chave } = await pecaComArte()
    const peca = (await pecaUnica(c, 10))!
    peca.thumbnailUrl = "asset/2/thumb.png"
    c.storage.objetos.set("asset/2/thumb.png", Buffer.from("THUMB"))

    // Sem tipo → arte final (mesmo havendo thumbnail).
    const a = await c.service.artefatoPeca({ projetoId: PROJETO, pecaId })
    expect(a.meta.chave).toBe(chave)

    // tipo=thumbnail → objeto do thumbnail_url.
    const t = await c.service.artefatoPeca({ projetoId: PROJETO, pecaId, tipo: "thumbnail" })
    expect(t.meta.chave).toBe("asset/2/thumb.png")

    // Arte final null → fallback para thumbnail no caminho padrão.
    peca.artefinalUrl = null
    const f = await c.service.artefatoPeca({ projetoId: PROJETO, pecaId })
    expect(f.meta.chave).toBe("asset/2/thumb.png")
  })

  it("controller GET pecas/:id/artefato → 200 com cache PRIVATE e bytes; id inválido → 400", async () => {
    const { c, pecaId, chave } = await pecaComArte()
    const controller = new GeracaoController(c.service)
    const proj = { id: PROJETO } as ProjetoResumo
    const res = responseFakeRes()
    await controller.artefato(proj, String(pecaId), undefined, res as unknown as Response)
    expect(res.statusCode).toBe(200)
    expect(res.headers["content-type"]).toBe("image/png")
    expect(res.headers["cache-control"]).toContain("private")
    expect(res.headers["cache-control"]).not.toContain("public")
    expect(Number(res.headers["content-length"])).toBe(c.storage.objetos.get(chave)!.length)
    expect(Buffer.concat(res.partes)).toEqual(c.storage.objetos.get(chave))

    await expect(
      controller.artefato(proj, "abc", undefined, responseFakeRes() as unknown as Response),
    ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST })
    await expect(
      controller.artefato(proj, String(pecaId), "tabela", responseFakeRes() as unknown as Response),
    ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST })
  })
})

// ============================================================================
// Precedência de modelos: override > default do agente > 1ª linha ativa
// ============================================================================

describe("Precedência de modelos (modeloOverrides > agentes_config > 1ª ativa)", () => {
  it("sem agente e sem override → 1ª linha image ativa de provedores_modelos", async () => {
    const c = cenarioGeracao({ briefs: [briefBase({ id: 50, formato: "arte" })] })
    const { imagens } = await semear(c, { imagens: 3 })
    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 50 })
    expect(r.precedencia).toMatchObject({
      agenteId: null,
      modeloDefaultAgenteId: null,
      modeloOverridePresente: false,
    })
    const job = c.fila.listar()[0]!
    const det = detalheJob(c, job.id)
    expect(det.provider).toBe(String(imagens[0]!.id))
    expect(det.modelo).toBe("stub-img")
  })

  it("agentes_config.modelo_default_id → default do agente vence a 1ª ativa", async () => {
    const c = cenarioGeracao({
      briefs: [briefBase({ id: 51, formato: "arte", agenteId: 5 })],
    })
    const { imagens } = await semear(c, { imagens: 3 })
    const imgB = imagens[1]!
    c.arte.agentesConfig.set(5, imgB.id)

    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 51 })
    expect(r.precedencia).toMatchObject({ agenteId: 5, modeloDefaultAgenteId: imgB.id })
    const job = c.fila.listar()[0]!
    expect(detalheJob(c, job.id).provider).toBe(String(imgB.id))

    // prova em execução: o adapter chamado é o da linha do agente (config,
    // não código — a linha só existe em provedores_modelos).
    await ateAcabar(c)
    expect(c.chamadas.imagens[0]!.linha.id).toBe(imgB.id)
    expect(c.chamadas.imagens[0]!.linha.nome).toBe("stub-img-b")
    expect((await pecaUnica(c, 51)).status).toBe("pronta")
  })

  it("briefs.modeloOverrides.imagem.providerId → vence o default do agente", async () => {
    const c = cenarioGeracao({
      briefs: [
        briefBase({
          id: 52,
          formato: "arte",
          agenteId: 5,
          modeloOverrides: { imagem: { providerId: 0 } } as never,
        }),
      ],
    })
    const { imagens } = await semear(c, { imagens: 3 })
    const imgC = imagens[2]!
    c.arte.agentesConfig.set(5, imagens[1]!.id)
    // override aponta para a 3ª linha (id só conhecido após o seed).
    const brief = (await c.arte.obterBrief(52))!
    brief.modeloOverrides = { imagem: { providerId: imgC.id } }

    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 52 })
    expect(r.precedencia).toMatchObject({
      agenteId: 5,
      modeloDefaultAgenteId: imagens[1]!.id,
      modeloOverridePresente: true,
    })
    const job = c.fila.listar()[0]!
    const det = detalheJob(c, job.id)
    expect(det.provider).toBe(String(imgC.id))
    expect(det.modelo).toBe("stub-img-c")
  })

  it("default do agente inexistente/inativo → fallback silencioso p/ 1ª ativa", async () => {
    const c = cenarioGeracao({
      briefs: [briefBase({ id: 53, formato: "arte", agenteId: 7 })],
    })
    const { imagens } = await semear(c, { imagens: 2 })
    c.arte.agentesConfig.set(7, 999999) // id que não existe em /config
    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 53 })
    expect(r.precedencia.modeloDefaultAgenteId).toBeNull()
    expect(detalheJob(c, c.fila.listar()[0]!.id).provider).toBe(String(imagens[0]!.id))
  })

  it("proveniência da escolha nos metadados da peça (auditoria da precedência)", async () => {
    const c = cenarioGeracao({
      briefs: [briefBase({ id: 55, formato: "arte", agenteId: 5 })],
    })
    const { imagens } = await semear(c, { imagens: 2 })
    c.arte.agentesConfig.set(5, imagens[1]!.id)
    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 55 })
    expect(r.precedencia).toEqual({
      agenteId: 5,
      modeloDefaultAgenteId: imagens[1]!.id,
      modeloOverridePresente: false,
    })
  })

  it("adapter/modelo NOVO só via /config: INSERT em provedores_modelos atende sem tocar em código", async () => {
    const c = cenarioGeracao({
      briefs: [briefBase({ id: 56, formato: "arte", agenteId: 9 })],
    })
    await semear(c, { imagens: 1 })

    // O Admin cadastrou um provedor novo — somente INSERT na tabela de config
    // (protocolo preexistente atende a linha por nome; zero código).
    const novo = await c.provedores.inserir({
      nome: "stub-img",
      tipo: "image",
      endpoint: "https://stub.exemplo.com/img",
      custoUnitarioCentavos: 30,
      unidadeCusto: "imagem",
    })
    c.arte.agentesConfig.set(9, novo.id)

    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 56 })
    expect(r.precedencia.modeloDefaultAgenteId).toBe(novo.id)
    const job = c.fila.listar()[0]!
    expect(detalheJob(c, job.id).provider).toBe(String(novo.id))
    // custo estimado vem da LINHA nova (config), não de código.
    expect(job.custoEstimadoCentavos).toBe(30)

    await ateAcabar(c)
    expect((await c.fila.obterJob(job.id))!.status).toBe("pronto")
    expect((await pecaUnica(c, 56)).status).toBe("pronta")
    expect(c.chamadas.imagens[0]!.linha.id).toBe(novo.id)
  })
})

// ============================================================================
// Integração /config → adapter (subtarefa 7 — macro #11)
// ============================================================================

/** Metadados da peça de arte usados nas asserções (tipado, sem `any`). */
type MetaPecaArteTeste = {
  prompt?: string
  promptFinal?: string
  provedorId?: number
  custo?: { porEtapa?: Array<{ estimadoCentavos?: number; provedorId?: number }> }
}

describe("Integração /config → adapter — overrides, brand kit e custo (subtarefa 7)", () => {
  it("override de imagem em execução: adapter recebe a linha/prompt do override e a estimativa usa o custoUnitario da linha overrideada", async () => {
    const c = cenarioGeracao({ briefs: [briefBase({ id: 61, formato: "arte" })] })
    await semear(c, { imagens: 1 }) // default stub-img @ 12 centavos
    // Linha do override com custoUnitario DIVERSO — amarração com a subtarefa 2.
    const linhaOverride = await c.provedores.inserir({
      nome: "stub-img-b",
      tipo: "image",
      endpoint: "https://stub.exemplo.com/img",
      custoUnitarioCentavos: 30,
      unidadeCusto: "imagem",
    })
    const brief = (await c.arte.obterBrief(61))!
    const PROMPT_OVERRIDE = "PROMPT DO OVERRIDE — flat vector, sem rosto"
    brief.modeloOverrides = {
      imagem: { providerId: linhaOverride.id, prompt: PROMPT_OVERRIDE },
    }

    await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 61 })
    const job = c.fila.listar().find((j) => j.tipo === "imagem")!
    const det = detalheJob(c, job.id)
    expect(det.provider).toBe(String(linhaOverride.id))
    expect(det.modelo).toBe("stub-img-b")
    expect(job.custoEstimadoCentavos).toBe(30) // não o 12 da 1ª ativa

    // Prova em execução (não só na fila): foi ESSA linha que atendeu.
    await ateAcabar(c)
    expect(c.chamadas.imagens).toHaveLength(1)
    expect(c.chamadas.imagens[0]!.linha.id).toBe(linhaOverride.id)
    expect(c.chamadas.imagens[0]!.prompt).toContain(PROMPT_OVERRIDE)

    const peca = await pecaUnica(c, 61)
    expect(peca.status).toBe("pronta")
    const meta = peca.metadados as MetaPecaArteTeste
    expect(meta.prompt).toBe(PROMPT_OVERRIDE) // override respeitado, não descartado
    expect(meta.promptFinal).toContain(PROMPT_OVERRIDE)
    expect(meta.custo?.porEtapa?.[0]).toMatchObject({
      estimadoCentavos: 30,
      provedorId: linhaOverride.id,
    })
  })

  it("peça de teste com brand kit ativo: pipeline injeta paleta nos parâmetros e promptFinal carrega a paleta (seed fake, custo zero, faceless)", async () => {
    const BRANDKIT = {
      paleta: { primaria: "#0E7C7B", destaque: "#F59E0B" },
      fontes: { titulo: "Space Grotesk", corpo: "Inter" },
      tom: "direto, sem hype",
    }
    const c = cenarioGeracao({
      briefs: [briefBase({ id: 62, formato: "arte" })],
      configuracoes: { brandkit: BRANDKIT },
    })
    // Seed fake sem provedor pago: custo 0, protocolo stub replicando a
    // lógica real do flux-comfy (montarPromptFlux consome os parâmetros).
    const linhaFlux = await c.provedores.inserir({
      nome: "stub-flux",
      tipo: "image",
      endpoint: "https://stub.exemplo.com/comfy",
      custoUnitarioCentavos: 0,
      unidadeCusto: "imagem",
    })

    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 62 })
    expect(r.custoEstimadoCentavos).toBe(0)
    await ateAcabar(c)

    // 1) injeção: brandkit completo + paleta chegam ao adapter.
    expect(c.chamadas.imagens).toHaveLength(1)
    const chamada = c.chamadas.imagens[0]!
    expect(chamada.linha.nome).toBe("stub-flux")
    expect(chamada.parametros).toMatchObject({ brandkit: BRANDKIT, paleta: BRANDKIT.paleta })

    // 2) peça de teste: promptFinal contém a paleta do kit configurado.
    const peca = await pecaUnica(c, 62)
    expect(peca.status).toBe("pronta")
    const meta = peca.metadados as MetaPecaArteTeste
    expect(meta.promptFinal).toContain("corporate color palette: #0E7C7B, #F59E0B")
    // regra faceless/política do flux continua presente (nada relaxado).
    expect(meta.promptFinal).toMatch(/no real people|generic synthetic/i)
    expect(meta.provedorId).toBe(linhaFlux.id)
  })

  it("sem brand kit configurado → parâmetros do adapter e promptFinal inalterados (comportamento atual preservado)", async () => {
    const c = cenarioGeracao({ briefs: [briefBase({ id: 63, formato: "arte" })] })
    await c.provedores.inserir({
      nome: "stub-flux",
      tipo: "image",
      endpoint: "https://stub.exemplo.com/comfy",
      custoUnitarioCentavos: 0,
      unidadeCusto: "imagem",
    })

    await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 63 })
    await ateAcabar(c)

    const chamada = c.chamadas.imagens[0]!
    expect(chamada.parametros?.brandkit).toBeUndefined()
    expect(chamada.parametros?.paleta).toBeUndefined()
    expect(Object.keys(chamada.parametros!).sort()).toEqual(["modelo", "size", "tema"])

    const peca = await pecaUnica(c, 63)
    expect(peca.status).toBe("pronta")
    const meta = peca.metadados as MetaPecaArteTeste
    expect(meta.promptFinal).not.toContain("corporate color palette")
    // prompt base (sem paleta) segue intacto no prompt final — só a cláusula
    // do brand kit é que não existe; o colapso de \s+ do flux não corta o título.
    expect(meta.promptFinal).toContain("A portaria que nunca dorme")
  })
})

// ============================================================================
// Carrossel — N telas 1080×1350, mesma identidade
// ============================================================================

describe("Carrossel e2e — N jobs imagem (4–6 telas) com identidade compartilhada", () => {
  it("totalTelas=4 → 4 jobs imagem, telas 1080×1350, mesma identidade, peça pronta", async () => {
    const c = cenarioGeracao({
      briefs: [briefBase({ id: 30, formato: "carrossel", canalId: 2 })],
    })
    await semear(c, { imagens: 1 })

    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 30, totalTelas: 4 })
    expect(r.formato).toBe("carrossel")
    expect(r.jobIds).toHaveLength(4)
    expect(r.custoEstimadoCentavos).toBeGreaterThanOrEqual(4 * 12)

    const jobs = c.fila.listar()
    expect(jobs).toHaveLength(4)
    for (const j of jobs) expect(j.tipo).toBe("imagem")
    const prompts = jobs.map((j) => detalheJob(c, j.id).prompt ?? "")
    prompts.forEach((p, i) => expect(p).toContain(`carrossel tela ${i + 1}/4`))
    const identidades = new Set(prompts.map((p) => p.match(/identidade (\w+):/)?.[1]))
    expect(identidades.size).toBe(1) // MESMA identidade visual em todas as telas
    expect([...identidades][0]).toBeTruthy()

    await ateAcabar(c)

    for (const j of jobs) {
      expect((await c.fila.obterJob(j.id))!.status).toBe("pronto")
    }
    // O gate inline de cada tela exige 1080×1350 (ratio 0.8) — peça `pronta`
    // prova que as 4 telas passaram com os bytes 1080×1350 do stub.
    const peca = await pecaUnica(c, 30)
    expect(peca.status).toBe("pronta")
    const meta = peca.metadados as {
      carrossel?: { totalTelas: number; telas: Array<{ assetId?: number | null; url?: string | null }> }
      checklist?: { ok: boolean }
    }
    expect(meta.carrossel?.totalTelas).toBe(4)
    expect(meta.carrossel?.telas).toHaveLength(4)
    for (const tela of meta.carrossel?.telas ?? []) {
      expect(tela.assetId).toBeTruthy()
      expect(tela.url).toBeTruthy()
    }
    expect(meta.checklist?.ok).toBe(true)
    expect(c.chamadas.imagens).toHaveLength(4)
  })

  it("totalTelas fora de 4–6 → recusa explícita sem enfileirar", async () => {
    const c = cenarioGeracao({
      briefs: [briefBase({ id: 31, formato: "carrossel", canalId: 2 })],
    })
    await semear(c, { imagens: 1 })
    await expect(
      c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 31, totalTelas: 7 }),
    ).rejects.toThrow(/4 e 6|totalTelas/)
    await expect(
      c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 31, totalTelas: 3 }),
    ).rejects.toThrow(/4 e 6|totalTelas/)
    expect(c.fila.listar()).toHaveLength(0)
  })
})

// ============================================================================
// UC-02 — vídeo 60s completo: roteiro → render → tts → montagem → verificação
// ============================================================================

describe("UC-02 e2e — video_60s: cadeia completa, gate §7/§11 e rev+1", () => {
  it(
    "cadeia roteiro→render→N×tts→montagem→verificacao; pronta só com checklist ok; recusa ⇒ rev+1 sem sobrescrever rev1",
    { timeout: 60_000 },
    async () => {
      const c = cenarioGeracao({ briefs: [briefBase({ id: 20, formato: "video_60s" })] })
      await semear(c, { imagens: 1, llm: true, tts: true })

      const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 20 })
      expect(r.formato).toBe("video_60s")
      expect(r.rev).toBe(1)
      // custo estimado de ponta a ponta ANTES de qualquer execução.
      expect(r.custoEstimadoCentavos).toBeGreaterThan(0)
      expect(c.fila.listar()[0]!.tipo).toBe("roteiro")
      expect(c.fila.listar()[0]!.custoEstimadoCentavos).toBeGreaterThan(0)

      await ateAcabar(c, 120)

      // ── cadeia correta de tipos de job, em ordem ──────────────────────────
      const jobs = c.fila.listar()
      const tipos = jobs.map((j) => j.tipo)
      expect(tipos[0]).toBe("roteiro")
      expect(tipos[1]).toBe("render")
      const nTts = tipos.filter((t) => t === "tts").length
      expect(nTts).toBeGreaterThanOrEqual(8) // 8 frases do roteiro 60s
      expect(tipos.indexOf("montagem")).toBeGreaterThan(tipos.lastIndexOf("tts"))
      expect(tipos.indexOf("verificacao")).toBe(tipos.length - 1)

      // ── custo estimado ANTES e real DEPOIS em 100% dos jobs ───────────────
      for (const j of jobs) {
        const atual = (await c.fila.obterJob(j.id))!
        expect(atual.status, `job ${String(j.tipo)}`).toBe("pronto")
        expect(atual.custoEstimadoCentavos, `estimado ${String(j.tipo)}`).not.toBeNull()
        expect(atual.custoRealCentavos, `real ${String(j.tipo)}`).not.toBeNull()
        if (detalheJob(c, j.id).provider != null) {
          expect(atual.custoEstimadoCentavos, `estimado>0 ${String(j.tipo)}`).toBeGreaterThan(0)
        }
      }

      // ── peça pronta SÓ após o checklist §7/§11 ────────────────────────────
      const peca = await pecaUnica(c, 20)
      expect(peca.status).toBe("pronta")
      expect(peca.artefinalUrl).toContain(".mp4")
      expect(peca.thumbnailUrl).toBeTruthy()
      expect(peca.duracaoSegundos).toBeGreaterThan(0)
      const meta = peca.metadados as {
        checklist?: { ok: boolean; itens: Array<{ id: string; pass: boolean }> }
        timeline?: { totalMs: number }
      }
      expect(meta.checklist?.ok).toBe(true)
      const ids = (meta.checklist?.itens ?? []).map((i) => i.id)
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
        expect(ids, `item ${esperado} no checklist`).toContain(esperado)
      }
      expect((meta.checklist?.itens ?? []).every((i) => i.pass)).toBe(true)
      expect(meta.timeline?.totalMs).toBeGreaterThan(0)

      // ── recusa simulada ⇒ rev+1 SEM sobrescrever a rev1 ───────────────────
      const urlRev1 = peca.artefinalUrl!
      const thumbRev1 = peca.thumbnailUrl!
      expect(c.storage.objetos.has(urlRev1)).toBe(true)
      await c.arte.transicionarPeca(peca.id, { de: ["pronta"], para: "em_revisao" })

      const rev2 = await c.service.solicitarNovaRevisao({
        projetoId: PROJETO,
        briefId: 20,
        pecaOrigemId: peca.id,
        comentario: "deixar a narração mais pausada e reforçar o CTA",
      })
      expect(rev2.rev).toBe(2)
      expect(rev2.pecaId).not.toBe(peca.id)
      expect(rev2.custoEstimadoCentavos).toBeGreaterThan(0)
      // comentário da recusa vira instrução de correção no prompt da rev2.
      const jobRoteiro2 = c.fila.listar().find((j) => j.tipo === "roteiro" && j.rev === 2)
      expect(detalheJob(c, jobRoteiro2!.id).prompt ?? "").toContain("narração mais pausada")

      await ateAcabar(c, 120)

      const peca2 = (await c.arte.obterPeca(rev2.pecaId))!
      expect(peca2.status).toBe("pronta")
      expect(peca2.rev).toBe(2)
      const meta2 = peca2.metadados as { checklist?: { ok: boolean } }
      expect(meta2.checklist?.ok).toBe(true)

      // rev1 intacta: mesmos artefatos, storage imutável preservado.
      const peca1 = (await c.arte.obterPeca(peca.id))!
      expect(peca1.rev).toBe(1)
      expect(peca1.status).toBe("em_revisao")
      expect(peca1.artefinalUrl).toBe(urlRev1)
      expect(peca1.thumbnailUrl).toBe(thumbRev1)
      expect(c.storage.objetos.has(urlRev1)).toBe(true)
      expect(peca2.artefinalUrl).not.toBe(urlRev1)

      // status consolidado vê as duas revisões e o custo acumulado.
      const st = await c.service.statusConsolidado({ projetoId: PROJETO, briefId: 20 })
      expect(st.pecas.map((p) => p.rev).sort()).toEqual([1, 2])
      expect(st.custo.realCentavos).toBeGreaterThan(0)
      expect(st.jobs.length).toBeGreaterThan(10)
    },
  )
})

// ============================================================================
// Falha simulada — 2 retries → falho + notificação; fila segue
// ============================================================================

describe("Falha simulada — adapter sempre falha ⇒ 2 retries ⇒ falho + notificação, fila segue", () => {
  it("job do brief com falha vira `falho` após 3 tentativas; o próximo job da fila é processado normalmente", async () => {
    const c = cenarioGeracao({
      briefs: [
        briefBase({ id: 40, formato: "arte", tema: "tema falha-total simulada" }),
        briefBase({ id: 41, formato: "arte", tema: "tema saudavel sem falha" }),
      ],
      falhaImagemQuando: (prompt) => prompt.includes("falha-total"),
    })
    await semear(c, { imagens: 1 })

    const r1 = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 40 })
    const r2 = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 41 })

    await ateAcabar(c, 40)

    // 1ª tentativa + 2 retries ⇒ falho, com notificação ao Admin.
    const j1 = (await c.fila.obterJob(r1.jobIds[0]!))!
    expect(j1.status).toBe("falho")
    expect(j1.attempt).toBe(3)
    expect(c.notificacoes.length).toBeGreaterThanOrEqual(1)
    expect(c.notificacoes.some((n) => n.jobId === j1.id)).toBe(true)
    // 3 tentativas reais contra o adapter (retry com variação de prompt).
    const tentativasFalhas = c.chamadas.imagens.filter((ch) => ch.prompt.includes("falha-total"))
    expect(tentativasFalhas.length).toBe(3)

    // a peça do brief falho NÃO fica pronta.
    const peca40 = await pecaUnica(c, 40)
    expect(peca40.status).not.toBe("pronta")

    // A FILA SEGUE: o job do brief saudável foi processado até `pronta`.
    const j2 = (await c.fila.obterJob(r2.jobIds[0]!))!
    expect(j2.status).toBe("pronto")
    expect((await pecaUnica(c, 41)).status).toBe("pronta")

    // custo estimado existiu mesmo para o job que falhou (100% dos jobs).
    expect(j1.custoEstimadoCentavos).toBeGreaterThan(0)
  })
})

// ============================================================================
// Subtarefa 3 (task acionadores-ui-geracao-20261214) — "Regenerar" de peça
// `falho` sem comentário + regressão (d) de aprovação/recusa.
//
// CONFIRMAÇÃO DO GUARD (evidência linha-a-linha, geracao.service.ts nesta
// base — NENHUMA mudança de código foi necessária):
//  - :255 `solicitarNovaRevisao` delega a :262 `solicitarNovaRevisaoInterna`;
//  - :277 o ÚNICO bloqueio de origem é `if (["fila", "gerando"].includes(...))`
//    — `falho` passa (e `pronta`/`em_revisao`/`aprovada` também, espelhando o
//    `podeRecusar` da UI); não há guard contra peça falho;
//  - :283 `const instrucao = args.comentario?.trim()` — comentário é OPCIONAL
//    (ausente ⇒ `prompt` fica `undefined` ⇒ pipeline usa o prompt padrão do
//    brief: "retry sem alteração"; presente ⇒ :284-290 injeta
//    "Correção solicitada na recusa: …" no prompt do job);
//  - :282 `rev = origem.rev + 1` e pipelines/arte.ts:515-524 `criarPeca` com
//    `pecaOrigemId` — a rev nova DERIVA da origem, que nunca é sobrescrita.
//
// Recusa de `em_revisao` com comentário já é coberta acima (UC-02 e2e, vídeo);
// aprovação em_revisao→aprovada no HTTP (POST /fluxo/peca/transicao, auditoria,
// rollback, RBAC) está em fluxo/__tests__/fluxo-transicao.spec.ts:353+ — os
// specs abaixo fecham a costura pela FACHADA/CONTROLLER sem regressão.
// ============================================================================

const PROJ = { id: PROJETO } as ProjetoResumo
const USUARIO: UsuarioAutenticado = {
  id: 7,
  nome: "Alexandre Torqueti",
  username: "alexandre",
  email: "alexandre@exemplo.com",
  telefone: null,
  cpf: null,
}

describe("Revisão de origem `falho` sem comentário — Regenerar (UC-01 alternativa)", () => {
  it("POST /geracao/revisao {briefId, pecaOrigemId} sem comentario → rev+1 `fila` com job `fila`; origem `falho` intacta; zero instrução injetada", async () => {
    const c = cenarioGeracao({
      briefs: [briefBase({ id: 70, formato: "arte", tema: "tema falha-total simulada regenerar" })],
      falhaImagemQuando: (prompt) => prompt.includes("falha-total"),
    })
    await semear(c, { imagens: 1 })

    await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 70 })
    await ateAcabar(c, 40)

    const rev1 = await pecaUnica(c, 70)
    expect(rev1.status).toBe("falho")
    expect(rev1.artefinalUrl).toBeNull()
    const snapshotRev1 = JSON.parse(JSON.stringify(rev1))

    // Contrato exato do botão "Regenerar" da UI (subtarefa 1): controller real,
    // body SEM `comentario` — "retry sem alteração".
    const controller = new GeracaoController(c.service)
    const r = await controller.revisao(PROJ, USUARIO, { briefId: 70, pecaOrigemId: rev1.id })

    expect(r.rev).toBe(2)
    expect(r.pecaId).not.toBe(rev1.id)
    const job2 = (await c.fila.obterJob(r.jobIds[0]!))!
    expect(job2.tipo).toBe("imagem")
    expect(job2.rev).toBe(2)
    expect(job2.status).toBe("fila")
    // Retry sem alteração: o prompt do job é o padrão do brief, SEM a frase de
    // injeção de recusa (que só existe quando há comentário).
    expect(detalheJob(c, job2.id).prompt ?? "").not.toContain("Correção solicitada na recusa")

    const rev2 = (await c.arte.obterPeca(r.pecaId))!
    expect(rev2.rev).toBe(2)
    expect(rev2.status).toBe("fila")
    expect(rev2.pecaOrigemId).toBe(rev1.id)

    // Origem imutável: mesma linha, mesmos valores (rev antiga nunca é
    // sobrescrita — máquina §10: `falho` só sai por fila/cancelado).
    const rev1Depois = (await c.arte.obterPeca(rev1.id))!
    expect(JSON.parse(JSON.stringify(rev1Depois))).toEqual(snapshotRev1)
    const pecas = await c.arte.listarPecasPorBrief(70)
    expect(pecas.map((p) => p.rev).sort((a, b) => a - b)).toEqual([1, 2])
  })
})

describe("Guard inalterado — origens `fila`/`gerando` seguem bloqueadas (zero writes)", () => {
  it("revisar peça em execução é recusado com os mesmos motivos; origem de outro brief idem", async () => {
    const c = cenarioGeracao({
      briefs: [
        briefBase({ id: 71, formato: "arte" }),
        briefBase({ id: 72, formato: "arte", titulo: "brief vizinho sem geração" }),
      ],
    })
    await semear(c, { imagens: 1 })

    const r = await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 71 })
    const peca = await pecaUnica(c, 71)
    expect(peca.status).toBe("fila")
    expect(r.pecaId).toBe(peca.id)
    const jobsAntes = c.fila.listar().length
    const pecasAntes = c.arte.pecas.size

    await expect(
      c.service.solicitarNovaRevisao({
        projetoId: PROJETO,
        briefId: 71,
        pecaOrigemId: peca.id,
        comentario: "não deveria passar",
      }),
    ).rejects.toThrow(/está "fila"/)

    expect(await c.arte.transicionarPeca(peca.id, { de: ["fila"], para: "gerando" })).toBe(true)
    await expect(
      c.service.solicitarNovaRevisao({ projetoId: PROJETO, briefId: 71, pecaOrigemId: peca.id }),
    ).rejects.toThrow(/está "gerando"/)

    // Peça de outro brief — mesmo guard pré-existente da tarefa.
    await expect(
      c.service.solicitarNovaRevisao({ projetoId: PROJETO, briefId: 72, pecaOrigemId: peca.id }),
    ).rejects.toThrow(/não pertence ao brief/)

    // Zero writes: nenhuma rev extra criada, nenhum job a mais na fila.
    expect(c.arte.pecas.size).toBe(pecasAntes)
    expect(c.fila.listar()).toHaveLength(jobsAntes)
  })
})

describe("Regressão (d) — aprovação e recusa com comentário intactas", () => {
  it("pronta→em_revisao→aprovada (máquina §10) e recusa de `aprovada` com comentario → rev+1 com instrução injetada; rev1 imutável", async () => {
    const c = cenarioGeracao({ briefs: [briefBase({ id: 73, formato: "arte" })] })
    await semear(c, { imagens: 1 })

    await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 73 })
    await ateAcabar(c)

    const rev1 = await pecaUnica(c, 73)
    expect(rev1.status).toBe("pronta")
    const urlRev1 = rev1.artefinalUrl!
    expect(c.storage.objetos.has(urlRev1)).toBe(true)

    // Caminho do "Aprovar": em_revisao→aprovada continua válido na máquina e
    // persiste (a camada HTTP/auditoria é provada em fluxo-transicao.spec.ts).
    expect(await c.arte.transicionarPeca(rev1.id, { de: ["pronta"], para: "em_revisao" })).toBe(true)
    expect(await c.arte.transicionarPeca(rev1.id, { de: ["em_revisao"], para: "aprovada" })).toBe(true)
    expect((await c.arte.obterPeca(rev1.id))!.status).toBe("aprovada")

    // "Recusar" em peça aprovada (guard podeRecusar da UI inclui aprovada):
    // comentário presente → injeta instrução de correção no job da rev+1.
    const controller = new GeracaoController(c.service)
    const r = await controller.revisao(PROJ, USUARIO, {
      briefId: 73,
      pecaOrigemId: rev1.id,
      comentario: "CTA mais visível na arte",
    })
    expect(r.rev).toBe(2)
    const job2 = (await c.fila.obterJob(r.jobIds[0]!))!
    expect(detalheJob(c, job2.id).prompt ?? "").toContain(
      "Correção solicitada na recusa: CTA mais visível na arte",
    )

    await ateAcabar(c, 120)
    const rev2 = (await c.arte.obterPeca(r.pecaId))!
    expect(rev2.status).toBe("pronta")
    expect(rev2.artefinalUrl).toBeTruthy()
    // Conteúdo idêntico no stub ⇒ a biblioteca de assets deduplica por hash e a
    // rev2 pode apontar para o MESMO asset (design, não sobrescrita). A
    // imutabilidade real é provada pelas linhas de peça distintas abaixo e pelo
    // storage, que LANÇARIA "storage imutável" se a rev2 tentasse reescrever.

    // rev1 intacta: continua aprovada, com os mesmos artefatos e storage imutável.
    const rev1Depois = (await c.arte.obterPeca(rev1.id))!
    expect(rev1Depois.id).toBe(rev1.id)
    expect(rev1Depois.rev).toBe(1)
    expect(rev1Depois.status).toBe("aprovada")
    expect(rev1Depois.artefinalUrl).toBe(urlRev1)
    expect(rev1Depois.id).not.toBe(rev2.id)
    expect(c.storage.objetos.has(urlRev1)).toBe(true)
  })

  it("recusa direta de `pronta` com comentario (sem transição prévia) cria rev+1 com instrução e origem preservada", async () => {
    const c = cenarioGeracao({ briefs: [briefBase({ id: 74, formato: "arte" })] })
    await semear(c, { imagens: 1 })

    await c.service.solicitarGeracao({ projetoId: PROJETO, briefId: 74 })
    await ateAcabar(c)

    const rev1 = await pecaUnica(c, 74)
    expect(rev1.status).toBe("pronta")

    const controller = new GeracaoController(c.service)
    const r = await controller.revisao(PROJ, USUARIO, {
      briefId: 74,
      pecaOrigemId: rev1.id,
      comentario: "aumentar contraste do título",
    })
    expect(r.rev).toBe(2)
    const job2 = (await c.fila.obterJob(r.jobIds[0]!))!
    expect(job2.status).toBe("fila")
    expect(detalheJob(c, job2.id).prompt ?? "").toContain("aumentar contraste do título")

    const rev1Depois = (await c.arte.obterPeca(rev1.id))!
    expect(rev1Depois.status).toBe("pronta")
    expect(rev1Depois.artefinalUrl).toBe(rev1.artefinalUrl)
  })
})
