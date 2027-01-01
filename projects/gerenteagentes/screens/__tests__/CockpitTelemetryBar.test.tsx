/**
 * Camada 2d da tarefa cockpit-v2-migracao-1: testes unitários da barra de
 * telemetria do topo do Mapa REAL (`OperationMapScreen`). Cada widget deve ser
 * rastreável a um campo JÁ EXPOSTO pela API do motor ou ao estado de conexão já
 * mantido pela tela — os casos abaixo cobrem exatamente essa superfície, sem
 * endpoint novo nem contrato alterado. O teste de integração com o payload real
 * (tarefas-com-status + eventos realtime/map_snapshot sobre a rota completa) vive em
 * `__tests__/OperationMapScreen.telemetria.test.tsx`.
 */
import React from "react"
import { describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"

import CockpitTelemetryBar, { formatarNumero, pluralizarPtBr, type CockpitTelemetryBarProps } from "../CockpitTelemetryBar"
import "@testing-library/jest-dom/vitest"

const BASE_PROPS: CockpitTelemetryBarProps = {
  motorActive: true,
  connection: "open",
  totalTarefas: 5,
  ativasParalelo: 3,
  bloqueadas: 1,
  totalSubtarefas: 42,
  aguardandoCapacidade: 0,
  elegiveisRecuperacao: 0,
}

describe("CockpitTelemetryBar — barra de telemetria superior do cockpit", () => {
  it("renderiza todos os widgets quando há dados carregados e realtime aberto", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} />)

    const bar = screen.getByTestId("cockpit-telemetry-bar")
    expect(bar).toBeInTheDocument()

    // Motor online (dot esmeralda + rótulo) a partir do estado persistido.
    expect(screen.getByTestId("telemetry-motor-dot")).toHaveAttribute("data-state", "online")
    expect(screen.getByTestId("telemetry-motor-label").textContent).toBe("Motor online")

    // Contadores mono rastreáveis aos payloads já expostos pela API do motor.
    expect(screen.getByTestId("telemetry-counters-tarefas").textContent).toContain("5 tarefas")
    expect(screen.getByTestId("telemetry-counters-ativas").textContent).toContain("3 ativas em paralelo")
    expect(screen.getByTestId("telemetry-capacity-wait-value").textContent).toContain("0")
    expect(screen.getByTestId("telemetry-recovery-eligible-value").textContent).toContain("0")
    expect(screen.getByTestId("telemetry-counters-bloqueadas").textContent).toBe("1")
    expect(screen.getByTestId("telemetry-counters-subtarefas").textContent).toBe("42")

    // Estado de conexão RealtimeClient da tela (sem endpoint novo): tag à direita.
    expect(screen.getByTestId("telemetry-realtime-dot")).toHaveAttribute("data-state", "open")
    expect(screen.getByTestId("telemetry-realtime-label").textContent).toBe("Conectado")
    expect(screen.getByTestId("telemetry-realtime-tag")).toBeInTheDocument()
  })

  it("pluraliza em pt-BR natural e formata milhar com ponto (0 bloqueios / 1 bloqueio / 1.484 subtarefas)", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} bloqueadas={0} totalSubtarefas={1484} />)

    expect(screen.getByTestId("telemetry-counters-bloqueadas").textContent).toBe("0")
    expect(screen.getByText("bloqueios")).toBeInTheDocument()
    expect(screen.getByTestId("telemetry-counters-subtarefas").textContent).toBe("1.484")
    expect(screen.getByText("subtarefas")).toBeInTheDocument()

    cleanup()
    render(<CockpitTelemetryBar {...BASE_PROPS} bloqueadas={1} totalSubtarefas={1} />)

    expect(screen.getByText("bloqueio")).toBeInTheDocument()
    expect(screen.getByText("subtarefa")).toBeInTheDocument()
  })

  it("singulariza corretamente os rótulos que dependem da contagem", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} ativasParalelo={1} elegiveisRecuperacao={1} aguardandoCapacidade={1} />)

    expect(screen.getByTestId("telemetry-counters-ativas").textContent).toBe("1 ativa em paralelo")
    expect(screen.getByText("elegível p/ recuperação")).toBeInTheDocument()
    expect(screen.getByText("aguardando capacidade")).toBeInTheDocument()
  })

  it("formata e pluraliza pelos helpers exportados", () => {
    expect(formatarNumero(1484)).toBe("1.484")
    expect(formatarNumero(0)).toBe("0")
    expect(pluralizarPtBr(0, "bloqueio", "bloqueios")).toBe("bloqueios")
    expect(pluralizarPtBr(1, "bloqueio", "bloqueios")).toBe("bloqueio")
    expect(pluralizarPtBr(2, "bloqueio", "bloqueios")).toBe("bloqueios")
  })

  it.each([["closed"], ["connecting"]] as const)("reflete o estado realtime %s no dot e no rótulo", connection => {
    render(<CockpitTelemetryBar {...BASE_PROPS} connection={connection} />)

    const dot = screen.getByTestId("telemetry-realtime-dot")
    expect(dot).toHaveAttribute("data-state", connection)
    if (connection === "connecting") {
      // Sem confirmação ainda: o motor não pode ser anunciado como online.
      expect(screen.getByTestId("telemetry-motor-label").textContent).not.toBe("Motor online")
      expect(screen.getByTestId("telemetry-realtime-label").textContent).toBe("Conectando…")
    } else {
      // Fechado: sinal indisponível enquanto a reconexão do canal map não abre.
      expect(screen.getByTestId("telemetry-motor-label").textContent).toContain("Sinal do Motor indisponível")
      expect(screen.getByText(/Reconectando…/)).toBeInTheDocument()
    }
  })

  it("marca o motor como pausado quando isActive=false, mesmo com contadores presentes", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} motorActive={false} />)

    expect(screen.getByTestId("telemetry-motor-dot")).toHaveAttribute("data-state", "paused")
    expect(screen.getByTestId("telemetry-motor-label").textContent).toBe("Motor pausado")
  })

  it.each([1, 2])("pluraliza corretamente as %d tarefas", totalTarefas => {
    render(<CockpitTelemetryBar {...BASE_PROPS} totalTarefas={totalTarefas} ativasParalelo={0} bloqueadas={0} totalSubtarefas={0} aguardandoCapacidade={0} elegiveisRecuperacao={0} />)

    const texto = screen.getByTestId("telemetry-counters-tarefas").textContent ?? ""
    if (totalTarefas === 1) expect(texto).toContain("1 tarefa")
    else expect(texto).toContain(`${totalTarefas} tarefas`)
  })

  it("destaca espera de capacidade e recuperação quando os campos capacityWait/recoveryEligibility estão presentes nas tarefas", () => {
    render(
      <CockpitTelemetryBar
        {...BASE_PROPS}
        aguardandoCapacidade={2}
        elegiveisRecuperacao={3}
      />,
    )

    // Widget presente com contagem != 0 → destaque visual + testid dedicado.
    expect(screen.getByTestId("telemetry-capacity-wait-2")).toBeInTheDocument()
    expect(screen.getByTestId("telemetry-recovery-eligible-3")).toBeInTheDocument()
  })

  it("mantém todos os widgets visíveis mesmo sem nenhuma tarefa carregada (estado inicial)", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} totalTarefas={0} ativasParalelo={0} bloqueadas={0} totalSubtarefas={0} aguardandoCapacidade={0} elegiveisRecuperacao={0} />)

    const bar = screen.getByTestId("cockpit-telemetry-bar")
    expect(bar).toBeInTheDocument()
    expect(screen.getByTestId("telemetry-counters-tarefas").textContent).toContain("0 tarefas")
  })

  it.each([true, false])("motorActive=%s mantém rótulo coerente com a conexão aberta", motorActive => {
    render(<CockpitTelemetryBar {...BASE_PROPS} motorActive={motorActive} connection="open" />)

    const esperado = motorActive ? "Motor online" : "Motor pausado"
    expect(screen.getByTestId("telemetry-motor-label").textContent).toBe(esperado)
  })

  it("exibe exatamente 2 controles na barra (um por serviço) com ação contextual", () => {
    const onPauseMotor = vi.fn()
    const onPauseMonitor = vi.fn()
    const onResumeMotor = vi.fn()
    const onResumeMonitor = vi.fn()
    render(
      <CockpitTelemetryBar
        {...BASE_PROPS}
        monitorActive
        onPauseMotor={onPauseMotor}
        onResumeMotor={onResumeMotor}
        onPauseMonitor={onPauseMonitor}
        onResumeMonitor={onResumeMonitor}
      />,
    )

    const grupo = screen.getByTestId("telemetry-controls-group")
    expect(within(grupo).getAllByRole("button")).toHaveLength(2)

    const motor = screen.getByTestId("btn-motor-pause")
    expect(motor.textContent).toBe("⏸ Pausar motor")
    const monitor = screen.getByTestId("btn-monitor-pause")
    expect(monitor.textContent).toBe("⏸ Pausar monitor")

    fireEvent.click(motor)
    fireEvent.click(monitor)
    expect(onPauseMotor).toHaveBeenCalledTimes(1)
    expect(onPauseMonitor).toHaveBeenCalledTimes(1)
    expect(onResumeMotor).not.toHaveBeenCalled()
    expect(onResumeMonitor).not.toHaveBeenCalled()
  })

  it("troca para '▶ Ativar' quando o serviço está pausado e chama o handler de retomada", () => {
    const onResumeMotor = vi.fn()
    const onResumeMonitor = vi.fn()
    render(
      <CockpitTelemetryBar
        {...BASE_PROPS}
        motorActive={false}
        monitorActive={false}
        onPauseMotor={() => { throw new Error("não deveria pausar serviço já pausado") }}
        onPauseMonitor={() => { throw new Error("não deveria pausar serviço já pausado") }}
        onResumeMotor={onResumeMotor}
        onResumeMonitor={onResumeMonitor}
      />,
    )

    expect(screen.queryByTestId("btn-motor-pause")).not.toBeInTheDocument()
    expect(screen.queryByTestId("btn-monitor-pause")).not.toBeInTheDocument()
    const motor = screen.getByTestId("btn-motor-resume")
    const monitor = screen.getByTestId("btn-monitor-resume")
    expect(motor.textContent).toBe("▶ Ativar motor")
    expect(monitor.textContent).toBe("▶ Ativar monitor")

    fireEvent.click(motor)
    fireEvent.click(monitor)
    expect(onResumeMotor).toHaveBeenCalledTimes(1)
    expect(onResumeMonitor).toHaveBeenCalledTimes(1)
  })

  it("desabilita os 2 controles enquanto uma ação do operador está em curso (bulkAction)", () => {
    render(
      <CockpitTelemetryBar
        {...BASE_PROPS}
        bulkAction="pause-all"
        onPauseMotor={vi.fn()}
        onResumeMotor={vi.fn()}
        onPauseMonitor={vi.fn()}
        onResumeMonitor={vi.fn()}
      />,
    )

    expect(screen.getByTestId("btn-motor-pause")).toBeDisabled()
    expect(screen.getByTestId("btn-monitor-pause")).toBeDisabled()
  })
})

describe("CockpitTelemetryBar — sinalização de tarefas sem dono (ST3 pós-deploy)", () => {
  it("ativa em paralelo exclui ownerless e o contador é sinalizado à parte", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} ativasParalelo={2} ownerless={1} />)

    const counter = screen.getByTestId("telemetry-counters-ativas")
    expect(counter.textContent).toContain("2 ativas em paralelo")
    expect(counter.textContent).toContain("1 sem dono")
  })

  it("regressão: sem ownerless o texto permanece idêntico ao atual", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} ativasParalelo={0} ownerless={0} />)
    expect(screen.getByTestId("telemetry-counters-ativas").textContent).toBe("0 ativas em paralelo")
  })
})
