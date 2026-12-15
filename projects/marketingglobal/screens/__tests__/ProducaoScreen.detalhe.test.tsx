// @vitest-environment jsdom
/**
 * Testes do detalhe da peça FR-03.3 (macro #11, subtarefa 4) — drawer da
 * ProducaoScreen.
 *
 * Padrão de mock idêntico ao da subtarefa 3 (bundle/auth via globalThis; a
 * tela só fala com a API por `bundle.http.request`), com estado mutável para
 * os endpoints escritos por esta subtarefa:
 * - GET/POST `/marketingglobal/comentarios_peca` (CRUD do escopo — autor da
 *   sessão no body, criadoEm vindo do "banco" via defaultNow do schema);
 * - POST `/geracao/revisao` (recusa → rev+1 com instrução; a rev anterior
 *   permanece na lista — nunca sobrescrita);
 * - POST `/fluxo/peca/transicao` (aprovação em_revisao → aprovada).
 *
 * Cobertura dos critérios de aceite:
 * - player do artefato final: <video>/<audio> por extensão, imagem/thumbnail
 *   para arte/carrossel;
 * - downloads de artefinalUrl e thumbnailUrl;
 * - prompts por job (promptFinal com precedência), modelo e custo por etapa;
 * - histórico de revisões com rev, status, custo e data da linhagem do brief;
 * - comentários persistem com autor/timestamp e aparecem após criar; recusa
 *   sem comentário bloqueia no formulário;
 * - ações aparecem somente em estado válido no espelho client da matriz
 *   (fila sem botões; em_revisao com Aprovar/Recusar; aprovada sem Aprovar).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import ProducaoScreen from "../ProducaoScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__detalheBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__detalheAuth ?? null,
}))

declare global {
  var __detalheBundle: unknown
  var __detalheAuth: { projeto: { slug: string }; usuario?: unknown } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD — espelho do schema.ts)
// ---------------------------------------------------------------------------

/** Peça em revisão: vídeo com artefato final e thumbnail. */
const PECA_VIDEO = {
  id: 1,
  briefId: 5,
  rev: 2,
  formato: "video_60s",
  status: "em_revisao",
  thumbnailUrl: "https://cdn.global/thumb-2.png",
  artefinalUrl: "https://cdn.global/peca-1-rev-2.mp4",
  duracaoSegundos: 60,
  pecaOrigemId: null,
}

/** rev 1 da mesma linhagem (origem da rev 2) — deve permanecer listada. */
const PECA_REV1 = {
  id: 9,
  briefId: 5,
  rev: 1,
  formato: "video_60s",
  status: "falho",
  thumbnailUrl: null,
  artefinalUrl: "https://cdn.global/peca-9-rev-1.mp4",
  duracaoSegundos: 58,
  pecaOrigemId: null,
}

const BRIEF = { id: 5, titulo: "5 erros ao vender no WhatsApp", status: "em_producao", agenteId: 7 }

/** Jobs da rev 2 (promptFinal no roteiro; prompt puro no tts). */
const JOBS = [
  {
    id: 90,
    briefId: 5,
    tipo: "roteiro",
    modelo: "gpt-4o",
    provider: "openai",
    rev: 2,
    status: "pronto",
    prompt: "escreva o roteiro original",
    promptFinal: "Correção solicitada na recusa: gancho mais forte. roteiro final",
    custoEstimadoCentavos: 900,
    custoRealCentavos: 1250,
    duracaoSegundos: 40,
    inicio: "2026-12-01T10:00:00Z",
    fim: "2026-12-01T10:01:00Z",
  },
  {
    id: 91,
    briefId: 5,
    tipo: "tts",
    modelo: "pt-BR-Antonio",
    provider: "gcloud",
    rev: 2,
    status: "pronto",
    prompt: "narre o roteiro em pt-BR",
    promptFinal: null,
    custoEstimadoCentavos: 300,
    custoRealCentavos: 730,
    duracaoSegundos: 30,
    inicio: "2026-12-01T10:02:00Z",
    fim: "2026-12-01T10:03:00Z",
  },
  // rev 1: entra no histórico (custo próprio), nunca na lista de prompts da rev 2
  {
    id: 80,
    briefId: 5,
    tipo: "roteiro",
    modelo: "gpt-4o",
    provider: "openai",
    rev: 1,
    status: "falho",
    prompt: null,
    promptFinal: null,
    custoEstimadoCentavos: 100,
    custoRealCentavos: 500,
    duracaoSegundos: 5,
    inicio: "2026-11-30T09:00:00Z",
    fim: "2026-11-30T09:00:30Z",
  },
]

const CONSOLIDADO = {
  brief: { id: 5, titulo: BRIEF.titulo, status: BRIEF.status },
  pecas: [
    { id: 9, rev: 1, status: "falho" },
    { id: 1, rev: 2, status: "em_revisao" },
  ],
  jobs: [
    { id: 90, tipo: "roteiro", status: "pronto", rev: 2, custoRealCentavos: 1250 },
    { id: 91, tipo: "tts", status: "pronto", rev: 2, custoRealCentavos: 730 },
  ],
  custo: { estimadoCentavos: 1200, realCentavos: 1980, acumuladoCentavos: 2480 },
}

interface Opcoes {
  /** linha usada no kanban (padrão: vídeo em_revisao com artefato). */
  peca?: Record<string, unknown>
  /** inclui a rev 1 da linhagem na carga (padrão: true). */
  comRev1?: boolean
}

type CommentRow = {
  id: number
  pecaId: number
  autor: string
  texto: string
  criadoEm: string | null
}

function montarBundle(opcoes: Opcoes = {}): {
  request: ReturnType<typeof vi.fn>
  comentarios: CommentRow[]
  pecasVivas: Record<string, unknown>[]
} {
  const peca = opcoes.peca ?? PECA_VIDEO
  const pecasVivas: Record<string, unknown>[] =
    opcoes.comRev1 === false ? [{ ...peca }] : [{ ...peca }, { ...PECA_REV1 }]
  const comentarios: CommentRow[] = [
    {
      id: 10,
      pecaId: Number((peca as { id: number }).id),
      autor: "Produtor Global",
      texto: "primeira entrega pronta para revisão",
      criadoEm: "2026-12-01T12:00:00Z",
    },
  ]

  const request = vi.fn(
    async (
      method: string,
      path: string,
      opts?: { body?: unknown; query?: Record<string, unknown> },
    ) => {
      if (method === "GET" && path === "/marketingglobal/pecas") {
        return { items: pecasVivas, total: pecasVivas.length, page: 1, pageSize: 100 }
      }
      if (method === "GET" && path === "/marketingglobal/briefs") {
        return { items: [BRIEF], total: 1, page: 1, pageSize: 100 }
      }
      if (method === "GET" && path === "/marketingglobal/jobs") {
        return { items: JOBS, total: JOBS.length, page: 1, pageSize: 100 }
      }
      if (method === "GET" && path === "/marketingglobal/agentes_config") {
        return { items: [{ id: 7, nome: "Roteirista" }], total: 1, page: 1, pageSize: 100 }
      }
      if (method === "GET" && path === "/marketingglobal/briefs/5") {
        return BRIEF
      }
      if (method === "GET" && path === "/geracao/status") {
        return CONSOLIDADO
      }
      // F-UI-2: rota autenticada de stream do artefato (subtarefa 1 da tarefa
      // F-UI-2). `?tipo=thumbnail` serve a thumbnail; sem query, a arte final.
      // O handler devolve Blob — o cliente usa responseType: "blob".
      if (method === "GET" && path.match(/^\/geracao\/pecas\/\d+\/artefato$/)) {
        const pecaId = Number(path.split("/")[3])
        const tipo = opts?.query?.tipo
        const alvo = pecasVivas.find((p) => p.id === pecaId)
        const chave = tipo === "thumbnail" ? alvo?.thumbnailUrl : alvo?.artefinalUrl
        if (typeof chave === "string" && chave.length > 0) return blobMock(chave)
        throw new Error("artefato não encontrado (404 simulado)")
      }
      // CRUD comentarios_peca: filtros via query (pecaId), criadoEm do "banco".
      if (method === "GET" && path === "/marketingglobal/comentarios_peca") {
        const pecaId = Number(opts?.query?.pecaId)
        const itens = comentarios
          .filter((c) => c.pecaId === pecaId)
          .sort((a, b) => String(b.criadoEm).localeCompare(String(a.criadoEm)))
        return { items: itens, total: itens.length, page: 1, pageSize: 100 }
      }
      if (method === "POST" && path === "/marketingglobal/comentarios_peca") {
        const body = opts?.body as { pecaId: number; autor: string; texto: string }
        const novo: CommentRow = {
          id: 11,
          pecaId: body.pecaId,
          autor: body.autor,
          texto: body.texto,
          criadoEm: "2026-12-05T10:00:00Z", // defaultNow do schema (persistido)
        }
        comentarios.push(novo)
        return { ...novo }
      }
      if (method === "POST" && path === "/fluxo/peca/transicao") {
        const body = opts?.body as { pecaId: number; para: string }
        const alvo = pecasVivas.find((p) => p.id === body.pecaId)
        if (alvo) alvo.status = body.para
        return {
          pecaId: body.pecaId,
          de: String(alvo?.status ?? ""),
          para: body.para,
          rev: Number(alvo?.rev ?? 1),
          status: body.para,
          custoAcumuladoCentavos: 2480,
        }
      }
      // Recusa → rev+1: NOVA linha; a anterior permanece intocada.
      if (method === "POST" && path === "/geracao/revisao") {
        const body = opts?.body as { briefId: number; pecaOrigemId: number; comentario: string }
        void body
        const nova = {
          id: 2,
          briefId: 5,
          rev: 3,
          formato: "video_60s",
          status: "fila",
          thumbnailUrl: null,
          artefinalUrl: null,
          duracaoSegundos: null,
          pecaOrigemId: body.pecaOrigemId,
        }
        pecasVivas.push(nova)
        return { pecaId: 2, jobIds: [95], rev: 3, custoEstimadoCentavos: 1500 }
      }
      throw new Error(`chamada inesperada: ${method} ${path}`)
    },
  )
  globalThis.__detalheBundle = { http: { request } }
  return { request, comentarios, pecasVivas }
}

function montar(): void {
  globalThis.__detalheAuth = {
    projeto: { slug: "marketingglobal" },
    usuario: { id: 3, nome: "Alexandre", username: null, email: null },
  }
}

function renderizar(): void {
  render(
    <BibliotecaThemeProvider>
      <ProducaoScreen />
    </BibliotecaThemeProvider>,
  )
}

async function abrirDetalhe(pecaId = 1): Promise<void> {
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())
  fireEvent.click(screen.getByTestId(`peca-card-${String(pecaId)}`))
  await screen.findByTestId("detalhe-drawer")
}

/**
 * Abre o detalhe da peça e espera o drawer carregar os bytes pela rota
 * autenticada (F-UI-2): com arte, o loader some; sem arte, o placeholder
 * "sem arte" aparece. Usado pelos testes de player/download.
 */
async function abrirDetalheComArte(pecaId = 1, comArte = true): Promise<void> {
  await abrirDetalhe(pecaId)
  if (comArte) {
    await waitFor(() => {
      const player = screen.getByTestId("detalhe-player")
      expect(player.querySelector("[data-testid='detalhe-player-carregando']")).toBeNull()
    })
  } else {
    await waitFor(() => {
      expect(screen.getByTestId("detalhe-player-vazio")).toBeInTheDocument()
    })
  }
}

// ---------------------------------------------------------------------------
// F-UI-2: object URLs em jsdom (o JSDOM não implementa URL.createObjectURL).
// Padrão do AgendaScreen.test: stub com contagem de create/revoke para
// comprovar que o hook revoga o object URL ao trocar/fechar o drawer.
// ---------------------------------------------------------------------------

let blobsCriados: Blob[] = []
let blobsRevogados: string[] = []
let proximoBlobId = 0

function stubObjectURL(): void {
  blobsCriados = []
  blobsRevogados = []
  proximoBlobId = 0
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn((blob: Blob) => {
      const id = ++proximoBlobId
      blobsCriados.push(blob)
      return `blob:mock/${id}`
    }),
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn((url: string) => {
      blobsRevogados.push(url)
    }),
  })
}

/** Bytes do artefato de teste — qualquer conteúdo serve (o mock devolve Blob). */
function blobMock(corpo = "bytes-do-artefato"): Blob {
  return new Blob([corpo], { type: "image/png" })
}

beforeEach(() => {
  montar()
  stubObjectURL()
})

afterEach(() => {
  delete globalThis.__detalheBundle
  delete globalThis.__detalheAuth
})

// ---------------------------------------------------------------------------
// 1) Player do artefato final
// ---------------------------------------------------------------------------

it("peça de vídeo renderiza <video> com object URL da rota autenticada e thumbnail como poster", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalheComArte()

  const player = screen.getByTestId("detalhe-player-video")
  expect(player.tagName).toBe("VIDEO")
  // F-UI-2: src é o object URL do Blob baixado — nunca a chave do bucket.
  expect(player).toHaveAttribute("src", "blob:mock/1")
  expect(player).toHaveAttribute("poster", "blob:mock/2")
  // A chave crua não vaza para o DOM.
  expect(player.outerHTML).not.toContain("cdn.global")
  // Bytes buscados pela rota autenticada: arte final e thumbnail (?tipo).
  expect(request).toHaveBeenCalledWith(
    "GET",
    "/geracao/pecas/1/artefato",
    expect.objectContaining({ auth: "access", responseType: "blob" }),
  )
  expect(request).toHaveBeenCalledWith(
    "GET",
    "/geracao/pecas/1/artefato",
    expect.objectContaining({ auth: "access", responseType: "blob", query: { tipo: "thumbnail" } }),
  )
})

it("artefato de áudio renderiza <audio> com o object URL da rota autenticada", async () => {
  montarBundle({
    peca: { ...PECA_VIDEO, artefinalUrl: "asset/1/narracao-rev-2.mp3", thumbnailUrl: null },
  })
  renderizar()
  await abrirDetalheComArte()

  const player = screen.getByTestId("detalhe-player-audio")
  expect(player.tagName).toBe("AUDIO")
  expect(player).toHaveAttribute("src", "blob:mock/1")
})

it("arte mostra o artefato como imagem com src blob (não a chave do bucket)", async () => {
  montarBundle({
    peca: {
      ...PECA_VIDEO,
      formato: "arte",
      // Peça real da fábrica: a coluna guarda a chave do bucket (asset/1/arte.png).
      artefinalUrl: "asset/1/arte.png",
      thumbnailUrl: "asset/1/thumb.png",
      duracaoSegundos: null,
    },
  })
  renderizar()
  await abrirDetalheComArte()

  const img = screen.getByTestId("detalhe-player-imagem")
  expect(img.tagName).toBe("IMG")
  expect(img).toHaveAttribute("src", "blob:mock/1")
  expect(img.outerHTML).not.toContain("asset/1")
  expect(screen.queryByTestId("detalhe-player-video")).toBeNull()
})

it("sem artefato final exibe placeholder 'sem arte' e nenhum player", async () => {
  montarBundle({ peca: { ...PECA_VIDEO, artefinalUrl: null, thumbnailUrl: null } })
  renderizar()
  await abrirDetalheComArte(1, false)

  const vazio = screen.getByTestId("detalhe-player-vazio")
  expect(vazio).toBeInTheDocument()
  expect(vazio).toHaveTextContent("Sem arte")
  expect(screen.queryByTestId("detalhe-player-video")).toBeNull()
  // Nunca renderiza <img> quebrada (a chave do bucket não existe para null).
  expect(screen.queryByTestId("detalhe-player-imagem")).toBeNull()
  expect(screen.queryByTestId("detalhe-download-artefato")).toBeNull()
})

// ---------------------------------------------------------------------------
// 2) Downloads (F-UI-2: mesma rota autenticada — object URL, não a chave crua)
// ---------------------------------------------------------------------------

it("downloads usam object URL da rota autenticada (não a chave do bucket)", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalheComArte()

  const arte = screen.getByTestId("detalhe-download-artefato")
  expect(arte).toHaveAttribute("href", "blob:mock/1")
  expect(arte).toHaveAttribute("download", "peca-1-rev-2")
  expect(arte.outerHTML).not.toContain("cdn.global")
  const thumb = screen.getByTestId("detalhe-download-thumbnail")
  expect(thumb).toHaveAttribute("href", "blob:mock/2")
  expect(thumb).toHaveAttribute("download", "peca-1-rev-2-thumb")
  expect(thumb.outerHTML).not.toContain("cdn.global")
  // O download é o mesmo blob já baixado para o player (sem segunda requisição
  // por bytes): as chamadas de artefato são as duas do player.
  const chamadasArtefato = request.mock.calls.filter(
    ([m, p]) => m === "GET" && String(p).includes("/geracao/pecas/"),
  )
  expect(chamadasArtefato).toHaveLength(2)
})

// ---------------------------------------------------------------------------
// 2b) Ciclo de vida do object URL (sem leak)
// ---------------------------------------------------------------------------

it("revoga o object URL ao trocar de peça e ao fechar o drawer", async () => {
  montarBundle()
  renderizar()
  await abrirDetalheComArte()

  // Peça com arte: 2 object URLs criados (arte + thumbnail).
  expect(URL.createObjectURL).toHaveBeenCalledTimes(2)
  expect(blobsRevogados).toHaveLength(0)

  // Trocar para a rev 1 (também com arte) revoga os URLs da peça anterior.
  fireEvent.click(screen.getByTestId("detalhe-revisao-9"))
  await waitFor(() => expect(blobsRevogados.length).toBeGreaterThanOrEqual(2))

  // Fechar o drawer (backdrop) revoga os URLs da peça aberta.
  const revogouAntes = blobsRevogados.length
  fireEvent.click(document.querySelector(".MuiBackdrop-root") as Element)
  await waitFor(() => expect(blobsRevogados.length).toBeGreaterThan(revogouAntes))
})

// ---------------------------------------------------------------------------
// 3) Prompts por job (modelo e custo por etapa; promptFinal tem precedência)
// ---------------------------------------------------------------------------

it("lista prompts dos jobs da rev com modelo e custo; rev de outra não entra", async () => {
  montarBundle()
  renderizar()
  await abrirDetalhe()

  const prompts = screen.getByTestId("detalhe-prompts")
  const jobRoteiro = within(prompts).getByTestId("detalhe-job-90")
  // promptFinal vence o prompt bruto
  expect(within(jobRoteiro).getByTestId("detalhe-job-prompt-90")).toHaveTextContent(
    "Correção solicitada na recusa: gancho mais forte.",
  )
  expect(within(jobRoteiro).getByTestId("detalhe-job-modelo-90")).toHaveTextContent("gpt-4o")
  expect(jobRoteiro).toHaveTextContent("R$ 12,50")

  const jobTts = within(prompts).getByTestId("detalhe-job-91")
  expect(within(jobTts).getByTestId("detalhe-job-prompt-91")).toHaveTextContent(
    "narre o roteiro em pt-BR",
  )
  expect(jobTts).toHaveTextContent("R$ 7,30")

  // job da rev 1 não pertence à revisão exibida
  expect(within(prompts).queryByTestId("detalhe-job-80")).toBeNull()
})

// ---------------------------------------------------------------------------
// 4) Histórico de revisões (linhagem por brief/pecaOrigemId)
// ---------------------------------------------------------------------------

it("histórico exibe rev, status, custo e data de cada rev sem sobrescrever a anterior", async () => {
  montarBundle()
  renderizar()
  await abrirDetalhe()

  const bloco = screen.getByTestId("detalhe-revisoes")
  const rev1 = within(bloco).getByTestId("detalhe-revisao-9")
  const rev2 = within(bloco).getByTestId("detalhe-revisao-1")

  // rev 1: custo só dos jobs da rev 1 (R$ 5,00) e data do job (01h, UTC)
  expect(within(rev1).getByText("Falho")).toBeInTheDocument()
  expect(within(rev1).getByTestId("detalhe-revisao-custo-9")).toHaveTextContent("R$ 5,00")
  expect(within(rev1).getByTestId("detalhe-revisao-data-9")).toHaveTextContent(
    new Date("2026-11-30T09:00:30Z").toLocaleString("pt-BR"),
  )

  // rev 2 (atual): custo 1250+730
  expect(within(rev2).getByTestId("detalhe-revisao-custo-1")).toHaveTextContent("R$ 19,80")
  expect(within(rev2).getByTestId("detalhe-revisao-data-1")).toHaveTextContent(
    new Date("2026-12-01T10:03:00Z").toLocaleString("pt-BR"),
  )
})

// ---------------------------------------------------------------------------
// 5) Comentários: CRUD no escopo, autor da sessão e timestamp persistido
// ---------------------------------------------------------------------------

it("lista comentário existente com autor e timestamp do banco", async () => {
  montarBundle()
  renderizar()
  await abrirDetalhe()

  const item = await screen.findByTestId("comentario-item-10")
  expect(item).toHaveTextContent("Produtor Global")
  expect(item).toHaveTextContent("primeira entrega pronta para revisão")
  expect(within(item).getByTestId("comentario-data-10")).toHaveTextContent(
    new Date("2026-12-01T12:00:00Z").toLocaleString("pt-BR"),
  )
})

it("enviar comentário chama o CRUD com autor da sessão e o item aparece com timestamp", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalhe()

  const campo = screen.getByPlaceholderText("Escreva um comentário…")
  fireEvent.change(campo, { target: { value: "trocar a thumbnail da rev 2" } })
  fireEvent.click(screen.getByTestId("botao-enviar-comentario"))

  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/marketingglobal/comentarios_peca",
      expect.objectContaining({
        body: { pecaId: 1, autor: "Alexandre", texto: "trocar a thumbnail da rev 2" },
        auth: "access",
      }),
    ),
  )
  // relido do "banco": aparece imediatamente com o criadoEm persistido
  const item = await screen.findByTestId("comentario-item-11")
  expect(item).toHaveTextContent("Alexandre")
  expect(item).toHaveTextContent("trocar a thumbnail da rev 2")
  expect(within(item).getByTestId("comentario-data-11")).toHaveTextContent(
    new Date("2026-12-05T10:00:00Z").toLocaleString("pt-BR"),
  )
})

it("comentário vazio não envia (botão bloqueado no formulário)", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalhe()

  const botao = screen.getByTestId("botao-enviar-comentario")
  expect(botao).toBeDisabled()
  fireEvent.click(botao)
  expect(
    request.mock.calls.filter(([m, p]) => m === "POST" && p === "/marketingglobal/comentarios_peca"),
  ).toHaveLength(0)
})

// ---------------------------------------------------------------------------
// 6) Ações da máquina: aprovação por transição, recusa por /geracao/revisao
// ---------------------------------------------------------------------------

it("Aprovar só aparece em em_revisao e chama POST /fluxo/peca/transicao com para=aprovada", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalhe()

  const aprovar = screen.getByTestId("botao-aprovar")
  fireEvent.click(aprovar)
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/fluxo/peca/transicao",
      expect.objectContaining({ body: { pecaId: 1, para: "aprovada" }, auth: "access" }),
    ),
  )
  // estado confirmado pelo servidor: botões do estado anterior somem
  await waitFor(() => expect(screen.queryByTestId("botao-aprovar")).toBeNull())
  expect(within(screen.getByTestId("peca-card-1")).queryByText("Em revisão")).toBeNull()
})

it("peça em fila não expõe Aprovar/Recusar (espelho client da matriz)", async () => {
  montarBundle({ peca: { ...PECA_VIDEO, status: "fila" } })
  renderizar()
  await abrirDetalhe()

  expect(screen.queryByTestId("botao-aprovar")).toBeNull()
  expect(screen.queryByTestId("botao-recusar")).toBeNull()
  expect(screen.queryByTestId("detalhe-acoes")).toBeNull()
})

it("recusa sem comentário é bloqueada no formulário e não chama a API", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalhe()

  fireEvent.click(screen.getByTestId("botao-recusar"))
  await screen.findByTestId("recusa-modal-titulo")

  const confirmar = screen.getByTestId("botao-confirmar-recusa")
  expect(confirmar).toBeDisabled()
  fireEvent.click(confirmar)
  expect(
    request.mock.calls.filter(([m, p]) => m === "POST" && p === "/geracao/revisao"),
  ).toHaveLength(0)
})

it("recusa com comentário chama /geracao/revisao e a rev+1 entra na linhagem sem apagar a anterior", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalhe()

  fireEvent.click(screen.getByTestId("botao-recusar"))
  fireEvent.change(screen.getByPlaceholderText("O que precisa mudar? (obrigatório)"), {
    target: { value: "regravar trilha sonora; thumbnail com contraste" },
  })
  fireEvent.click(screen.getByTestId("botao-confirmar-recusa"))

  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/geracao/revisao",
      expect.objectContaining({
        body: {
          briefId: 5,
          pecaOrigemId: 1,
          comentario: "regravar trilha sonora; thumbnail com contraste",
        },
        auth: "access",
      }),
    ),
  )
  // o detalhe migra para a nova peça derivada (rev 3, origem = rev 2)
  await waitFor(() => expect(screen.getByTestId("detalhe-drawer")).toHaveTextContent("Peça 2 · rev 3"))
  // linhagem mantém as três: rev 1, rev 2 e rev 3 — nenhuma sobrescrita
  const bloco = screen.getByTestId("detalhe-revisoes")
  expect(within(bloco).getByTestId("detalhe-revisao-9")).toBeInTheDocument()
  expect(within(bloco).getByTestId("detalhe-revisao-1")).toBeInTheDocument()
  expect(within(bloco).getByTestId("detalhe-revisao-2")).toBeInTheDocument()
  expect(within(bloco).getByTestId("detalhe-revisao-2")).toHaveTextContent("origem #1")
})
