// @vitest-environment jsdom
/**
 * Testes da OrganizacoesScreen (macro #10, subtarefa 2).
 *
 * Bundle HTTP e sessão mockados (padrão TarefaFluxoScreen.test.tsx): a tela
 * só fala com a API via `bundle.http` e usa o slug da SESSÃO como prefixo.
 * Cobertura dos critérios:
 * - master: lista todas, formulário "Nova organização" visível, busca de
 *   usuários, seleção pré-preenche admin, POST corpo correto, sucesso +
 *   recarrega a lista (sem 403);
 * - admin da organização: somente-leitura da própria + hint de exclusividade
 *   do master (sem botão de criação);
 * - erros LITERAIS (403 no POST, mensagem de carga) com "Tentar novamente";
 * - barreira local de busca (<2 caracteres, sem request);
 * - responsivo ~360px: nenhum min-width fixo ofensivo fora de media query.
 */
import { expect, it, beforeEach, vi, afterEach } from "vitest"
import { render, screen, waitFor, within, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import OrganizacoesScreen from "../OrganizacoesScreen"
import {
  LIMITE_CONTEUDO_DIALOG_XS,
  LIMITE_CONTEUDO_PAGINA_XS,
  esperarSemMinWidthForaDeMedia,
} from "./responsivo"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__orgsBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__orgsAuth ?? null,
}))

type Chamada = {
  method: string
  path: string
  opts?: { body?: Record<string, unknown>; query?: Record<string, string | number | boolean> }
}

declare global {
  var __orgsBundle: unknown
  var __orgsAuth: { projeto: { id: number; nome: string; slug: string; perfil: string } } | null
  var __orgsChamadas: Chamada[]
}

const ORG_A = { id: 149, nome: "Global Tecnologia", descricao: "Matriz", ativa: true }
const CANDIDATOS = [
  { id: 1, username: "alexandre", nome: "Alexandre Torqueti", email: "ale@global.dev" },
]

function sessaoMaster(): void {
  globalThis.__orgsAuth = {
    projeto: { id: 1, nome: "Biblioteca Global", slug: "biblioteca-global", perfil: "admin" },
  }
}

function sessaoAdminGestao(): void {
  globalThis.__orgsAuth = {
    projeto: { id: 8496, nome: "Gestão de Tarefas", slug: "gestao-de-tarefas-global", perfil: "admin" },
  }
}

function montarBundle(opcoes?: {
  /** resposta da 2ª+ chamada de GET organizacoes (pós-criação). */
  organizationsDepoisCriacao?: unknown
  /** erro a lançar no POST (simula 403/400/404 com mensagem literal). */
  erroPost?: string
  /** lista de candidatos devolvida pela busca. */
  candidatos?: unknown[]
}): void {
  let chamadasGet = 0
  const request = vi.fn((method: string, path: string, opts?: Chamada["opts"]) => {
    globalThis.__orgsChamadas.push({ method, path, opts })
    if (method === "GET" && path.endsWith("/admin/organizacoes")) {
      chamadasGet += 1
      if (chamadasGet > 1 && opcoes?.organizationsDepoisCriacao !== undefined) {
        return Promise.resolve(opcoes.organizationsDepoisCriacao)
      }
      return Promise.resolve(globalThis.__orgsListaInicial)
    }
    if (method === "GET" && path.endsWith("/admin/usuarios-candidatos")) {
      return Promise.resolve(opcoes?.candidatos ?? CANDIDATOS)
    }
    if (method === "POST") {
      if (opcoes?.erroPost) return Promise.reject(new Error(opcoes.erroPost))
      return Promise.resolve({ organizacaoId: 151, colaborador: { id: 401 } })
    }
    return Promise.resolve({})
  })
  globalThis.__orgsListaInicial = masterList()
  globalThis.__orgsBundle = { http: { request }, getAccessToken: () => "token-falso" }
}

declare global {
  var __orgsListaInicial: unknown
}

function masterList(): unknown {
  return { papelDaSessao: "master", organizacoes: [ORG_A] }
}

function renderTela() {
  return render(
    <BibliotecaThemeProvider>
      <OrganizacoesScreen />
    </BibliotecaThemeProvider>,
  )
}

beforeEach(() => {
  globalThis.__orgsChamadas = []
  globalThis.__orgsAuth = null
})

afterEach(() => {
  cleanup()
})

async function abrirFormularioERodarBusca(termo: string): Promise<void> {
  await userEvent.click(screen.getByTestId("orgs-nova"))
  await userEvent.type(
    screen.getByLabelText(/Nome da organização/),
    "Nova Matriz",
  )
  const campoBusca = screen.getByLabelText("Buscar usuário (nome, username ou e-mail)")
  await userEvent.type(campoBusca, termo)
  await userEvent.click(screen.getByRole("button", { name: /Buscar/ }))
  await waitFor(() => expect(screen.getByTestId("orgs-busca-resultados")).toBeInTheDocument())
}

it("master: lista organizações, cria com primeiro admin e recarrega sem 403", async () => {
  sessaoMaster()
  montarBundle({
    organizationsDepoisCriacao: {
      papelDaSessao: "master",
      organizacoes: [ORG_A, { id: 151, nome: "Nova Matriz", descricao: null, ativa: true }],
    },
  })
  renderTela()

  expect(await screen.findByTestId("org-item-149")).toBeInTheDocument()
  expect(screen.getByTestId("orgs-nova")).toBeInTheDocument()

  await abrirFormularioERodarBusca("ale")
  await userEvent.click(await screen.findByRole("button", { name: /Alexandre Torqueti/ }))

  expect(screen.getByTestId("orgs-admin-selecionado")).toHaveTextContent("#1")
  // pré-preenchimento a partir do usuário selecionado
  expect(screen.getByLabelText(/Nome completo do admin/)).toHaveValue("Alexandre Torqueti")
  expect(screen.getByLabelText(/E-mail do admin/)).toHaveValue("ale@global.dev")

  await userEvent.click(screen.getByRole("button", { name: /Criar organização/ }))

  await waitFor(() =>
    expect(
      globalThis.__orgsChamadas.find((c) => c.method === "POST"),
    ).toBeDefined(),
  )
  const post = globalThis.__orgsChamadas.find((c) => c.method === "POST")!
  expect(post.path).toBe("/biblioteca-global/admin/organizacoes")
  expect(post.opts?.body).toEqual({
    nome: "Nova Matriz",
    admin: { usuarioId: 1, nome: "Alexandre Torqueti", email: "ale@global.dev" },
  })

  expect(await screen.findByTestId("orgs-sucesso")).toBeInTheDocument()
  await waitFor(() => expect(screen.getByTestId("org-item-151")).toBeInTheDocument())
  const gets = globalThis.__orgsChamadas.filter(
    (c) => c.method === "GET" && c.path.endsWith("/admin/organizacoes"),
  )
  expect(gets.length).toBeGreaterThanOrEqual(2)
})

it("master: busca com menos de 2 caracteres avisa sem chamar a API", async () => {
  sessaoMaster()
  montarBundle()
  renderTela()
  await screen.findByTestId("org-item-149")

  await userEvent.click(screen.getByTestId("orgs-nova"))
  await userEvent.type(
    screen.getByLabelText("Buscar usuário (nome, username ou e-mail)"),
    "a",
  )
  await userEvent.click(screen.getByRole("button", { name: /Buscar/ }))

  expect(await screen.findByTestId("orgs-busca-erro")).toHaveTextContent(
    "A busca de usuários vinculáveis exige ao menos 2 caracteres.",
  )
  expect(
    globalThis.__orgsChamadas.some((c) => c.path.includes("usuarios-candidatos")),
  ).toBe(false)
})

it("master: sem seleção de usuário o envio bloqueia com mensagem do dto", async () => {
  sessaoMaster()
  montarBundle()
  renderTela()
  await screen.findByTestId("org-item-149")

  await userEvent.click(screen.getByTestId("orgs-nova"))
  await userEvent.type(screen.getByLabelText(/Nome da organização/), "Sem Admin")
  await userEvent.type(screen.getByLabelText(/Nome completo do admin/), "Fulano")
  await userEvent.type(screen.getByLabelText(/E-mail do admin/), "fulano@x.dev")
  await userEvent.click(screen.getByRole("button", { name: /Criar organização/ }))

  expect(await screen.findByTestId("orgs-form-erro")).toHaveTextContent(
    "Selecione o usuário da plataforma que será o primeiro admin",
  )
  expect(globalThis.__orgsChamadas.some((c) => c.method === "POST")).toBe(false)
})

it("master: POST negado mostra mensagem LITERAL do servidor e mantém o diálogo", async () => {
  sessaoMaster()
  montarBundle({ erroPost: "Operação exclusiva do master da plataforma." })
  renderTela()
  await screen.findByTestId("org-item-149")

  await abrirFormularioERodarBusca("ale")
  await userEvent.click(await screen.findByRole("button", { name: /Alexandre Torqueti/ }))
  await userEvent.click(screen.getByRole("button", { name: /Criar organização/ }))

  const erro = await screen.findByTestId("orgs-form-erro")
  expect(erro).toHaveTextContent("Operação exclusiva do master da plataforma.")
  expect(erro.closest("[role=dialog]")).not.toBeNull()
  expect(screen.queryByTestId("orgs-sucesso")).not.toBeInTheDocument()
})

it("admin da organização: própria organização somente-leitura, sem criação", async () => {
  sessaoAdminGestao()
  globalThis.__orgsListaInicial = { papelDaSessao: "admin", organizacoes: [ORG_A] }
  const request = vi.fn(() => Promise.resolve(globalThis.__orgsListaInicial))
  globalThis.__orgsBundle = { http: { request }, getAccessToken: () => "token-falso" }
  renderTela()

  expect(await screen.findByTestId("org-item-149")).toBeInTheDocument()
  expect(screen.queryByTestId("orgs-nova")).not.toBeInTheDocument()
  expect(screen.getByTestId("orgs-hint-admin")).toHaveTextContent(
    "A criação de organizações é exclusiva do master da plataforma",
  )
  expect(request).toHaveBeenCalledWith(
    "GET",
    "/gestao-de-tarefas-global/admin/organizacoes",
    expect.objectContaining({ auth: "access" }),
  )
})

it("erro de carga: mensagem literal + 'Tentar novamente' recarrega", async () => {
  sessaoMaster()
  let falha = true
  const request = vi.fn(() => {
    if (falha) return Promise.reject(new Error("Acesso negado — sessão sem colaborador ativo."))
    return Promise.resolve(masterList())
  })
  globalThis.__orgsBundle = { http: { request }, getAccessToken: () => "t" }
  renderTela()

  const erro = await screen.findByTestId("orgs-erro")
  expect(erro).toHaveTextContent("Acesso negado — sessão sem colaborador ativo.")
  falha = false
  await userEvent.click(within(erro).getByRole("button", { name: /Tentar novamente/ }))
  await waitFor(() => expect(screen.getByTestId("org-item-149")).toBeInTheDocument())
  expect(screen.queryByTestId("orgs-erro")).not.toBeInTheDocument()
})

it("vazio (master sem organizações): estado vazio orientado", async () => {
  sessaoMaster()
  globalThis.__orgsListaInicial = { papelDaSessao: "master", organizacoes: [] }
  const request = vi.fn(() => Promise.resolve(globalThis.__orgsListaInicial))
  globalThis.__orgsBundle = { http: { request }, getAccessToken: () => "t" }
  renderTela()

  expect(await screen.findByTestId("orgs-vazio")).toBeInTheDocument()
})

it("responsivo ~360px: página e diálogo sem min-width fixo ofensivo", async () => {
  sessaoMaster()
  montarBundle()
  const { container } = renderTela()
  await screen.findByTestId("org-item-149")

  esperarSemMinWidthForaDeMedia(container, LIMITE_CONTEUDO_PAGINA_XS)

  await userEvent.click(screen.getByTestId("orgs-nova"))
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument())
  esperarSemMinWidthForaDeMedia(screen.getByRole("dialog"), LIMITE_CONTEUDO_DIALOG_XS)

  // alvos de toque críticos
  expect(screen.getByTestId("orgs-nova")).toBeInTheDocument()
})
