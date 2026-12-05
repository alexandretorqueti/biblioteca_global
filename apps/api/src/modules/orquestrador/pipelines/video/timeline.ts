/**
 * Timeline do vídeo (§5 do Manual Global) — subtarefa 6 (macro #11).
 *
 * Lógica PURA (sem I/O, sem Nest): o corte de imagem é guiado pelo áudio.
 * Convenção de aritmética: TUDO em inteiros de milissegundos internamente —
 * float de segundos só na saída (3 casas), para drift acelerado em 14 shots
 * nunca embolar xfade com adelay.
 *
 * Fórmula (§5, N shots, o último é o CTA):
 *   off_1 = d_1 − F
 *   off_k = off_{k−1} + d_k − F        (k = 2..n−1)
 *   total = off_{n−1} + d_n
 *   atraso de áudio: delay_1 = 0; delay_k = off_{k−1}
 *
 * Restrição do CTA: total ≥ delay_n + A_n + respiro, com respiro ≥ 1.5s.
 * Como total = off_{n−1} + d_n e delay_n = off_{n−1}, isso equivale a
 * d_n ≥ A_n + respiro — violação é ERRO PERMANENTE antes de montar qualquer
 * frame (nada de ffmpeg rodando com plano inválido).
 *
 * Também exporta o ASS de legendas queimadas (§6/§11): eventos por frase
 * posicionados no terço seguro inferior (MarginV = 12% da altura — acima da
 * zona cortada por players mobile), paleta/Inter da IDENTIDADE_GLOBAL.
 */
import { IDENTIDADE_GLOBAL } from "./slides"

// ============================================================================
// Constantes do Manual
// ============================================================================

/** Crossfade fixo entre ramos (§5: F = 0.8s). */
export const F_XFADE_MS = 800
/** Piso do respiro pós-CTA exigido pela fórmula (§5: ≥ 1.5s). */
export const RESPIRO_MIN_CTA_MS = 1500
/** Respiro efetivo padrão — igual ao `RESPIRO_CTA_S` usado no roteiro (2s). */
export const RESPIRO_CTA_PADRAO_MS = 2000
/** fps do plano (§6: 25). */
export const FPS_VIDEO = 25
/** Gaps mínimos de vida/entre eventos de legenda. */
const LEGENDA_GAP_FIM_MS = 100
const LEGENDA_VIDA_MIN_MS = 300

// ============================================================================
// Erro da timeline (o handler traduz para FalhaPermanenteError)
// ============================================================================

/** Falha de cálculo da timeline — o vídeo NÃO é montado (erro permanente). */
export class ErroTimeline extends Error {
  constructor(mensagem: string) {
    super(mensagem)
    this.name = "ErroTimeline"
  }
}

// ============================================================================
// Cálculo (§5)
// ============================================================================

export interface ArgsTimeline {
  /**
   * Durações VISUAIS de cada shot em ms (d_1..d_n). Para o CTA (d_n) o
   * chamador já inclui o respiro — `A_n` separado permite a checagem.
   */
  duracoesMs: number[]
  /** Áudio real do CTA em ms (A_n); ausente ⇒ assume A_n = d_n. */
  audioCtaMs?: number
  /** Crossfade em ms (default F = 800). */
  fMs?: number
  /** Respiro exigido após a fala do CTA em ms (default 2000, piso 1500). */
  respiroCtaMs?: number
}

export interface ResultadoTimeline {
  /** off_k em ms inteiros, k = 1..n−1 (início de cada shot seguinte). */
  offsetsMs: number[]
  /** delay_k de áudio em ms: [0, off_1, …, off_{n−1}] (n entradas). */
  atrasosMs: number[]
  /** Durações visuais normalizadas (ms) usadas no cálculo. */
  duracoesMs: number[]
  totalMs: number
  /** Espelho em segundos (3 casas) para `metadados.timeline`/verificação. */
  offsetsSegundos: number[]
  atrasosSegundos: number[]
  totalSegundos: number
  fMs: number
  respiroCtaMs: number
  /** Folga real entre fim do áudio do CTA e o fim do vídeo (ms). */
  respiroFinalMs: number
}

function msValido(valor: unknown, rotulo: string): number {
  const n = typeof valor === "number" ? Math.round(valor) : Number.NaN
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ErroTimeline(`timeline: duração de ${rotulo} inválida (${String(valor)} ms)`)
  }
  return n
}

/**
 * Aplica a fórmula §5 e valida TODAS as invariâncias antes de devolver:
 * - d_k finito e > 0 para todo shot;
 * - d_k > F para k < n (ramo mais curto que o crossfade faria o offset
 *   retroceder — cortes fora de ordem são bug, não estilo);
 * - CTA: total ≥ delay_n + A_n + respiro (respiro ≥ 1.5s).
 */
export function calcularTimeline(args: ArgsTimeline): ResultadoTimeline {
  const fMs = args.fMs === undefined ? F_XFADE_MS : Math.round(args.fMs)
  if (!Number.isSafeInteger(fMs) || fMs <= 0) {
    throw new ErroTimeline(`timeline: crossfade F inválido (${String(args.fMs)})`)
  }
  const respiroCtaMs =
    args.respiroCtaMs === undefined ? RESPIRO_CTA_PADRAO_MS : Math.round(args.respiroCtaMs)
  if (!Number.isSafeInteger(respiroCtaMs) || respiroCtaMs < RESPIRO_MIN_CTA_MS) {
    throw new ErroTimeline(
      `timeline: respiro do CTA deve ser ≥ ${RESPIRO_MIN_CTA_MS}ms (recebido ${String(args.respiroCtaMs)})`,
    )
  }
  const brutas = args.duracoesMs
  if (!Array.isArray(brutas) || brutas.length === 0) {
    throw new ErroTimeline("timeline: nenhuma duração de shot recebida")
  }
  if (brutas.length > 64) {
    throw new ErroTimeline(`timeline: ${brutas.length} shots excede o plano (máx. 64)`)
  }
  const duracoesMs = brutas.map((d, i) => msValido(d, `shot ${i + 1}`))
  const n = duracoesMs.length

  // off_k = off_{k−1} + d_k − F, com off_1 = d_1 − F.
  const offsetsMs: number[] = []
  for (let k = 0; k < n - 1; k += 1) {
    const anterior = k === 0 ? 0 : (offsetsMs[k - 1] as number)
    const off = anterior + (duracoesMs[k] as number) - fMs
    if (off <= anterior) {
      throw new ErroTimeline(
        `timeline: shot ${k + 1} (${duracoesMs[k]}ms) não avança a linha do tempo ` +
          `(crossfade F=${fMs}ms ≥ duração do ramo)`,
      )
    }
    offsetsMs.push(off)
  }
  const atrasosMs = duracoesMs.map((_, k) => (k === 0 ? 0 : (offsetsMs[k - 1] as number)))
  const totalMs = (n === 1 ? 0 : (offsetsMs[n - 2] as number)) + (duracoesMs[n - 1] as number)

  // Restrição do CTA (§5): total ≥ delay_n + A_n + respiro.
  const audioCtaMs =
    args.audioCtaMs === undefined ? (duracoesMs[n - 1] as number) : msValido(args.audioCtaMs, "áudio do CTA")
  const delayCtaMs = atrasosMs[n - 1] as number
  const respiroFinalMs = totalMs - delayCtaMs - audioCtaMs
  if (respiroFinalMs < respiroCtaMs) {
    throw new ErroTimeline(
      `timeline: CTA sem respiro — vídeo termina ${respiroFinalMs}ms após a fala ` +
        `(exigido ≥ ${respiroCtaMs}ms; aumente a duração visual do último shot)`,
    )
  }

  const s = (ms: number) => Math.round(ms) / 1000
  return {
    offsetsMs,
    atrasosMs,
    duracoesMs,
    totalMs,
    offsetsSegundos: offsetsMs.map(s),
    atrasosSegundos: atrasosMs.map(s),
    totalSegundos: s(totalMs),
    fMs,
    respiroCtaMs,
    respiroFinalMs,
  }
}

// ============================================================================
// ASS de legendas queimadas (§6 "subtitles烧 com ASS no terço seguro")
// ============================================================================

export interface EventoLegenda {
  texto: string
  inicioMs: number
  fimMs: number
}

export interface ArgsEventosLegenda {
  /** Frases na ordem dos shots (CTA incluso). */
  frases: string[]
  /** delay_k de áudio em ms (same length). */
  atrasosMs: number[]
  /** Duração real de cada áudio em ms (same length). */
  duracoesAudioMs: number[]
  /** Fim absoluto do vídeo — eventos são clamados a ele. */
  totalMs: number
}

/** Uma legenda por frase, do início da fala ao fim dela (menos um respiro). */
export function montarEventosLegenda(args: ArgsEventosLegenda): EventoLegenda[] {
  const { frases, atrasosMs, duracoesAudioMs, totalMs } = args
  if (frases.length !== atrasosMs.length || frases.length !== duracoesAudioMs.length) {
    throw new ErroTimeline("legendas: frases/atrasos/durações têm tamanhos diferentes")
  }
  const eventos: EventoLegenda[] = []
  for (let i = 0; i < frases.length; i += 1) {
    const texto = String(frases[i] ?? "").replace(/\s+/g, " ").trim()
    if (!texto) continue
    const inicio = Math.max(0, Math.round(atrasosMs[i] as number))
    let fim = inicio + Math.round(duracoesAudioMs[i] as number) - LEGENDA_GAP_FIM_MS
    fim = Math.min(fim, Math.round(totalMs))
    if (fim - inicio < LEGENDA_VIDA_MIN_MS) fim = Math.min(inicio + LEGENDA_VIDA_MIN_MS, Math.round(totalMs))
    if (fim <= inicio) continue
    eventos.push({ texto, inicioMs: inicio, fimMs: fim })
  }
  return eventos
}

/** ms → `H:MM:SS.cc` do ASS. */
export function assTempo(ms: number): string {
  const total = Math.max(0, Math.round(ms))
  const cs = Math.floor(total / 10) % 100
  const seg = Math.floor(total / 1000) % 60
  const min = Math.floor(total / 60_000) % 60
  const hora = Math.floor(total / 3_600_000)
  const p = (v: number, l = 2) => String(v).padStart(l, "0")
  return `${hora}:${p(min)}:${p(seg)}.${p(cs)}`
}

/** #RRGGBB → &HAABBGGRR (ASS é BGR; &H00 alfa = opaco). */
export function corAss(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return "&H00FFFFFF"
  const rr = m[1]!.slice(0, 2)
  const gg = m[1]!.slice(2, 4)
  const bb = m[1]!.slice(4, 6)
  return `&H00${bb.toUpperCase()}${gg.toUpperCase()}${rr.toUpperCase()}`
}

/**
 * Fração da altura usada como MarginV — a base da legenda fica no TERÇO
 * seguro inferior (12% do pé da tela: acima das UIs de player mobile e
 * dentro do terço de baixo, como pede o Manual §6).
 */
export const MARGEM_SEGURA_INFERIOR = 0.12

export function tamanhoFonteLegenda(altura: number): number {
  const bruto = Math.round(altura * 0.0445) // ~48px em 1080
  return Math.min(64, Math.max(36, bruto))
}

export interface ArgsAss {
  eventos: EventoLegenda[]
  largura: number
  altura: number
}

/** Monta o arquivo .ass completo (estilo Inter + contorno azul-marinho). */
export function montarAssLegendas(args: ArgsAss): string {
  const { eventos, largura, altura } = args
  if (!Number.isSafeInteger(largura) || largura <= 0 || !Number.isSafeInteger(altura) || altura <= 0) {
    throw new ErroTimeline(`legendas: resolução inválida ${largura}x${altura}`)
  }
  const P = IDENTIDADE_GLOBAL.paleta
  const fonte = IDENTIDADE_GLOBAL.tipografia.familia
  const linhas = [
    "[Script Info]",
    "; Gerado pelo pipeline Marketing Global (Manual §6 — legendas queimadas)",
    "ScriptType: v4.00+",
    `PlayResX: ${largura}`,
    `PlayResY: ${altura}`,
    "ScaledBorderAndShadow: yes",
    "WrapStyle: 2",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Naracao,${fonte},${tamanhoFonteLegenda(altura)},${corAss(P.textoClaro)},${corAss(P.textoClaro)},${corAss(P.azulEscuro)},&H80000000,1,0,0,0,100,100,0,0,1,2,1,2,${Math.round(largura * 0.06)},${Math.round(largura * 0.06)},${Math.round(altura * MARGEM_SEGURA_INFERIOR)},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ]
  for (const ev of eventos) {
    const texto = ev.texto.replace(/\\/g, "\\\\").replace(/\{/g, "(").replace(/\}/g, ")").replace(/\r?\n/g, "\\N")
    linhas.push(`Dialogue: 0,${assTempo(ev.inicioMs)},${assTempo(ev.fimMs)},Naracao,,0,0,0,,${texto}`)
  }
  return linhas.join("\n") + "\n"
}
