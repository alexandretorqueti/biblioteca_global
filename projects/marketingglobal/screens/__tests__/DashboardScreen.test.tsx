// @vitest-environment jsdom
/**
 * Testes da DashboardScreen (macro #11, subtarefa 5) — dashboard raiz `/`.
 *
 * Padrão de mock dos testes de tela do monorepo (ProducaoScreen):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path.
 *
 * Cobertura dos critérios de aceite:
 * - os blocos renderizam DO PAYLOAD (jobs ativos = fila|gerando;
 *   aprovação = pronta+em_revisao; agenda = agendada com data/canal; gasto =
 *   GET /geracao/orcamento; contatos = GET /analytics/resumo — subtarefa 4,
 *   REQ-F-030);
 * - valores idênticos aos da API, SEM transformação/recálculo local: o
 *   percentual exibido é o do payload mesmo quando incoerente com
 *   gasto/limite, e o alerta de 80% só aparece quando `alerta80` vem true
 *   no payload (prova de que a fonte é o backend, não conta do cliente);
 * - link kanban funcional: clique dispara `bg:navigate` com path "producao"
 *   (mesmo contrato do shell GeradorSistema);
 * - empty states honestos e degradação por fonte (erro do orçamento não
 *   derruba os demais blocos);
 * - registro: dashboard é tela custom do grupo `dashboard` como PRIMEIRO
 *   item do PRIMEIRO grupo (tela raiz do shell — path raiz) e o componentId
 *   resolve no registry, sem tocar no core do apps/web.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import DashboardScreen from "../DashboardScreen"
import { customScreens } from "../registry"
import { config } from "../../config"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__dashboardBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__dashboardAuth ?? null,
}))

declare global {
  var __dashboardBundle: unknown
  var __dashboardAuth: { projeto: { slug: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD genérico — espelho do schema.ts)
// ---------------------------------------------------------------------------

const JOBS = [
  { id: 40, briefId: 5, tipo: "imagem", status: "fila", rev: 2, attempt: 0, custoEstimadoCentavos: 800, custoRealCentavos: null },
  { id: 41, briefId: 7, tipo: "render", status: "gerando", rev: 1, attempt: 1, custoEstimadoCentavos: 1500, custoRealCentavos: null },
  // fora de "ativos": pronto e falho não podem aparecer no bloco
  { id: 42, briefId: 5, tipo: "tts", status: "pronto", rev: 2, attempt: 0, custoEstimadoCentavos: 300, custoRealCentavos: 320 },
  { id: 43, briefId: 9, tipo: "montagem", status: "falho", rev: 1, attempt: 2, custoEstimadoCentavos: 50, custoRealCentavos: 50 },
]

const PECAS = [
  { id: 10, rev: 1, formato: "arte", status: "pronta", canalId: null },
  { id: 11, rev: 2, formato: "video_60s", status: "em_revisao", canalId: null },
  { id: 12, rev: 1, formato: "short", status: "em_revisao", canalId: null },
  { id: 13, rev: 3, formato: "video_30s", status: "agendada", canalId: null },
  // estados que NÃO entram em nenhum bloco do dashboard:
  { id: 14, rev: 1, formato: "video_60s", status: "publicada", canalId: 3 },
  { id: 15, rev: 1, formato: "arte", status: "fila", canalId: null },
]

const PUBLICACOES = [
  { id: 99, pecaId: 13, canalId: 3, agendadoPara: "2026-12-08T22:00:00.000Z", status: "agendada" },
  // publicação cancelada da mesma peça não pode ser confundida com a ativa
  { id: 100, pecaId: 13, canalId: 4, agendadoPara: "2026-12-01T22:00:00.000Z", status: "cancelada" },
]

const CANAIS = [
  { id: 3, tipo: "youtube", nome: "Canal Global" },
]

const ORCAMENTO = {
  semanaIso: "2026-W49",
  limiteCentavos: 10000,
  gastoCentavos: 6235,
  previstoCentavos: 0,
  percentual: 62,
  alerta80: false,
  estouroPrevisto: false,
  esgotado: false,
  semLimite: false,
  origemLimite: "configuracoes",
}

// ResumoAnalytics do back (GET /analytics/resumo — REQ-F-030, subtarefa 4).
const RESUMO = {
  pecas: 5,
  publicacoes: 6,
  views: 1200,
  curtidas: 87,
  comentarios: 12,
  cliques: 45,
  contatos: 18,
  contatos7d: 7,
}

type Overrides = {
  jobs?: typeof JOBS
  pecas?: typeof PECAS
  publicacoes?: typeof PUBLICACOES
  canais?: typeof CANAIS
  orcamento?: typeof ORCAMENTO
  /** simula falha do GET /geracao/orcamento (ex.: 403 de não-admin). */
  orcamentoErro?: { status: number; message: string }
  resumo?: typeof RESUMO
  /** simula falha do GET /analytics/resumo (mesma tríade de guards). */
  resumoErro?: { status: number; message: string }
}

function montarBundle(overrides: Overrides = {}): void {
  const request = vi.fn(async (method: string, path: string) => {
    if (method !== "GET") throw new Error(`verbo inesperado: ${method} ${path}`)
    if (path === "/marketingglobal/jobs") return { items: overrides.jobs ?? JOBS, total: (overrides.jobs ?? JOBS).length, page: 1, pageSize: 100 }
    if (path === "/marketingglobal/pecas") return { items: overrides.pecas ?? PECAS, total: (overrides.pecas ?? PECAS).length, page: 1, pageSize: 100 }
    if (path === "/marketingglobal/publicacoes") return { items: overrides.publicacoes ?? PUBLICACOES, total: (overrides.publicacoes ?? PUBLICACOES).length, page: 1, pageSize: 100 }
    if (path === "/marketingglobal/canais") return { items: overrides.canais ?? CANAIS, total: (overrides.canais ?? CANAIS).length, page: 1, pageSize: 100 }
    if (path === "/geracao/orcamento") {
      if (overrides.orcamentoErro) throw overrides.orcamentoErro
      return overrides.orcamento ?? ORCAMENTO
    }
    if (path === "/analytics/resumo") {
      if (overrides.resumoErro) throw overrides.resumoErro
      return overrides.resumo ?? RESUMO
    }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__dashboardBundle = { http: { request } }
}

function montar(): void {
  globalThis.__dashboardAuth = { projeto: { slug: "marketingglobal" } }
}

function renderizar(): void {
  render(
    <BibliotecaThemeProvider>
      <DashboardScreen />
    </BibliotecaThemeProvider>,
  )
}

async function esperarCarga(): Promise<void> {
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())
}

beforeEach(() => {
  montar()
})

afterEach(() => {
  delete globalThis.__dashboardBundle
  delete globalThis.__dashboardAuth
})

// ---------------------------------------------------------------------------
// 1) Jobs ativos — payload CRUD `jobs`, somente fila|gerando
// ---------------------------------------------------------------------------

it("bloco de jobs ativos renderiza do payload apenas os jobs em fila e rodando, com os valores da API", async () => {
  montarBundle()
  renderizar()
  await esperarCarga()

  const bloco = screen.getByTestId("bloco-jobs-ativos")
  expect(within(bloco).getByTestId("contagem-jobs-ativos")).toHaveTextContent("2")
  expect(within(bloco).getByTestId("job-ativo-40")).toBeInTheDocument()
  expect(within(bloco).getByTestId("job-ativo-41")).toBeInTheDocument()
  // pronto e falho ficaram de fora
  expect(within(bloco).queryByTestId("job-ativo-42")).toBeNull()
  expect(within(bloco).queryByTestId("job-ativo-43")).toBeNull()
  // rótulos de estado e custo do payload (R$ 8,00 = 800 centavos)
  expect(within(bloco).getByTestId("job-ativo-40")).toHaveTextContent("Na fila")
  expect(within(bloco).getByTestId("job-ativo-41")).toHaveTextContent("Rodando")
  expect(within(bloco).getByTestId("job-custo-40")).toHaveTextContent(/R\$\s*8,00/)
})

// ---------------------------------------------------------------------------
// 2) Aguardando aprovação — contagem pronta + em_revisao e link kanban
// ---------------------------------------------------------------------------

it("contagem de aprovação vem das peças pronta+em_revisao e o link navega ao kanban", async () => {
  montarBundle()
  renderizar()
  await esperarCarga()

  const bloco = screen.getByTestId("bloco-aprovacao")
  expect(within(bloco).getByTestId("contagem-aprovacao")).toHaveTextContent("3")
  expect(within(bloco).getByTestId("detalhe-aprovacao")).toHaveTextContent("1 pronta")
  expect(within(bloco).getByTestId("detalhe-aprovacao")).toHaveTextContent("2 em revisão")
  // o bloco informa a origem da ação (aprovação é do kanban; lote é t6)
  expect(within(bloco).getByTestId("legenda-aprovacao")).toHaveTextContent("tarefa t6")

  const vistos: CustomEvent[] = []
  const oyente = (e: Event) => vistos.push(e as CustomEvent)
  window.addEventListener("bg:navigate", oyente)
  fireEvent.click(within(bloco).getByTestId("link-kanban-aprovacao"))
  window.removeEventListener("bg:navigate", oyente)

  expect(vistos).toHaveLength(1)
  expect(vistos[0]?.detail).toEqual(
    expect.objectContaining({ path: "producao" }),
  )
})

// ---------------------------------------------------------------------------
// 3) Agenda da semana — peças agendada com data/canal, somente leitura
// ---------------------------------------------------------------------------

it("agenda lista a peça agendada com data da publicação e nome do canal, e declara origem (t7)", async () => {
  montarBundle()
  renderizar()
  await esperarCarga()

  const bloco = screen.getByTestId("bloco-agenda")
  const item = within(bloco).getByTestId("agenda-item-13")
  // data: agendadoPara da publicação AGENDADA (a cancelada não vale)
  const esperado = new Date("2026-12-08T22:00:00.000Z").toLocaleString("pt-BR")
  expect(item).toHaveTextContent(esperado)
  expect(item).toHaveTextContent("Peça 13 · rev 3 · video_30s")
  expect(item).toHaveTextContent("Canal Global")
  // reagendamento pertence à agenda (t7) — o bloco informa e não oferece ação
  expect(within(bloco).getByTestId("legenda-agenda")).toHaveTextContent("tarefa t7")
  expect(within(bloco).queryByRole("button")).toBeNull()
  // peça publicada não entra na agenda
  expect(within(bloco).queryByTestId("agenda-item-14")).toBeNull()
})

// ---------------------------------------------------------------------------
// 4) Gasto semanal — GET /geracao/orcamento, valores idênticos, zero conta
// ---------------------------------------------------------------------------

it("gasto semanal lê GET /geracao/orcamento e exibe gasto, limite, percentual e semana idênticos ao payload", async () => {
  montarBundle()
  renderizar()
  await esperarCarga()

  const request = (globalThis.__dashboardBundle as { http: { request: ReturnType<typeof vi.fn> } }).http
    .request
  expect(request).toHaveBeenCalledWith("GET", "/geracao/orcamento", { auth: "access" })

  const bloco = screen.getByTestId("bloco-gasto")
  expect(within(bloco).getByTestId("valor-gasto")).toHaveTextContent(/R\$\s*62,35/)
  expect(within(bloco).getByTestId("valor-limite")).toHaveTextContent(/de R\$\s*100,00/)
  expect(within(bloco).getByTestId("semana-iso")).toHaveTextContent("2026-W49")
  expect(within(bloco).getByTestId("valor-percentual")).toHaveTextContent("62%")
  // alerta de 80% NÃO aparece: payload trouxe alerta80 false
  expect(within(bloco).queryByTestId("alerta-80")).toBeNull()
})

it("não há recálculo no cliente: percentual e alerta vêm prontos do payload mesmo quando incoerentes com gasto/limite", async () => {
  montarBundle({
    orcamento: {
      ...ORCAMENTO,
      // 9900/10000 = 99% aritmético, mas o payload diz 33% e alerta80 false:
      // a UI reproduz o payload (mesma fonte das decisões do guard-rail).
      gastoCentavos: 9900,
      percentual: 33,
      alerta80: false,
    },
  })
  renderizar()
  await esperarCarga()

  const bloco = screen.getByTestId("bloco-gasto")
  expect(within(bloco).getByTestId("valor-percentual")).toHaveTextContent("33%")
  expect(within(bloco).queryByTestId("alerta-80")).toBeNull()
  expect(within(bloco).getByTestId("valor-gasto")).toHaveTextContent(/R\$\s*99,00/)
})

it("alerta de 80% é reproduzido visualmente quando o payload traz alerta80 true", async () => {
  montarBundle({
    orcamento: { ...ORCAMENTO, gastoCentavos: 8500, percentual: 85, alerta80: true },
  })
  renderizar()
  await esperarCarga()

  const alerta = await screen.findByTestId("alerta-80")
  expect(alerta).toBeInTheDocument()
  expect(screen.getByTestId("bloco-gasto")).toHaveTextContent(/R\$\s*85,00/)
})

// ---------------------------------------------------------------------------
// 5) Contatos no dashboard — GET /analytics/resumo (subtarefa 4, REQ-F-030)
// ---------------------------------------------------------------------------

it("bloco de contatos lê GET /analytics/resumo e exibe total e 7d idênticos ao payload, sem conta paralela", async () => {
  montarBundle()
  renderizar()
  await esperarCarga()

  const request = (globalThis.__dashboardBundle as { http: { request: ReturnType<typeof vi.fn> } }).http
    .request
  expect(request).toHaveBeenCalledWith("GET", "/analytics/resumo", { auth: "access" })

  const bloco = screen.getByTestId("bloco-contatos")
  expect(within(bloco).getByTestId("total-contatos")).toHaveTextContent("18")
  expect(within(bloco).getByTestId("contatos-7d")).toHaveTextContent("7 nos últimos 7 dias")
  // a fonte declarada é a mesma do ranking/export — nenhuma aritmética local
  expect(within(bloco).getByTestId("legenda-contatos")).toHaveTextContent("/analytics/resumo")
})

it("contatos zero vindos da API são exibidos como zero (dado real, não empty state inventado)", async () => {
  montarBundle({ resumo: { ...RESUMO, contatos: 0, contatos7d: 0 } })
  renderizar()
  await esperarCarga()

  expect(screen.getByTestId("total-contatos")).toHaveTextContent("0")
  expect(screen.getByTestId("contatos-7d")).toHaveTextContent("0 nos últimos 7 dias")
  expect(screen.queryByTestId("vazio-contatos")).toBeNull()
})

it("falha do GET /analytics/resumo mostra erro apenas no bloco de contatos e mantém os demais", async () => {
  montarBundle({ resumoErro: { status: 403, message: "Somente admin." } })
  renderizar()
  await esperarCarga()

  const erro = screen.getByTestId("erro-resumo")
  expect(erro).toHaveTextContent("Somente admin.")
  expect(screen.queryByTestId("total-contatos")).toBeNull()
  // as demais fontes seguem renderizando do payload
  expect(screen.getByTestId("contagem-jobs-ativos")).toHaveTextContent("2")
  expect(screen.getByTestId("valor-gasto")).toHaveTextContent(/R\$\s*62,35/)
})

// ---------------------------------------------------------------------------
// 6) Empty states honestos
// ---------------------------------------------------------------------------

it("sem registros os blocos declaram vazio (sem zeros inventados) e o orçamento sem limite é exibido como tal", async () => {
  montarBundle({
    jobs: [],
    pecas: [],
    publicacoes: [],
    canais: [],
    orcamento: {
      ...ORCAMENTO,
      limiteCentavos: null,
      gastoCentavos: 1200,
      percentual: null,
      semLimite: true,
      origemLimite: "nenhuma",
    },
  })
  renderizar()
  await esperarCarga()

  expect(screen.getByTestId("vazio-jobs-ativos")).toBeInTheDocument()
  expect(screen.getByTestId("vazio-aprovacao")).toBeInTheDocument()
  expect(screen.getByTestId("vazio-agenda")).toBeInTheDocument()
  const limite = screen.getByTestId("valor-limite")
  expect(limite).toHaveTextContent("sem limite definido")
  // sem percentual no payload → nada de barra com valor inventado
  expect(screen.queryByTestId("valor-percentual")).toBeNull()
  expect(screen.getByTestId("valor-gasto")).toHaveTextContent(/R\$\s*12,00/)
})

// ---------------------------------------------------------------------------
// 7) Degradação por fonte: erro do orçamento não derruba os demais blocos
// ---------------------------------------------------------------------------

it("falha do GET /geracao/orcamento mostra erro apenas no bloco de gasto e mantém os demais", async () => {
  montarBundle({ orcamentoErro: { status: 403, message: "Somente admin." } })
  renderizar()
  await esperarCarga()

  const erro = screen.getByTestId("erro-orcamento")
  expect(erro).toHaveTextContent("Somente admin.")
  // os outros blocos seguem coerentes com o banco (payload das listas)
  expect(screen.getByTestId("contagem-jobs-ativos")).toHaveTextContent("2")
  expect(screen.getByTestId("contagem-aprovacao")).toHaveTextContent("3")
  expect(screen.getByTestId("agenda-item-13")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// 8) Registro da tela: registry + config (item custom raiz, sem editar core)
// ---------------------------------------------------------------------------

it("registry expõe o componentId e o grupo dashboard declara a tela como item raiz (primeiro grupo, primeiro item)", () => {
  expect(customScreens["marketingglobal-dashboard"]).toBeDefined()

  expect(config.groups[0]?.id).toBe("dashboard")
  const item = config.groups[0]?.items[0]
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-dashboard" })
  // firstPath do shell = groups[0].items[0].path → a tela abre na raiz do app
  expect(item?.path).toBe("dashboard")
  // o caminho da rota não é o de nenhuma outra tela do projeto (raiz própria)
  const demais = config.groups
    .slice(1)
    .flatMap((g) => g.items)
    .map((i) => i.path)
  expect(demais).not.toContain(item?.path)
})
