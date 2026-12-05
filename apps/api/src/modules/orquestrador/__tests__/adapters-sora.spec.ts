// @vitest-environment node
/**
 * `SoraAdapter` (macro #11, subtarefa 2) — vídeo POR SEGUNDOS com job
 * assíncrono: POST {base}/videos + polling GET {base}/videos/{id}. Fetch
 * mockado. Custo: estimado = segundos pedidos × preço; real = duração
 * reportada na resposta. Falha de job → permanente; janela estourada com job
 * vivo → transitorio (retry).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ErroPermanente,
  ErroTransitorio,
  type ContextoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import { SoraAdapter, protocoloSoraVideo, urlDoVideo } from "../adapters/concretos/sora"

function linha(overrides: Partial<LinhaProvedorModelo> = {}): LinhaProvedorModelo {
  return {
    id: 44,
    nome: "sora-2",
    tipo: "video",
    endpoint: "https://prov.interno/v1/videos",
    ativo: true,
    custoUnitarioCentavos: 40,
    unidadeCusto: "segundo",
    chaveRef: "provedor/44/chave",
    ...overrides,
  }
}

const AUTH = ["Bearer", "CHAVE-FALSA"].join(" ")

function contexto(l: LinhaProvedorModelo): ContextoProtocolo {
  return { linha: l, obterCredencial: vi.fn(async () => "CHAVE-FALSA") }
}

type Resp = { status?: number; json?: unknown; bytes?: Uint8Array }

/** Fila sequencial de respostas (POST, GET, GET, ...); a última se repete. */
function mockFetch(...respostas: Resp[]) {
  const chamadas: Array<{ url: string; init?: RequestInit }> = []
  let n = 0
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      chamadas.push({ url: String(url), init })
      const r = respostas[Math.min(n, respostas.length - 1)]!
      n += 1
      const contentType = r.bytes ? "video/mp4" : "application/json"
      const corpo = r.bytes ? "" : JSON.stringify(r.json ?? {})
      return {
        ok: (r.status ?? 200) < 400,
        status: r.status ?? 200,
        headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? contentType : null) },
        text: async () => corpo,
        arrayBuffer: async () => (r.bytes ?? new Uint8Array()).buffer,
      }
    }),
  )
  return { chamadas }
}

afterEach(() => vi.unstubAllGlobals())

describe("SoraAdapter — segundos estimados antes, reais depois", () => {
  it("estima custo ANTES (segundos × centavos, inteiro), sem tocar a rede", () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    const adapter = new SoraAdapter(contexto(linha()))
    expect(adapter.estimarCusto({ prompt: "b-roll cidade", duracaoSegundos: 8 })).toBe(320)
    expect(spy).not.toHaveBeenCalled()
  })

  it("cria job na rota da config e faz polling até concluir; custo real da resposta", async () => {
    const { chamadas } = mockFetch(
      { json: { id: "vid_1", status: "queued" } },
      { json: { id: "vid_1", status: "processing" } },
      { json: { id: "vid_1", status: "completed", seconds: "12", video_url: "https://cdn/v.mp4" } },
    )
    const adapter = new SoraAdapter(contexto(linha()))
    const saida = await adapter.gerar({
      prompt: "timelapse urbano noturno",
      duracaoSegundos: 8,
      parametros: { pollIntervalMs: 1, tamanho: "720x1280" },
    })

    expect(chamadas[0]!.url).toBe("https://prov.interno/v1/videos")
    const corpo = JSON.parse(String(chamadas[0]!.init?.body))
    expect(corpo).toMatchObject({
      model: "sora-2",
      prompt: "timelapse urbano noturno",
      seconds: "8",
      size: "720x1280",
    })
    expect(chamadas[1]!.url).toBe("https://prov.interno/v1/videos/vid_1")
    expect((chamadas[1]!.init?.method ?? "GET").toUpperCase()).toBe("GET")
    expect(chamadas[0]!.init?.headers).toMatchObject({ authorization: AUTH })

    expect(saida.artefato).toBe("https://cdn/v.mp4")
    expect(saida.duracaoSegundos).toBe(12)
    expect(saida.custoReal).toBe(480) // 12s reais × 40, não os 8s pedidos
    expect(Number.isInteger(saida.custoReal)).toBe(true)
  })

  it("sem URL no resultado → baixa o conteúdo do job (base64)", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    mockFetch(
      { json: { id: "vid_2", status: "in_progress" } },
      { json: { id: "vid_2", status: "done" } },
      { bytes },
    )
    const saida = await new SoraAdapter(contexto(linha())).gerar({
      prompt: "intro",
      duracaoSegundos: 4,
      parametros: { pollIntervalMs: 1 },
    })
    expect(saida.artefato).toBe(Buffer.from(bytes).toString("base64"))
    expect(saida.duracaoSegundos).toBe(4) // herdada do pedido quando não reportada
    expect(saida.custoReal).toBe(160)
  })

  it("job em estado de falha → permanente", async () => {
    mockFetch(
      { json: { id: "vid_3", status: "queued" } },
      { json: { id: "vid_3", status: "failed", error: { message: "moderation" } } },
    )
    await expect(
      new SoraAdapter(contexto(linha())).gerar({
        prompt: "x",
        duracaoSegundos: 4,
        parametros: { pollIntervalMs: 1 },
      }),
    ).rejects.toThrow(/falhou/)
  })

  it("polling estourando a janela do pedido → transitorio", async () => {
    mockFetch(
      { json: { id: "vid_4", status: "queued" } },
      { json: { id: "vid_4", status: "processing" } },
    )
    await expect(
      new SoraAdapter(contexto(linha())).gerar({
        prompt: "x",
        duracaoSegundos: 4,
        timeoutMs: 60,
        parametros: { pollIntervalMs: 5 },
      }),
    ).rejects.toBeInstanceOf(ErroTransitorio)
  })

  it("criação sem id de job → permanente; 5xx → transitorio; 4xx → permanente", async () => {
    mockFetch({ json: { status: "completed" } })
    await expect(
      new SoraAdapter(contexto(linha())).gerar({ prompt: "x", duracaoSegundos: 2 }),
    ).rejects.toBeInstanceOf(ErroPermanente)

    mockFetch({ status: 500, json: { error: "boom" } })
    await expect(
      new SoraAdapter(contexto(linha())).gerar({ prompt: "x", duracaoSegundos: 2 }),
    ).rejects.toBeInstanceOf(ErroTransitorio)

    mockFetch({ status: 400, json: { error: "bad" } })
    await expect(
      new SoraAdapter(contexto(linha())).gerar({ prompt: "x", duracaoSegundos: 2 }),
    ).rejects.toBeInstanceOf(ErroPermanente)
  })

  it("detecção por rota de jobs; urlDoVideo cobre formatos alternativos", () => {
    expect(protocoloSoraVideo.detecta(linha())).toBe(true)
    expect(protocoloSoraVideo.detecta(linha({ endpoint: "https://h/v1/generate" }))).toBe(false)
    expect(protocoloSoraVideo.detecta(linha({ tipo: "image" }))).toBe(false)
    expect(urlDoVideo({ output: { video_url: "https://cdn/o.mp4" } })).toBe("https://cdn/o.mp4")
    expect(urlDoVideo({ status: "completed" })).toBeUndefined()
  })
})
