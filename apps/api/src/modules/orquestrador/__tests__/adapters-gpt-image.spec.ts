// @vitest-environment node
/**
 * `GptImageAdapter` (macro #11, subtarefa 2) — imagem por CONTAGEM, fetch
 * mockado. Custos em centavos inteiros: estimado = `quantidade` × preço da
 * linha; real = imagens efetivamente recebidas × preço. Endpoints/segredos só
 * via config+cofre; 5xx→transitorio, 4xx→permanente.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ErroPermanente,
  ErroTransitorio,
  type ContextoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import {
  GptImageAdapter,
  extrairImagens,
  protocoloGptImage,
} from "../adapters/concretos/gpt-image"

function linha(overrides: Partial<LinhaProvedorModelo> = {}): LinhaProvedorModelo {
  return {
    id: 42,
    nome: "gpt-image-1",
    tipo: "image",
    endpoint: "https://prov.interno/v1/images/generations",
    ativo: true,
    custoUnitarioCentavos: 15,
    unidadeCusto: "imagem",
    chaveRef: "provedor/42/chave",
    ...overrides,
  }
}

const AUTH = ["Bearer", "CHAVE-FALSA"].join(" ")

function contexto(l: LinhaProvedorModelo): ContextoProtocolo {
  return { linha: l, obterCredencial: vi.fn(async () => "CHAVE-FALSA") }
}

function mockFetch(respostas: Array<{ status?: number; json?: unknown }>) {
  const chamadas: Array<{ url: string; init?: RequestInit }> = []
  let i = 0
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      chamadas.push({ url: String(url), init })
      const r = respostas[Math.min(i, respostas.length - 1)]!
      i += 1
      const corpo = JSON.stringify(r.json ?? {})
      return {
        ok: (r.status ?? 200) < 400,
        status: r.status ?? 200,
        headers: { get: () => "application/json" },
        text: async () => corpo,
      }
    }),
  )
  return { chamadas }
}

afterEach(() => vi.unstubAllGlobals())

describe("GptImageAdapter — custo por imagem, resposta `data[]`", () => {
  it("estima antes da chamada: quantidade × centavos unitários (inteiro)", () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    const adapter = new GptImageAdapter(contexto(linha()))
    expect(adapter.estimarCusto({ prompt: "thumbnail teal", quantidade: 3 })).toBe(45)
    expect(adapter.estimarCusto({ prompt: "thumbnail teal" })).toBe(15) // padrão 1
    expect(spy).not.toHaveBeenCalled()
  })

  it("gera `n` imagens na rota da config e cobra o real da resposta", async () => {
    const { chamadas } = mockFetch([
      { json: { data: [{ b64_json: "AAA=" }, { b64_json: "BBB=" }] } },
    ])
    const saida = await new GptImageAdapter(contexto(linha())).gerar({
      prompt: "arte flat vector",
      quantidade: 2,
      parametros: { size: "1024x1024", qualidade: "high", cabecalhos: { "x-origem": "orquestrador" } },
    })

    expect(chamadas[0]!.url).toBe("https://prov.interno/v1/images/generations")
    const corpo = JSON.parse(String(chamadas[0]!.init?.body))
    expect(corpo).toMatchObject({ model: "gpt-image-1", prompt: "arte flat vector", n: 2 })
    expect(corpo.size).toBe("1024x1024")
    expect(corpo.quality).toBe("high")
    expect(corpo.cabecalhos).toBeUndefined() // chave de controle não vaza ao provedor
    expect(chamadas[0]!.init?.headers).toMatchObject({
      authorization: AUTH,
      "x-origem": "orquestrador",
    })

    expect(saida.artefato).toEqual(["AAA=", "BBB="])
    expect(saida.custoReal).toBe(30) // 2 imagens reais × 15
    expect(Number.isInteger(saida.custoReal)).toBe(true)
  })

  it("1 imagem → artefato string; contagem real vem do `data[]`", async () => {
    mockFetch([{ json: { data: [{ url: "https://cdn/x.png" }] } }])
    const saida = await new GptImageAdapter(contexto(linha())).gerar({ prompt: "icone" })
    expect(saida.artefato).toBe("https://cdn/x.png")
    expect(saida.custoReal).toBe(15)
  })

  it("resposta sem imagem → permanente; não re-tenta aqui (politica do executor)", async () => {
    mockFetch([{ json: { data: [] } }])
    await expect(new GptImageAdapter(contexto(linha())).gerar({ prompt: "x" })).rejects.toBeInstanceOf(
      ErroPermanente,
    )
  })

  it("5xx → transitorio; 4xx → permanente", async () => {
    mockFetch([{ status: 502, json: { error: "gate" } }])
    await expect(new GptImageAdapter(contexto(linha())).gerar({ prompt: "x" })).rejects.toBeInstanceOf(
      ErroTransitorio,
    )
    mockFetch([{ status: 404, json: { error: "model" } }])
    await expect(new GptImageAdapter(contexto(linha())).gerar({ prompt: "x" })).rejects.toBeInstanceOf(
      ErroPermanente,
    )
  })

  it("detecção só por rota explícita — /v1 puro continua no protocolo genérico", () => {
    expect(protocoloGptImage.detecta(linha())).toBe(true)
    expect(
      protocoloGptImage.detecta(linha({ endpoint: "https://prov.interno/v1/images/generations" })),
    ).toBe(true)
    expect(protocoloGptImage.detecta(linha({ endpoint: "https://prov.interno/v1" }))).toBe(false)
    expect(extrairImagens({ data: [{ b64_json: "A" }, {}, null] })).toEqual(["A"])
  })
})
