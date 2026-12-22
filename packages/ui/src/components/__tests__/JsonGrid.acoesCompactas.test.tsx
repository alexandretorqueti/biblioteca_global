// @vitest-environment jsdom
/**
 * Testes da coluna Ações em MODO COMPACTO (task-p1-1336, subtarefa 2):
 * viewport pequena OU tabela restrita sem folga para os botões rotulados ⇒
 * Editar/Excluir/childRoutes/rowActions viram IconButton quadrados pequenos
 * com Tooltip + aria-label idêntico ao texto original; acima de duas ações o
 * excedente vai para um único Menu overflow "Mais ações". Funcionalidade é a
 * mesma dos dois modos (edição, exclusão, navegação de rotas filhas e
 * rowActions — incluindo disabledWhen e feedback). Em viewport larga com folga
 * o comportamento anterior com botões rotulados permanece intacto.
 */
import type { ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import JsonGrid from "../JsonGrid"

type ResizeCallback = (entries: Array<{ contentRect: { width: number } }>) => void

let callbacksAtivos: ResizeCallback[] = []

class ResizeObserverMock {
  private readonly callback: ResizeCallback

  constructor(callback: ResizeCallback) {
    this.callback = callback
  }

  observe() {
    callbacksAtivos.push(this.callback)
  }

  unobserve() {}

  disconnect() {
    callbacksAtivos = callbacksAtivos.filter(
      (callback) => callback !== this.callback,
    )
  }
}

const publicarLargura = (largura: number) => {
  act(() => {
    callbacksAtivos.forEach((callback) =>
      callback([{ contentRect: { width: largura } }]),
    )
  })
}

// ---------------------------------------------------------------------------
// matchMedia controlável — o jsdom não implementa media queries; sem stub o
// MUI cai em defaultMatches=false e o modo compacto nunca dispara. O mock só
// casa com a query "down-md"; qualquer outra devolve false (viewport larga).
// ---------------------------------------------------------------------------

let viewportCompactaAtual = false

vi.stubGlobal("matchMedia", (query: string) => ({
  get matches() {
    return /max-width:\s*899\.95px/.test(query) ? viewportCompactaAtual : false
  },
  media: query,
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
}))

beforeEach(() => {
  callbacksAtivos = []
  vi.stubGlobal("ResizeObserver", ResizeObserverMock)
})

afterEach(() => {
  cleanup()
  viewportCompactaAtual = false
  callbacksAtivos = []
})

const linhaA = { id: 1, nome: "Registro A" }

const rotaFilha = {
  id: "itens",
  label: "Itens",
  targetResource: "itens",
} as const

const acaoIniciar = {
  id: "iniciar",
  label: "Iniciar",
  method: "POST" as const,
  path: "/registros/:id/iniciar",
}

/** Monta a grid com getRowId estável para os testids serem determinísticos. */
type PropsGrid = ComponentProps<typeof JsonGrid> & { data?: Record<string, unknown>[] }

function renderizarGrid(props: Omit<PropsGrid, "getRowId">) {
  return render(
    <JsonGrid {...props} getRowId={(_row, index) => String(index)} />,
  )
}

/** Tooltip é portado para fora da árvore do grid — espera e localiza por texto. */
async function aguardarTooltip(regexTexto: RegExp): Promise<HTMLElement> {
  let encontrado: HTMLElement | undefined
  await vi.waitFor(
    () => {
      const tooltips = Array.from(
        document.querySelectorAll('[role="tooltip"]'),
      ) as HTMLElement[]
      const alvo = tooltips.find((el) => el.textContent && regexTexto.test(el.textContent.trim()))
      if (!alvo) throw new Error("tooltip ainda não visível")
      encontrado = alvo
    },
    { timeout: 2000 },
  )
  return encontrado!
}

describe("JsonGrid — modo compacto (viewport pequena)", () => {
  beforeEach(() => {
    viewportCompactaAtual = true // breakpoint down-md do MUI ativo.
  })

  it("troca os botões rotulados por quadrados pequenos com aria-label e tooltip no hover", async () => {
    const user = userEvent.setup()
    renderizarGrid({ data: [linhaA], onEdit: () => undefined, onDelete: () => undefined })

    const editar = screen.getByTestId("jsongrid-acao-compacta-0-__editar")
    const excluir = screen.getByTestId("jsongrid-acao-compacta-0-__excluir")
    expect(editar).toHaveAttribute("aria-label", "Editar")
    expect(excluir).toHaveAttribute("aria-label", "Excluir")

    await user.hover(editar)
    expect(await aguardarTooltip(/^Editar$/)).toBeInTheDocument()

    await user.unhover(editar)
    await user.hover(excluir)
    expect(await aguardarTooltip(/^Excluir$/)).toBeInTheDocument()
  })

  it("edição/exclusão funcionam nos quadrados compactos (funcionalidade idêntica)", () => {
    const onEdit = vi.fn()
    const onDelete = vi.fn()
    renderizarGrid({ data: [linhaA], onEdit, onDelete })

    fireEvent.click(screen.getByTestId("jsongrid-acao-compacta-0-__editar"))
    expect(onEdit).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("jsongrid-acao-compacta-0-__excluir"))
    expect(onDelete).toHaveBeenCalledTimes(1)
  })

  it("childRoutes e rowActions viram itens compactos com a primeira letra como conteúdo", async () => {
    const user = userEvent.setup()
    const onChildRouteClick = vi.fn()
    const onRowAction = vi.fn()
    renderizarGrid({
      data: [linhaA],
      childRoutes: [rotaFilha as never],
      onChildRouteClick,
      rowActions: [acaoIniciar],
      onRowAction,
    })

    // Rota filha: ícone de avanço + aria-label do rótulo completo. O contrato
    // público de `row` é EntityRecord — o objeto recebido é equivalente à linha.
    const rota = screen.getByTestId("jsongrid-acao-compacta-0-itens")
    expect(rota).toHaveAttribute("aria-label", "Itens")
    fireEvent.click(rota)
    expect(onChildRouteClick).toHaveBeenCalledWith(rotaFilha, linhaA)

    // Row action sem ícone óbvio: primeira letra maiúscula no quadrado.
    const iniciar = screen.getByTestId("jsongrid-acao-compacta-0-iniciar")
    expect(iniciar).toHaveTextContent("I")
    fireEvent.click(iniciar)
    expect(onRowAction).toHaveBeenCalledWith(acaoIniciar, linhaA)

    await user.hover(iniciar)
    expect(await aguardarTooltip(/^Iniciar$/)).toBeInTheDocument()
  })

  it("acima de 2 ações o excedente agrupa-se num único Menu overflow 'Mais ações' (item dispara a função equivalente ao botão rotulado)", async () => {
    const acaoPausar = { ...acaoIniciar, id: "pausar", label: "Pausar" }
    const onRowAction = vi.fn()

    // Exatamente 2 itens visíveis ⇒ sem menu overflow.
    renderizarGrid({ data: [linhaA], rowActions: [acaoIniciar, acaoPausar], onRowAction })
    expect(screen.getByTestId("jsongrid-acao-compacta-0-iniciar")).toBeInTheDocument()
    expect(screen.getByTestId("jsongrid-acao-compacta-0-pausar")).toBeInTheDocument()
    expect(screen.queryByTestId("jsongrid-acao-mais-0")).toBeNull()

    // Com onDelete também presente (3ª ação), só as duas primeiras ficam como
    // quadrados e o excedente vai para o overflow — disparando a MESMA função
    // que o botão rotulado correspondente dispararia.
    cleanup()
    const onDeleteOverflow = vi.fn()
    renderizarGrid({
      data: [linhaA],
      rowActions: [acaoIniciar, acaoPausar],
      onRowAction,
      onDelete: onDeleteOverflow,
    })

    const mais = screen.getByTestId("jsongrid-acao-mais-0")
    expect(mais).toHaveAttribute("aria-label", "Mais ações (Excluir)")
    fireEvent.click(mais)

    // Item do menu vive no Portal do MUI; o Menu abre de forma assíncrona —
    // findBy aguarda a montagem. O testid usa o id interno "__excluir"
    // (mesma normalização dos itens compactos). getByTestId não filtra por
    // visibilidade por padrão, então não é preciso `hidden`.
    const itemMenu = await screen.findByTestId("jsongrid-acao-menu-0-__excluir")
    fireEvent.click(itemMenu)
    expect(onDeleteOverflow).toHaveBeenCalledTimes(1)
  })

  it("disabledWhen desabilita o quadrado compacto da row action (e não desabilita nas demais linhas)", () => {
    const acaoCondicional = { ...acaoIniciar, disabledWhen: 'status === "pronto"' }
    renderizarGrid({
      data: [
        { id: 2, nome: "B", status: "pronto" },
        { id: 3, nome: "C", status: "pendente" },
      ],
      rowActions: [acaoCondicional],
      onRowAction: () => undefined,
    })

    // Linha com status "pronto": ação indisponível...
    expect(screen.getByTestId("jsongrid-acao-compacta-0-iniciar")).toBeDisabled()
    // ...linha sem a condição permanece habilitada — avaliação CONTRA cada linha.
    expect(screen.getByTestId("jsongrid-acao-compacta-1-iniciar")).not.toBeDisabled()
  })

  it("feedback de execução aparece como Alert na célula no modo compacto", () => {
    const { rerender } = renderizarGrid({
      data: [linhaA],
      rowActions: [acaoIniciar],
      onRowAction: vi.fn(),
    })

    // Props controladas pelo shell (mesma semântica dos botões rotulados):
    // executando + feedback por `${rowId}_${actionId}`. O Alert inline é o
    // substituto documentado do Toast/Popover no modo compacto.
    rerender(
      <JsonGrid
        data={[linhaA]}
        getRowId={() => "0"}
        rowActions={[acaoIniciar]}
        onRowAction={vi.fn()}
        executandoAcao="0_iniciar"
        acaoFeedback={{ "0_iniciar": { type: "success", message: "Registro iniciado." } }}
      />,
    )

    expect(screen.getByText("Registro iniciado.")).toBeInTheDocument()
  })

  it("viewport pequena ativa o modo mesmo com uma única ação (critério de aceite da subtarefa)", async () => {
    const user = userEvent.setup()
    renderizarGrid({ data: [linhaA], onEdit: () => undefined, onDelete: () => undefined })

    // Em ≤sm o critério exige quadrado+tooltip independentemente da contagem;
    // os testids legados de botão rotulado não são mais renderizados no modo.
    const editar = screen.getByTestId("jsongrid-acao-compacta-0-__editar")
    await user.hover(editar)
    expect(await aguardarTooltip(/^Editar$/)).toBeInTheDocument()
  })

  it("executandoAcao desabilita o quadrado e mostra '…' no tooltip (hover via wrapper neutro)", async () => {
    const user = userEvent.setup()
    renderizarGrid({
      data: [linhaA],
      rowActions: [acaoIniciar],
      onRowAction: vi.fn(),
      executandoAcao: "0_iniciar",
    })

    const botao = screen.getByTestId("jsongrid-acao-compacta-0-iniciar")
    expect(botao).toBeDisabled()

    // Botão MUI disabled tem pointer-events:none; o hover cai no wrapper neutro.
    await user.hover(botao.closest("span") ?? botao)
    expect(await aguardarTooltip(/^Iniciar\.\.\.$/)).toBeInTheDocument()
  })
})

describe("JsonGrid — modo compacto por tabela restrita (viewport larga)", () => {
  beforeEach(() => {
    viewportCompactaAtual = false // desktop largo.
  })

  it("tabela constrained sem folga para os rótulos também ativa o modo compacto e cabe no container", async () => {
    const user = userEvent.setup()
    const acoesExtras = [acaoIniciar, { ...acaoIniciar, id: "pausar", label: "Pausar" }]
    const { container } = renderizarGrid({
      data: [linhaA],
      rowActions: acoesExtras,
      onRowAction: vi.fn(),
      onDelete: () => undefined,
    })

    publicarLargura(340)

    // Coluna Ações estimada (~3×(7px/car + 48) + gaps) excede a largura
    // reservada após o teto de 50% do container ⇒ modo compacto com overflow.
    expect(screen.getByTestId("jsongrid-acao-compacta-0-iniciar")).toBeInTheDocument()
    await user.hover(screen.getByTestId("jsongrid-acao-compacta-0-iniciar"))
    expect(await aguardarTooltip(/^Iniciar$/)).toBeInTheDocument()
    expect(screen.getByTestId("jsongrid-acao-mais-0")).toBeInTheDocument()

    // Evidência de ausência de overflow horizontal: soma do colgroup ≤ container.
    const totalColgroup = Array.from(
      container.querySelectorAll<HTMLElement>("colgroup col"),
    ).reduce((total, col) => total + (Number.parseInt(col.style.width || "0", 10) || 0), 0)
    expect(totalColgroup).toBeLessThanOrEqual(340)
  })

  it("viewport larga com folga mantém os botões rotulados originais", () => {
    renderizarGrid({ data: [linhaA], onEdit: () => undefined, onDelete: () => undefined })
    publicarLargura(2000)

    expect(screen.queryByTestId("jsongrid-acao-compacta-0-__editar")).toBeNull()
    expect(screen.getByRole("button", { name: "Editar" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Excluir" })).toBeInTheDocument()
  })
})
