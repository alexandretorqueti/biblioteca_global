// @vitest-environment node
/**
 * Registro dos adapters concretos no `ProvedorRegistry` (macro #11,
 * subtarefa 2). Prova o critério "adapter novo só via /config":
 * - `registrarAdaptersConcretos` direciona linhas específicas SEM quebrar as
 *   resoluções da subtarefa 1 (linhas que não têm a forma de rota esperada
 *   continuam caindo em openai_compat/comfyui/http_json);
 * - o fluxo completo registry → adapter concreto estima antes, cobra depois e
 *   não devolve segredo em lugar nenhum;
 * - modelo NOVO do mesmo tipo = apenas INSERT (nenhum registro extra).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import { registrarAdaptersConcretos } from "../adapters/concretos"

const SEGUNDO_MP3 = (() => {
  const frame = new Uint8Array(417)
  frame[0] = 0xff
  frame[1] = 0xfb
  frame[2] = 0x90
  frame[3] = 0
  const n = 43 // ≈ 1.12s
  const out = new Uint8Array(n * 417)
  for (let f = 0; f < n; f++) out.set(frame, f * 417)
  return out
})()

function cenarioRegistrado() {
  const repo = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = {
    resolverPonteiro: async () => "SEGREDO-NAO-VAZA",
  }
  const registry = new ProvedorRegistry({ paraProjeto: async () => repo }, cofre)
  registrarAdaptersConcretos(registry)
  return { repo, registry }
}

function mockFetchAudio() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? "audio/mpeg" : null) },
      text: async () => "",
      arrayBuffer: async () => SEGUNDO_MP3.buffer,
    })),
  )
}

afterEach(() => vi.unstubAllGlobals())

describe("registrarAdaptersConcretos — roteamento por config", () => {
  it("linha tts na base do host usa o adapter de áudio, com custo do registry", async () => {
    mockFetchAudio()
    const { repo, registry } = cenarioRegistrado()
    const linha = await repo.inserir({
      nome: "phonon-ptbr",
      tipo: "tts",
      endpoint: "http://tts.interno:8888/v1",
      ativo: true,
      custoUnitarioCentavos: 5,
      unidadeCusto: "segundo",
      chaveRef: "provedor/1/chave",
    })

    const resumo = (await registry.listarResumos(7)).find((r) => r.id === linha.id)!
    expect(resumo.protocolo).toBe("phonon_tts")
    expect(JSON.stringify(resumo)).not.toContain("SEGREDO-NAO-VAZA")

    const adapter = await registry.adapterPorId(7, linha.id)
    const estimado = adapter.estimarCusto({ prompt: "fala do roteiro", duracaoSegundos: 4 })
    expect(estimado).toBe(20) // 4s × 5

    const saida = await adapter.gerar({ prompt: "fala do roteiro", duracaoSegundos: 4 })
    // duração real do MP3 ≈ 1.12s → ceil 2 × 5 = 10 (menor que a estimativa)
    expect(saida.custoReal).toBeLessThan(estimado)
    expect(saida.custoReal).toBeGreaterThan(0)
    expect(JSON.stringify(saida)).not.toContain("SEGREDO-NAO-VAZA")
  })

  it("linhas sem forma específica continuam nos protocolos genéricos (subtarefa 1)", async () => {
    const { repo, registry } = cenarioRegistrado()

    const compat = await repo.inserir({
      nome: "gpt-mini",
      tipo: "llm",
      endpoint: "https://api.provedor.com/v1",
      ativo: true,
      custoUnitarioCentavos: 1,
      unidadeCusto: "token",
      chaveRef: null,
    })
    const worker = await repo.inserir({
      nome: "packer",
      tipo: "video",
      endpoint: "http://worker.interno:3000/montar",
      ativo: true,
      custoUnitarioCentavos: 50,
      unidadeCusto: "chamada",
      chaveRef: null,
    })

    const resumos = await registry.listarResumos(7)
    expect(resumos.find((r) => r.id === compat.id)!.protocolo).toBe("openai_compat")
    expect(resumos.find((r) => r.id === worker.id)!.protocolo).toBe("http_json")
  })

  it("MODELO novo de adapter já registrado = só INSERT, sem mexer no registry", async () => {
    const { repo, registry } = cenarioRegistrado()
    const extra = await repo.inserir({
      nome: "outro-llamante",
      tipo: "llm",
      endpoint: "http://srv.local:11434/api/generate",
      ativo: true,
      custoUnitarioCentavos: 2,
      unidadeCusto: "token",
      chaveRef: null,
    })
    const resumo = (await registry.listarResumos(7)).find((r) => r.id === extra.id)!
    expect(resumo.protocolo).toBe("ollama_llm")
  })
})
