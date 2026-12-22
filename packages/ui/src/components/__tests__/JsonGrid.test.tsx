// @vitest-environment jsdom
/**
 * Testes do JsonGrid — foco na ocultação de colunas JSON
 * (decisão do Alexandre 2026-08-15: campos JSON não aparecem na grid)
 * e no truncamento anti-overflow das células longas (task-p1-1336,
 * subtarefa 4): texto longo é cortado com ellipsis + Tooltip.
 */
import { describe, expect, it } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import JsonGrid from "../JsonGrid"

const linhas = [
  {
    id: 1,
    nome: "Projeto A",
    config: { tema: "escuro", icone: "box" },
    tags: ["ui", "web"],
  },
  {
    id: 2,
    nome: "Projeto B",
    config: { tema: "claro" },
    tags: [],
  },
]

describe("JsonGrid — colunas JSON", () => {
  it("oculta colunas JSON (objeto/array) por padrão", () => {
    render(<JsonGrid data={linhas} />)
    expect(screen.getByText("Projeto A")).toBeInTheDocument()
    expect(screen.getByText("Projeto B")).toBeInTheDocument()
    expect(screen.queryByText("Config")).not.toBeInTheDocument()
    expect(screen.queryByText("Tags")).not.toBeInTheDocument()
    expect(screen.queryByText(/tema/i)).not.toBeInTheDocument()
  })

  it("mantém colunas com config type: \"json\" ocultas mesmo com showJsonColumns=false", () => {
    render(
      <JsonGrid
        data={linhas}
        columns={{ config: { type: "json" } }}
      />,
    )
    expect(screen.queryByText("Config")).not.toBeInTheDocument()
  })

  it("showJsonColumns=true exibe as colunas JSON", () => {
    render(<JsonGrid data={linhas} showJsonColumns />)
    expect(screen.getByText("Config")).toBeInTheDocument()
    expect(screen.getByText("Tags")).toBeInTheDocument()
    expect(screen.getByText(/tema.*escuro/)).toBeInTheDocument()
  })

  it("coluna com valor null não é tratada como JSON", () => {
    render(
      <JsonGrid
        data={[{ id: 1, nome: "Sem config", config: null }]}
      />,
    )
    expect(screen.getByText("Sem config")).toBeInTheDocument()
    // null/undefined → célula vazia (sem o rótulo "Nulo").
    expect(screen.queryByText("Nulo")).not.toBeInTheDocument()
  })
})

describe("JsonGrid — truncamento anti-overflow de células longas", () => {
  const textoLongo = (
    "Descrição longa que ultrapassaria a largura da coluna e forçaria " +
    "barra de rolagem horizontal se não fosse truncada."
  )

  it("célula type text longa trunca com ellipsis e mostra Tooltip no hover", async () => {
    const user = userEvent.setup()
    render(
      <JsonGrid
        data={[{ id: 1, descricao: textoLongo }]}
        columns={{ descricao: { type: "text" } }}
      />,
    )

    const celulaTruncavel = screen.getByText(textoLongo)
    // O próprio wrapper aplica o trio anti-overflow (whiteSpace nowrap é
    // herdado pelo span do texto; o teste valida no elemento que o MUI estiliza).
    expect(celulaTruncavel).toHaveStyle({
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
    })

    await user.hover(celulaTruncavel)
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveTextContent(textoLongo)
    })
  })

  it("valor curto mantém o mesmo visual (sem tooltip) — zero regressão", async () => {
    const user = userEvent.setup()
    render(<JsonGrid data={[{ id: 1, nome: "Curta" }]} />)

    const celula = screen.getByText("Curta")
    await user.hover(celula)
    // Deixa um eventual tooltip assentar; nenhum deve existir.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole("tooltip")).toBeNull()
  })
})
