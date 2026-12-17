// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import HelpDeskWidget, { HELPDESK_POSICAO_STORAGE_KEY } from "../HelpDeskWidget"
import type { HelpDeskDriver } from "@biblioteca-global/api-client"

const session = { sessaoId: 7, agenteId: "agente" }
const stamp = "2026-10-15T12:00:00.000Z"

function history(messages: Array<{ id: number; role: "user" | "agent"; text: string }>) {
  return {
    sessao: { id: 7, usuarioId: 1, projetoId: 2, agenteId: "agente", status: "active" as const, createdAt: stamp, updatedAt: stamp },
    mensagens: messages.map((message) => ({ ...message, sessaoId: 7, createdAt: stamp })),
  }
}

function makeClient(overrides: Partial<HelpDeskDriver> = {}): HelpDeskDriver {
  return {
    sessaoId: 7,
    agenteId: "agente",
    obterSessao: vi.fn(async () => session),
    criarSessao: vi.fn(async () => session),
    obterHistorico: vi.fn(async () => history([])),
    consultarStatus: vi.fn(async () => ({ processing: true, responded: false })),
    enviarMensagem: vi.fn(async () => ({ ok: true, processing: true })),
    assinarRealtime: vi.fn(() => ({ close: vi.fn() })),
    ...overrides,
  }
}

/** Simula um pointer sequence (down → moves → up) sobre o botão do robô. */
function pointerSequence(el: Element, down: { x: number; y: number }, moves: Array<{ x: number; y: number }>, up?: { x: number; y: number }) {
  const make = (type: string, point: { x: number; y: number }) =>
    new window.PointerEvent(type, { bubbles: true, cancelable: true, clientX: point.x, clientY: point.y, pointerId: 1, isPrimary: true, button: 0 })
  fireEvent(el, make("pointerdown", down))
  for (const move of moves) fireEvent(el, make("pointermove", move))
  fireEvent(el, make("pointerup", up ?? moves[moves.length - 1] ?? down))
}

/**
 * Clique completo do usuário: pointer sequence + click sintético
 * (em navegadores reais o click segue o pointerup; o jsdom não gera sozinho).
 */
function cliqueCompleto(el: Element, x = 900, y = 700) {
  const move = { x, y }
  pointerSequence(el, move, [])
  fireEvent.click(el)
}

function botao(): HTMLElement {
  return screen.getByRole("button", { name: "Abrir HelpDesk" })
}

/**
 * Lê um valor numérico (px ou unitless, ex.: z-index) da regra de classe
 * injetada pelo emotion para o elemento; o jsdom não resolve stylesheet,
 * então a varredura é feita no <style> correspondente à classe css-*.
 */
function lerRegra(el: HTMLElement, prop: string): string {
  const inline = el.style.getPropertyValue(prop)
  if (inline) return inline
  const classes = Array.from(el.classList).filter((c) => c.startsWith("css-"))
  // Em modo speedy o emotion insere via CSSOM (insertRule) e o textContent
  // do <style> fica vazio — lê também sheet.cssRules nesse caso.
  const regras = Array.from(document.querySelectorAll("style"))
    .map((s) => {
      const texto = s.textContent ?? ""
      if (texto) return texto
      return s.sheet ? Array.from(s.sheet.cssRules).map((r) => r.cssText).join("\n") : ""
    })
    .join("\n")
  for (const classe of classes) {
    const escaped = prop.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")
    const re = new RegExp(`\\.${classe}\\s*\\{[^}]*${escaped}:\\s*(-?[\\d.]+)`, "m")
    const match = regras.match(re)
    if (match?.[1] !== undefined) return match[1]
  }
  return ""
}

/**
 * Lê um offset em px do estilo aplicado ao elemento.
 * Em produção o MUI/emotion injeta CSS-in-JS (regra de classe), e o jsdom não
 * resolve estilos de stylesheet — portanto a leitura usa getComputedStyle com
 * fallback ao estilo inline (que é o que o jsdom realmente propaga).
 */
function lerOffset(el: HTMLElement, prop: "right" | "bottom"): number {
  const inline = el.style[prop]
  if (inline) return Number.parseFloat(inline)
  const computado = window.getComputedStyle(el)[prop]
  if (computado && computado !== "auto") return Number.parseFloat(computado)
  return Number.parseFloat(lerRegra(el, prop))
}

/** Leitura de offset do painel de chat (Box pai do Paper com testid). */
function lerOffsetPainel(painel: HTMLElement, prop: "right" | "bottom"): number {
  return lerOffset(painel, prop)
}

describe("HelpDeskWidget — robô arrastável com posição persistida", () => {
  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn()
    window.localStorage.clear()
    // setPointerCapture/releasePointerCapture não existem no jsdom.
    Element.prototype.setPointerCapture = vi.fn()
    Element.prototype.releasePointerCapture = vi.fn()
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 })
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 768 })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it("arrastar com pointer events move o botão e grava JSON no localStorage", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Estilo inicial: right/bottom 24px (valor padrão histórico).
    expect(lerOffset(el, "right")).toBe(24)
    expect(lerOffset(el, "bottom")).toBe(24)

    pointerSequence(el, { x: 900, y: 700 }, [{ x: 850, y: 650 }, { x: 800, y: 600 }])

    // Novo right = 24 + (900-800) = 124; novo bottom = 24 + (700-600) = 124.
    expect(lerOffset(el, "right")).toBe(124)
    expect(lerOffset(el, "bottom")).toBe(124)

    const bruto = window.localStorage.getItem(HELPDESK_POSICAO_STORAGE_KEY)
    expect(bruto).not.toBeNull()
    expect(JSON.parse(bruto as string)).toEqual({ right: 124, bottom: 124 })
    // Arrasto não abre o chat.
    expect(screen.queryByTestId("helpdesk-chat")).toBeNull()
  })

  it("restaura posição pré-definida no localStorage ao montar", async () => {
    window.localStorage.setItem(HELPDESK_POSICAO_STORAGE_KEY, JSON.stringify({ right: 300, bottom: 150 }))
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    expect(lerOffset(el, "right")).toBe(300)
    expect(lerOffset(el, "bottom")).toBe(150)
  })

  it("arrasto com pointerup E click subsequente não abre o chat (browser real)", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Em navegadores reais o click sempre segue o pointerup — mesmo após arrasto.
    pointerSequence(el, { x: 900, y: 700 }, [{ x: 850, y: 650 }])
    fireEvent.click(el)
    expect(screen.queryByTestId("helpdesk-chat")).toBeNull()
  })

  it("após arrasto, o próximo clique simples abre o chat (guarda consumida uma única vez)", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Primeiro arrasto (pointerup sem click sintético — flag fica pendente).
    pointerSequence(el, { x: 900, y: 700 }, [{ x: 850, y: 650 }])
    expect(screen.queryByTestId("helpdesk-chat")).toBeNull()
    // Próximo clique simples consome o flag e abre o chat normalmente.
    cliqueCompleto(el)
    await waitFor(() => expect(screen.getByTestId("helpdesk-chat")).toBeInTheDocument())
  })

  it("clique sem movimento acima do limiar chama o toggle e NÃO grava posição", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Movimentos de 3px (abaixo do limiar de ~5px) + pointerup + click: conta como clique.
    cliqueCompleto(el)
    await waitFor(() => expect(screen.getByTestId("helpdesk-chat")).toBeInTheDocument())
    expect(window.localStorage.getItem(HELPDESK_POSICAO_STORAGE_KEY)).toBeNull()
    expect(lerOffset(el, "right")).toBe(24)
    expect(lerOffset(el, "bottom")).toBe(24)
  })

  it("arrasto acima do limiar não abre o painel de chat", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Em navegadores reais o pointer capture impede o click de disparar no
    // botão após arrasto; no jsdom simulamos apenas o gesture e verificamos
    // que o painel não foi aberto (o que é o comportamento principal).
    pointerSequence(el, { x: 900, y: 700 }, [{ x: 860, y: 660 }])
    expect(screen.queryByTestId("helpdesk-chat")).toBeNull()
  })

  it("posição salva fora da tela é clampada no load", async () => {
    window.localStorage.setItem(HELPDESK_POSICAO_STORAGE_KEY, JSON.stringify({ right: 2000, bottom: 1500 }))
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Clamp: right ≤ innerWidth - margem mínima (8) - 1 = 1015; bottom ≤ 759.
    expect(lerOffset(el, "right")).toBeLessThanOrEqual(1015)
    expect(lerOffset(el, "right")).toBeGreaterThanOrEqual(8)
    expect(lerOffset(el, "bottom")).toBeLessThanOrEqual(759)
    expect(lerOffset(el, "bottom")).toBeGreaterThanOrEqual(8)
  })

  it("JSON inválido ou malformado no localStorage cai no padrão sem lançar", async () => {
    window.localStorage.setItem(HELPDESK_POSICAO_STORAGE_KEY, "{não é json")
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    expect(lerOffset(el, "right")).toBe(24)
    expect(lerOffset(el, "bottom")).toBe(24)
  })

  it("clique simples (pointer sem movimento) abre o chat com toggle por pointer+click", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    cliqueCompleto(el)
    await waitFor(() => expect(screen.getByTestId("helpdesk-chat")).toBeInTheDocument())
  })

  it("arrasto acima do limiar + click subsequente persiste a posição e NÃO abre o chat", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Sequência do browser real: pointer sequence com moves + click sintético
    // subsequente (o jsdom não sintetiza o click após o pointerup).
    pointerSequence(el, { x: 900, y: 700 }, [{ x: 850, y: 650 }, { x: 800, y: 600 }])
    fireEvent.click(el)

    // A posição do arrasto é persistida.
    const bruto = window.localStorage.getItem(HELPDESK_POSICAO_STORAGE_KEY)
    expect(bruto).not.toBeNull()
    expect(JSON.parse(bruto as string)).toEqual({ right: 124, bottom: 124 })
    expect(lerOffset(el, "right")).toBe(124)
    expect(lerOffset(el, "bottom")).toBe(124)
    // O click subsequente NÃO abre o chat.
    expect(screen.queryByTestId("helpdesk-chat")).toBeNull()
  })

  it("toggle: clique simples abre o chat e novo clique fecha", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Abre.
    cliqueCompleto(el)
    await waitFor(() => expect(screen.getByTestId("helpdesk-chat")).toBeInTheDocument())
    // Fecha no clique seguinte (toggle).
    cliqueCompleto(el)
    await waitFor(() => expect(screen.queryByTestId("helpdesk-chat")).toBeNull())
  })

  it("painel abre ancorado junto ao robô movido, com testid e zIndex acima do botão", async () => {
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    // Move o robô para o canto superior esquerdo: right=824, bottom=624.
    pointerSequence(el, { x: 900, y: 700 }, [{ x: 100, y: 100 }])
    expect(lerOffset(el, "right")).toBe(824)
    expect(lerOffset(el, "bottom")).toBe(624)

    cliqueCompleto(el)
    await waitFor(() => expect(screen.getByTestId("helpdesk-chat")).toBeInTheDocument())

    // O painel é o Box pai do Paper — sobe dois níveis da árvore.
    const painel = screen.getByTestId("helpdesk-chat").parentElement as HTMLElement
    const painelRight = lerOffsetPainel(painel, "right")
    const painelBottom = lerOffsetPainel(painel, "bottom")
    // Quadrante superior-esquerdo do robô: painel acima (bottom = topo do robô + gap)
    // e estendendo-se para a esquerda (right = right do robô - largura do painel).
    expect(painelBottom).toBe(624 + 64 + 8)
    expect(painelRight).toBe(824 - 320)
    // zIndex do painel (1500) acima do botão (1400).
    expect(Number.parseFloat(lerRegra(painel, "z-index"))).toBe(1500)
    expect(Number.parseFloat(lerRegra(el, "z-index"))).toBe(1400)
  })

  it("resize da janela re-clampa a posição do robô", async () => {
    window.localStorage.setItem(HELPDESK_POSICAO_STORAGE_KEY, JSON.stringify({ right: 300, bottom: 150 }))
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const el = botao()
    expect(lerOffset(el, "right")).toBe(300)
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 200 })
    act(() => {
      fireEvent(window, new Event("resize"))
    })
    expect(lerOffset(el, "right")).toBeLessThanOrEqual(191)
    expect(lerOffset(el, "right")).toBeGreaterThanOrEqual(8)
  })

  it("trava de drag nativo: img do robô é draggable=false e dragstart é preventDefault", () => {
    // Browser real: um <img> com draggable default (true) faz o Chrome sequestrar
    // o arrasto como drag de imagem (dragstart→pointercancel), e o robô não segue
    // o mouse nem persiste. jsdom não simula isso — a trava é travada por contrato.
    const client = makeClient()
    render(<HelpDeskWidget client={client} />)
    const img = botao().querySelector("img") as HTMLImageElement
    expect(img).not.toBeNull()
    expect(img.getAttribute("draggable")).toBe("false")
    const dragEvent = new Event("dragstart", { bubbles: true, cancelable: true })
    img.dispatchEvent(dragEvent)
    expect(dragEvent.defaultPrevented).toBe(true)
  })
})
