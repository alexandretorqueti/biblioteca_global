// @vitest-environment jsdom
/**
 * Testes da BibliotecaScreen (macro #11, subtarefa 5 — REQ-F-033/034/035).
 *
 * Cobertura dos critérios de aceite:
 * - config: item `assets` do grupo biblioteca vira tela custom registrada,
 *   em sync com config.json, com campos preservados em
 *   `assetsTelaCadastroReferencia`;
 * - facets combinados → GET /marketingglobal/assets/busca com os parâmetros
 *   certos (facets vazios NUNCA vão na query — datas vazias viram 400) e
 *   grade paginada renderizada;
 * - paginação anterior/próxima com page correta na query;
 * - "Novo asset" com hash repetido → resposta `deduplicado:true` mostra
 *   aviso e não duplica linha;
 * - "Remixar" → cadeia da origem visível no modal, POST remixar cria o
 *   derivado e a lista passa a mostrar o chip "remix de #N";
 * - "Usar como referência" → contexto (promptFinal) visível e anexo ao
 *   brief escolhido via POST referenciar {briefId};
 * - exclusão de asset de peça publicada → 409 com motivo legível exibido no
 *   diálogo, linha permanece; exclusão livre remove;
 * - visualizador não escreve; sessão ausente degrada com aviso.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import BibliotecaScreen from "../BibliotecaScreen"
import { customScreens } from "../registry"
import { assetsTelaCadastroReferencia, config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bibliotecaBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__bibliotecaAuth ?? null,
}))

declare global {
  var __bibliotecaBundle: unknown
  var __bibliotecaAuth: { projeto: { slug: string; perfil: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do contrato — espelho AssetNaBiblioteca)
// ---------------------------------------------------------------------------

interface AssetMassa {
  id: number
  tipo: string | null
  url: string
  hash: string | null
  tags: string[] | null
  origem: string | null
  jobId: number | null
  pecaOrigemId: number | null
  agenteId: number | null
  tema: string | null
  campanhaId: number | null
  assetOrigemId: number | null
  criadoEm: string | null
}

const HASH_31 = "a".repeat(64)

const ASSET_31: AssetMassa = {
  id: 31, tipo: "video", url: "https://cdn.example/short-ia.mp4", hash: HASH_31,
  tags: ["tutorial", "faceless"], origem: "job", jobId: 101, pecaOrigemId: 7,
  agenteId: 2, tema: "IA no dia a dia", campanhaId: 3, assetOrigemId: null,
  criadoEm: "2026-12-01T10:00:00.000Z",
}
const ASSET_32: AssetMassa = {
  id: 32, tipo: "imagem", url: "https://cdn.example/thumb-provas.png", hash: "b".repeat(64),
  tags: ["faceless"], origem: "job", jobId: 102, pecaOrigemId: null,
  agenteId: 2, tema: "prova social", campanhaId: 3, assetOrigemId: 31,
  criadoEm: "2026-12-02T10:00:00.000Z",
}
const ASSET_33: AssetMassa = {
  id: 33, tipo: "roteiro", url: "https://cdn.example/roteiro-30s.md", hash: null,
  tags: null, origem: "upload", jobId: null, pecaOrigemId: null,
  agenteId: null, tema: "IA no dia a dia", campanhaId: 4, assetOrigemId: null,
  criadoEm: "2026-11-20T08:00:00.000Z",
}

/** Preenchimento para passar de 20 (pageSize da tela) e exercitar paginação. */
const FILLERS: AssetMassa[] = Array.from({ length: 20 }, (_, i) => ({
  id: i + 1,
  tipo: "outro",
  url: `https://cdn.example/filler-${String(i + 1)}.bin`,
  hash: `f${String(i)}`.padEnd(64, "0").slice(0, 64),
  tags: ["filler"],
  origem: "upload",
  jobId: null,
  pecaOrigemId: null,
  agenteId: null,
  tema: "filler",
  campanhaId: null,
  assetOrigemId: null,
  criadoEm: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T09:00:00.000Z`,
}))

const CAMPANHAS = [
  { id: 3, nome: "Lançamento" },
  { id: 4, nome: "Provas" },
]
const AGENTES = [
  { id: 2, nome: "Roteirista" },
  { id: 5, nome: "Editor" },
]
const BRIEFS = [
  { id: 55, titulo: "Short dezembro" },
  { id: 56, titulo: "Carrossel provas" },
]

const PROMPT_JOB_101 = "Gerar short 30s faceless sobre IA no dia a dia, slides HTML + B-roll"
const EM_ANEXO = "2026-12-05T18:00:00.000Z"
const BLOQUEIO_409 = {
  status: 409,
  message: "Asset é origem de peça publicada (peca_origem_id=7): remova a peça antes de excluir",
}

// ---------------------------------------------------------------------------
// Bundle falso com estado (dedup, cadeia e bloqueio são do "servidor")
// ---------------------------------------------------------------------------

function montarBundle(): { request: ReturnType<typeof vi.fn> } {
  const vivas: AssetMassa[] = [ASSET_31, ASSET_32, ASSET_33, ...FILLERS].map((a) => ({
    ...a,
    tags: a.tags ? [...a.tags] : a.tags,
  }))
  let proximoId = 40

  const projetarElo = (a: AssetMassa) => ({
    id: a.id, url: a.url, tipo: a.tipo, jobId: a.jobId, pecaOrigemId: a.pecaOrigemId,
    assetOrigemId: a.assetOrigemId, criadoEm: a.criadoEm,
  })

  const request = vi.fn(async (
    method: string,
    path: string,
    opts?: { query?: Record<string, string | number>; body?: unknown; auth?: string },
  ) => {
    // ---- busca facetada paginada
    if (method === "GET" && path === "/marketingglobal/assets/busca") {
      const q = opts?.query ?? {}
      for (const vazio of ["tags", "tema", "tipo", "campanhaId", "inicio", "fim", "agenteId", "search"]) {
        if (q[vazio] === "") throw new Error(`facet vazio não deveria ir na query: ${vazio}`)
      }
      let lista = [...vivas]
      if (q.tags) {
        const exigidas = String(q.tags).split(",").map((t) => t.trim()).filter(Boolean)
        lista = lista.filter((a) => exigidas.every((t) => (a.tags ?? []).includes(t)))
      }
      if (q.tema) lista = lista.filter((a) => (a.tema ?? "").toLowerCase().includes(String(q.tema).toLowerCase()))
      if (q.tipo) lista = lista.filter((a) => a.tipo === String(q.tipo))
      if (q.campanhaId) lista = lista.filter((a) => String(a.campanhaId ?? "") === String(q.campanhaId))
      if (q.agenteId) lista = lista.filter((a) => String(a.agenteId ?? "") === String(q.agenteId))
      if (q.inicio) lista = lista.filter((a) => (a.criadoEm ?? "").slice(0, 10) >= String(q.inicio))
      if (q.fim) lista = lista.filter((a) => (a.criadoEm ?? "").slice(0, 10) <= String(q.fim))
      if (q.search) {
        const termo = String(q.search).toLowerCase()
        lista = lista.filter(
          (a) =>
            a.url.toLowerCase().includes(termo) ||
            (a.tema ?? "").toLowerCase().includes(termo) ||
            (a.tags ?? []).some((t) => t.toLowerCase().includes(termo)),
        )
      }
      lista.sort((a, b) => Number(b.id) - Number(a.id))
      const page = Number(q.page ?? 1)
      const pageSize = Number(q.pageSize ?? 20)
      const inicioIdx = (page - 1) * pageSize
      return {
        itens: lista.slice(inicioIdx, inicioIdx + pageSize).map((a) => ({ ...a, tags: a.tags ? [...a.tags] : a.tags })),
        total: lista.length,
        page,
        pageSize,
      }
    }

    // ---- listas auxiliares dos facets (CRUD genérico)
    if (method === "GET" && path === "/marketingglobal/campanhas") return { items: CAMPANHAS, total: CAMPANHAS.length }
    if (method === "GET" && path === "/marketingglobal/agentes_config") return { items: AGENTES, total: AGENTES.length }
    if (method === "GET" && path === "/marketingglobal/briefs") return { items: BRIEFS, total: BRIEFS.length }

    // ---- criação genérica com dedup por hash (200 + deduplicado:true na colisão)
    if (method === "POST" && path === "/marketingglobal/assets") {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      const url = typeof body.url === "string" ? body.url.trim() : ""
      if (!url) throw { status: 400, message: "url é obrigatória" }
      const whitelist = ["tipo", "url", "hash", "tags", "origem", "jobId", "pecaOrigemId", "tema", "campanhaId", "assetOrigemId"]
      for (const chave of Object.keys(body)) {
        if (!whitelist.includes(chave)) throw new Error(`campo fora da whitelist de criação: ${chave}`)
      }
      const hash = typeof body.hash === "string" ? body.hash.trim() : ""
      if (hash) {
        const existente = vivas.find((a) => a.hash === hash)
        if (existente) return { ...existente, deduplicado: true }
      }
      const nova: AssetMassa = {
        id: proximoId++,
        tipo: typeof body.tipo === "string" ? body.tipo : null,
        url,
        hash: hash || null,
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : null,
        origem: typeof body.origem === "string" ? body.origem : "upload",
        jobId: null,
        pecaOrigemId: null,
        agenteId: null,
        tema: typeof body.tema === "string" ? body.tema : null,
        campanhaId: typeof body.campanhaId === "number" ? body.campanhaId : null,
        assetOrigemId: typeof body.assetOrigemId === "number" ? body.assetOrigemId : null,
        criadoEm: "2026-12-05T18:45:00.000Z",
      }
      vivas.push(nova)
      return { ...nova, deduplicado: false }
    }

    // ---- referenciar (200; com briefId anexa e devolve referencia.em)
    const referenciar = path.match(/^\/marketingglobal\/assets\/(\d+)\/referenciar$/)
    if (method === "POST" && referenciar) {
      const asset = vivas.find((a) => a.id === Number(referenciar[1]))
      if (!asset) throw { status: 404, message: "Registro não encontrado" }
      const body = (opts?.body ?? {}) as Record<string, unknown>
      const temBriefId = body.briefId !== undefined && body.briefId !== null
      if (temBriefId) {
        const briefId = Number(body.briefId)
        if (!BRIEFS.some((b) => b.id === briefId)) throw { status: 404, message: "Brief não encontrado" }
        return {
          assetId: asset.id, url: asset.url, tipo: asset.tipo, tema: asset.tema, tags: asset.tags,
          campanhaId: asset.campanhaId, jobId: asset.jobId,
          promptFinal: asset.jobId === 101 ? PROMPT_JOB_101 : null,
          briefId, referencia: { assetId: asset.id, em: EM_ANEXO },
        }
      }
      return {
        assetId: asset.id, url: asset.url, tipo: asset.tipo, tema: asset.tema, tags: asset.tags,
        campanhaId: asset.campanhaId, jobId: asset.jobId,
        promptFinal: asset.jobId === 101 ? PROMPT_JOB_101 : null,
        briefId: null, referencia: null,
      }
    }

    // ---- remixar (201; derivado com assetOrigemId = origem, origem intocada)
    const remixar = path.match(/^\/marketingglobal\/assets\/(\d+)\/remixar$/)
    if (method === "POST" && remixar) {
      const origem = vivas.find((a) => a.id === Number(remixar[1]))
      if (!origem) throw { status: 404, message: "Registro não encontrado" }
      const body = (opts?.body ?? {}) as Record<string, unknown>
      const url = typeof body.url === "string" ? body.url.trim() : ""
      if (!url) throw { status: 400, message: "url é obrigatória" }
      const derivado: AssetMassa = {
        id: proximoId++,
        tipo: origem.tipo,
        url,
        hash: null,
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : origem.tags ? [...origem.tags] : null,
        origem: origem.origem,
        jobId: null,
        pecaOrigemId: typeof body.pecaOrigemId === "number" ? body.pecaOrigemId : null,
        agenteId: null,
        tema: typeof body.tema === "string" ? body.tema : origem.tema,
        campanhaId: typeof body.campanhaId === "number" ? body.campanhaId : origem.campanhaId,
        assetOrigemId: origem.id,
        criadoEm: "2026-12-05T19:00:00.000Z",
      }
      vivas.push(derivado)
      return { ...derivado }
    }

    // ---- cadeia (origem→…→asset)
    const cadeia = path.match(/^\/marketingglobal\/assets\/(\d+)\/cadeia$/)
    if (method === "GET" && cadeia) {
      const alvo = vivas.find((a) => a.id === Number(cadeia[1]))
      if (!alvo) throw { status: 404, message: "Registro não encontrado" }
      const elos: AssetMassa[] = []
      let cursor: AssetMassa | undefined = alvo
      const vistos = new Set<number>()
      while (cursor && !vistos.has(cursor.id)) {
        vistos.add(cursor.id)
        elos.unshift(cursor)
        const origemId = cursor.assetOrigemId
        cursor = origemId !== null && origemId !== undefined
          ? vivas.find((a) => a.id === origemId)
          : undefined
      }
      return { itens: elos.map(projetarElo), total: elos.length, ciclo: false, truncada: false, teto: 10 }
    }

    // ---- excluir (409 quando é origem de peça publicada)
    const excluir = path.match(/^\/marketingglobal\/assets\/(\d+)$/)
    if (method === "DELETE" && excluir) {
      const id = Number(excluir[1])
      const idx = vivas.findIndex((a) => a.id === id)
      if (idx < 0) throw { status: 404, message: "Registro não encontrado" }
      if (id === ASSET_31.id) throw BLOQUEIO_409
      vivas.splice(idx, 1)
      return { ok: true }
    }

    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__bibliotecaBundle = { http: { request } }
  return { request }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function montarAuth(perfil = "admin"): void {
  globalThis.__bibliotecaAuth = { projeto: { slug: "marketingglobal", perfil } }
}

async function renderizar(): Promise<void> {
  render(
    <BibliotecaThemeProvider>
      <BibliotecaScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("cartao-asset-31")).toBeInTheDocument())
}

/** Última chamada de busca feita pela tela (query efetivamente enviada). */
function ultimaBusca(request: ReturnType<typeof vi.fn>): Record<string, string> {
  const chamada = request.mock.calls
    .filter(([method, path]) => method === "GET" && path === "/marketingglobal/assets/busca")
    .at(-1)
  return (chamada?.[2]?.query ?? {}) as Record<string, string>
}

beforeEach(() => {
  montarAuth()
})

afterEach(() => {
  delete globalThis.__bibliotecaBundle
  delete globalThis.__bibliotecaAuth
})

// ---------------------------------------------------------------------------
// 1. Registro e sync: config.ts ↔ config.json ↔ registry
// ---------------------------------------------------------------------------

it("config declara 'Assets' no grupo biblioteca como tela custom registrada, em sync com config.json", () => {
  expect(customScreens["marketingglobal-biblioteca"]).toBeDefined()

  const grupo = config.groups.find((g) => g.id === "biblioteca")
  expect(grupo).toBeDefined()
  const item = grupo?.items?.find((i) => i.id === "assets")
  expect(item).toBeDefined()
  expect(item?.label).toBe("Assets")
  expect(item?.path).toBe("assets")
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-biblioteca" })

  // as duas fontes de verdade continuam em sync após a troca da tela
  expect(configJson).toEqual(JSON.parse(JSON.stringify(config)))
})

it("campos de cadastro de assets permanecem declarados como referência", () => {
  expect(assetsTelaCadastroReferencia.kind).toBe("cadastro")
  expect(assetsTelaCadastroReferencia.resource).toBe("assets")
  const nomes = assetsTelaCadastroReferencia.fields.map((f) => f.name)
  for (const campo of ["tipo", "url", "hash", "tags", "origem", "tema", "campanhaId", "assetOrigemId", "criadoEm"]) {
    expect(nomes).toContain(campo)
  }
})

// ---------------------------------------------------------------------------
// 2. Facets → parâmetros corretos na query + grade paginada
// ---------------------------------------------------------------------------

it("carga inicial consulta a busca com paginação mínima e renderiza a grade", async () => {
  const { request } = montarBundle()
  await renderizar()

  expect(ultimaBusca(request)).toEqual({ page: "1", pageSize: "20" })
  // 23 assets no total → 2 páginas; página 1 comporta os 20 mais recentes
  expect(screen.getByTestId("total-resultados")).toHaveTextContent("23 asset(s)")
  expect(screen.getByTestId("pagina-atual")).toHaveTextContent("Página 1 de 2")
  // card com tipo, tema, tags e cadeia visível
  expect(screen.getByTestId(`url-asset-31`)).toHaveTextContent("short-ia.mp4")
  expect(screen.getByTestId("tipo-asset-32")).toHaveTextContent("Imagem")
  expect(screen.getByTestId("tag-asset-31-tutorial")).toBeInTheDocument()
  expect(screen.getByTestId("remix-de-32")).toHaveTextContent("remix de #31")
})

it("combinação de facets gera busca com os parâmetros certos e omite os vazios", async () => {
  const { request } = montarBundle()
  await renderizar()

  fireEvent.change(screen.getByTestId("facet-tags"), { target: { value: "tutorial,faceless" } })
  fireEvent.change(screen.getByTestId("facet-tema"), { target: { value: "IA no dia" } })
  fireEvent.change(screen.getByTestId("facet-tipo"), { target: { value: "video" } })
  fireEvent.change(screen.getByTestId("facet-campanha"), { target: { value: "3" } })
  fireEvent.change(screen.getByTestId("facet-agente"), { target: { value: "2" } })
  fireEvent.change(screen.getByTestId("facet-inicio"), { target: { value: "2026-12-01" } })
  fireEvent.change(screen.getByTestId("facet-fim"), { target: { value: "2026-12-03" } })
  fireEvent.click(screen.getByTestId("botao-buscar"))

  await waitFor(() => {
    expect(ultimaBusca(request)).toEqual({
      page: "1",
      pageSize: "20",
      tags: "tutorial,faceless",
      tema: "IA no dia",
      tipo: "video",
      campanhaId: "3",
      agenteId: "2",
      inicio: "2026-12-01",
      fim: "2026-12-03",
    })
  })
  // busca livre vazia NÃO vai na query (datas vazias também não, acima)
  expect(ultimaBusca(request)).not.toHaveProperty("search")

  // o fake filtrou de verdade: só o asset 31 sobreviveu aos facets AND
  expect(screen.getByTestId("cartao-asset-31")).toBeInTheDocument()
  expect(screen.queryByTestId("cartao-asset-32")).not.toBeInTheDocument()
  expect(screen.queryByTestId("cartao-asset-33")).not.toBeInTheDocument()

  // limpar facets reconsulta sem nenhum filtro
  fireEvent.click(screen.getByTestId("botao-limpar-facets"))
  await waitFor(() => expect(screen.getByTestId("cartao-asset-33")).toBeInTheDocument())
  expect(ultimaBusca(request)).toEqual({ page: "1", pageSize: "20" })
})

// ---------------------------------------------------------------------------
// 3. Paginação
// ---------------------------------------------------------------------------

it("navega entre páginas com o parâmetro page correto", async () => {
  const { request } = montarBundle()
  await renderizar()

  // 23 itens / pageSize 20 → 2 páginas; os fillers 3..1 ficam na página 2
  expect(screen.getByTestId("botao-pagina-anterior")).toBeDisabled()
  fireEvent.click(screen.getByTestId("botao-pagina-proxima"))

  await waitFor(() => expect(screen.getByTestId("cartao-asset-3")).toBeInTheDocument())
  expect(ultimaBusca(request)).toEqual({ page: "2", pageSize: "20" })
  expect(screen.getByTestId("pagina-atual")).toHaveTextContent("Página 2 de 2")
  expect(screen.queryByTestId("cartao-asset-31")).not.toBeInTheDocument()

  fireEvent.click(screen.getByTestId("botao-pagina-anterior"))
  await waitFor(() => expect(screen.getByTestId("cartao-asset-31")).toBeInTheDocument())
  expect(ultimaBusca(request)).toEqual({ page: "1", pageSize: "20" })
})

// ---------------------------------------------------------------------------
// 4. Novo asset com hash repetido → aviso de dedup, sem duplicar linha
// ---------------------------------------------------------------------------

it("criação com hash repetido avisa dedup e não duplica linha na lista", async () => {
  const { request } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-novo-asset"))
  fireEvent.change(screen.getByTestId("input-novo-url"), { target: { value: "https://cdn.example/duplicado.mp4" } })
  fireEvent.change(screen.getByTestId("input-novo-hash"), { target: { value: HASH_31 } })
  fireEvent.change(screen.getByTestId("input-novo-tags"), { target: { value: "tutorial, faceless" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-novo"))

  await waitFor(() => expect(screen.getByTestId("aviso-dedup")).toBeInTheDocument())
  expect(screen.getByTestId("aviso-dedup")).toHaveTextContent(/hash duplicado/)
  expect(screen.getByTestId("aviso-dedup")).toHaveTextContent("#31")

  // POST saiu com a url e o hash colididos; tags viraram lista
  const criar = request.mock.calls.find(([method, path]) => method === "POST" && path === "/marketingglobal/assets")
  expect(criar?.[2]?.body).toMatchObject({
    url: "https://cdn.example/duplicado.mp4",
    hash: HASH_31,
    tags: ["tutorial", "faceless"],
  })

  // nada novo no acervo: 23 assets continua, e o #31 aparece uma única vez
  expect(screen.getByTestId("total-resultados")).toHaveTextContent("23 asset(s)")
  expect(screen.getAllByTestId("cartao-asset-31")).toHaveLength(1)
})

// ---------------------------------------------------------------------------
// 5. Remixar → prévia + cadeia no modal; derivado entra na grade com origem
// ---------------------------------------------------------------------------

it("remix mostra prévia da origem e a cadeia, chama o endpoint e o derivado aparece rastreado", async () => {
  const { request } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-remixar-32"))

  // prévia da origem + cadeia #31 → #32 → novo
  await waitFor(() => expect(screen.getByTestId("previa-remix")).toBeInTheDocument())
  expect(screen.getByTestId("previa-remix")).toHaveTextContent("thumb-provas.png")
  await waitFor(() => expect(screen.getByTestId("elo-cadeia-31")).toBeInTheDocument())
  expect(screen.getByTestId("elo-cadeia-32")).toBeInTheDocument()
  expect(screen.getByTestId("elo-novo")).toHaveTextContent(/novo/)

  const cadeiaCall = request.mock.calls.find(
    ([method, path]) => method === "GET" && path === "/marketingglobal/assets/32/cadeia",
  )
  expect(cadeiaCall).toBeDefined()

  fireEvent.change(screen.getByTestId("input-remix-url"), { target: { value: "https://cdn.example/remix-v2.png" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-remix"))

  await waitFor(() => {
    const remix = request.mock.calls.find(
      ([method, path]) => method === "POST" && path === "/marketingglobal/assets/32/remixar",
    )
    expect(remix).toBeDefined()
    expect(remix?.[2]?.body).toMatchObject({ url: "https://cdn.example/remix-v2.png" })
  })

  // derivado na grade com a cadeia visível (remix de #32) e feedback rastreável
  await waitFor(() => expect(screen.getByTestId("cartao-asset-40")).toBeInTheDocument())
  expect(screen.getByTestId("remix-de-40")).toHaveTextContent("remix de #32")
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("#31 → #32 → #40")
})

// ---------------------------------------------------------------------------
// 6. Usar como referência → contexto + anexo a brief
// ---------------------------------------------------------------------------

it("referência mostra contexto do asset e anexa ao brief escolhido", async () => {
  const { request } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-referencia-31"))

  await waitFor(() => expect(screen.getByTestId("contexto-referencia")).toBeInTheDocument())
  expect(screen.getByTestId("referencia-url")).toHaveTextContent("short-ia.mp4")
  // prompt final do job de origem é o payload do reuso
  expect(screen.getByTestId("prompt-final-referencia")).toHaveTextContent(PROMPT_JOB_101)

  fireEvent.change(screen.getByTestId("select-anexar-brief"), { target: { value: "55" } })
  fireEvent.click(screen.getByTestId("botao-anexar-brief"))

  await waitFor(() => expect(screen.getByTestId("aviso-anexado")).toBeInTheDocument())
  expect(screen.getByTestId("aviso-anexado")).toHaveTextContent(EM_ANEXO)

  const chamadas = request.mock.calls.filter(
    ([method, path]) => method === "POST" && path === "/marketingglobal/assets/31/referenciar",
  )
  expect(chamadas).toHaveLength(2)
  expect(chamadas[1]?.[2]?.body).toEqual({ briefId: 55 })
})

// ---------------------------------------------------------------------------
// 7. Exclusão: 409 mostra o motivo; asset livre sai da lista
// ---------------------------------------------------------------------------

it("excluir asset de peça publicada mostra o motivo do bloqueio e mantém a linha", async () => {
  montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-excluir-31"))
  expect(screen.getByTestId("excluir-url")).toHaveTextContent("short-ia.mp4")
  fireEvent.click(screen.getByTestId("botao-confirmar-excluir"))

  await waitFor(() => expect(screen.getByTestId("bloqueio-exclusao")).toBeInTheDocument())
  expect(screen.getByTestId("bloqueio-exclusao")).toHaveTextContent("peça publicada")
  expect(screen.getByTestId("bloqueio-exclusao")).toHaveTextContent("peca_origem_id=7")

  // diálogo fechado, o asset permanece — nada foi removido do acervo
  fireEvent.click(screen.getByTestId("botao-cancelar-excluir"))
  expect(screen.getByTestId("cartao-asset-31")).toBeInTheDocument()
})

it("excluir asset sem vínculo remove a linha da grade", async () => {
  montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-excluir-33"))
  fireEvent.click(screen.getByTestId("botao-confirmar-excluir"))

  await waitFor(() => expect(screen.queryByTestId("cartao-asset-33")).not.toBeInTheDocument())
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("removido")
  expect(screen.getByTestId("total-resultados")).toHaveTextContent("22 asset(s)")
})

// ---------------------------------------------------------------------------
// 8. Guards
// ---------------------------------------------------------------------------

it("visualizador consulta mas não escreve", async () => {
  montarBundle()
  montarAuth("visualizador")
  await renderizar()

  expect(screen.getByTestId("aviso-somente-leitura")).toBeInTheDocument()
  expect(screen.getByTestId("botao-novo-asset")).toBeDisabled()
  expect(screen.getByTestId("botao-referencia-31")).toBeDisabled()
  expect(screen.getByTestId("botao-remixar-31")).toBeDisabled()
  expect(screen.getByTestId("botao-excluir-31")).toBeDisabled()
})

it("sem sessão degrada com aviso e não chama a API", async () => {
  globalThis.__bibliotecaBundle = undefined
  render(
    <BibliotecaThemeProvider>
      <BibliotecaScreen />
    </BibliotecaThemeProvider>,
  )

  await waitFor(() => expect(screen.getByTestId("erro-carga")).toBeInTheDocument())
  expect(screen.getByTestId("erro-carga")).toHaveTextContent("Sessão indisponível")
})
