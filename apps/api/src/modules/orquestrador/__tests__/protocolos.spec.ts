// @vitest-environment node
/**
 * Implementações de protocolo genérico (macro #11, subtarefa 1): detecção por
 * forma de rota, parsing por tipo e classificação de erro. Um mock de `fetch`
 * substitui qualquer provedor real — endpoint/modelo/preço vêm só da linha.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ErroPermanente,
  ErroTransitorio,
  type ContextoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import { PROTOCOLOS_PADRAO } from "../adapters/protocolos"
import { protocoloComfyui, coletarMidias, endpointPareceComfy } from "../adapters/protocolos/comfyui"
import { protocoloHttpJson } from "../adapters/protocolos/http-json"
import {
  endpointPareceOpenaiCompat,
  protocoloOpenaiCompat,
} from "../adapters/protocolos/openai-compat"

function linha(parcial: Partial<LinhaProvedorModelo> & { endpoint: string }): LinhaProvedorModelo {
  return {
    id: 1,
    nome: "modelo-teste",
    tipo: "llm",
    ativo: true,
    custoUnitarioCentavos: 1,
    unidadeCusto: "token",
    chaveRef: null,
    ...parcial,
  }
}

function contexto(
  l: LinhaProvedorModelo,
  credencial: string | null = "CHAVE-TESTE",
): ContextoProtocolo {
  return { linha: l, obterCredencial: async () => credencial }
}

interface RespostaFake {
  status?: number
  contentType?: string
  json?: unknown
  texto?: string
  binario?: number[]
}

function respostaFake(op: RespostaFake) {
  const corpo =
    op.texto ?? (op.json !== undefined ? JSON.stringify(op.json) : "")
  const bin = new Uint8Array(op.binario ?? [])
  return {
    ok: (op.status ?? 200) < 400,
    status: op.status ?? 200,
    headers: {
      get: (nome: string) =>
        nome.toLowerCase() === "content-type"
          ? (op.contentType ?? (op.binario ? "audio/mpeg" : "application/json"))
          : null,
    },
    text: async () => corpo,
    arrayBuffer: async () => bin.buffer.slice(0),
  }
}

function mockFetch(...respostas: Array<RespostaFake | Error>) {
  const chamadas: Array<{ url: string; init?: RequestInit }> = []
  let i = 0
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      chamadas.push({ url: String(url), init })
      const proxima = respostas[Math.min(i, respostas.length - 1)] ?? {}
      i += 1
      if (proxima instanceof Error) throw proxima
      return respostaFake(proxima)
    }),
  )
  return chamadas
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("detecção de protocolo (ordem do registry)", () => {
  it("rota /v1 → openai_compat; /prompt → comfyui; resto → http_json", () => {
    const resolve = (l: LinhaProvedorModelo) =>
      PROTOCOLOS_PADRAO.find((p) => p.detecta(l))?.nome

    expect(resolve(linha({ endpoint: "https://g.exemplo.com/v1", tipo: "llm" }))).toBe(
      "openai_compat",
    )
    expect(
      resolve(linha({ endpoint: "https://g.exemplo.com/v1/chat/completions", tipo: "llm" })),
    ).toBe("openai_compat")
    expect(
      resolve(linha({ endpoint: "http://host.exemplo.interno:8188/prompt", tipo: "image" })),
    ).toBe("comfyui")
    expect(
      resolve(linha({ endpoint: "https://gate.exemplo.com/comfyui/prompt", tipo: "video" })),
    ).toBe("comfyui")
    expect(resolve(linha({ endpoint: "https://worker.exemplo.com/gerar", tipo: "video" }))).toBe(
      "http_json",
    )
  })

  it("vídeo nunca é reivindicado pelo formato openai-compat", () => {
    expect(endpointPareceOpenaiCompat("https://g.exemplo.com/v1", "video")).toBe(false)
    expect(endpointPareceComfy("https://g.exemplo.com/v1")).toBe(false)
  })
})

describe("openai_compat — parsing por tipo", () => {
  it("llm: POST {model, messages}, artefato = choices[0], tokens = usage", async () => {
    const chamadas = mockFetch({
      json: { choices: [{ message: { content: "roteiro gerado" } }], usage: { prompt_tokens: 10, completion_tokens: 32 } },
    })
    const adapter = protocoloOpenaiCompat.criar(
      contexto(linha({ endpoint: "https://gate.exemplo.com/v1", tipo: "llm" })),
    )
    const bruto = await adapter({ prompt: "escreve ai" })
    expect(bruto.artefato).toBe("roteiro gerado")
    expect(bruto.tokensUsados).toBe(42)
    const chamada = chamadas[0]!
    expect(chamada.url).toBe("https://gate.exemplo.com/v1/chat/completions")
    const corpo = JSON.parse(String(chamada.init?.body)) as Record<string, unknown>
    expect(corpo.model).toBe("modelo-teste")
    expect(corpo.messages).toEqual([{ role: "user", content: "escreve ai" }])
    const headers = chamada.init?.headers as Record<string, string>
    expect(headers.authorization).toBe("Bearer CHAVE-TESTE")
  })

  it("image: n>1 devolve lista; b64/url aceitos", async () => {
    mockFetch({ json: { data: [{ b64_json: "AAA" }, { url: "https://img.exemplo.com/b.png" }] } })
    const gerar = protocoloOpenaiCompat.criar(
      contexto(linha({ endpoint: "https://gate.exemplo.com/v1", tipo: "image" })),
    )
    const bruto = await gerar({ prompt: "duas artes", quantidade: 2 })
    expect(bruto.artefato).toEqual(["AAA", "https://img.exemplo.com/b.png"])
  })

  it("tts: corpo binário vira base64; JSON com b64 também serve", async () => {
    const chamadas = mockFetch({ binario: [1, 2, 3, 250] })
    const gerar = protocoloOpenaiCompat.criar(
      contexto(linha({ endpoint: "https://gate.exemplo.com/v1", tipo: "tts" })),
    )
    const bruto = await gerar({ prompt: "fala tu" })
    expect(bruto.artefato).toBe(Buffer.from([1, 2, 3, 250]).toString("base64"))
    const corpo = JSON.parse(String(chamadas[0]?.init?.body)) as Record<string, unknown>
    expect(corpo.input).toBe("fala tu")

    mockFetch({ json: { data: [{ b64_json: "QUJD" }] } })
    const bruto2 = await gerar({ prompt: "fala tu" })
    expect(bruto2.artefato).toBe("QUJD")
  })

  it("resposta sem conteúdo é erro PERMANENTE", async () => {
    mockFetch({ json: { unexpected: true } })
    const gerar = protocoloOpenaiCompat.criar(
      contexto(linha({ endpoint: "https://gate.exemplo.com/v1", tipo: "llm" })),
    )
    await expect(gerar({ prompt: "p" })).rejects.toBeInstanceOf(ErroPermanente)
  })
})

describe("http_json — fallback genérico", () => {
  it("artefato/tokens/duração/prompt_final normalizados", async () => {
    mockFetch({ json: { artefato: "base64...", tokens_usados: 9, duracao_segundos: 4, prompt_final: "p ajustado" } })
    const gerar = protocoloHttpJson.criar(
      contexto(linha({ endpoint: "https://worker.exemplo.com/gerar", tipo: "video" })),
    )
    const bruto = await gerar({ prompt: "original", parametros: { slide: 3 } })
    expect(bruto).toMatchObject({
      artefato: "base64...",
      tokensUsados: 9,
      duracaoSegundos: 4,
      promptFinal: "p ajustado",
    })
  })

  it("sem artefato reconhecível → permanente; sem credencial → sem Authorization", async () => {
    const chamadas = mockFetch({ json: { msg: "só status" } })
    const gerar = protocoloHttpJson.criar(
      contexto(linha({ endpoint: "https://worker.exemplo.com/x" }), null),
    )
    await expect(gerar({ prompt: "p" })).rejects.toBeInstanceOf(ErroPermanente)
    const headers = (chamadas[0]?.init?.headers ?? {}) as Record<string, string>
    expect(headers.authorization).toBeUndefined()
  })
})

describe("comfyui — enfileira e pagina history", () => {
  it("POST /prompt → prompt_id → GET /history/{id} → mídias com URL", async () => {
    const chamadas = mockFetch(
      { json: { prompt_id: "pid-1" } },
      { json: {} }, // history ainda vazio
      { json: { "pid-1": { outputs: { "9": { images: [{ filename: "frame.png", subfolder: "out", type: "output" }] } } } } },
    )
    const gerar = protocoloComfyui.criar(
      contexto(linha({ endpoint: "http://host.exemplo.interno:8188/prompt", tipo: "image" })),
    )
    const bruto = await gerar({
      prompt: "slide animado",
      parametros: { workflow: { "3": { class_type: "KSampler" } }, pollIntervalMs: 1 },
    })
    expect(bruto.artefato).toMatchObject({
      filename: "frame.png",
      url: expect.stringContaining("/view?filename=frame.png"),
    })
    expect(chamadas[0]!.url).toBe("http://host.exemplo.interno:8188/prompt")
    const corpo = JSON.parse(String(chamadas[0]!.init?.body)) as { prompt?: unknown }
    expect(corpo.prompt).toEqual({ "3": { class_type: "KSampler" } })
    expect(chamadas.at(-1)!.url).toContain("/history/pid-1")
  })

  it("workflow ausente é erro PERMANENTE antes de qualquer HTTP", async () => {
    const chamadas = mockFetch()
    const gerar = protocoloComfyui.criar(
      contexto(linha({ endpoint: "http://host.exemplo.interno:8188", tipo: "video" })),
    )
    await expect(gerar({ prompt: "p" })).rejects.toBeInstanceOf(ErroPermanente)
    expect(chamadas).toHaveLength(0)
  })

  it("HTTP 5xx no enqueue → erro TRANSITORIO (retry do executor decide)", async () => {
    mockFetch({ status: 503, json: "down" })
    const gerar = protocoloComfyui.criar(
      contexto(linha({ endpoint: "http://host.exemplo.interno:8188/prompt", tipo: "image" })),
    )
    await expect(gerar({ prompt: "p", parametros: { workflow: {} } })).rejects.toBeInstanceOf(
      ErroTransitorio,
    )
  })

  it("falha de rede vira transitorio com mensagem que não vaza endpoint", async () => {
    const erro = Object.assign(new Error("conn reset"), { code: "ECONNRESET" })
    mockFetch(erro)
    const gerar = protocoloHttpJson.criar(
      contexto(linha({ endpoint: "https://segredo@host.exemplo.interno/api" })),
    )
    let capturado: unknown = null
    try {
      await gerar({ prompt: "p" })
    } catch (e) {
      capturado = e
    }
    expect(capturado).toBeInstanceOf(ErroTransitorio)
    expect((capturado as Error).message).not.toContain("segredo")
    expect((capturado as Error).message).not.toContain("host.exemplo.interno")
  })
})

describe("coletarMidias", () => {
  it("achata images/gifs/videos de vários nós e monta URL de download", () => {
    const midias = coletarMidias(
      {
        "5": { images: [{ filename: "a.png", subfolder: "", type: "output" }] },
        "7": { gifs: [{ filename: "b.gif", subfolder: "g", type: "output" }], videos: [] },
        "8": { texts: ["ignorado"] },
      },
      "http://host.exemplo.interno:8188",
    )
    expect(midias).toHaveLength(2)
    expect(midias[0]?.url).toContain("filename=a.png")
    expect(midias[1]?.filename).toBe("b.gif")
  })
})
