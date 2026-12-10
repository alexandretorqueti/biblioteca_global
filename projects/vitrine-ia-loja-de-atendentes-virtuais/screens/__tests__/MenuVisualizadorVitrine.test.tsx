// @vitest-environment jsdom
/**
 * Menu da vitrine por perfil — subtarefa 6 (tarefa "Ambiente Administrativo
 * do Cliente").
 *
 * Prova os critérios:
 * - visualizador: o DOM do menu contém EXATAMENTE "Meus Dados",
 *   "Treinamento" e "WhatsApp" (prova negativa: nenhuma das 9 rotas
 *   administrativas aparece, e os grupos Vitrine/Vendas/Agentes desaparecem
 *   por ficarem vazios);
 * - admin/gerente/operador: menu idêntico ao baseline (os mesmos 9 labels,
 *   sem os itens do cliente — que já eram roleFilter ['visualizador'] desde
 *   as subtarefas 3 e 5);
 * - nada de mudança em packages/ui: o filtro `roleFilter` já existia em
 *   `GeradorSistema`/`montarGroups`; este teste REGRESSA o config do projeto.
 *
 * jsdom resolve useMediaQuery(md) como false → Drawer "temporary" fechado;
 * abrir o menu mobile é o caminho real (sem isso os itens nem entram no DOM
 * e os asserts negativos virariam falsos positivos) — padrão de
 * `MenuAdministracao.test.tsx` do projeto gestao.
 */
import { afterEach, describe, expect, it } from "vitest"
import { render, screen, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import type { ReactNode } from "react"
import GeradorSistema from "../../../../packages/ui/src/components/GeradorSistema"
import { clearCustomScreens, registerCustomScreens } from "@biblioteca-global/ui"
import type { CadastroDataSource, GeradorSistemaConfig } from "@biblioteca-global/shared"
import { config as configVitrine } from "../../config"

/** As 9 rotas administrativas do config da vitrine (enumeradas por grep). */
const LABELS_ADMIN = [
  "Planos",
  "Preços (interno)",
  "FAQ",
  "Métricas",
  "Segmentos",
  "Textos",
  "Pedidos",
  "Agentes Provisionados",
  "Integrações",
] as const

/** Os 3 itens do grupo Cliente (visíveis só ao visualizador). */
const LABELS_CLIENTE = ["Meus Dados", "Treinamento", "WhatsApp"] as const

const TODOS_LABELS: string[] = [...LABELS_ADMIN, ...LABELS_CLIENTE]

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

function registrarStubs(): void {
  registerCustomScreens({
    "vitrine-planos-produto-admin": stub("planos-produto"),
    "vitrine-cliente-meus-dados": stub("meus-dados"),
    "vitrine-cliente-treinamento": stub("treinamento"),
    "vitrine-cliente-whatsapp": stub("whatsapp"),
  })
}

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

/** Labels de menu presentes no DOM (comparação exata, sem duplicar por
 * breadcrumb: usa Set e só considera textos que são labels de menu). */
function labelsDeMenuNoDom(): string[] {
  const vistos = new Set<string>()
  for (const botao of screen.getAllByRole("button")) {
    const texto = botao.textContent?.trim() ?? ""
    if (TODOS_LABELS.includes(texto)) vistos.add(texto)
  }
  return [...vistos].sort()
}

afterEach(() => {
  clearCustomScreens()
  cleanup()
})

describe("visualizador: menu restrito ao grupo Cliente", () => {
  it("vê exatamente 'Meus Dados', 'Treinamento' e 'WhatsApp' e nenhuma rota administrativa", async () => {
    registrarStubs()
    await montarSistema(configVitrine, "visualizador")

    // Positivo: os três itens do cliente estão no menu.
    expect(await screen.findByRole("button", { name: "Meus Dados" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Treinamento" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "WhatsApp" })).toBeInTheDocument()

    // Negativa (prova forte): nenhuma das 9 administrativas aparece em lugar
    // algum do DOM (não só como botão — label ausente por completo).
    for (const label of LABELS_ADMIN) {
      expect(screen.queryByText(label), `label "${label}" não deveria existir`).toBeNull()
    }

    // Exatidão: o conjunto de labels de menu no DOM é exatamente os 3 do cliente.
    expect(labelsDeMenuNoDom()).toEqual([...LABELS_CLIENTE].sort())

    // Grupos administrativos desapareceram (grupo vazio é removido).
    expect(screen.queryByText("Vitrine")).toBeNull()
    expect(screen.queryByText("Vendas")).toBeNull()
    expect(screen.queryByText("Agentes")).toBeNull()
    // "Cliente" aparece no submenu e no breadcrumb — pelo menos um presente.
    expect(screen.getAllByText("Cliente").length).toBeGreaterThan(0)
  })
})

describe("perfis administrativos: menu idêntico ao baseline (9 rotas)", () => {
  it.each(["admin", "gerente", "operador"] as const)(
    "%s vê exatamente as 9 rotas administrativas e não vê as do cliente",
    async (perfil) => {
      registrarStubs()
      await montarSistema(configVitrine, perfil)

      // Âncora: pelo menos uma rota administrativa presente (menu aberto).
      expect(await screen.findByRole("button", { name: "Planos" })).toBeInTheDocument()

      expect(labelsDeMenuNoDom()).toEqual([...LABELS_ADMIN].sort())
      for (const label of LABELS_CLIENTE) {
        expect(screen.queryByText(label), `label "${label}" não deveria existir`).toBeNull()
      }
    },
  )
})

describe("contrato do config (fonte da prova, sem depender de renderização)", () => {
  it("todas as 9 rotas administrativas declaram roleFilter administrativo", () => {
    const itens = configVitrine.groups.flatMap((g) => g.items)
    for (const id of [
      "planos",
      "planos_produto",
      "itens_faq",
      "metricas_destaque",
      "segmentos",
      "textos_vitrine",
      "pedidos",
      "agentes_provisionados",
      "integracoes_externas",
    ]) {
      const item = itens.find((i) => i.id === id)
      expect(item, `item ${id} deve existir`).toBeDefined()
      expect(item?.roleFilter, `item ${id} deve ter roleFilter`).toEqual([
        "admin",
        "gerente",
        "operador",
      ])
    }
  })

  it("itens do cliente mantêm roleFilter ['visualizador'] (não regressar)", () => {
    const itens = configVitrine.groups.flatMap((g) => g.items)
    for (const id of ["meus-dados", "treinamento", "whatsapp"]) {
      expect(itens.find((i) => i.id === id)?.roleFilter).toEqual(["visualizador"])
    }
  })
})
