// @vitest-environment jsdom
/**
 * Testes da aba "Revisão de plano" da tela CONFIGURAÇÕES (task-p2-1403/2518):
 * - a aba existe ao lado de Parâmetros/MODELOS/Providers
 * - o painel mostra o rótulo "Revisão do plano do analista" e o texto de ajuda
 *   mencionando a cadeia de modelos do MONITOR (decisão fechada — sem hardcode)
 * - selecionar projeto consome GET /gerenteagentes/plan-review-config/:slug e
 *   reflete o estado persistido no toggle
 * - ligar/desligar + Salvar envia PUT /gerenteagentes/plan-review-config/:slug
 *   com { planReviewEnabled: boolean } (payload exato) e confirma persisted state
 * - erro da API (ex.: 403 de RBAC) aparece como alerta; sem projeto selecionado
 *   o botão Salvar fica desabilitado
 * - abas Parâmetros/MODELOS/Providers sem regressão
 */
import { describe, expect, it, beforeEach, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import ConfiguracoesScreen from "../ConfiguracoesScreen"

// Mock do useApi (bundle fake) — a tela não fala HTTP direto.
vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

type ProjetoRow = { id: number; nome: string; slug: string | null }

let projetosRows: ProjetoRow[] = []
let flagAtual: boolean = false
let putPlanReviewResponder: ((slug: string, body: Record<string, unknown>) => unknown) | null = null
let getPlanReviewErro = false

const chamadas: Array<{ method: string; path: string; body?: unknown }> = []

const mockRequest = vi.fn((method: string, path: string, opts?: { body?: unknown }) => {
  chamadas.push({ method, path, body: opts?.body })
  if (method === "GET" && path === "/gerenteagentes/configuracoes") return Promise.resolve([])
  if (method === "GET" && path === "/gerenteagentes/providers-limites") return Promise.resolve([])
  if (method === "GET" && path === "/gerenteagentes/model-selection/global") {
    return Promise.resolve({
      configuracaoGlobal: { DEV: [], ANALYST: [], MONITOR: [], POSTDEPLOY: [] },
    })
  }
  if (method === "GET" && path === "/gerenteagentes/modelos-console") return Promise.resolve([])
  if (method === "GET" && path === "/gerenteagentes/projetos_captados") {
    return Promise.resolve({ items: projetosRows })
  }
  if (method === "GET" && path.startsWith("/gerenteagentes/plan-review-config/")) {
    const slug = decodeURIComponent(path.split("/").pop() ?? "")
    if (getPlanReviewErro) return Promise.reject(new Error("403 Forbidden"))
    return Promise.resolve({ projectKey: slug, planReviewEnabled: flagAtual })
  }
  if (method === "PUT" && path.startsWith("/gerenteagentes/plan-review-config/")) {
    const slug = decodeURIComponent(path.split("/").pop() ?? "")
    const body = (opts?.body ?? {}) as Record<string, unknown>
    const resposta = putPlanReviewResponder
      ? putPlanReviewResponder(slug, body)
      : { projectKey: slug, planReviewEnabled: body.planReviewEnabled }
    return resposta instanceof Error ? Promise.reject(resposta) : Promise.resolve(resposta)
  }
  return Promise.resolve({})
})

declare global {
  var __bundleFalso: unknown
}

function bundleFalso() {
  return {
    http: {
      request: (method: string, path: string, opts?: { body?: unknown }) =>
        mockRequest(method, path, opts),
    },
  } as never
}

beforeEach(() => {
  mockRequest.mockReset()
  chamadas.length = 0
  projetosRows = []
  flagAtual = false
  putPlanReviewResponder = null
  getPlanReviewErro = false
  globalThis.__bundleFalso = bundleFalso()
})

async function abrirAbaRevisaoPlano() {
  const user = userEvent.setup()
  const tabs = await waitFor(() => screen.getByTestId("configuracoes-tabs"))
  await user.click(within(tabs).getByTestId("aba-revisao-plano"))
  await waitFor(() => expect(screen.getByTestId("configuracoes-plan-review")).toBeInTheDocument())
  return user
}

async function selecionarProjeto(user: ReturnType<typeof userEvent.setup>, nome: string) {
  await user.click(screen.getByLabelText("Projeto"))
  await user.click(await screen.findByRole("option", { name: new RegExp(nome, "i") }))
}

describe("ConfiguracoesScreen — aba Revisão de plano", () => {
  it("exibe a aba ao lado de Parâmetros, MODELOS e Providers", async () => {
    render(<ConfiguracoesScreen />)
    const tabs = await waitFor(() => screen.getByTestId("configuracoes-tabs"))
    expect(within(tabs).getByTestId("aba-parametros")).toBeInTheDocument()
    expect(within(tabs).getByTestId("aba-modelos")).toBeInTheDocument()
    expect(within(tabs).getByTestId("aba-providers")).toBeInTheDocument()
    const aba = within(tabs).getByTestId("aba-revisao-plano")
    expect(aba).toBeInTheDocument()
    expect(aba).toHaveTextContent("Revisão de plano")
    // painel ainda não montou (aba inicial é Parâmetros)
    expect(screen.queryByTestId("configuracoes-plan-review")).not.toBeInTheDocument()
  })

  it("mostra rótulo explícito e texto de ajuda citando a cadeia MONITOR (sem hardcode de modelo)", async () => {
    projetosRows = [{ id: 1, nome: "Biblioteca Global", slug: "biblioteca-global" }]
    render(<ConfiguracoesScreen />)
    await abrirAbaRevisaoPlano()

    expect(screen.getByRole("heading", { name: "Revisão do plano do analista" })).toBeInTheDocument()
    expect(screen.getByLabelText("Revisão do plano do analista")).toBeInTheDocument() // rótulo do toggle
    const ajuda = screen.getByTestId("plan-review-ajuda")
    expect(ajuda).toHaveTextContent(
      "Quando ligada, o plano do analista é revisado por um segundo modelo antes de criar as subtarefas",
    )
    expect(ajuda).toHaveTextContent("cadeia de modelos configurada para o MONITOR neste projeto")
    // decisão fechada: nenhuma lista/combobox de modelo do revisor na tela
    expect(screen.queryByLabelText(/modelo do revisor/i)).not.toBeInTheDocument()
  })

  it("ao selecionar o projeto, consome GET /plan-review-config/:slug e reflete o estado persistido", async () => {
    projetosRows = [
      { id: 1, nome: "Biblioteca Global", slug: "biblioteca-global" },
      { id: 7, nome: "TaQui", slug: "taqui" },
    ]
    flagAtual = true
    render(<ConfiguracoesScreen />)
    const user = await abrirAbaRevisaoPlano()
    await selecionarProjeto(user, "Biblioteca Global")

    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(
        "GET",
        "/gerenteagentes/plan-review-config/biblioteca-global",
        { auth: "access" },
      )
    })
    const switchEl = (await screen.findByRole("switch", { name: "Revisão do plano do analista" })) as HTMLInputElement
    await waitFor(() => expect(switchEl.checked).toBe(true))
    expect(screen.getByTestId("plan-review-estado")).toHaveTextContent("ligada (1)")
    // sem alteração, Salvar fica bloqueado (não há o que persistir)
    expect(screen.getByTestId("plan-review-btn-salvar")).toBeDisabled()
  })

  it("toggle on → Salvar envia PUT com { planReviewEnabled: true } e confirma o persistido", async () => {
    projetosRows = [{ id: 1, nome: "Biblioteca Global", slug: "biblioteca-global" }]
    flagAtual = false
    render(<ConfiguracoesScreen />)
    const user = await abrirAbaRevisaoPlano()
    await selecionarProjeto(user, "Biblioteca Global")
    const switchEl = (await screen.findByRole("switch", { name: "Revisão do plano do analista" })) as HTMLInputElement
    await waitFor(() => expect(switchEl.checked).toBe(false))

    // botão desabilitado antes do toggle — clicar não envia nada
    expect(screen.getByTestId("plan-review-btn-salvar")).toBeDisabled()
    await user.click(switchEl)
    await waitFor(() => expect(screen.getByTestId("plan-review-btn-salvar")).toBeEnabled())
    await user.click(screen.getByTestId("plan-review-btn-salvar"))

    await waitFor(() => {
      const put = chamadas.find((c) => c.method === "PUT" && c.path.includes("plan-review-config"))
      expect(put).toBeDefined()
      expect(put?.path).toBe("/gerenteagentes/plan-review-config/biblioteca-global")
      expect(put?.body).toEqual({ planReviewEnabled: true })
    })
    await waitFor(() => expect(screen.getByTestId("plan-review-success")).toBeInTheDocument())
    await waitFor(() => expect(switchEl.checked).toBe(true))
    expect(screen.getByTestId("plan-review-estado")).toHaveTextContent("ligada (1)")
  })

  it("toggle off → PUT com { planReviewEnabled: false } (desligar vale sem redeploy)", async () => {
    projetosRows = [{ id: 7, nome: "TaQui", slug: "taqui" }]
    flagAtual = true
    render(<ConfiguracoesScreen />)
    const user = await abrirAbaRevisaoPlano()
    await selecionarProjeto(user, "TaQui")
    const switchEl = (await screen.findByRole("switch", { name: "Revisão do plano do analista" })) as HTMLInputElement
    await waitFor(() => expect(switchEl.checked).toBe(true))

    await user.click(switchEl)
    await waitFor(() => expect(screen.getByTestId("plan-review-btn-salvar")).toBeEnabled())
    await user.click(screen.getByTestId("plan-review-btn-salvar"))

    await waitFor(() => {
      const put = chamadas.find((c) => c.method === "PUT" && c.path.includes("plan-review-config"))
      expect(put?.body).toEqual({ planReviewEnabled: false })
    })
    await waitFor(() => expect(screen.getByTestId("plan-review-success")).toHaveTextContent("desligada"))
  })

  it("sem projeto selecionado o toggle e o Salvar ficam desabilitados", async () => {
    projetosRows = [{ id: 1, nome: "Biblioteca Global", slug: "biblioteca-global" }]
    render(<ConfiguracoesScreen />)
    await abrirAbaRevisaoPlano()
    expect(screen.getByTestId("plan-review-btn-salvar")).toBeDisabled()
    expect(await screen.findByRole("switch", { name: "Revisão do plano do analista" })).toBeDisabled()
  })

  it("erro do backend no GET aparece como alerta de erro (nunca muda o estado sozinho)", async () => {
    projetosRows = [{ id: 1, nome: "Biblioteca Global", slug: "biblioteca-global" }]
    getPlanReviewErro = true
    render(<ConfiguracoesScreen />)
    const user = await abrirAbaRevisaoPlano()
    await selecionarProjeto(user, "Biblioteca Global")

    await waitFor(() => expect(screen.getByTestId("plan-review-error")).toHaveTextContent("403 Forbidden"))
    expect(screen.queryByTestId("plan-review-success")).not.toBeInTheDocument()
  })

  it("erro do backend no PUT aparece como alerta e o estado persistido não muda", async () => {
    projetosRows = [{ id: 1, nome: "Biblioteca Global", slug: "biblioteca-global" }]
    flagAtual = false
    putPlanReviewResponder = () => new Error("403 Forbidden")
    render(<ConfiguracoesScreen />)
    const user = await abrirAbaRevisaoPlano()
    await selecionarProjeto(user, "Biblioteca Global")
    const switchEl = (await screen.findByRole("switch", { name: "Revisão do plano do analista" })) as HTMLInputElement
    await waitFor(() => expect(switchEl.checked).toBe(false))

    await user.click(switchEl)
    await user.click(screen.getByTestId("plan-review-btn-salvar"))

    await waitFor(() => expect(screen.getByTestId("plan-review-error")).toHaveTextContent("403 Forbidden"))
    expect(switchEl.checked).toBe(true) // estado local preservado para retentar; persistido segue false
  })

  it("abas Parâmetros, MODELOS e Providers seguem funcionando (sem regressão)", async () => {
    projetosRows = [{ id: 1, nome: "Biblioteca Global", slug: "biblioteca-global" }]
    render(<ConfiguracoesScreen />)
    const tabs = await waitFor(() => screen.getByTestId("configuracoes-tabs"))
    // Parâmetros (aba inicial) monta com GET /configuracoes
    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith("GET", "/gerenteagentes/configuracoes", { auth: "access" }))
    await userEvent.click(within(tabs).getByTestId("aba-providers"))
    await waitFor(() => expect(screen.getByTestId("configuracoes-providers")).toBeInTheDocument())
    await userEvent.click(within(tabs).getByTestId("aba-revisao-plano"))
    await waitFor(() => expect(screen.getByTestId("configuracoes-plan-review")).toBeInTheDocument())
    // painel providers desmontou ao trocar de aba
    expect(screen.queryByTestId("configuracoes-providers")).not.toBeInTheDocument()
  })
})
