// @vitest-environment jsdom
/**
 * Testes do acionador "Regenerar" na ProducaoScreen (UC-01, subtarefa 5 —
 * tarefa acionadores-ui-geracao-20261214).
 *
 * Peça `falho` ganha "Regenerar" no detalhe: chama o mesmo
 * `POST /geracao/revisao` da recusa com comentário **opcional** (vazio =
 * retry sem alteração — NÃO reusa a validação obrigatória de `enviarRecusa`).
 * Sucesso → board recarregado (rev+1 entra na linhagem, origem `falho`
 * preservada) e o detalhe migra para a nova rev.
 *
 * Guard do espelho client (espelha `solicitarNovaRevisao` do back, que bloqueia
 * `fila|gerando`): Regenerar só em `falho`. Peça `gerando`-órfã NÃO expõe
 * Regenerar — o sweeper de locks órfãos a move para `falho` primeiro.
 *
 * Padrão de mock idêntico ao ProducaoScreen.detalhe.test.tsx (bundle/auth via
 * globalThis; a tela só fala com a API por `bundle.http.request`).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import ProducaoScreen from "../ProducaoScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__regenBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__regenAuth ?? null,
}))

declare global {
  var __regenBundle: unknown
  var __regenAuth: { projeto: { slug: string }; usuario?: unknown } | null
}

// ---------------------------------------------------------------------------
// Massas
// ---------------------------------------------------------------------------

/** Peça falha (esteira quebrada) — única origem viva de Regenerar. */
const PECA_FALHO = {
  id: 1,
  briefId: 5,
  rev: 1,
  formato: "video_60s",
  status: "falho",
  thumbnailUrl: null,
  artefinalUrl: null,
  duracaoSegundos: null,
  pecaOrigemId: null,
}

const BRIEF = { id: 5, titulo: "5 erros ao vender no WhatsApp", status: "em_producao", agenteId: 7 }

const JOBS = [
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
    inicio: "2026-12-13T21:00:00Z",
    fim: "2026-12-13T21:00:30Z",
  },
]

const CONSOLIDADO = {
  brief: { id: 5, titulo: BRIEF.titulo, status: BRIEF.status },
  pecas: [{ id: 1, rev: 1, status: "falho" }],
  jobs: [{ id: 80, tipo: "roteiro", status: "falho", rev: 1, custoRealCentavos: 500 }],
  custo: { estimadoCentavos: 100, realCentavos: 500, acumuladoCentavos: 500 },
}

interface Opcoes {
  peca?: Record<string, unknown>
}

function montarBundle(opcoes: Opcoes = {}): {
  request: ReturnType<typeof vi.fn>
  pecasVivas: Record<string, unknown>[]
} {
  const peca = opcoes.peca ?? PECA_FALHO
  const pecasVivas: Record<string, unknown>[] = [{ ...peca }]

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
        return {
          ...CONSOLIDADO,
          pecas: pecasVivas.map((p) => ({
            id: Number(p.id),
            rev: Number(p.rev),
            status: String(p.status),
          })),
        }
      }
      if (method === "GET" && path === "/marketingglobal/comentarios_peca") {
        return { items: [], total: 0, page: 1, pageSize: 100 }
      }
      // Regenerar/Recusa → rev+1: NOVA linha na linhagem; a origem falha
      // permanece intacta (nunca sobrescrita).
      if (method === "POST" && path === "/geracao/revisao") {
        const body = opts?.body as {
          briefId: number
          pecaOrigemId: number
          comentario?: string
        }
        void body
        const origem = pecasVivas.find((p) => p.id === body.pecaOrigemId)
        const nova = {
          id: 42,
          briefId: body.briefId,
          rev: Number(origem?.rev ?? 1) + 1,
          formato: String(origem?.formato ?? "video_60s"),
          status: "fila",
          thumbnailUrl: null,
          artefinalUrl: null,
          duracaoSegundos: null,
          pecaOrigemId: body.pecaOrigemId,
        }
        pecasVivas.push(nova)
        return { pecaId: 42, jobIds: [95], rev: nova.rev, custoEstimadoCentavos: 1500 }
      }
      throw new Error(`chamada inesperada: ${method} ${path}`)
    },
  )
  globalThis.__regenBundle = { http: { request } }
  return { request, pecasVivas }
}

function montar(): void {
  globalThis.__regenAuth = {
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

beforeEach(() => {
  montar()
})

afterEach(() => {
  delete globalThis.__regenBundle
  delete globalThis.__regenAuth
})

// ---------------------------------------------------------------------------
// 1) Guard por status: Regenerar só em `falho` (fila/gerando bloqueados)
// ---------------------------------------------------------------------------

it("peça falho expõe Regenerar no detalhe (sem Aprovar/Recusar)", async () => {
  montarBundle()
  renderizar()
  await abrirDetalhe()

  expect(screen.getByTestId("botao-regenerar")).toBeInTheDocument()
  expect(screen.queryByTestId("botao-aprovar")).toBeNull()
  expect(screen.queryByTestId("botao-recusar")).toBeNull()
})

it("pronta/em_revisao/aprovada mantêm Aprovar/Recusar e NÃO ganham Regenerar", async () => {
  for (const status of ["pronta", "em_revisao", "aprovada"] as const) {
    montarBundle({ peca: { ...PECA_FALHO, status } })
    renderizar()
    await abrirDetalhe()

    expect(screen.queryByTestId("botao-regenerar")).toBeNull()
    expect(screen.getByTestId("botao-recusar")).toBeInTheDocument()
    if (status === "em_revisao") {
      expect(screen.getByTestId("botao-aprovar")).toBeInTheDocument()
    } else {
      expect(screen.queryByTestId("botao-aprovar")).toBeNull()
    }
    cleanup()
  }
})

it("fila e gerando NÃO expõem Regenerar (guard do back bloqueia; sweeper move gerando-órfã para falho antes)", async () => {
  for (const status of ["fila", "gerando"] as const) {
    montarBundle({ peca: { ...PECA_FALHO, status } })
    renderizar()
    await abrirDetalhe()

    expect(screen.queryByTestId("botao-regenerar")).toBeNull()
    expect(screen.queryByTestId("detalhe-acoes")).toBeNull()
    cleanup()
  }
})

// ---------------------------------------------------------------------------
// 2) Regenerar sem comentário → retry sem alteração (comentário opcional)
// ---------------------------------------------------------------------------

it("Regenerar sem comentário abre modal com confirmar habilitado e chama /geracao/revisao sem comentario", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalhe()

  fireEvent.click(screen.getByTestId("botao-regenerar"))
  await screen.findByTestId("regenerar-modal-titulo")

  const confirmar = screen.getByTestId("botao-confirmar-regenerar")
  // Diferença essencial para a recusa: vazio é permitido (retry sem alteração).
  expect(confirmar).not.toBeDisabled()
  fireEvent.click(confirmar)

  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/geracao/revisao",
      expect.objectContaining({ body: { briefId: 5, pecaOrigemId: 1 }, auth: "access" }),
    ),
  )
})

it("sucesso: board recarregado com rev+1 na linhagem, origem falho intacta e detalhe migra para a nova rev", async () => {
  const { request, pecasVivas } = montarBundle()
  renderizar()
  await abrirDetalhe()

  fireEvent.click(screen.getByTestId("botao-regenerar"))
  await screen.findByTestId("regenerar-modal-titulo")
  fireEvent.click(screen.getByTestId("botao-confirmar-regenerar"))

  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/geracao/revisao",
      expect.objectContaining({ body: { briefId: 5, pecaOrigemId: 1 } }),
    ),
  )
  // o detalhe migra para a peça derivada (padrão enviarRecusa:944)
  await waitFor(() =>
    expect(screen.getByTestId("detalhe-drawer")).toHaveTextContent("Peça 42 · rev 2"),
  )
  // linhagem mantém a origem falha e a rev+1 — nenhuma sobrescrita
  const bloco = screen.getByTestId("detalhe-revisoes")
  expect(within(bloco).getByTestId("detalhe-revisao-1")).toBeInTheDocument()
  expect(within(bloco).getByTestId("detalhe-revisao-1")).toHaveTextContent("Falho")
  expect(within(bloco).getByTestId("detalhe-revisao-42")).toBeInTheDocument()
  expect(within(bloco).getByTestId("detalhe-revisao-42")).toHaveTextContent("origem #1")
  // origem no "banco" continua `falho` (rev antiga nunca sobrescrita)
  expect(pecasVivas.find((p) => p.id === 1)?.status).toBe("falho")
  // board: nova rev aparece em `fila`
  await waitFor(() => expect(screen.getByTestId("peca-card-42")).toBeInTheDocument())
})

// ---------------------------------------------------------------------------
// 3) Comentário preenchido injeta instrução na rev+1
// ---------------------------------------------------------------------------

it("Regenerar com comentário envia o comentário no body (instrução de correção opcional)", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalhe()

  fireEvent.click(screen.getByTestId("botao-regenerar"))
  await screen.findByTestId("regenerar-modal-titulo")
  fireEvent.change(
    screen.getByPlaceholderText(
      "Instrução de correção (opcional — vazio = retry sem alteração)",
    ),
    { target: { value: "trocar provedor de imagem e repetir" } },
  )
  fireEvent.click(screen.getByTestId("botao-confirmar-regenerar"))

  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/geracao/revisao",
      expect.objectContaining({
        body: {
          briefId: 5,
          pecaOrigemId: 1,
          comentario: "trocar provedor de imagem e repetir",
        },
        auth: "access",
      }),
    ),
  )
})

it("cancelar no modal de regeneração não chama a API", async () => {
  const { request } = montarBundle()
  renderizar()
  await abrirDetalhe()

  fireEvent.click(screen.getByTestId("botao-regenerar"))
  await screen.findByTestId("regenerar-modal-titulo")
  fireEvent.click(screen.getByTestId("botao-cancelar-regenerar"))

  await waitFor(() => expect(screen.queryByTestId("regenerar-modal-titulo")).toBeNull())
  expect(
    request.mock.calls.filter(([m, p]) => m === "POST" && p === "/geracao/revisao"),
  ).toHaveLength(0)
})

// ---------------------------------------------------------------------------
// 4) Mobile NFR-06: alvo de toque ≥ 44px nos acionadores novos
// ---------------------------------------------------------------------------

it("NFR-06: Regenerar e os botões do modal têm alvo de toque ≥ 44px", async () => {
  montarBundle()
  renderizar()
  await abrirDetalhe()

  expect(screen.getByTestId("botao-regenerar")).toHaveStyle("min-height: 44px")
  fireEvent.click(screen.getByTestId("botao-regenerar"))
  await screen.findByTestId("regenerar-modal-titulo")
  expect(screen.getByTestId("botao-confirmar-regenerar")).toHaveStyle("min-height: 44px")
  expect(screen.getByTestId("botao-cancelar-regenerar")).toHaveStyle("min-height: 44px")
})
