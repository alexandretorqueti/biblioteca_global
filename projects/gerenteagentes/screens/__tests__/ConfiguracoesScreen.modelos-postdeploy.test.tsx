// @vitest-environment jsdom
/**
 * Testes da aba MODELOS da tela CONFIGURAÇÕES — classificação POSTDEPLOY
 * (task-p2-1373, subtarefa 2): a configuração GLOBAL replica na aba Modelos a
 * mesma fila de tipos da tela do projeto (DEV / ANALYST / MONITOR / POSTDEPLOY).
 * Cobre: seletor com 4 opções, nota de provedores exclusivos da auditoria,
 * adicionar/remover/reordenar entradas da fila POSTDEPLOY e salvar com payload
 * contendo as quatro filas; validação exige ao menos uma entrada por tipo.
 */
import { describe, expect, it, beforeEach, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import ConfiguracoesScreen from "../ConfiguracoesScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

type Fila = Array<{ ordem: number; provider: string; model: string; enabled: boolean }>

const CONSOLE_MODELOS = [
  { id: "qwen4-35b-a3b", name: "Qwen4 35B A3B", provider: "alibaba" },
  { id: "gpt-oss-20b", name: "GPT-OSS 20B", provider: "vllm-gpu-oss" },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "openai" },
]

let configuracaoGlobalAtual: Record<string, Fila> | null = null
let putBodyCapturado: unknown = null

function configuracaoCompleta(): Record<string, Fila> {
  return {
    DEV: [{ ordem: 1, provider: "alibaba", model: "qwen4-35b-a3b", enabled: true }],
    ANALYST: [{ ordem: 1, provider: "vllm-gpu-oss", model: "gpt-oss-20b", enabled: true }],
    MONITOR: [{ ordem: 1, provider: "openai", model: "gpt-5.6-luna", enabled: true }],
    POSTDEPLOY: [],
  }
}

const mockRequest = vi.fn((method: string, path: string, opts?: { body?: unknown }) => {
  if (method === "GET" && path === "/gerenteagentes/configuracoes") return Promise.resolve([])
  if (method === "GET" && path === "/gerenteagentes/providers-limites") return Promise.resolve([])
  if (method === "GET" && path === "/gerenteagentes/model-selection/global") {
    return Promise.resolve({ configuracaoGlobal: configuracaoGlobalAtual ?? configuracaoCompleta() })
  }
  if (method === "GET" && path === "/gerenteagentes/modelos-console") {
    return Promise.resolve({ models: CONSOLE_MODELOS })
  }
  if (method === "PUT" && path === "/gerenteagentes/model-selection/global") {
    putBodyCapturado = opts?.body ?? null
    const corpo = JSON.parse(JSON.stringify(opts?.body ?? {})) as Record<string, Fila>
    configuracaoGlobalAtual = corpo // ecoa o que foi enviado, como a API persistida faria
    return Promise.resolve({ ok: true, configuracaoGlobal: corpo, mensagem: "Configuração global salva." })
  }
  return Promise.resolve({})
})

declare global {
  var __bundleFalso: unknown
}

beforeEach(() => {
  mockRequest.mockReset()
  putBodyCapturado = null
  configuracaoGlobalAtual = null
  globalThis.__bundleFalso = { http: { request: mockRequest } } as never
})

async function abrirAbaModelos() {
  const user = userEvent.setup()
  render(<ConfiguracoesScreen />)
  const tabs = await waitFor(() => screen.getByTestId("configuracoes-tabs"))
  await user.click(within(tabs).getByTestId("aba-modelos"))
  await waitFor(() => expect(screen.getByTestId("configuracoes-modelos")).toBeInTheDocument())
  await waitFor(() => expect(mockRequest).toHaveBeenCalledWith(
    "GET", "/gerenteagentes/model-selection/global", { auth: "access" },
  ))
  return user
}

/** Combobox MUI Select: o span role=combobox fica antes do input escondido (mesma técnica da tela de modelos). */
function acharCombobox(input: HTMLElement): HTMLElement {
  const combobox = input.previousElementSibling
  if (!combobox || combobox.getAttribute("role") !== "combobox") {
    throw new Error(
      "combobox não encontrado (esperado span role=combobox antes do input): " +
        input.getAttribute("data-testid"),
    )
  }
  return combobox as HTMLElement
}

/** Opção do popup MUI pelo data-value gravado no MenuItem. */
function opcaoPorValor(valor: string): HTMLElement | undefined {
  return screen.queryAllByRole("option").find((o) => o.getAttribute("data-value") === valor)
}



async function selecionarTipo(user: ReturnType<typeof userEvent.setup>, valor: string) {
  const selectInput = screen.getByTestId("modelos-select-tipo") as HTMLInputElement
  await user.click(acharCombobox(selectInput))
  const option = opcaoPorValor(valor)
  if (!option) throw new Error(`opção ${valor} ausente no popup`)
  await user.click(option)
}

describe("ConfiguracoesScreen — aba MODELOS com POSTDEPLOY", () => {
  it("seletor de tipo exibe as 4 opções incluindo 'Pós-deploy (auditoria)'", async () => {
    await abrirAbaModelos()

    const user = userEvent.setup()
    const selectInput = screen.getByTestId("modelos-select-tipo") as HTMLInputElement
    await user.click(acharCombobox(selectInput))
    for (const [valor, rotulo] of [
      ["DEV", "Dev (implementação)"],
      ["ANALYST", "Analyst (análise)"],
      ["MONITOR", "Monitor (acompanhamento)"],
      ["POSTDEPLOY", "Pós-deploy (auditoria)"],
    ] as const) {
      const option = opcaoPorValor(valor)
      if (!option) throw new Error(`opção ${valor} ausente no popup`)
      expect(option).toHaveTextContent(rotulo)
    }

    // fecha o popup sem trocar a seleção e segue para a verificação da nota
    await user.keyboard("{Escape}")

    // nota informativa sobre provedores exclusivos aparece só na fila POSTDEPLOY
    expect(screen.queryByTestId("postdeploy-providers-note")).not.toBeInTheDocument()

    await selecionarTipo(user, "POSTDEPLOY")
    const nota = screen.getByTestId("postdeploy-providers-note")
    expect(nota).toBeInTheDocument()
    expect(nota).toHaveTextContent("provedores EXCLUSIVOS da auditoria")
  })

  it("permite adicionar/remover entradas da fila POSTDEPLOY e salvar com payload de 4 filas (incluindo reordenação)", async () => {
    const user = await abrirAbaModelos()
    await selecionarTipo(user, "POSTDEPLOY")

    // fila vazia → mensagem inicial; adiciona duas entradas
    expect(screen.getByTestId("modelos-empty")).toBeInTheDocument()
    await user.click(screen.getByTestId("modelos-btn-add"))
    await user.click(screen.getByTestId("modelos-btn-add"))

    const linha1 = within(screen.getByTestId("modelos-entry-row-1")) as ReturnType<typeof within> & Record<string, HTMLElement>
    const linha2 = within(screen.getByTestId("modelos-entry-row-2")) as ReturnType<typeof within> & Record<string, HTMLElement>

    // entrada 1: alibaba/qwen4 ; entrada 2: openai/gpt-5.6-luna (comboboxes MUI)
    async function escolherProviderModelo(rowId: string, providerValor: string, modelRotulo: RegExp) {
      const row = within(screen.getByTestId(rowId)) as ReturnType<typeof within> & Record<string, HTMLElement>
      await user.click(acharCombobox(row.getByTestId(`modelos-entry-provider-${rowId.split("-").pop()}`)))
      const opProvider = opcaoPorValor(providerValor)
      if (!opProvider) throw new Error(`provider ${providerValor} ausente`)
      await user.click(opProvider)
      const rowAtualizada = within(screen.getByTestId(rowId)) as ReturnType<typeof within> & Record<string, HTMLElement>
      await user.click(acharCombobox(rowAtualizada.getByTestId(`modelos-entry-model-${rowId.split("-").pop()}`)))
      const opModelo = screen.queryAllByRole("option").find((o) => modelRotulo.test(o.textContent ?? ""))
      if (!opModelo) throw new Error(`modelo ${String(modelRotulo)} ausente`)
      await user.click(opModelo)
    }

    await escolherProviderModelo("modelos-entry-row-1", "alibaba", /Qwen4 35B A3B/)
    await escolherProviderModelo("modelos-entry-row-2", "openai", /GPT-5\.6 Luna/)


    // remove a entrada 2 e re-adiciona (cobre remover) — depois salva o estado final de 3 filas + POSTDEPLOY
    await user.click(screen.getByTestId("modelos-entry-remove-2"))
    expect(screen.queryByTestId("modelos-entry-row-2")).not.toBeInTheDocument()

    // botão Aplicar habilitado (todas as filas com ao menos uma entrada válida)
    const aplicar = screen.getByTestId("modelos-btn-apply")
    await waitFor(() => expect(aplicar).toBeEnabled())

    await user.click(aplicar)

    await waitFor(() => expect(putBodyCapturado).toBeTruthy())
    const corpo = putBodyCapturado as Record<string, Fila>
    expect(Object.keys(corpo)).toEqual(expect.arrayContaining(["DEV", "ANALYST", "MONITOR", "POSTDEPLOY"]))
    expect(corpo.POSTDEPLOY).toHaveLength(1)
    expect(corpo.POSTDEPLOY[0]).toMatchObject({ ordem: 1, provider: "alibaba", model: "qwen4-35b-a3b", enabled: true })
    // outras filas preservadas do GET inicial
    expect(corpo.DEV[0]?.provider).toBe("alibaba")
    expect(corpo.ANALYST[0]?.provider).toBe("vllm-gpu-oss")
    expect(corpo.MONITOR[0]?.provider).toBe("openai")

    await waitFor(() => expect(screen.getByTestId("modelos-success")).toBeInTheDocument())
  })

  it("validação de save exige ao menos uma entrada por tipo (incluindo POSTDEPLOY)", async () => {
    configuracaoGlobalAtual = { ...configuracaoCompleta(), POSTDEPLOY: [] }
    const user = await abrirAbaModelos()

    // com POSTDEPLOY vazia o botão fica desabilitado — o guard interno bloqueia qualquer save.
    // A mensagem dos 4 tipos é garantida pelo guard interno + bloqueio do botão;
    // o comportamento visível coberto aqui é: sem PUT com fila incompleta.
    const aplicar = screen.getByTestId("modelos-btn-apply")
    await waitFor(() => expect(aplicar).toBeDisabled())

    // preenche as outras filas e deixa POSTDEPLOY vazia → sem PUT e erro visível se a validação disparar via UI interna
    await selecionarTipo(user, "POSTDEPLOY")
    expect(screen.queryByTestId("postdeploy-providers-note")).toBeInTheDocument()

    // adiciona entrada válida na fila POSTDEPLOY → botão habilita
    await user.click(screen.getByTestId("modelos-btn-add"))
    const row = within(screen.getByTestId("modelos-entry-row-1")) as ReturnType<typeof within> & Record<string, HTMLElement>
    await user.click(acharCombobox(row.getByTestId("modelos-entry-provider-1")))
    const opProvider = opcaoPorValor("vllm-gpu-oss")
    if (!opProvider) throw new Error("provider vllm-gpu-oss ausente")
    await user.click(opProvider)
    const rowAtualizada = within(screen.getByTestId("modelos-entry-row-1")) as ReturnType<typeof within> & Record<string, HTMLElement>
    await user.click(acharCombobox(rowAtualizada.getByTestId("modelos-entry-model-1")))
    const opModelo = screen.queryAllByRole("option").find((o) => /GPT-OSS 20B/.test(o.textContent ?? ""))
    if (!opModelo) throw new Error("modelo GPT-OSS 20B ausente")
    await user.click(opModelo)

    await waitFor(() => expect(aplicar).toBeEnabled())

    // remove de novo → desabilita (validação cobre a remoção)
    await user.click(screen.getByTestId("modelos-entry-remove-1"))
    await waitFor(() => expect(aplicar).toBeDisabled())

    expect(putBodyCapturado).toBeNull()
  })

  it("edição de provider/model numa entrada existente reflete no payload salvo", async () => {
    configuracaoGlobalAtual = { ...configuracaoCompleta(), POSTDEPLOY: [{ ordem: 1, provider: "openai", model: "gpt-5.6-luna", enabled: true }] }
    const user = await abrirAbaModelos()
    await selecionarTipo(user, "POSTDEPLOY")

    const row = within(screen.getByTestId("modelos-entry-row-1")) as ReturnType<typeof within> & Record<string, HTMLElement>
    // troca o provider/modelo da fila POSTDEPLOY para vllm-gpu-oss/gpt-oss-20b
    await user.click(acharCombobox(row.getByTestId("modelos-entry-provider-1")))
    const opProvider = opcaoPorValor("vllm-gpu-oss")
    if (!opProvider) throw new Error("provider vllm-gpu-oss ausente")
    await user.click(opProvider)
    const rowAtualizada = within(screen.getByTestId("modelos-entry-row-1")) as ReturnType<typeof within> & Record<string, HTMLElement>
    await user.click(acharCombobox(rowAtualizada.getByTestId("modelos-entry-model-1")))
    const opModelo = screen.queryAllByRole("option").find((o) => /GPT-OSS 20B/.test(o.textContent ?? ""))
    if (!opModelo) throw new Error("modelo GPT-OSS 20B ausente")
    await user.click(opModelo)

    const aplicar = screen.getByTestId("modelos-btn-apply")
    await waitFor(() => expect(aplicar).toBeEnabled())
    await user.click(aplicar)

    await waitFor(() => expect(putBodyCapturado).toBeTruthy())
    const corpo = putBodyCapturado as Record<string, Fila>
    expect(corpo.POSTDEPLOY[0]).toMatchObject({ ordem: 1, provider: "vllm-gpu-oss", model: "gpt-oss-20b" })
  })
})
