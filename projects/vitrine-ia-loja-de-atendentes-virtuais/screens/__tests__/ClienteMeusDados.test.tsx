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
 * - guards do backend (409 e-mail em uso) aparecem como Alert do servidor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import {
  clearCustomScreens,
  GeradorSistema,
  registerCustomScreens,
} from "@biblioteca-global/ui"
import { ApiClientError } from "@biblioteca-global/api-client"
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
