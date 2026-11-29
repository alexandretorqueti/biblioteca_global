/**
 * pageMeta — meta tags de página por rota (SEO + compartilhamento social).
 *
 * A página pública da Vitrine IA (/vitrine-ia e filhas) é o destino de links
 * enviados por WhatsApp: sem title próprio, meta description e og/twitter,
 * o preview social degradava a conversao. O copy e a URL base sao constantes
 * do projeto (sem dependencia da API de conteudo em runtime) e o og:image
 * aponta para um asset estatico em /public.
 *
 * As rotas de plataforma (/login, /select, /app/*, /politica-privacidade)
 * NAO entram no mapa: mantem o title atual (index.html + ProjectContext),
 * sem regressao — o helper eh aplicacao opt-in por rota.
 *
 * Rotas com parametro (pedido/:token, agente/:agenteId) usam o titulo fixo
 * do contexto da etapa — o token/agenteId nao fazem parte do preview social.
 */

export interface PageMeta {
  readonly title: string
  readonly description: string
  readonly url: string
  readonly image: string
  readonly type: "website" | "article"
  readonly favicon?: string
}

/**
 * URL absoluta coerente com o dominio publico da vitrine (constante, sem
 * dependencia de runtime). `?v=1` nao entra aqui — o asset estatico vive em
 * /public e e servido pelo nginx sem cache-busting.
 */
export const VITRINE_URL_BASE = "https://globalsolucoesti.com.br"

/** Asset estatico da marca social (public/vitrine-og-image.png). */
export const VITRINE_OG_IMAGE = "/vitrine-og-image.png"

/** Favicon proprio da vitrine (public/vitrine-ia.svg) — index.html da
 *  plataforma preserva o favicon generico (sem regressao nas demais rotas). */
export const VITRINE_FAVICON = "/vitrine-ia.svg"

export const VITRINE_META: Record<string, PageMeta> = {
  "/vitrine-ia": {
    title: "Vitrine IA — Atendentes Virtuais | Global Soluções",
    description:
      "Atendentes virtuais prontos para atender seus clientes no WhatsApp, com IA treinada no seu negócio. Assinatura mensal a partir de R$ 149,90 — sem fidelidade, ativo em até 24h.",
    url: `${VITRINE_URL_BASE}/vitrine-ia`,
    image: VITRINE_OG_IMAGE,
    type: "website",
    favicon: VITRINE_FAVICON,
  },
  "/vitrine-ia/pedido": {
    title: "Vitrine IA — Comprar Atendente Virtual | Global Soluções",
    description:
      "Preencha os dados do seu negócio, receba o link do seu atendente virtual e pague com PIX, cartão ou boleto. Sem fidelidade — cancele quando quiser.",
    url: `${VITRINE_URL_BASE}/vitrine-ia/pedido`,
    image: VITRINE_OG_IMAGE,
    type: "website",
    favicon: VITRINE_FAVICON,
  },
  "/vitrine-ia/pedido/:token": {
    title: "Vitrine IA — Acompanhar Pedido | Global Soluções",
    description:
      "Acompanhe o status do seu pedido de atendente virtual: pagamento, provisionamento e entrega do link do seu agente.",
    url: `${VITRINE_URL_BASE}/vitrine-ia/pedido`,
    image: VITRINE_OG_IMAGE,
    type: "website",
    favicon: VITRINE_FAVICON,
  },
  "/vitrine-ia/agente/:agenteId": {
    title: "Vitrine IA — Fale com seu Atendente Virtual | Global Soluções",
    description:
      "Converse com o atendente virtual do seu negócio: atendimento imediato, 24h, no seu idioma.",
    url: `${VITRINE_URL_BASE}/vitrine-ia`,
    image: VITRINE_OG_IMAGE,
    type: "website",
    favicon: VITRINE_FAVICON,
  },
}

/**
 * Resolve a meta da rota atual.
 *
 * `:token` e `:agenteId` sao segmentos de rota (padrao React Router): cada
 * segmento comecando por `:` casa com exatamente um segmento da pathname —
 * `/vitrine-ia/pedido/abc` casa com `/vitrine-ia/pedido/:token` e NAO casa
 * com `/vitrine-ia/pedidos` ou `/vitrine-ia/pedido/abc/def`. Sem match →
 * undefined (a rota NAO aplica meta e preserva o title atual da plataforma —
 * regra de nao regressao).
 */
export function resolvePageMeta(pathname: string): PageMeta | undefined {
  if (VITRINE_META[pathname]) return VITRINE_META[pathname]
  for (const pattern of Object.keys(VITRINE_META)) {
    if (!pattern.includes(":")) continue
    const pParts = pattern.split("/")
    const pPartsLen = pParts.length
    if (pathname.split("/").length !== pPartsLen) continue
    let casa = true
    const pSplit = pathname.split("/")
    for (let i = 0; i < pPartsLen; i++) {
      const part = pParts[i] as string
      if (part.startsWith(":") && part.length > 1) continue // segmento :param
      if (part !== pSplit[i]) {
        casa = false
        break
      }
    }
    if (casa) return VITRINE_META[pattern]
  }
  return undefined
}

/**
 * Aplica a meta da rota no <head> (document.title + meta tags + favicon).
 * Idempotente: chaves duplicadas sao reutilizadas.
 *
 * Retorno: `false` quando a rota nao tem meta (rotas de plataforma nao tocam
 * no <head> — o title do ProjectContext/index.html prevalece). As tags de
 * vitrine (og:/twitter: + description + favicon da vitrine) sao removidas na
 * primeira aplicacao, para que ao sair da vitrine o <head> volte ao estado da
 * plataforma — inclusive em SPAs que nunca visitaram outra rota (ex.: refresh
 * direto em /vitrine-ia).
 */
export function aplicarPageMeta(meta: PageMeta | undefined, document: Document): boolean {
  const TEMAS_VITRINE = [
    "description",
    "og:title",
    "og:description",
    "og:url",
    "og:type",
    "og:image",
    "og:site_name",
    "twitter:card",
    "twitter:title",
    "twitter:description",
    "twitter:image",
  ] as const
  const limparVitrine = () => {
    for (const name of TEMAS_VITRINE) {
      document.head.querySelector(`meta[name="${name}"]`)?.remove()
    }
    const icon = document.head.querySelector('link[rel="icon"]')
    if (icon?.getAttribute("href") === VITRINE_FAVICON) {
      icon.setAttribute("href", "") // volta ao favicon do index.html (data-URI)
    }
  }

  if (!meta) {
    limparVitrine()
    return false
  }

  limparVitrine()
  document.title = meta.title

  const setMeta = (name: string, content: string) => {
    let el = document.querySelector(`meta[name="${name}"]`) as HTMLMetaElement | null
    if (!el) {
      el = document.createElement("meta")
      el.setAttribute("name", name)
      document.head.appendChild(el)
    }
    el.setAttribute("content", content)
  }

  setMeta("description", meta.description)
  setMeta("og:title", meta.title)
  setMeta("og:description", meta.description)
  setMeta("og:url", meta.url)
  setMeta("og:type", meta.type)
  setMeta("og:image", meta.image)
  setMeta("og:site_name", "Vitrine IA")
  setMeta("twitter:card", "summary_large_image")
  setMeta("twitter:title", meta.title)
  setMeta("twitter:description", meta.description)
  setMeta("twitter:image", meta.image)

  // Favicon por rota: replace() preserva o rel do primeiro <link rel="icon">.
  let icon = document.querySelector('link[rel="icon"]') as HTMLLinkElement | null
  if (!icon) {
    icon = document.createElement("link")
    icon.setAttribute("rel", "icon")
    document.head.appendChild(icon)
  }
  if (meta.favicon) icon.setAttribute("href", meta.favicon)
  else if (icon.getAttribute("href") === VITRINE_FAVICON) {
    icon.removeAttribute("href") // volta ao data-URI do index.html
  }
  return true
}

/** Componente de aplicacao: use em wrapper por rota (ver AppRoutes). */
export function usePageMeta(pathname: string, document?: Document): boolean {
  const doc = document ?? globalThis.document
  return aplicarPageMeta(resolvePageMeta(pathname), doc)
}
