/**
 * Itens do checklist §7/§11 para VÍDEO (subtarefa 7) — função pura sobre as
 * medições do RenderExecutor (ffprobe/cortes/RMS/faststart) e o estado
 * gravado nas etapas (`metadados.timeline/render/roteiro` + meta do job).
 *
 * `regeneravel` marca o que uma re-execução de `montagem` pode corrigir
 * (tudo que depende do contêiner/timeline). Conteúdo que nasce antes da
 * montagem (b-roll/demo/CTA) NÃO é regenerável por remontagem ⇒ reprovação
 * desses itens leva a peça `falho` com motivo.
 */
import {
  CTA_PADRAO,
  ESTRUTURAS,
  ehFormatoVideo,
  type ShotRoteiro,
} from "../video/roteiro"
import { temFaststartMp4 } from "../video/montagem"
import {
  verificarSincronismo,
  type ProbeVideo,
} from "./medicoes"
import type { ConfigVerificacao, ItemChecklist } from "./contratos"

export interface TimelineEspejada {
  offsetsMs: number[]
  totalMs: number
  fMs?: number
  fps?: number
  duracoesRamosMs?: number[]
  respiroFinalMs?: number
}

export interface DadosVerificacaoVideo {
  formato: string
  probe: ProbeVideo
  cortesMs: number[]
  rmsDb: number | null
  mp4Bytes: Uint8Array
  timeline: TimelineEspejada
  /** Resolução-alva congelada no job (formato). */
  esperado: { largura: number; altura: number }
  render: {
    brolls?: Array<{ arquivo: string; assetId: number; shot: number }>
    demos?: Array<{ arquivo: string; assetId: number; shot: number }>
  } | null
  shots: ShotRoteiro[] | null
  cfg: ConfigVerificacao
}

function normalizarFrase(v: string): string {
  return v.trim().replace(/\s+/g, " ").toLowerCase()
}

export type { FormatoVideo } from "../video/roteiro"
export { ehFormatoVideo } from "../video/roteiro"

export function montarItensVideo(d: DadosVerificacaoVideo): ItemChecklist[] {
  const itens: ItemChecklist[] = []
  const { probe, timeline, cfg } = d

  // 1) duração ffprobe vs `metadados.timeline.totalMs` (tolerância da config).
  const desvio =
    probe.duracaoMs !== undefined ? Math.abs(probe.duracaoMs - timeline.totalMs) : null
  itens.push({
    id: "duracao",
    criterio: `duração do MP4 dentro de ±${cfg.toleranciaDuracaoMs}ms do timeline (${(
      timeline.totalMs / 1000
    ).toFixed(2)}s)`,
    esperado: `${timeline.totalMs}ms ±${cfg.toleranciaDuracaoMs}`,
    obtido: probe.duracaoMs !== undefined ? `${probe.duracaoMs}ms (Δ${desvio}ms)` : "ausente",
    pass: desvio !== null && desvio <= cfg.toleranciaDuracaoMs,
    regeneravel: true,
    motivo:
      desvio === null
        ? "ffprobe não reportou duração do contêiner"
        : desvio > cfg.toleranciaDuracaoMs
          ? `duração divergente da timeline em ${desvio}ms`
          : undefined,
  })

  // 2/3) streams presentes.
  itens.push({
    id: "stream_video",
    criterio: "stream de vídeo presente no MP4",
    esperado: true,
    obtido: probe.temVideo,
    pass: probe.temVideo,
    regeneravel: true,
    motivo: probe.temVideo ? undefined : "sem stream de vídeo",
  })
  itens.push({
    id: "stream_audio",
    criterio: "stream de áudio presente no MP4 (narração §6)",
    esperado: true,
    obtido: probe.temAudio,
    pass: probe.temAudio,
    regeneravel: true,
    motivo: probe.temAudio ? undefined : "sem stream de áudio",
  })

  // 4/5/6) resolução / fps / pix_fmt conforme formato.
  const resOk = probe.largura === d.esperado.largura && probe.altura === d.esperado.altura
  itens.push({
    id: "resolucao",
    criterio: `resolução ${d.esperado.largura}x${d.esperado.altura} (formato ${d.formato})`,
    esperado: `${d.esperado.largura}x${d.esperado.altura}`,
    obtido: `${String(probe.largura)}x${String(probe.altura)}`,
    pass: resOk,
    regeneravel: true,
    motivo: resOk ? undefined : "resolução difere da congelada no job",
  })
  const fpsEsperado = timeline.fps ?? cfg.fpsPadrao
  const fpsOk =
    probe.fps !== undefined && Number.isFinite(probe.fps) && Math.abs(probe.fps - fpsEsperado) <= 0.02
  itens.push({
    id: "fps",
    criterio: `fps ${fpsEsperado} do plano de render`,
    esperado: fpsEsperado,
    obtido: probe.fps ?? "ausente",
    pass: fpsOk,
    regeneravel: true,
    motivo: fpsOk ? undefined : `fps medido ${String(probe.fps)} ≠ ${fpsEsperado}`,
  })
  const pixOk = probe.pixFmt === cfg.pixFmtEsperado
  itens.push({
    id: "pix_fmt",
    criterio: `pix_fmt ${cfg.pixFmtEsperado} (playability YouTube)`,
    esperado: cfg.pixFmtEsperado,
    obtido: probe.pixFmt ?? "ausente",
    pass: pixOk,
    regeneravel: true,
    motivo: pixOk ? undefined : `pix_fmt ${String(probe.pixFmt)} ≠ ${cfg.pixFmtEsperado}`,
  })

  // 7) faststart real (moov antes de mdat) — portabilidade do stream.
  const faststart = temFaststartMp4(d.mp4Bytes)
  itens.push({
    id: "container_faststart",
    criterio: "MP4 +faststart (moov precede mdat)",
    esperado: true,
    obtido: faststart,
    pass: faststart,
    regeneravel: true,
    motivo: faststart ? undefined : "moov não precede mdat",
  })

  // 8) sincronismo narração×shot: cada off_k com corte visual na janela.
  const sinc = verificarSincronismo({
    offsetsMs: timeline.offsetsMs,
    cortesMs: d.cortesMs,
    toleranciaMs: cfg.corteToleranciaMs,
    fMs: timeline.fMs,
    janelaFade: cfg.corteJanelaFade,
  })
  itens.push({
    id: "sincronismo_cortes",
    criterio:
      `cada junção de shot (off_k) tem corte visual em ±${cfg.corteToleranciaMs}ms` +
      (cfg.corteJanelaFade ? " (+xfade)" : ""),
    esperado: `${timeline.offsetsMs.length} junção(ões): ${timeline.offsetsMs.join(", ")}ms`,
    obtido:
      timeline.offsetsMs.length === 0
        ? "shot único — nada a parear"
        : `${sinc.pareamento.filter((p) => p.corteMs !== null).length}/${timeline.offsetsMs.length} pareadas; ${sinc.faltantes.length} sem corte`,
    pass: sinc.ok,
    regeneravel: true,
    motivo: sinc.ok
      ? undefined
      : `sem corte visual nos offsets: ${sinc.faltantes.map((o) => `${o}ms`).join(", ")}`,
  })

  // 9) áudio não-silencioso (RMS global ≡ mean_volume do volumedetect).
  const rmsOk = d.rmsDb !== null && d.rmsDb > cfg.rmsMinimoDb
  itens.push({
    id: "audio_nao_silencioso",
    criterio: `RMS global > ${cfg.rmsMinimoDb}dB (narração audível; volumedetect/astats)`,
    esperado: `> ${cfg.rmsMinimoDb} dB`,
    obtido: d.rmsDb === null ? "não medido" : `${d.rmsDb} dB`,
    pass: rmsOk,
    regeneravel: true,
    motivo: rmsOk
      ? undefined
      : d.rmsDb === null
        ? "ffmpeg não reportou nível de áudio"
        : `áudio silencioso (${String(d.rmsDb)} dB ≤ ${cfg.rmsMinimoDb} dB)`,
  })

  // 10) legibilidade mínima: duração por shot ≥ X da config (resolução já no
  //     item `resolucao` — mesmo piso para todos os shots do plano).
  const ramos = timeline.duracoesRamosMs ?? []
  const menor = ramos.length > 0 ? Math.min(...ramos) : null
  const legOk = ramos.length > 0 && menor !== null && menor >= cfg.shotMinimoMs
  itens.push({
    id: "legibilidade_shots",
    criterio: `todo shot com duração ≥ ${cfg.shotMinimoMs}ms (tempo de leitura §7)`,
    esperado: `≥ ${cfg.shotMinimoMs}ms em ${Math.max(ramos.length, 1)} shot(s)`,
    obtido: menor === null ? "sem ramos no timeline" : `menor shot ${menor}ms`,
    pass: legOk,
    regeneravel: true,
    motivo: legOk
      ? undefined
      : menor === null
        ? "timeline sem durações de ramo"
        : `shot com ${menor}ms < ${cfg.shotMinimoMs}ms`,
  })

  // 11–13) conteúdo por flags do pipeline (b-roll, demo §3b, CTA no último shot).
  const brolls = d.render?.brolls ?? []
  const demoExigido =
    cfg.exigirDemo ?? (ehFormatoVideo(d.formato) && ESTRUTURAS[d.formato].indiceBeatDemo !== null)
  const brollOk = cfg.brollMinimo <= 0 || brolls.length >= cfg.brollMinimo
  itens.push({
    id: "conteudo_broll",
    criterio: cfg.brollMinimo <= 0 ? "b-roll não exigido" : `b-roll presente (≥ ${cfg.brollMinimo})`,
    esperado: cfg.brollMinimo <= 0 ? "n/a" : `≥ ${cfg.brollMinimo}`,
    obtido: `${brolls.length}`,
    pass: brollOk,
    regeneravel: false,
    motivo: brollOk ? undefined : "render não produziu b-roll suficiente",
  })
  const demos = d.render?.demos ?? []
  const demoOk = !demoExigido || demos.length >= 1
  itens.push({
    id: "conteudo_demo",
    criterio: demoExigido
      ? "demo real do produto presente (§3b)"
      : "demo não exigida pelo formato",
    esperado: demoExigido ? "≥ 1" : "n/a",
    obtido: `${demos.length}`,
    pass: demoOk,
    regeneravel: false,
    motivo: demoOk ? undefined : "formato exige demo real e o render não a produziu",
  })
  const ultimoShot = d.shots && d.shots.length > 0 ? d.shots[d.shots.length - 1] : null
  const ctaFraseOk = !!ultimoShot && normalizarFrase(ultimoShot.frase) === normalizarFrase(CTA_PADRAO)
  const respiro = timeline.respiroFinalMs ?? 0
  const ctaOk = ctaFraseOk && respiro >= cfg.ctaRespiroMinimoMs
  itens.push({
    id: "conteudo_cta",
    criterio: `CTA no último shot com respiro ≥ ${cfg.ctaRespiroMinimoMs}ms`,
    esperado: `CTA + ${cfg.ctaRespiroMinimoMs}ms`,
    obtido: ultimoShot
      ? `${ctaFraseOk ? "CTA ok" : "sem CTA"}; respiro ${respiro}ms`
      : "sem shot list",
    pass: ctaOk,
    regeneravel: false,
    motivo: ctaOk
      ? undefined
      : !ctaFraseOk
        ? "último shot não é o CTA do template"
        : `respiro final ${respiro}ms < ${cfg.ctaRespiroMinimoMs}ms`,
  })

  return itens
}
