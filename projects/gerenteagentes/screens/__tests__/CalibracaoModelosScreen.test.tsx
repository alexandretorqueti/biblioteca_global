// @vitest-environment jsdom
/**
 * Testes da CalibracaoModelosScreen (Tarefa 11, V8 §4 — subtarefa 3).
 *
 * Cobre o contrato de leitura GET /gerenteagentes/relatorios/calibracao-modelos
 * (auth 'access', requisição única no mount), o render dos números do fixture
 * (90–100 → 70% de sobrevivência, 90% de citações válidas), a ordenação
 * model asc → faixa desc (faixa NULL por último, rótulo '—'), taxas NULL → '—',
 * o estado vazio (mensagem de outcomes pendentes do T10) e o estado de erro.
 * A tela é somente leitura: a única interação é o botão Recarregar, que refaz
 * a requisição sem qualquer mutação de estado/política.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import CalibracaoModelosScreen from "../CalibracaoModelosScreen"
import type { CalibracaoItem } from "../../api/calibracao-modelos"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

/**
 * Fixture no formato exato do endpoint (montarItensCalibracao): "gpt-5.6-sol"
 * com 90%+ sobrevivendo 7 de 10 vezes (70%) e 90% de citações válidas; faixa
 * 80–90 pior; faixa NULL (confidence ausente) com citações NULL → '—'; e um
 * segundo modelo antes alfabético com sobrevivência NULL → '—'.
 * Ordem "da API": model asc, faixa asc — a tela deve inverter a faixa.
 */
const ITENS: CalibracaoItem[] = [
  { modelo: "alfa-modelo", faixa: 90, faixaLabel: "90–100", total: 4, taxaSobrevivencia: null, taxaCitacoesValidas: 1 },
  { modelo: "gpt-5.6-sol", faixa: 80, faixaLabel: "80–90", total: 5, taxaSobrevivencia: 0.4, taxaCitacoesValidas: 0.8 },
  { modelo: "gpt-5.6-sol", faixa: 90, faixaLabel: "90–100", total: 10, taxaSobrevivencia: 0.7, taxaCitacoesValidas: 0.9 },
  { modelo: "gpt-5.6-sol", faixa: null, faixaLabel: "—", total: 2, taxaSobrevivencia: 0.5, taxaCitacoesValidas: null },
]

const requestSpy = vi.fn()
let resolver: () => Promise<{ itens: CalibracaoItem[] }> = async () => ({ itens: ITENS })

function bundleFalso() {
  return {
    http: {
      request: async (method: string, path: string, opts?: unknown) => {
        requestSpy(method, path, opts)
        return resolver()
      },
    },
  } as never
}

/** Pares [modelo, rótulo de faixa] na ordem exibida no corpo da tabela. */
function linhasExibidas(): string[][] {
  return screen
    .getAllByRole("row")
    .slice(1)
    .map(row => Array.from(row.querySelectorAll("td")).map(td => td.textContent ?? ""))
}

async function esperarTabela(qtd = ITENS.length) {
  await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(qtd + 1))
}

function renderTela() {
  return render(
    <BibliotecaThemeProvider>
      <CalibracaoModelosScreen />
    </BibliotecaThemeProvider>,
  )
}

describe("CalibracaoModelosScreen — calibração V8 (somente leitura)", () => {
  beforeEach(() => {
    requestSpy.mockClear()
    resolver = async () => ({ itens: ITENS })
    globalThis.__bundleFalso = bundleFalso()
  })

  afterEach(() => {
    delete globalThis.__bundleFalso
  })

  it("consome o contrato da subtarefa 2 com auth access e renderiza os números do fixture", async () => {
    renderTela()
    await esperarTabela()

    expect(requestSpy).toHaveBeenCalledTimes(1)
    expect(requestSpy).toHaveBeenCalledWith("GET", "/gerenteagentes/relatorios/calibracao-modelos", { auth: "access" })

    // Linha do fixture: gpt-5.6-sol disse 90%+ → tinha razão em 70% dos casos,
    // com 90% de citações válidas e 10 reviews.
    const linha90 = linhasExibidas().find(([modelo, faixa]) => modelo === "gpt-5.6-sol" && faixa === "90–100")
    expect(linha90).toEqual(["gpt-5.6-sol", "90–100", "10", "70%", "90%"])
  })

  it("ordena modelo asc e faixa desc dentro do modelo, com faixa NULL por último como '—'", async () => {
    renderTela()
    await esperarTabela()

    expect(linhasExibidas().map(([modelo, faixa]) => [modelo, faixa])).toEqual([
      ["alfa-modelo", "90–100"],
      ["gpt-5.6-sol", "90–100"],
      ["gpt-5.6-sol", "80–90"],
      ["gpt-5.6-sol", "—"],
    ])
  })

  it("taxas null viram '—' (sem citação e sem sobrevivência)", async () => {
    renderTela()
    await esperarTabela()

    // alfa-modelo: taxaSobrevivencia null → '—'; citações 1 → '100%'.
    const linhaAlfa = linhasExibidas().find(([modelo]) => modelo === "alfa-modelo")
    expect(linhaAlfa).toEqual(["alfa-modelo", "90–100", "4", "—", "100%"])

    // gpt-5.6-sol faixa NULL: taxaCitacoesValidas null → '—'.
    const linhaNull = linhasExibidas().find(([, faixa]) => faixa === "—")
    expect(linhaNull?.[4]).toBe("—")
  })

  it("subtítulo responde a pergunta calibral ('90%+, quantas vezes tinha razão?')", async () => {
    renderTela()
    await esperarTabela()
    expect(screen.getByText(/90%\+, quantas vezes tinha razão\?/)).toBeInTheDocument()
  })

  it("estado vazio orienta que a calibração depende dos outcomes do T10", async () => {
    resolver = async () => ({ itens: [] })
    renderTela()
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument())

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Ainda não há outcomes reconciliados — a calibração aparece quando T10 registra outcomes",
    )
    expect(screen.queryByRole("row")).not.toBeInTheDocument()
  })

  it("estado de erro exibe Alert com a mensagem da falha e não renderiza tabela", async () => {
    resolver = async () => {
      throw new Error("MySQL indisponível")
    }
    renderTela()
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument())

    expect(screen.getByRole("alert")).toHaveTextContent("MySQL indisponível")
    expect(screen.queryByRole("row")).not.toBeInTheDocument()
  })

  it("botão Recarregar refaz a requisição (única interação da tela, somente leitura)", async () => {
    const user = userEvent.setup()
    renderTela()
    await esperarTabela()
    expect(requestSpy).toHaveBeenCalledTimes(1)

    await user.click(screen.getByTestId("recarregar-calibracao"))
    await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(2))
    await esperarTabela()
    expect(requestSpy).toHaveBeenLastCalledWith("GET", "/gerenteagentes/relatorios/calibracao-modelos", { auth: "access" })
  })
})
