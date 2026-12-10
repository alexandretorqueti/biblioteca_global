// @vitest-environment jsdom
/**
 * Ponte ISA→formulário no HOST da página (macro #10, fase 2, posição 11/11 —
 * subtarefa 2; REQ-F-003/012/013/014).
 *
 * Cobre o lado de fora do iframe:
 * - widget montado apenas com agente publicado (gate de fase) e ausente com
 *   `isaVendasAgenteId` vazio;
 * - `abrir_formulario` → scroll do formulário + foco no primeiro campo;
 * - `preenchimento` validado aplica valores incrementais (cada mensagem um
 *   subsetor de campos) no MESMO estado local da digitação, com máscara de
 *   telefone e radio de ciclo respeitando o formato do formulário;
 * - campos preenchidos permanecem EDITÁVEIS (sem readonly/disabled) e a
 *   edição manual subsequente VENCE o re-preenchimento da ISA;
 * - mensagens de origin divergente, schema inválido ou campo fora da
 *   whitelist (consentimento/texto livre/chaves extras) são ignoradas em
 *   silêncio;
 * - fluxo de submissão intocado (cobre regressão: formulário continua
 *   digitável/normal).
 */
import "@testing-library/jest-dom/vitest"
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import {
  VITRINE_ISA_VERSAO,
  type VitrinePublicaConteudo,
} from "@biblioteca-global/shared"
import PedidoCompra, { DICA_ISA_CAMPO } from "../PedidoCompra"

const estado = vi.hoisted(() => ({
  conteudo: null as unknown as VitrinePublicaConteudo,
}))

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => ({
    http: {
      request: async (method: string, path: string) => {
        if (method === "GET" && path === "/vitrine/conteudo") return estado.conteudo
        throw new Error(`rota não esperada: ${method} ${path}`)
      },
    },
  }),
}))

function conteudoCom(agenteId: string): VitrinePublicaConteudo {
  return {
    textos: [],
    metricas: [],
    faq: [],
    segmentos: [],
    planos: [
      {
        nome: "Plano Gama",
        tagline: null,
        precoMensal: 597,
        precoSetup: null,
        beneficios: [],
        textoBotao: null,
        maisPopular: false,
      },
      {
        nome: "Plano Alfa",
        tagline: null,
        precoMensal: 297,
        precoSetup: null,
        beneficios: [],
        textoBotao: null,
        maisPopular: false,
      },
    ],
    isaVendasAgenteId: agenteId,
  }
}

function renderizar(entry = "/vitrine-ia/pedido") {
  return render(
    <BibliotecaThemeProvider>
      <MemoryRouter initialEntries={[entry]}>
        <PedidoCompra />
      </MemoryRouter>
    </BibliotecaThemeProvider>,
  )
}

/** Dispara um postMessage ao host como o iframe da subtarefa 1 faria. */
function enviarMensagem(dados: unknown, origin = window.location.origin) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: dados, origin }))
  })
}

const preenchimento = (campos: Record<string, unknown>) => ({
  versao: VITRINE_ISA_VERSAO,
  tipo: "preenchimento",
  campos,
})

beforeEach(() => {
  estado.conteudo = conteudoCom("isa-vendas-1")
  // jsdom não implementa scrollIntoView; o host a chama quando disponível.
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("WidgetIsaVendas na página de pedido (gate de fase)", () => {
  it("monta o iframe da ISA com src de mesma origem quando o agente é publicado", async () => {
    renderizar()
    const iframe = await screen.findByTestId("widget-isa-vendas")
    expect(iframe.tagName).toBe("IFRAME")
    expect(iframe).toHaveAttribute("src", "/vitrine-ia/agente/isa-vendas-1")
  })

  it("isaVendasAgenteId vazio ⇒ nenhum iframe é montado", async () => {
    estado.conteudo = conteudoCom("")
    renderizar()
    await screen.findByTestId("arquivos-input")
    expect(screen.queryByTestId("widget-isa-vendas")).not.toBeInTheDocument()
  })
})

describe("usePonteIsaFormulario — abrir_formulario", () => {
  it("traz o formulário para exibição (scroll) e foco no primeiro campo", async () => {
    renderizar()
    await screen.findByTestId("arquivos-input")

    enviarMensagem({ versao: VITRINE_ISA_VERSAO, tipo: "abrir_formulario" })

    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
    expect(document.activeElement).toBe(screen.getByLabelText(/Nome do negócio/))
  })
})

describe("usePonteIsaFormulario — preenchimento validado", () => {
  it("aplica incrementalmente campos de cada mensagem no estado do formulário", async () => {
    renderizar()
    await screen.findByTestId("arquivos-input")

    enviarMensagem(preenchimento({ nomeNegocio: "Padaria Central" }))
    expect(screen.getByLabelText(/Nome do negócio/)).toHaveValue("Padaria Central")
    // Feedback discreto do campo preenchido pela ISA.
    expect(screen.getByText(DICA_ISA_CAMPO)).toBeInTheDocument()

    // Subsetor diferente na segunda mensagem — o primeiro valor permanece.
    enviarMensagem(
      preenchimento({
        email: "ana@padaria.test",
        telefone: "11988887777",
        ciclo: "anual",
        plano: "Plano Alfa",
      }),
    )
    expect(screen.getByLabelText(/Nome do negócio/)).toHaveValue("Padaria Central")
    expect(screen.getByLabelText(/^E-mail/)).toHaveValue("ana@padaria.test")
    // Mesma máscara da digitação humana.
    expect(screen.getByTestId("campo-telefone")).toHaveValue("+55 (11) 98888-7777")
    expect(screen.getByRole("radio", { name: "Anual" })).toBeChecked()
    expect(screen.getByRole("combobox", { name: /Plano/i })).toHaveTextContent("Plano Alfa")
  })

  it("campo preenchido pela ISA permanece totalmente editável", async () => {
    const user = userEvent.setup()
    renderizar()
    await screen.findByTestId("arquivos-input")

    enviarMensagem(preenchimento({ nomeNegocio: "Padaria Central" }))
    const campo = screen.getByLabelText(/Nome do negócio/)
    expect(campo).not.toBeDisabled()
    expect(campo).not.toHaveAttribute("readonly")

    await user.type(campo, "!")
    expect(campo).toHaveValue("Padaria Central!")
    // Edição manual derruba a dica (o valor agora é do usuário).
    expect(screen.queryByText(DICA_ISA_CAMPO)).not.toBeInTheDocument()
  })

  it("edição manual subsequente vence o re-preenchimento da ISA (outros campos seguem)", async () => {
    const user = userEvent.setup()
    renderizar()
    await screen.findByTestId("arquivos-input")

    enviarMensagem(preenchimento({ nomeNegocio: "Padaria Central", email: "primeiro@isa.test" }))
    await user.type(screen.getByLabelText(/Nome do negócio/), " do Zé")
    expect(screen.getByLabelText(/Nome do negócio/)).toHaveValue("Padaria Central do Zé")

    enviarMensagem(preenchimento({ nomeNegocio: "Nome que a ISA quis impor", email: "novo@isa.test" }))
    expect(screen.getByLabelText(/Nome do negócio/)).toHaveValue("Padaria Central do Zé")
    // Campo não editado pelo usuário aceita o re-preenchimento.
    expect(screen.getByLabelText(/^E-mail/)).toHaveValue("novo@isa.test")
  })

  // Tarefa "Nome da IA" (subtarefa 3): o nome do agente é campo comum da
  // ponte — pré-preenchimento editável, dica e prioridade do usuário iguais
  // aos demais, sem qualquer default "ISA" no estado inicial.
  it("pré-preenche o Nome do agente e a edição manual desmarca a dica", async () => {
    const user = userEvent.setup()
    renderizar()
    await screen.findByTestId("arquivos-input")

    // Estado inicial: vazio — nada de "ISA" ou default no campo.
    const campo = screen.getByLabelText(/Nome do agente/)
    expect(campo).toHaveValue("")

    enviarMensagem(preenchimento({ nomeAgente: "Isabela" }))
    expect(campo).toHaveValue("Isabela")
    expect(campo).not.toBeDisabled()
    expect(campo).not.toHaveAttribute("readonly")
    expect(screen.getByText(DICA_ISA_CAMPO)).toBeInTheDocument()

    // Edição manual subsequente desliga a dica...
    await user.clear(campo)
    await user.type(campo, "Bel")
    expect(screen.queryByText(DICA_ISA_CAMPO)).not.toBeInTheDocument()

    // ...e torna o campo pegajoso: re-preenchimento da ISA não sobrescreve.
    enviarMensagem(preenchimento({ nomeAgente: "Nome que a ISA quis impor" }))
    expect(campo).toHaveValue("Bel")
  })
})

describe("usePonteIsaFormulario — descarte silencioso", () => {
  it("ignora mensagem de origin divergente", async () => {
    renderizar()
    await screen.findByTestId("arquivos-input")

    enviarMensagem(preenchimento({ nomeNegocio: "Injetado" }), "https://exemplo-malicioso.test")
    expect(screen.getByLabelText(/Nome do negócio/)).toHaveValue("")
    expect(screen.queryByText(DICA_ISA_CAMPO)).not.toBeInTheDocument()
  })

  it("ignora schema inválido e campos fora da whitelist sem efeitos", async () => {
    renderizar()
    await screen.findByTestId("arquivos-input")

    const variantes: unknown[] = [
      // sem versão / versão errada
      { tipo: "preenchimento", campos: { nomeNegocio: "A" } },
      { versao: "vitrine-isa/v2", tipo: "preenchimento", campos: { nomeNegocio: "A" } },
      // tipo desconhecido
      { versao: VITRINE_ISA_VERSAO, tipo: "forcar_submit", campos: {} },
      // consentimento e texto livre jamais passam pela ponte
      preenchimento({ consentimentoLgpd: true }),
      preenchimento({ textoLivre: "documento injetado" }),
      // chave de campo fora da whitelist (id interno)
      preenchimento({ id: 7 }),
      // payload não-objeto (string JSON solta)
      JSON.stringify(preenchimento({ nomeNegocio: "Z" })),
    ]
    for (const variante of variantes) {
      enviarMensagem(variante)
    }

    expect(screen.getByLabelText(/Nome do negócio/)).toHaveValue("")
    expect(screen.getByLabelText(/^E-mail/)).toHaveValue("")
    expect(screen.getByTestId("checkbox-lgpd")).not.toBeChecked()
    expect(screen.queryByText(DICA_ISA_CAMPO)).not.toBeInTheDocument()
  })

  it("não aplica campos parcialmente inválidos (strict reprova a mensagem inteira)", async () => {
    renderizar()
    await screen.findByTestId("arquivos-input")

    // email inválido dentro de `campos` → a mensagem inteira é descartada,
    // inclusive o campo válido que vinha junto.
    enviarMensagem(preenchimento({ nomeNegocio: "Ok", email: "nao-e-email" }))
    expect(screen.getByLabelText(/Nome do negócio/)).toHaveValue("")
    expect(screen.getByLabelText(/^E-mail/)).toHaveValue("")
  })
})
