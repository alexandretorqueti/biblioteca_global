/**
 * Montagem ffmpeg — etapa C do pipeline de vídeo (macro #11, subtarefa 6;
 * Manual Global §5/§6).
 *
 * Um único job `montagem` por peça/rev, sem adapter (custo estimado 0 na
 * entrada; real = minutos de máquina × `configuracoes
 * .custo_minuto_maquina_centavos`, quando configurado — "por minuto de
 * máquina se configurado" do escopo). O handler:
 *
 *  1. lê o congelado da peça: `metadados.roteiro.shots` (frases/CTA),
 *     `metadados.tts.itens` (um mp3 por frase, com duração REAL medida na
 *     etapa B) e `metadados.render` (PNG por shot: demo > b-roll > slide);
 *  2. monta o plano (§5): duração VISUAL de cada ramo = áudio (ramos
 *     intermediários, piso F+40ms) e CTA = áudio + respiro (`configuracoes
 *     .respiro_cta_ms`, default 2000, piso 1500) → `calcularTimeline`
 *     valida offsets e a restrição do CTA; erro de cálculo ⇒ FALHA
 *     PERMANENTE antes de qualquer ffmpeg rodar (critério da subtarefa);
 *  3. gera o ASS de legendas queimadas (terço seguro, §6) e o argv
 *     parametrizado por N ramos — scale/crop por origem, zoompan
 *     d=quadros, fps=25, setsar=1, format=yuv420p em TODOS os ramos,
 *     xfade F=0.8, adelay ms×canais, amix normalize=0, fade out em
 *     total−0.6, subtitles, libx264 medium crf 19, aac 160k,
 *     -movflags +faststart (9:16 só troca as resoluções — nada fixo);
 *  4. executa via RenderExecutor (transporte local OU ssh no host — mesmo
 *     executor do chrome, zero hardcode de binário: RENDER_FFMPEG_BIN /
 *     RENDER_FFPROBE_BIN);
 *  5. VERIFICAÇÃO obrigatória (§7): ffprobe no MP4 (streams de vídeo E
 *     áudio, resolução, fps, pix_fmt yuv420p, duração) + leitura do topo do
 *     contêiner para `moov` antes de `mdat` (faststart real); thumbnail é
 *     um JPEG decodificável. Sem checklist, o job falha — nunca `pronta`
 *     com peça quebrada;
 *  6. sobe MP4 + thumbnail ao storage como assets imutáveis e grava
 *     `pecas.artefinalUrl/thumbnailUrl/duracaoSegundos` +
 *     `metadados.timeline/montagem/custo.porEtapa`.
 *
 * A peça vai para `em_revisao` no fim (fila de aprovação do Alexandre); o
 * gate §7/§11 com checklist completo é a subtarefa seguinte.
 */
import { Readable } from "node:stream"

import { FalhaPermanenteError, FalhaTransitoriaError } from "../../../../common/fila/tipos"
import { classificarErro } from "../../adapters/contratos"
import type {
  ContextoExecucaoJob,
  OrquestradorWorker,
  ResultadoHandlerJob,
} from "../../orquestrador-worker"
import { sha256Hex, type GravadorArtefato } from "../arte"
import {
  urlPendenteAsset,
  type PecaArte,
  type ResolvedorDeRepositorioArte,
  type RepositorioPipelineArte,
} from "../arte.repositorio"
import { lerMetaPipelineVideo, type MetaPipelineVideo } from "../video"
import type { ComandoMidia, RenderExecutorMidia } from "./render-executor"
import { criarRenderExecutor, type PortaExecucao } from "./render-executor"
import {
  F_XFADE_MS,
  FPS_VIDEO,
  RESPIRO_CTA_PADRAO_MS,
  RESPIRO_MIN_CTA_MS,
  ErroTimeline,
  calcularTimeline,
  montarAssLegendas,
  montarEventosLegenda,
  type EventoLegenda,
  type ResultadoTimeline,
} from "./timeline"
import type { ShotRoteiro } from "./roteiro"
import type { TtsItem } from "./tts"

// ============================================================================
// Tipos
// ============================================================================

export interface RenderEstado {
  concluido?: boolean
  pngs?: number[]
  brolls?: Array<{ arquivo: string; assetId: number; shot: number }>
  demos?: Array<{ arquivo: string; assetId: number; shot: number }>
  transporte?: string
  resolucao?: { largura: number; altura: number }
  alertas?: string[]
}

export interface RamoMontagem {
  /** 1-based (ordem do roteiro). */
  indice: number
  /** Nome do arquivo de imagem na sessão do executor (`broll3.png`…). */
  imagem: string
  /** Nome do arquivo de áudio na sessão (`frase3.mp3`). */
  audio: string
  origem: "demo" | "broll" | "slide"
  /** Id do asset de imagem (metadados/trace). */
  assetImagemId: number
  /** Id do asset do mp3. */
  assetAudioId: number
  /** Duração VISUAL do ramo em ms (inclui respiro no CTA). */
  duracaoVisualMs: number
  /** Duração REAL do áudio em ms. */
  duracaoAudioMs: number
  /** assetId do slide PNG usado como fundo (só quando origem ≠ slide). */
  degradado?: boolean
}

export interface PlanoMontagem {
  ramos: RamoMontagem[]
  timeline: ResultadoTimeline
  eventos: EventoLegenda[]
  arquivoAss: string
  arquivoSaida: string
  arquivoThumbnail: string
  /** Instante do frame de thumbnail (início do CTA, §6 "frame do CTA"). */
  instanteThumbnailMs: number
  alertas: string[]
}

export interface ArgsComandos {
  ramos: RamoMontagem[]
  timeline: ResultadoTimeline
  largura: number
  altura: number
  fps?: number
  preset?: string
  crf?: number
  bitrateAudioKbps?: number
  arquivoAss: string
  arquivoSaida: string
  arquivoThumbnail: string
  instanteThumbnailMs: number
  /** Fade out no fim (§6): duração em segundos (default 0.6). */
  fadeOutSeg?: number
}

export interface VerificacaoMontagem {
  ok: boolean
  motivos: string[]
  largura?: number
  altura?: number
  fps?: number
  pixFmt?: string
  codecVideo?: string
  codecAudio?: string
  duracaoSegundos?: number
  temVideo: boolean
  temAudio: boolean
  faststart: boolean
}

export interface ResultadoMontagemHandler extends ResultadoHandlerJob {
  verificacao?: VerificacaoMontagem
}

// ============================================================================
// Helpers puros
// ============================================================================

function mensagemDe(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

function seg(ms: number): string {
  return (Math.round(ms) / 1000).toFixed(3)
}

/** Nomes canônicos dos arquivos na sessão do executor (stables p/ tokens). */
export const ARQUIVO_SAIDA_MP4 = "video.mp4"
export const ARQUIVO_THUMBNAIL_JPG = "thumbnail.jpg"
export const ARQUIVO_LEGENDAS_ASS = "legendas.ass"

/**
 * Constrói o plano (§5) a partir do congelado da peça. Lança
 * `FalhaPermanenteError` se faltar áudio ou se a timeline violar a fórmula
 * (inclusive o respiro do CTA) — ANTES de qualquer comando ffmpeg.
 */
export function montarPlanoMontagem(args: {
  shots: ShotRoteiro[]
  itensTts: Record<string, TtsItem>
  render: RenderEstado
  resolucao: { largura: number; altura: number }
  fMs?: number
  respiroCtaMs?: number
  fps?: number
}): PlanoMontagem {
  const { shots, itensTts, render } = args
  const fMs = args.fMs ?? F_XFADE_MS
  const respiroCtaMs = Math.max(
    RESPIRO_MIN_CTA_MS,
    args.respiroCtaMs ?? RESPIRO_CTA_PADRAO_MS,
  )
  if (!Array.isArray(shots) || shots.length === 0) {
    throw new FalhaPermanenteError("montagem: roteiro sem shots — nada a montar")
  }
  const n = shots.length
  const alertas: string[] = []
  const ramos: RamoMontagem[] = []
  const duracoesMs: number[] = []
  const audioCtaMs: number[] = []

  const pngs = Array.isArray(render.pngs) ? render.pngs : []
  for (let k = 1; k <= n; k += 1) {
    const item = itensTts[String(k)]
    if (!item || !Number.isFinite(item.duracaoMs) || item.duracaoMs <= 0) {
      throw new FalhaPermanenteError(
        `montagem: áudio da frase ${k} ausente — tts ainda não concluiu todas as ${n} frases`,
      )
    }
    const audioMs = Math.round(item.duracaoMs)
    // §5: ramo visual = áudio; piso F+40ms evita xfade que "anda para trás";
    // CTA ganha o respiro após a fala.
    let visualMs = audioMs
    if (k === n) {
      visualMs = audioMs + respiroCtaMs
    } else if (visualMs <= fMs) {
      alertas.push(
        `ramo ${k}: áudio ${audioMs}ms ≤ crossfade ${fMs}ms — empurrado para ${fMs + 40}ms`,
      )
      visualMs = fMs + 40
    }
    const shot = shots[k - 1] as ShotRoteiro
    let origem: RamoMontagem["origem"] = "slide"
    let assetImagemId: number | null
    let imagem: string
    const demo = render.demos?.find((d) => d.shot === k)
    const broll = render.brolls?.find((b) => b.shot === k)
    if (shot.tipo === "demo" && demo) {
      origem = "demo"
      assetImagemId = demo.assetId
      imagem = demo.arquivo
    } else if (shot.tipo === "flux_broll" && broll) {
      origem = "broll"
      assetImagemId = broll.assetId
      imagem = broll.arquivo
    } else {
      assetImagemId = pngs[k - 1] ?? null
      if (assetImagemId == null) {
        throw new FalhaPermanenteError(
          `montagem: sem slide PNG para o ramo ${k} (render.pngs tem ${pngs.length} entradas)`,
        )
      }
      imagem = `slide${k}.png`
      if (shot.tipo !== "slide") {
        alertas.push(`ramo ${k}: ${shot.tipo} sem imagem própria — usa slide`)
      }
    }
    if (k === n) audioCtaMs.push(audioMs)
    ramos.push({
      indice: k,
      imagem,
      audio: `frase${k}.mp3`,
      origem,
      assetImagemId,
      assetAudioId: item.assetId,
      duracaoVisualMs: visualMs,
      duracaoAudioMs: audioMs,
    })
    duracoesMs.push(visualMs)
  }

  // Fórmula §5 + restrição do CTA — erro permanente se violada (critério).
  let timeline: ResultadoTimeline
  try {
    timeline = calcularTimeline({
      duracoesMs,
      audioCtaMs: audioCtaMs[0],
      fMs,
      respiroCtaMs,
    })
  } catch (erro) {
    if (erro instanceof ErroTimeline) {
      throw new FalhaPermanenteError(`montagem: ${mensagemDe(erro)}`, { cause: erro })
    }
    throw erro
  }

  const eventos = montarEventosLegenda({
    frases: shots.map((s) => s.frase),
    atrasosMs: timeline.atrasosMs,
    duracoesAudioMs: ramos.map((r) => r.duracaoAudioMs),
    totalMs: timeline.totalMs,
  })

  return {
    ramos,
    timeline,
    eventos,
    arquivoAss: ARQUIVO_LEGENDAS_ASS,
    arquivoSaida: ARQUIVO_SAIDA_MP4,
    arquivoThumbnail: ARQUIVO_THUMBNAIL_JPG,
    // §6: thumbnail = frame do CTA (clamp para não cair no fade out).
    instanteThumbnailMs: Math.min(
      timeline.atrasosMs[n - 1] as number,
      Math.max(0, timeline.totalMs - 1000),
    ),
    alertas,
  }
}

/**
 * argv parametrizado por N ramos (§6). Uma única entrada de verdade para o
 * comando — specs asserem os filtros sem executar ffmpeg. Tokens `{F:nome}`
 * (input) e `{O:nome}` (output) são resolvidos pelo RenderExecutor para o
 * caminho da sessão; o binário NUNCA aparece aqui (vem da config).
 */
export function montarComandosFfmpeg(args: ArgsComandos): ComandoMidia[] {
  const fps = args.fps ?? FPS_VIDEO
  const preset = args.preset ?? "medium"
  const crf = args.crf ?? 19
  const bitrate = args.bitrateAudioKbps ?? 160
  const fadeOut = args.fadeOutSeg ?? 0.6
  const { ramos, timeline, largura, altura } = args
  const n = ramos.length
  const fSeg = seg(timeline.fMs)

  const comandosPreparacao: string[] = []
  const rotulosVideo: string[] = []
  const rotulosAudio: string[] = []
  ramos.forEach((ramo, i) => {
    const frames = Math.max(1, Math.round((ramo.duracaoVisualMs / 1000) * fps))
    // scale/crop POR ORIGEM: b-roll (1024²) entra em increase+crop; slide/
    // demo já têm o tamanho do canal → scale simples (pode ser idempotente).
    const ajuste =
      ramo.origem === "broll"
        ? `scale=${largura}:${altura}:force_original_aspect_ratio=increase,crop=${largura}:${altura}`
        : `scale=${largura}:${altura}`
    const video = `[${i}:v]${ajuste},` +
      `zoompan=z='min(zoom+0.0006,1.10)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${largura}x${altura}:fps=${fps},` +
      `setsar=1,format=yuv420p[v${i}]`
    // atrasosMs[j] = instante em que o shot j+1 começa (§5); ramo 1 → 0.
    const atraso = Math.round(timeline.atrasosMs[ramo.indice - 1] ?? 0)
    const audio = `[${n + i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
      `adelay=${atraso}|${atraso}[a${i}]`
    comandosPreparacao.push(video, audio)
    rotulosVideo.push(`[v${i}]`)
    rotulosAudio.push(`[a${i}]`)
  })

  // Cadeia xfade F fixo: off_k do timeline é o offset absoluto de cada junção.
  let ultimoVideo = rotulosVideo[0] as string
  if (n > 1) {
    ramos.forEach((_ramo, i) => {
      if (i === 0) return
      const saida = `[xf${i}]`
      comandosPreparacao.push(
        `${ultimoVideo}${rotulosVideo[i]}xfade=transition=fade:duration=${fSeg}:offset=${seg(
          timeline.offsetsMs[i - 1] as number,
        )}${saida}`,
      )
      ultimoVideo = saida
    })
  }

  const stFade = seg(Math.max(0, timeline.totalMs - fadeOut * 1000))
  comandosPreparacao.push(
    `${ultimoVideo}subtitles=filename={F:${args.arquivoAss}},fade=t=out:st=${stFade}:d=${seg(
      fadeOut * 1000,
    )}[vout]`,
    `${rotulosAudio.join("")}amix=inputs=${n}:normalize=0:duration=longest,apad[aout]`,
  )

  const argsVideo: string[] = ["-y"]
  for (const ramo of ramos) argsVideo.push("-i", `{F:${ramo.imagem}}`)
  for (const ramo of ramos) argsVideo.push("-i", `{F:${ramo.audio}}`)
  argsVideo.push(
    "-filter_complex",
    comandosPreparacao.join(";"),
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-preset",
    preset,
    "-crf",
    String(crf),
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    `${bitrate}k`,
    "-movflags",
    "+faststart",
    "-t",
    seg(timeline.totalMs),
    `{O:${args.arquivoSaida}}`,
  )

  const argsThumb: string[] = [
    "-y",
    "-ss",
    seg(args.instanteThumbnailMs),
    "-i",
    `{O:${args.arquivoSaida}}`,
    "-frames:v",
    "1",
    "-q:v",
    "3",
    `{O:${args.arquivoThumbnail}}`,
  ]

  const argsProbe: string[] = [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_streams",
    "-show_format",
    `{O:${args.arquivoSaida}}`,
  ]

  return [
    { binaria: "ffmpeg", args: argsVideo },
    { binaria: "ffmpeg", args: argsThumb },
    { binaria: "ffprobe", args: argsProbe },
  ]
}

/**
 * Detecta faststart REAL em bytes de MP4: box `moov` precisa preceder `mdat`
 * nas estruturas de topo (ffprobe não expõe isso de forma estável — a leitura
 * do contêiner é a evidência). Indeterminado (falta box) ⇒ false.
 */
export function temFaststartMp4(bytes: Uint8Array): boolean {
  const view = new DataView(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  )
  let moovPos = -1
  let mdatPos = -1
  let pos = 0
  let seguranca = 0
  while (pos + 8 <= bytes.length && seguranca < 64) {
    seguranca += 1
    let tamanho = view.getUint32(pos)
    const tipo = String.fromCharCode(
      bytes[pos + 4] as number,
      bytes[pos + 5] as number,
      bytes[pos + 6] as number,
      bytes[pos + 7] as number,
    )
    if (tamanho === 1) {
      if (pos + 16 > bytes.length) break
      tamanho = Number(view.getBigUint64(pos + 8))
    }
    if (tamanho < 8 || pos + tamanho > bytes.length) break
    if (tipo === "moov" && moovPos < 0) moovPos = pos
    if (tipo === "mdat" && mdatPos < 0) mdatPos = pos
    pos += tamanho
  }
  if (moovPos < 0 || mdatPos < 0) return false
  return moovPos < mdatPos
}

/** Analisa o JSON do ffprobe contra o esperado (§7 gate mínimo da montagem). */
export function verificarSaidaFfprobe(args: {
  json: unknown
  largura: number
  altura: number
  fps: number
  totalMs: number
  mp4Bytes: Uint8Array
}): VerificacaoMontagem {
  const motivos: string[] = []
  const bruto = (args.json ?? {}) as {
    streams?: Array<Record<string, unknown>>
    format?: Record<string, unknown>
  }
  const streams = Array.isArray(bruto.streams) ? bruto.streams : []
  const video = streams.find((s) => String(s.codec_type) === "video")
  const audio = streams.find((s) => String(s.codec_type) === "audio")
  const resultado: VerificacaoMontagem = {
    ok: false,
    motivos,
    temVideo: false,
    temAudio: false,
    faststart: false,
  }
  if (!video) motivos.push("sem stream de vídeo")
  if (!audio) motivos.push("sem stream de áudio")
  if (video) {
    resultado.temVideo = true
    resultado.codecVideo = typeof video.codec_name === "string" ? video.codec_name : undefined
    resultado.largura = Number(video.width) || undefined
    resultado.altura = Number(video.height) || undefined
    resultado.pixFmt = typeof video.pix_fmt === "string" ? video.pix_fmt : undefined
    const taxa = String(video.avg_frame_rate ?? video.r_frame_rate ?? "")
    const [num, den] = taxa.split("/")
    const fps = den ? Number(num) / Number(den) : Number(taxa)
    resultado.fps = Number.isFinite(fps) ? fps : undefined
    if (resultado.largura !== args.largura || resultado.altura !== args.altura) {
      motivos.push(
        `resolução ${String(resultado.largura)}x${String(resultado.altura)} ≠ ` +
          `${args.largura}x${args.altura}`,
      )
    }
    if (resultado.pixFmt !== "yuv420p") {
      motivos.push(`pix_fmt "${String(resultado.pixFmt)}" ≠ yuv420p`)
    }
    if (resultado.codecVideo !== "h264") {
      motivos.push(`codec de vídeo "${String(resultado.codecVideo)}" ≠ h264`)
    }
    if (resultado.fps === undefined || Math.abs(resultado.fps - args.fps) > 0.02) {
      motivos.push(`fps ${String(resultado.fps)} ≠ ${args.fps}`)
    }
  }
  if (audio) {
    resultado.temAudio = true
    resultado.codecAudio = typeof audio.codec_name === "string" ? audio.codec_name : undefined
    if (resultado.codecAudio !== "aac") motivos.push(`codec de áudio ≠ aac`)
  }
  const duracao = Number(bruto.format?.duration)
  if (Number.isFinite(duracao)) {
    resultado.duracaoSegundos = duracao
    if (Math.abs(duracao * 1000 - args.totalMs) > 750) {
      motivos.push(
        `duração ${duracao.toFixed(3)}s afastada do planejado ${seg(args.totalMs)}s (>750ms)`,
      )
    }
  } else {
    motivos.push("ffprobe não reportou duração do contêiner")
  }
  resultado.faststart = temFaststartMp4(args.mp4Bytes)
  if (!resultado.faststart) motivos.push("moov não precede mdat (sem +faststart real)")
  resultado.ok = motivos.length === 0
  return resultado
}

// ============================================================================
// Job handler `montagem`
// ============================================================================

export interface LeitorArtefato {
  baixar(chave: string): Promise<{ stream: Readable }>
}

export interface PipelineVideoMontagemDeps {
  arte: ResolvedorDeRepositorioArte
  storage: GravadorArtefato & LeitorArtefato
  env?: Record<string, string | undefined>
  criarExecutor?: (
    env: Record<string, string | undefined>,
    porta?: PortaExecucao,
  ) => RenderExecutorMidia
}

async function lerStreamParaBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  }
  return Buffer.concat(chunks)
}

export class PipelineVideoMontagem {
  constructor(private readonly deps: PipelineVideoMontagemDeps) {}

  private get env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env
  }

  private executor(): RenderExecutorMidia {
    const criar = this.deps.criarExecutor ?? ((env, porta) => criarRenderExecutor(env, porta))
    return criar(this.env)
  }

  registrarNo(worker: OrquestradorWorker): void {
    worker.registrarHandler("montagem", (ctx) => this.executarMontagem(ctx))
  }

  private async executarMontagem(ctx: ContextoExecucaoJob): Promise<ResultadoMontagemHandler> {
    const meta = lerMetaPipelineVideo(ctx.entradaBase)
    if (!meta) {
      throw new FalhaPermanenteError(
        "montagem: job sem marcador de pipeline de vídeo (não sei o que montar)",
      )
    }
    const repo = await this.deps.arte.paraProjeto(ctx.projetoId)
    try {
      return await this.processarMontagem(ctx, meta, repo)
    } catch (erro) {
      await this.tratarFalhaMontagem(ctx, meta, repo, erro)
      throw erro
    }
  }

  private async processarMontagem(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineVideo,
    repo: RepositorioPipelineArte,
  ): Promise<ResultadoMontagemHandler> {
    const peca = await repo.obterPeca(meta.pecaId)
    if (!peca) {
      throw new FalhaPermanenteError(`montagem: peça ${meta.pecaId} não existe`)
    }
    const estadoPeca = (peca.metadados ?? {}) as {
      roteiro?: { shots?: ShotRoteiro[] }
      render?: RenderEstado
      tts?: { nFrases?: number; itens?: Record<string, TtsItem>; montagemJobId?: number }
      montagem?: { concluido?: boolean }
    }
    // Idempotência: peça já montada nesta rev → no-op (cobre corrida do fan-in).
    if (estadoPeca.montagem?.concluido === true) {
      return {
        custoRealCentavos: 0,
        promptFinal: ctx.promptVariado,
      }
    }
    if (!["fila", "gerando", "em_revisao"].includes(peca.status)) {
      throw new FalhaPermanenteError(
        `montagem: peça ${peca.id} em "${peca.status}" — pipeline só monta em produção`,
      )
    }
    await repo.transicionarPeca(peca.id, { de: [peca.status], para: "gerando" })

    const fps = FPS_VIDEO
    const shots = estadoPeca.roteiro?.shots
    const itens = estadoPeca.tts?.itens
    const render = estadoPeca.render
    if (!Array.isArray(shots) || !itens || !render) {
      throw new FalhaPermanenteError(
        "montagem: metadados incompletos (roteiro.shots/tts.itens/render) — encadeamento quebrado",
      )
    }
    const respiroCfg = await repo.obterConfiguracao("respiro_cta_ms")
    const respiroCtaMs =
      typeof respiroCfg?.ms === "number" && Number.isFinite(respiroCfg.ms)
        ? Math.max(RESPIRO_MIN_CTA_MS, Math.round(respiroCfg.ms))
        : undefined
    const plano = montarPlanoMontagem({
      shots,
      itensTts: itens,
      render,
      resolucao: meta.resolucao,
      respiroCtaMs,
      fps,
    })

    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.montagem_planejada",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      dados: {
        totalMs: plano.timeline.totalMs,
        offsetsMs: plano.timeline.offsetsMs,
        atrasosMs: plano.timeline.atrasosMs,
        ramos: plano.ramos.map((r) => ({
          i: r.indice,
          origem: r.origem,
          visualMs: r.duracaoVisualMs,
          audioMs: r.duracaoAudioMs,
        })),
        alertas: plano.alertas,
      },
    })

    // 1) Baixa inputs (imagens PNG + mp3) do storage para a sessão.
    const enviar: Array<{ nome: string; bytes: Uint8Array }> = []
    for (const ramo of plano.ramos) {
      const imagem = await repo.obterAssetPorId(ramo.assetImagemId)
      if (!imagem || imagem.url.startsWith("pendente://")) {
        throw new FalhaTransitoriaError(
          `montagem: asset de imagem do ramo ${ramo.indice} indisponível (upload pendente?)`,
        )
      }
      const audio = await repo.obterAssetPorId(ramo.assetAudioId)
      if (!audio || audio.url.startsWith("pendente://")) {
        throw new FalhaTransitoriaError(
          `montagem: asset de áudio do ramo ${ramo.indice} indisponível (upload pendente?)`,
        )
      }
      enviar.push({ nome: ramo.imagem, bytes: await this.baixarBytes(imagem.url) })
      enviar.push({ nome: ramo.audio, bytes: await this.baixarBytes(audio.url) })
    }
    const ass = montarAssLegendas({
      eventos: plano.eventos,
      largura: meta.resolucao.largura,
      altura: meta.resolucao.altura,
    })
    enviar.push({ nome: plano.arquivoAss, bytes: Buffer.from(ass, "utf8") })

    // 2) ffmpeg → mp4, thumbnail, ffprobe (sessão única no transporte configurado).
    const executor = this.executor()
    const startedAt = Date.now()
    const resultado = await executor.executarMidia({
      rotulo: `montagem-${peca.id}-${meta.rev}`,
      enviar,
      comandos: montarComandosFfmpeg({
        ramos: plano.ramos,
        timeline: plano.timeline,
        largura: meta.resolucao.largura,
        altura: meta.resolucao.altura,
        fps,
        arquivoAss: plano.arquivoAss,
        arquivoSaida: plano.arquivoSaida,
        arquivoThumbnail: plano.arquivoThumbnail,
        instanteThumbnailMs: plano.instanteThumbnailMs,
      }),
      capturar: [plano.arquivoSaida, plano.arquivoThumbnail],
    })
    const duracaoExecucaoMs = Date.now() - startedAt

    const mp4 = resultado.arquivos[plano.arquivoSaida]
    const jpg = resultado.arquivos[plano.arquivoThumbnail]
    if (!mp4 || mp4.length === 0) {
      throw new FalhaTransitoriaError("montagem: ffmpeg não devolveu o MP4")
    }
    if (!jpg || jpg.length === 0) {
      throw new FalhaTransitoriaError("montagem: ffmpeg não devolveu a thumbnail")
    }

    // 3) VERIFICAÇÃO obrigatória antes de qualquer estado `pronta` (§7).
    let probeJson: unknown
    try {
      probeJson = JSON.parse(resultado.saidas[2] ?? "{}")
    } catch {
      throw new FalhaTransitoriaError("montagem: ffprobe devolveu JSON ilegível")
    }
    const verificacao = verificarSaidaFfprobe({
      json: probeJson,
      largura: meta.resolucao.largura,
      altura: meta.resolucao.altura,
      fps,
      totalMs: plano.timeline.totalMs,
      mp4Bytes: mp4,
    })
    if (!verificacao.ok) {
      throw new FalhaTransitoriaError(
        `montagem: verificação §7 reprovou — ${verificacao.motivos.join("; ")}`,
      )
    }

    // 4) Artefatos → assets imutáveis + peça (URLs, duração, timeline).
    const assetMp4 = await this.persistirAsset(ctx, repo, mp4, {
      tipo: "video",
      arquivo: `peca${peca.id}-rev${meta.rev}.mp4`,
      mime: "video/mp4",
      tema: `montagem peca ${peca.id} rev ${meta.rev}`,
      tags: ["video", "mp4", `peca:${peca.id}`, `rev:${meta.rev}`, `formato:${meta.formato}`],
      meta,
    })
    const assetJpg = await this.persistirAsset(ctx, repo, jpg, {
      // FIX 2026-12-15 (Marketing Global E2E): assets.tipo é enum
      // ('imagem','video','audio','roteiro','slide_html','outro') — 'thumbnail'
      // não existe no enum e o INSERT morria com "Data truncated for column
      // 'tipo'" (montagem falho, classe permanente, na peça 5 rev 3).
      tipo: "imagem",
      arquivo: `peca${peca.id}-rev${meta.rev}-thumb.jpg`,
      mime: "image/jpeg",
      tema: `thumbnail peca ${peca.id} rev ${meta.rev} (frame do CTA)`,
      tags: ["video", "thumbnail", `peca:${peca.id}`, `rev:${meta.rev}`],
      meta,
    })

    const custoReal = await this.custoMontagem(repo, ctx, duracaoExecucaoMs)
    const pecaAtual = await repo.obterPeca(peca.id)
    const custoHerdado = (pecaAtual?.metadados as { custo?: { porEtapa?: unknown[] } } | undefined)
      ?.custo?.porEtapa
    const herdadas = Array.isArray(custoHerdado)
      ? custoHerdado.filter((e) => {
          const etapa = String((e as { etapa?: string })?.etapa ?? "")
          return etapa !== "montagem"
        })
      : []

    await repo.transicionarPeca(peca.id, {
      de: ["gerando", "fila"],
      para: "em_revisao",
      artefinalUrl: assetMp4.url,
      thumbnailUrl: assetJpg.url,
      duracaoSegundos: Math.round(plano.timeline.totalMs / 1000),
      metadadosPatch: {
        timeline: {
          fMs: plano.timeline.fMs,
          fps,
          offsetsMs: plano.timeline.offsetsMs,
          atrasosMs: plano.timeline.atrasosMs,
          duracoesRamosMs: plano.ramos.map((r) => r.duracaoVisualMs),
          duracoesAudioMs: plano.ramos.map((r) => r.duracaoAudioMs),
          totalMs: plano.timeline.totalMs,
          offsetsSegundos: plano.timeline.offsetsSegundos,
          totalSegundos: plano.timeline.totalSegundos,
          respiroFinalMs: plano.timeline.respiroFinalMs,
          em: new Date().toISOString(),
        },
        montagem: {
          concluido: true,
          transporte: resultado.transporte,
          resolucao: meta.resolucao,
          mp4AssetId: assetMp4.id,
          mp4Hash: assetMp4.hash,
          thumbnailAssetId: assetJpg.id,
          thumbnailHash: assetJpg.hash,
          instanteThumbnailMs: plano.instanteThumbnailMs,
          duracaoExecucaoMs,
          alertas: plano.alertas,
          verificacao,
          em: new Date().toISOString(),
        },
        custo: {
          porEtapa: [
            ...herdadas,
            {
              etapa: "montagem",
              jobId: ctx.job.id,
              provedorId: null,
              modelo: null,
              estimadoCentavos: ctx.job.custoEstimadoCentavos ?? 0,
              realCentavos: custoReal,
              tokensUsados: null,
            },
          ],
        },
      },
    })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.montagem_pronta",
      pecaId: peca.id,
      rev: meta.rev,
      dados: {
        mp4AssetId: assetMp4.id,
        thumbnailAssetId: assetJpg.id,
        totalMs: plano.timeline.totalMs,
        transporte: resultado.transporte,
        custoRealCentavos: custoReal,
        verificacao: { ok: verificacao.ok },
      },
    })

    return {
      custoRealCentavos: custoReal,
      duracaoSegundos: plano.timeline.totalMs / 1000,
      promptFinal: ctx.promptVariado,
      verificacao,
    }
  }

  /**
   * Custo real: `custo_minuto_maquina_centavos` ({centavosPorMinuto}) ×
   * minutos de execução (teto), + o que a fila já estimou. Sem config → 0
   * real de provedor (tempo de máquina local é o custo known do pipeline).
   */
  private async custoMontagem(
    repo: RepositorioPipelineArte,
    ctx: ContextoExecucaoJob,
    duracaoExecucaoMs: number,
  ): Promise<number> {
    const cfg = await repo.obterConfiguracao("custo_minuto_maquina_centavos")
    const porMinuto = Number(cfg?.centavosPorMinuto ?? (cfg as { centavos?: number } | null)?.centavos ?? 0)
    if (!Number.isFinite(porMinuto) || porMinuto <= 0) {
      return ctx.job.custoEstimadoCentavos ?? 0
    }
    const minutos = Math.ceil(duracaoExecucaoMs / 60_000)
    return Math.round(porMinuto * minutos)
  }

  private async baixarBytes(chave: string): Promise<Uint8Array> {
    try {
      const obj = await this.deps.storage.baixar(chave)
      return new Uint8Array(await lerStreamParaBuffer(obj.stream))
    } catch (erro) {
      throw new FalhaTransitoriaError(`montagem: download de "${chave}" falhou`, {
        cause: erro,
      })
    }
  }

  private async persistirAsset(
    ctx: ContextoExecucaoJob,
    repo: RepositorioPipelineArte,
    bytes: Uint8Array,
    spec: {
      tipo: string
      arquivo: string
      mime: string
      tema: string
      tags: string[]
      meta: MetaPipelineVideo
    },
  ): Promise<{ id: number; hash: string; url: string }> {
    const hash = sha256Hex(bytes)
    const existente = await repo.buscarAssetPorHash(hash)
    if (existente && !existente.url.startsWith("pendente://")) {
      return { id: existente.id, hash, url: existente.url }
    }
    const assetId =
      existente?.id ??
      (await (async () => {
        const criado = await repo.inserirAsset({
          tipo: spec.tipo,
          url: urlPendenteAsset(hash),
          hash,
          origem: "job",
          jobId: ctx.job.id,
          pecaOrigemId: spec.meta.pecaId,
          tema: spec.tema,
          campanhaId: spec.meta.campanhaId,
          tags: spec.tags,
        })
        if (!criado) {
          throw new FalhaTransitoriaError(`montagem: falha ao registrar asset ${spec.tipo}`)
        }
        return criado.id
      })())
    let gravado: { chave: string }
    try {
      gravado = await this.deps.storage.gravarAsset(
        assetId,
        spec.arquivo,
        Readable.from([Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]),
        spec.mime,
        bytes.length,
      )
    } catch (erro) {
      if (erro instanceof FalhaPermanenteError) throw erro
      throw new FalhaTransitoriaError(
        `montagem: upload de ${spec.arquivo} falhou: ${mensagemDe(erro)}`,
        { cause: erro },
      )
    }
    await repo.definirUrlAsset(assetId, gravado.chave)
    return { id: assetId, hash, url: gravado.chave }
  }

  /** Peça acompanha a fila (retry máx. 2 → `falho`), mesmo padrão das etapas. */
  private async tratarFalhaMontagem(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineVideo,
    repo: RepositorioPipelineArte,
    erro: unknown,
  ): Promise<void> {
    const maxAttempts = ctx.job.maxAttempts ?? 2
    const retriesUsados = Math.max((ctx.job.attempt ?? ctx.attempt) - 1, 0)
    const permanente = classeDaFalha(erro) === "permanente"
    const definitiva = permanente || retriesUsados >= maxAttempts
    const motivo = `[montagem] ${mensagemDe(erro)}`
    try {
      if (definitiva) {
        const mudou = await repo.transicionarPeca(meta.pecaId, {
          de: ["fila", "gerando"],
          para: "falho",
          metadadosPatch: {
            falha: {
              motivo,
              etapa: "montagem",
              attempt: ctx.attempt,
              definitiva: true,
              em: new Date().toISOString(),
            },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "video.falho",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: mudou ? "falho" : null,
          motivo,
          dados: { etapa: "montagem", classe: permanente ? "permanente" : "transitorio_esgotado" },
        })
      } else {
        await repo.transicionarPeca(meta.pecaId, {
          de: ["gerando", "fila"],
          para: "fila",
          metadadosPatch: {
            falha: {
              motivo,
              etapa: "montagem",
              attempt: ctx.attempt,
              definitiva: false,
              em: new Date().toISOString(),
            },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "video.retry_agendado",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: "fila",
          motivo,
          dados: { etapa: "montagem" },
        })
      }
    } catch (erroRepo) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "video.erro_de_estado",
        pecaId: meta.pecaId,
        motivo: `falha ao atualizar estado da peça: ${mensagemDe(erroRepo)}`,
      }).catch(() => undefined)
    }
  }

  private async anexarEvento(
    repo: RepositorioPipelineArte,
    jobId: number,
    evento: Parameters<RepositorioPipelineArte["anexarEventoPipeline"]>[1],
  ): Promise<void> {
    try {
      await repo.anexarEventoPipeline(jobId, { ...evento, em: new Date().toISOString() })
    } catch {
      /* log de pipeline nunca trava a esteira */
    }
  }
}

function classeDaFalha(erro: unknown): "transitorio" | "permanente" {
  if (erro instanceof FalhaTransitoriaError) return "transitorio"
  if (erro instanceof FalhaPermanenteError) return "permanente"
  return classificarErro(erro)
}

/** Tipo auxiliar para o spec (evita import não usado quando só asserts). */
export type { PecaArte }
