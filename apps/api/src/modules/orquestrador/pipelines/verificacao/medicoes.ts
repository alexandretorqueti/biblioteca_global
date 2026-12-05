/**
 * Medições de vídeo para o checklist §7 (subtarefa 7) — funções PURAS de
 * parsing das saídas de ffprobe/ffmpeg capturadas pelo RenderExecutor
 * (`executarMidia` devolve stdout por comando). Zero execução aqui: o
 * PipelineVerificacao monta os comandos e injeta estas funções.
 *
 * Por que `astats` em vez de `volumedetect`: o executor captura SOMENTE
 * stdout (render-executor.ts), e o `volumedetect` escreve via av_log
 * (stderr). `astats=metadata=1:reset=0` acumulado + `ametadata=print:file=-`
 * entrega na stdout o MESMO RMS global que o volumedetect reporta como
 * `mean_volume` (libavfilter, mesma medição). Documentado no item §11.
 */

export interface ProbeVideo {
  temVideo: boolean
  temAudio: boolean
  codecVideo?: string
  codecAudio?: string
  largura?: number
  altura?: number
  pixFmt?: string
  /** fps derivado de avg_frame_rate (fallback r_frame_rate). */
  fps?: number
  /** Duração do contêiner em ms (format.duration; fallback stream de vídeo). */
  duracaoMs?: number
}

function comoNumero(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN
  return Number.isFinite(n) ? n : undefined
}

function parseFps(bruto: unknown): number | undefined {
  if (typeof bruto !== "string") return undefined
  const [num, den] = bruto.split("/")
  const n = Number(num)
  const d = den === undefined ? 1 : Number(den)
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return undefined
  const fps = n / d
  return fps > 0 && fps < 1000 ? fps : undefined
}

/** `ffprobe -print_format json -show_streams -show_format` → projeção §7. */
export function parseProbeFfprobe(json: unknown): ProbeVideo {
  const bruto = (json ?? {}) as {
    streams?: Array<Record<string, unknown>>
    format?: Record<string, unknown>
  }
  const streams = Array.isArray(bruto.streams) ? bruto.streams : []
  const video = streams.find((s) => String(s.codec_type) === "video")
  const audio = streams.find((s) => String(s.codec_type) === "audio")
  const probe: ProbeVideo = { temVideo: !!video, temAudio: !!audio }
  if (video) {
    probe.codecVideo =
      typeof video.codec_name === "string" ? video.codec_name : undefined
    probe.largura = comoNumero(video.width)
    probe.altura = comoNumero(video.height)
    probe.pixFmt = typeof video.pix_fmt === "string" ? video.pix_fmt : undefined
    probe.fps = parseFps(video.avg_frame_rate) ?? parseFps(video.r_frame_rate)
  }
  if (audio) {
    probe.codecAudio =
      typeof audio.codec_name === "string" ? audio.codec_name : undefined
  }
  const durFormato = comoNumero(bruto.format?.duration)
  const durVideo = video ? comoNumero(video.duration) : undefined
  const dur = durFormato ?? durVideo
  if (dur !== undefined) probe.duracaoMs = Math.round(dur * 1000)
  return probe
}

/**
 * Saída de `ffmpeg -vf select='gt(scene,T)',metadata=print:file=- -an -f null -`
 * → timestamps (ms) de cada corte visual detectado (linhas `pts_time:S`).
 */
export function parseCortesPtsTime(stdout: string): number[] {
  const cortes: number[] = []
  const re = /pts_time:(-?\d+(?:[.,]\d+)?)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(stdout)) !== null) {
    const seg = Number(m[1]!.replace(",", "."))
    if (Number.isFinite(seg)) cortes.push(Math.round(seg * 1000))
  }
  return [...new Set(cortes)].sort((a, b) => a - b)
}

/**
 * Saída de `ffmpeg -af astats=metadata=1:reset=0,ametadata=print:key=lavfi
 * .astats.Overall.RMS_level:file=- -vn -f null -` → RMS global em dB (última
 * linha = acumulado reset=0; ≡ mean_volume do volumedetect). `-inf` → -Infinity.
 */
export function parseRmsGlobalDb(stdout: string): number | null {
  const re = /lavfi\.astats\.Overall\.RMS_level=(-?\d+(?:\.\d+)?|-inf)/g
  let m: RegExpExecArray | null
  let ultimo: number | null = null
  while ((m = re.exec(stdout)) !== null) {
    ultimo = m[1] === "-inf" ? Number.NEGATIVE_INFINITY : Number(m[1])
  }
  return ultimo
}

// ============================================================================
// Critério de sincronismo (documentado e parametrizável)
// ============================================================================

export interface ResultadoSincronismo {
  ok: boolean
  /** off_k sem corte na janela. */
  faltantes: number[]
  /** diagnóstico: para cada offset, o corte pareado (ms) ou null. */
  pareamento: Array<{ offsetMs: number; janela: [number, number]; corteMs: number | null }>
}

/**
 * Cada junção planejada `off_k` de `timeline.offsetsMs` precisa de UM corte
 * visual na janela `[off_k − tol, off_k + (fMs se corteJanelaFade, senão 0) + tol]`,
 * onde `tol = corteToleranciaMs` (default ±400 ms) e `fMs` é a duração do
 * xfade do plano (o pico do score de cena cai dentro da transição, que começa
 * em off_k e dura fMs). `cenaThreshold` controla a sensibilidade do detector
 * (`select=gt(scene,T)`). Corte pareado com voracidade esquerda, um por
 * janela — dois offsets nunca consomem o mesmo corte.
 */
export function verificarSincronismo(args: {
  offsetsMs: number[]
  cortesMs: number[]
  toleranciaMs: number
  fMs?: number
  janelaFade?: boolean
}): ResultadoSincronismo {
  const usados = new Set<number>()
  const faltantes: number[] = []
  const pareamento: ResultadoSincronismo["pareamento"] = []
  const cortes = [...args.cortesMs].sort((a, b) => a - b)
  for (const off of args.offsetsMs) {
    const fimExtra =
      args.janelaFade === false ? 0 : Math.max(0, Math.round(args.fMs ?? 0))
    const janela: [number, number] = [off - args.toleranciaMs, off + fimExtra + args.toleranciaMs]
    const achado = cortes.find((c) => c >= janela[0] && c <= janela[1] && !usados.has(c))
    if (achado === undefined) {
      faltantes.push(off)
      pareamento.push({ offsetMs: off, janela, corteMs: null })
    } else {
      usados.add(achado)
      pareamento.push({ offsetMs: off, janela, corteMs: achado })
    }
  }
  return { ok: faltantes.length === 0, faltantes, pareamento }
}
