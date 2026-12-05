// @vitest-environment node
/**
 * `PhononTtsAdapter` (macro #11, subtarefa 2) — TTS pt-BR.
 * Regressões das falhas conhecidas (§10) cobertas aqui:
 * - campo `speed` NUNCA sai (e chega a ser recusado antes do HTTP);
 * - voz vem da config (`parametros.voz`), default "Marcelo";
 * - duração REAL medida nos metadados do MP3 devolvido (não a estimada).
 * Custo: unidade `segundo` — estimado pela duração pedida, real pela medida.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ErroPermanente,
  ErroTransitorio,
  type ContextoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import {
  PhononTtsAdapter,
  VOZ_PADRAO_TTS,
  protocoloPhononTts,
} from "../adapters/concretos/phonon-tts"
import { lerDuracaoMp3 } from "../adapters/concretos/duracao-mp3"

function linha(overrides: Partial<LinhaProvedorModelo> = {}): LinhaProvedorModelo {
  return {
    id: 45,
    nome: "phonon-tts-ptbr",
    tipo: "tts",
    endpoint: "http://tts.interno:8888",
    ativo: true,
    custoUnitarioCentavos: 3,
    unidadeCusto: "segundo",
    chaveRef: "provedor/45/chave",
    ...overrides,
  }
}

const AUTH = ["Bearer", "CHAVE-FALSA"].join(" ")

function contexto(l: LinhaProvedorModelo): ContextoProtocolo {
  return { linha: l, obterCredencial: vi.fn(async () => "CHAVE-FALSA") }
}

/** MP3 sintético: `n` frames MPEG1 Layer III 128kbps@44.1kHz (417B/frame). */
function mp3Frames(n: number): Uint8Array {
  const bytes = new Uint8Array(n * 417)
  for (let f = 0; f < n; f++) {
    const o = f * 417
    bytes[o] = 0xff
    bytes[o + 1] = 0xfb // MPEG1, Layer III
    bytes[o + 2] = 0x90 // 128kbps, 44100Hz
    bytes[o + 3] = 0x00
  }
  return bytes
}

const SEGUNDOS_77_FRAMES = Math.round((77 * 1152) / 44100 * 100) / 100 // ≈ 2.01

function mockFetchAudio(opts: {
  bytes?: Uint8Array
  json?: unknown
  contentType?: string
  status?: number
}) {
  const chamadas: Array<{ url: string; init?: RequestInit }> = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      chamadas.push({ url: String(url), init })
      const corpoJson = opts.json !== undefined ? JSON.stringify(opts.json) : ""
      const buffer = opts.bytes ?? new Uint8Array()
      return {
        ok: (opts.status ?? 200) < 400,
        status: opts.status ?? 200,
        headers: {
          get: (h: string) =>
            h.toLowerCase() === "content-type"
              ? (opts.contentType ?? (opts.json ? "application/json" : "audio/mpeg"))
              : null,
        },
        text: async () => corpoJson,
        arrayBuffer: async () => buffer.buffer,
      }
    }),
  )
  return { chamadas }
}

afterEach(() => vi.unstubAllGlobals())

describe("PhononTtsAdapter — regressões §10 e custo por segundo", () => {
  it("estima em centavos pela duração pedida, sem tocar a rede", () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    const adapter = new PhononTtsAdapter(contexto(linha()))
    expect(adapter.estimarCusto({ prompt: "falas do roteiro", duracaoSegundos: 10 })).toBe(30)
    expect(spy).not.toHaveBeenCalled()
  })

  it("usa a VOZ DA CONFIG e faz POST em {endpoint}/v1/audio/speech", async () => {
    const { chamadas } = mockFetchAudio({ bytes: mp3Frames(77) })
    const saida = await new PhononTtsAdapter(
      contexto(linha({ endpoint: "http://tts.interno:8888/v1" })),
    ).gerar({
      prompt: "bem-vindo ao Marketing Global",
      duracaoSegundos: 10,
      parametros: { voz: "Joana", cabecalhos: { "x-pedido": "job-7" } },
    })

    expect(chamadas[0]!.url).toBe("http://tts.interno:8888/v1/audio/speech")
    const corpo = JSON.parse(String(chamadas[0]!.init?.body))
    expect(corpo).toMatchObject({
      model: "phonon-tts-ptbr",
      input: "bem-vindo ao Marketing Global",
      voice: "Joana",
    })
    expect("speed" in corpo).toBe(false)
    expect(chamadas[0]!.init?.headers).toMatchObject({
      authorization: AUTH,
      "x-pedido": "job-7",
    })

    // duração REAL do MP3 (≈2.01s), não os 10s estimados
    expect(saida.duracaoSegundos).toBe(SEGUNDOS_77_FRAMES)
    expect(saida.custoReal).toBe(9) // ceil(2.01)=3s × 3 centavos
    expect(Number.isInteger(saida.custoReal)).toBe(true)
    expect(saida.artefato).toBe(Buffer.from(mp3Frames(77)).toString("base64"))
  })

  it("sem voz na config cai no default do produto: Marcelo", async () => {
    const { chamadas } = mockFetchAudio({ bytes: mp3Frames(10) })
    await new PhononTtsAdapter(contexto(linha())).gerar({ prompt: "oi" })
    expect(JSON.parse(String(chamadas[0]!.init?.body)).voice).toBe(VOZ_PADRAO_TTS)
    expect(VOZ_PADRAO_TTS).toBe("Marcelo")
  })

  it("REJEITA campo speed antes de qualquer HTTP (falha conhecida §10)", async () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    const adapter = new PhononTtsAdapter(contexto(linha()))
    await expect(
      adapter.gerar({ prompt: "fala", parametros: { speed: 1.25 } }),
    ).rejects.toBeInstanceOf(ErroPermanente)
    await expect(
      adapter.gerar({ prompt: "fala", parametros: { velocidade: 0.9 } }),
    ).rejects.toThrow(/speed/)
    expect(spy).not.toHaveBeenCalled()
  })

  it("aceita resposta JSON com áudio base64 e duração reportada", async () => {
    const b64 = Buffer.from(mp3Frames(20)).toString("base64")
    const { chamadas } = mockFetchAudio({ json: { audio_base64: b64, duration: 1.6 } })
    const saida = await new PhononTtsAdapter(contexto(linha())).gerar({ prompt: "teste" })
    expect(chamadas[0]!.url).toBe("http://tts.interno:8888/v1/audio/speech")
    expect(saida.duracaoSegundos).toBe(1.6)
    expect(saida.custoReal).toBe(6) // ceil(1.6)=2 × 3
  })

  it("áudio vazio → permanente; 5xx → transitorio; 4xx → permanente", async () => {
    mockFetchAudio({ bytes: new Uint8Array(), contentType: "audio/mpeg" })
    await expect(new PhononTtsAdapter(contexto(linha())).gerar({ prompt: "x" })).rejects.toBeInstanceOf(
      ErroPermanente,
    )

    mockFetchAudio({ status: 503, contentType: "text/plain", json: undefined })
    // corpo vazio binário também cai em "áudio vazio" quando status ok; aqui é 503:
    await expect(new PhononTtsAdapter(contexto(linha())).gerar({ prompt: "x" })).rejects.toBeInstanceOf(
      ErroTransitorio,
    )

    mockFetchAudio({ status: 422, contentType: "text/plain" })
    await expect(new PhononTtsAdapter(contexto(linha())).gerar({ prompt: "x" })).rejects.toBeInstanceOf(
      ErroPermanente,
    )
  })

  it("parser de MP3: frames CBR medidos, lixo → undefined (fallback seguro)", () => {
    expect(lerDuracaoMp3(mp3Frames(77))).toBe(SEGUNDOS_77_FRAMES)
    expect(lerDuracaoMp3(new Uint8Array([0, 1, 2, 3]))).toBeUndefined()
    // ID3v2 com tamanho syncsafe zero não quebra a varredura
    const comId3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0, 0, 0, 0, ...mp3Frames(10)])
    expect(lerDuracaoMp3(comId3)).toBe(Math.round((10 * 1152) / 44100 * 100) / 100)
  })

  it("detecção: linhas tts em host base//v1; worker com rota própria segue genérico", () => {
    expect(protocoloPhononTts.detecta(linha())).toBe(true)
    expect(protocoloPhononTts.detecta(linha({ endpoint: "http://h/v1/audio/speech" }))).toBe(true)
    expect(protocoloPhononTts.detecta(linha({ endpoint: "http://worker:3000/falar" }))).toBe(false)
    expect(protocoloPhononTts.detecta(linha({ tipo: "image" }))).toBe(false)
  })
})
