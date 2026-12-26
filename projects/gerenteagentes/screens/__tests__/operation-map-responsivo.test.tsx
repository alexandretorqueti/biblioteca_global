// @vitest-environment jsdom
/**
 * Subtarefa 2391 — Responsividade ≤900px do topo do Mapa de agentes.
 *
 * Valida:
 * - Em janela estreita (≤900px, `down("md")`) os cards de agente do painel
 *   viram COLUNA ÚNICA (um por linha, largura total) e o estado do motor
 *   ocupa a linha inteira.
 * - Em janela estreita a barra de telemetria perde os divisores verticais e o
 *   grupo de controles passa a ocupar a linha inteira (`data-narrow`).
 * - Em janela larga nada disso acontece (comportamento anterior preservado).
 * - Raio/sombra do painel e dos cards vêm dos tokens centrais.
 *
 * (A guarda estática de hex/rgba e a checklist vivem em
 * `operation-map-tokens-2391.test.ts`, que roda em ambiente node.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import AgentStatusStrip from "../AgentStatusStrip"
import CockpitTelemetryBar from "../CockpitTelemetryBar"
import { COCKPIT_AGENT_PANEL, COCKPIT_TELEMETRY } from "../operation-map-tokens"

// ---------------------------------------------------------------------------
// matchMedia controlável: o jsdom não implementa media queries; sem stub o MUI
// cai em defaultMatches=false e o modo estreito nunca dispara. O mock só casa
// com a query `down("md")` (max-width: 899.95px); qualquer outra devolve false.
// ---------------------------------------------------------------------------

let viewportEstreita = false

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return /max-width:\s*899\.95px/.test(query) ? viewportEstreita : false
    },
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  }))
})

afterEach(() => {
  cleanup()
  viewportEstreita = false
  vi.unstubAllGlobals()
})

function renderStrip() {
  return render(
    <BibliotecaThemeProvider>
      <AgentStatusStrip motorActive motorIsRunning={false} motorActivity={null} workers={[]} />
    </BibliotecaThemeProvider>,
  )
}

function renderBar() {
  return render(
    <BibliotecaThemeProvider>
      <CockpitTelemetryBar
        motorActive
        connection="open"
        totalTarefas={12}
        ativasParalelo={0}
        aguardandoCapacidade={0}
        elegiveisRecuperacao={0}
        bloqueadas={0}
        totalSubtarefas={1484}
        monitorActive
      />
    </BibliotecaThemeProvider>,
  )
}

describe("responsividade ≤900px — painel de agentes em coluna única (2391)", () => {
  it("em janela estreita o painel vira coluna e cada card ocupa a linha inteira", () => {
    viewportEstreita = true
    renderStrip()

    expect(screen.getByTestId("agent-status-row")).toHaveAttribute("data-layout", "column")

    for (const id of ["analyst", "developer", "manager"]) {
      expect(screen.getByTestId(`agent-status-${id}`)).toHaveStyle({ width: "100%" })
    }
    expect(screen.getByTestId("motor-state-box")).toHaveStyle({ width: "100%" })
  })

  it("em janela larga o painel segue em linha e os cards não forçam largura total", () => {
    viewportEstreita = false
    renderStrip()

    expect(screen.getByTestId("agent-status-row")).toHaveAttribute("data-layout", "row")
    expect(screen.getByTestId("agent-status-analyst").style.width).toBe("")
  })

  it("o painel e os cards usam os raios/sombra dos tokens centrais", () => {
    renderStrip()

    expect(screen.getByTestId("agent-status-strip")).toHaveStyle({
      borderRadius: `${COCKPIT_AGENT_PANEL.panelRadius}px`,
      boxShadow: COCKPIT_AGENT_PANEL.panelShadow,
    })
    expect(screen.getByTestId("agent-status-analyst")).toHaveStyle({
      borderRadius: `${COCKPIT_AGENT_PANEL.cardRadius}px`,
    })
  })
})

describe("responsividade ≤900px — barra de telemetria (2391)", () => {
  it("em janela estreita os divisores verticais somem e os controles ocupam a linha", () => {
    viewportEstreita = true
    renderBar()

    expect(screen.getByTestId("cockpit-telemetry-bar")).toHaveAttribute("data-narrow", "true")
    // sem separadores verticais: a pílula de status perde a borda divisória
    expect(screen.queryAllByTestId("telemetry-separator")).toHaveLength(0)
    expect(screen.getByTestId("telemetry-controls-group")).toHaveStyle({ width: "100%" })
  })

  it("em janela larga os divisores continuam presentes", () => {
    viewportEstreita = false
    renderBar()

    expect(screen.getByTestId("cockpit-telemetry-bar")).toHaveAttribute("data-narrow", "false")
    expect(screen.queryAllByTestId("telemetry-separator").length).toBeGreaterThan(0)
    expect(screen.getByTestId("telemetry-controls-group").style.width).toBe("")
  })

  it("contadores e tag de conexão são pintados com os tokens de cor", () => {
    renderBar()

    expect(screen.getByTestId("telemetry-counters-ativas")).toHaveStyle({ color: "rgb(125, 211, 252)" })
    expect(screen.getByTestId("telemetry-counters-bloqueadas")).toHaveStyle({ color: "rgb(226, 232, 240)" })
    expect(screen.getByTestId("telemetry-realtime-tag")).toHaveStyle({ background: "rgba(52, 211, 153, 0.12)" })

    // valores conferidos contra os tokens (fonte única das cores acima)
    expect(COCKPIT_TELEMETRY.counters.ativas).toBe("#7DD3FC")
    expect(COCKPIT_TELEMETRY.countersText).toBe("#E2E8F0")
    expect(COCKPIT_TELEMETRY.realtime.connectedBackground).toBe("rgba(52, 211, 153, 0.12)")
  })

  it("com bloqueio > 0 o contador usa o tom de alerta do token", () => {
    render(
      <BibliotecaThemeProvider>
        <CockpitTelemetryBar
          motorActive
          connection="connecting"
          totalTarefas={12}
          ativasParalelo={3}
          aguardandoCapacidade={0}
          elegiveisRecuperacao={2}
          bloqueadas={1}
          totalSubtarefas={1484}
          monitorActive
        />
      </BibliotecaThemeProvider>,
    )

    expect(screen.getByTestId("telemetry-counters-bloqueadas")).toHaveStyle({ color: "rgb(253, 164, 175)" })
    expect(screen.getByTestId("telemetry-recovery-eligible-value")).toHaveStyle({ color: "rgb(167, 139, 250)" })
    expect(COCKPIT_TELEMETRY.counters.bloqueadas).toBe("#FDA4AF")
    expect(COCKPIT_TELEMETRY.counters.recovery).toBe("#A78BFA")
  })
})
