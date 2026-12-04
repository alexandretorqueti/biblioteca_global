// @vitest-environment jsdom
/**
 * Wiring overrides.gridColumns → Cadastro → JsonGrid (subtask 1774):
 * a config do projeto declara o badge na tela cadastro e a grid renderiza o
 * Chip com cor, tooltip e link `bg:navigate` sem código adicional na tela.
 */
import { describe, expect, it, vi } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"
import { ThemeProvider, createTheme } from "@mui/material/styles"
import GeradorSistema from "../GeradorSistema"
import type { CadastroDataSource } from "@biblioteca-global/shared"

const config: GeradorSistemaConfig = {
  app: { name: "Sistema Demo", logo: "dashboard" },
  groups: [
    {
      id: "operacao",
      label: "Operação",
      items: [
        {
          id: "projetos",
          label: "Projetos",
          path: "projetos",
          screen: {
            kind: "cadastro",
            resource: "projetos_captados",
            title: "Projetos",
            fields: [
              { name: "nome", label: "Nome", type: "text" },
              { name: "setupStatus", label: "Situação do setup", type: "text", gridVisible: true, insertable: false, editable: false },
              { name: "setupError", label: "Motivo do setup", type: "text", gridVisible: false, insertable: false, editable: false },
            ],
            overrides: {
              columnLabels: { setupStatus: "Situação do setup" },
              gridColumns: {
                setupStatus: {
                  type: "badge",
                  colors: { blocked: "error", verified: "success" },
                  tooltipFrom: "setupError",
                  link: {
                    path: "mapa-agentes",
                    idFrom: "setupEvidence.blocked.tarefaId",
                    label: "Ver tarefa no mapa",
                  },
                },
              },
            },
          },
        },
      ],
    },
  ],
}

function dataSourceFake(): CadastroDataSource<Record<string, unknown>> {
  return {
    list: async () => [
      {
        id: 1,
        nome: "marketingglobal",
        setupStatus: "blocked",
        setupError: "Bloqueio em aberto na missão de setup",
        setupEvidence: { blocked: { tarefaId: 1181 } },
      },
    ],
    create: async (values) => ({ id: 2, ...values }),
    update: async (row, values) => ({ ...row, ...values }),
    remove: async () => undefined,
    getRowId: (row) => Number(row.id),
  }
}

describe("GeradorSistema — overrides.gridColumns na tela cadastro", () => {
  it("badge blocked renderiza via config (chip error + link bg:navigate com tarefaId)", async () => {
    const oyente = vi.fn()
    window.addEventListener("bg:navigate", oyente)
    try {
      const { container } = render(
        <ThemeProvider theme={createTheme()}>
          <GeradorSistema
            config={config}
            runtime={{ getDataSource: () => dataSourceFake() }}
          />
        </ThemeProvider>,
      )

      await screen.findByText("marketingglobal")
      const chip = await screen.findByText("blocked")
      expect(chip.closest(".MuiChip-colorError")).not.toBeNull()

      fireEvent.click(screen.getByLabelText("Ver tarefa no mapa"))
      expect(oyente).toHaveBeenCalledTimes(1)
      const event = oyente.mock.calls[0]?.[0] as CustomEvent
      expect(event.detail).toEqual({ path: "mapa-agentes", tarefaId: "1181" })
      expect(container).toBeInTheDocument()
    } finally {
      window.removeEventListener("bg:navigate", oyente)
    }
  })

  it("config sem gridColumns não altera a renderização (retrocompatível)", async () => {
    const configSemOverride: GeradorSistemaConfig = JSON.parse(
      JSON.stringify(config),
    )
    const item = configSemOverride.groups[0]?.items[0]
    if (item && item.screen.kind === "cadastro") {
      delete (item.screen.overrides as { gridColumns?: unknown }).gridColumns
    }
    const { container } = render(
      <ThemeProvider theme={createTheme()}>
        <GeradorSistema
          config={configSemOverride}
          runtime={{ getDataSource: () => dataSourceFake() }}
        />
      </ThemeProvider>,
    )
    await screen.findByText("marketingglobal")
    // setupStatus continua na grid (gridVisible true por omissão), mas como
    // texto puro — nenhum Chip é criado pela ausência do badge.
    expect(screen.getByText("blocked")).toBeInTheDocument()
    expect(container.querySelector(".MuiChip-root")).toBeNull()
    expect(screen.queryByLabelText("Ver tarefa no mapa")).toBeNull()
  })
})
