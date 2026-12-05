// @vitest-environment jsdom
/**
 * manual.test.tsx — spec da tela "Manual" do Marketing Global (subtarefa 3).
 *
 * Cobre a tríade de integração da tela custom:
 *  (a) registro: `agregarRegistriesCustom` + glob de build registram
 *      `marketingglobal-manual` a partir de `projects/marketingglobal/screens/registry.ts`;
 *  (b) render: `ManualScreen` exibe o título "Manual" e os nomes das 14 telas
 *      documentadas (mesmos labels do menu em config.ts);
 *  (c) vínculo config↔registry: o grupo/ítem "manual" do marketingglobal usa
 *      screen kind=custom com componentId que resolve no registry (rota /manual).
 *
 * Padrão de setup segue `customScreens.test.tsx` da mesma pasta.
 */
import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider, clearCustomScreens, getCustomScreen } from "@biblioteca-global/ui"
import ManualScreen, {
  componentId as manualComponentId,
} from "../../../../../../projects/marketingglobal/screens/ManualScreen"
import { customScreens as marketingglobalRegistry } from "../../../../../../projects/marketingglobal/screens/registry"
import { agregarRegistriesCustom, registrarTelasCustom } from "../customScreens"
import { getProjectConfig } from "../projects"

/**
 * Labels das 14 telas documentadas no manual — idênticos aos labels de menu
 * em `projects/marketingglobal/config.ts` (fonte do menu do painel).
 * Lista fixa de propósito: se o conteúdo perder uma tela documentada, a
 * suíte falha em vez de acompanhar o vazio.
 */
const TELAS_DOCUMENTADAS = [
  "Campanhas",
  "Briefs",
  "Séries",
  "Jobs",
  "Peças",
  "Assets",
  "Canais",
  "Contas",
  "Publicações",
  "Agentes",
  "Provedores & Modelos",
  "Parâmetros & Brand Kit",
  "Orçamentos",
  "Auditoria",
] as const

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
    it("exibe o título Manual e os nomes das 14 telas documentadas", () => {
      clearCustomScreens()
      registrarTelasCustom()
      const Screen = getCustomScreen("marketingglobal-manual")
      expect(Screen).toBeDefined()

      render(
        <BibliotecaThemeProvider>
          {Screen ? <Screen /> : null}
        </BibliotecaThemeProvider>,
      )

      // Título da tela (h1 do cabeçalho — "Manual de Uso" contém "Manual").
      expect(
        screen.getByRole("heading", { level: 1, name: /manual/i }),
      ).toBeInTheDocument()

      expect(TELAS_DOCUMENTADAS).toHaveLength(14)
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
})
