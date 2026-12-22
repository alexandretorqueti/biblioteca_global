// @vitest-environment jsdom
/**
 * Testes das colunas responsivas automáticas da JsonGrid (task-p1-1336,
 * subtarefa 1): quando a largura medida do container não comporta todas as
 * colunas inteiras, as excedentes DA DIREITA são ocultadas e permanecem
 * acessíveis pelo affordance "+N colunas" (IconButton + Menu com checkbox
 * para fixar temporariamente). Sem medição (ambiente sem ResizeObserver) ou
 * com folga, o comportamento é idêntico ao anterior — zero regressão.
 *
 * Evidência de "sem barra de rolagem horizontal": em modo restrito a Table
 * usa table-layout fixed com <colgroup> de larguras explícitas; a soma das
 * larguras renderizadas (colunas visíveis + Ações) é o scrollWidth da tabela.
 * O jsdom não executa layout, então a asserção compara essa soma (<=) com a
 * largura do container publicada pelo ResizeObserver simulado (clientWidth).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import JsonGrid from "../JsonGrid"
import type { JsonRecord } from "../JsonGrid"

type ResizeCallback = (entries: Array<{ contentRect: { width: number } }>) => void

let callbacksAtivos: ResizeCallback[] = []

class ResizeObserverMock {
  private readonly callback: ResizeCallback

  constructor(callback: ResizeCallback) {
    this.callback = callback
  }

  observe() {
    callbacksAtivos.push(this.callback)
  }

  unobserve() {
    // O componente só usa disconnect(); stub por conformidade à interface.
  }

  disconnect() {
    callbacksAtivos = callbacksAtivos.filter(
      (callback) => callback !== this.callback,
    )
  }
}

const publicarLargura = (largura: number) => {
  act(() => {
    callbacksAtivos.forEach((callback) =>
      callback([{ contentRect: { width: largura } }]),
    )
  })
}

const colunas = Array.from({ length: 12 }, (_, index) => `c${index + 1}`)
const linhaEstreita: JsonRecord = Object.fromEntries(
  colunas.map((coluna) => [coluna, "x"]),
)
const linhasEstreitas: JsonRecord[] = [
  linhaEstreita,
  { ...linhaEstreita },
]

const cabecalhos = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("thead th")).map(
    (cell) => cell.textContent ?? "",
  )

const somarLargurasDoColgroup = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll<HTMLElement>("colgroup col"),
  ).reduce(
    (total, col) => total + (Number.parseInt(col.style.width || "0", 10) || 0),
    0,
  )

beforeEach(() => {
  callbacksAtivos = []
  vi.stubGlobal("ResizeObserver", ResizeObserverMock)
})

afterEach(() => {
  callbacksAtivos = []
  vi.unstubAllGlobals()
})

describe("JsonGrid — colunas responsivas (viewport estreito)", () => {
  it("oculta as colunas da direita que não cabem e mostra o affordance '+N colunas'", () => {
    const { container } = render(
      <JsonGrid data={linhasEstreitas} onEdit={() => undefined} />,
    )
    publicarLargura(340)

    const textos = cabecalhos(container)
    // Cada coluna estreita estima 88px; com 90px reservados a "Ações" sobram
    // 250px → cabem exatamente 2 colunas.
    expect(textos).toEqual(["C1", "C2", "Ações"])

    expect(
      screen.getByTestId("jsongrid-colunas-ocultas-rotulo"),
    ).toHaveTextContent("+10 colunas")
  })

  it("a tabela restrita cabe inteira no container (scrollWidth <= clientWidth)", () => {
    const { container } = render(
      <JsonGrid data={linhasEstreitas} onEdit={() => undefined} />,
    )
    publicarLargura(340)

    const colgroup = container.querySelector("colgroup")
    expect(colgroup).not.toBeNull()
    // Soma das larguras fixas (2 colunas + Ações) não ultrapassa o container.
    expect(somarLargurasDoColgroup(container)).toBeLessThanOrEqual(340)
  })

  it("todas as colunas ocultáveis seguem acessíveis pelo menu", () => {
    render(<JsonGrid data={linhasEstreitas} />)
    publicarLargura(340)

    fireEvent.click(screen.getByTestId("jsongrid-colunas-ocultas-botao"))

    // Sem coluna "Ações", cabem 3 colunas de 88px em 340px → 9 ocultáveis.
    const menu = screen.getByRole("menu")
    const itens = within(menu).getAllByRole("menuitem")
    expect(itens).toHaveLength(9)
    expect(
      within(menu).getByTestId("jsongrid-coluna-oculta-c4"),
    ).toBeInTheDocument()
    expect(
      within(menu).getByTestId("jsongrid-coluna-oculta-c12"),
    ).toBeInTheDocument()
    // Nenhuma coluna visível aparece na lista.
    expect(
      within(menu).queryByTestId("jsongrid-coluna-oculta-c1"),
    ).toBeNull()
    expect(
      within(menu).queryByTestId("jsongrid-coluna-oculta-c3"),
    ).toBeNull()
  })

  it("checkbox fixa a coluna temporariamente (e desafixa ao clicar de novo)", () => {
    const { container } = render(<JsonGrid data={linhasEstreitas} />)
    publicarLargura(340)

    fireEvent.click(screen.getByTestId("jsongrid-colunas-ocultas-botao"))
    const item = screen.getByTestId("jsongrid-coluna-oculta-c5")
    expect(within(item).getByRole("checkbox")).not.toBeChecked()

    fireEvent.click(item)
    expect(within(item).getByRole("checkbox")).toBeChecked()
    // Coluna fixada volta ao cabeçalho (th com TableSortLabel: nome acessível
    // ambíguo, então a asserção é por texto do thead).
    expect(cabecalhos(container)).toContain("C5")

    // Desafixar devolve ao estado restrito anterior.
    fireEvent.click(screen.getByTestId("jsongrid-coluna-oculta-c5"))
    expect(cabecalhos(container)).not.toContain("C5")
  })

  it("respeita columnConfig.hidden: coluna oculta por config não entra na lista", () => {
    const { container } = render(
      <JsonGrid
        data={linhasEstreitas}
        columns={{ c2: { hidden: true } }}
      />,
    )
    publicarLargura(340)

    // c2 sai do fluxo (visível ou na lista) — invisível em qualquer lugar.
    expect(cabecalhos(container)).not.toContain("C2")
    fireEvent.click(screen.getByTestId("jsongrid-colunas-ocultas-botao"))
    expect(screen.queryByTestId("jsongrid-coluna-oculta-c2")).toBeNull()

    // Sem c2 no fluxo, cabem 3 colunas de 88px em 340px: C1, C3 e C4.
    expect(cabecalhos(container)).toEqual(["C1", "C3", "C4"])
    expect(
      screen.getByTestId("jsongrid-colunas-ocultas-rotulo"),
    ).toHaveTextContent("+8 colunas")
  })

  it("respeita showJsonColumns=false: coluna JSON nunca reaparece no menu", () => {
    const linhasComJson: JsonRecord[] = [
      {
        id: 1,
        nome: "alpha",
        payload: { chave: "valor" },
        c4: "x",
        c5: "x",
        c6: "x",
      },
    ]
    render(
      <JsonGrid
        data={linhasComJson}
        columns={{ payload: { hidden: true } }}
      />,
    )
    publicarLargura(300)

    expect(screen.queryByText("Payload")).toBeNull()
    const itemPayload = screen.queryByTestId("jsongrid-coluna-oculta-payload")
    expect(itemPayload).toBeNull()
  })

  it("minVisibleColumns garante o mínimo acordado mesmo sem espaço", () => {
    const { container } = render(
      <JsonGrid data={linhasEstreitas} minVisibleColumns={3} />,
    )
    publicarLargura(200)

    const textos = cabecalhos(container)
    expect(textos).toEqual(["C1", "C2", "C3"])
    expect(
      screen.getByTestId("jsongrid-colunas-ocultas-rotulo"),
    ).toHaveTextContent("+9 colunas")
    // Larguras redistribuídas continuam cabendo no container.
    expect(somarLargurasDoColgroup(container)).toBeLessThanOrEqual(200)
  })
})

describe("JsonGrid — regressão zero em viewport larga", () => {
  it("com folga de espaço renderiza como antes: todas as colunas, sem colgroup/affordance", () => {
    const { container } = render(
      <JsonGrid data={linhasEstreitas} onEdit={() => undefined} />,
    )
    publicarLargura(2000)

    expect(cabecalhos(container)).toEqual([
      ...colunas.map((_, index) => `C${index + 1}`),
      "Ações",
    ])
    expect(container.querySelector("colgroup")).toBeNull()
    expect(screen.queryByTestId("jsongrid-colunas-ocultas")).toBeNull()
  })
})

describe("JsonGrid — ambiente sem ResizeObserver", () => {
  it("sem medição disponível nenhuma coluna é ocultada", () => {
    vi.stubGlobal("ResizeObserver", undefined)
    const { container } = render(
      <JsonGrid data={linhasEstreitas} onEdit={() => undefined} />,
    )

    expect(cabecalhos(container)).toEqual([
      ...colunas.map((_, index) => `C${index + 1}`),
      "Ações",
    ])
    expect(container.querySelector("colgroup")).toBeNull()
    expect(screen.queryByTestId("jsongrid-colunas-ocultas")).toBeNull()
  })
})
