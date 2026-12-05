// @vitest-environment jsdom
/**
 * Testes da AprovacaoScreen (macro #11, subtarefa 6) — gate humano UC-03.
 *
 * Padrão de mock dos testes de tela do monorepo (Dashboard/Producao):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path+query.
 *
 * Cobertura dos critérios de aceite:
 * - config.ts ↔ config.json ↔ registry: item 'Aprovação' no grupo `producao`
 *   (screen custom) e componentId resolvable — as duas fontes em sync;
 * - lista SOMENTE peças do gate (`GET /pecas?status=pronta|em_revisao`), com
 *   preview, formato, rev, custo (custo_real dos jobs por brief+rev) e brief pai;
 * - UC-03 em ≤3 interações: abrir → "selecionar todas" → "Aprovar
 *   selecionadas (8)" = UMA chamada POST /aprovacao/aprovar com os 8 ids e
 *   feedback peça a peça (N aprovações ↔ N logs; o contador é o do payload);
 * - 409 do lote reflete as peças inválidas com o estado real e NADA muda
 *   antes do servidor (sem otimista);
 * - recusa: confirmar desabilitado com comentário vazio/só-espaços + erro
 *   explicativo; comentário válido → POST /aprovacao/recusar → feedback da
 *   derivada rev+1; 400 do back é refletido DENTRO do modal;
 * - auto-publish: switch só para admin; ligar exige 2 passos (dupla
 *   confirmação) e um único POST /aprovacao/auto-publish; cancelar no meio
 *   não chama; o estado do switch segue a resposta do servidor.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import AprovacaoScreen from "../AprovacaoScreen"
import { customScreens } from "../registry"
import { config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__aprovacaoBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__aprovacaoAuth ?? null,
}))

declare global {
  var __aprovacaoBundle: unknown
  var __aprovacaoAuth: { projeto: { slug: string; perfil: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD genérico — espelho do schema.ts)
// ---------------------------------------------------------------------------

interface PecaMassa {
  id: number
  briefId: number
  rev: number
  formato: string
  status: string
  thumbnailUrl: string | null
  artefinalUrl: string | null
  autoPublishAllowed: boolean
}

/** 8 peças no gate (4 prontas + 4 em revisão) + 1 fora do gate. */
const PECAS_GATE: PecaMassa[] = [
  { id: 101, briefId: 5, rev: 1, formato: "arte", status: "pronta", thumbnailUrl: "https://cdn.global/t101.png", artefinalUrl: "https://cdn.global/a101.png", autoPublishAllowed: false },
  { id: 102, briefId: 5, rev: 2, formato: "video_60s", status: "pronta", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: false },
  { id: 103, briefId: 6, rev: 1, formato: "short", status: "pronta", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: false },
  { id: 104, briefId: 6, rev: 3, formato: "carrossel", status: "pronta", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: false },
  { id: 105, briefId: 5, rev: 1, formato: "video_30s", status: "em_revisao", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: false },
  { id: 106, briefId: 6, rev: 1, formato: "arte", status: "em_revisao", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: false },
  { id: 107, briefId: 7, rev: 2, formato: "short", status: "em_revisao", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: false },
  { id: 108, briefId: 7, rev: 1, formato: "video_60s", status: "em_revisao", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: false },
]

const PECAS_FORA_GATE: PecaMassa[] = [
  { id: 109, briefId: 8, rev: 1, formato: "arte", status: "publicada", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: true },
  { id: 110, briefId: 8, rev: 1, formato: "arte", status: "fila", thumbnailUrl: null, artefinalUrl: null, autoPublishAllowed: false },
]

const BRIEFS = [
  { id: 5, titulo: "5 erros ao vender no WhatsApp", status: "em_producao" },
  { id: 6, titulo: "Como automatizar atendimento", status: "em_producao" },
  { id: 7, titulo: "Case: loja que vende dormindo", status: "concluido" },
]

/** custo_real por (brief, rev): peça 101 = 1000+250 → R$ 12,50. */
const JOBS = [
  { id: 90, briefId: 5, rev: 1, custoRealCentavos: 1000 },
  { id: 91, briefId: 5, rev: 1, custoRealCentavos: 250 },
  { id: 92, briefId: 5, rev: 2, custoRealCentavos: 4100 },
  { id: 93, briefId: 6, rev: 1, custoRealCentavos: 800 },
  { id: 94, briefId: 6, rev: 3, custoRealCentavos: null },
  // brief fora do gate: não pode contaminar custo de nenhuma peça listada
  { id: 95, briefId: 8, rev: 1, custoRealCentavos: 999999 },
]

// ---------------------------------------------------------------------------
// Bundle falso com estado (o gate muda só quando o "servidor" aceita)
// ---------------------------------------------------------------------------

interface Overrides {
  perfil?: string
  aprovarErro?: { status: number; message: string; details?: unknown }
  recusarErro?: { status: number; message: string }
  autoPublishErro?: { status: number; message: string }
}

function montarBundle(overrides: Overrides = {}): { request: ReturnType<typeof vi.fn> } {
  const vivas = PECAS_GATE.map((p) => ({ ...p }))

  const request = vi.fn(async (method: string, path: string, opts?: { query?: Record<string, string | number>; body?: unknown }) => {
    if (method === "GET" && path === "/marketingglobal/pecas") {
      const status = String(opts?.query?.status ?? "")
      const itens = vivas.filter((p) => p.status === status)
      return { items: itens, total: itens.length, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/marketingglobal/briefs") {
      return { items: BRIEFS, total: BRIEFS.length, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/marketingglobal/jobs") {
      return { items: JOBS, total: JOBS.length, page: 1, pageSize: 100 }
    }
    if (method === "POST" && path === "/aprovacao/aprovar") {
      if (overrides.aprovarErro) throw overrides.aprovarErro
      const ids = (opts?.body as { pecasIds: number[] }).pecasIds
      // all-or-nothing: só escreve quando o servidor aceita (a tela não otimista)
      for (let i = vivas.length - 1; i >= 0; i--) {
        if (ids.includes(vivas[i]?.id ?? -1)) vivas.splice(i, 1)
      }
      return { aprovadas: ids.length, pecaIds: ids }
    }
    if (method === "POST" && path === "/aprovacao/recusar") {
      if (overrides.recusarErro) throw overrides.recusarErro
      const body = opts?.body as { pecaId: number; comentario: string }
      return {
        pecaOriginalId: body.pecaId,
        pecaDerivadaId: body.pecaId + 1000,
        revAnterior: 1,
        novaRev: 2,
        jobId: 777,
      }
    }
    if (method === "POST" && path === "/aprovacao/auto-publish") {
      if (overrides.autoPublishErro) throw overrides.autoPublishErro
      const body = opts?.body as { pecaId: number; ativo: boolean }
      const peca = vivas.find((p) => p.id === body.pecaId)
      if (peca) peca.autoPublishAllowed = body.ativo
      return { pecaId: body.pecaId, autoPublishAllowed: body.ativo }
    }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__aprovacaoBundle = { http: { request } }
  return { request }
}

function montar(perfil = "admin"): void {
  globalThis.__aprovacaoAuth = { projeto: { slug: "marketingglobal", perfil } }
}

async function renderizar(): Promise<void> {
  render(
    <BibliotecaThemeProvider>
      <AprovacaoScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("cartao-peca-101")).toBeInTheDocument())
}

/**
 * Input do switch por testid-raiz: no MUI v7 o `inputProps.aria-label` do
 * Switch não chega ao <input> (diferente do Checkbox), então a query por
 * role+name não é estável — o DOM real do controle é a fonte.
 */
function switchInput(id: number): HTMLInputElement {
  const root = screen.getByTestId(`switch-auto-publish-${String(id)}`)
  const input = root.querySelector("input")
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`input do auto-publish da peça ${String(id)} ausente`)
  }
  return input
}

beforeEach(() => {
  montar()
})

afterEach(() => {
  delete globalThis.__aprovacaoBundle
  delete globalThis.__aprovacaoAuth
})

// ---------------------------------------------------------------------------
// 1. Registro: config.ts ↔ config.json ↔ registry (menu Produção › Aprovação)
// ---------------------------------------------------------------------------

it("config declara 'Aprovação' no grupo producao com a tela custom registrada", () => {
  expect(customScreens["marketingglobal-aprovacao"]).toBeDefined()

  const grupo = config.groups.find((g) => g.id === "producao")
  expect(grupo).toBeDefined()
  const item = grupo?.items?.find((i) => i.id === "aprovacao")
  expect(item).toBeDefined()
  expect(item?.label).toBe("Aprovação")
  expect(item?.path).toBe("aprovacao")
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-aprovacao" })
})

it("config.json permanece em sync com config.ts (regra das duas fontes)", () => {
  expect(configJson).toEqual(JSON.parse(JSON.stringify(config)))
})

// ---------------------------------------------------------------------------
// 2. Carga: só peças do gate, com os campos do cartão
// ---------------------------------------------------------------------------

it("lista só prontas/em_revisao via filtros do gate e o cartão traz preview, formato, rev, custo e brief pai", async () => {
  const { request } = montarBundle()
  await renderizar()

  // duas chamadas filtradas por status (espelho ESTADOS_GATE do back)
  const getpecas = request.mock.calls.filter(
    (c) => c[0] === "GET" && c[1] === "/marketingglobal/pecas",
  )
  const statuses = getpecas.map((c) => String((c[2] as { query?: Record<string, string> })?.query?.status))
  expect(statuses).toContain("pronta")
  expect(statuses).toContain("em_revisao")
  // nenhum estado fora do gate é consultado na API
  for (const fora of PECAS_FORA_GATE) {
    expect(statuses).not.toContain(fora.status)
  }

  // só as 8 do gate; publicadas/fila não entram
  expect(screen.getAllByTestId(/^cartao-peca-\d+$/)).toHaveLength(8)
  expect(screen.queryByTestId("cartao-peca-109")).toBeNull()
  expect(screen.queryByTestId("cartao-peca-110")).toBeNull()

  // cartão da peça 101: preview real, rev, status, brief pai, custo (jobs 1000+250)
  const cartao = screen.getByTestId("cartao-peca-101")
  expect(within(cartao).getByTestId("card-preview-101")).toHaveAttribute("src", "https://cdn.global/t101.png")
  expect(within(cartao).getByTestId("card-rev-101")).toHaveTextContent("rev 1")
  expect(within(cartao).getByTestId("card-status-101")).toHaveTextContent("Pronta")
  expect(within(cartao).getByTestId("card-brief-101")).toHaveTextContent("5 erros ao vender no WhatsApp")
  expect(within(cartao).getByTestId("card-custo-101")).toHaveTextContent("R$ 12,50")

  // sem thumbnail → placeholder presente (não some o preview)
  expect(within(screen.getByTestId("cartao-peca-102")).getByTestId("card-preview-102")).toBeInTheDocument()
  // custo sem registro é honesto: "—"
  expect(within(screen.getByTestId("cartao-peca-104")).getByTestId("card-custo-104")).toHaveTextContent("—")

  // barra de ação fixa visível sem rolar, desabilitada com 0 selecionadas
  expect(screen.getByTestId("barra-acoes")).toBeInTheDocument()
  expect(screen.getByTestId("botao-aprovar-selecionadas")).toBeDisabled()
  expect(screen.getByTestId("botao-aprovar-selecionadas")).toHaveTextContent("Aprovar selecionadas (0)")
})

// ---------------------------------------------------------------------------
// 3. UC-03: 8 peças, 1 clique, 1 chamada, feedback peça a peça
// ---------------------------------------------------------------------------

it("aprova 8 peças em lote com 1 clique (≤3 interações) numa única chamada e feedback por peça", async () => {
  const { request } = montarBundle()
  await renderizar()

  // interação 1: selecionar todas; interação 2: aprovar. (abrir foi automático)
  fireEvent.click(screen.getByRole("checkbox", { name: "Selecionar todas as peças" }))
  expect(screen.getByTestId("contador-selecionadas")).toHaveTextContent("8 selecionada(s)")
  expect(screen.getByTestId("botao-aprovar-selecionadas")).toHaveTextContent("Aprovar selecionadas (8)")
  fireEvent.click(screen.getByTestId("botao-aprovar-selecionadas"))

  await waitFor(() => expect(screen.getByTestId("contador-selecionadas")).toHaveTextContent("0 selecionada(s)"))

  const aprov = request.mock.calls.filter(
    (c) => c[0] === "POST" && c[1] === "/aprovacao/aprovar",
  )
  expect(aprov).toHaveLength(1)
  const body = (aprov[0] as [string, string, { body: { pecasIds: number[] } }])[2].body
  expect([...body.pecasIds].sort((a, b) => a - b)).toEqual([101, 102, 103, 104, 105, 106, 107, 108])

  // feedback peça a peça: 8 linhas "Peça #N — aprovada" + título 1 log por peça
  const feedback = screen.getByTestId("feedback-acao")
  expect(feedback).toHaveTextContent("8 peça(s) aprovada(s) em 1 lote")
  expect(within(feedback).getAllByTestId("feedback-linha")).toHaveLength(8)
  for (const id of [101, 108]) {
    expect(within(feedback).getByText(`Peça #${String(id)} — aprovada`)).toBeInTheDocument()
  }

  // saem da lista (releitura pós-servidor, não otimista)
  await waitFor(() => expect(screen.queryByTestId("cartao-peca-101")).toBeNull())
  expect(screen.queryByTestId("cartao-peca-108")).toBeNull()
})

it("multisseleção individual: toque no cartão seleciona sem duplicar o toggle", async () => {
  montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("cartao-peca-101"))
  expect(screen.getByTestId("contador-selecionadas")).toHaveTextContent("1 selecionada(s)")
  fireEvent.click(screen.getByRole("checkbox", { name: "Selecionar peça 102" }))
  expect(screen.getByTestId("contador-selecionadas")).toHaveTextContent("2 selecionada(s)")
  fireEvent.click(screen.getByTestId("cartao-peca-101"))
  expect(screen.getByTestId("contador-selecionadas")).toHaveTextContent("1 selecionada(s)")
})

// ---------------------------------------------------------------------------
// 4. 409 do lote: peças inválidas refletidas, nada muda antes do servidor
// ---------------------------------------------------------------------------

it("lote com peça inválida (409) lista as inválidas com estado real e mantém as peças na fila", async () => {
  montarBundle({
    aprovarErro: {
      status: 409,
      message: "lote recusado na pré-validação: peça 103 (aprovada)",
      details: { invalidas: [{ id: 103, status: "aprovada" }] },
    },
  })
  await renderizar()

  fireEvent.click(screen.getByRole("checkbox", { name: "Selecionar todas as peças" }))
  fireEvent.click(screen.getByTestId("botao-aprovar-selecionadas"))

  await waitFor(() => expect(screen.getByTestId("feedback-acao")).toBeInTheDocument())
  const feedback = screen.getByTestId("feedback-acao")
  expect(feedback).toHaveTextContent("Lote não aplicado")
  expect(within(feedback).getByText("Peça #103 — estado atual: aprovada")).toBeInTheDocument()
  // nothing left the gate (server wrote nothing; the list was re-read)
  expect(screen.getByTestId("cartao-peca-101")).toBeInTheDocument()
  expect(screen.getByTestId("contador-selecionadas")).toHaveTextContent("0 selecionada(s)")
})

// ---------------------------------------------------------------------------
// 5/6. Recusa: bloqueio na UI + 400 do backend refletido no modal
// ---------------------------------------------------------------------------

it("recusa exige comentário: confirmar desabilitado (vazio/só-espaços) com erro explicativo; texto válido → POST e rev+1 no feedback", async () => {
  const { request } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-recusar-101"))
  const modal = screen.getByRole("dialog")
  expect(within(modal).getByTestId("recusa-modal-titulo")).toHaveTextContent("Recusar peça 101")

  // empty: confirm stays disabled (UI barrier)
  const confirmar = within(modal).getByTestId("botao-confirmar-recusa")
  expect(confirmar).toBeDisabled()

  // spaces-only: still disabled
  fireEvent.change(within(modal).getByPlaceholderText(/O que precisa mudar/i), { target: { value: "   " } })
  expect(confirmar).toBeDisabled()

  // valid comment → enabled, one call with the right body
  fireEvent.change(within(modal).getByPlaceholderText(/O que precisa mudar/i), { target: { value: "trocar a trilha e o CTA final" } })
  fireEvent.click(within(modal).getByTestId("botao-confirmar-recusa"))

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  const recusos = request.mock.calls.filter(
    (c) => c[0] === "POST" && c[1] === "/aprovacao/recusar",
  )
  expect(recusos).toHaveLength(1)
  expect((recusos[0] as [string, string, { body: unknown }])[2].body).toEqual({
    pecaId: 101,
    comentario: "trocar a trilha e o CTA final",
  })

  const feedback = screen.getByTestId("feedback-acao")
  expect(feedback).toHaveTextContent("Peça #101 recusada")
  expect(within(feedback).getByText(/peça #1101 \(rev 2\)/)).toBeInTheDocument()
  expect(within(feedback).getByText(/job #777/)).toBeInTheDocument()
})

it("400 do backend na recusa é refletido dentro do modal sem fechar (barreira dura do /recusar)", async () => {
  montarBundle({ recusarErro: { status: 400, message: "comentario da recusa é obrigatório (texto não vazio)" } })
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-recusar-102"))
  const modal = screen.getByRole("dialog")
  fireEvent.change(within(modal).getByPlaceholderText(/O que precisa mudar/i), { target: { value: "reduzir o texto do slide 2" } })
  fireEvent.click(within(modal).getByTestId("botao-confirmar-recusa"))

  await waitFor(() =>
    expect(within(screen.getByRole("dialog")).getByText("comentario da recusa é obrigatório (texto não vazio)")).toBeInTheDocument(),
  )
  // modal stays open, piece still pending
  expect(screen.getByTestId("cartao-peca-102")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// 7. Auto-publish: admin-only + dupla confirmação
// ---------------------------------------------------------------------------

it("switch de auto-publish só aparece para admin", async () => {
  montar("gerente")
  montarBundle()
  await renderizar()
  expect(screen.queryByTestId(/^switch-auto-publish-/)).toBeNull()
})

it("ligar auto-publish exige 2 passos e dispara um único POST; cancelar no passo 1 não chama", async () => {
  const { request } = montarBundle()
  await renderizar()

  const sw = switchInput(101)
  expect(sw).not.toBeChecked()
  fireEvent.click(sw)

  // passo 1: "Tem certeza?" ainda não — é a primeira pergunta, sem botão final
  const dialog = screen.getByRole("dialog")
  expect(within(dialog).getByTestId("dialog-auto-publish")).toHaveTextContent("Liberar auto-publish da peça 101?")
  expect(within(dialog).queryByTestId("botao-confirmar-auto-publish")).toBeNull()
  expect(request.mock.calls.filter((c) => c[1] === "/aprovacao/auto-publish")).toHaveLength(0)

  // cancel at step 1 → no call, switch untouched
  fireEvent.click(within(dialog).getByTestId("botao-cancelar-auto-publish"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(switchInput(101)).not.toBeChecked()

  // full double confirmation
  fireEvent.click(switchInput(101))
  fireEvent.click(within(screen.getByRole("dialog")).getByTestId("botao-proximo-auto-publish"))
  const passo2 = screen.getByRole("dialog")
  expect(within(passo2).getByTestId("dialog-auto-publish")).toHaveTextContent("Tem certeza?")
  fireEvent.click(within(passo2).getByTestId("botao-confirmar-auto-publish"))

  await waitFor(() => expect(screen.getByTestId("feedback-acao")).toBeInTheDocument())
  const chamadas = request.mock.calls.filter((c) => c[1] === "/aprovacao/auto-publish")
  expect(chamadas).toHaveLength(1)
  expect((chamadas[0] as [string, string, { body: unknown }])[2].body).toEqual({ pecaId: 101, ativo: true })
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("LIBERADO")
  // switch follows the server answer (re-read keeps it on)
  await waitFor(() => expect(switchInput(101)).toBeChecked())
})
