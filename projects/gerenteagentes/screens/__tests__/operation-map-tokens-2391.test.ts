// @vitest-environment node
/**
 * Subtarefa 2391 — guarda estática dos tokens de tema e da checklist.
 *
 * Valida que:
 * - Os componentes do topo (OperationMapScreen, CockpitTelemetryBar,
 *   AgentStatusStrip) não carregam mais hex/rgba soltos: cor, raio e sombra
 *   saem de `operation-map-tokens.ts` ou do tema MUI.
 * - Os grupos de tokens criados/estendidos nesta subtarefa existem e mapeiam
 *   a proposta do "Mapa de agentes" nos tokens já existentes do cockpit.
 * - A checklist de validação registra os checkpoints visuais do redesenho.
 */
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

import {
  COCKPIT_AGENT_PANEL,
  COCKPIT_SURFACE,
  COCKPIT_TASK_DETAIL,
  COCKPIT_TELEMETRY,
} from "../operation-map-tokens"

const SCREENS_DIR = path.dirname(fileURLToPath(new URL("../OperationMapScreen.tsx", import.meta.url)))

function readScreen(name: string): string {
  return readFileSync(path.join(SCREENS_DIR, name), "utf8")
}

describe("tokens de tema — nenhum hex/rgba solto nos componentes do topo (2391)", () => {
  const arquivos = ["OperationMapScreen.tsx", "CockpitTelemetryBar.tsx", "AgentStatusStrip.tsx"]

  it("as cores dos três componentes saem de operation-map-tokens.ts", () => {
    for (const arquivo of arquivos) {
      const src = readScreen(arquivo)
      expect({ arquivo, hexes: src.match(/#[0-9A-Fa-f]{3,8}\b/g) ?? [] }).toEqual({ arquivo, hexes: [] })
      expect({ arquivo, rgbas: src.match(/rgba?\([^)]*\)/g) ?? [] }).toEqual({ arquivo, rgbas: [] })
    }
  })

  it("os componentes importam os grupos de tokens em vez de literais", () => {
    expect(readScreen("CockpitTelemetryBar.tsx")).toContain("COCKPIT_TELEMETRY.counters.ativas")
    expect(readScreen("CockpitTelemetryBar.tsx")).toContain("COCKPIT_TELEMETRY.realtime.connectedBackground")
    expect(readScreen("AgentStatusStrip.tsx")).toContain("COCKPIT_AGENT_PANEL.panelShadow")
    expect(readScreen("AgentStatusStrip.tsx")).toContain("COCKPIT_AGENT_PANEL.cardRadius")
    expect(readScreen("OperationMapScreen.tsx")).toContain("COCKPIT_TASK_DETAIL.chatHistory.background")
  })
})

describe("tokens do painel de agentes e do detalhe da tarefa (2391)", () => {
  it("mapeia a proposta do Mapa de agentes nos raios já existentes do cockpit", () => {
    expect(COCKPIT_AGENT_PANEL.narrowBreakpointPx).toBe(900)
    expect(COCKPIT_AGENT_PANEL.panelRadius).toBe(COCKPIT_SURFACE.radius.lg)
    expect(COCKPIT_AGENT_PANEL.cardRadius).toBe(COCKPIT_SURFACE.radius.md)
    expect(COCKPIT_AGENT_PANEL.pillRadius).toBe(COCKPIT_SURFACE.radius.pill)
    expect(COCKPIT_AGENT_PANEL.panelShadow).toContain("rgba(0, 0, 0, 0.04)")
  })

  it("expõe contadores e tag realtime com os valores da proposta", () => {
    expect(COCKPIT_TELEMETRY.counters.ativas).toBe("#7DD3FC")
    expect(COCKPIT_TELEMETRY.counters.recovery).toBe("#A78BFA")
    expect(COCKPIT_TELEMETRY.counters.bloqueadas).toBe("#FDA4AF")
    expect(COCKPIT_TELEMETRY.realtime.connectedDot).toBe("#34D399")
    expect(COCKPIT_TELEMETRY.realtime.downDot).toBe("#F87171")
    expect(COCKPIT_TELEMETRY.realtime.connectedBackground).toBe("rgba(52, 211, 153, 0.12)")
    expect(COCKPIT_TELEMETRY.realtime.connectedBorder).toBe("1px solid rgba(52, 211, 153, 0.35)")
    expect(COCKPIT_TELEMETRY.realtime.waitingBackground).toBe("rgba(251, 191, 36, 0.12)")
    expect(COCKPIT_TELEMETRY.realtime.waitingBorder).toBe("1px solid rgba(251, 191, 36, 0.35)")
  })

  it("expõe a paleta do detalhe da tarefa (entrega, chat, log, sub-abas)", () => {
    expect(COCKPIT_TASK_DETAIL.delivery.delivered).toBe("#6EE7B7")
    expect(COCKPIT_TASK_DETAIL.delivery.pending).toBe("#7DD3FC")
    expect(COCKPIT_TASK_DETAIL.delivery.failed).toBe("#FCA5A5")
    expect(COCKPIT_TASK_DETAIL.delivery.cancelled).toBe("#FCD34D")
    expect(COCKPIT_TASK_DETAIL.delivery.neutral).toBe("#94A3B8")
    expect(COCKPIT_TASK_DETAIL.subtabs.indicator).toBe("#38BDF8")
    expect(COCKPIT_TASK_DETAIL.subtabs.selected).toBe("#FFFFFF")
    expect(COCKPIT_TASK_DETAIL.chatGradientUser).toContain("linear-gradient")
    expect(COCKPIT_TASK_DETAIL.chatHistory.background).toBe("rgba(7, 10, 18, 0.60)")
    expect(COCKPIT_TASK_DETAIL.chatBubbleAgent.background).toBe("#151E32")
    expect(COCKPIT_TASK_DETAIL.logChip.color).toBe("#7DD3FC")
  })
})

describe("checklist de validação atualizada (2391)", () => {
  const checklist = readScreen("OperationMapValidationChecklist.md")

  it("registra os checkpoints visuais pós-deploy do redesenho do topo", () => {
    expect(checklist).toContain("Checkpoints visuais pós-deploy")
    expect(checklist).toMatch(/coluna única/i)
    expect(checklist).toMatch(/900px/)
    expect(checklist).toMatch(/reticências/)
    expect(checklist).toMatch(/Realizando deploy/)
    expect(checklist).toMatch(/tokens/i)
    expect(checklist).toMatch(/Pausar motor/)
  })
})
