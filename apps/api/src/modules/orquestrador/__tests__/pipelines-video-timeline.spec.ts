// @vitest-environment node
/**
 * Spec puro — Subtarefa 6 (pipeline de vídeo B): timeline §5, ASS de legendas
 * queimadas e o plano/comandos ffmpeg parametrizados. Sem processo filho,
 * sem storage: aqui valem os números exatos da fórmula e o argv gerado.
 *
 * Critérios cobertos:
 * - 4 frases com durações known ⇒ off_k e total EXATOS pela fórmula §5;
 * - CTA violando respiro ≥ 1.5s ⇒ rejeitado (ErroTimeline/FalhaPermanente);
 * - comando gerado contém filtro subtitles/ASS + área segura no template ASS;
 * - xfade F=0.8, zoompan d=quadros, fps=25, setsar, yuv420p em TODO ramo,
 *   adelay ms dois canais, amix normalize=0, fade out total−0.6, encoders
 *   libx264/medium/crf19/aac/160k/faststart; 9:16 troca resoluções.
 */
import { describe, expect, it } from "vitest"

import { FalhaPermanenteError } from "../../../common/fila/tipos"
import {
  corAss,
  assTempo,
  calcularTimeline,
  ErroTimeline,
  F_XFADE_MS,
  MARGEM_SEGURA_INFERIOR,
  montarAssLegendas,
  montarEventosLegenda,
  RESPIRO_CTA_PADRAO_MS,
  RESPIRO_MIN_CTA_MS,
} from "../pipelines/video/timeline"
import {
  ARQUIVO_LEGENDAS_ASS,
  ARQUIVO_SAIDA_MP4,
  ARQUIVO_THUMBNAIL_JPG,
  montarComandosFfmpeg,
  montarPlanoMontagem,
  temFaststartMp4,
  verificarSaidaFfprobe,
  type RamoMontagem,
  type RenderEstado,
} from "../pipelines/video/montagem"
import type { TtsItem } from "../pipelines/video/tts"
import type { ShotRoteiro } from "../pipelines/video/roteiro"

// ── timeline §5: fixture de 4 frases ───────────────────────────────────────

const DURACOES = [4200, 3800, 5100, 8000] // ms VISUAIS por ramo (CTA com respiro)
const AUDIO_CTA = 6000

describe("calcularTimeline (fórmula §5)", () => {
  it("off_k e total exatamente pela fórmula com 4 frases", () => {
    const t = calcularTimeline({ duracoesMs: DURACOES, audioCtaMs: AUDIO_CTA })
    // off_1 = d_1 − F = 3400; off_2 = 3400 + 3800 − 800 = 6400;
    // off_3 = 6400 + 5100 − 800 = 10700; total = off_3 + d_4 = 18700.
    expect(t.offsetsMs).toEqual([3400, 6400, 10700])
    expect(t.atrasosMs).toEqual([0, 3400, 6400, 10700])
    expect(t.totalMs).toBe(18700)
    expect(t.fMs).toBe(F_XFADE_MS)
    expect(t.respiroFinalMs).toBe(18700 - 10700 - 6000) // 2000
    expect(t.offsetsSegundos).toEqual([3.4, 6.4, 10.7])
    expect(t.atrasosSegundos).toEqual([0, 3.4, 6.4, 10.7])
    expect(t.totalSegundos).toBe(18.7)
  })

  it("CTA sem respiro embutido no último ramo é rejeitado", () => {
    // visual == áudio no CTA → respiroFinal 0 < 2000 (o planner sempre embute
    // o respiro no último ramo; chamador que violar recebe erro).
    expect(() => calcularTimeline({ duracoesMs: DURACOES, audioCtaMs: 8000 })).toThrow(ErroTimeline)
  })

  it("CTA sem respiro ≥ 1.5s é rejeitado", () => {
    // Áudio do CTA consome o ramo visual inteiro (6000 = d_4): respiro 0.
    expect(() =>
      calcularTimeline({ duracoesMs: [4200, 3800, 5100, 6000], audioCtaMs: 6000 }),
    ).toThrow(ErroTimeline)
    try {
      calcularTimeline({ duracoesMs: [4200, 3800, 5100, 6000], audioCtaMs: 6000 })
      expect.unreachable()
    } catch (erro) {
      expect((erro as Error).message).toMatch(/respiro/)
    }
  })

  it("respiro configurável: 1.6s passa com piso custom, mas nunca abaixo de 1.5s", () => {
    // total 18300, delay 10700, áudio 6000 → respiro 1600ms.
    expect(() =>
      calcularTimeline({ duracoesMs: [4200, 3800, 5100, 7600], audioCtaMs: 6000 }),
    ).toThrow(ErroTimeline) // default 2000 reprova
    const t = calcularTimeline({
      duracoesMs: [4200, 3800, 5100, 7600],
      audioCtaMs: 6000,
      respiroCtaMs: 1600,
    })
    expect(t.respiroFinalMs).toBe(1600)
    expect(() =>
      calcularTimeline({
        duracoesMs: [4200, 3800, 5100, 7600],
        audioCtaMs: 6000,
        respiroCtaMs: 1200, // abaixo do piso mínimo
      }),
    ).toThrow(ErroTimeline)
    expect(RESPIRO_MIN_CTA_MS).toBe(1500)
    expect(RESPIRO_CTA_PADRAO_MS).toBe(2000)
  })

  it("crossfade maior que o ramo trava a linha do tempo (erro de cálculo)", () => {
    expect(() => calcularTimeline({ duracoesMs: [600, 5000, 5000], audioCtaMs: 5000 })).toThrow(
      /não avança/,
    )
  })

  it("valida entradas: zero, não-inteiro, lista vazia e excesso de ramos", () => {
    expect(() => calcularTimeline({ duracoesMs: [0] })).toThrow(ErroTimeline)
    expect(() => calcularTimeline({ duracoesMs: [4200.5] })).toThrow(ErroTimeline)
    expect(() => calcularTimeline({ duracoesMs: [] })).toThrow(ErroTimeline)
    expect(() =>
      calcularTimeline({ duracoesMs: Array.from({ length: 65 }, () => 4000) }),
    ).toThrow(ErroTimeline)
    expect(() => calcularTimeline({ duracoesMs: [4000], fMs: 0 })).toThrow(ErroTimeline)
  })

  it("ramo único: sem offsets, total = duração", () => {
    const t = calcularTimeline({ duracoesMs: [5200], audioCtaMs: 3000 })
    expect(t.offsetsMs).toEqual([])
    expect(t.atrasosMs).toEqual([0])
    expect(t.totalMs).toBe(5200)
    expect(t.respiroFinalMs).toBe(2200)
  })
})

// ── legendas queimadas (§6) ────────────────────────────────────────────────

describe("montarEventosLegenda", () => {
  it("um evento por frase no atraso do ramo, fim clamped no total", () => {
    const eventos = montarEventosLegenda({
      frases: ["uma", "dois", "três"],
      atrasosMs: [0, 3400, 6400],
      duracoesAudioMs: [4200, 3800, 5100],
      totalMs: 9000,
    })
    expect(eventos).toEqual([
      { texto: "uma", inicioMs: 0, fimMs: 4100 }, // 100ms de respiro entre falas
      { texto: "dois", inicioMs: 3400, fimMs: 7100 },
      { texto: "três", inicioMs: 6400, fimMs: 9000 }, // clampado ao totalMs
    ])
  })

  it("rejeita listas desalinhadas", () => {
    expect(() =>
      montarEventosLegenda({
        frases: ["a", "b"],
        atrasosMs: [0],
        duracoesAudioMs: [1000, 1000],
        totalMs: 5000,
      }),
    ).toThrow(ErroTimeline)
  })
})

describe("ASS (área segura + escape)", () => {
  it("tempo h:mm:ss.cs", () => {
    expect(assTempo(3_723_456)).toBe("1:02:03.45")
    expect(assTempo(0)).toBe("0:00:00.00")
    expect(assTempo(-5)).toBe("0:00:00.00")
  })

  it("cor #RRGGBB → &HAABBGGRR", () => {
    expect(corAss("#0A1F44")).toBe("&H00441F0A")
    expect(corAss("corrompida")).toBe("&H00FFFFFF")
  })

  it("template traz PlayRes, margens seguras e eventos Dialogue", () => {
    const ass = montarAssLegendas({
      eventos: [{ texto: "Olá {mundo}\nsegunda linha", inicioMs: 0, fimMs: 1500 }],
      largura: 1920,
      altura: 1080,
    })
    expect(ass).toContain("PlayResX: 1920")
    expect(ass).toContain("PlayResY: 1080")
    expect(ass).toContain("ScaledBorderAndShadow: yes")
    const estilo = ass.split("\n").find((l) => l.startsWith("Style: Naracao,"))!
    const campos = estilo.split(",")
    // Format: Name..MarginL,MarginR,MarginV,Encoding → MarginV é o campo 21.
    expect(campos[21]).toBe(String(Math.round(1080 * MARGEM_SEGURA_INFERIOR))) // 130
    expect(campos[21]).toBe("130")
    expect(Number(campos[21]!)).toBeLessThan(1080 / 3) // dentro do terço de baixo
    // escape defensivo: chaves viram parênteses, quebra de linha vira \N
    expect(ass).toContain("Dialogue: 0,0:00:00.00,0:00:01.50,Naracao,,0,0,0,,Olá (mundo)\\Nsegunda linha")
  })

  it("resolução inválida é erro de timeline", () => {
    expect(() => montarAssLegendas({ eventos: [], largura: 0, altura: 1080 })).toThrow(ErroTimeline)
  })
})

// ── plano de montagem (§5 + origem por ramo) ───────────────────────────────

function itemTts(indice: number, duracaoMs: number, assetId: number): TtsItem {
  return {
    indice,
    jobId: 900 + indice,
    assetId,
    hash: `hash-audio-${indice}`,
    arquivo: `frase${indice}.mp3`,
    voz: "Estentor",
    duracaoMs,
    duracaoSegundos: duracaoMs / 1000,
    medicao: "ffprobe",
    provedorId: 9,
    modelo: "stub-tts",
    estimadoCentavos: 10,
    realCentavos: 12,
    em: "2026-12-05T00:00:00.000Z",
  }
}

const SHOTS_3: ShotRoteiro[] = [
  { tipo: "slide", frase: "Primeira frase.", duracaoEstimada: 4 },
  { tipo: "flux_broll", frase: "Segunda frase.", duracaoEstimada: 4 },
  { tipo: "demo", frase: "Call to action.", duracaoEstimada: 6 },
]

const RENDER_3: RenderEstado = {
  concluido: true,
  pngs: [11, 12, 13],
  brolls: [{ arquivo: "broll2.png", assetId: 22, shot: 2 }],
  demos: [{ arquivo: "demo3.png", assetId: 33, shot: 3 }],
}

describe("montarPlanoMontagem", () => {
  it("prioriza demo > b-roll > slide e monta ramos com CTA respirando", () => {
    const plano = montarPlanoMontagem({
      shots: [
        { tipo: "demo", frase: "a", duracaoEstimada: 4 },
        { tipo: "flux_broll", frase: "b", duracaoEstimada: 4 },
        { tipo: "demo", frase: "c", duracaoEstimada: 6 },
      ],
      itensTts: { "1": itemTts(1, 4000, 41), "2": itemTts(2, 3800, 42), "3": itemTts(3, 6000, 43) },
      render: RENDER_3,
      resolucao: { largura: 1920, altura: 1080 },
    })
    // fixture só tem demo/broll para shots 3 e 2; shot 1 (demo sem asset) cai no slide
    expect(plano.ramos.map((r) => [r.indice, r.origem, r.imagem, r.assetImagemId])).toEqual([
      [1, "slide", "slide1.png", 11],
      [2, "broll", "broll2.png", 22],
      [3, "demo", "demo3.png", 33],
    ])
    expect(plano.alertas.join(" ")).toMatch(/ramo 1: demo sem imagem própria/)
    // CTA: visual = áudio + respiro padrão
    expect(plano.ramos.map((r) => r.duracaoVisualMs)).toEqual([4000, 3800, 6000 + 2000])
    expect(plano.timeline.offsetsMs).toEqual([3200, 6200])
    expect(plano.timeline.totalMs).toBe(6200 + 8000)
    expect(plano.timeline.respiroFinalMs).toBe(2000)
    // thumbnail = início do CTA (atraso do último ramo)
    expect(plano.instanteThumbnailMs).toBe(6200)
    expect(plano.arquivoAss).toBe(ARQUIVO_LEGENDAS_ASS)
    expect(plano.arquivoSaida).toBe(ARQUIVO_SAIDA_MP4)
    expect(plano.arquivoThumbnail).toBe(ARQUIVO_THUMBNAIL_JPG)
  })

  it("shot demo/CTA usa a demo do MESMO shot quando existe", () => {
    const plano = montarPlanoMontagem({
      shots: SHOTS_3,
      itensTts: { "1": itemTts(1, 4000, 41), "2": itemTts(2, 3800, 42), "3": itemTts(3, 6000, 43) },
      render: RENDER_3,
      resolucao: { largura: 1920, altura: 1080 },
    })
    expect(plano.ramos[2]!.origem).toBe("demo") // shot 3 (demo do CTA) tem asset no fixture
    expect(plano.ramos[2]!.imagem).toBe("demo3.png")
    expect(plano.ramos[2]!.assetImagemId).toBe(33)
  })

  it("áudio curto demais é empurrado para F+40ms com alerta; faltando item → permanente", () => {
    const plano = montarPlanoMontagem({
      shots: SHOTS_3,
      itensTts: { "1": itemTts(1, 500, 41), "2": itemTts(2, 3800, 42), "3": itemTts(3, 6000, 43) },
      render: RENDER_3,
      resolucao: { largura: 1920, altura: 1080 },
    })
    expect(plano.ramos[0]!.duracaoVisualMs).toBe(840)
    expect(plano.alertas.join(" ")).toMatch(/empurrado/)

    expect(() =>
      montarPlanoMontagem({
        shots: SHOTS_3,
        itensTts: { "1": itemTts(1, 4000, 41), "3": itemTts(3, 6000, 43) },
        render: RENDER_3,
        resolucao: { largura: 1920, altura: 1080 },
      }),
    ).toThrow(FalhaPermanenteError)
  })

  it("sem slide PNG de reserva → permanente; §5 violado → permanente (não ErroTimeline cru)", () => {
    expect(() =>
      montarPlanoMontagem({
        shots: SHOTS_3,
        itensTts: { "1": itemTts(1, 4000, 41), "2": itemTts(2, 3800, 42), "3": itemTts(3, 6000, 43) },
        render: { concluido: true, pngs: [], brolls: [], demos: [] },
        resolucao: { largura: 1920, altura: 1080 },
      }),
    ).toThrow(FalhaPermanenteError)

    // F gigante: o planner empurra todos os ramos para F+40 (nunca deixa a
    // fórmula §5 receber ramo que "anda para trás" — ErroTimeline cru vira
    // plano válido com alertas).
    const planoF = montarPlanoMontagem({
      shots: SHOTS_3,
      itensTts: { "1": itemTts(1, 4000, 41), "2": itemTts(2, 3800, 42), "3": itemTts(3, 6000, 43) },
      render: RENDER_3,
      resolucao: { largura: 1920, altura: 1080 },
      fMs: 5000,
    })
    expect(planoF.ramos[0]!.duracaoVisualMs).toBe(5040)
    expect(planoF.timeline.respiroFinalMs).toBeGreaterThanOrEqual(RESPIRO_MIN_CTA_MS)
    expect(planoF.alertas.join(" ")).toMatch(/empurrado/)
  })
})

// ── comandos ffmpeg (§6) ───────────────────────────────────────────────────

function ramoExtra(i: number, visualMs: number, audioMs: number, origem: RamoMontagem["origem"]): RamoMontagem {
  return {
    indice: i,
    imagem: origem === "broll" ? `broll${i}.png` : `slide${i}.png`,
    audio: `frase${i}.mp3`,
    origem,
    assetImagemId: 100 + i,
    assetAudioId: 200 + i,
    duracaoVisualMs: visualMs,
    duracaoAudioMs: audioMs,
  }
}

describe("montarComandosFfmpeg", () => {
  const timeline = calcularTimeline({ duracoesMs: DURACOES, audioCtaMs: AUDIO_CTA })
  const ramos: RamoMontagem[] = [
    ramoExtra(1, DURACOES[0]!, 4200, "slide"),
    ramoExtra(2, DURACOES[1]!, 3800, "broll"),
    ramoExtra(3, DURACOES[2]!, 5100, "demo"),
    ramoExtra(4, DURACOES[3]!, AUDIO_CTA, "slide"),
  ]
  const argsBase = {
    ramos,
    timeline,
    largura: 1920,
    altura: 1080,
    arquivoAss: ARQUIVO_LEGENDAS_ASS,
    arquivoSaida: ARQUIVO_SAIDA_MP4,
    arquivoThumbnail: ARQUIVO_THUMBNAIL_JPG,
    instanteThumbnailMs: timeline.atrasosMs[3]!,
  }
  const comandos = montarComandosFfmpeg(argsBase)
  const ffmpegMain = comandos[0]!
  const fc = ffmpegMain.args[ffmpegMain.args.indexOf("-filter_complex") + 1]!

  it("três comandos: montagem, thumbnail e probe — binário nunca no argv", () => {
    expect(comandos.map((c) => c.binaria)).toEqual(["ffmpeg", "ffmpeg", "ffprobe"])
    for (const c of comandos) {
      for (const a of c.args) {
        expect(a).not.toMatch(/^(-?ffmpeg|-?ffprobe)$/)
        expect(a).not.toContain("ffmpeg")
      }
    }
  })

  it("inputs: N imagens + N áudios, tokens {F:}/{O:} nos caminhos", () => {
    expect(ffmpegMain.args[0]).toBe("-y")
    const esperados = [
      "{F:slide1.png}",
      "{F:broll2.png}",
      "{F:slide3.png}",
      "{F:slide4.png}",
      "{F:frase1.mp3}",
      "{F:frase2.mp3}",
      "{F:frase3.mp3}",
      "{F:frase4.mp3}",
    ]
    for (const e of esperados) expect(ffmpegMain.args).toContain(e)
    expect(ffmpegMain.args).toContain(`{O:${ARQUIVO_SAIDA_MP4}}`)
  })

  it("TODO ramo: scale/zoompan d=quadros (duracao×25), fps=25, setsar=1, yuv420p", () => {
    for (let i = 0; i < 4; i += 1) {
      const frames = Math.round((DURACOES[i]! / 1000) * 25)
      expect(fc).toContain(`d=${frames}:`)
      expect(fc).toContain(`[v${i}]`)
      expect(fc).toContain(`setsar=1,format=yuv420p[v${i}]`)
      expect(fc).toContain(`fps=25`)
    }
    // b-roll 1024² → increase + crop; slide/demo já 1080p → scale simples
    expect(fc).toContain("force_original_aspect_ratio=increase,crop=1920:1080")
    const ramoSlide = fc.split(";").find((p) => p.startsWith("[0:v]"))!
    expect(ramoSlide).not.toContain("increase")
    expect(ramoSlide).toContain("scale=1920:1080,")
  })

  it("adelay em ms com dois canais exatamente no atraso §5 do ramo", () => {
    expect(fc).toContain("adelay=0|0[a0]")
    expect(fc).toContain("adelay=3400|3400[a1]")
    expect(fc).toContain("adelay=6400|6400[a2]")
    expect(fc).toContain("adelay=10700|10700[a3]")
  })

  it("cadeia xfade F=0.8 nos offsets absolutos + amix normalize=0 + fade out", () => {
    expect(fc).toContain("[v0][v1]xfade=transition=fade:duration=0.800:offset=3.400[xf1]")
    expect(fc).toContain("[xf1][v2]xfade=transition=fade:duration=0.800:offset=6.400[xf2]")
    expect(fc).toContain("[xf2][v3]xfade=transition=fade:duration=0.800:offset=10.700[xf3]")
    expect(fc).toContain("[a0][a1][a2][a3]amix=inputs=4:normalize=0:duration=longest,apad[aout]")
    // fade out começa em total − 0.6s
    expect(fc).toContain("fade=t=out:st=18.100:d=0.600[vout]")
  })

  it("legendas queimadas: filtro subtitles com o ASS da sessão (critério §6)", () => {
    expect(fc).toContain(`subtitles=filename={F:${ARQUIVO_LEGENDAS_ASS}}`)
  })

  it("encoders e contêiner: libx264 medium crf19 yuv420p + aac 160k + faststart + -t", () => {
    const a = ffmpegMain.args
    const idx = (t: string) => a.indexOf(t)
    expect(a[idx("-c:v") + 1]).toBe("libx264")
    expect(a[idx("-preset") + 1]).toBe("medium")
    expect(a[idx("-crf") + 1]).toBe("19")
    expect(a[idx("-pix_fmt") + 1]).toBe("yuv420p")
    expect(a[idx("-c:a") + 1]).toBe("aac")
    expect(a[idx("-b:a") + 1]).toBe("160k")
    expect(a).toContain("-movflags")
    expect(a[idx("-movflags") + 1]).toBe("+faststart")
    expect(a[idx("-t") + 1]).toBe("18.700")
    expect(a).toContain("-map")
    expect(a[idx("-map") + 1]).toBe("[vout]")
    expect(a[a.lastIndexOf("-map") + 1]).toBe("[aout]")
  })

  it("thumbnail no frame do CTA e ffprobe json sobre o MP4", () => {
    const thumb = comandos[1]!
    expect(thumb.args).toContain("-ss")
    expect(thumb.args[thumb.args.indexOf("-ss") + 1]).toBe("10.700")
    expect(thumb.args).toContain("-frames:v")
    expect(thumb.args).toContain(`{O:${ARQUIVO_THUMBNAIL_JPG}}`)
    const probe = comandos[2]!
    expect(probe.args).toContain("-show_streams")
    expect(probe.args).toContain("-show_format")
    expect(probe.args).toContain("-print_format")
    expect(probe.args).toContain(`{O:${ARQUIVO_SAIDA_MP4}}`)
  })

  it("9:16 troca as resoluções em todos os filtros", () => {
    const vertical = montarComandosFfmpeg({ ...argsBase, largura: 1080, altura: 1920 })
    const fcV = vertical[0]!.args[vertical[0]!.args.indexOf("-filter_complex") + 1]!
    expect(fcV).toContain("scale=1080:1920")
    expect(fcV).toContain("crop=1080:1920")
    expect(fcV).toContain("s=1080x1920")
    expect(fcV).not.toContain("1920:1080")
  })

  it("ramo único: sem xfade, mix direto", () => {
    const unico = calcularTimeline({ duracoesMs: [5200], audioCtaMs: 3000 })
    const cmds = montarComandosFfmpeg({
      ...argsBase,
      ramos: [ramoExtra(1, 5200, 3000, "slide")],
      timeline: unico,
      instanteThumbnailMs: 0,
    })
    const fcU = cmds[0]!.args[cmds[0]!.args.indexOf("-filter_complex") + 1]!
    expect(fcU).not.toContain("xfade")
    expect(fcU).toContain("amix=inputs=1:normalize=0")
    expect(fcU).toContain("[v0]subtitles=filename")
  })
})

// ── verificação §7 sobre ffprobe/bytes ─────────────────────────────────────

function box(tipo: string, corpo: number[]): Buffer {
  const payload = Buffer.alloc(corpo.length)
  corpo.forEach((b, i) => (payload[i] = b))
  const cab = Buffer.alloc(8)
  cab.writeUInt32BE(8 + payload.length, 0)
  cab.write(tipo, 4, "ascii")
  return Buffer.concat([cab, payload])
}

describe("temFaststartMp4", () => {
  it("moov antes de mdat → true; depois → false", () => {
    const ok = Buffer.concat([box("ftyp", [1, 2, 3]), box("moov", [4, 5]), box("mdat", [6, 7, 8, 9])])
    expect(temFaststartMp4(ok)).toBe(true)
    const ruim = Buffer.concat([box("ftyp", [1, 2, 3]), box("mdat", [6, 7, 8, 9]), box("moov", [4, 5])])
    expect(temFaststartMp4(ruim)).toBe(false)
  })

  it("sem moov (ou tronco corrompido) → false", () => {
    expect(temFaststartMp4(Buffer.concat([box("ftyp", [1]), box("mdat", [2])]))).toBe(false)
    expect(temFaststartMp4(Buffer.from([0, 0]))).toBe(false)
    expect(temFaststartMp4(Buffer.alloc(0))).toBe(false)
  })
})

const MP4_FAST = new Uint8Array(
  Buffer.concat([box("ftyp", [1, 2, 3]), box("moov", [4, 5]), box("mdat", [6, 7, 8, 9])]),
)

const PROBE_OK = {
  streams: [
    {
      codec_type: "video",
      codec_name: "h264",
      pix_fmt: "yuv420p",
      width: 1920,
      height: 1080,
      avg_frame_rate: "25/1",
    },
    { codec_type: "audio", codec_name: "aac" },
  ],
  format: { duration: "18.700000" },
}

describe("verificarSaidaFfprobe (§7)", () => {
  it("aceita saída perfeita", () => {
    const v = verificarSaidaFfprobe({
      json: PROBE_OK,
      largura: 1920,
      altura: 1080,
      fps: 25,
      totalMs: 18700,
      mp4Bytes: MP4_FAST,
    })
    expect(v.ok).toBe(true)
    expect(v.motivos).toEqual([])
    expect(v.codecVideo).toBe("h264")
    expect(v.codecAudio).toBe("aac")
    expect(v.fps).toBe(25)
    expect(v.duracaoSegundos).toBeCloseTo(18.7, 3)
    expect(v.faststart).toBe(true)
  })

  it("rejeita cada desvio individualmente", () => {
    const base = { largura: 1920, altura: 1080, fps: 25, totalMs: 18700, mp4Bytes: MP4_FAST }
    const semAudio = verificarSaidaFfprobe({
      ...base,
      json: { streams: PROBE_OK.streams.slice(0, 1), format: PROBE_OK.format },
    })
    expect(semAudio.ok).toBe(false)
    expect(semAudio.motivos.join(" ")).toMatch(/áudio/i)

    const pixErrado = verificarSaidaFfprobe({
      ...base,
      json: {
        streams: [{ ...PROBE_OK.streams[0]!, pix_fmt: "yuvj444p" }, PROBE_OK.streams[1]!],
        format: PROBE_OK.format,
      },
    })
    expect(pixErrado.motivos.join(" ")).toMatch(/yuv420p/)

    const resErrada = verificarSaidaFfprobe({
      ...base,
      json: {
        streams: [{ ...PROBE_OK.streams[0]!, width: 1280 }, PROBE_OK.streams[1]!],
        format: PROBE_OK.format,
      },
    })
    expect(resErrada.motivos.join(" ")).toMatch(/resolu/i)

    const durFora = verificarSaidaFfprobe({
      ...base,
      json: { streams: PROBE_OK.streams, format: { duration: "14.0" } },
    })
    expect(durFora.motivos.join(" ")).toMatch(/dura/i)

    const fastRuim = verificarSaidaFfprobe({
      ...base,
      json: PROBE_OK,
      mp4Bytes: new Uint8Array(
        Buffer.concat([box("ftyp", [1]), box("mdat", [2, 3]), box("moov", [4])]),
      ),
    })
    expect(fastRuim.motivos.join(" ")).toMatch(/faststart/)
    expect(fastRuim.ok).toBe(false)
  })

  it("json ilegível/vazio → não ok com motivo", () => {
    const v = verificarSaidaFfprobe({
      json: null,
      largura: 1920,
      altura: 1080,
      fps: 25,
      totalMs: 18700,
      mp4Bytes: MP4_FAST,
    })
    expect(v.ok).toBe(false)
    expect(v.motivos.length).toBeGreaterThan(0)
  })
})
