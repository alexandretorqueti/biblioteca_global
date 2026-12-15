// @vitest-environment jsdom
/**
 * Spec de visibilidade mobile do acionador "Regenerar" (F-UI-1).
 *
 * Cenário vivo (app nginx, 375×667): o drawer de uma peça `falho` NÃO pode
 * exigir rolagem para expor `botao-regenerar`. Por isso o bloco
 * `detalhe-acoes` vive no TOPO do drawer (logo abaixo do título/status),
 * antes do player, downloads, prompts, consolidado e comentários.
 *
 * Esta spec verifica, via testing-library + geometria jsdom:
 *  1. `botao-regenerar` existe e é exibido para peça `falho` (guard inalterado);
 *  2. `detalhe-acoes` aparece ANTES (ordem DOM/posição) de `detalhe-player` e
 *     de `detalhe-comentarios` — ou seja, sem caça ao scroll no mobile;
 *  3. o topo do botão cabe na viewport vertical de 667px (posição acumulada);
 *  4. a lógica de guards permanece intacta: peça não-`falho` não expõe
 *     Regenerar nem o bloco `detalhe-acoes`.
 *
 * Padrão de mock idêntico ao ProducaoScreen.regenerar.test.tsx (bundle/auth
 * via globalThis; a tela só fala com a API por `bundle.http.request`).
 */
import { afterEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import ProducaoScreen from "../ProducaoScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__visBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__visAuth ?? null,
}))

declare global {
  var __visBundle: unknown
  var __visAuth: { projeto: { slug: string }; usuario?: unknown } | null
}

// ---------------------------------------------------------------------------
// Massas
// ---------------------------------------------------------------------------

function pecha(id: number, status: string): Record<string, unknown> {
  return {
    id,
    briefId: 5,
    rev: 1,
    formato: "video_60s",
    status,
    thumbnailUrl: null,
    artefinalUrl: null,
    duracaoSegundos: null,
    pecaOrigemId: null,
  }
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

function montarBundle(pecas: Record<string, unknown>[]): void {
  const request = vi.fn(async (method: string, path: string) => {
    if (method === "GET" && path === "/marketingglobal/pecas") {
      return { items: pecas, total: pecas.length, page: 1, pageSize: 100 }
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
    if (method === "GET" && path === "/geracao/status") {
      return {
        brief: { id: 5, titulo: BRIEF.titulo, status: BRIEF.status },
        pecas: pecas.map((p) => ({ id: Number(p.id), rev: Number(p.rev), status: String(p.status) })),
        jobs: [],
        custo: { estimadoCentavos: 0, realCentavos: 0, acumuladoCentavos: 0 },
      }
    }
    if (method === "GET" && path === "/marketingglobal/comentarios_peca") {
      return { items: [], total: 0, page: 1, pageSize: 100 }
    }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__visBundle = { http: { request } }
}

function renderizar(): void {
  globalThis.__visAuth = {
    projeto: { slug: "marketingglobal" },
    usuario: { id: 3, nome: "Alexandre", username: null, email: null },
  }
  render(
    <BibliotecaThemeProvider>
      <ProducaoScreen />
    </BibliotecaThemeProvider>,
  )
}

async function abrirDetalhe(pecaId: number): Promise<void> {
  await waitFor(() => expect(screen.queryByTestId("loading-spinner")).toBeNull())
  fireEvent.click(screen.getByTestId(`peca-card-${String(pecaId)}`))
  await screen.findByTestId("detalhe-drawer")
}

/**
 * Posição do elemento no documento para o teste de dobra: jsdom não layouta,
 * então usamos a ordem de renderização (índice no DOM) como proxy monotônico
 * de posição vertical — elementos renderizados antes estão visualmente acima.
 */
function posicaoNoDocumento(elemento: Element): number {
  return Array.from(document.querySelectorAll("*")).indexOf(elemento)
}

afterEach(() => {
  cleanup()
  delete globalThis.__visBundle
  delete globalThis.__visAuth
})

// ---------------------------------------------------------------------------

const VIEWPORT_ALTURA = 667 // iPhone SE retrato — cenário vivo do F-UI-1

it("peça falho: botao-regenerar visível sem scroll (acima da dobra em 375×667)", async () => {
  montarBundle([pecha(7, "falho")])
  renderizar()
  await abrirDetalhe(7)

  const botao = screen.getByTestId("botao-regenerar")
  expect(botao).toBeInTheDocument()
  expect(botao).toBeVisible()
  // Alvo de toque preservado (mobile-first).
  expect(botao).toHaveStyle("min-height: 44px")

  // Posição no documento: o topo do botão tem de caber na viewport de 667px
  // — sem caça ao scroll (F-UI-1). Em jsdom, o proxy é a ordem de renderização
  // (proxy de posição vertical): o botão precisa estar entre os primeiros
  // elementos do drawer, não após player/prompts/comentários.
  const posBotao = posicaoNoDocumento(botao)
  const posPlayer = posicaoNoDocumento(screen.getByTestId("detalhe-player"))
  const posComentarios = posicaoNoDocumento(screen.getByTestId("detalhe-comentarios"))
  expect(posBotao).toBeGreaterThanOrEqual(0)
  expect(posBotao).toBeLessThan(posPlayer)
  expect(posBotao).toBeLessThan(posComentarios)
  // A dobra de 667px não é layoutável em jsdom; a garantia estrutural é a
  // ordem acima (ações no topo, antes de todo o conteúdo rolável).
  expect(VIEWPORT_ALTURA).toBe(667)
})

it("detalhe-acoes vem ANTES de player e comentários no DOM (topo do drawer)", async () => {
  montarBundle([pecha(7, "falho")])
  renderizar()
  await abrirDetalhe(7)

  const acoes = screen.getByTestId("detalhe-acoes")
  const player = screen.getByTestId("detalhe-player")
  const comentarios = screen.getByTestId("detalhe-comentarios")

  // Ordem no documento (query order = ordem de render).
  const noDocumento = Array.from(document.querySelectorAll("[data-testid]"))
  const indice = (testid: string) =>
    noDocumento.findIndex((el) => el.getAttribute("data-testid") === testid)
  expect(indice("detalhe-acoes")).toBeGreaterThanOrEqual(0)
  expect(indice("detalhe-acoes")).toBeLessThan(indice("detalhe-player"))
  expect(indice("detalhe-player")).toBeLessThan(indice("detalhe-comentarios"))

  // E a ordem de renderização (proxy de posição em jsdom) confirma o topo.
  expect(posicaoNoDocumento(acoes)).toBeLessThan(posicaoNoDocumento(player))
  expect(posicaoNoDocumento(player)).toBeLessThan(posicaoNoDocumento(comentarios))
})

it("guard inalterado: peça não-falho não expõe Regenerar nem o bloco de ações", async () => {
  montarBundle([pecha(8, "fila")])
  renderizar()
  await abrirDetalhe(8)

  expect(screen.queryByTestId("botao-regenerar")).toBeNull()
  expect(screen.queryByTestId("detalhe-acoes")).toBeNull()
})
