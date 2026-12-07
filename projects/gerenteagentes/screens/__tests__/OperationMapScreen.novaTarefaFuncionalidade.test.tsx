// @vitest-environment jsdom
/**
 * Tarefa 1218 (subtarefa 2) — campo "Funcionalidades" no diálogo "Nova tarefa"
 * do Mapa de agentes.
 *
 * Cobre os critérios de aceite:
 * 1. Selecionar projeto no diálogo carrega GET /gerenteagentes/funcionalidades
 *    com managedProjectId e popula o select (data-testid input-funcionalidade);
 * 2. Trocar o projeto reseta a seleção e recarrega as opções;
 * 3. Criar tarefa com funcionalidade selecionada envia funcionalidadeId (number)
 *    no body do POST /gerenteagentes/tarefas; sem seleção não envia o campo;
 * 4. Erro/403 na carga das funcionalidades degrada para lista vazia sem
 *    impedir o envio do formulário;
 * 5. TarefaForm sem a prop funcionalidades não renderiza o campo (comportamento
 *    da NovaTarefaScreen preservado).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"
import TarefaForm from "../TarefaForm"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

/** RealtimeClient fake: absorve conexões sem efeitos colaterais. */
vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    connect(): void { /* no-op */ }
    close(): void { /* no-op */ }
  },
}))

let mockIsWideScreen = true
vi.mock("@mui/material", async () => {
  const actual = await vi.importActual("@mui/material")
  return { ...actual, useMediaQuery: () => mockIsWideScreen }
})

interface Chamada {
  method: string
  path: string
  options?: { query?: Record<string, unknown>; body?: unknown }
}

interface FuncionalidadeFake { id: number; nome: string; slug: string; status: string }

interface BundleOps {
  projetos: Array<{ id: number; nome: string }>
  funcionalidadesPorProjeto: Record<string, FuncionalidadeFake[]>
  /** Se definido, o GET /gerenteagentes/funcionalidades rejeita com este erro. */
  funcionalidadesErro?: string
  chamadas: Chamada[]
}

/** Bundle fake: rotas mínimas do mapa + GET funcionalidades por projeto. */
function bundleFalso(opts: BundleOps) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string, options?: Chamada["options"]) => {
        opts.chamadas.push({ method, path, options })
        if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
          if (opts.funcionalidadesErro) throw new Error(opts.funcionalidadesErro)
          const projetoId = String(options?.query?.managedProjectId ?? "")
          return opts.funcionalidadesPorProjeto[projetoId] ?? []
        }
        if (method === "POST" && path === "/gerenteagentes/tarefas") return null
        if (path === "/gerenteagentes/tarefas-com-status") return []
        if (path === "/gerenteagentes/projetos_captados") return { items: opts.projetos }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") {
          return { canStart: true, reasons: [], pendingRequests: 0 }
        }
        if (path === "/gerenteagentes/timezone") return { timezone: "UTC", persistido: false }
        if (path === "/gerenteagentes/operational-feed") return { items: [] }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: `Detalhe de ${path}` }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        return {}
      },
    },
  }
}

function renderScreen() {
  return render(
    <BibliotecaThemeProvider>
      <OperationMapScreen />
    </BibliotecaThemeProvider>,
  )
}

/** Localiza o `div role=combobox` do select MUI (mesma técnica dos testes existentes). */
function comboboxDoCampo(testId: string): HTMLElement {
  const input = screen.getByTestId(testId)
  const combobox = input.previousElementSibling as HTMLElement | null
  if (!combobox) throw new Error("combobox do campo não encontrado: " + testId)
  return combobox
}

/** Seleciona uma opção de um select MUI pela data-value do MenuItem. */
async function selecionarOpcao(user: ReturnType<typeof userEvent.setup>, testId: string, valor: string) {
  await user.click(comboboxDoCampo(testId))
  const opcao = await waitFor(() => {
    const found = screen.queryAllByRole("option").find(o => o.getAttribute("data-value") === valor)
    if (!found) throw new Error(`opção ${valor} não encontrada em ${testId}`)
    return found
  })
  await user.click(opcao)
  if (screen.queryByRole("listbox")) await user.keyboard("{Escape}")
}

/** Abre o diálogo "Nova tarefa". */
async function abrirDialogo(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Nova tarefa" }))
  await screen.findByText("Nova tarefa", { selector: ".MuiDialogTitle-root" })
}

/** Envia o formulário tolerando o popover em animação sobre o botão. */
async function clicarEnviar(user: ReturnType<typeof userEvent.setup>) {
  const btn = screen.getByTestId("btn-enviar")
  if (getComputedStyle(btn).pointerEvents === "none") {
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    return
  }
  await user.click(btn)
}

function chamadasFuncionalidades(opts: BundleOps) {
  // Tarefa 1221: exclui a chamada de freshness do próprio mapa (query:{} sem
  // managedProjectId), que não faz parte do fluxo do diálogo Nova tarefa.
  return opts.chamadas.filter(c =>
    c.method === "GET" && c.path === "/gerenteagentes/funcionalidades" &&
    !(c.options?.query && c.options.query.managedProjectId === undefined),
  )
}

function bodyDoPostTarefas(opts: BundleOps): Record<string, unknown> | undefined {
  return opts.chamadas.find(c => c.method === "POST" && c.path === "/gerenteagentes/tarefas")?.options?.body as Record<string, unknown> | undefined
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  delete globalThis.__bundleMapa
  mockIsWideScreen = true
})

describe("OperationMapScreen — campo Funcionalidades no diálogo Nova tarefa", () => {
  it("selecionar projeto carrega as funcionalidades do projeto e o POST envia funcionalidadeId numérico", async () => {
    const ops: BundleOps = {
      projetos: [{ id: 1, nome: "Projeto X" }],
      funcionalidadesPorProjeto: {
        "1": [{ id: 11, nome: "Relatório mensal", slug: "relatorio-mensal", status: "em_andamento" }],
      },
      chamadas: [],
    }
    globalThis.__bundleMapa = bundleFalso(ops)
    const user = userEvent.setup()
    renderScreen()

    await abrirDialogo(user)

    // O campo existe (prop definida) e nasce desabilitado — sem projeto selecionado.
    const campoFunc = screen.getByTestId("input-funcionalidade")
    expect(campoFunc).toBeDisabled()

    await selecionarOpcao(user, "input-projeto-id", "1")

    // GET funcionalidades com managedProjectId do projeto selecionado.
    await waitFor(() => {
      const chamadas = chamadasFuncionalidades(ops)
      expect(chamadas.length).toBeGreaterThanOrEqual(1)
      expect(chamadas[0].options?.query).toMatchObject({ managedProjectId: 1 })
    })

    // Campo habilitado e opções populadas no formato "nome (slug)".
    await waitFor(() => {
      expect(screen.getByTestId("input-funcionalidade")).toBeEnabled()
    })
    await user.click(comboboxDoCampo("input-funcionalidade"))
    expect(await screen.findByText("Relatório mensal (relatorio-mensal)", { selector: ".MuiMenuItem-root" })).toBeInTheDocument()
    await user.click(screen.getByText("Relatório mensal (relatorio-mensal)", { selector: ".MuiMenuItem-root" }))
    if (screen.queryByRole("listbox")) await user.keyboard("{Escape}")

    await user.type(screen.getByTestId("input-titulo"), "Tarefa com funcionalidade")
    await clicarEnviar(user)

    // Diálogo fecha e o POST traz funcionalidadeId como number.
    await waitFor(() => {
      expect(screen.queryByText("Nova tarefa", { selector: ".MuiDialogTitle-root" })).not.toBeInTheDocument()
    }, { timeout: 5000 })
    const body = bodyDoPostTarefas(ops)
    expect(body?.funcionalidadeId).toBe(11)
    expect(typeof body?.funcionalidadeId).toBe("number")
  })

  it("trocar o projeto reseta a seleção e recarrega as opções; envio sem seleção não envia funcionalidadeId", async () => {
    const ops: BundleOps = {
      projetos: [{ id: 1, nome: "Projeto X" }, { id: 2, nome: "Projeto Y" }],
      funcionalidadesPorProjeto: {
        "1": [{ id: 11, nome: "Relatório mensal", slug: "relatorio-mensal", status: "em_andamento" }],
        "2": [{ id: 22, nome: "Painel novo", slug: "painel-novo", status: "em_andamento" }],
      },
      chamadas: [],
    }
    globalThis.__bundleMapa = bundleFalso(ops)
    const user = userEvent.setup()
    renderScreen()

    await abrirDialogo(user)
    await selecionarOpcao(user, "input-projeto-id", "1")
    await waitFor(() => {
      expect(chamadasFuncionalidades(ops).length).toBeGreaterThanOrEqual(1)
    })

    // Seleciona a funcionalidade do projeto 1.
    await selecionarOpcao(user, "input-funcionalidade", "11")
    expect(comboboxDoCampo("input-funcionalidade")).toHaveTextContent("Relatório mensal (relatorio-mensal)")

    // Troca para o projeto 2: a seleção volta para "— Sem funcionalidade —"
    // e as opções passam a ser as do novo projeto.
    await selecionarOpcao(user, "input-projeto-id", "2")
    await waitFor(() => {
      const chamadas = chamadasFuncionalidades(ops)
      expect(chamadas.length).toBeGreaterThanOrEqual(2)
      expect(chamadas[1].options?.query).toMatchObject({ managedProjectId: 2 })
    })
    await waitFor(() => {
      expect(comboboxDoCampo("input-funcionalidade")).toHaveTextContent("— Sem funcionalidade —")
    })
    await user.click(comboboxDoCampo("input-funcionalidade"))
    expect(await screen.findByText("Painel novo (painel-novo)", { selector: ".MuiMenuItem-root" })).toBeInTheDocument()
    expect(screen.queryByText("Relatório mensal (relatorio-mensal)", { selector: ".MuiMenuItem-root" })).not.toBeInTheDocument()
    await user.keyboard("{Escape}")

    // Envia sem selecionar funcionalidade: o body não traz o campo.
    await user.type(screen.getByTestId("input-titulo"), "Tarefa sem funcionalidade")
    await clicarEnviar(user)
    await waitFor(() => {
      expect(screen.queryByText("Nova tarefa", { selector: ".MuiDialogTitle-root" })).not.toBeInTheDocument()
    }, { timeout: 5000 })
    const body = bodyDoPostTarefas(ops)
    expect(body?.funcionalidadeId).toBeUndefined()
  })

  it("erro/403 na carga das funcionalidades degrada para lista vazia sem bloquear a criação", async () => {
    const ops: BundleOps = {
      projetos: [{ id: 1, nome: "Projeto X" }],
      funcionalidadesPorProjeto: {},
      funcionalidadesErro: "Forbidden resource",
      chamadas: [],
    }
    globalThis.__bundleMapa = bundleFalso(ops)
    const user = userEvent.setup()
    renderScreen()

    await abrirDialogo(user)
    await selecionarOpcao(user, "input-projeto-id", "1")

    // A chamada foi feita (e falhou); o campo continua renderizado, só com a opção vazia.
    await waitFor(() => {
      expect(chamadasFuncionalidades(ops).length).toBeGreaterThanOrEqual(1)
    })
    expect(screen.getByTestId("input-funcionalidade")).toBeInTheDocument()
    await user.click(comboboxDoCampo("input-funcionalidade"))
    const opcoes = await screen.findAllByRole("option")
    expect(opcoes).toHaveLength(1)
    expect(opcoes[0]).toHaveTextContent("— Sem funcionalidade —")
    await user.keyboard("{Escape}")

    // A criação prossegue normalmente.
    await user.type(screen.getByTestId("input-titulo"), "Tarefa apesar do 403")
    await clicarEnviar(user)
    await waitFor(() => {
      expect(screen.queryByText("Nova tarefa", { selector: ".MuiDialogTitle-root" })).not.toBeInTheDocument()
    }, { timeout: 5000 })
    expect(bodyDoPostTarefas(ops)).toBeDefined()
  })
})

describe("TarefaForm — prop opcional funcionalidades", () => {
  it("sem a prop funcionalidades o campo não é renderizado (comportamento da NovaTarefaScreen preservado)", () => {
    render(
      <BibliotecaThemeProvider>
        <TarefaForm projetos={[{ id: 1, nome: "Projeto X" }]} onSubmit={vi.fn()} />
      </BibliotecaThemeProvider>,
    )
    expect(screen.queryByTestId("input-funcionalidade")).not.toBeInTheDocument()
  })

  it("com a prop definida (array vazio) renderiza o campo desabilitado até selecionar projeto e entrega funcionalidadeId no submit", async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <BibliotecaThemeProvider>
        <TarefaForm projetos={[{ id: 1, nome: "Projeto X" }]} funcionalidades={[]} onSubmit={onSubmit} />
      </BibliotecaThemeProvider>,
    )
    const campo = screen.getByTestId("input-funcionalidade")
    expect(campo).toBeDisabled()

    await selecionarOpcao(user, "input-projeto-id", "1")
    await waitFor(() => {
      expect(screen.getByTestId("input-funcionalidade")).toBeEnabled()
    })

    await user.type(screen.getByTestId("input-titulo"), "Tarefa direta")
    await clicarEnviar(user)

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    const values = onSubmit.mock.calls[0][0]
    expect(values.funcionalidadeId).toBe("")
  })
})
