// @vitest-environment jsdom
/**
 * Testes de regressão — paginação de /gerenteagentes/projetos_captados na tela
 * CONFIGURAÇÕES (task 1449: erro 400 "Paginação inválida" — o CRUD da plataforma
 * rejeita pageSize > 100).
 *
 * Cobre:
 * (a) cada requisição a /gerenteagentes/projetos_captados usa pageSize <= 100 e page >= 1;
 * (b) fixture com 150 projetos em 2 páginas → a tela exibe os 150 (acumulação correta
 *     e parada no total — exatamente 2 requisições);
 * (c) erro em uma das páginas → estado de erro visível, sem loop infinito de requisições.
 *
 * Contra a implementação antiga (um único request com pageSize: 500, sem page) estes
 * testes falham: (a) porque 500 > 100 e page é undefined; (b) porque o mock do servidor
 * rejeita "Paginação inválida" como o CRUD real e a lista nunca aparece.
 */
import { describe, expect, it, beforeEach, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import ConfiguracoesScreen from "../ConfiguracoesScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

type ProjetoRow = { id: number; nome: string; slug: string | null }

const TOTAL_PROJETOS = 150
const projetosFixture: ProjetoRow[] = Array.from({ length: TOTAL_PROJETOS }, (_, i) => ({
  id: i + 1,
  nome: `Projeto ${String(i + 1).padStart(3, "0")}`,
  slug: `projeto-${String(i + 1).padStart(3, "0")}`,
}))

type QueryOpts = { page?: number; pageSize?: number }
let chamadasProjetos: QueryOpts[] = []
/** Quando setado, a página N (1-based) rejeita com o erro real do CRUD. */
let falharPagina: number | null = null

const mockRequest = vi.fn((method: string, path: string, opts?: { query?: QueryOpts }) => {
  if (method === "GET" && path === "/gerenteagentes/configuracoes") return Promise.resolve([])
  if (method === "GET" && path === "/gerenteagentes/providers-limites") return Promise.resolve([])
  if (method === "GET" && path === "/gerenteagentes/model-selection/global") {
    return Promise.resolve({ configuracaoGlobal: { DEV: [], ANALYST: [], MONITOR: [], POSTDEPLOY: [] } })
  }
  if (method === "GET" && path === "/gerenteagentes/modelos-console") return Promise.resolve([])
  if (method === "GET" && path === "/gerenteagentes/projetos_captados") {
    const query = opts?.query ?? {}
    chamadasProjetos.push(query)
    const page = query.page ?? 1
    const pageSize = query.pageSize
    // Simula a validação do CrudService.listar da plataforma (400 "Paginação inválida").
    if (typeof pageSize === "number" && pageSize > 100) return Promise.reject(new Error("Paginação inválida"))
    if (page < 1) return Promise.reject(new Error("Paginação inválida"))
    if (falharPagina !== null && page === falharPagina) return Promise.reject(new Error("Paginação inválida"))
    const start = (page - 1) * (pageSize ?? TOTAL_PROJETOS)
    const items = projetosFixture.slice(start, start + (pageSize ?? TOTAL_PROJETOS))
    return Promise.resolve({ items, total: TOTAL_PROJETOS })
  }
  if (method === "GET" && path.startsWith("/gerenteagentes/plan-review-config/")) {
    const slug = decodeURIComponent(path.split("/").pop() ?? "")
    return Promise.resolve({ projectKey: slug, planReviewEnabled: false })
  }
  return Promise.resolve({})
})

declare global {
  var __bundleFalso: unknown
}

function bundleFalso() {
  return {
    http: {
      request: (method: string, path: string, opts?: { query?: QueryOpts }) =>
        mockRequest(method, path, opts),
    },
  } as never
}

async function abrirAbaRevisaoPlano() {
  const user = userEvent.setup()
  const tabs = await waitFor(() => screen.getByTestId("configuracoes-tabs"))
  await user.click(within(tabs).getByTestId("aba-revisao-plano"))
  await waitFor(() => expect(screen.getByTestId("configuracoes-plan-review")).toBeInTheDocument())
  return user
}

beforeEach(() => {
  mockRequest.mockReset()
  chamadasProjetos = []
  falharPagina = null
  globalThis.__bundleFalso = bundleFalso()
})

describe("ConfiguracoesScreen — paginação de projetos_captados (regressão 400 'Paginação inválida')", () => {
  it("(a) toda requisição a /gerenteagentes/projetos_captados usa pageSize <= 100 e page >= 1", async () => {
    render(<ConfiguracoesScreen />)
    await abrirAbaRevisaoPlano()
    await waitFor(() => expect(chamadasProjetos.length).toBeGreaterThan(0))
    // garante que não há requisições extras após estabilizar
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Projeto" })).toBeInTheDocument())
    expect(chamadasProjetos.length).toBeGreaterThan(0)
    for (const q of chamadasProjetos) {
      expect(typeof q.pageSize).toBe("number")
      expect(q.pageSize).toBeGreaterThan(0)
      expect(q.pageSize).toBeLessThanOrEqual(100)
      expect(typeof q.page).toBe("number")
      expect(q.page).toBeGreaterThanOrEqual(1)
    }
    // nunca requisições em paralelo/loop descontrolado
    expect(chamadasProjetos.length).toBeLessThanOrEqual(3)
  })

  it("(b) 150 projetos em 2 páginas: tela acumula e exibe os 150 e para no total", async () => {
    render(<ConfiguracoesScreen />)
    const user = await abrirAbaRevisaoPlano()

    // carregou as 2 páginas e parou (total = 150 atingido; não há página 3)
    await waitFor(() => expect(chamadasProjetos.length).toBe(2))
    expect(chamadasProjetos.map((q) => q.page)).toEqual([1, 2])
    const aguardando = setTimeout(() => {}, 0)
    clearTimeout(aguardando)
    expect(chamadasProjetos.length).toBe(2)

    // a lista completa está no seletor: abrir e conferir primeira, 100ª e 150ª
    await user.click(screen.getByRole("combobox", { name: "Projeto" }))
    const lista = await screen.findByRole("listbox")
    await waitFor(() => expect(within(lista).getByRole("option", { name: /Projeto 150/ })).toBeInTheDocument())
    const opcoes = within(lista).getAllByRole("option")
    expect(opcoes).toHaveLength(TOTAL_PROJETOS)
    expect(opcoes[0]).toHaveTextContent("Projeto 001")
    expect(opcoes[99]).toHaveTextContent("Projeto 100")
    expect(opcoes[149]).toHaveTextContent("Projeto 150")
    // sem estado de erro
    expect(screen.queryByTestId("plan-review-error")).not.toBeInTheDocument()
  })

  it("(c) erro na 2ª página: exibe estado de erro sem loop infinito de requisições", async () => {
    falharPagina = 2
    render(<ConfiguracoesScreen />)
    await abrirAbaRevisaoPlano()

    await waitFor(() => expect(screen.getByTestId("plan-review-error")).toHaveTextContent("Paginação inválida"))
    // a tela saiu do loading e renderizou o painel apesar do erro
    expect(screen.getByTestId("configuracoes-plan-review")).toBeInTheDocument()
    // sem loop: para de requisitar após a falha (1 página boa + 1 falha, no máx. 1 retry)
    await new Promise((r) => setTimeout(r, 200))
    expect(chamadasProjetos.length).toBeLessThanOrEqual(2)
    expect(chamadasProjetos.length).toBeGreaterThanOrEqual(2)
  })
})
