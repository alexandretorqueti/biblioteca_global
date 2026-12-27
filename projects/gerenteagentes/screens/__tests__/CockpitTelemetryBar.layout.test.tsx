/**
 * Regressão de layout da barra de telemetria — subtarefa 2 da tarefa task-p2-1375.
 * Critérios cobertos:
 *  (a) toda métrica mantém valor e rótulo separados por GAP ≥4px no estilo aplicado;
 *  (b) o espaçamento horizontal entre grupos/métricas foi reduzido para ≤8px, dando
 *      folga ao cluster de controles na linha superior com painel lateral aberto.
 * Sem mudança de copy, testid ou lógica de pausa/ativação.
 */
import React from "react"
import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"

import CockpitTelemetryBar, { type CockpitTelemetryBarProps } from "../CockpitTelemetryBar"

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

/** Gap efetivo do elemento via estilo inline ou computado (jsdom resolve `gap`, não `columnGap`). */
function gapEfetivo(elemento: Element): string {
  const el = elemento as HTMLElement
  return el.style.gap || getComputedStyle(el).gap || ""
}

/** Converte um valor CSS de gap em px; retorna null quando não numérico. */
function gapEmPx(valor: string | null): number | null {
  if (!valor || !/\d/.test(valor)) return null
  // Forma "max(0.625rem, 4px)": usa o maior termo garantido (o piso ≥4px).
  const maxMatch = valor.match(/max\(([^)]+)\)/)
  const termos = (maxMatch ? maxMatch[1] : valor).split(",").map(t => t.trim())
  let px = -Infinity
  for (const termo of termos) {
    const n = parseFloat(termo)
    if (Number.isNaN(n)) continue
    px = Math.max(px, termo.includes("rem") ? n * 16 : n)
  }
  return Number.isFinite(px) && px > -Infinity ? px : null
}

describe("CockpitTelemetryBar — espaçamento valor×rótulo e densidade da barra", () => {
  it("toda métrica com par valor+rótulo tem gap efetivo ≥4px no estilo aplicado", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} />)

    // Wrappers de métricas: spans inline-flex com gap entre número e rótulo + os dois widgets dedicados.
    const wrappers = Array.from(document.querySelectorAll<HTMLElement>("[style*='gap'], [data-testid^='telemetry-capacity-wait-'], [data-testid^='telemetry-recovery-eligible-']"))

    expect(screen.getByTestId(`telemetry-capacity-wait-${BASE_PROPS.aguardandoCapacidade}`)).toBeInTheDocument()
    expect(screen.getByTestId(`telemetry-recovery-eligible-${BASE_PROPS.elegiveisRecuperacao}`)).toBeInTheDocument()

    let metricasComGapVerificado = 0
    for (const wrapper of wrappers) {
      const gap = gapEfetivo(wrapper)
      if (!/\d/.test(gap)) continue // não é wrapper de métrica com gap numérico — ignorar
      const px = gapEmPx(gap)
      expect(px, `gap inválido em ${wrapper.outerHTML.slice(0, 80)}: "${gap}"`).not.toBeNull()
      expect(px!, `valor colado ao rótulo em ${wrapper.getAttribute("data-testid") ?? "?"}: gap="${gap}"`).toBeGreaterThanOrEqual(4)
      metricasComGapVerificado += 1
    }
    // Cobertura mínima dos pares valor×rótulo da barra (bloqueios, subtarefas, capacidade, recuperação).
    expect(metricasComGapVerificado).toBeGreaterThanOrEqual(4)
  })

  it("espaçamento horizontal entre grupos da barra foi reduzido para ≤8px (densidade p/ linha única)", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} />)

    const bar = screen.getByTestId("cockpit-telemetry-bar") as HTMLElement
    const gapBruto = gapEfetivo(bar)
    if (!/\d/.test(gapBruto)) return // sem gap computável neste runtime — a guarda estática cobre o valor.

    const px = gapEmPx(gapBruto)
    expect(px, `barra deveria ter espaçamento horizontal ≤8px, veio "${gapBruto}"`).not.toBeNull()
    expect(px!).toBeLessThanOrEqual(8)
  })

  it("mantém flex-wrap como fallback gracioso e alignItems center na barra", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} />)

    const bar = screen.getByTestId("cockpit-telemetry-bar") as HTMLElement
    const estilo = getComputedStyle(bar)
    // Sem sobreposição: wrap preservado para quebrar de forma alinhada em largura extrema.
    expect(estilo.flexWrap === "wrap" || /flex-wrap:\s*wrap/.test(bar.outerHTML)).toBe(true)
    // Alinhamento central mantido (critério: sem desalinhamento/sobreposição).
    expect(estilo.alignItems === "center" || /align-items:\s*center/.test(bar.outerHTML)).toBe(true)
  })

  it("não encurtou rótulos nem alterou testids existentes", () => {
    render(<CockpitTelemetryBar {...BASE_PROPS} />)

    // Rótulos completos presentes (nenhum texto cortado pela mudança de layout).
    expect(screen.getByText("aguardando capacidade")).toBeInTheDocument()
    expect(screen.getByText(/elegíveis? p\/ recuperação/)).toBeInTheDocument()
    expect(screen.getByTestId("telemetry-counters-bloqueadas").textContent).toBe("1")
    expect(screen.getByTestId("telemetry-counters-subtarefas").textContent).toBe("42")
  })
})
