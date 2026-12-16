// @vitest-environment jsdom
/**
 * manual.test.tsx — spec da tela "Manual" do Marketing Global (subtarefa 3).
 *
 * Cobre a tríade de integração da tela custom:
 *  (a) registro: `agregarRegistriesCustom` + glob de build registram
 *      `marketingglobal-manual` a partir de `projects/marketingglobal/screens/registry.ts`;
 *  (b) render: `ManualScreen` exibe o título "Manual" e os nomes das telas
 *      documentadas na aba "Telas" (mesmos labels do menu em config.ts);
 *  (c) vínculo config↔registry: o grupo/ítem "manual" do marketingglobal usa
 *      screen kind=custom com componentId que resolve no registry (rota /manual);
 *  (d) aba "Fluxo de campanha": alternância entre abas, render dos títulos das
 *      etapas e âncoras do índice do fluxo.
 *
 * A consistência conteúdo↔config.ts (ids/labels/paths, grupos sem tela, paths
 * citados pelo fluxo) é validada em
 * `projects/marketingglobal/screens/__tests__/manual-conteudo.spec.ts`.
 *
 * Padrão de setup segue `customScreens.test.tsx` da mesma pasta.
 */
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider, clearCustomScreens, getCustomScreen } from "@biblioteca-global/ui"
import ManualScreen, {
  componentId as manualComponentId,
} from "../../../../../../projects/marketingglobal/screens/ManualScreen"
import {
  MANUAL_FLUXO_CAMPANHA,
  MANUAL_TELAS,
} from "../../../../../../projects/marketingglobal/screens/manual-conteudo"
import { customScreens as marketingglobalRegistry } from "../../../../../../projects/marketingglobal/screens/registry"
import { agregarRegistriesCustom, registrarTelasCustom } from "../customScreens"
import { getProjectConfig } from "../projects"

/**
 * Labels das telas documentadas no manual (aba "Telas") — idênticos aos
 * labels de menu em `projects/marketingglobal/config.ts` (fonte do menu do
 * painel), incluindo as telas de operação do fluxo (Dashboard, Kanban,
 * Aprovação e Agenda).
 * Lista fixa de propósito: se o conteúdo perder uma tela documentada, a
 * suíte falha em vez de acompanhar o vazio; o conjunto também é comparado
 * com `MANUAL_TELAS` para pegar divergências nos dois sentidos.
 */
const TELAS_DOCUMENTADAS = [
  "Dashboard",
  "Campanhas",
  "Briefs",
  "Solicitação",
  "Séries",
  "Kanban",
  "Jobs",
  "Peças",
  "Aprovação",
  "Assets",
  "Canais",
  "Contas",
  "Publicações",
  "Agenda",
  "Agentes",
  "Provedores & Modelos",
  "Parâmetros & Brand Kit",
  "Orçamentos",
  "Auditoria",
] as const

/** Renderiza a tela custom registrada (mesmo caminho do shell do painel). */
function renderManual() {
  clearCustomScreens()
  registrarTelasCustom()
  const Screen = getCustomScreen("marketingglobal-manual")
  expect(Screen).toBeDefined()
  render(
    <BibliotecaThemeProvider>
      {Screen ? <Screen /> : null}
    </BibliotecaThemeProvider>,
  )
}

/** Troca para a aba "Fluxo de campanha". */
function abrirAbaFluxo() {
  fireEvent.click(screen.getByRole("tab", { name: "Fluxo de campanha" }))
}

describe("tela Manual do marketingglobal", () => {
  describe("(a) registro via agregarRegistriesCustom/glob", () => {
    it("exporta componentId marketingglobal-manual no módulo da tela", () => {
      expect(manualComponentId).toBe("marketingglobal-manual")
      expect(marketingglobalRegistry[manualComponentId]).toBe(ManualScreen)
    })

    it("agregarRegistriesCustom agrega o registry do marketingglobal", () => {
      const agregado = agregarRegistriesCustom({
        "../../../../../projects/marketingglobal/screens/registry.ts": {
          customScreens: marketingglobalRegistry,
        },
      })
      expect(agregado["marketingglobal-manual"]).toBe(ManualScreen)
    })

    it("glob de build (registrarTelasCustom) registra marketingglobal-manual", () => {
      clearCustomScreens()
      registrarTelasCustom()
      expect(getCustomScreen("marketingglobal-manual")).toBe(ManualScreen)
    })
  })

  describe("(b) render do conteúdo do manual", () => {
    it("exibe o título Manual e os nomes das telas documentadas", () => {
      renderManual()

      // Título da tela (h1 do cabeçalho — "Manual de Uso" contém "Manual").
      expect(
        screen.getByRole("heading", { level: 1, name: /manual/i }),
      ).toBeInTheDocument()

      // A lista fixa e o conteúdo (MANUAL_TELAS) descrevem o mesmo conjunto.
      expect([...TELAS_DOCUMENTADAS].sort()).toEqual(
        MANUAL_TELAS.map((tela) => tela.label).sort(),
      )

      for (const label of TELAS_DOCUMENTADAS) {
        // Cada tela documentada tem uma seção com heading h2 de mesmo label.
        expect(
          screen.getByRole("heading", { level: 2, name: label }),
          `tela documentada ausente do render: ${label}`,
        ).toBeInTheDocument()
      }
    })
  })

  describe("(c) vínculo config↔componentId", () => {
    it("config do marketingglobal declara o grupo/ítem manual como tela custom", () => {
      const config = getProjectConfig("marketingglobal")
      expect(config).toBeDefined()

      const grupo = config?.groups.find((g) => g.id === "manual")
      expect(grupo, "grupo de menu 'manual' ausente no config").toBeDefined()
      expect(grupo?.label).toBe("Manual")

      const item = grupo?.items.find((i) => i.id === "manual")
      expect(item, "ítem de menu 'manual' ausente no config").toBeDefined()
      expect(item?.label).toBe("Manual")
      // Rota do painel: /manual (critério de aceitação da entrega).
      expect(item?.path).toBe("manual")
      expect(item?.screen.kind).toBe("custom")

      if (item?.screen.kind !== "custom") {
        throw new Error("tela manual deveria ser kind=custom")
      }
      expect(item.screen.componentId).toBe("marketingglobal-manual")

      // O componentId declarado no config resolve no registry agregado.
      clearCustomScreens()
      registrarTelasCustom()
      expect(getCustomScreen(item.screen.componentId)).toBe(ManualScreen)
    })
  })

  describe("(d) aba 'Fluxo de campanha'", () => {
    it("alterna entre as abas Telas e Fluxo de campanha", () => {
      renderManual()

      // Aba padrão: "Telas" — conteúdo do manual visível, fluxo ausente.
      expect(screen.getByRole("tab", { name: "Telas" })).toHaveAttribute(
        "aria-selected",
        "true",
      )
      expect(
        screen.getByRole("heading", { level: 2, name: "Auditoria" }),
      ).toBeInTheDocument()
      expect(
        screen.queryByRole("heading", { level: 2, name: /colocar uma campanha no ar/i }),
      ).not.toBeInTheDocument()

      // Aba "Fluxo de campanha": conteúdo do fluxo visível, telas ausentes.
      abrirAbaFluxo()
      expect(
        screen.getByRole("tab", { name: "Fluxo de campanha" }),
      ).toHaveAttribute("aria-selected", "true")
      expect(
        screen.getByRole("heading", { level: 2, name: /colocar uma campanha no ar/i }),
      ).toBeInTheDocument()
      expect(
        screen.queryByRole("heading", { level: 2, name: "Auditoria" }),
      ).not.toBeInTheDocument()

      // Voltar para "Telas" restaura o conteúdo das telas documentadas.
      fireEvent.click(screen.getByRole("tab", { name: "Telas" }))
      expect(
        screen.getByRole("heading", { level: 2, name: "Auditoria" }),
      ).toBeInTheDocument()
      expect(
        screen.queryByRole("heading", { level: 2, name: /colocar uma campanha no ar/i }),
      ).not.toBeInTheDocument()
    })

    it("renderiza os títulos de todas as etapas do fluxo", () => {
      renderManual()
      abrirAbaFluxo()

      expect(MANUAL_FLUXO_CAMPANHA.length).toBeGreaterThan(0)
      for (const etapa of MANUAL_FLUXO_CAMPANHA) {
        // Cada etapa tem um cartão com heading h2 de mesmo título.
        expect(
          screen.getByRole("heading", { level: 2, name: etapa.titulo }),
          `etapa do fluxo ausente do render: ${etapa.titulo}`,
        ).toBeInTheDocument()
      }
    })

    it("índice do fluxo lista as etapas e navega pelas âncoras", () => {
      // jsdom não implementa scrollIntoView; o índice a chama ao clicar.
      Element.prototype.scrollIntoView = vi.fn()
      renderManual()
      abrirAbaFluxo()

      const botoesDoIndice = screen.getAllByRole("button")
      expect(botoesDoIndice).toHaveLength(MANUAL_FLUXO_CAMPANHA.length)

      MANUAL_FLUXO_CAMPANHA.forEach((etapa, indice) => {
        const botao = botoesDoIndice[indice]
        if (!botao) {
          throw new Error(`índice sem botão para a etapa ${indice + 1}: ${etapa.titulo}`)
        }
        expect(
          botao.textContent,
          `índice não lista a etapa ${indice + 1}: ${etapa.titulo}`,
        ).toContain(etapa.titulo)

        const anchor = `manual-etapa-${etapa.id}`
        const alvo = document.getElementById(anchor)
        expect(alvo, `âncora da etapa ausente no DOM: ${anchor}`).not.toBeNull()

        fireEvent.click(botao)
        expect(
          Element.prototype.scrollIntoView,
          `clique no índice não navegou até a âncora ${anchor}`,
        ).toHaveBeenCalledTimes(indice + 1)
      })
    })
  })
})
