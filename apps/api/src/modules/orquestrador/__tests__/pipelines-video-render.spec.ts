// @vitest-environment node
/**
 * Spec — RenderExecutor (macro #11, subtarefa 5).
 *
 * Cobre os critérios:
 * - nenhum endpoint/binário de chrome/ffmpeg/SSH hardcoded: transporte e
 *   binários vêm de env (`RENDER_TRANSPORT`, `RENDER_CHROME_BIN`,
 *   `RENDER_SSH_HOST`…), com teste do modo `fake`;
 * - flags exatas do Manual §2 (--headless=new --window-size --virtual-time-budget
 *   --screenshot);
 * - executor local REAL: teste condicional — pula com skip explícito quando
 *   não há chrome no ambiente (a ferramenta vive no host, §10);
 * - transporte ssh: script remoto nunca leva HTML/URL cru (só base64) e o
 *   PNG volta entre marcadores.
 */
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { FalhaPermanenteError, FalhaTransitoriaError } from "../../../common/fila/tipos"
import { inspecionarImagem } from "../pipelines/verificacao-arte"
import {
  RenderExecutorFake,
  RenderExecutorLocal,
  RenderExecutorSsh,
  argsChromeHeadless,
  criarRenderExecutor,
  montarConfigRender,
  pngSolido,
  portaExecucaoNode,
  type ExecucaoProcesso,
  type PortaExecucao,
} from "../pipelines/video/render-executor"
import { gerarSlideHtml } from "../pipelines/video/slides"
import { CTA_PADRAO } from "../pipelines/video/roteiro"

const HORIZONTAL = { largura: 1920, altura: 1080 }
const VERTICAL = { largura: 1080, altura: 1920 }

// ============================================================================
// Configuração por env — sem hardcode
// ============================================================================

describe("montarConfigRender — tudo vem de env, nada é hardcoded", () => {
  it("default: transporte local, binário por NOME no PATH, budget 8000 do Manual", () => {
    const cfg = montarConfigRender({})
    expect(cfg.transporte).toBe("local")
    expect(cfg.chromeBin).toBe("google-chrome")
    expect(cfg.chromeBin).not.toMatch(/^\//) // caminho absoluto seria hardcode
    expect(cfg.virtualTimeBudgetMs).toBe(8000)
    expect(cfg.ssh).toBeNull()
  })

  it("RENDER_TRANSPORT=ssh sem host → erro explícito; com host → config ssh", () => {
    expect(() => montarConfigRender({ RENDER_TRANSPORT: "ssh" })).toThrow(/RENDER_SSH_HOST/)
    const cfg = montarConfigRender({
      RENDER_TRANSPORT: "ssh",
      RENDER_SSH_HOST: "serveria",
      RENDER_CHROME_BIN: "/usr/bin/google-chrome-stable",
    })
    expect(cfg.ssh).toMatchObject({ bin: "ssh", host: "serveria" })
    expect(cfg.chromeBin).toBe("/usr/bin/google-chrome-stable") // override explícito é lícito
  })

  it("RENDER_TRANSPORT inválido recusa; fake é um transporte válido", () => {
    expect(() => montarConfigRender({ RENDER_TRANSPORT: "docker" })).toThrow(/inválido/)
    expect(montarConfigRender({ RENDER_TRANSPORT: "fake" }).transporte).toBe("fake")
  })

  it("criarRenderExecutor respeita env (caso do critério: fake)", () => {
    const ex = criarRenderExecutor({ RENDER_TRANSPORT: "fake" })
    expect(ex).toBeInstanceOf(RenderExecutorFake)
    expect(ex.transporte).toBe("fake")
  })
})

describe("argsChromeHeadless — flags do Manual §2 exatas", () => {
  it("headless=new, scale 1, window-size W,H, virtual-time-budget, screenshot", () => {
    const args = argsChromeHeadless({ virtualTimeBudgetMs: 8000 }, HORIZONTAL, "file:///a.html", "/tmp/o.png")
    expect(args).toEqual([
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "--window-size=1920,1080",
      "--virtual-time-budget=8000",
      "--screenshot=/tmp/o.png",
      "file:///a.html",
    ])
  })
})

// ============================================================================
// Executor fake (modo de teste)
// ============================================================================

describe("RenderExecutorFake", () => {
  it("gera PNG com as dimensões pedidas e é determinístico por pedido", async () => {
    const ex = new RenderExecutorFake()
    const a = await ex.capturar({ rotulo: "slide1", html: "<html></html>", ...HORIZONTAL })
    const b = await ex.capturar({ rotulo: "slide1", html: "<html></html>", ...HORIZONTAL })
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true)
    expect(inspecionarImagem(a.bytes)).toMatchObject({ largura: 1920, altura: 1080 })
    const v = await ex.capturar({ rotulo: "slide2", html: "<html></html>", ...VERTICAL })
    expect(inspecionarImagem(v.bytes)).toMatchObject({ largura: 1080, altura: 1920 })
    expect(ex.pedidos).toHaveLength(3)
  })

  it("recusa pedido sem html/url e resolução inválida (permanente)", async () => {
    const ex = new RenderExecutorFake()
    await expect(ex.capturar({ rotulo: "x", ...HORIZONTAL })).rejects.toBeInstanceOf(
      FalhaPermanenteError,
    )
    await expect(
      ex.capturar({ rotulo: "x", html: "<p/>", largura: 0, altura: 1080 }),
    ).rejects.toBeInstanceOf(FalhaPermanenteError)
  })
})

// ============================================================================
// Executor local com porta de execução stub (sem processo filho)
// ============================================================================

function stubQueEscrevePng(
  bytes: Uint8Array,
  capturado: { bin: string; args: string[] }[],
): PortaExecucao {
  return {
    async executar(bin, args) {
      capturado.push({ bin, args })
      const alvo = args.find((a) => a.startsWith("--screenshot="))?.slice("--screenshot=".length)
      if (alvo) writeFileSync(alvo, bytes)
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0, timedOut: false }
    },
  }
}

describe("RenderExecutorLocal (porta stub)", () => {
  const dir = mkdtempSync(join(tmpdir(), "mg-render-test-"))

  it("escreve o HTML em arquivo, chama o binário de env com flags do Manual e devolve o PNG", async () => {
    const png = pngSolido(1920, 1080, 7)
    const chamadas: { bin: string; args: string[] }[] = []
    const cfg = montarConfigRender({
      RENDER_TRANSPORT: "local",
      RENDER_CHROME_BIN: "chrome-zumbi",
      RENDER_TMP_DIR: dir,
    })
    const ex = new RenderExecutorLocal(cfg, stubQueEscrevePng(png, chamadas))
    const r = await ex.capturar({ rotulo: "slide 3", html: "<!doctype html><p>oi</p>", ...HORIZONTAL })
    expect(Buffer.from(r.bytes).equals(Buffer.from(png))).toBe(true)
    expect(chamadas).toHaveLength(1)
    expect(chamadas[0]!.bin).toBe("chrome-zumbi") // binário veio do env, não de código
    expect(chamadas[0]!.args).toContain("--headless=new")
    expect(chamadas[0]!.args).toContain("--window-size=1920,1080")
    const fileArg = chamadas[0]!.args[chamadas[0]!.args.length - 1]!
    expect(fileArg).toMatch(/^file:\/\/.*slide-3.*\.html$/)
    expect(r.alvo).toBe("html")
  })

  it("URL http vai direto ao chrome sem arquivo html; temporários são limpos", async () => {
    const chamadas: { bin: string; args: string[] }[] = []
    const cfg = montarConfigRender({ RENDER_TMP_DIR: dir, RENDER_CHROME_BIN: "x" })
    const ex = new RenderExecutorLocal(cfg, stubQueEscrevePng(pngSolido(1, 1, 2), chamadas))
    const antes = new Set(readdirSync(dir))
    const r = await ex.capturar({ rotulo: "demo1", url: "https://isa.example.com/chat", ...VERTICAL })
    expect(r.alvo).toBe("url")
    expect(chamadas[0]!.args[chamadas[0]!.args.length - 1]).toBe("https://isa.example.com/chat")
    expect(new Set(readdirSync(dir))).toEqual(antes) // html/png temporários removidos
  })

  it("chrome sem screenshot → transitorio (fila retrya); timeout → transitorio", async () => {
    const cfg = montarConfigRender({ RENDER_TMP_DIR: dir })
    const semArquivo = new RenderExecutorLocal(cfg, {
      async executar() {
        return { stdout: Buffer.alloc(0), stderr: Buffer.from("boom"), code: 1, timedOut: false }
      },
    })
    await expect(
      semArquivo.capturar({ rotulo: "s", html: "<p/>", ...HORIZONTAL }),
    ).rejects.toBeInstanceOf(FalhaTransitoriaError)

    const demorado = new RenderExecutorLocal(cfg, {
      async executar(): Promise<ExecucaoProcesso> {
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, timedOut: true }
      },
    })
    await expect(demorado.capturar({ rotulo: "s", html: "<p/>", ...HORIZONTAL })).rejects.toThrow(
      /excedeu/,
    )
  })

  it("binário inexistente no PATH (porta real) → FalhaPermanenteError clara", async () => {
    const cfg = montarConfigRender({
      RENDER_TMP_DIR: dir,
      RENDER_CHROME_BIN: "comprovadamente-inexistente-9b1c",
    })
    const ex = new RenderExecutorLocal(cfg, portaExecucaoNode)
    await expect(ex.capturar({ rotulo: "s", html: "<p/>", ...HORIZONTAL })).rejects.toBeInstanceOf(
      FalhaPermanenteError,
    )
  })
})

// ============================================================================
// Transporte SSH — payload nunca cru no shell
// ============================================================================

describe("RenderExecutorSsh (porta stub)", () => {
  const png = pngSolido(1920, 1080, 11)
  const marcador = (b: Uint8Array) =>
    Buffer.from(`aviso qualquer\n__MG_PNG_B64__${Buffer.from(b).toString("base64")}__MG_PNG_B64__\n`)

  it("usa ssh -o BatchMode=yes <host> bash -s; script só carrega base64; PNG volta decodificado", async () => {
    let visto: { bin: string; args: string[]; stdin: string } | null = null
    const porta: PortaExecucao = {
      async executar(bin, args, opts) {
        visto = { bin, args, stdin: opts.stdin ?? "" }
        return { stdout: marcador(png), stderr: Buffer.alloc(0), code: 0, timedOut: false }
      },
    }
    const cfg = montarConfigRender({
      RENDER_TRANSPORT: "ssh",
      RENDER_SSH_HOST: "serveria",
      RENDER_TMP_DIR: "/home/alexandre/tmp/render",
    })
    const ex = new RenderExecutorSsh(cfg, porta)
    const segredo = "FRASE-UNICA-NAO-DEVE-IR-CRU"
    const r = await ex.capturar({
      rotulo: "slide1",
      html: `<!doctype html><p>${segredo}</p>`,
      ...HORIZONTAL,
    })
    expect(Buffer.from(r.bytes).equals(Buffer.from(png))).toBe(true)
    expect(r.transporte).toBe("ssh")
    expect(visto!.bin).toBe("ssh")
    expect(visto!.args.slice(0, 2)).toEqual(["-o", "BatchMode=yes"])
    expect(visto!.args).toContain("serveria")
    expect(visto!.args.slice(-2)).toEqual(["bash", "-s"])
    expect(visto!.stdin).not.toContain(segredo) // HTML vai base64, nunca cru
    expect(visto!.stdin).toContain("base64")
    expect(visto!.stdin).toContain("--headless=new")
    expect(visto!.stdin).toContain("--window-size=1920,1080")
  })

  it("captura de URL via env: host/URL nunca hardcoded; script decodifica url base64", async () => {
    let stdinVisto = ""
    const porta: PortaExecucao = {
      async executar(_bin, _args, opts) {
        stdinVisto = opts.stdin ?? ""
        return { stdout: marcador(png), stderr: Buffer.alloc(0), code: 0, timedOut: false }
      },
    }
    const cfg = montarConfigRender({ RENDER_TRANSPORT: "ssh", RENDER_SSH_HOST: "hostqualquer" })
    const ex = new RenderExecutorSsh(cfg, porta)
    await ex.capturar({ rotulo: "demo1", url: "https://isa.example.com/", ...VERTICAL })
    expect(stdinVisto).not.toContain("isa.example.com") // url também vai base64
    expect(stdinVisto).toContain("base64 -d")
  })

  it("falhas remotas são transitorias (exit != 0, sem marcador, PNG vazio)", async () => {
    const cfg = montarConfigRender({ RENDER_TRANSPORT: "ssh", RENDER_SSH_HOST: "h" })
    const mk = (stdout: Buffer, code: number): PortaExecucao => ({
      async executar() {
        return { stdout, stderr: Buffer.alloc(0), code, timedOut: false }
      },
    })
    await expect(
      new RenderExecutorSsh(cfg, mk(Buffer.alloc(0), 2)).capturar({
        rotulo: "s",
        html: "<p/>",
        ...HORIZONTAL,
      }),
    ).rejects.toBeInstanceOf(FalhaTransitoriaError)
    await expect(
      new RenderExecutorSsh(cfg, mk(Buffer.from("sem nada"), 0)).capturar({
        rotulo: "s",
        html: "<p/>",
        ...HORIZONTAL,
      }),
    ).rejects.toBeInstanceOf(FalhaTransitoriaError)
  })
})

// ============================================================================
// Executor local REAL — condicional: chrome existe no ambiente?
// (falha conhecida §10: chrome/ffmpeg podem viver no HOST, não no container)
// ============================================================================

function encontrarChromeReal(): string | null {
  const bin = process.env.RENDER_CHROME_BIN?.trim()
  if (bin && existsSync(bin)) return bin
  const candidatos = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
  const path = (process.env.PATH ?? "").split(":")
  for (const nome of candidatos) {
    for (const dir of path) {
      const p = join(dir, nome)
      if (existsSync(p)) return p
    }
  }
  return null
}

const CHROME_REAL = encontrarChromeReal()
const htmlDoSlide = gerarSlideHtml({
  indice: 0,
  total: 2,
  shot: { tipo: "flux_broll", frase: "Ninguém fica sem resposta de madrugada.", duracaoEstimada: 5 },
  resolucao: HORIZONTAL,
})
const htmlCta = gerarSlideHtml({
  indice: 1,
  total: 2,
  shot: { tipo: "slide", frase: CTA_PADRAO, duracaoEstimada: 8 },
  resolucao: VERTICAL,
})

describe.skipIf(!CHROME_REAL)(
  `RenderExecutorLocal com chrome real ${CHROME_REAL ? "(disponível)" : "(AUSENTE — skip explícito: sem chrome neste ambiente; transporte ssh/`fake` cobrem o critério; host tem chrome conforme §10)"}`,
  () => {
    const dir = mkdtempSync(join(tmpdir(), "mg-render-real-"))

    it("PNG do slide mede exatamente 1920×1080 (horizontal)", async () => {
      const ex = criarRenderExecutor({
        RENDER_TRANSPORT: "local",
        RENDER_CHROME_BIN: CHROME_REAL!,
        RENDER_TMP_DIR: dir,
        RENDER_TIMEOUT_MS: "60000",
      })
      const r = await ex.capturar({ rotulo: "slide-real", html: htmlDoSlide, ...HORIZONTAL })
      const dados = inspecionarImagem(r.bytes)
      expect(dados).not.toBeNull()
      expect(dados).toMatchObject({ largura: 1920, altura: 1080 })
    }, 90_000)

    it("PNG do slide short mede exatamente 1080×1920 (vertical)", async () => {
      const ex = criarRenderExecutor({
        RENDER_TRANSPORT: "local",
        RENDER_CHROME_BIN: CHROME_REAL!,
        RENDER_TMP_DIR: dir,
        RENDER_TIMEOUT_MS: "60000",
      })
      const r = await ex.capturar({ rotulo: "cta-vertical", html: htmlCta, ...VERTICAL })
      expect(inspecionarImagem(r.bytes)).toMatchObject({ largura: 1080, altura: 1920 })
    }, 90_000)
  },
)

describe("pngSolido (util fake)", () => {
  it("tem assinatura PNG e dimensões lidas pelo inspetor", () => {
    const b = Buffer.from(pngSolido(640, 480, 3))
    expect(b.subarray(0, 4).toString("hex")).toBe("89504e47")
    expect(inspecionarImagem(b)).toMatchObject({ largura: 640, altura: 480 })
  })
})
