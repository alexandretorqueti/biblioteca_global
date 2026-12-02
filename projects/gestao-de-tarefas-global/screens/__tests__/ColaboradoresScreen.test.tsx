// @vitest-environment jsdom
/**
 * Testes da ColaboradoresScreen (macro #10, subtarefa 2).
 *
 * Bundle HTTP mockado (padrão TarefaFluxoScreen.test.tsx). Cobertura dos
 * critérios:
 * - listagem com selo vinculado/desvinculado;
 * - cadastro POST sem `organizacaoId` (forçado pela sessão);
 * - 409 (duplicidade), 404 (fora da organização) e 400 com mensagem LITERAL;
 * - edição parcial: PUT envia SOMENTE campos alterados;
 * - vínculo via busca de usuários (PUT :id/usuario {usuarioId}) e
 *   desvínculo ({usuarioId: null}) com recarga;
 * - carregando/vazio/erro + "Tentar novamente"; responsivo ~360px.
 */
import { expect, it, beforeEach, vi, afterEach } from "vitest"
import { render, screen, waitFor, within, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import ColaboradoresScreen from "../ColaboradoresScreen"
import {
  LIMITE_CONTEUDO_DIALOG_XS,
  LIMITE_CONTEUDO_PAGINA_XS,
  esperarSemMinWidthForaDeMedia,
} from "./responsivo"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__colsBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__colsAuth,
}))

type Chamada = { method: string; path: string; body?: Record<string, unknown> }

declare global {
  var __colsBundle: unknown
  var __colsAuth: unknown
  var __colsChamadas: Chamada[]
}

const COLAB_VINCULADO = {
  id: 400,
  organizacaoId: 149,
  nome: "Alexandre Torqueti",
  email: "ale@global.dev",
  telefone: "+55 11 99999-0000",
  cpf: "123.456.789-00",
  ativo: true,
  usuarioId: 1,
}

const COLAB_DESVINCULADO = {
  id: 401,
  organizacaoId: 149,
  nome: "João Silva",
  email: "joao@global.dev",
  telefone: null,
  cpf: null,
  ativo: true,
  usuarioId: null,
}

const CANDIDATOS = [{ id: 42, username: "maria", nome: "Maria Souza", email: "maria@global.dev" }]

function montarBundle(opcoes?: {
  listaInicial?: unknown[]
  listaDepoisUpdate?: unknown[]
  erroPost?: string
  erroPut?: string
}): void {
  let chamadasGet = 0
  const request = vi.fn(
    (method: string, path: string, opts?: { body?: Record<string, unknown> }) => {
      globalThis.__colsChamadas.push({ method, path, body: opts?.body })
      if (method === "GET" && path.endsWith("/admin/colaboradores")) {
        chamadasGet += 1
        if (chamadasGet > 1 && opcoes?.listaDepoisUpdate) return Promise.resolve(opcoes.listaDepoisUpdate)
        return Promise.resolve(opcoes?.listaInicial ?? [COLAB_VINCULADO, COLAB_DESVINCULADO])
      }
      if (method === "GET" && path.endsWith("/admin/usuarios-candidatos")) {
        return Promise.resolve(CANDIDATOS)
      }
      if (method === "POST") {
        if (opcoes?.erroPost) return Promise.reject(new Error(opcoes.erroPost))
        return Promise.resolve({ ...COLAB_DESVINCULADO, id: 402 })
      }
      if (method === "PUT") {
        if (opcoes?.erroPut) return Promise.reject(new Error(opcoes.erroPut))
        return Promise.resolve(COLAB_DESVINCULADO)
      }
      return Promise.resolve({})
    },
  )
  globalThis.__colsBundle = { http: { request }, getAccessToken: () => "token-falso" }
}

beforeEach(() => {
  globalThis.__colsChamadas = []
  globalThis.__colsAuth = {
    projeto: { id: 8496, nome: "Gestão de Tarefas", slug: "gestao-de-tarefas-global", perfil: "admin" },
  }
})

afterEach(() => {
  cleanup()
})

function renderTela() {
  return render(
    <BibliotecaThemeProvider>
      <ColaboradoresScreen />
    </BibliotecaThemeProvider>,
  )
}

async function buscarESelecionarUsuario(): Promise<void> {
  const campo = screen.getByLabelText("Buscar usuário (nome, username ou e-mail)")
  await userEvent.type(campo, "ma")
  await userEvent.click(screen.getByRole("button", { name: /Buscar/ }))
  await waitFor(() => expect(screen.getByTestId("cols-busca-resultados")).toBeInTheDocument())
  await userEvent.click(screen.getByRole("button", { name: /Maria Souza/ }))
}

it("lista colaboradores com selo vinculado/desvinculado", async () => {
  montarBundle()
  renderTela()

  expect(await screen.findByTestId("col-item-400")).toBeInTheDocument()
  expect(screen.getByTestId("col-vinculo-400")).toHaveTextContent("Vinculado #1")
  expect(screen.getByTestId("col-vinculo-401")).toHaveTextContent("Desvinculado")
  // desvínculo só aparece onde há vínculo
  expect(screen.getByTestId("col-desvincular-400")).toBeInTheDocument()
  expect(screen.queryByTestId("col-desvincular-401")).not.toBeInTheDocument()
})

it("cadastra colaborador sem enviar organizacaoId (forçado pela sessão)", async () => {
  montarBundle({ listaDepoisUpdate: [COLAB_VINCULADO, COLAB_DESVINCULADO] })
  renderTela()
  await screen.findByTestId("col-item-400")

  await userEvent.click(screen.getByTestId("cols-novo"))
  await userEvent.type(screen.getByLabelText(/Nome completo/), "Petra Nunes")
  await userEvent.type(screen.getByLabelText(/E-mail/), "petra@global.dev")
  await userEvent.click(screen.getByTestId("cols-salvar"))

  await waitFor(() =>
    expect(globalThis.__colsChamadas.some((c) => c.method === "POST")).toBe(true),
  )
  const post = globalThis.__colsChamadas.find((c) => c.method === "POST")!
  expect(post.path).toBe("/gestao-de-tarefas-global/admin/colaboradores")
  expect(post.body).toEqual({ nome: "Petra Nunes", email: "petra@global.dev", ativo: true })
  expect(post.body && "organizacaoId" in post.body).toBe(false)
  expect(await screen.findByTestId("cols-sucesso")).toBeInTheDocument()
})

it("409 de duplicidade aparece LITERAL e o diálogo permanece aberto", async () => {
  montarBundle({
    erroPost: "Já existe colaborador ativo vinculado a este usuário nesta organização.",
  })
  renderTela()
  await screen.findByTestId("col-item-400")

  await userEvent.click(screen.getByTestId("cols-novo"))
  await userEvent.type(screen.getByLabelText(/Nome completo/), "Duplicado")
  await userEvent.type(screen.getByLabelText(/E-mail/), "dup@global.dev")
  await buscarESelecionarUsuario()
  await userEvent.click(screen.getByTestId("cols-salvar"))

  const erro = await screen.findByTestId("cols-form-erro")
  expect(erro).toHaveTextContent(
    "Já existe colaborador ativo vinculado a este usuário nesta organização.",
  )
  expect(screen.getByRole("dialog")).toBeInTheDocument()
  expect(screen.queryByTestId("cols-sucesso")).not.toBeInTheDocument()
})

it("edição envia PUT apenas com o campo alterado", async () => {
  montarBundle()
  renderTela()
  await screen.findByTestId("col-item-400")

  await userEvent.click(screen.getByTestId("col-editar-400"))
  const email = await screen.findByLabelText(/E-mail/)
  expect(email).toHaveValue("ale@global.dev")
  await userEvent.clear(email)
  await userEvent.type(email, "novo@global.dev")
  await userEvent.click(screen.getByTestId("cols-salvar"))

  await waitFor(() =>
    expect(globalThis.__colsChamadas.some((c) => c.method === "PUT")).toBe(true),
  )
  const put = globalThis.__colsChamadas.find((c) => c.method === "PUT")!
  expect(put.path).toBe("/gestao-de-tarefas-global/admin/colaboradores/400")
  expect(put.body).toEqual({ email: "novo@global.dev" })
})

it("404 (fora da organização) na edição aparece LITERAL no diálogo", async () => {
  montarBundle({ erroPut: "Colaborador não encontrado na sua organização." })
  renderTela()
  await screen.findByTestId("col-item-400")

  await userEvent.click(screen.getByTestId("col-editar-400"))
  await userEvent.type(await screen.findByLabelText(/Nome completo/), " Extra")
  await userEvent.click(screen.getByTestId("cols-salvar"))

  expect(await screen.findByTestId("cols-form-erro")).toHaveTextContent(
    "Colaborador não encontrado na sua organização.",
  )
})

it("vincula usuário por busca (PUT :id/usuario com usuarioId)", async () => {
  montarBundle({
    listaDepoisUpdate: [{ ...COLAB_DESVINCULADO, usuarioId: 42 }],
  })
  renderTela()
  await screen.findByTestId("col-item-401")

  await userEvent.click(screen.getByTestId("col-vincular-401"))
  await buscarESelecionarUsuario()
  expect(screen.getByTestId("cols-usuario-selecionado")).toHaveTextContent("#42")
  await userEvent.click(screen.getByTestId("cols-salvar"))

  await waitFor(() =>
    expect(
      globalThis.__colsChamadas.some(
        (c) =>
          c.method === "PUT" &&
          c.path === "/gestao-de-tarefas-global/admin/colaboradores/401/usuario",
      ),
    ).toBe(true),
  )
  const put = globalThis.__colsChamadas.find(
    (c) => c.method === "PUT" && c.path.endsWith("/usuario"),
  )!
  expect(put.body).toEqual({ usuarioId: 42 })
  await waitFor(() => expect(screen.getByTestId("col-vinculo-401")).toHaveTextContent("Vinculado #42"))
})

it("desvincula com {usuarioId: null} e mantém o cadastro na lista", async () => {
  montarBundle({ listaDepoisUpdate: [{ ...COLAB_VINCULADO, usuarioId: null }] })
  renderTela()
  await screen.findByTestId("col-item-400")

  await userEvent.click(screen.getByTestId("col-desvincular-400"))

  await waitFor(() =>
    expect(
      globalThis.__colsChamadas.some(
        (c) =>
          c.method === "PUT" &&
          c.path === "/gestao-de-tarefas-global/admin/colaboradores/400/usuario" &&
          c.body?.usuarioId === null,
      ),
    ).toBe(true),
  )
  expect(await screen.findByTestId("cols-sucesso")).toHaveTextContent(
    'Vínculo com o usuário removido de "Alexandre Torqueti"',
  )
  await waitFor(() => expect(screen.getByTestId("col-vinculo-400")).toHaveTextContent("Desvinculado"))
  expect(screen.getByTestId("col-item-400")).toBeInTheDocument()
})

it("busca curta avisa sem chamar a API (mesma barreira do service)", async () => {
  montarBundle()
  renderTela()
  await screen.findByTestId("col-item-401")

  await userEvent.click(screen.getByTestId("col-vincular-401"))
  await userEvent.type(screen.getByLabelText("Buscar usuário (nome, username ou e-mail)"), "m")
  await userEvent.click(screen.getByRole("button", { name: /Buscar/ }))

  expect(await screen.findByTestId("cols-busca-erro")).toHaveTextContent(
    "A busca de usuários vinculáveis exige ao menos 2 caracteres.",
  )
  expect(
    globalThis.__colsChamadas.some((c) => c.path.includes("usuarios-candidatos")),
  ).toBe(false)
})

it("erro de carga literal + 'Tentar novamente' recarrega; vazio orientado", async () => {
  let falha = true
  const request = vi.fn(() => {
    if (falha) {
      return Promise.reject(
        new Error("Usuário autenticado no projeto não tem colaborador ativo."),
      )
    }
    return Promise.resolve([])
  })
  globalThis.__colsBundle = { http: { request }, getAccessToken: () => "t" }
  const { rerender } = render(
    <BibliotecaThemeProvider>
      <ColaboradoresScreen />
    </BibliotecaThemeProvider>,
  )

  const erro = await screen.findByTestId("cols-erro")
  expect(erro).toHaveTextContent("Usuário autenticado no projeto não tem colaborador ativo.")
  falha = false
  await userEvent.click(within(erro).getByRole("button", { name: /Tentar novamente/ }))
  await waitFor(() => expect(screen.getByTestId("cols-vazio")).toBeInTheDocument())
  rerender(
    <BibliotecaThemeProvider>
      <ColaboradoresScreen />
    </BibliotecaThemeProvider>,
  )
})

it("responsivo ~360px: página e diálogo sem min-width fixo ofensivo", async () => {
  montarBundle()
  const { container } = renderTela()
  await screen.findByTestId("col-item-400")

  esperarSemMinWidthForaDeMedia(container, LIMITE_CONTEUDO_PAGINA_XS)

  await userEvent.click(screen.getByTestId("col-editar-400"))
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument())
  esperarSemMinWidthForaDeMedia(screen.getByRole("dialog"), LIMITE_CONTEUDO_DIALOG_XS)
})
