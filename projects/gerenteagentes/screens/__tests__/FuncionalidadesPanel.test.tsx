// @vitest-environment jsdom
/**
 * GF3 (subtarefa 1) — FuncionalidadesPanel: lista de funcionalidades consumindo
 * GET /gerenteagentes/funcionalidades via prop `request` (payload camelCase do
 * drizzle), com progresso do bloco calculado client-side a partir de `tasks`.
 *
 * Cobre os quatro cenários de aceite:
 * (a) GET retorna [] → estado vazio amigável, SEM erro/snackbar e sem query de filtro;
 * (b) GET retorna 2 funcionalidades → nome, status, syncState e indicador de
 *     deployAutorizado visíveis (com managedProjectId anexado à query);
 * (c) progresso 'N/M': 3 tarefas vinculadas (completed, verified, running) + 1
 *     não vinculada → '2/3';
 * (d) request rejeita → aviso inline e componente continua montado.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import FuncionalidadesPanel, { type Funcionalidade, type FuncionalidadesRequest, type Task } from "../FuncionalidadesPanel"

function funcionalidadeFactory(overrides: Partial<Funcionalidade> = {}): Funcionalidade {
  return {
    id: 1,
    projectSlug: "gestao-de-tarefas-global",
    slug: "relatorio-mensal",
    nome: "Relatório mensal",
    descricao: null,
    baseBranch: "base-desenvolvimento",
    status: "em_andamento",
    syncState: "ok",
    lastSyncedBaseSha: null,
    deployAutorizado: false,
    autorizadoPor: null,
    autorizadoEm: null,
    createdAt: "2026-12-01T12:00:00Z",
    updatedAt: "2026-12-01T12:00:00Z",
    ...overrides,
  }
}

function tarefaFactory(id: number, status: string, funcionalidadeId: number | null = null): Task {
  return { id, status, funcionalidadeId }
}

const PROJECTOS = [{ id: 7, nome: "Gestão de Tarefas Global", slug: "gestao-de-tarefas-global" }]

/** Mock tipado da prop `request` (a assinatura genérica não casa com handler concreto). */
function mockRequest(
  handler: (method: string, path: string, options?: { query?: Record<string, string | number>; body?: unknown }) => Promise<unknown>,
): FuncionalidadesRequest {
  return vi.fn(handler) as unknown as FuncionalidadesRequest
}

function renderPanel(props: Partial<React.ComponentProps<typeof FuncionalidadesPanel>> = {}) {
  const request = props.request ?? mockRequest(async () => [])
  const onClose = vi.fn()
  render(
    <BibliotecaThemeProvider>
      <FuncionalidadesPanel
        open
        onClose={onClose}
        tasks={[]}
        projects={PROJECTOS}
        {...props}
        request={request}
      />
    </BibliotecaThemeProvider>,
  )
  return { request, onClose }
}

afterEach(() => {
  vi.clearAllMocks()
})

describe("FuncionalidadesPanel — lista de funcionalidades (GF3)", () => {
  it("(a) GET retornando [] exibe estado vazio sem erro e sem query de filtro", async () => {
    const { request } = renderPanel()

    expect(await screen.findByTestId("funcionalidades-vazio")).toHaveTextContent(
      "Nenhuma funcionalidade criada ainda.",
    )
    expect(screen.queryByTestId("funcionalidades-erro")).not.toBeInTheDocument()
    expect(screen.queryByText(/não foi possível carregar/i)).not.toBeInTheDocument()
    // Sem managedProjectId definido → nenhuma query anexada.
    expect(request).toHaveBeenCalledWith("GET", "/gerenteagentes/funcionalidades", undefined)
  })

  it("(b) GET retornando 2 funcionalidades exibe nome, status, syncState e deployAutorizado", async () => {
    const itens = [
      funcionalidadeFactory({ id: 1, nome: "Relatório mensal", status: "em_andamento", syncState: "ok", deployAutorizado: true }),
      funcionalidadeFactory({ id: 2, slug: "exportar-csv", nome: "Exportar CSV", status: "concluida", syncState: "conflict", deployAutorizado: false }),
    ]
    const { request } = renderPanel({
      managedProjectId: 7,
      request: mockRequest(async () => itens),
    })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(2))
    const itensRenderados = screen.getAllByTestId("funcionalidade-item")
    expect(itensRenderados).toHaveLength(2)

    expect(screen.getByText("Relatório mensal")).toBeInTheDocument()
    expect(screen.getByText("Exportar CSV")).toBeInTheDocument()
    expect(screen.getAllByTestId("funcionalidade-status")[0]).toHaveTextContent("Em andamento")
    expect(screen.getAllByTestId("funcionalidade-status")[1]).toHaveTextContent("Concluída")
    expect(screen.getAllByTestId("funcionalidade-sync")[0]).toHaveTextContent("Sync ok")
    expect(screen.getAllByTestId("funcionalidade-sync")[1]).toHaveTextContent("Sync em conflito")
    expect(screen.getAllByTestId("funcionalidade-deploy")[0]).toHaveTextContent("Deploy autorizado")
    expect(screen.getAllByTestId("funcionalidade-deploy")[1]).toHaveTextContent("Deploy não autorizado")

    // managedProjectId definido → query anexada (backend resolve projetos_captados.id → slug).
    expect(request).toHaveBeenCalledWith("GET", "/gerenteagentes/funcionalidades", { query: { managedProjectId: 7 } })
  })

  it("(c) progresso do bloco: 3 tarefas vinculadas (completed, verified, running) + 1 avulsa → 2/3", async () => {
    const itens = [funcionalidadeFactory({ id: 10 })]
    renderPanel({
      request: mockRequest(async () => itens),
      tasks: [
        tarefaFactory(101, "completed", 10),
        tarefaFactory(102, "verified", 10),
        tarefaFactory(103, "running", 10),
        tarefaFactory(104, "completed", null),
      ],
    })

    expect(await screen.findByTestId("funcionalidade-item")).toBeInTheDocument()
    expect(screen.getByTestId("funcionalidade-progresso")).toHaveTextContent("2/3")
  })

  it("(d) request rejeita → aviso inline sem derrubar o componente", async () => {
    renderPanel({ request: mockRequest(async () => { throw new Error("HTTP 500") }) })

    expect(await screen.findByTestId("funcionalidades-erro")).toBeInTheDocument()
    expect(screen.getByTestId("funcionalidades-erro")).toHaveTextContent(
      /Não foi possível carregar as funcionalidades\..*HTTP 500/s,
    )
    // Componente continua montado: título do painel presente, sem estado vazio falso.
    expect(screen.getByText("Funcionalidades")).toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidades-vazio")).not.toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId("funcionalidades-loading")).not.toBeInTheDocument())
  })
})
