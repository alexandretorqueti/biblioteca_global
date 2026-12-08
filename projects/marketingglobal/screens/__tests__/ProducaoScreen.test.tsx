// @vitest-environment jsdom
/**
 * Testes da ProducaoScreen (macro #11, subtarefa 3) — kanban /producao.
 *
 * Padrão de mock dos testes de tela do monorepo (DashboardScreen/Organizacoes):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path.
 *
 * Cobertura dos critérios de aceite:
 * - render por estado: 12 colunas do §10 (9 fluxo + 3 exceções) e o card na
 *   coluna do seu status;
 * - card FR-03.2 completo: preview, formato, agente, modelo, custo (custoReal
 *   dos jobs da peça), tempo, brief pai + chip FR-01.4, rev;
 * - drop válido → POST /fluxo/peca/transicao com body correto e o card só
 *   move depois que o servidor aceita (sem otimista: pendente = parado na
 *   origem), e o chip do brief é relido;
 * - drop inválido (409) → motivo visível e card NÃO muda de coluna;
 * - clique no card → GET /geracao/status?briefId= (detalhe, seq 4);
 * - integração config.ts ↔ registry: item custom 'producao' no grupo
 *   `producao` resolvendo o componentId registrado.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import ProducaoScreen from "../ProducaoScreen"
import { customScreens } from "../registry"
import { config } from "../../config"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__producaoBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__producaoAuth ?? null,
}))

declare global {
  var __producaoBundle: unknown
  var __producaoAuth: { projeto: { slug: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD genético — espelho do schema.ts)
// ---------------------------------------------------------------------------

const PECA = {
  id: 1,
  briefId: 5,
  rev: 2,
  formato: "video_60s",
  status: "fila",
  thumbnailUrl: "https://cdn.global/thumb-11.png",
  artefinalUrl: null,
  duracaoSegundos: 95,
}

const BRIEF = { id: 5, titulo: "5 erros ao vender no WhatsApp", status: "em_producao", agenteId: 7 }

const AGENTE = { id: 7, nome: "Roteirista" }

const JOBS = [
  {
    id: 90,
    briefId: 5,
    tipo: "roteiro",
    modelo: "gpt-image-1",
    rev: 2,
    status: "sucesso",
    custoEstimadoCentavos: 900,
    custoRealCentavos: 1250,
    duracaoSegundos: 40,
    inicio: "2026-12-01T10:00:00Z",
  },
  {
    id: 91,
    briefId: 5,
    tipo: "video",
    modelo: "sora-2",
    rev: 2,
    status: "sucesso",
    custoEstimadoCentavos: 1000,
    custoRealCentavos: 730,
    duracaoSegundos: 30,
    inicio: "2026-12-01T10:02:00Z",
  },
  // rev antiga e brief alheio: não podem entrar no custo/modelo da peça
  {
    id: 92,
    briefId: 5,
    tipo: "voz",
    modelo: "tts-antigo",
    rev: 1,
    status: "sucesso",
    custoEstimadoCentavos: 10,
    custoRealCentavos: 999999,
    duracaoSegundos: 999,
    inicio: null,
  },
]

const CONSOLIDADO = {
  brief: { id: 5, titulo: BRIEF.titulo, status: BRIEF.status },
  pecas: [{ id: 1, rev: 2, status: "fila" }],
  jobs: [
    { id: 90, tipo: "roteiro", status: "sucesso", rev: 2, custoRealCentavos: 1250 },
    { id: 91, tipo: "video", status: "sucesso", rev: 2, custoRealCentavos: 730 },
  ],
  custo: { estimadoCentavos: 1900, realCentavos: 1980, acumuladoCentavos: 1980 },
}

type ResultadoTransicaoFalso = {
  pecaId: number
  de: string
  para: string
  rev: number
  status: string
  custoAcumuladoCentavos: number
}

type OpcoesBundle = {
  /** resposta do POST transicao: "ok" | objeto de erro simulado. */
  transicao?: "ok" | { status: number; message: string; details?: Record<string, unknown> }
  /** controla quando o POST resolve (teste de ausência de otimista). */
  transicaoPendente?: Promise<ResultadoTransicaoFalso>
  /** status do brief relido após a transição (detalhe GET /briefs/5). */
  briefDepois?: string
}

function montarBundle(opcoes: OpcoesBundle = {}): void {
  const request = vi.fn(async (method: string, path: string, opts?: { body?: unknown; query?: Record<string, unknown> }) => {
    if (method === "GET" && path === "/marketingglobal/pecas") {
      return { items: [PECA], total: 1, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/marketingglobal/briefs") {
      return { items: [BRIEF], total: 1, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/marketingglobal/jobs") {
      return { items: JOBS, total: JOBS.length, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/marketingglobal/agentes_config") {
      return { items: [AGENTE], total: 1, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/marketingglobal/briefs/5") {
      return { ...BRIEF, status: opcoes.briefDepois ?? BRIEF.status }
    }
    if (method === "GET" && path === "/geracao/status") {
      return CONSOLIDADO
    }
    if (method === "POST" && path === "/fluxo/peca/transicao") {
      if (opcoes.transicaoPendente) return opcoes.transicaoPendente
      const erro = opcoes.transicao
      if (erro && erro !== "ok") {
        throw { status: erro.status, message: erro.message, details: erro.details }
      }
      const body = opts?.body as { pecaId: number; para: string }
      return {
        pecaId: body.pecaId,
        de: PECA.status,
        para: body.para,
        rev: PECA.rev,
        status: body.para,
        custoAcumuladoCentavos: 1980,
      }
    }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__producaoBundle = { http: { request } }
}

function montar(): void {
  globalThis.__producaoAuth = { projeto: { slug: "marketingglobal" } }
}

function renderizar(): void {
  render(
    <BibliotecaThemeProvider>
      <ProducaoScreen />
    </BibliotecaThemeProvider>,
  )
}

function simularDrag(card: HTMLElement, coluna: HTMLElement): void {
  const dataTransfer = {
    setData: vi.fn(),
    getData: vi.fn((tipo: string) => (tipo === "text/plain" ? card.getAttribute("data-testid")?.replace("peca-card-", "") ?? "" : "")),
    effectAllowed: "move",
    dropEffect: "move",
  }
  fireEvent.dragStart(card, { dataTransfer })
  fireEvent.dragOver(coluna, { dataTransfer })
  fireEvent.drop(coluna, { dataTransfer })
  fireEvent.dragEnd(card, { dataTransfer })
}

beforeEach(() => {
  montar()
})

afterEach(() => {
  cleanupGlobais()
})

function cleanupGlobais(): void {
  delete globalThis.__producaoBundle
  delete globalThis.__producaoAuth
}

// ---------------------------------------------------------------------------
// 1) Colunas = estados do §10
// ---------------------------------------------------------------------------

it("renderiza as 9 colunas do fluxo principal e as 3 do raio de exceções", async () => {
  montarBundle()
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())

  for (const status of [
    "fila",
    "gerando",
    "pronta",
    "em_revisao",
    "aprovada",
    "agendada",
    "publicando",
    "publicada",
    "analisando",
    "falho",
    "falha_publish",
    "cancelado",
  ]) {
    expect(screen.getByTestId(`kanban-coluna-${status}`)).toBeInTheDocument()
  }
  expect(screen.getByText("Falha de publicação")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// 2) Render por estado — card na coluna do status
// ---------------------------------------------------------------------------

it("posiciona cada card na coluna do seu estado (todas as 12)", async () => {
  const todas = [
    "fila",
    "gerando",
    "pronta",
    "em_revisao",
    "aprovada",
    "agendada",
    "publicando",
    "publicada",
    "analisando",
    "falho",
    "falha_publish",
    "cancelado",
  ].map((status, i) => ({ ...PECA, id: 100 + i, status }))
  const request = vi.fn(async (method: string, path: string) => {
    if (path === "/marketingglobal/pecas") return { items: todas, total: todas.length }
    if (path === "/marketingglobal/briefs") return { items: [BRIEF], total: 1 }
    if (path === "/marketingglobal/jobs") return { items: [], total: 0 }
    if (path === "/marketingglobal/agentes_config") return { items: [], total: 0 }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__producaoBundle = { http: { request } }
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())

  todas.forEach((peca, i) => {
    const coluna = screen.getByTestId(`kanban-coluna-${String(peca.status)}`)
    expect(within(coluna).getByTestId(`peca-card-${String(100 + i)}`)).toBeInTheDocument()
  })
})

// ---------------------------------------------------------------------------
// 3) Card FR-03.2 completo
// ---------------------------------------------------------------------------

it("card exibe preview, formato, agente, modelo, custo real, tempo, brief pai + chip e rev", async () => {
  montarBundle()
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())

  const card = screen.getByTestId("peca-card-1")
  // preview pela thumbnailUrl
  expect(within(card).getByRole("img", { name: "Preview da peça 1" })).toHaveAttribute(
    "src",
    "https://cdn.global/thumb-11.png",
  )
  // formato
  expect(within(card).getByText("Vídeo 60s")).toBeInTheDocument()
  // rev
  expect(within(card).getByTestId("card-rev-1")).toHaveTextContent("rev 2")
  // brief pai: título + status FR-01.4
  expect(within(card).getByTestId("card-brief-1")).toHaveTextContent("5 erros ao vender no WhatsApp")
  expect(within(card).getByTestId("card-brief-status-1")).toHaveTextContent("Em produção")
  // agente vem do brief pai via agentes_config
  expect(within(card).getByTestId("card-agente-1")).toHaveTextContent("Roteirista")
  // modelo do último job da peça (rev 2), custo = SUM custoRealCentavos dos jobs da rev
  expect(within(card).getByTestId("card-modelo-1")).toHaveTextContent("sora-2")
  expect(within(card).getByTestId("card-custo-1")).toHaveTextContent(/R\$\s*19,80/)
  // tempo: duracaoSegundos da peça → 1:35 (o custo 999999 do job de rev 1 ficou de fora)
  expect(within(card).getByTestId("card-tempo-1")).toHaveTextContent("1:35")
})

it("card sem thumbnail mostra placeholder por formato", async () => {
  const request = vi.fn(async (method: string, path: string) => {
    if (path === "/marketingglobal/pecas")
      return { items: [{ ...PECA, thumbnailUrl: null, formato: "arte" }], total: 1 }
    if (path === "/marketingglobal/briefs") return { items: [BRIEF], total: 1 }
    if (path === "/marketingglobal/jobs") return { items: [], total: 0 }
    if (path === "/marketingglobal/agentes_config") return { items: [], total: 0 }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__producaoBundle = { http: { request } }
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())
  expect(screen.queryByRole("img", { name: "Preview da peça 1" })).toBeNull()
  expect(screen.getByTestId("card-placeholder-1")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// 4) Drop válido — server-side, sem otimista, body correto
// ---------------------------------------------------------------------------

it("drop válido chama POST /fluxo/peca/transicao com body correto e move após o aceite", async () => {
  montarBundle()
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())

  const request = (globalThis.__producaoBundle as { http: { request: ReturnType<typeof vi.fn> } }).http
    .request
  simularDrag(screen.getByTestId("peca-card-1"), screen.getByTestId("kanban-coluna-gerando"))

  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/fluxo/peca/transicao",
      expect.objectContaining({
        body: { pecaId: 1, para: "gerando" },
        auth: "access",
      }),
    ),
  )
  // card move só quando o servidor confirma
  await waitFor(() =>
    expect(within(screen.getByTestId("kanban-coluna-gerando")).getByTestId("peca-card-1")).toBeInTheDocument(),
  )
  expect(within(screen.getByTestId("kanban-coluna-fila")).queryByTestId("peca-card-1")).toBeNull()
  // o back também é consultado para atualizar o chip do brief pai
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith("GET", "/marketingglobal/briefs/5", expect.objectContaining({ auth: "access" })),
  )
})

it("não move o card enquanto a transição está pendente (otimista proibido)", async () => {
  let liberar!: (v: ResultadoTransicaoFalso) => void
  const pendente = new Promise<ResultadoTransicaoFalso>((resolve) => {
    liberar = resolve
  })
  montarBundle({ transicaoPendente: pendente })
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())

  simularDrag(screen.getByTestId("peca-card-1"), screen.getByTestId("kanban-coluna-pronta"))
  // enquanto pendente, o card continua na origem
  expect(within(screen.getByTestId("kanban-coluna-fila")).getByTestId("peca-card-1")).toBeInTheDocument()

  liberar({ pecaId: 1, de: "fila", para: "pronta", rev: 2, status: "pronta", custoAcumuladoCentavos: 1980 })
  await waitFor(() =>
    expect(within(screen.getByTestId("kanban-coluna-pronta")).getByTestId("peca-card-1")).toBeInTheDocument(),
  )
})

it("chip do status do brief é atualizado após a transição aceita", async () => {
  montarBundle({ briefDepois: "concluido" })
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())
  expect(within(screen.getByTestId("peca-card-1")).getByTestId("card-brief-status-1")).toHaveTextContent(
    "Em produção",
  )

  simularDrag(screen.getByTestId("peca-card-1"), screen.getByTestId("kanban-coluna-gerando"))
  await waitFor(() =>
    expect(within(screen.getByTestId("peca-card-1")).getByTestId("card-brief-status-1")).toHaveTextContent(
      "Concluído",
    ),
  )
})

// ---------------------------------------------------------------------------
// 5) Drop inválido — 409 com motivo, snap-back
// ---------------------------------------------------------------------------

it("drop inválido mostra o motivo retornado e o card não sai da origem", async () => {
  montarBundle({
    transicao: {
      status: 409,
      message: "Transição de estado inválida",
      details: {
        codigo: "transicao_invalida",
        de: "fila",
        para: "publicada",
        motivo: "Só 'aprovada' agenda; só 'agendada' publica.",
      },
    },
  })
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())

  simularDrag(screen.getByTestId("peca-card-1"), screen.getByTestId("kanban-coluna-publicada"))

  const alerta = await screen.findByTestId("recusa-alert")
  expect(alerta).toHaveTextContent("Só 'aprovada' agenda; só 'agendada' publica.")
  // snap-back: o card NUNCA foi movido — segue na coluna de origem
  expect(within(screen.getByTestId("kanban-coluna-fila")).getByTestId("peca-card-1")).toBeInTheDocument()
  expect(within(screen.getByTestId("kanban-coluna-publicada")).queryByTestId("peca-card-1")).toBeNull()
})

// ---------------------------------------------------------------------------
// 6) Clique no card → detalhe com GET /geracao/status?briefId=
// ---------------------------------------------------------------------------

it("clique no card abre o detalhe lendo /geracao/status do brief pai", async () => {
  montarBundle()
  renderizar()
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())

  fireEvent.click(screen.getByTestId("peca-card-1"))

  const request = (globalThis.__producaoBundle as { http: { request: ReturnType<typeof vi.fn> } }).http
    .request
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "GET",
      "/geracao/status",
      expect.objectContaining({ query: { briefId: 5 }, auth: "access" }),
    ),
  )
  const drawer = await screen.findByTestId("detalhe-drawer")
  expect(within(drawer).getByText(/Peça 1 · rev 2/)).toBeInTheDocument()
  // FR-03.3: o custo aparece em mais de um lugar do detalhe (linhagem de
  // revisões + acumulado consolidado) — pelo menos um exibe o valor.
  expect(within(drawer).getAllByText(/R\$\s*19,80/).length).toBeGreaterThan(0)
})

// ---------------------------------------------------------------------------
// 7) registry ↔ config (rota do menu resolve o componentId)
// ---------------------------------------------------------------------------

it("registry expõe o componentId e config declara item custom 'producao' no grupo producao", () => {
  expect(customScreens["marketingglobal-producao"]).toBeDefined()

  const grupo = config.groups.find((g) => g.id === "producao")
  expect(grupo).toBeDefined()
  const item = grupo?.items?.find((i) => i.path === "producao")
  expect(item).toBeDefined()
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-producao" })
})
