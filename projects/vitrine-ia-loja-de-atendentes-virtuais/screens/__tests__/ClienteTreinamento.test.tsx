// @vitest-environment jsdom
/**
 * ClienteTreinamento — tela custom «Treinamento» (tarefa "Ambiente
 * Administrativo do Cliente", subtarefa 5).
 *
 * Prova os critérios de aceite:
 * - registry: a chave de `customScreens` É o `componentId` exportado pela
 *   tela (padrão registry.ts do projeto);
 * - config: grupo "Cliente" com rota `treinamento` custom + roleFilter
 *   ["visualizador"], e o config continua válido contra o zod de shared
 *   (o import já executa o .parse da fonte);
 * - fluxo completo: enviar texto → POST responde 'pendente' (fire-and-forget
 *   do backend) → a tela sincroniza e o item aparece 'sincronizado';
 *   anexar .txt idem; anexar .pdf é BLOQUEADO no front sem nenhuma
 *   requisição (a rejeição server-side do contorno é provada na suíte do
 *   api-client/subtarefa 4);
 * - lista/refetch via api-client apenas: tráfego passa pelo bundle mockado,
 *   fetch global nunca é chamado;
 * - «Sincronizar» por item e «Sincronizar todos» refletem o status devolvido
 *   pelo servidor;
 * - visualizador vê "Treinamento" no menu; admin NÃO vê.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import {
  clearCustomScreens,
  GeradorSistema,
  registerCustomScreens,
} from "@biblioteca-global/ui"
import { ApiClientError } from "@biblioteca-global/api-client"
import {
  geradorSistemaConfigSchema,
  type VitrineClienteTreinamentoItem,
} from "@biblioteca-global/shared"
import type { CadastroDataSource } from "@biblioteca-global/shared"
import { config } from "../../config"
import ClienteTreinamento, { componentId } from "../cliente-treinamento"
import { customScreens } from "../registry"

interface Chamada {
  method: string
  path: string
  body?: unknown
  auth?: string
}

const MENSAGEM_TXT_ONLY =
  "Tipo de arquivo não permitido. Aceito: TXT (texto puro, extensão .txt)."

function itemBase(
  id: number,
  overrides: Partial<VitrineClienteTreinamentoItem> = {},
): VitrineClienteTreinamentoItem {
  return {
    id,
    pedidoId: 77,
    tipoConteudo: "texto_livre",
    conteudo: `treinamento ${id}`,
    nomeOriginal: null,
    statusSync: "sincronizado",
    createdAt: "2026-12-10T12:00:00.000Z",
    ...overrides,
  }
}

const estado = vi.hoisted(() => ({
  chamadas: [] as Chamada[],
  itens: [] as unknown[],
  /** Quando true, o próximo /sincronizar marca 'falha' (caminho de erro). */
  sincronizarFalha: false,
}))

// Backend fake de /vitrine/cliente/treinamentos (subtask 4) — mesma forma de
// resposta ({ itens }), mesma regra de whitelist .txt e mesmo comportamento
// fire-and-forget: POST persiste 'pendente'; /sincronizar aguarda e devolve o
// status final. O bundle é ESTÁVEL (cache no fechamento) como no app real
// (padrão ClienteMeusDados.test).
vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: {
    http: {
      request: (
        m: string,
        p: string,
        o?: { body?: unknown; auth?: string },
      ) => Promise<unknown>
    }
  } | null = null
  const request = async (
    method: string,
    path: string,
    opts?: { body?: unknown; auth?: string },
  ): Promise<unknown> => {
    estado.chamadas.push({ method, path, body: opts?.body, auth: opts?.auth })
    const listar = () => ({ itens: estado.itens.map((i) => ({ ...(i as object) })) })
    if (path === "/vitrine/cliente/treinamentos" && method === "GET") {
      return listar()
    }
    if (path === "/vitrine/cliente/treinamentos" && method === "POST") {
      const corpo = (opts?.body ?? {}) as { conteudo?: unknown }
      if (typeof corpo.conteudo !== "string" || corpo.conteudo.trim() === "") {
        throw new ApiClientError(400, "HTTP_400", "O treinamento não pode ser texto vazio.")
      }
      if ("pedidoId" in corpo) {
        throw new ApiClientError(400, "HTTP_400", "Campo não permitido: pedidoId")
      }
      estado.itens.push(
        itemBase(estado.itens.length + 1, {
          tipoConteudo: "texto_livre",
          conteudo: corpo.conteudo,
          statusSync: "pendente",
        }),
      )
      return listar()
    }
    if (path === "/vitrine/cliente/treinamentos/upload" && method === "POST") {
      const form = opts?.body
      if (!(form instanceof FormData)) {
        throw new ApiClientError(400, "HTTP_400", "Arquivo recebido sem conteúdo")
      }
      const arquivo = form.get("arquivo") as File | null
      if (!arquivo) {
        throw new ApiClientError(400, "HTTP_400", "Arquivo recebido sem conteúdo")
      }
      // Whitelist server-side (subtask 4): a extensão É o contrato.
      if (!/\.txt$/i.test(arquivo.name)) {
        throw new ApiClientError(400, "HTTP_400", MENSAGEM_TXT_ONLY)
      }
      const texto = await arquivo.text()
      if (!texto.trim()) {
        throw new ApiClientError(400, "HTTP_400", `Arquivo "${arquivo.name}" está vazio.`)
      }
      estado.itens.push(
        itemBase(estado.itens.length + 1, {
          tipoConteudo: "txt",
          conteudo: texto,
          nomeOriginal: arquivo.name,
          statusSync: "pendente",
        }),
      )
      return listar()
    }
    if (path === "/vitrine/cliente/treinamentos/sincronizar" && method === "POST") {
      const status = estado.sincronizarFalha ? "falha" : "sincronizado"
      for (const item of estado.itens) {
        (item as { statusSync: string }).statusSync = status
      }
      return listar()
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

/** Monta o sistema e navega até «Treinamento» pelo menu (perfil dado). */
async function abrirTreinamento(perfil: "admin" | "visualizador"): Promise<void> {
  render(
    <GeradorSistema
      config={config}
      perfil={perfil}
      runtime={{ getDataSource: () => dataSourceFake() }}
    />,
  )
  await userEvent.click(screen.getByRole("button", { name: "Abrir menu" }))
  await userEvent.click(await screen.findByRole("button", { name: "Treinamento" }))
  // Drawer em saída mantém aria-hidden nos irmãos por ~225 ms; a heading
  // marca o fim da transição (padrão ClienteMeusDados.test).
  await screen.findByRole("heading", { name: "Treinamento" })
}

function arquivoInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error("input[type=file] ausente na tela Treinamento")
  return input
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  estado.chamadas.length = 0
  estado.itens.length = 0
  estado.sincronizarFalha = false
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

describe("registry + config (contrato da subtarefa 5)", () => {
  it("registra a tela pelo componentId exportado (padrão registry.ts)", () => {
    expect(customScreens[componentId]).toBe(ClienteTreinamento)
  })

  it("config continua válido contra o zod de shared e declara a rota do cliente", () => {
    expect(geradorSistemaConfigSchema.safeParse(config).success).toBe(true)
    const grupo = config.groups.find((g) => g.id === "cliente")
    expect(grupo, "grupo Cliente deve existir").toBeDefined()
    const item = grupo?.items.find((i) => i.id === "treinamento")
    expect(item?.label).toBe("Treinamento")
    expect(item?.path).toBe("treinamento")
    expect(item?.roleFilter).toEqual(["visualizador"])
    expect(item?.screen).toEqual({ kind: "custom", componentId })
  })
})

describe("ClienteTreinamento em runtime (perfil visualizador)", () => {
  it("carrega a lista via api-client (GET com auth access) e nunca por fetch", async () => {
    estado.itens.push(itemBase(1, { conteudo: "Política de trocas da loja" }))
    await abrirTreinamento("visualizador")

    expect(await screen.findByText("Política de trocas da loja")).toBeInTheDocument()
    const get = estado.chamadas.find(
      (c) => c.method === "GET" && c.path === "/vitrine/cliente/treinamentos",
    )
    expect(get).toMatchObject({ auth: "access" })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("fluxo texto: enviar → 'sincronizado' na lista (POST + sincronização)", async () => {
    await abrirTreinamento("visualizador")
    expect(screen.getByText("Nenhum treinamento enviado ainda.")).toBeInTheDocument()

    const campo = screen.getByLabelText("Novo treinamento (texto)")
    await userEvent.type(campo, "Horário de atendimento: 9h às 18h")
    await userEvent.click(screen.getByRole("button", { name: "Enviar texto" }))

    // POST cria 'pendente' (fire-and-forget do back); a tela sincroniza e o
    // item aparece 'sincronizado' sem ação extra do usuário.
    expect(await screen.findByText("Horário de atendimento: 9h às 18h")).toBeInTheDocument()
    expect(await screen.findByText("Sincronizado")).toBeInTheDocument()
    expect(
      await screen.findByText("Treinamentos sincronizados com o agente."),
    ).toBeInTheDocument()

    const post = estado.chamadas.find(
      (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos",
    )
    expect(post).toMatchObject({ auth: "access", body: { conteudo: "Horário de atendimento: 9h às 18h" } })
    expect(
      estado.chamadas.some(
        (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos/sincronizar",
      ),
    ).toBe(true)
    expect(fetchSpy).not.toHaveBeenCalled()
    // Campo limpo após envio bem-sucedido.
    expect((screen.getByLabelText("Novo treinamento (texto)") as HTMLTextAreaElement).value).toBe("")
  })

  it("fluxo upload .txt: anexar → item 'txt' sincronizado com nome do arquivo", async () => {
    await abrirTreinamento("visualizador")

    const arquivo = new File(["Regras de desconto de fim de ano"], "regras.txt", {
      type: "text/plain",
    })
    fireEvent.change(arquivoInput(), { target: { files: [arquivo] } })

    expect(await screen.findByText("Regras de desconto de fim de ano")).toBeInTheDocument()
    expect(screen.getByText("regras.txt")).toBeInTheDocument()
    expect(screen.getByText("Arquivo .txt")).toBeInTheDocument()
    expect(await screen.findByText("Sincronizado")).toBeInTheDocument()

    const upload = estado.chamadas.find(
      (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos/upload",
    )
    expect(upload).toBeDefined()
    expect(upload?.body).toBeInstanceOf(FormData)
    expect((upload?.body as FormData).get("arquivo")).toBeInstanceOf(File)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it(".pdf é bloqueado no front: Alert canônico e NENHUMA requisição de upload", async () => {
    await abrirTreinamento("visualizador")

    const pdf = new File(["%PDF-1.7"], "contrato.pdf", { type: "application/pdf" })
    fireEvent.change(arquivoInput(), { target: { files: [pdf] } })

    expect(await screen.findByText(MENSAGEM_TXT_ONLY)).toBeInTheDocument()
    expect(
      estado.chamadas.some((c) => c.path === "/vitrine/cliente/treinamentos/upload"),
    ).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("botão 'Sincronizar' por item reflete status novo; 'Sincronizar todos' idem", async () => {
    estado.itens.push(
      itemBase(1, { conteudo: "Item com falha", statusSync: "falha" }),
      itemBase(2, { conteudo: "Item pendente", statusSync: "pendente" }),
    )
    await abrirTreinamento("visualizador")

    const linha1 = await screen.findByTestId("treinamento-item-1")
    expect(within(linha1).getByText("Falha")).toBeInTheDocument()

    await userEvent.click(within(linha1).getByRole("button", { name: "Sincronizar" }))
    expect(
      await within(screen.getByTestId("treinamento-item-1")).findByText("Sincronizado"),
    ).toBeInTheDocument()
    // A recomposição do backend é por pedido: o outro item também converge.
    expect(
      within(screen.getByTestId("treinamento-item-2")).getByText("Sincronizado"),
    ).toBeInTheDocument()
    expect(
      estado.chamadas.filter(
        (c) => c.path === "/vitrine/cliente/treinamentos/sincronizar",
      ),
    ).toHaveLength(1)

    // Em massa com falha simulada: alerta honesto de pendências.
    estado.sincronizarFalha = true
    estado.itens.forEach((i) => ((i as { statusSync: string }).statusSync = "pendente"))
    await userEvent.click(screen.getByRole("button", { name: "Sincronizar todos" }))
    // scoped na linha: apos a falha em massa, AMBAS as linhas mostram "Falha"
    // (query global seria ambigua).
    expect(
      await within(screen.getByTestId("treinamento-item-1")).findByText("Falha"),
    ).toBeInTheDocument()
    expect(
      await screen.findByText(/Sincronização concluída com pendências/),
    ).toBeInTheDocument()
  })

  it("texto vazio/sozinho-espaço: botão desabilitado e nenhuma requisição sai", async () => {
    await abrirTreinamento("visualizador")
    const campo = screen.getByLabelText("Novo treinamento (texto)")
    await userEvent.type(campo, "   ")
    expect(screen.getByRole("button", { name: "Enviar texto" })).toBeDisabled()
    await userEvent.type(campo, "x")
    expect(screen.getByRole("button", { name: "Enviar texto" })).toBeEnabled()
    expect(
      estado.chamadas.some(
        (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos",
      ),
    ).toBe(false)
  })
})

describe("roleFilter do grupo Cliente", () => {
  it("admin NÃO vê 'Treinamento' (rota exclusiva do perfil do cliente)", async () => {
    render(
      <GeradorSistema
        config={config}
        perfil="admin"
        runtime={{ getDataSource: () => dataSourceFake() }}
      />,
    )
    await userEvent.click(screen.getByRole("button", { name: "Abrir menu" }))
    await screen.findByRole("button", { name: "Planos" })
    expect(
      screen.queryByRole("button", { name: "Treinamento" }),
    ).not.toBeInTheDocument()
  })
})
