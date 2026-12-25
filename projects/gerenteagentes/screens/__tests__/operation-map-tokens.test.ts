// @vitest-environment node
/**
 * Testes da Camada 1 do cockpit (tarefa cockpit-v2-migracao-1):
 * tokens de design compartilhados entre a maquete ("Mapa de Agentes 2") e a
 * tela real (OperationMapScreen), CSS escopado em `.om2-root` e ausência de
 * Tailwind Play CDN / Lucide em runtime no caminho da tela real.
 */
import { describe, expect, it } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

import {
  COCKPIT_LAYOUT,
  COCKPIT_RADAR,
  COCKPIT_SPLIT_PANEL,
  COCKPIT_STAGE_TOKENS,
  COCKPIT_SURFACE,
  COCKPIT_TELEMETRY,
  cockpitBadgeSx,
  cockpitDotSx,
  cockpitOrbSelectedSx,
  cockpitOrbSx,
  cockpitPillSx,
  cockpitProgressBarSx,
  cockpitProgressTrackSx,
  cockpitRootSx,
  cockpitStageToken,
  type StageKey,
} from "../operation-map-tokens"
import { STAGE_STYLES } from "../operation-map-v2-data"

const SCREENS_DIR = path.dirname(fileURLToPath(new URL("../OperationMapV2.css", import.meta.url)))

function readScreenFile(name: string): string {
  return readFileSync(path.join(SCREENS_DIR, name), "utf8")
}

/** Divide por vírgulas de primeiro nível (ignora vírgulas dentro de :where(...)). */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ""
  for (const ch of text) {
    if (ch === "(") depth++
    else if (ch === ")") depth--
    if (ch === "," && depth === 0) {
      parts.push(current)
      current = ""
    } else {
      current += ch
    }
  }
  parts.push(current)
  return parts
}

/** Remove comentários, @import/@charset e blocos @keyframes; devolve os seletores de regra. */
function ruleSelectors(css: string): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "")
  const withoutAtStatements = withoutComments.replace(/@(import|charset)[^;]+;/g, "")
  const withoutKeyframes = withoutAtStatements.replace(/@keyframes[^{]+\{(?:[^{}]|\{[^{}]*\})*\}/g, "")
  const selectors: string[] = []
  const re = /([^{}]+)\{[^{}]*\}/g
  let match: RegExpExecArray | null
  while ((match = re.exec(withoutKeyframes))) {
    const raw = match[1].trim()
    if (!raw || raw.startsWith("@")) continue
    for (const part of splitTopLevelCommas(raw)) selectors.push(part.trim())
  }
  return selectors
}

const ALL_STAGES = Object.keys(COCKPIT_STAGE_TOKENS) as StageKey[]

describe("operation-map-tokens — paleta semântica por estágio", () => {
  it("cobre os 8 estágios do HTML-fonte", () => {
    expect(ALL_STAGES.sort()).toEqual(
      ["alert", "analysis", "cancelada", "deployada", "dev", "draft", "encerrada", "monitor"].sort(),
    )
  })

  it("deriva STAGE_STYLES (maquete) da MESMA fonte única", () => {
    for (const stage of ALL_STAGES) {
      const token = COCKPIT_STAGE_TOKENS[stage]
      expect(STAGE_STYLES[stage]).toEqual(token.tailwind)
      expect(token.label).toBe(token.tailwind.label)
      expect(token.label).toBe(STAGE_STYLES[stage].label)
    }
  })

  it("converte as cores Tailwind do HTML-fonte em valores CSS concretos", () => {
    expect(COCKPIT_STAGE_TOKENS.dev.orbBackground).toContain("#38BDF8")
    expect(COCKPIT_STAGE_TOKENS.dev.orbBackground).toContain("#2563EB")
    expect(COCKPIT_STAGE_TOKENS.dev.orbAnimation).toBe("orb-pulse-sky 2.2s infinite")
    expect(COCKPIT_STAGE_TOKENS.analysis.orbAnimation).toBe("orb-pulse-violet 2.2s infinite")
    expect(COCKPIT_STAGE_TOKENS.monitor.orbAnimation).toBe("orb-pulse-emerald 2.2s infinite")
    expect(COCKPIT_STAGE_TOKENS.monitor.orbTextColor).toBe("#020617")
    expect(COCKPIT_STAGE_TOKENS.alert.orbAnimation).toBe("orb-pulse-alert 1.5s infinite")
    expect(COCKPIT_STAGE_TOKENS.alert.dotGlow).toBe("0 0 8px #F43F5E")
    // estágios estáticos não pulsam
    expect(COCKPIT_STAGE_TOKENS.draft.orbAnimation).toBeNull()
    expect(COCKPIT_STAGE_TOKENS.deployada.orbAnimation).toBeNull()
    // hover próprio do orb em deployada/encerrada/cancelada
    expect(COCKPIT_STAGE_TOKENS.deployada.orbBackgroundHover).toBe("#34D399")
    expect(COCKPIT_STAGE_TOKENS.encerrada.orbBackgroundHover).toBe("#64748B")
    expect(COCKPIT_STAGE_TOKENS.cancelada.orbBackgroundHover).toBe("#FB7185")
    // todo estágio tem pill/badge/bar preenchidos
    for (const stage of ALL_STAGES) {
      const t = COCKPIT_STAGE_TOKENS[stage]
      expect(t.pillBg).toBeTruthy()
      expect(t.badgeBorder).toBeTruthy()
      expect(t.barBackground).toBeTruthy()
      expect(t.color).toMatch(/^#[0-9A-Fa-f]{6}$/)
    }
  })

  it("faz fallback para draft em estágio desconhecido", () => {
    expect(cockpitStageToken(undefined)).toBe(COCKPIT_STAGE_TOKENS.draft)
    expect(cockpitStageToken("nao-existe" as StageKey)).toBe(COCKPIT_STAGE_TOKENS.draft)
  })
})

describe("operation-map-tokens — tokens de superfície, radar, split e telemetria", () => {
  it("expõe a superfície do cockpit (fundo, texto, fontes, cartões)", () => {
    expect(COCKPIT_SURFACE.background).toBe("#070A12")
    expect(COCKPIT_SURFACE.text).toBe("#F1F5F9")
    expect(COCKPIT_SURFACE.backgroundImage).toContain("radial-gradient")
    expect(COCKPIT_SURFACE.card).toBe("#0F1524")
    expect(COCKPIT_SURFACE.cardElevated).toBe("#151E32")
    expect(COCKPIT_SURFACE.fontSans).toContain("Inter")
    expect(COCKPIT_SURFACE.fontMono).toContain("JetBrains Mono")
  })

  it("expõe as medidas do layout (rail 56, radar 360, orbs 40/56)", () => {
    expect(COCKPIT_LAYOUT.railWidth).toBe(56)
    expect(COCKPIT_LAYOUT.radarWidth).toBe(360)
    expect(COCKPIT_LAYOUT.telemetryBarHeight).toBe(48)
    expect(COCKPIT_LAYOUT.orb).toEqual({ sm: 40, lg: 56, badge: 20 })
    expect(COCKPIT_LAYOUT.progressBarHeight).toBe(4)
  })

  it("expõe radar, painéis split e telemetria com valores do HTML-fonte", () => {
    expect(COCKPIT_RADAR.groupTitles.dev).toBe("#7DD3FC")
    expect(COCKPIT_RADAR.legend.map((l) => l.key)).toEqual(["dev", "analysis", "monitor", "alert"])
    expect(COCKPIT_SPLIT_PANEL.divider).toBe("1px solid rgba(148, 163, 184, 0.15)")
    expect(COCKPIT_SPLIT_PANEL.secondaryBackground).toBe("rgba(8, 12, 22, 0.70)")
    expect(COCKPIT_TELEMETRY.barBackground).toBe("rgba(11, 16, 30, 0.95)")
    expect(COCKPIT_TELEMETRY.countersText).toBe("#E2E8F0")
    expect(COCKPIT_TELEMETRY.motorOnline.dot).toBe("#34D399")
    expect(COCKPIT_TELEMETRY.dotLiveAnimation).toBe("dot-soft 1.6s ease-in-out infinite")
  })
})

describe("operation-map-tokens — helpers de sx para a tela real (sem Tailwind)", () => {
  it("gera o orb com tamanho, cor e animação do estágio", () => {
    const dev = cockpitOrbSx("dev")
    expect(dev.width).toBe(56)
    expect(dev.height).toBe(56)
    expect(dev.color).toBe("#FFFFFF")
    expect(dev.background).toBe(COCKPIT_STAGE_TOKENS.dev.orbBackground)
    expect(dev.animation).toBe("orb-pulse-sky 2.2s infinite")
    expect(dev.borderRadius).toBe(9999)

    const draftSmall = cockpitOrbSx("draft", "sm")
    expect(draftSmall.width).toBe(40)
    expect(draftSmall.fontSize).toBe(10)
    expect(draftSmall.animation).toBeUndefined()

    const monitor = cockpitOrbSx("monitor")
    expect(monitor.color).toBe("#020617")
  })

  it("gera dot, pill, badge, barra de progresso e anel de seleção", () => {
    const dot = cockpitDotSx("dev", { live: true })
    expect(dot.background).toBe("#38BDF8")
    expect(dot.boxShadow).toBe("0 0 8px #38BDF8")
    expect(dot.animation).toBe(COCKPIT_TELEMETRY.dotLiveAnimation)
    expect(cockpitDotSx("dev", { size: "md" }).width).toBe(8)
    expect(cockpitDotSx("draft", { dimmed: true }).opacity).toBe(0.4)

    const pill = cockpitPillSx("alert", { selected: true })
    expect(pill.background).toBe(COCKPIT_STAGE_TOKENS.alert.pillBg)
    expect(pill.border).toBe(`1px solid ${COCKPIT_STAGE_TOKENS.alert.pillBorder}`)
    expect(pill.boxShadow).toContain("rgba(255, 255, 255, 0.70)")

    const badge = cockpitBadgeSx("analysis")
    expect(badge.background).toBe(COCKPIT_STAGE_TOKENS.analysis.badgeBg)
    expect(badge.color).toBe(COCKPIT_STAGE_TOKENS.analysis.badgeText)

    expect(cockpitProgressTrackSx().height).toBe(4)
    expect(cockpitProgressBarSx("dev", 42).width).toBe("42%")
    expect(cockpitProgressBarSx(undefined, 10).background).toBe(COCKPIT_STAGE_TOKENS.draft.barBackground)
    expect(String(cockpitOrbSelectedSx().boxShadow)).toContain("0 0 0 2px #FFFFFF")
  })

  it("gera o sx da raiz do cockpit (superfície + preflight escopado)", () => {
    const root = cockpitRootSx()
    expect(root.backgroundColor).toBe(COCKPIT_SURFACE.background)
    expect(root.backgroundImage).toBe(COCKPIT_SURFACE.backgroundImage)
    expect(root.fontFamily).toBe(COCKPIT_SURFACE.fontSans)
  })
})

describe("operation-map-tokens.css — escopo e reuso do preflight", () => {
  const tokensCss = readScreenFile("operation-map-tokens.css")
  const v2Css = readScreenFile("OperationMapV2.css")

  it("mantém TODAS as regras sob .om2-root (exceto o pulso do indicador ao vivo da barra de telemetria REAL)", () => {
    // Camada 2d: a barra de telemetria do Mapa REAL usa `.dot-live` fora do
    // container escuro da maquete; é a ÚNICA exceção documentada ao escopo.
    const selectors = ruleSelectors(tokensCss)
    expect(selectors.length).toBeGreaterThan(20)
    const unscoped = selectors.filter((s) => !s.startsWith(".om2-root") && s !== ".dot-live")
    expect(unscoped).toEqual([])
  })

  it("mantém o subsetor de preflight escopado (reset, headings, botões, svg)", () => {
    expect(tokensCss).toMatch(/\.om2-root,\s*\n\.om2-root \*,/)
    expect(tokensCss).toContain("box-sizing: border-box")
    expect(tokensCss).toContain(".om2-root :where(button)")
    expect(tokensCss).toContain(".om2-root :where(input, select, textarea)")
    expect(tokensCss).toContain(".om2-root :where(svg, img, video)")
    expect(tokensCss).toContain(".om2-root :where(h1, h2, h3, h4, h5, h6)")
  })

  it("define os keyframes e classes de animação usadas pelos tokens", () => {
    for (const name of ["orb-pulse-sky", "orb-pulse-violet", "orb-pulse-emerald", "orb-pulse-alert", "dot-soft"]) {
      expect(tokensCss).toContain(`@keyframes ${name}`)
    }
    for (const stage of ALL_STAGES) {
      const cls = COCKPIT_STAGE_TOKENS[stage].orbAnimationClass
      if (cls) expect(tokensCss).toContain(`.om2-root .${cls}`)
    }
    expect(tokensCss).toContain(".om2-root .dot-live")
    expect(tokensCss).toContain(".om2-root .surface-card")
    expect(tokensCss).toContain(".om2-root .surface-card-elevated")
  })

  it("espelha os valores-âncora dos tokens (fundo, cartões, scrollbar)", () => {
    expect(tokensCss).toContain(COCKPIT_SURFACE.background)
    expect(tokensCss).toContain("#F1F5F9")
    expect(tokensCss).toContain(COCKPIT_SURFACE.card)
    expect(tokensCss).toContain(COCKPIT_SURFACE.cardElevated)
    expect(tokensCss).toContain("rgba(148, 163, 184, 0.22)")
  })

  it("OperationMapV2.css apenas importa a base e mantém só o wrapper da maquete", () => {
    expect(v2Css).toContain('@import "./operation-map-tokens.css"')
    // não duplica a base/keyframes na maquete
    expect(v2Css).not.toContain("@keyframes orb-pulse-sky")
    expect(v2Css).not.toContain(".om2-surface")
    const selectors = ruleSelectors(v2Css)
    expect(selectors.length).toBeGreaterThan(0)
    expect(selectors.filter((s) => !s.startsWith(".om2-root"))).toEqual([])
  })
})

describe("rota real (mapa-agentes) — sem Tailwind Play CDN nem Lucide em runtime", () => {
  const screenFiles = readdirSync(SCREENS_DIR).filter((f) => f.endsWith(".tsx") && !f.startsWith("__"))

  it("nenhuma tela exceto a maquete referencia CDN de Tailwind/Lucide", () => {
    const offenders: string[] = []
    for (const file of screenFiles) {
      if (file === "OperationMapV2Screen.tsx") continue
      const src = readScreenFile(file)
      if (/cdn\.tailwindcss\.com|unpkg\.com\/lucide|data-lucide=|createElement\("script"\)/.test(src)) {
        offenders.push(file)
      }
    }
    expect(offenders).toEqual([])
  })

  it("OperationMapScreen (tela real) não usa tailwind/lucide/script em runtime", () => {
    const src = readScreenFile("OperationMapScreen.tsx")
    expect(src).not.toMatch(/tailwind/i)
    expect(src).not.toMatch(/lucide/i)
    expect(src).not.toMatch(/appendChild\(\s*(document\.)?createElement\("script"\)/)
  })

  it("a maquete mantém os scripts apenas como fallback enquanto existir", () => {
    const v2 = readScreenFile("OperationMapV2Screen.tsx")
    expect(v2).toContain("https://cdn.tailwindcss.com")
    expect(v2).toContain("https://unpkg.com/lucide@latest")
    expect(v2).toContain("SOMENTE MAQUETE")
  })
})
