// @vitest-environment jsdom
/**
 * Testes da AgendaScreen (macro #11, subtarefa 6) — tela /agenda.
 *
 * Padrão de mock dos testes de tela do monorepo (ProducaoScreen):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path contra um falso
 * servidor ESTADUAL (a lista de publicações só muda quando o endpoint
 * aceita — é isso que prova a ausência de optimistic UI).
 *
 * Cobertura dos critérios de aceite:
 * - calendário mês/semana com chips por status (agendada/manual_pendente/
 *   publicada/falha_publish/cancelada);
 * - agendar, reagendar, baixar pack e marcar publicado chamam os endpoints
 *   corretos do módulo agenda;
 * - 409 → motivo visível e o item NÃO se move no calendário (snap-back — sem
 *   otimista, a UI só reflete o estado confirmado pelo servidor);
 * - só peças `aprovadas` aparecem no seletor de agendamento;
 * - item `publicada` é readonly (nenhum botão de ação);
 * - default "próxima janela do canal" no modal de agendamento;
 * - lote por canal → POST /agenda/proxima-janela com resumo visível;
 * - integração config.ts ↔ config.json ↔ registry (regra das duas fontes).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import AgendaScreen, {
  dateParaInputLocal,
  parseJanelaCanal,
  proximaJanelaLocal,
} from "../AgendaScreen"
import { customScreens } from "../registry"
import { config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__agendaBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__agendaAuth ?? null,
}))

declare global {
  var __agendaBundle: unknown
  var __agendaAuth: { projeto: { slug: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD genético — espelho do schema.ts)
// ---------------------------------------------------------------------------

function agoraBase(): Date {
  return new Date()
}

/** `YYYY-MM-DD` local de hoje + offset (mesma chave que a tela usa p/ célula). */
function chaveDia(offsetDias: number, hora = 19, minuto = 0): string {
  const n = agoraBase()
  const d = new Date(n.getFullYear(), n.getMonth(), n.getDate() + offsetDias, hora, minuto, 0, 0)
  const mm = String(d.getMonth() + 1).padStart(2, "0")
  const dd = String(d.getDate()).padStart(2, "0")
  return `${String(d.getFullYear())}-${mm}-${dd}`
}

/** ISO UTC correspondente ao dia local (o servidor devolve ISO). */
function isoDia(offsetDias: number, hora = 19, minuto = 0): string {
  const n = agoraBase()
  return new Date(n.getFullYear(), n.getMonth(), n.getDate() + offsetDias, hora, minuto, 0, 0).toISOString()
}

/** Dia 25 do mês corrente (sempre visível na grade mensal; ≠ hoje). */
function chaveDiaAlvo(): string {
  const n = agoraBase()
  const dia = n.getDate() === 25 ? 26 : 25
  const mm = String(n.getMonth() + 1).padStart(2, "0")
  return `${String(n.getFullYear())}-${mm}-${String(dia).padStart(2, "0")}`
}

/** Dias do MÊS CORRENTE para a massa de chips. No fim do mês, hoje+1..hoje+4
 * cairiam fora da grade mensal exibida (o padding do mês adjacente tem no
 * máximo 6 dias), e os chips sumiriam das asserções `dia-<chave>`. Um dia 1..28
 * do mês corrente é SEMPRE célula da grade. Excluímos hoje (evita duplicar
 * rótulos de status na mesma célula) e o dia alvo dos testes de reagendar. */
function diasDaMassa(quantidade: number): number[] {
  const n = agoraBase()
  const alvoDia = n.getDate() === 25 ? 26 : 25
  const candidatos = [4, 8, 12, 16, 20, 24, 28].filter((d) => d !== n.getDate() && d !== alvoDia)
  return candidatos.slice(0, quantidade)
}

/** `YYYY-MM-DD` do dia D do mês corrente (chave de célula da grade). */
function chaveDiaMes(dia: number): string {
  const n = agoraBase()
  const mm = String(n.getMonth() + 1).padStart(2, "0")
  return `${String(n.getFullYear())}-${mm}-${String(dia).padStart(2, "0")}`
}

/** ISO UTC do dia D do mês corrente às `hora`:00 (mesma convenção de isoDia). */
function isoDiaMes(dia: number, hora = 19, minuto = 0): string {
  const n = agoraBase()
  return new Date(n.getFullYear(), n.getMonth(), dia, hora, minuto, 0, 0).toISOString()
}

const DIAS_MASSA = diasDaMassa(5)

const CANAIS = [
  { id: 11, tipo: "youtube", nome: "Canal Alpha", janelaPadrao: "19:00" },
  { id: 12, tipo: "instagram", nome: "Canal Beta", janelaPadrao: "sex 18h30" },
]

const PECAS = [
  { id: 1, rev: 2, formato: "video_60s", status: "aprovada" },
  { id: 2, rev: 1, formato: "arte", status: "pronta" },
  { id: 3, rev: 1, formato: "short", status: "fila" },
  { id: 4, rev: 3, formato: "video_30s", status: "aprovada" },
]

interface PubFake {
  id: number
  pecaId: number
  canalId: number
  agendadoPara: string | null
  status: string | null
  urlPublicada: string | null
  shortlink: string | null
}

function pubsIniciais(): PubFake[] {
  // pub 7 fica HOJE (célula usada por várias asserções); os demais em dias do
  // mês corrente (ver diasDaMassa) para nunca caírem fora da grade exibida.
  const [d1, d2, d3, d4] = DIAS_MASSA
  return [
    { id: 7, pecaId: 1, canalId: 11, agendadoPara: isoDia(0), status: "agendada", urlPublicada: null, shortlink: "https://glb.co/ab12cd" },
    { id: 8, pecaId: 4, canalId: 11, agendadoPara: isoDiaMes(d1), status: "publicada", urlPublicada: "https://youtu.be/xyz789", shortlink: "https://glb/cd34ef" },
    { id: 9, pecaId: 1, canalId: 12, agendadoPara: isoDiaMes(d2), status: "manual_pendente", urlPublicada: null, shortlink: "https://glb/gh56ij" },
    { id: 10, pecaId: 4, canalId: 12, agendadoPara: isoDiaMes(d3), status: "falha_publish", urlPublicada: null, shortlink: "https://glb/kl78mn" },
    { id: 11, pecaId: 1, canalId: 11, agendadoPara: isoDiaMes(d4), status: "cancelada", urlPublicada: null, shortlink: "https://glb/op90qr" },
  ]
}

type ErroFake = { status: number; message: string; details?: Record<string, unknown> }

interface OpcoesBundle {
  agendar?: "ok" | ErroFake
  reagendar?: "ok" | ErroFake
  marcar?: "ok" | ErroFake
  pack?: "ok" | ErroFake
  lote?: "ok" | ErroFake
  /** resolve manualmente o POST /agenda/agendar (teste de ausência de otimista). */
  agendarPendente?: Promise<unknown>
}

const CHAMADAS: Array<{ method: string; path: string; body?: unknown }> = []

function montarBundle(opcoes: OpcoesBundle = {}): PubFake[] {
  const pubs = pubsIniciais()
  const request = vi.fn(async (method: string, path: string, opts?: { body?: unknown }) => {
    CHAMADAS.push({ method, path, body: opts?.body })
    if (method === "GET" && path === "/marketingglobal/publicacoes") {
      return { items: pubs.map((p) => ({ ...p })), total: pubs.length, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/marketingglobal/pecas") {
      return { items: PECAS, total: PECAS.length, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/marketingglobal/canais") {
      return { items: CANAIS, total: CANAIS.length, page: 1, pageSize: 100 }
    }
    if (method === "POST" && path === "/agenda/agendar") {
      if (opcoes.agendarPendente) {
        // resolves manualmente pelo teste; o push no estado do servidor só
        // acontece quando o POST é aceito (prova de ausência de otimista)
        return opcoes.agendarPendente.then((v) => {
          const b = opts?.body as { pecaId: number; canalId: number; agendadoPara: string }
          pubs.push({
            id: 70,
            pecaId: b.pecaId,
            canalId: b.canalId,
            agendadoPara: b.agendadoPara,
            status: "agendada",
            urlPublicada: null,
            shortlink: "https://glb/newcd",
          })
          return v
        })
      }
      const erro = opcoes.agendar
      if (erro && erro !== "ok") throw erro
      const body = opts?.body as { pecaId: number; canalId: number; agendadoPara: string }
      const nova: PubFake = {
        id: 70,
        pecaId: body.pecaId,
        canalId: body.canalId,
        agendadoPara: body.agendadoPara,
        status: "agendada",
        urlPublicada: null,
        shortlink: "https://glb/newcd",
      }
      pubs.push(nova)
      return {
        publicacaoId: nova.id,
        pecaId: body.pecaId,
        canalId: body.canalId,
        agendadoPara: body.agendadoPara,
        status: "agendada",
        shortCode: "newcd",
      }
    }
    if (method === "POST" && path === "/agenda/reagendar") {
      const erro = opcoes.reagendar
      if (erro && erro !== "ok") throw erro
      const body = opts?.body as { publicacaoId: number; agendadoPara: string }
      const pub = pubs.find((p) => p.id === body.publicacaoId)
      if (pub) pub.agendadoPara = body.agendadoPara
      return {
        publicacaoId: body.publicacaoId,
        agendadoPara: body.agendadoPara,
        tentativas: (pub?.id === 7 ? 0 : 0) + 1,
        status: "agendada",
        shortCode: "ab12cd",
      }
    }
    if (method === "POST" && path === "/agenda/marcar-publicado") {
      const erro = opcoes.marcar
      if (erro && erro !== "ok") throw erro
      const body = opts?.body as { publicacaoId: number; urlPublicada: string }
      const pub = pubs.find((p) => p.id === body.publicacaoId)
      if (pub) {
        pub.status = "publicada"
        pub.urlPublicada = body.urlPublicada
      }
      return {
        publicacaoId: body.publicacaoId,
        pecaId: pub?.pecaId ?? 1,
        status: "publicada",
        statusAnterior: "agendada",
        urlPublicada: body.urlPublicada,
        cliques: 3,
      }
    }
    if (method === "POST" && path === "/agenda/manualpack/7") {
      const erro = opcoes.pack
      if (erro && erro !== "ok") throw erro
      return {
        downloadUrl: "/api/agenda/manualpack/7/download",
        nomeArquivo: "manualpack-peca-1-rev-2.zip",
        novo: true,
        rev: 2,
      }
    }
    if (method === "POST" && path === "/agenda/proxima-janela") {
      const erro = opcoes.lote
      if (erro && erro !== "ok") throw erro
      const body = opts?.body as { canalId: number }
      // data do lote ancorada em dia do mês corrente (mesma razão da massa:
      // hoje+6 sairia da grade mensal no fim do mês e o chip não renderizaria)
      const diaLote = DIAS_MASSA[4]
      const agendadas = [
        { publicacaoId: 71, pecaId: 1, canalId: body.canalId, agendadoPara: isoDiaMes(diaLote), status: "agendada" as const, shortCode: "lot001" },
        { publicacaoId: 72, pecaId: 4, canalId: body.canalId, agendadoPara: isoDiaMes(diaLote), status: "agendada" as const, shortCode: "lot002" },
      ]
      pubs.push({
        id: 71,
        pecaId: 1,
        canalId: body.canalId,
        agendadoPara: isoDiaMes(diaLote),
        status: "agendada",
        urlPublicada: null,
        shortlink: "https://glb/lot001",
      })
      return {
        canalId: body.canalId,
        agendadoPara: isoDiaMes(diaLote),
        agendadas,
        ignoradas: [9],
        falhas: [{ pecaId: 3, codigo: "peca_nao_aprovada", motivo: "Peça 3 está em fila — só peça aprovada agenda" }],
      }
    }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__agendaBundle = { http: { request }, getAccessToken: () => "tok-agenda" }
  return pubs
}

function montar(): void {
  globalThis.__agendaAuth = { projeto: { slug: "marketingglobal" } }
}

async function renderizar(opcoes: OpcoesBundle = {}): Promise<PubFake[]> {
  const pubs = montarBundle(opcoes)
  render(
    <BibliotecaThemeProvider>
      <AgendaScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())
  return pubs
}

beforeEach(() => {
  CHAMADAS.length = 0
  montar()
})

afterEach(() => {
  globalThis.__agendaBundle = undefined
  globalThis.__agendaAuth = null
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Calendário e chips por status
// ---------------------------------------------------------------------------

it("renderiza o calendário do mês com chips por status nas células dos dias", async () => {
  await renderizar()
  const celulaHoje = screen.getByTestId(`dia-${chaveDia(0)}`)
  expect(within(celulaHoje).getByTestId("publicacao-7")).toBeInTheDocument()
  expect(within(celulaHoje).getByText(/Agendada/)).toBeInTheDocument()
  const [d1, d2, d3, d4] = DIAS_MASSA
  expect(within(screen.getByTestId(`dia-${chaveDiaMes(d1)}`)).getByText(/Publicada/)).toBeInTheDocument()
  expect(within(screen.getByTestId(`dia-${chaveDiaMes(d2)}`)).getByText(/Manual pendente/)).toBeInTheDocument()
  expect(within(screen.getByTestId(`dia-${chaveDiaMes(d3)}`)).getByText(/Falha de publicação/)).toBeInTheDocument()
  expect(within(screen.getByTestId(`dia-${chaveDiaMes(d4)}`)).getByText(/Cancelada/)).toBeInTheDocument()
})

it("alterna mês/semana: visão semanal mostra exatamente 7 dias", async () => {
  await renderizar()
  fireEvent.click(screen.getByTestId("visao-semana"))
  expect(screen.getAllByTestId(/^dia-\d{4}-\d{2}-\d{2}$/)).toHaveLength(7)
  fireEvent.click(screen.getByTestId("visao-mes"))
  const celulas = screen.getAllByTestId(/^dia-\d{4}-\d{2}-\d{2}$/)
  expect(celulas.length).toBeGreaterThanOrEqual(28)
})

it("navegação avança/retorna mês (mês corrente some e volta com Hoje)", async () => {
  await renderizar()
  // Âncora no dia 15 do mês corrente: a grade mensal inclui até 6 dias de
  // preenchimento do mês anterior, então "hoje" pode reaparecer na grade do
  // mês seguinte (ex.: 27/12/2026 é domingo e abre a grade de janeiro/2027).
  // O dia 15 nunca aparece fora do próprio mês — asserção estável em qualquer data.
  const n = agoraBase()
  const chave = `dia-${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-15`
  expect(screen.getByTestId(chave)).toBeInTheDocument()
  fireEvent.click(screen.getByTestId("nav-proximo"))
  expect(screen.queryByTestId(chave)).toBeNull()
  fireEvent.click(screen.getByTestId("nav-hoje"))
  expect(screen.getByTestId(chave)).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// Seletor de peças — só aprovadas
// ---------------------------------------------------------------------------

it("modal de agendamento lista SOMENTE peças aprovadas no seletor", async () => {
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-agendar-novo"))
  expect(screen.getByTestId("chip-peca-1")).toBeInTheDocument()
  expect(screen.getByTestId("chip-peca-4")).toBeInTheDocument()
  expect(screen.queryByTestId("chip-peca-2")).toBeNull() // pronta
  expect(screen.queryByTestId("chip-peca-3")).toBeNull() // fila
})

it("data/hora do agendamento vem por default da próxima janela do canal e troca com o canal", async () => {
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-agendar-novo"))
  const input = screen.getByTestId("input-agendado-para") as HTMLInputElement
  // Canal Alpha: janela diária "19:00" → default termina em T19:00
  expect(input.value).toMatch(/T19:00$/)
  fireEvent.click(screen.getByTestId("chip-canal-12"))
  const inputBeta = screen.getByTestId("input-agendado-para") as HTMLInputElement
  // Canal Beta: "sex 18h30" → default termina em T18:30
  expect(inputBeta.value).toMatch(/T18:30$/)
})

// ---------------------------------------------------------------------------
// Agendar — endpoint correto, sem optimistic UI, 409 com motivo
// ---------------------------------------------------------------------------

it("agendar chama POST /agenda/agendar com o corpo e só mostra a peça depois que o servidor confirma", async () => {
  let liberar: (v: unknown) => void = () => {}
  const pubs = await renderizar({ agendarPendente: new Promise((res) => { liberar = res }) })

  fireEvent.click(screen.getByTestId("botao-agendar-novo"))
  fireEvent.click(screen.getByTestId("chip-peca-1"))
  fireEvent.change(screen.getByTestId("input-agendado-para"), { target: { value: `${chaveDiaAlvo()}T15:30` } })
  fireEvent.click(screen.getByTestId("botao-confirmar-agendar"))

  // Pendente: nada novo no calendário (zero otimista) — a fonte é o servidor.
  await waitFor(() =>
    expect(CHAMADAS.some((c) => c.method === "POST" && c.path === "/agenda/agendar")).toBe(true),
  )
  expect(screen.queryByTestId("publicacao-70")).toBeNull()
  expect(pubs).toHaveLength(5)

  liberar({
    publicacaoId: 70,
    pecaId: 1,
    canalId: 11,
    agendadoPara: `${chaveDiaAlvo()}T15:30:00.000Z`,
    status: "agendada",
    shortCode: "newcd",
  })
  await waitFor(() => expect(screen.getByTestId("publicacao-70")).toBeInTheDocument())
  const chamada = CHAMADAS.find((c) => c.path === "/agenda/agendar")
  expect(chamada?.body).toEqual({
    pecaId: 1,
    canalId: 11,
    agendadoPara: new Date(`${chaveDiaAlvo()}T15:30`).toISOString(),
  })
})

it("agendar recusado (409 peça não aprovada) mostra o motivo e não cria item no calendário", async () => {
  const pubs = await renderizar({
    agendar: {
      status: 409,
      message: "Conflito",
      details: { motivo: "Peça 3 está em fila — só peça aprovada pode ser agendada", codigo: "peca_nao_aprovada" },
    },
  })
  fireEvent.click(screen.getByTestId("botao-agendar-novo"))
  fireEvent.click(screen.getByTestId("chip-peca-1"))
  fireEvent.click(screen.getByTestId("botao-confirmar-agendar"))
  await waitFor(() => expect(screen.getByTestId("recusa-alert")).toBeInTheDocument())
  expect(screen.getByTestId("recusa-alert")).toHaveTextContent("só peça aprovada pode ser agendada")
  expect(pubs).toHaveLength(5)
  expect(screen.queryByTestId("publicacao-70")).toBeNull()
})

// ---------------------------------------------------------------------------
// Reagendar
// ---------------------------------------------------------------------------

it("reagendar chama POST /agenda/reagendar e move o item só após o servidor aceitar", async () => {
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-reagendar-7"))
  // modal pré-preenchido com o horário atual da publicação
  const input = screen.getByTestId("input-nova-data") as HTMLInputElement
  expect(input.value).toMatch(/T19:00$/)
  fireEvent.change(input, { target: { value: `${chaveDiaAlvo()}T15:30` } })
  fireEvent.click(screen.getByTestId("botao-confirmar-reagendar"))
  await waitFor(() =>
    expect(within(screen.getByTestId(`dia-${chaveDia(0)}`)).queryByTestId("publicacao-7")).toBeNull(),
  )
  expect(screen.getByTestId(`dia-${chaveDiaAlvo()}`)).toHaveTextContent("Peça 1")
  const chamada = CHAMADAS.find((c) => c.path === "/agenda/reagendar")
  expect(chamada?.body).toEqual({ publicacaoId: 7, agendadoPara: new Date(`${chaveDiaAlvo()}T15:30`).toISOString() })
})

it("reagendar com 409 mostra o motivo e o chip NÃO sai do dia original (snap-back)", async () => {
  await renderizar({
    reagendar: {
      status: 409,
      message: "Conflito",
      details: { motivo: "Publicação 8 não é reagendável (status: publicada)", codigo: "publicacao_nao_reagendavel" },
    },
  })
  fireEvent.click(screen.getByTestId("botao-reagendar-7"))
  fireEvent.change(screen.getByTestId("input-nova-data"), { target: { value: `${chaveDiaAlvo()}T15:30` } })
  fireEvent.click(screen.getByTestId("botao-confirmar-reagendar"))
  await waitFor(() => expect(screen.getByTestId("recusa-alert")).toBeInTheDocument())
  expect(screen.getByTestId("recusa-alert")).toHaveTextContent("não é reagendável")
  // o item continua na célula de hoje — nada foi movido localmente
  expect(within(screen.getByTestId(`dia-${chaveDia(0)}`)).getByTestId("publicacao-7")).toBeInTheDocument()
  expect(within(screen.getByTestId(`dia-${chaveDiaAlvo()}`)).queryByTestId("publicacao-7")).toBeNull()
})

// ---------------------------------------------------------------------------
// Baixar pack (manualpack + download autenticado)
// ---------------------------------------------------------------------------

it("baixar pack chama POST /agenda/manualpack/:id e baixa o ZIP com Authorization", async () => {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    blob: async () => new Blob(["zip-fake"], { type: "application/zip" }),
  }))
  vi.stubGlobal("fetch", fetchMock)
  Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:pack"), configurable: true })
  Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true })
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

  await renderizar()
  fireEvent.click(screen.getByTestId("botao-pack-7"))
  await waitFor(() =>
    expect(fetchMock).toHaveBeenCalledWith("/api/agenda/manualpack/7/download", {
      headers: { Authorization: "Bearer tok-agenda" },
    }),
  )
  expect(CHAMADAS.some((c) => c.method === "POST" && c.path === "/agenda/manualpack/7")).toBe(true)
  expect(clickSpy).toHaveBeenCalled()
})

it("pack com rev diferente da aprovada (409) mostra o motivo e não baixa nada", async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  await renderizar({
    pack: {
      status: 409,
      message: "Conflito",
      details: { motivo: "Rev 1 difere da aprovada (rev 2) — regenere o pack", codigo: "rev_diferente_aprovada" },
    },
  })
  fireEvent.click(screen.getByTestId("botao-pack-7"))
  await waitFor(() => expect(screen.getByTestId("recusa-alert")).toBeInTheDocument())
  expect(screen.getByTestId("recusa-alert")).toHaveTextContent("Rev 1 difere da aprovada")
  expect(fetchMock).not.toHaveBeenCalled()
})

// ---------------------------------------------------------------------------
// Marcar como publicado
// ---------------------------------------------------------------------------

it("marcar publicado chama POST /agenda/marcar-publicado com urlPublicada e vira publicada", async () => {
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-marcar-publicado-7"))
  fireEvent.change(screen.getByTestId("input-url-publicada"), { target: { value: "https://youtu.be/novo123" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-publicado"))
  await waitFor(() => expect(CHAMADAS.some((c) => c.path === "/agenda/marcar-publicado")).toBe(true))
  const chamada = CHAMADAS.find((c) => c.path === "/agenda/marcar-publicado")
  expect(chamada?.body).toEqual({ publicacaoId: 7, urlPublicada: "https://youtu.be/novo123" })
  // revalidado: agora publicada, item fica readonly com a URL visível
  await waitFor(() => expect(screen.getByTestId("url-publicada-7")).toBeInTheDocument())
  expect(screen.queryByTestId("botao-reagendar-7")).toBeNull()
  expect(screen.queryByTestId("botao-pack-7")).toBeNull()
  expect(screen.queryByTestId("botao-marcar-publicado-7")).toBeNull()
})

it("marcar publicado com 409 (imutável) mostra o motivo e o item não muda de estado", async () => {
  await renderizar({
    marcar: {
      status: 409,
      message: "Conflito",
      details: { motivo: "Publicação 8 já é publicada e é imutável", codigo: "publicacao_imutavel" },
    },
  })
  fireEvent.click(screen.getByTestId("botao-marcar-publicado-7"))
  fireEvent.change(screen.getByTestId("input-url-publicada"), { target: { value: "https://youtu.be/qualquer" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-publicado"))
  await waitFor(() => expect(screen.getByTestId("recusa-alert")).toBeInTheDocument())
  expect(screen.getByTestId("recusa-alert")).toHaveTextContent("imutável")
  // peça 7 continua "Agendada" no dia dela — nada foi gravado na UI
  expect(within(screen.getByTestId(`dia-${chaveDia(0)}`)).getByTestId("publicacao-7")).toBeInTheDocument()
  expect(screen.getByTestId(`dia-${chaveDia(0)}`)).toHaveTextContent("Agendada")
})

// ---------------------------------------------------------------------------
// Publicada é readonly; pendentes têm ações corretas
// ---------------------------------------------------------------------------

it("item publicada não tem nenhum botão de ação; manual_pendente tem pack sem reagendar", async () => {
  await renderizar()
  expect(screen.queryByTestId("botao-reagendar-8")).toBeNull()
  expect(screen.queryByTestId("botao-pack-8")).toBeNull()
  expect(screen.queryByTestId("botao-marcar-publicado-8")).toBeNull()
  expect(screen.getByTestId("url-publicada-8")).toHaveTextContent("https://youtu.be/xyz789")
  // manual_pendente: pack + marcar, nunca reagendar; cancelada: nada
  expect(screen.queryByTestId("botao-reagendar-9")).toBeNull()
  expect(screen.getByTestId("botao-pack-9")).toBeInTheDocument()
  expect(screen.getByTestId("botao-marcar-publicado-9")).toBeInTheDocument()
  expect(screen.queryByTestId("botao-pack-11")).toBeNull()
})

// ---------------------------------------------------------------------------
// Lote por canal (próxima janela)
// ---------------------------------------------------------------------------

it("botão por canal chama POST /agenda/proxima-janela e mostra resumo com falhas", async () => {
  const pubs = await renderizar()
  fireEvent.click(screen.getByTestId("botao-lote-canal-11"))
  await waitFor(() => expect(screen.getByTestId("lote-resultado")).toBeInTheDocument())
  const chamada = CHAMADAS.find((c) => c.path === "/agenda/proxima-janela")
  expect(chamada?.body).toEqual({ canalId: 11 })
  expect(screen.getByTestId("lote-resumo")).toHaveTextContent("2 agendada(s)")
  expect(screen.getByTestId("lote-falhas")).toHaveTextContent("Peça 3: Peça 3 está em fila")
  // revalidação: a publicação 71 criada pelo lote aparece no calendário
  await waitFor(() => expect(pubs.some((p) => p.id === 71)).toBe(true))
  expect(screen.getByTestId("publicacao-71")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// Integração config.ts ↔ config.json ↔ registry
// ---------------------------------------------------------------------------

it("tela registrada: registry expõe o componentId e config.ts/config.json têm o item Agenda no grupo Publicação", () => {
  expect(customScreens["marketingglobal-agenda"]).toBeDefined()
  const grupo = config.groups.find((g) => g.id === "publicacao")
  const item = grupo?.items?.find((i) => i.id === "agenda")
  expect(item).toMatchObject({
    label: "Agenda",
    path: "agenda",
    icon: "list",
    screen: { kind: "custom", componentId: "marketingglobal-agenda" },
  })
  // regra das duas fontes: config.json é a serialização exata de config.ts
  expect(JSON.parse(JSON.stringify(config))).toEqual(configJson)
})

// ---------------------------------------------------------------------------
// Helpers de janela (espelho client de janela.ts usado no default)
// ---------------------------------------------------------------------------

it("helpers de janela parseiam '19:00', 'sex 18h30' e calculam a próxima janela", () => {
  const diaria = parseJanelaCanal("19:00")
  expect(diaria).toEqual({ hora: 19, minuto: 0, dias: null })
  expect(proximaJanelaLocal(diaria!, agoraBase())).not.toBeNull()
  const sexta = parseJanelaCanal("sex 18h30")
  expect(sexta).toMatchObject({ hora: 18, minuto: 30, dias: [5] })
  const quando = proximaJanelaLocal(sexta!, agoraBase())!
  expect(quando.getDay()).toBe(5)
  expect(dateParaInputLocal(quando)).toMatch(/T18:30$/)
  expect(parseJanelaCanal("não é hora")).toBeNull()
})
