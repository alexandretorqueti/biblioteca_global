// @vitest-environment jsdom
/**
 * Tela «WhatsApp» do CLIENTE da vitrine (tarefa "Associação ao WhatsApp",
 * subtarefa 6).
 *
 * Prova os critérios de aceite:
 * - cliente logado vê o menu «WhatsApp» no grupo Cliente e a tela reflete o
 *   estado real (GET) — navegando pelo menu real do GeradorSistema;
 * - identidade NUNCA sai no payload: as três rotas usam o token da sessão
 *   (`auth: "access"`) sem agenteId/pedidoId/e-mail;
 * - 'pendente' gera QR (POST) com instruções e chip 'qr_gerado'; poll a cada
 *   3 s só em qr_gerado, parando no estado terminal (pareado) e expirando o
 *   QR localmente sem requisição extra;
 * - 'pareado' mostra a ação desabilitada com explicação do conflito 409;
 *   409 na geração mostra o motivo do servidor e sincroniza;
 * - 404 (nenhum atendente ativo) vira mensagem clara, sem editor;
 * - alcance com os 3 radios do contrato shared: 'lista_negra' sem número é
 *   recusada inline (nenhuma requisição), com número salva via PUT e exibe a
 *   lista persistida no eco; whitelist e 'todos' continuam funcionais com o
 *   body strict de cada modo;
 * - HTTP exclusivamente via api-client (fetchSpy nunca chamado).
 */
import "@testing-library/jest-dom/vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BibliotecaThemeProvider,
  clearCustomScreens,
  GeradorSistema,
  registerCustomScreens,
} from "@biblioteca-global/ui"
import { ApiClientError } from "@biblioteca-global/api-client"
import type { CadastroDataSource } from "@biblioteca-global/shared"
import { config } from "../../config"
import ClienteWhatsApp, { componentId } from "../cliente-whatsapp"
import { customScreens } from "../registry"

type StatusPareamento = "pendente" | "qr_gerado" | "pareado" | "expirado"
type Alcance = "todos" | "whitelist" | "lista_negra"

interface Chamada {
  method: string
  path: string
  body?: unknown
  auth?: string
}

const QR_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="

const estado = vi.hoisted(() => ({
  chamadas: [] as Chamada[],
  pareamento: {
    statusPareamento: "pendente" as StatusPareamento,
    qr: null as string | null,
    expiresAt: null as string | null,
  },
  persistido: {
    alcance: "todos" as Alcance,
    numerosPermitidos: null as string[] | null,
    numerosBloqueados: null as string[] | null,
  },
  /** Override bruto da próxima fila de GET (sequências de poll). */
  filaGet: [] as unknown[],
  erroConsultar: null as { status: number; code: string; message: string } | null,
  erroQr: null as { status: number; code: string; message: string } | null,
  /** Simula erro fabricado por OUTRA cópia do módulo (instanceof cru falha). */
  erroQrForaDaClasse: null as { status: number; code: string; message: string } | null,
  /** Simula rejeição de transporte (TypeError de fetch). */
  erroQrTransporte: false,
  erroAlcance: null as { status: number; code: string; message: string } | null,
}))

// Backend fake das três rotas do cliente (subtarefa 4): mesmo contrato
// strict das respostas, mesma semântica do definirAlcance (cada modo carrega
// só a própria lista; o eco é o estado persistido). O bundle é ESTÁVEL como
// no app real (padrão ClienteTreinamento/ClienteMeusDados).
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
    const rota = path.match(/^\/vitrine\/cliente\/whatsapp(\/qr|\/alcance)?$/)
    if (!rota) return null
    const sufixo = rota[1]
    if (!sufixo && method === "GET") {
      if (estado.filaGet.length > 0) return estado.filaGet.shift()
      if (estado.erroConsultar) {
        throw new ApiClientError(
          estado.erroConsultar.status,
          estado.erroConsultar.code,
          estado.erroConsultar.message,
        )
      }
      return { ...estado.pareamento, ...estado.persistido }
    }
    if (sufixo === "/qr" && method === "POST") {
      if (estado.erroQrForaDaClasse) {
        // Instância de uma «segunda cópia» da classe: mesmo name/status/code,
        // protótipo diferente → `instanceof ApiClientError` cru devolveria
        // false (bug do texto «Verifique sua internet» para 5xx do servidor).
        const c = estado.erroQrForaDaClasse
        throw Object.assign(new Error(c.message), {
          name: "ApiClientError",
          status: c.status,
          code: c.code,
        })
      }
      if (estado.erroQrTransporte) {
        throw new TypeError("Failed to fetch")
      }
      if (estado.erroQr) {
        // 409 do servidor significa «já pareado» — o estado efetivo passa a
        // pareado antes da falha, como no backend real.
        if (estado.erroQr.status === 409) {
          estado.pareamento = { statusPareamento: "pareado", qr: null, expiresAt: null }
        }
        throw new ApiClientError(estado.erroQr.status, estado.erroQr.code, estado.erroQr.message)
      }
      estado.pareamento = {
        statusPareamento: "qr_gerado",
        qr: QR_DATA_URL,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      }
      return { qr: QR_DATA_URL, expiresAt: estado.pareamento.expiresAt }
    }
    if (sufixo === "/alcance" && method === "PUT") {
      if (estado.erroAlcance) {
        throw new ApiClientError(
          estado.erroAlcance.status,
          estado.erroAlcance.code,
          estado.erroAlcance.message,
        )
      }
      const corpo = opts?.body as {
        alcance: Alcance
        numerosPermitidos?: string[]
        numerosBloqueados?: string[]
      }
      // Eco espelhando o backend real: o modo ativo carrega a própria lista;
      // as demais voltam null (limas no servidor).
      estado.persistido = {
        alcance: corpo.alcance,
        numerosPermitidos:
          corpo.alcance === "whitelist" ? (corpo.numerosPermitidos ?? null) : null,
        numerosBloqueados:
          corpo.alcance === "lista_negra" ? (corpo.numerosBloqueados ?? null) : null,
      }
      return { ...estado.persistido }
    }
    return null
  }
  return {
    useApi: () => (bundle ??= { http: { request } }),
  }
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

function renderizarTela() {
  return render(
    <BibliotecaThemeProvider>
      <ClienteWhatsApp />
    </BibliotecaThemeProvider>,
  )
}

const gets = () =>
  estado.chamadas.filter((c) => c.method === "GET" && c.path === "/vitrine/cliente/whatsapp")
/** Avança o relógio fake drenando microtasks (poll/expiration). */
async function avancar(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  estado.chamadas.length = 0
  estado.pareamento = { statusPareamento: "pendente", qr: null, expiresAt: null }
  estado.persistido = { alcance: "todos", numerosPermitidos: null, numerosBloqueados: null }
  estado.filaGet.length = 0
  estado.erroConsultar = null
  estado.erroQr = null
  estado.erroQrForaDaClasse = null
  estado.erroQrTransporte = false
  estado.erroAlcance = null
  registerCustomScreens(customScreens)
  fetchSpy = vi.fn()
  vi.stubGlobal("fetch", fetchSpy)
})

afterEach(() => {
  clearCustomScreens()
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("registry + config (contrato da subtarefa 6)", () => {
  it("registra a tela pelo componentId exportado (padrão registry.ts)", () => {
    expect(customScreens[componentId]).toBe(ClienteWhatsApp)
  })

  it("config do grupo Cliente tem o item «WhatsApp» após Treinamento, só para visualizador", () => {
    const grupo = config.groups.find((g) => g.id === "cliente")
    expect(grupo, "grupo Cliente deve existir").toBeDefined()
    const ids = (grupo?.items ?? []).map((i) => i.id)
    // 「Meus Cupons」 (tarefa 1269/S6) entra APÓS whatsapp na mesma família de
    // telas do dono (visualizador) — a ordem legada fica intacta.
    expect(ids).toEqual(["meus-dados", "treinamento", "whatsapp", "cupons"])
    const item = grupo?.items.find((i) => i.id === "whatsapp")
    expect(item?.label).toBe("WhatsApp")
    expect(item?.roleFilter).toEqual(["visualizador"])
    expect(item?.screen).toEqual({ kind: "custom", componentId: "vitrine-cliente-whatsapp" })
  })
})

describe("abertura pelo menu do cliente", () => {
  it("visualizador vê «WhatsApp» no grupo Cliente e a tela reflete o estado real (GET)", async () => {
    estado.persistido = {
      alcance: "lista_negra",
      numerosPermitidos: null,
      numerosBloqueados: ["+5521988887777"],
    }
    render(
      <GeradorSistema
        config={config}
        perfil="visualizador"
        runtime={{ getDataSource: () => dataSourceFake() }}
      />,
    )
    await userEvent.click(screen.getByRole("button", { name: "Abrir menu" }))
    await userEvent.click(await screen.findByRole("button", { name: "WhatsApp" }))
    await screen.findByRole("heading", { name: "WhatsApp" })

    // Estado efetivo veio do GET autenticado — nada no payload identifica o
    // atendente, e nenhum fetch direto foi usado.
    const chamadaGet = estado.chamadas.find((c) => c.method === "GET" && c.path === "/vitrine/cliente/whatsapp")
    expect(chamadaGet, "GET da tela deve ter ocorrido").toBeDefined()
    expect(chamadaGet?.auth).toBe("access")
    expect(chamadaGet?.body).toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()

    // Reflexo do estado real: chip + modo/capa persistidos.
    expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("Aguardando pareamento")
    expect(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    ).toBeChecked()
    expect(screen.getByTestId("lista-bloqueados")).toHaveTextContent("+5521988887777")
  })
})

describe("estados de carga", () => {
  it("404 (nenhum atendente ativo) mostra a mensagem do servidor, sem editor, e «Tentar de novo» recupera", async () => {
    estado.erroConsultar = {
      status: 404,
      code: "NOT_FOUND",
      message:
        "Nenhum atendente ativo vinculado ao seu usuário — o WhatsApp fica disponível após a entrega do agente na vitrine.",
    }
    renderizarTela()
    const aviso = await screen.findByTestId("aviso-sem-atendente")
    expect(aviso).toHaveTextContent("Nenhum atendente ativo vinculado")
    expect(screen.queryByTestId("cartao-alcance")).not.toBeInTheDocument()
    expect(screen.queryByTestId("cartao-pareamento")).not.toBeInTheDocument()

    estado.erroConsultar = null
    await userEvent.click(screen.getByTestId("botao-recarregar-sem-atendente"))
    expect(await screen.findByTestId("chip-whatsapp")).toHaveTextContent("Aguardando pareamento")
    expect(screen.getByTestId("cartao-alcance")).toBeInTheDocument()
  })

  it("erro genérico de carga vira alerta com «Tentar de novo» (nunca estado inventado)", async () => {
    estado.erroConsultar = { status: 500, code: "INTERNAL", message: "Falha no servidor" }
    renderizarTela()
    expect(await screen.findByTestId("erro-carregamento")).toHaveTextContent("Falha no servidor")
    estado.erroConsultar = null
    await userEvent.click(screen.getByTestId("botao-tentar-de-novo"))
    expect(await screen.findByTestId("cartao-pareamento")).toBeInTheDocument()
  })
})

describe("pareamento por QR", () => {
  it("pendente: chip correto e «Conectar meu WhatsApp» gera QR com instruções e aviso de validade", async () => {
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("chip-whatsapp")).toBeInTheDocument())
    expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("Aguardando pareamento")
    expect(screen.getByText(/Aparelhos conectados/)).toBeInTheDocument()

    await userEvent.click(screen.getByTestId("botao-conectar-whatsapp"))
    const img = await screen.findByTestId("imagem-qr")
    expect(img).toHaveAttribute("src", QR_DATA_URL)
    expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("QR gerado")
    expect(screen.getByTestId("aviso-validade-qr")).toHaveTextContent("expira em")
    const chamadaQr = estado.chamadas.find((c) => c.path === "/vitrine/cliente/whatsapp/qr")
    expect(chamadaQr?.method).toBe("POST")
    expect(chamadaQr?.auth).toBe("access")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("poll a cada 3 s só em qr_gerado: transiciona para 'pareado' e para no terminal", async () => {
    vi.useFakeTimers()
    try {
      estado.pareamento = {
        statusPareamento: "qr_gerado",
        qr: QR_DATA_URL,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      }
      renderizarTela()
      await avancar(0)
      expect(screen.getByTestId("imagem-qr")).toBeInTheDocument()
      expect(gets()).toHaveLength(1)
      estado.pareamento = { statusPareamento: "pareado", qr: null, expiresAt: null }
      await avancar(3_000)
      expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("WhatsApp pareado")
      expect(screen.queryByTestId("imagem-qr")).not.toBeInTheDocument()

      const aposTerminal = estado.chamadas.length
      await avancar(60_000)
      expect(estado.chamadas.length).toBe(aposTerminal)
    } finally {
      vi.useRealTimers()
    }
  })

  it("expiração local do expiresAt vira 'expirado' sem requisição extra e oferece «Regerar QR»", async () => {
    vi.useFakeTimers()
    try {
      estado.pareamento = {
        statusPareamento: "qr_gerado",
        qr: QR_DATA_URL,
        expiresAt: new Date(Date.now() + 1_000).toISOString(),
      }
      renderizarTela()
      await avancar(0)
      expect(screen.getByTestId("imagem-qr")).toBeInTheDocument()
      const getsAntes = gets().length

      await avancar(3_000)
      expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("QR expirado")
      expect(gets().length).toBe(getsAntes)

      // Sob timers fake, fireEvent + drenar microtasks substitui o userEvent
      // (padrão dos testes de poll do acompanhamento).
      fireEvent.click(screen.getByTestId("botao-regerar-qr"))
      await avancar(0)
      expect(screen.getByTestId("imagem-qr")).toHaveAttribute("src", QR_DATA_URL)
      expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("QR gerado")
    } finally {
      vi.useRealTimers()
    }
  })

  it("pareado: ação desabilitada com explicação do conflito 409", async () => {
    estado.pareamento = { statusPareamento: "pareado", qr: null, expiresAt: null }
    renderizarTela()
    expect(await screen.findByTestId("chip-whatsapp")).toHaveTextContent("WhatsApp pareado")
    expect(screen.getByTestId("botao-conectar-whatsapp")).toBeDisabled()
    expect(screen.getByTestId("aviso-pareado")).toHaveTextContent("desligaria o número ativo")
    expect(screen.getByTestId("aviso-pareado")).toHaveTextContent("409")
  })

  it("409 na geração mostra o motivo do servidor e sincroniza com 'pareado'", async () => {
    estado.erroQr = {
      status: 409,
      code: "CONFLICT",
      message: "O WhatsApp deste atendente já está pareado. Gere um novo QR apenas para trocar de número.",
    }
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("botao-conectar-whatsapp")).toBeInTheDocument())
    await userEvent.click(screen.getByTestId("botao-conectar-whatsapp"))
    expect(await screen.findByTestId("erro-qr")).toHaveTextContent("já está pareado")
    expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("WhatsApp pareado")
  })

  it("502 (inclusive instância de 'outra cópia' da classe) nunca mostra 'Verifique sua internet'", async () => {
    estado.erroQrForaDaClasse = {
      status: 502,
      code: "HTTP_502",
      message: "Bad gateway",
    }
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("botao-conectar-whatsapp")).toBeInTheDocument())
    await userEvent.click(screen.getByTestId("botao-conectar-whatsapp"))
    const erro = await screen.findByTestId("erro-qr")
    expect(erro).toHaveTextContent("Não foi possível gerar o QR agora (502)")
    expect(erro.textContent).not.toContain("Verifique sua internet")
    expect(screen.queryByText(/Verifique sua internet/)).not.toBeInTheDocument()
  })

  it("só rejeição de transporte (TypeError de fetch) produz 'Verifique sua internet'", async () => {
    estado.erroQrTransporte = true
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("botao-conectar-whatsapp")).toBeInTheDocument())
    await userEvent.click(screen.getByTestId("botao-conectar-whatsapp"))
    expect(await screen.findByTestId("erro-qr")).toHaveTextContent(
      "Erro de conexão ao gerar o QR. Verifique sua internet e tente novamente.",
    )
  })
})

describe("alcance (3 modos, contrato shared)", () => {
  it("os três radios existem e 'todos' não mostra editor", async () => {
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("grupo-alcance")).toBeInTheDocument())
    expect(screen.getByLabelText("Qualquer número (todos)")).toBeChecked()
    expect(screen.getByLabelText("Somente permitidos (whitelist)")).toBeInTheDocument()
    expect(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    ).toBeInTheDocument()
    expect(screen.queryByTestId("editor-whitelist")).not.toBeInTheDocument()
    expect(screen.queryByTestId("editor-lista-negra")).not.toBeInTheDocument()
  })

  it("lista_negra: máscara E.164, dedup local, PUT com body strict e lista persistida no eco", async () => {
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("grupo-alcance")).toBeInTheDocument())

    await userEvent.click(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    )
    const campo = screen.getByTestId("campo-numero")
    await userEvent.type(campo, "11999998888")
    expect(campo).toHaveValue("+55 (11) 99999-8888")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    // Dedup: o mesmo número não entra duas vezes.
    await userEvent.type(campo, "11999998888")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(await screen.findByTestId("erro-adicionar-numero")).toHaveTextContent("já está na lista")
    // O campo conserva o valor na recusa (o usuário corrige) — limpa antes do próximo.
    await userEvent.clear(campo)
    await userEvent.type(campo, "21988887777")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(screen.getByTestId("lista-bloqueados")).toHaveTextContent("+5511999998888")
    expect(screen.getByTestId("lista-bloqueados")).toHaveTextContent("+5521988887777")

    // Remoção pelo X do chip.
    const chip = screen.getByTestId("chip-bloqueado-+5511999998888")
    fireEvent.click(chip.querySelector("svg") as Element)
    await waitFor(() =>
      expect(screen.queryByTestId("chip-bloqueado-+5511999998888")).not.toBeInTheDocument(),
    )

    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    await waitFor(() =>
      expect(
        estado.chamadas.filter((c) => c.path === "/vitrine/cliente/whatsapp/alcance"),
      ).toHaveLength(1),
    )
    const corpo = estado.chamadas.find((c) => c.path === "/vitrine/cliente/whatsapp/alcance")?.body
    expect(corpo).toEqual({ alcance: "lista_negra", numerosBloqueados: ["+5521988887777"] })
    expect(await screen.findByTestId("sucesso-alcance")).toBeInTheDocument()
    // A lista exibida após salvar é a persistida que o servidor devolveu.
    expect(screen.getByTestId("lista-bloqueados")).toHaveTextContent("+5521988887777")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("lista_negra sem números é recusada inline: nenhuma requisição sai", async () => {
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("grupo-alcance")).toBeInTheDocument())
    await userEvent.click(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    )
    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    expect(await screen.findByTestId("erro-alcance")).toHaveTextContent(
      "ao menos um número bloqueado",
    )
    expect(
      estado.chamadas.filter((c) => c.path === "/vitrine/cliente/whatsapp/alcance"),
    ).toHaveLength(0)
  })

  it("whitelist continua funcional e a troca para 'todos' salva sem lista", async () => {
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("grupo-alcance")).toBeInTheDocument())

    await userEvent.click(screen.getByLabelText("Somente permitidos (whitelist)"))
    await userEvent.type(screen.getByTestId("campo-numero"), "31")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(await screen.findByTestId("erro-adicionar-numero")).toHaveTextContent("Número incompleto")
    expect(screen.queryByTestId("lista-numeros")).not.toBeInTheDocument()

    await userEvent.clear(screen.getByTestId("campo-numero"))
    await userEvent.type(screen.getByTestId("campo-numero"), "31988887777")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(screen.getByTestId("lista-numeros")).toHaveTextContent("+5531988887777")
    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    await waitFor(() => expect(screen.getByTestId("sucesso-alcance")).toBeInTheDocument())
    const corpoWhitelist = estado.chamadas
      .filter((c) => c.path === "/vitrine/cliente/whatsapp/alcance")
      .at(-1)?.body
    expect(corpoWhitelist).toEqual({ alcance: "whitelist", numerosPermitidos: ["+5531988887777"] })

    // 'todos' não tem editor e o PUT sai sem lista alguma.
    await userEvent.click(screen.getByLabelText("Qualquer número (todos)"))
    expect(screen.queryByTestId("editor-whitelist")).not.toBeInTheDocument()
    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    await waitFor(() =>
      expect(
        estado.chamadas.filter((c) => c.path === "/vitrine/cliente/whatsapp/alcance"),
      ).toHaveLength(2),
    )
    expect(estado.chamadas.filter((c) => c.path === "/vitrine/cliente/whatsapp/alcance").at(-1)?.body).toEqual({
      alcance: "todos",
    })
    expect(estado.persistido).toEqual({
      alcance: "todos",
      numerosPermitidos: null,
      numerosBloqueados: null,
    })
  })

  it("400 do backend é espelhado com a mensagem do servidor", async () => {
    estado.erroAlcance = {
      status: 400,
      code: "BAD_REQUEST",
      message: "Configuração de alcance inválida",
    }
    renderizarTela()
    await waitFor(() => expect(screen.getByTestId("grupo-alcance")).toBeInTheDocument())
    await userEvent.click(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    )
    await userEvent.type(screen.getByTestId("campo-numero"), "11999998888")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    expect(await screen.findByTestId("erro-alcance")).toHaveTextContent(
      "Configuração de alcance inválida",
    )
    expect(screen.queryByTestId("sucesso-alcance")).not.toBeInTheDocument()
  })
})
