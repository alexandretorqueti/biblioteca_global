// @vitest-environment jsdom
/**
 * Menu de Administração — roleFilter + entry-point do master
 * (macro #10, subtarefa 2).
 *
 * Prova os critérios:
 * - as telas "Organizações"/"Colaboradores" aparecem para perfil admin e NÃO
 *   aparecem para gerente/operador/visualizador (roleFilter ['admin'] no
 *   config do projeto — antes Colaboradores era visível para gerente);
 * - o entry-point do master existe em projects/biblioteca-global/config.ts
 *   apontando para o componentId do projeto gestao (resolução CROSS-PROJETO:
 *   o registry agrega projects/<slug>/screens/registry.ts sem fronteira) e o
 *   componentId declarativo resolve via registry canônico (sem string solta:
 *   a chave testada é o `componentId` exportado pelo próprio arquivo de tela).
 */
import { afterEach, describe, expect, it } from "vitest"
import { render, screen, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import type { ReactNode } from "react"
import GeradorSistema from "../../../../packages/ui/src/components/GeradorSistema"
import {
  clearCustomScreens,
  registerCustomScreens,
  getCustomScreen,
} from "@biblioteca-global/ui"
import type { CadastroDataSource, GeradorSistemaConfig } from "@biblioteca-global/shared"
import { config as configGestao } from "../../config"
import { config as configMaster } from "../../../biblioteca-global/config"
import { customScreens as registryGestao } from "../registry"

const ORGANIZACOES_ID = "gestao-de-tarefas-global-organizacoes"
const COLABORADORES_ID = "gestao-de-tarefas-global-colaboradores"

function dataSourceFake(): CadastroDataSource<Record<string, unknown>> {
  return {
    list: async () => [],
    create: async (values) => ({ id: 1, ...values }),
    update: async (row, values) => ({ ...row, ...values }),
    remove: async () => undefined,
    getRowId: (row) => Number(row.id),
  }
}

function stub(rotulo: string): () => ReactNode {
  const Stub = (): ReactNode => <div>{`tela: ${rotulo}`}</div>
  return Stub
}

// jsdom resolve useMediaQuery(md) como false → Drawer "temporary" fechado.
// Abrir o menu mobile é o caminho real do usuário; sem isso os itens nem
// entram no DOM e os asserts negativos virariam falsos positivos.
async function montarSistema(
  config: GeradorSistemaConfig,
  perfil: "admin" | "gerente" | "operador" | "visualizador",
): Promise<void> {
  render(
    <GeradorSistema
      config={config}
      perfil={perfil}
      runtime={{ getDataSource: () => dataSourceFake() }}
    />,
  )
  await userEvent.click(screen.getByRole("button", { name: "Abrir menu" }))
}

afterEach(() => {
  clearCustomScreens()
  cleanup()
})

describe("roleFilter do grupo Administração (config gestao-de-tarefas-global)", () => {
  it("admin vê Organizações e Colaboradores", async () => {
    registerCustomScreens({
      "gestao-de-tarefas-global-dashboard": stub("dashboard"),
      "gestao-de-tarefas-global-visoes": stub("visoes"),
      "gestao-de-tarefas-global-tarefa-fluxo": stub("fluxo"),
      [ORGANIZACOES_ID]: stub("organizacoes"),
      [COLABORADORES_ID]: stub("colaboradores"),
    })
    await montarSistema(configGestao, "admin")
    expect(await screen.findByRole("button", { name: /Organizações/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Colaboradores/ })).toBeInTheDocument()
  })

  it("gerente NÃO vê Colaboradores (endpoints são admin-only) nem Organizações", async () => {
    await montarSistema(configGestao, "gerente")
    await screen.findByRole("button", { name: "Áreas" })
    expect(screen.queryByRole("button", { name: /Colaboradores/ })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Organizações/ })).not.toBeInTheDocument()
  })

  it.each(["operador", "visualizador"] as const)(
    "%s não vê nenhuma tela de administração",
    async (perfil) => {
      await montarSistema(configGestao, perfil)
      await screen.findByRole("button", { name: "Áreas" })
      expect(screen.queryByRole("button", { name: /Colaboradores/ })).not.toBeInTheDocument()
      expect(screen.queryByRole("button", { name: /Organizações/ })).not.toBeInTheDocument()
    },
  )
})

describe("entry-point do master (config biblioteca-global)", () => {
  it("declara o componentId do projeto gestao com roleFilter admin", () => {
    const item = configMaster.groups
      .flatMap((g) => g.items)
      .find((i) => i.screen?.kind === "custom" && i.screen.componentId === ORGANIZACOES_ID)
    expect(item, "menu master deve apontar para a tela de organizações").toBeDefined()
    expect(item?.roleFilter).toEqual(["admin"])
    // Fonte única: a chave do registry É o export componentId da tela.
    expect(registryGestao[ORGANIZACOES_ID]).toBeDefined()
    expect(registryGestao[COLABORADORES_ID]).toBeDefined()
  })

  it("renderiza a tela gestao dentro da sessão master (resolução cross-projeto)", async () => {
    registerCustomScreens({
      "biblioteca-global-usuarios-gerais": stub("usuarios"),
      "biblioteca-global-logs-login": stub("logs"),
      "biblioteca-global-canais-whatsapp": stub("canais"),
      [ORGANIZACOES_ID]: stub("organizacoes-master"),
    })
    await montarSistema(configMaster, "admin")
    await userEvent.click(
      await screen.findByRole("button", { name: /Organizações \(Tarefas\)/ }),
    )
    expect(await screen.findByText("tela: organizacoes-master")).toBeInTheDocument()
    expect(getCustomScreen(ORGANIZACOES_ID)).toBeDefined()
  })

  it("sessão master de perfil gerente não vê o entry", async () => {
    await montarSistema(configMaster, "gerente")
    await screen.findByRole("button", { name: "Projetos" })
    expect(
      screen.queryByRole("button", { name: /Organizações \(Tarefas\)/ }),
    ).not.toBeInTheDocument()
  })
})
