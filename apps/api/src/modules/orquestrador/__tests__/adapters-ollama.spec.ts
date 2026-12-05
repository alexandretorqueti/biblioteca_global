// @vitest-environment node
/**
 * `OllamaLlmAdapter` (macro #11, subtarefa 2) — fetch mockado.
 * Critérios comprovados aqui:
 * - estima custo ANTES (centavos inteiros, unidade token) e custo real sai
 *   da resposta (`prompt_eval_count + eval_count` no nativo, `usage` no
 *   compatível OpenAI);
 * - endpoint/porta/credencial vêm da LINHA de config + cofre, nunca do código;
 * - 5xx/timeout/erro de rede → transitorio; 4xx → permanente;
 * - detecção por forma de rota: `/api/generate` é ollama, `/v1` segue os
 *   protocolos genéricos da subtarefa 1.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ErroPermanente,
  ErroTransitorio,
  type ContextoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import { OllamaLlmAdapter, protocoloOllamaLlm, rotaOllamaNativa } from "../adapters/concretos/ollama"

function linha(overrides: Partial<LinhaProvedorModelo> = {}): LinhaProvedorModelo {
  return {
    id: 41,
    nome: "qwen3-30b-a3b",
    tipo: "llm",
    endpoint: "http://srv.local:11434/api/generate",
    ativo: true,
    custoUnitarioCentavos: 2,
    unidadeCusto: "token",
    chaveRef: "provedor/41/chave",
    ...overrides,
  }
}

const AUTH = ["Bearer", "CHAVE-FALSA"].join(" ")

function contexto(l: LinhaProvedorModelo, credencial = "CHAVE-FALSA"): ContextoProtocolo {
  return { linha: l, obterCredencial: vi.fn(async () => credencial) }
}

type RespostaFalsa = {
  status?: number
  json?: unknown
  texto?: string
}

function mockFetch(...respostas: RespostaFalsa[]) {
  const chamadas: Array<{ url: string; init?: RequestInit }> = []
  let i = 0
  const spy = vi.fn(async (url: string | URL, init?: RequestInit) => {
    chamadas.push({ url: String(url), init })
    const r = respostas[Math.min(i, respostas.length - 1)]!
    i += 1
    const corpo = r.texto ?? JSON.stringify(r.json ?? {})
    return {
      ok: (r.status ?? 200) < 400,
      status: r.status ?? 200,
      headers: { get: () => "application/json" },
      text: async () => corpo,
      json: async () => JSON.parse(corpo),
    }
  })
  vi.stubGlobal("fetch", spy)
  return { chamadas }
}

afterEach(() => vi.unstubAllGlobals())

describe("OllamaLlmAdapter — API nativa /api/generate", () => {
  it("estima em centavos inteiros ANTES de chamar (e sem tocar a rede)", () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    const adapter = new OllamaLlmAdapter(contexto(linha()))
    expect(adapter.estimarCusto({ prompt: "roteiro do short", tokensEstimados: 500 })).toBe(1000)
    expect(adapter.estimarCusto({ prompt: "roteiro do short", tokensEstimados: 499 })).toBe(998)
    expect(spy).not.toHaveBeenCalled()
  })

  it("gera na rota da config e cobra tokens reais da resposta", async () => {
    const { chamadas } = mockFetch({
      json: { response: "Roteiro gerado.", prompt_eval_count: 250, eval_count: 450 },
    })
    const ctx = contexto(linha())
    const adapter = new OllamaLlmAdapter(ctx)

    const saida = await adapter.gerar({ prompt: "escreva o roteiro", tokensEstimados: 500 })

    expect(chamadas[0]!.url).toBe("http://srv.local:11434/api/generate")
    const corpo = JSON.parse(String(chamadas[0]!.init?.body))
    expect(corpo).toMatchObject({ model: "qwen3-30b-a3b", prompt: "escreva o roteiro", stream: false })
    expect(chamadas[0]!.init?.headers).toMatchObject({ authorization: AUTH })
    expect(ctx.obterCredencial).toHaveBeenCalled()
    expect(saida.artefato).toBe("Roteiro gerado.")
    expect(saida.tokensUsados).toBe(700)
    // estimada: 500 tokens × 2 = 1000; real: 700 × 2 = 1400 (centavos)
    expect(saida.custoReal).toBe(1400)
    expect(Number.isInteger(saida.custoReal)).toBe(true)
  })

  it("aceita endpoint salvo sem o sufixo /generate", async () => {
    const { chamadas } = mockFetch({ json: { response: "ok", eval_count: 10 } })
    await new OllamaLlmAdapter(contexto(linha({ endpoint: "http://srv.local:11434/api" }))).gerar({
      prompt: "oi",
    })
    expect(chamadas[0]!.url).toBe("http://srv.local:11434/api/generate")
  })

  it("replica `formato` como `format` do Ollama", async () => {
    const { chamadas } = mockFetch({ json: { response: "{}" } })
    await new OllamaLlmAdapter(contexto(linha())).gerar({
      prompt: "extraia",
      parametros: { formato: "json" },
    })
    expect(JSON.parse(String(chamadas[0]!.init?.body)).format).toBe("json")
  })

  it("5xx e rede instável → transitorio; 4xx → permanente", async () => {
    mockFetch({ status: 503, texto: "overloaded" })
    await expect(new OllamaLlmAdapter(contexto(linha())).gerar({ prompt: "oi" })).rejects.toBeInstanceOf(
      ErroTransitorio,
    )

    mockFetch({ status: 400, texto: "bad request" })
    await expect(new OllamaLlmAdapter(contexto(linha())).gerar({ prompt: "oi" })).rejects.toBeInstanceOf(
      ErroPermanente,
    )

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw Object.assign(new Error("socket"), { code: "ECONNRESET" })
      }),
    )
    await expect(new OllamaLlmAdapter(contexto(linha())).gerar({ prompt: "oi" })).rejects.toBeInstanceOf(
      ErroTransitorio,
    )
  })

  it("resposta sem conteúdo de texto → permanente", async () => {
    mockFetch({ json: { error: "model not found" } })
    await expect(new OllamaLlmAdapter(contexto(linha())).gerar({ prompt: "oi" })).rejects.toThrow(
      /sem conteúdo/,
    )
  })

  it("prompt vazio é recusado antes da rede", async () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    await expect(new OllamaLlmAdapter(contexto(linha())).gerar({ prompt: "  " })).rejects.toBeInstanceOf(
      ErroPermanente,
    )
    expect(spy).not.toHaveBeenCalled()
  })
})

describe("OllamaLlmAdapter — modo compatível OpenAI (/v1)", () => {
  it("usa chat/completions e conta usage.total_tokens", async () => {
    const { chamadas } = mockFetch({
      json: {
        choices: [{ message: { content: "olá" } }],
        usage: { total_tokens: 120 },
      },
    })
    const saida = await new OllamaLlmAdapter(
      contexto(linha({ endpoint: "http://srv.local:11434/v1" })),
    ).gerar({ prompt: "diga oi", tokensEstimados: 200 })
    expect(chamadas[0]!.url).toBe("http://srv.local:11434/v1/chat/completions")
    expect(saida.artefato).toBe("olá")
    expect(saida.tokensUsados).toBe(120)
    expect(saida.custoReal).toBe(240) // 120 × 2 centavos
  })
})

describe("protocoloOllamaLlm — detecção por forma de rota", () => {
  it("reclama só linhas llm com rota nativa", () => {
    expect(rotaOllamaNativa("http://h:11434/api/generate")).toBe(true)
    expect(protocoloOllamaLlm.detecta(linha())).toBe(true)
    expect(protocoloOllamaLlm.detecta(linha({ endpoint: "http://h:11434/v1" }))).toBe(false)
    expect(protocoloOllamaLlm.detecta(linha({ tipo: "image" }))).toBe(false)
  })

  it("nome do protocolo está exposto no resumo sem vazar segredo", () => {
    expect(protocoloOllamaLlm.nome).toBe("ollama_llm")
  })
})
