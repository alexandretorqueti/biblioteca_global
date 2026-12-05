/**
 * SLIDES HTML — identidade Global versionada (macro #11, subtarefa 5;
 * Manual Global §2).
 *
 * Regras codificadas:
 * - 1 arquivo por slide (`slideN.html`), `body` com dimensões exatas do
 *   formato: 1920×1080 (horizontal) ou 1080×1920 (short);
 * - paleta oficial do site: `#003366` (fundo escuro) · `#2E8BC0` ·
 *   `#4DA8DA` · texto branco; claro de apoio `#F5F7FA`;
 * - tipografia **Inter** (400/500/600/700), título 80–110px, corpo 36–48px;
 * - logo Global em SVG inline — cores internas da marca usadas COMO ESTÃO
 *   (sem recolorir), sobre chip claro em fundo escuro;
 * - short 9:16: tipografia maior e texto no TERÇO CENTRAL (Reels corta
 *   bordas; UI cobre ~15% inferior);
 * - demo real (§3b método A): print capturado embutido em `<img>` com
 *   legenda da pergunta anonimizada.
 *
 * A saída é DETERMINÍSTICA (sem relógio, sem aleatoriedade): o mesmo shot
 * produz os mesmos bytes → mesmo hash de asset (idempotência de retry).
 */
import { CTA_PADRAO, type ShotRoteiro } from "./roteiro"

// ============================================================================
// Identidade versionada
// ============================================================================

export const IDENTIDADE_GLOBAL = {
  /** Bump a cada mudança visual — fica registrada no HTML e nos assets. */
  versao: "global-identidade-v1",
  paleta: {
    azulEscuro: "#003366",
    azulMedio: "#2E8BC0",
    azulClaro: "#4DA8DA",
    fundoClaro: "#F5F7FA",
    textoClaro: "#FFFFFF",
    textoEscuro: "#4A4A4A",
  },
  tipografia: {
    familia: "Inter",
    pesos: [400, 500, 600, 700] as const,
    /** Faixas do Manual §2 — os tamanhos efetivos ficam dentro delas. */
    tituloPx: { min: 80, max: 110 },
    corpoPx: { min: 36, max: 48 },
  },
} as const

const P = IDENTIDADE_GLOBAL.paleta

/**
 * Logo da marca (cópia gerenciada de `templates/logo-global-tecnologia.svg`
 * do site). Cores internas #0b2b5e/#3b9dae + gradiente — usadas como estão;
 * nunca recoloridas por CSS do slide.
 */
export const LOGO_GLOBAL_SVG =
  '<svg class="logo" viewBox="0 0 260 64" role="img" aria-label="Global Tecnologia" xmlns="http://www.w3.org/2000/svg">' +
  '<defs><linearGradient id="gLogoGlobal" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0" stop-color="#0b2b5e"/><stop offset="1" stop-color="#3b9dae"/></linearGradient></defs>' +
  '<circle cx="32" cy="32" r="22" fill="none" stroke="url(#gLogoGlobal)" stroke-width="5"/>' +
  '<path d="M32 10a22 22 0 0 1 0 44" fill="none" stroke="#3b9dae" stroke-width="5" stroke-linecap="round"/>' +
  '<ellipse cx="32" cy="32" rx="10" ry="22" fill="none" stroke="url(#gLogoGlobal)" stroke-width="4"/>' +
  '<line x1="10" y1="32" x2="54" y2="32" stroke="#0b2b5e" stroke-width="4"/>' +
  '<text x="66" y="30" font-family="Inter, system-ui, sans-serif" font-size="21" font-weight="700" fill="#0b2b5e">Global</text>' +
  '<text x="66" y="52" font-family="Inter, system-ui, sans-serif" font-size="16" font-weight="500" fill="#3b9dae" letter-spacing="3">TECNOLOGIA</text>' +
  "</svg>"

// ============================================================================
// Tipos
// ============================================================================

export interface ResolucaoSlide {
  largura: number
  altura: number
}

export interface CapturaDemoSlide {
  /** PNG da tela da Isa em data URL (embutida — funciona em qualquer host). */
  imagemDataUrl: string
  /** Pergunta de template anonimizada que a Isa responde no print. */
  pergunta: string
}

export interface SlideSpec {
  /** 0-based; slideN.html usa índice+1. */
  indice: number
  total: number
  shot: ShotRoteiro
  resolucao: ResolucaoSlide
  /** Obrigatória quando shot.tipo === "demo" (método A §3b). */
  demo?: CapturaDemoSlide | null
}

export interface SlideGerado {
  arquivo: string
  html: string
  indice: number
  shot: ShotRoteiro
}

// ============================================================================
// Helpers
// ============================================================================

export function escaparHtml(texto: string): string {
  return String(texto)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function ehVertical(resolucao: ResolucaoSlide): boolean {
  return resolucao.altura > resolucao.largura
}

/**
 * Tamanhos efetivos dentro das faixas do Manual §2 (título 80–110,
 * corpo 36–48). Vertical usa o teto de cada faixa ("tipografia maior").
 */
export function tamanhosTipograficos(resolucao: ResolucaoSlide): {
  tituloPx: number
  corpoPx: number
} {
  return ehVertical(resolucao)
    ? { tituloPx: IDENTIDADE_GLOBAL.tipografia.tituloPx.max, corpoPx: IDENTIDADE_GLOBAL.tipografia.corpoPx.max }
    : { tituloPx: 96, corpoPx: 44 }
}

export function normalizarArquivoSlide(indice: number): string {
  return `slide${Math.trunc(indice) + 1}.html`
}

// ============================================================================
// CSS (identidade v1)
// ============================================================================

function cssSlide(resolucao: ResolucaoSlide, tipos: { tituloPx: number; corpoPx: number }): string {
  const vertical = ehVertical(resolucao)
  return `
    :root {
      --azul-escuro: ${P.azulEscuro};
      --azul-medio: ${P.azulMedio};
      --azul-claro: ${P.azulClaro};
      --fundo-claro: ${P.fundoClaro};
      --texto-claro: ${P.textoClaro};
      --texto-escuro: ${P.textoEscuro};
      --titulo: ${tipos.tituloPx}px;
      --corpo: ${tipos.corpoPx}px;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body {
      width: ${resolucao.largura}px;
      height: ${resolucao.altura}px;
      overflow: hidden;
      background: var(--azul-escuro);
      color: var(--texto-claro);
      font-family: 'Inter', 'Inter Fallback', system-ui, -apple-system, sans-serif;
      font-weight: 600;
    }
    .palco {
      width: 100%;
      height: 100%;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      background:
        radial-gradient(120% 90% at 85% -10%, rgba(77, 168, 218, 0.28), transparent 60%),
        radial-gradient(90% 70% at -10% 110%, rgba(46, 139, 192, 0.32), transparent 55%),
        var(--azul-escuro);
    }
    .banda {
      ${vertical
        ? /* texto no terço central (9:16): 33,34% de respiro acima/abaixo */
          "width: 100%; padding: 33.34% 56px; text-align: center;"
        : "width: 100%; padding: 0 96px; text-align: center;"}
      display: flex; flex-direction: column; align-items: center; gap: 40px;
    }
    .marca-topo {
      position: absolute;
      top: ${vertical ? "18%" : "48px"};
      left: 50%; transform: translateX(-50%);
      background: var(--fundo-claro);
      border-radius: 16px;
      padding: 10px 18px;
      display: flex; align-items: center;
    }
    .marca-topo .logo { height: 44px; width: auto; display: block; }
    .kicker {
      font-size: 32px; font-weight: 500; letter-spacing: 6px;
      color: var(--azul-claro); text-transform: uppercase;
    }
    .frase { margin: 0; }
    .frase--gancho { font-size: var(--titulo); font-weight: 700; line-height: 1.12; }
    .frase--corpo { font-size: var(--corpo); font-weight: 500; line-height: 1.35; }
    .frase--cta { font-size: var(--corpo); font-weight: 600; line-height: 1.3; color: var(--texto-claro); }
    .marca-cta { font-size: var(--titulo); font-weight: 700; line-height: 1.1; color: var(--azul-claro); }
    .contato-cta { font-size: 32px; font-weight: 500; color: var(--azul-medio); letter-spacing: 1px; }
    .captura {
      background: var(--fundo-claro);
      border: 4px solid var(--azul-medio);
      border-radius: 20px;
      padding: 20px;
      max-width: ${vertical ? "86%" : "72%"};
    }
    .captura img { display: block; width: 100%; height: auto; border-radius: 10px; }
    .legenda-demo { font-size: 32px; font-weight: 500; color: var(--azul-claro); font-style: italic; }
    .rodape {
      position: absolute;
      bottom: ${vertical ? "18%" : "40px"};
      left: 0; right: 0; text-align: center;
      font-size: 24px; font-weight: 400; color: rgba(255, 255, 255, 0.55);
    }
`
}

// ============================================================================
// Geração
// ============================================================================

function corpoDoSlide(spec: SlideSpec): string {
  const { shot, indice, total } = spec
  const frase = escaparHtml(shot.frase)

  if (shot.tipo === "demo") {
    const legenda = spec.demo
      ? `<p class="legenda-demo">A Isa respondendo: &ldquo;${escaparHtml(spec.demo.pergunta)}&rdquo;</p>`
      : `<p class="legenda-demo">A tela real da Isa respondendo moradores</p>`
    const imagem = spec.demo
      ? `<div class="captura"><img src="${spec.demo.imagemDataUrl}" alt="Captura da tela da Isa: ${escaparHtml(spec.demo.pergunta)}"></div>`
      : ""
    return [
      '<p class="kicker">Demostração real</p>',
      imagem,
      legenda,
      `<p class="frase frase--corpo">${frase}</p>`,
    ]
      .filter(Boolean)
      .join("\n")
  }

  if (shot.tipo === "slide") {
    // Slide solo de CTA (§5): marca + frase padrão + contato.
    return [
      `<p class="marca-cta">Global Tecnologia</p>`,
      `<p class="frase frase--cta">${frase}</p>`,
      '<p class="contato-cta">WhatsApp &middot; globaltecnologia.net</p>',
    ].join("\n")
  }

  const classe = indice === 0 ? "frase frase--gancho" : "frase frase--corpo"
  const kicker = indice === 0 ? "" : `<p class="kicker">${indice + 1} / ${total}</p>`
  return `${kicker}\n<p class="${classe}">${frase}</p>`
}

/** HTML completo de um slide (determinístico — mesmos bytes p/ mesma spec). */
export function gerarSlideHtml(spec: SlideSpec): string {
  const tipos = tamanhosTipograficos(spec.resolucao)
  const vertical = ehVertical(spec.resolucao)
  const banda = corpoDoSlide(spec)
  return [
    "<!doctype html>",
    `<html lang="pt-BR" data-identidade="${IDENTIDADE_GLOBAL.versao}">`,
    "<head>",
    '<meta charset="utf-8">',
    `<title>slide${spec.indice + 1} — ${escaparHtml(CTA_PADRAO.slice(0, 40))}</title>`,
    '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>',
    '<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">',
    `<!-- identidade Global: ${IDENTIDADE_GLOBAL.versao} · formato ${vertical ? "1080x1920" : "1920x1080"} -->`,
    `<style>${cssSlide(spec.resolucao, tipos)}</style>`,
    "</head>",
    "<body>",
    '<div class="palco">',
    `<div class="marca-topo">${LOGO_GLOBAL_SVG}</div>`,
    `<div class="banda">`,
    banda,
    "</div>",
    `<div class="rodape">${IDENTIDADE_GLOBAL.versao}</div>`,
    "</div>",
    "</body>",
    "</html>",
    "",
  ].join("\n")
}

/**
 * Shot list → slides. `demos` mapeia índice do shot → captura embutida.
 * Shots sem captura (demo indisponível) viram slide textual com alerta do
 * pipeline — nunca HTML quebrado.
 */
export function gerarSlidesDoRoteiro(
  shots: ShotRoteiro[],
  resolucao: ResolucaoSlide,
  demos: Map<number, CapturaDemoSlide> = new Map(),
): SlideGerado[] {
  return shots.map((shot, indice) => {
    const spec: SlideSpec = {
      indice,
      total: shots.length,
      shot,
      resolucao,
      demo: shot.tipo === "demo" ? demos.get(indice) ?? null : null,
    }
    return { arquivo: normalizarArquivoSlide(indice), html: gerarSlideHtml(spec), indice, shot }
  })
}
