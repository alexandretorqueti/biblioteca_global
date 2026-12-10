// @vitest-environment jsdom
/**
 * ClienteMeusDados — tela custom «Meus Dados» (tarefa "Ambiente
 * Administrativo do Cliente", subtarefa 3).
 *
 * Prova os critérios de aceite:
 * - registry: a chave de `customScreens` É o `componentId` exportado pela
 *   tela (padrão registry.ts do projeto);
 * - config: grupo "Cliente" com rota `meus-dados` custom + roleFilter
 *   ["visualizador"], e o config continua válido contra o zod de shared
 *   (o import já executa o .parse da fonte);
 * - visualizador: o menu mostra "Meus Dados" e a rota renderiza o formulário
 *   com os dados atuais vindos do self-service (GET /auth/perfil); cpf
 *   somente leitura;
 * - salvar reflete no GET seguinte (store fake do backend persiste o PATCH;
 *   remontagem lê os dados novos);
 * - UI não fala HTTP diretamente: todo tráfego passa pelo bundle mockado
 *   (api-client) e o fetch global nunca é chamado;
 * - guards do backend (409 e-mail em uso) aparecem como Alert do servidor;
 * - seção «Senha» (task-p16-1262 subtarefa 3): os dois modos guiados por
 *   `temSenha` ("Alterar senha" + "Esqueci minha senha" / "Definir senha" sem
 *   via senha-atual), caminho feliz do changePassword, fluxo completo
 *   requestCode→resetPassword com limpeza de campos, mensagens de erro do
 *   backend preservadas e validações client-side (mín. 8 / coincide) sem HTTP.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import {
  clearCustomScreens,
  GeradorSistema,
  registerCustomScreens,
} from "@biblioteca-global/ui"
import { ApiClientError, AuthClient } from "@biblioteca-global/api-client"
import { geradorSistemaConfigSchema } from "@biblioteca-global/shared"
import type { CadastroDataSource } from "@biblioteca-global/shared"
import { config } from "../../config"
import ClienteMeusDados, { componentId } from "../cliente-meus-dados"
import { customScreens } from "../registry"

interface Chamada {
  method: string
  path: string
  body?: unknown
  auth?: string
}

const PERFIL_INICIAL: Record<string, unknown> = {
  nome: "Ana Souza",
  username: null,
  email: "ana@exemplo.com",
  telefone: "(11) 97777-1234",
  cpf: "***.456.789-**",
  createdAt: "2026-12-01T12:00:00.000Z",
  temSenha: true,
}

const estado = vi.hoisted(() => ({
  chamadas: [] as Chamada[],
  perfil: {
    nome: "Ana Souza",
    username: null,
    email: "ana@exemplo.com",
    telefone: "(11) 97777-1234",
    cpf: "***.456.789-**",
    createdAt: "2026-12-01T12:00:00.000Z",
    temSenha: true,
  } as Record<string, unknown>,
}))

// Backend fake de /auth/perfil (subtask 2) — whitelist strict + 409 de
// unicidade de e-mail, como no serviço real. O bundle é ESTÁVEL (cache no
// fechamento) como no app real: bundle novo por render re-dispara a carga do
// perfil e reseta o formulário a cada tecla (padrão AgentePublica.test).
vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: { http: { request: (m: string, p: string, o?: { body?: unknown; auth?: string }) => Promise<unknown> } } | null = null
  const request = async (
    method: string,
    path: string,
    opts?: { body?: unknown; auth?: string },
  ): Promise<unknown> => {
    estado.chamadas.push({
      method,
      path,
      body: opts?.body,
      auth: opts?.auth,
    })
    if (path === "/auth/perfil" && method === "GET") {
      return { ...estado.perfil }
    }
    if (path === "/auth/perfil" && method === "PATCH") {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      for (const chave of Object.keys(body)) {
        if (!["nome", "telefone", "email"].includes(chave)) {
          // DTO strict do shared → 400 se a UI tentasse enviar outro campo.
          throw new ApiClientError(400, "HTTP_400", `Campo não permitido: ${chave}`)
        }
      }
      if (body.email === "em-uso@exemplo.com") {
        throw new ApiClientError(409, "HTTP_409", "E-mail já cadastrado")
      }
      Object.assign(estado.perfil, body)
      return { ...estado.perfil }
    }
    // Backend fake da subtarefa 1 (task-p16-1262) — mesmas guards do serviço.
    if (path === "/auth/request-code" && method === "POST") {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      if (typeof body.email !== "string" || Object.keys(body).length !== 1) {
        throw new ApiClientError(400, "HTTP_400", "Payload inválido")
      }
      // Sempre { ok: true } — nunca revela se a conta existe (D4).
      return { ok: true }
    }
    if (path === "/auth/change-password" && method === "POST") {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      if (Object.keys(body).sort().join(",") !== "novaSenha,senhaAtual") {
        throw new ApiClientError(400, "HTTP_400", "Payload inválido")
      }
      if (body.senhaAtual !== "senha-atual") {
        throw new ApiClientError(400, "HTTP_400", "Senha atual incorreta")
      }
      if (String(body.novaSenha ?? "").length < 8) {
        throw new ApiClientError(400, "HTTP_400", "A senha deve ter pelo menos 8 caracteres.")
      }
      return { ok: true }
    }
    if (path === "/auth/reset-password" && method === "POST") {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      if (Object.keys(body).sort().join(",") !== "codigo,novaSenha") {
        throw new ApiClientError(400, "HTTP_400", "Payload inválido")
      }
      if (body.codigo !== "123456") {
        throw new ApiClientError(401, "HTTP_401", "Código inválido ou expirado")
      }
      if (String(body.novaSenha ?? "").length < 8) {
        throw new ApiClientError(400, "HTTP_400", "A senha deve ter pelo menos 8 caracteres.")
      }
      estado.perfil.temSenha = true
      return { ok: true }
    }
    throw new Error(`rota inesperada no teste: ${method} ${path}`)
  }
  return { useApi: () => (bundle ??= { http: { request } }) }
})

function dataSourceFake(): CadastroDataSource<Record<string, unknown>> {
  return {
    list: async () => [],
    create: async (values) => ({ id: 1, ...values }),
    update: async (row, values) => ({ ...row, ...values }),
    remove: async () => undefined,
    getRowId: (row) => Number(row.id),
  }
}

/** Monta o sistema com o perfil dado e navega até «Meus Dados» pelo menu. */
async function abrirMeusDados(perfil: "admin" | "visualizador"): Promise<void> {
  render(
    <GeradorSistema
      config={config}
      perfil={perfil}
      runtime={{ getDataSource: () => dataSourceFake() }}
    />,
  )
  // jsdom resolve useMediaQuery(md) como false → Drawer temporary fechado;
  // abrir o menu é o caminho real do usuário (padrão MenuAdministracao).
  await userEvent.click(screen.getByRole("button", { name: "Abrir menu" }))
  await userEvent.click(await screen.findByRole("button", { name: "Meus Dados" }))
  // O Drawer em saída mantém aria-hidden nos irmãos por ~225 ms; aguardar a
  // heading da tela garante consultas de role acessíveis a partir daqui.
  await screen.findByRole("heading", { name: "Meus Dados" })
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  estado.chamadas.length = 0
  Object.assign(estado.perfil, PERFIL_INICIAL)
  registerCustomScreens(customScreens)
  fetchSpy = vi.fn()
  vi.stubGlobal("fetch", fetchSpy)
})

afterEach(() => {
  clearCustomScreens()
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  estado.chamadas.length = 0
})

describe("registry + config (contrato da subtarefa 3)", () => {
  it("registra a tela pelo componentId exportado (padrão registry.ts)", () => {
    expect(customScreens[componentId]).toBe(ClienteMeusDados)
  })

  it("config continua válido contra o zod de shared e declara a rota do cliente", () => {
    expect(geradorSistemaConfigSchema.safeParse(config).success).toBe(true)
    const grupo = config.groups.find((g) => g.id === "cliente")
    expect(grupo, "grupo Cliente deve existir").toBeDefined()
    const item = grupo?.items.find((i) => i.id === "meus-dados")
    expect(item?.path).toBe("meus-dados")
    expect(item?.roleFilter).toEqual(["visualizador"])
    expect(item?.screen).toEqual({ kind: "custom", componentId })
  })
})

describe("ClienteMeusDados em runtime (perfil visualizador)", () => {
  it("renderiza o formulário com os dados atuais do self-service e cpf readonly", async () => {
    await abrirMeusDados("visualizador")

    expect(await screen.findByDisplayValue("Ana Souza")).toBeInTheDocument()
    expect(screen.getByDisplayValue("ana@exemplo.com")).toBeInTheDocument()
    expect(screen.getByDisplayValue("(11) 97777-1234")).toBeInTheDocument()
    expect(screen.getByDisplayValue("***.456.789-**")).toBeDisabled()

    // Transporte exclusivo via api-client (bundle do projeto), auth access.
    const get = estado.chamadas.find(
      (c) => c.method === "GET" && c.path === "/auth/perfil",
    )
    expect(get).toMatchObject({ auth: "access" })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("salvar envia apenas a whitelist e reflete no GET seguinte", async () => {
    await abrirMeusDados("visualizador")

    const nome = await screen.findByDisplayValue("Ana Souza")
    await userEvent.clear(nome)
    await userEvent.type(nome, "Ana Pinto")
    await userEvent.click(await screen.findByRole("button", { name: "Salvar" }))
    expect(
      await screen.findByText("Dados atualizados com sucesso."),
    ).toBeInTheDocument()

    const patch = estado.chamadas.find((c) => c.method === "PATCH")
    expect(patch).toMatchObject({ path: "/auth/perfil", auth: "access" })
    // Whitelist estrita: cpf/username nunca saem (DTO strict do back).
    expect(patch?.body).toEqual({
      nome: "Ana Pinto",
      telefone: "(11) 97777-1234",
      email: "ana@exemplo.com",
    })
    expect(fetchSpy).not.toHaveBeenCalled()

    // GET seguinte (remontagem) vem do backend fake já atualizado.
    cleanup()
    estado.chamadas.length = 0
    await abrirMeusDados("visualizador")
    expect(await screen.findByDisplayValue("Ana Pinto")).toBeInTheDocument()
  })

  it("guarda do backend (409 e-mail em uso) aparece como Alert do servidor", async () => {
    await abrirMeusDados("visualizador")

    const email = await screen.findByDisplayValue("ana@exemplo.com")
    await userEvent.clear(email)
    await userEvent.type(email, "em-uso@exemplo.com")
    await userEvent.click(await screen.findByRole("button", { name: "Salvar" }))

    expect(await screen.findByText("E-mail já cadastrado")).toBeInTheDocument()
    // O valor do formulário não foi corrompido pela falha.
    expect(screen.getByDisplayValue("Ana Souza")).toBeInTheDocument()
  })
})

describe("roleFilter do grupo Cliente", () => {
  it("admin NÃO vê 'Meus Dados' (rota exclusiva do perfil do cliente)", async () => {
    render(
      <GeradorSistema
        config={config}
        perfil="admin"
        runtime={{ getDataSource: () => dataSourceFake() }}
      />,
    )
    await userEvent.click(screen.getByRole("button", { name: "Abrir menu" }))
    // Menu aberto com os demais itens; a rota filtrada não entra no DOM.
    await screen.findByRole("button", { name: "Planos" })
    expect(
      screen.queryByRole("button", { name: "Meus Dados" }),
    ).not.toBeInTheDocument()
  })
})

describe("Seção Senha — modos guiados por temSenha", () => {
  it("temSenha=true: título 'Alterar senha', via senha atual visível e sem campo de código antes do link", async () => {
    await abrirMeusDados("visualizador")

    expect(await screen.findByText("Alterar senha")).toBeInTheDocument()
    const secao = within(screen.getByTestId("secao-senha"))
    expect(secao.getByLabelText("Senha atual")).toBeInTheDocument()
    expect(secao.getByLabelText("Nova senha")).toBeInTheDocument()
    expect(secao.getByLabelText("Confirme a senha")).toBeInTheDocument()
    // A via (b) só abre pelo link — e-mail/código ainda não estão no DOM.
    expect(secao.queryByLabelText("E-mail")).not.toBeInTheDocument()
    expect(secao.getByRole("button", { name: "Esqueci minha senha" })).toBeInTheDocument()
  })

  it("temSenha=false: título 'Definir senha', via 'senha atual' oculta e fluxo por código exposto", async () => {
    Object.assign(estado.perfil, { temSenha: false })
    await abrirMeusDados("visualizador")

    expect(await screen.findByText("Definir senha")).toBeInTheDocument()
    const secao = within(screen.getByTestId("secao-senha"))
    expect(secao.queryByLabelText("Senha atual")).not.toBeInTheDocument()
    expect(secao.queryByRole("button", { name: "Esqueci minha senha" })).not.toBeInTheDocument()
    expect(secao.getByRole("button", { name: "Enviar código" })).toBeInTheDocument()
  })
})

describe("Seção Senha — via (a) alterar com a senha atual", () => {
  it("caminho feliz: AuthClient.changePassword com senha atual + nova, sucesso sem recarregar", async () => {
    const spy = vi.spyOn(AuthClient.prototype, "changePassword")
    await abrirMeusDados("visualizador")

    const secao = within(screen.getByTestId("secao-senha"))
    await userEvent.type(secao.getByLabelText("Senha atual"), "senha-atual")
    await userEvent.type(secao.getByLabelText("Nova senha"), "senha-nova-123")
    await userEvent.type(secao.getByLabelText("Confirme a senha"), "senha-nova-123")
    await userEvent.click(secao.getByRole("button", { name: "Salvar nova senha" }))

    expect(await screen.findByText("Senha alterada com sucesso.")).toBeInTheDocument()
    // Uso do método do AuthClient (contrato da subtask 1) — nunca fetch.
    expect(spy).toHaveBeenCalledWith({
      senhaAtual: "senha-atual",
      novaSenha: "senha-nova-123",
    })
    const chamada = estado.chamadas.find((c) => c.path === "/auth/change-password")
    expect(chamada).toMatchObject({ method: "POST", auth: "access" })
    // A confirmação é client-side: não viaja no payload.
    expect(chamada?.body).toEqual({ senhaAtual: "senha-atual", novaSenha: "senha-nova-123" })
    // Campos limpos após o sucesso.
    expect(secao.getByLabelText("Senha atual")).toHaveValue("")
    expect(secao.getByLabelText("Nova senha")).toHaveValue("")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("erro do backend preservado: 400 'Senha atual incorreta' exibido em Alert", async () => {
    await abrirMeusDados("visualizador")

    const secao = within(screen.getByTestId("secao-senha"))
    await userEvent.type(secao.getByLabelText("Senha atual"), "senha-errada")
    await userEvent.type(secao.getByLabelText("Nova senha"), "senha-nova-123")
    await userEvent.type(secao.getByLabelText("Confirme a senha"), "senha-nova-123")
    await userEvent.click(secao.getByRole("button", { name: "Salvar nova senha" }))

    expect(await screen.findByText("Senha atual incorreta")).toBeInTheDocument()
    expect(screen.queryByText("Senha alterada com sucesso.")).not.toBeInTheDocument()
  })

  it("validações client-side idênticas ao AuthPanel disparam sem chamar a API", async () => {
    await abrirMeusDados("visualizador")

    const secao = within(screen.getByTestId("secao-senha"))
    await userEvent.type(secao.getByLabelText("Senha atual"), "senha-atual")
    await userEvent.type(secao.getByLabelText("Nova senha"), "curta")
    await userEvent.type(secao.getByLabelText("Confirme a senha"), "curta")
    await userEvent.click(secao.getByRole("button", { name: "Salvar nova senha" }))
    expect(await screen.findByText("A senha deve ter pelo menos 8 caracteres.")).toBeInTheDocument()

    await userEvent.clear(secao.getByLabelText("Nova senha"))
    await userEvent.type(secao.getByLabelText("Nova senha"), "senha-nova-123")
    await userEvent.click(secao.getByRole("button", { name: "Salvar nova senha" }))
    expect(await screen.findByText("As senhas não coincidem.")).toBeInTheDocument()

    // Nenhuma chamada de senha saiu da UI (validação barrou antes).
    expect(
      estado.chamadas.some((c) => c.path === "/auth/change-password"),
    ).toBe(false)
  })
})

describe("Seção Senha — via (b) redefinir por código de e-mail", () => {
  it("fluxo completo: link abre a via, requestCode (mensagem neutra) → resetPassword, campos limpos", async () => {
    const spyCode = vi.spyOn(AuthClient.prototype, "requestCode")
    const spyReset = vi.spyOn(AuthClient.prototype, "resetPassword")
    await abrirMeusDados("visualizador")

    const secao = within(screen.getByTestId("secao-senha"))
    await userEvent.click(secao.getByRole("button", { name: "Esqueci minha senha" }))

    // Vias exclusivas (padrão AuthPanel): ao abrir (b), a via (a) sai de cena.
    expect(secao.queryByLabelText("Senha atual")).not.toBeInTheDocument()
    // E-mail pré-preenchido do perfil (dentro da seção, não no formulário).
    const campoEmail = secao.getByLabelText("E-mail")
    expect(campoEmail).toHaveValue("ana@exemplo.com")

    await userEvent.click(secao.getByRole("button", { name: "Enviar código" }))
    expect(
      await screen.findByText("Se o e-mail existir, você receberá um código."),
    ).toBeInTheDocument()
    expect(spyCode).toHaveBeenCalledWith({ email: "ana@exemplo.com" })
    const pedido = estado.chamadas.find((c) => c.path === "/auth/request-code")
    expect(pedido).toMatchObject({ method: "POST", auth: "none" })
    expect(pedido?.body).toEqual({ email: "ana@exemplo.com" })

    await userEvent.type(secao.getByLabelText("Código de 6 dígitos"), "123456")
    await userEvent.type(secao.getByLabelText("Nova senha"), "senha-nova-123")
    await userEvent.type(secao.getByLabelText("Confirme a senha"), "senha-nova-123")
    await userEvent.click(secao.getByRole("button", { name: "Redefinir senha" }))

    expect(await screen.findByText("Senha redefinida com sucesso.")).toBeInTheDocument()
    expect(spyReset).toHaveBeenCalledWith({ codigo: "123456", novaSenha: "senha-nova-123" })
    const reset = estado.chamadas.find((c) => c.path === "/auth/reset-password")
    expect(reset).toMatchObject({ method: "POST", auth: "access" })
    // O e-mail alvo NUNCA sai do cliente no reset (resolvido pelo sub no back).
    expect(reset?.body).toEqual({ codigo: "123456", novaSenha: "senha-nova-123" })
    // Após sucesso: campos limpos, fluxo volta ao passo de envio — sem
    // recarregar a página (form principal permanece montado).
    expect(secao.queryByLabelText("Código de 6 dígitos")).not.toBeInTheDocument()
    expect(screen.getByDisplayValue("Ana Souza")).toBeInTheDocument()
    await userEvent.click(secao.getByRole("button", { name: "Enviar código" }))
    expect(secao.getByLabelText("Código de 6 dígitos")).toHaveValue("")
    expect(secao.getByLabelText("Nova senha")).toHaveValue("")
    expect(secao.getByLabelText("Confirme a senha")).toHaveValue("")
    // Voltar restitui a via (a).
    await userEvent.click(secao.getByRole("button", { name: "Voltar para alterar senha" }))
    expect(secao.getByLabelText("Senha atual")).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("erro do backend preservado: 401 'Código inválido ou expirado'", async () => {
    await abrirMeusDados("visualizador")

    const secao = within(screen.getByTestId("secao-senha"))
    await userEvent.click(secao.getByRole("button", { name: "Esqueci minha senha" }))
    await userEvent.click(secao.getByRole("button", { name: "Enviar código" }))
    await screen.findByText("Se o e-mail existir, você receberá um código.")

    await userEvent.type(secao.getByLabelText("Código de 6 dígitos"), "000000")
    await userEvent.type(secao.getByLabelText("Nova senha"), "senha-nova-123")
    await userEvent.type(secao.getByLabelText("Confirme a senha"), "senha-nova-123")
    await userEvent.click(secao.getByRole("button", { name: "Redefinir senha" }))

    expect(await screen.findByText("Código inválido ou expirado")).toBeInTheDocument()
    expect(screen.queryByText("Senha redefinida com sucesso.")).not.toBeInTheDocument()
  })

  it("modo 'Definir senha' (temSenha=false): fluxo código funciona sem via senha atual", async () => {
    Object.assign(estado.perfil, { temSenha: false })
    await abrirMeusDados("visualizador")

    const secao = within(screen.getByTestId("secao-senha"))
    expect(secao.queryByLabelText("Senha atual")).not.toBeInTheDocument()

    await userEvent.click(secao.getByRole("button", { name: "Enviar código" }))
    expect(
      await screen.findByText("Se o e-mail existir, você receberá um código."),
    ).toBeInTheDocument()
    await userEvent.type(secao.getByLabelText("Código de 6 dígitos"), "123456")
    await userEvent.type(secao.getByLabelText("Nova senha"), "minha-senha-1")
    await userEvent.type(secao.getByLabelText("Confirme a senha"), "minha-senha-1")
    await userEvent.click(secao.getByRole("button", { name: "Redefinir senha" }))

    expect(await screen.findByText("Senha redefinida com sucesso.")).toBeInTheDocument()
    const reset = estado.chamadas.find((c) => c.path === "/auth/reset-password")
    expect(reset?.body).toEqual({ codigo: "123456", novaSenha: "minha-senha-1" })
  })
})
