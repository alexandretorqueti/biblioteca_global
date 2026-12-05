// @vitest-environment node
/**
 * `FluxComfyAdapter` (macro #11, subtarefa 2) — workflow ComfyUI na porta da
 * config + regras Manual Global §3a no prompt. Fetch mockado para o wire
 * genérico (POST /prompt + GET /history).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ErroPermanente,
  ErroTransitorio,
  type ContextoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import {
  DIMENSOES_SHORT_916,
  FluxComfyAdapter,
  montarPromptFlux,
  protocoloFluxComfy,
} from "../adapters/concretos/flux-comfy"

const PALETA = ["#0E7C86", "#12314C"]

function workflowBase() {
  return {
    "3": { class_type: "CLIPTextEncode", inputs: { text: "{prompt}" } },
    "4": { class_type: "EmptyImage", inputs: { width: 256, height: 256 } },
    "5": { class_type: "SaveImage", inputs: { images: [], filename_prefix: "mg/" } },
  }
}

function linha(overrides: Partial<LinhaProvedorModelo> = {}): LinhaProvedorModelo {
  return {
    id: 43,
    nome: "flux-dev",
    tipo: "image",
    endpoint: "http://comfy.interno:8188/prompt",
    ativo: true,
    custoUnitarioCentavos: 12,
    unidadeCusto: "imagem",
    chaveRef: null,
    ...overrides,
  }
}

function contexto(l: LinhaProvedorModelo): ContextoProtocolo {
  return { linha: l, obterCredencial: vi.fn(async () => null) }
}

/**
 * Respostas em sequência; a ÚLTIMA se repete (polling).
 * Retorna chamadas capturadas por url+init.
 */
function mockFetch(...respostas: Array<{ status?: number; json?: unknown }>) {
  const chamadas: Array<{ url: string; init?: RequestInit }> = []
  let i = 0
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      chamadas.push({ url: String(url), init })
      const metodo = (init?.method ?? "GET").toUpperCase()
      const r =
        metodo === "POST"
          ? respostas[0]!
          : respostas[Math.min(Math.max(i - 1, respostas.length - 1), respostas.length - 1)]!
      if (metodo !== "POST") i += 1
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

describe("montarPromptFlux — §3a: inglês, paleta da config, sintético", () => {
  it("injeta paleta corporativa e regra genérica/sintética no template", () => {
    const prompt = montarPromptFlux({
      prompt: "robot assistant answering on a chat screen",
      parametros: { paleta: PALETA },
    })
    expect(prompt).toContain("robot assistant answering on a chat screen")
    expect(prompt).toContain("#0E7C86, #12314C") // paleta da config entra no template
    expect(prompt).toMatch(/no real people, no recognizable faces/i)
    expect(prompt).toMatch(/corporate color palette/i)
  })

  it("sem paleta remove a cláusula (não deixa buraco no template)", () => {
    const prompt = montarPromptFlux({ prompt: "city skyline at night" })
    expect(prompt).not.toMatch(/palette:\s*,/)
    expect(prompt).not.toContain("{paleta}")
  })

  it("template customizado via parametros.templatePrompt", () => {
    const prompt = montarPromptFlux({
      prompt: "dashboard mockup",
      parametros: {
        paleta: PALETA,
        templatePrompt: "isometric {prompt}, palette {paleta}",
      },
    })
    expect(prompt).toContain("isometric dashboard mockup, palette #0E7C86, #12314C")
  })
})

describe("FluxComfyAdapter — validações e workflow na porta da config", () => {
  it("recusa prompt vazio ANTES de qualquer HTTP", async () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    await expect(
      new FluxComfyAdapter(contexto(linha())).gerar({
        prompt: "   ",
        parametros: { workflow: workflowBase() },
      }),
    ).rejects.toBeInstanceOf(ErroPermanente)
    expect(spy).not.toHaveBeenCalled()
  })

  it("recusa workflow ausente (a esteira é config, não código)", async () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    await expect(new FluxComfyAdapter(contexto(linha())).gerar({ prompt: "x" })).rejects.toThrow(
      /parametros.workflow/,
    )
    expect(spy).not.toHaveBeenCalled()
  })

  it("short 9:16 SEM dimensões → permanente; dimensão fora do par → permanente", async () => {
    const spy = vi.fn()
    vi.stubGlobal("fetch", spy)
    const adapter = new FluxComfyAdapter(contexto(linha()))
    const semEmpty = { "3": { class_type: "CLIPTextEncode", inputs: { text: "{prompt}" } } }
    await expect(
      adapter.gerar({
        prompt: "vertical art",
        parametros: { workflow: semEmpty, aspecto: "9:16" },
      }),
    ).rejects.toThrow(/9:16 exige dimens/)
    await expect(
      adapter.gerar({
        prompt: "vertical art",
        parametros: { workflow: workflowBase(), formato: "short", largura: 800, altura: 600 },
      }),
    ).rejects.toThrow(/inválidas para short 9:16/)
    expect(spy).not.toHaveBeenCalled()
    expect(DIMENSOES_SHORT_916).toEqual([
      [1024, 1536],
      [1080, 1920],
    ])
  })

  it("short 1080×1920: injeta prompt §3a + dims no workflow e enqueue na config", async () => {
    const { chamadas } = mockFetch(
      { json: { prompt_id: "job-9" } },
      {
        json: {
          "job-9": {
            status: { status_str: "success" },
            outputs: { "5": { images: [{ filename: "a.png", subfolder: "", type: "output" }] } },
          },
        },
      },
    )
    const adapter = new FluxComfyAdapter(contexto(linha()))
    const saida = await adapter.gerar({
      prompt: "assistant explaining on screen",
      parametros: {
        workflow: workflowBase(),
        paleta: PALETA,
        formato: "short",
        largura: 1080,
        altura: 1920,
        pollIntervalMs: 1,
      },
    })

    const enqueue = chamadas.find((c) => (c.init?.method ?? "GET") === "POST")!
    expect(enqueue.url).toBe("http://comfy.interno:8188/prompt") // porta/endpoint da config
    const payload = JSON.parse(String(enqueue.init!.body))
    const noTexto = payload.prompt["3"].inputs.text as string
    expect(noTexto).toContain("assistant explaining on screen")
    expect(noTexto).toContain("#0E7C86, #12314C")
    expect(payload.prompt["4"].inputs).toMatchObject({ width: 1080, height: 1920 })
    expect(payload.prompt["5"].inputs.filename_prefix).toBe("mg/") // restante intacto

    expect(saida.artefato).toMatchObject({ url: expect.stringContaining("/view?") })
    expect(saida.promptFinal).toContain("corporate color palette")
    expect(saida.custoReal).toBe(12) // 1 imagem × 12
  })

  it("dimensões válidas também podem vir do próprio workflow", async () => {
    mockFetch(
      { json: { prompt_id: "job-10" } },
      {
        json: {
          "job-10": {
            outputs: { "5": { images: [{ filename: "b.png" }] } },
          },
        },
      },
    )
    const workflow = workflowBase()
    workflow["4"] = { class_type: "EmptyImage", inputs: { width: 1024, height: 1536 } }
    const saida = await new FluxComfyAdapter(contexto(linha())).gerar({
      prompt: "vertical",
      parametros: { workflow, aspecto: "9:16", paleta: PALETA, pollIntervalMs: 1 },
    })
    expect(saida.custoReal).toBe(12)
  })

  it("5xx no enqueue → transitorio (retry do executor), sem segredo na mensagem", async () => {
    mockFetch({ status: 503, json: { error: "down" } })
    await expect(
      new FluxComfyAdapter(contexto(linha())).gerar({
        prompt: "x",
        parametros: { workflow: workflowBase() },
      }),
    ).rejects.toBeInstanceOf(ErroTransitorio)
  })

  it("detecção: só image+forma comfyui; /v1 puro não é daqui", () => {
    expect(protocoloFluxComfy.detecta(linha())).toBe(true)
    expect(protocoloFluxComfy.detecta(linha({ endpoint: "http://h:8188/api/prompt" }))).toBe(true)
    expect(protocoloFluxComfy.detecta(linha({ endpoint: "https://h/v1" }))).toBe(false)
    expect(protocoloFluxComfy.detecta(linha({ tipo: "video" }))).toBe(false)
  })
})
