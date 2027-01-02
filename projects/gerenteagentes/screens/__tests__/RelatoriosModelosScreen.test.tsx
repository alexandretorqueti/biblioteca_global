// @vitest-environment jsdom
/**
 * Testes da RelatoriosModelosScreen — ordenação clicável das 5 colunas
 * (subtarefa 2 da tarefa Médias de Modelos, 2026-12-07) + filtro de período
 * Data inicial/Data final com default últimos 30 dias (task-p2-1528).
 *
 * Cobre: estado inicial (modelo asc, igual ao que a API entrega), clique em
 * cada um dos 5 cabeçalhos produzindo asc, novo clique alternando para desc,
 * troca de coluna reiniciando asc, indicador visual de direção ativa, o
 * subtítulo com o período selecionado e o filtro por data.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import RelatoriosModelosScreen from "../RelatoriosModelosScreen"
import type { ItemRelatorio } from "../relatorios-modelos-sort"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

/** 5 itens com ordens distintas por coluna (ordem "da API": modelo asc). */
const ITENS: ItemRelatorio[] = [
  { modelo: "alfa", totalSubtarefas: 10, media: 100, temOutlier: false, maiorDesvio: 0 },
  { modelo: "bravo", totalSubtarefas: 3, media: 300, temOutlier: true, maiorDesvio: 500 },
  { modelo: "charlie", totalSubtarefas: 7, media: 200, temOutlier: false, maiorDesvio: 0 },
  { modelo: "delta", totalSubtarefas: 1, media: 50, temOutlier: true, maiorDesvio: 900 },
  { modelo: "echo", totalSubtarefas: 5, media: 400, temOutlier: false, maiorDesvio: 0 },
]

const ORDEM_MODELO_ASC = ["alfa", "bravo", "charlie", "delta", "echo"]
const ORDEM_MODELO_DESC = [...ORDEM_MODELO_ASC].reverse()
const ORDEM_SUBTAREFAS_ASC = ["delta", "bravo", "echo", "charlie", "alfa"]
const ORDEM_MEDIA_ASC = ["delta", "alfa", "charlie", "bravo", "echo"]
// temOutlier/maiorDesvio: não-outliers (maiorDesvio 0) empatados mantêm ordem
// estável; outliers ordenados pelo valor numérico.
const ORDEM_DESVIO_ASC = ["alfa", "charlie", "echo", "bravo", "delta"]

/** Datas locais no formato do input date (mesma fórmula da tela). */
function isoLocal(diasAtras = 0): string {
  const d = new Date()
  d.setDate(d.getDate() - diasAtras)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

/** Última chamada registrada pelo mock: [method, path]. */
function ultimaChamada(): [string, string] {
  const chamadas = requestSpy.mock.calls as unknown as Array<[string, string]>
  return chamadas[chamadas.length - 1]
}

/** Aplica valor a um campo de data via setter nativo do input (evita o value-tracker do React). */
async function mudarData(testid: string, valor: string) {
  const elInput = screen.getByTestId(testid).querySelector("input")! as HTMLInputElement
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
  await act(async () => { setter.call(elInput, valor); elInput.dispatchEvent(new Event("input", { bubbles: true })) })
}

const requestSpy = vi.fn()

function bundleFalso() {
  return {
    http: {
      request: async (method: string, path: string, opts?: unknown) => {
        requestSpy(method, path, opts)
        return { itens: ITENS }
      },
    },
  } as never
}

/** Ordem dos modelos como exibida no corpo da tabela. */
function ordemExibida(): string[] {
  return screen
    .getAllByRole("row")
    .slice(1)
    .map(row => row.querySelector("td")?.textContent ?? "")
}

function rotulo(chave: string): HTMLElement {
  return screen.getByTestId(`ordenar-${chave}`)
}

async function esperarTabela() {
  await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(6))
}

describe("RelatoriosModelosScreen — ordenação clicável", () => {
  beforeEach(() => {
    requestSpy.mockClear()
    globalThis.__bundleFalso = bundleFalso()
  })

  afterEach(() => {
    delete globalThis.__bundleFalso
  })

  function renderTela() {
    return render(
      <BibliotecaThemeProvider>
        <RelatoriosModelosScreen />
      </BibliotecaThemeProvider>,
    )
  }

  it("estado inicial: modelo asc (ordem da API) com indicador ativo na coluna Modelo", async () => {
    renderTela()
    await esperarTabela()
    expect(ordemExibida()).toEqual(ORDEM_MODELO_ASC)
    expect(rotulo("modelo")).toHaveClass("Mui-active")
    expect(rotulo("modelo")).toHaveClass("MuiTableSortLabel-directionAsc")
    expect(rotulo("media")).not.toHaveClass("Mui-active")
    // Requisição única com o filtro default de abertura (últimos 30 dias) —
    // ordenação client-side não refaz a requisição.
    expect(requestSpy).toHaveBeenCalledTimes(1)
    expect(requestSpy).toHaveBeenCalledWith(
      "GET",
      `/gerenteagentes/relatorios/medias-modelos?de=${isoLocal(30)}&ate=${isoLocal()}`,
      { auth: "access" },
    )
  })

  it("cada um dos 5 cabeçalhos ordena asc ao clicar e alterna para desc no segundo clique", async () => {
    const user = userEvent.setup()
    renderTela()
    await esperarTabela()

    // Modelo já inicia ativo em asc (estado inicial da tela): o primeiro clique
    // alterna para desc; nas demais colunas o primeiro clique produz asc.
    const casos: Array<[string, string[], string[], string[], string[]]> = [
      // [chave, ordem 1º clique, classe asc/desc esperada, ordem 2º clique, classe]
      ["modelo", ORDEM_MODELO_DESC, "Desc", ORDEM_MODELO_ASC, "Asc"],
      ["totalSubtarefas", ORDEM_SUBTAREFAS_ASC, "Asc", [...ORDEM_SUBTAREFAS_ASC].reverse(), "Desc"],
      ["media", ORDEM_MEDIA_ASC, "Asc", [...ORDEM_MEDIA_ASC].reverse(), "Desc"],
      ["temOutlier", ORDEM_DESVIO_ASC, "Asc", ["delta", "bravo", "alfa", "charlie", "echo"], "Desc"],
      ["maiorDesvio", ORDEM_DESVIO_ASC, "Asc", ["delta", "bravo", "alfa", "charlie", "echo"], "Desc"],
    ]

    for (const [chave, ordem1, dir1, ordem2, dir2] of casos) {
      await user.click(rotulo(chave))
      await waitFor(() => expect(ordemExibida()).toEqual(ordem1))
      expect(rotulo(chave)).toHaveClass("Mui-active")
      expect(rotulo(chave)).toHaveClass(`MuiTableSortLabel-direction${dir1}`)

      await user.click(rotulo(chave))
      await waitFor(() => expect(ordemExibida()).toEqual(ordem2))
      expect(rotulo(chave)).toHaveClass(`MuiTableSortLabel-direction${dir2}`)

      // A troca de coluna no próximo caso reinicia asc (testado a seguir).
    }
    expect(requestSpy).toHaveBeenCalledTimes(1)
  })

  it("clicar em outra coluna reinicia a direção para asc", async () => {
    const user = userEvent.setup()
    renderTela()
    await esperarTabela()

    // Modelo → desc (1 clique alterna a coluna inicial, que já está em asc).
    await user.click(rotulo("modelo"))
    await waitFor(() => expect(ordemExibida()).toEqual(ORDEM_MODELO_DESC))

    // Trocar para Tempo médio → asc, não desc.
    await user.click(rotulo("media"))
    await waitFor(() => expect(ordemExibida()).toEqual(ORDEM_MEDIA_ASC))
    expect(rotulo("media")).toHaveClass("Mui-active")
    expect(rotulo("modelo")).not.toHaveClass("Mui-active")

    // Descer em Subtarefas e trocar para Desvio grande → asc.
    await user.click(rotulo("totalSubtarefas"))
    await user.click(rotulo("totalSubtarefas"))
    await waitFor(() => expect(ordemExibida()).toEqual([...ORDEM_SUBTAREFAS_ASC].reverse()))
    await user.click(rotulo("temOutlier"))
    await waitFor(() => expect(ordemExibida()).toEqual(ORDEM_DESVIO_ASC))
  })

  it("abertura preenche os filtros com o default últimos 30 dias", async () => {
    renderTela()
    await esperarTabela()
    expect(screen.getByTestId("medias-filtro-de").querySelector("input")!).toHaveValue(isoLocal(30))
    expect(screen.getByTestId("medias-filtro-ate").querySelector("input")!).toHaveValue(isoLocal())
  })

  it("alterar as datas dispara nova requisição com o novo intervalo", async () => {
    renderTela()
    await esperarTabela()

    await mudarData("medias-filtro-de", "2026-12-01")
    await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(2))
    expect(ultimaChamada()[1]).toBe(`/gerenteagentes/relatorios/medias-modelos?de=2026-12-01&ate=${isoLocal()}`)

    // Mudança em cascata também refaz a consulta (efeito já existente via useCallback/useEffect).
    await mudarData("medias-filtro-ate", "2026-12-31")
    await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(3))
    expect(ultimaChamada()[1]).toBe("/gerenteagentes/relatorios/medias-modelos?de=2026-12-01&ate=2026-12-31")
  })

  it("intervalo invertido exibe alerta amigável sem disparar requisição", async () => {
    renderTela()
    await esperarTabela()

    // de > ate → erro de período e nenhuma chamada extra além da abertura.
    await mudarData("medias-filtro-de", "2099-06-05")
    await waitFor(() => expect(screen.queryAllByTestId("medias-erro-periodo")).toHaveLength(1))
    expect(screen.getByTestId("medias-erro-periodo")).toHaveTextContent(/Data final deve ser posterior ou igual à Data inicial/)
    const antes = requestSpy.mock.calls.length
    expect(requestSpy).toHaveBeenCalledTimes(antes)

    // Campo limpo (parcial) também bloqueia a requisição — mantém sempre uma consulta válida.
    await mudarData("medias-filtro-de", "")
    await waitFor(() => expect(screen.getByTestId("medias-erro-periodo")).toBeInTheDocument())
    expect(requestSpy).toHaveBeenCalledTimes(antes)

    // Corrigir o intervalo dispara nova requisição com os novos parâmetros.
    // A data precisa ser <= Data final (hoje): 2098-06-05 continuaria invertida.
    await mudarData("medias-filtro-de", isoLocal(60))
    await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(antes + 1))
    expect(ultimaChamada()[1]).toBe(`/gerenteagentes/relatorios/medias-modelos?de=${isoLocal(60)}&ate=${isoLocal()}`)
    await waitFor(() => expect(screen.queryAllByTestId("medias-erro-periodo")).toHaveLength(0))
  })

  it("subtítulo descreve o período selecionado (padrão últimos 30 dias) sem afirmar 'últimos 2 meses'", async () => {
    renderTela()
    await esperarTabela()
    const subtitulo = screen.getByText(/período selecionado/)
    expect(subtitulo).toBeInTheDocument()
    expect(subtitulo.textContent).toMatch(/últimos 30 dias/)
    expect(subtitulo.textContent).not.toMatch(/últimos 2 meses/)
    expect(subtitulo.textContent).toMatch(/desvio grande e excluídas da média/)
  })

  it("preserva conteúdo/formatting das células após ordenar (Chip e maior desvio)", async () => {
    const user = userEvent.setup()
    renderTela()
    await esperarTabela()

    await user.click(rotulo("temOutlier"))
    await waitFor(() => expect(ordemExibida()).toEqual(ORDEM_DESVIO_ASC))
    // Linha do delta (outlier, maiorDesvio 900) exibida por formatarDuracaoModelo.
    const linhaDelta = screen.getByText("delta").closest("tr")!
    expect(linhaDelta).toHaveTextContent("Sim")
    expect(linhaDelta.querySelector("td:last-child")?.textContent).toBe("15min")
    // Linha não-outlier mantém Chip "Não" e maior desvio "0".
    const linhaAlfa = screen.getByText("alfa").closest("tr")!
    expect(linhaAlfa).toHaveTextContent("Não")
    expect(linhaAlfa.querySelector("td:last-child")?.textContent).toBe("0")
  })
})
