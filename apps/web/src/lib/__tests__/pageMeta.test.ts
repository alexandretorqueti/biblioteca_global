// @vitest-environment jsdom
/**
 * pageMeta — meta tags por rota da Vitrine IA (SEO + compartilhamento social).
 *
 * Cobre: mapa de rotas publicas (title/description/og/twitter/favicon),
 * resolvePageMeta (exatas + parametros por sufixo + fora da vitrine),
 * aplicarPageMeta (idempotencia, criacao das tags, favicon por rota e
 * remocao ao sair da vitrine — rotas de plataforma nao tocam no <head>).
 */
import { beforeEach, describe, expect, it } from "vitest"
import {
  VITRINE_FAVICON,
  VITRINE_META,
  VITRINE_OG_IMAGE,
  aplicarPageMeta,
  resolvePageMeta,
} from "../pageMeta"

const ROTAS = [
  "/vitrine-ia",
  "/vitrine-ia/pedido",
  "/vitrine-ia/pedido/:token",
  "/vitrine-ia/agente/:agenteId",
] as const

const ROTULAS = [
  "Vitrine IA Global",
  "Vitrine IA — Comprar Atendente Virtual | Global Soluções",
  "Vitrine IA — Acompanhar Pedido | Global Soluções",
  "Vitrine IA — Fale com seu Atendente Virtual | Global Soluções",
] as const

const OUTRAS_ROTAS = ["/", "/login", "/select", "/app", "/painel", "/politica-privacidade"] as const

describe("resolvePageMeta", () => {
  it("title de /vitrine-ia e exatamente 'Vitrine IA Global'", () => {
    expect(VITRINE_META["/vitrine-ia"]!.title).toBe("Vitrine IA Global")
    expect(resolvePageMeta("/vitrine-ia")!.title).toBe("Vitrine IA Global")
  })

  it("resolve cada rota publica da vitrine com title/description distintos", () => {
    ROTAS.forEach((rota, i) => {
      const meta = resolvePageMeta(rota)
      expect(meta).toBeDefined()
      expect(meta!.title).toBe(ROTULAS[i])
      expect(meta!.description.length).toBeGreaterThan(40)
      expect(meta!.type).toBe("website")
    })
  })

  it("rotas de plataforma nao tem meta (sem regressao no title atual)", () => {
    for (const rota of OUTRAS_ROTAS) {
      expect(resolvePageMeta(rota)).toBeUndefined()
    }
  })

  it("rotas com parametro casam por sufixo (pedido/:token, agente/:agenteId)", () => {
    const acompanha = resolvePageMeta("/vitrine-ia/pedido/abc123")
    expect(acompanha?.title).toBe(ROTULAS[2])

    const agente = resolvePageMeta("/vitrine-ia/agente/isa-77")
    expect(agente?.title).toBe(ROTULAS[3])
  })

  it("prefixo que nao corresponde a rota com parametro nao casa", () => {
    // /vitrine-ia/pedidos (plural) nao e /vitrine-ia/pedido[:token]
    expect(resolvePageMeta("/vitrine-ia/pedidos")).toBeUndefined()
    expect(resolvePageMeta("/vitrine-ia/agente")).toBeUndefined()
    // prefixo sem o separador nao casa com /vitrine-ia/pedido
    expect(resolvePageMeta("/vitrine-ia/pedidoxx")).toBeUndefined()
  })

  it("og:url usa URL absoluta coerente com o dominio publico (constante, sem runtime)", () => {
    expect(VITRINE_META["/vitrine-ia"]!.url).toBe("https://globalsolucoesti.com.br/vitrine-ia")
    expect(VITRINE_META["/vitrine-ia/pedido"]!.url).toBe("https://globalsolucoesti.com.br/vitrine-ia/pedido")
    for (const rota of ROTAS) {
      expect(resolvePageMeta(rota)!.url.startsWith("https://")).toBe(true)
    }
  })

  it("og:image aponta para asset estatico em public/", () => {
    expect(VITRINE_OG_IMAGE).toBe("/vitrine-og-image.png")
    for (const rota of ROTAS) {
      expect(resolvePageMeta(rota)!.image).toBe(VITRINE_OG_IMAGE)
    }
  })
})

describe("aplicarPageMeta", () => {
  beforeEach(() => {
    document.head.innerHTML = `
      <meta charset="UTF-8">
      <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,abc">
      <title>Biblioteca Global</title>
    `
    document.title = "Biblioteca Global"
  })

  it("aplica title, description e o conjunto og:/twitter: na rota da vitrine", () => {
    const meta = resolvePageMeta("/vitrine-ia")!
    expect(aplicarPageMeta(meta, document)).toBe(true)

    expect(document.title).toBe(meta.title)
    const nome = (n: string) => document.head.querySelector(`meta[name="${n}"]`)
    expect(nome("description")?.getAttribute("content")).toBe(meta.description)
    expect(nome("og:title")?.getAttribute("content")).toBe(meta.title)
    expect(nome("og:description")?.getAttribute("content")).toBe(meta.description)
    expect(nome("og:url")?.getAttribute("content")).toBe(meta.url)
    expect(nome("og:type")?.getAttribute("content")).toBe("website")
    expect(nome("og:image")?.getAttribute("content")).toBe(meta.image)
    expect(nome("twitter:card")?.getAttribute("content")).toBe("summary_large_image")
    expect(nome("twitter:title")?.getAttribute("content")).toBe(meta.title)
    expect(nome("twitter:description")?.getAttribute("content")).toBe(meta.description)
    expect(nome("twitter:image")?.getAttribute("content")).toBe(meta.image)
  })

  it("VitrineMeta aplica 'Vitrine IA Global' no document.title", () => {
    // VitrineMeta (AppRoutes.tsx) = aplicarPageMeta(resolvePageMeta(pathname), document)
    const meta = resolvePageMeta("/vitrine-ia")!
    expect(aplicarPageMeta(meta, document)).toBe(true)
    expect(document.title).toBe("Vitrine IA Global")
    expect(
      document.head.querySelector('meta[name="og:title"]')?.getAttribute("content"),
    ).toBe("Vitrine IA Global")
  })

  it("define o favicon da vitrine (sem quebrar o <link> do index.html)", () => {
    const icon = document.head.querySelector('link[rel="icon"]')!
    aplicarPageMeta(resolvePageMeta("/vitrine-ia")!, document)
    expect(icon.getAttribute("href")).toBe(VITRINE_FAVICON)
    expect(icon.getAttribute("rel")).toBe("icon")
  })

  it("e idempotente: reaplicar nao duplica tags nem links", () => {
    const meta = resolvePageMeta("/vitrine-ia")!
    aplicarPageMeta(meta, document)
    aplicarPageMeta(meta, document)
    expect(document.head.querySelectorAll('meta[name="og:title"]').length).toBe(1)
    expect(document.head.querySelectorAll('meta[name="description"]').length).toBe(1)
    expect(document.head.querySelectorAll('link[rel="icon"]').length).toBe(1)
  })

  it("atualiza title/description ao navegar entre rotas da vitrine", () => {
    aplicarPageMeta(resolvePageMeta("/vitrine-ia")!, document)
    aplicarPageMeta(resolvePageMeta("/vitrine-ia/pedido/xyz")!, document)
    expect(document.title).toBe(ROTULAS[2])
    expect(
      document.head.querySelector('meta[name="og:description"]')?.getAttribute("content"),
    ).toBe(resolvePageMeta("/vitrine-ia/pedido/:token")!.description)
  })

  it("saiu da vitrine: remove as tags de vitrine e devolve o favicon da plataforma", () => {
    aplicarPageMeta(resolvePageMeta("/vitrine-ia")!, document)
    const ok = aplicarPageMeta(undefined, document)
    expect(ok).toBe(false)
    expect(document.head.querySelector('meta[name="og:title"]')).toBeNull()
    expect(document.head.querySelector('meta[name="og:description"]')).toBeNull()
    expect(document.head.querySelector('meta[name="og:url"]')).toBeNull()
    expect(document.head.querySelector('meta[name="og:type"]')).toBeNull()
    expect(document.head.querySelector('meta[name="og:image"]')).toBeNull()
    expect(document.head.querySelector('meta[name="twitter:card"]')).toBeNull()
    expect(document.head.querySelector('link[rel="icon"]')?.getAttribute("href")).not.toBe(
      VITRINE_FAVICON,
    )
  })
})
