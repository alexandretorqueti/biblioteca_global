// @vitest-environment jsdom
/**
 * Testes da SolicitacaoScreen (F-UI-3, tarefa mg-fui3-tela-solicitar-web-
 * 20261215, subtarefa 2) — Planejamento › Solicitação.
 *
 * Padrão de mock dos testes de tela do monorepo (BriefsScreen/Dashboard):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path com estado vivo.
 *
 * Cobertura dos critérios de aceite:
 * 1. registro: componentId marketingglobal-solicitacao resolve no registry e
 *    o config.ts/config.json declaram o item "Solicitação" como tela custom
 *    (regra das duas fontes: config.json é serialização exata de config.ts);
 * 2. criação de rascunho: POST no CRUD de briefs com status rascunho — o
 *    `status` NUNCA sai do corpo (UC-10);
 * 3. validações do client espelhando briefs_cadastro (titulo/objetivo/
 *    formato obrigatórios; tema/prompt, canal e campanha opcionais);
 * 4. modal de estimativa ANTES de qualquer enfileiramento: POST
 *    /geracao/estimativa (dry-run) + situação semanal; nada é solicitado sem
 *    confirmação explícita no modal;
 * 5. fluxo aprovar → solicitar: POST /fluxo/brief/status { aprovado_geracao }
 *    e SÓ ENTÃO POST /geracao/solicitar; brief em rascunho nunca é solicitado;
 * 6. bloqueio UC-09: estouro exige checkbox → confirmarEstouro=true (booleano
 *    estrito) no corpo; esgotado (absoluto) não tem override no front;
 * 7. acompanhamento: GET /geracao/status?briefId= com jobs/peças/custo,
 *    atualizado após solicitar;
 * 8. erros do back exibidos sem quebrar a tela (estimativa falhou, solicitar
 *    recusado, status falhou).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import SolicitacaoScreen from "../SolicitacaoScreen"
import { customScreens } from "../registry"
import { config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__slBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__slAuth ?? null,
}))

declare global {
  var __slBundle: { http: { request: unknown } } | undefined
  var __slAuth: { projeto: { slug: string; perfil: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (espelhos fiéis dos contratos da API)
// ---------------------------------------------------------------------------

const CANAIS_MASSA = [
  { id: 301, nome: "YouTube principal" },
  { id: 302, nome: "Instagram" },
]
const CAMPANHAS_MASSA = [{ id: 311, nome: "Global Always-On" }]
const AGENTES_MASSA = [{ id: 321, nome: "Produtor de Arte" }]

interface SituacaoMassa {
  semanaIso: string
  limiteCentavos: number | null
  gastoCentavos: number
  previstoCentavos: number
  percentual: number | null
  alerta80: boolean
  estouroPrevisto: boolean
  esgotado: boolean
  semLimite: boolean
}

const ORCAMENTO_PADRAO: SituacaoMassa = {
  semanaIso: "2026-W51",
  limiteCentavos: 50000,
  gastoCentavos: 10000,
  previstoCentavos: 9000,
  percentual: 20,
  alerta80: false,
  estouroPrevisto: false,
  esgotado: false,
  semLimite: false,
}

const ESTIMATIVA_PADRAO = {
  custoEstimadoCentavos: 9000,
  jobs: [{ tipo: "imagem", provider: "203", modelo: "GPT-Image", custoEstimadoCentavos: 9000 }],
  situacaoOrcamento: ORCAMENTO_PADRAO,
  bloqueio: null,
}

const ESTIMATIVA_ESTOURO = {
  ...ESTIMATIVA_PADRAO,
  situacaoOrcamento: { ...ORCAMENTO_PADRAO, estouroPrevisto: true, gastoCentavos: 45000, percentual: 90 },
  bloqueio: {
    message: "Geração bloqueada: estouro previsto do orçamento da semana 2026-W51.",
    codigo: "orcamento_estouro",
    details: {
      codigo: "orcamento_estouro",
      motivo: "orcamento_estouro",
      briefId: 0,
      rev: 1,
      semanaIso: "2026-W51",
      gastoCentavos: 45000,
      limiteCentavos: 50000,
      previstoCentavos: 54000,
      percentual: 90,
      absoluto: false,
    },
  },
}

const ESTIMATIVA_ESGOTADO = {
  ...ESTIMATIVA_PADRAO,
  situacaoOrcamento: { ...ORCAMENTO_PADRAO, esgotado: true, gastoCentavos: 50000, percentual: 100 },
  bloqueio: {
    message: "Geração bloqueada: orçamento semanal esgotado.",
    codigo: "orcamento_esgotado",
    details: {
      codigo: "orcamento_esgotado",
      motivo: "orcamento_esgotado",
      briefId: 0,
      rev: 1,
      semanaIso: "2026-W51",
      gastoCentavos: 50000,
      limiteCentavos: 50000,
      previstoCentavos: 59000,
      percentual: 100,
      absoluto: true,
    },
  },
}

/** 409 do guard-rail como o back devolve (details do ErroPreGeracaoGuardrail). */
const ESTOURO_409 = {
  name: "ApiClientError",
  status: 409,
  message: "Geração bloqueada: estouro previsto do orçamento da semana 2026-W51.",
  details: {
    codigo: "orcamento_estouro",
    motivo: "orcamento_estouro",
    briefId: 331,
    rev: 1,
    semanaIso: "2026-W51",
    gastoCentavos: 45000,
    limiteCentavos: 50000,
    previstoCentavos: 54000,
    percentual: 90,
    absoluto: false,
  },
}

/** Status consolidado vivo (mutado pelo fake ao solicitar). */
function consolidadoVazio(briefId: number, titulo: string): object {
  return {
    brief: { id: briefId, titulo, formato: "arte", status: "rascunho" },
    pecas: [],
    jobs: [],
    custo: { estimadoCentavos: 0, realCentavos: 0, acumuladoCentavos: 0 },
  }
}

// ---------------------------------------------------------------------------
// Bundle falso com estado
// ---------------------------------------------------------------------------

interface Chamada {
  method: string
  path: string
  body?: unknown
  query?: Record<string, unknown>
}

interface OpcoesBundle {
  /** Estimativa devolvida pelo POST /geracao/estimativa. */
  estimativa?: typeof ESTIMATIVA_PADRAO
  /** Erro lançado pelo POST /geracao/estimativa. */
  falharEstimativa?: unknown
  /** Erro lançado sempre pelo POST /geracao/solicitar. */
  falharSolicitar?: unknown
  /** Solicitar sem confirmarEstouro===true → 409 estouro; com → ok. */
  recusarEstouroSemConfirmar?: boolean
  /** GET /geracao/status falha. */
  falharStatus?: unknown
}

function montarBundle(opts: OpcoesBundle = {}): {
  request: ReturnType<typeof vi.fn>
  chamadas: Chamada[]
  vivas: Array<Record<string, unknown>>
} {
  const vivas: Array<Record<string, unknown>> = []
  let proximoId = 331
  let proximoPeca = 901
  /** briefId → consolidado vivo (mutado pelo fake ao solicitar). */
  const statusVivos = new Map<number, ReturnType<typeof consolidadoVazio>>()

  const chamadas: Chamada[] = []
  const request = vi.fn(
    async (
      method: string,
      path: string,
      reqOpts?: { query?: Record<string, unknown>; body?: unknown },
    ) => {
      chamadas.push({ method, path, body: reqOpts?.body, query: reqOpts?.query })

      if (method === "GET" && path === "/marketingglobal/canais") {
        return { items: CANAIS_MASSA.map((c) => ({ ...c })), total: CANAIS_MASSA.length, page: 1, pageSize: 100 }
      }
      if (method === "GET" && path === "/marketingglobal/campanhas") {
        return { items: CAMPANHAS_MASSA.map((c) => ({ ...c })), total: 1, page: 1, pageSize: 100 }
      }
      if (method === "GET" && path === "/marketingglobal/agentes_config") {
        return { items: AGENTES_MASSA.map((a) => ({ ...a })), total: 1, page: 1, pageSize: 100 }
      }
      if (method === "POST" && path === "/marketingglobal/briefs") {
        const body = (reqOpts?.body ?? {}) as Record<string, unknown>
        const novo: Record<string, unknown> = {
          id: proximoId++,
          titulo: String(body.titulo ?? ""),
          tema: body.tema ?? null,
          objetivo: body.objetivo ?? null,
          formato: body.formato ?? null,
          campanhaId: body.campanhaId ?? null,
          canalId: body.canalId ?? null,
          prazo: body.prazo ?? null,
          agenteId: body.agenteId ?? null,
          status: "rascunho",
        }
        vivas.push(novo)
        statusVivos.set(Number(novo.id), consolidadoVazio(Number(novo.id), String(novo.titulo)))
        return { ...novo }
      }
      if (method === "GET" && path === "/geracao/status") {
        if (opts.falharStatus !== undefined) throw opts.falharStatus
        const briefId = Number(reqOpts?.query?.briefId)
        return statusVivos.get(briefId) ?? consolidadoVazio(briefId, "—")
      }
      if (method === "POST" && path === "/geracao/estimativa") {
        if (opts.falharEstimativa !== undefined) throw opts.falharEstimativa
        return opts.estimativa ?? ESTIMATIVA_PADRAO
      }
      if (method === "POST" && path === "/fluxo/brief/status") {
        const body = (reqOpts?.body ?? {}) as Record<string, unknown>
        const briefId = Number(body.briefId)
        const linha = vivas.find((b) => Number(b.id) === briefId)
        if (!linha) throw { status: 404, message: "brief não existe" }
        linha.status = String(body.para ?? linha.status)
        const sit = statusVivos.get(briefId)
        if (sit && sit.brief) (sit.brief as Record<string, unknown>).status = linha.status
        return { ok: true, status: linha.status }
      }
      if (method === "POST" && path === "/geracao/solicitar") {
        const body = (reqOpts?.body ?? {}) as Record<string, unknown>
        if (opts.falharSolicitar !== undefined) throw opts.falharSolicitar
        const briefId = Number(body.briefId)
        // UC-10: o back RECUSA solicitação de brief em rascunho — o fake
        // espelha essa invariante para provar que a tela nunca tenta.
        const linha = vivas.find((b) => Number(b.id) === briefId)
        if (!linha) throw { status: 404, message: "brief não existe" }
        if (linha.status !== "aprovado_geracao") {
          throw {
            status: 400,
            message: `GeracaoService: brief ${String(briefId)} está "${String(linha.status)}"; solicitação exige "aprovado_geracao"`,
          }
        }
        if (opts.recusarEstouroSemConfirmar && body.confirmarEstouro !== true) throw ESTOURO_409
        const pecaId = proximoPeca++
        const sit = statusVivos.get(briefId)
        if (sit) {
          ;(sit.jobs as unknown[]).push({
            id: 701,
            tipo: "imagem",
            status: "fila",
            rev: 1,
            attempt: 0,
            custoEstimadoCentavos: 9000,
            custoRealCentavos: null,
          })
          ;(sit.pecas as unknown[]).push({
            id: pecaId,
            rev: 1,
            formato: "arte",
            status: "gerando",
            artefinalUrl: null,
            thumbnailUrl: null,
            duracaoSegundos: null,
          })
          ;(sit.custo as Record<string, number>).estimadoCentavos = 9000
        }
        return {
          pecaId,
          jobIds: [701],
          rev: 1,
          formato: "arte",
          custoEstimadoCentavos: 9000,
        }
      }

      throw new Error(`chamada inesperada: ${method} ${path}`)
    },
  )

  globalThis.__slBundle = { http: { request } }
  return { request, chamadas, vivas }
}

function montarAuth(perfil = "admin"): void {
  globalThis.__slAuth = { projeto: { slug: "marketingglobal", perfil } }
}

async function renderizar(): Promise<void> {
  render(
    <BibliotecaThemeProvider>
      <SolicitacaoScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("solicitacao-screen")).toBeInTheDocument())
}

/** Abre um Select da tela pelo data-testid da raiz (MUI: combobox é filho). */
function abrirSelect(testid: string): void {
  const raiz = screen.getByTestId(testid)
  const combobox = raiz.querySelector('[role="combobox"]') as HTMLElement
  expect(combobox).not.toBeNull()
  fireEvent.mouseDown(combobox)
}

async function escolherOption(optionTestid: string): Promise<void> {
  const opcao = await screen.findByTestId(optionTestid)
  fireEvent.click(opcao)
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument())
}

function preencher(testid: string, valor: string): void {
  fireEvent.change(screen.getByTestId(testid), { target: { value: valor } })
}

/** Preenche o formulário mínimo (titulo/objetivo/formato) e retorna. */
async function preencherMinimo(): Promise<void> {
  preencher("input-titulo", "Arte 1280x720 lançamento")
  abrirSelect("select-objetivo")
  await escolherOption("objetivo-atrair")
  abrirSelect("select-formato")
  await escolherOption("formato-arte")
}

beforeEach(() => {
  montarAuth()
})

afterEach(() => {
  globalThis.__slBundle = undefined
  globalThis.__slAuth = null
})

// ---------------------------------------------------------------------------
// 0. Registro e sync: registry + config.ts ↔ config.json
// ---------------------------------------------------------------------------

it("tela registrada: registry expõe marketingglobal-solicitacao e config.ts/config.json declaram o item Solicitação (duas fontes em sync)", () => {
  expect(customScreens["marketingglobal-solicitacao"]).toBe(SolicitacaoScreen)

  const grupo = config.groups.find((g) => g.id === "planejamento")
  expect(grupo).toBeDefined()
  const item = grupo?.items?.find((i) => i.id === "solicitacao")
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-solicitacao" })

  // regra das duas fontes: config.json é a serialização exata de config.ts
  expect(JSON.parse(JSON.stringify(config))).toEqual(configJson)
})

// ---------------------------------------------------------------------------
// 1. Criação de rascunho (status nunca sai do corpo — UC-10)
// ---------------------------------------------------------------------------

it("salvar rascunho cria brief via CRUD com status rascunho e NUNCA envia status no corpo", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  await preencherMinimo()
  fireEvent.click(screen.getByTestId("botao-salvar-rascunho"))

  await waitFor(() => expect(screen.getByTestId("feedback-ok")).toBeInTheDocument())
  const post = chamadas.find((c) => c.method === "POST" && c.path === "/marketingglobal/briefs")
  expect(post).toBeDefined()
  expect(post?.body).toMatchObject({
    titulo: "Arte 1280x720 lançamento",
    objetivo: "atrair",
    formato: "arte",
  })
  expect(post?.body).not.toHaveProperty("status")
})

it("valida required do client: sem titulo/objetivo/formato não há POST; prazo mínimo hoje", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  // Sem título (objetivo/formato vazios também — o título é checado primeiro)
  fireEvent.click(screen.getByTestId("botao-salvar-rascunho"))
  await waitFor(() => expect(screen.getByTestId("erro-form")).toHaveTextContent(/Título é obrigatório/))
  expect(chamadas.filter((c) => c.method === "POST" && c.path === "/marketingglobal/briefs")).toHaveLength(0)

  // Sem objetivo
  preencher("input-titulo", "Arte X")
  fireEvent.click(screen.getByTestId("botao-salvar-rascunho"))
  await waitFor(() => expect(screen.getByTestId("erro-form")).toHaveTextContent(/Objetivo é obrigatório/))

  // Sem formato
  abrirSelect("select-objetivo")
  await escolherOption("objetivo-vender")
  fireEvent.click(screen.getByTestId("botao-salvar-rascunho"))
  await waitFor(() => expect(screen.getByTestId("erro-form")).toHaveTextContent(/Formato é obrigatório/))
  expect(chamadas.filter((c) => c.method === "POST" && c.path === "/marketingglobal/briefs")).toHaveLength(0)

  // Prazo no passado
  abrirSelect("select-formato")
  await escolherOption("formato-arte")
  preencher("input-prazo", "2020-01-01")
  fireEvent.click(screen.getByTestId("botao-salvar-rascunho"))
  await waitFor(() => expect(screen.getByTestId("erro-form")).toHaveTextContent(/Prazo deve ser hoje ou depois/))
  expect(chamadas.filter((c) => c.method === "POST" && c.path === "/marketingglobal/briefs")).toHaveLength(0)
})

it("campos opcionais (tema/prompt, canal, campanha) podem ficar vazios e entram no corpo quando preenchidos", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  await preencherMinimo()
  abrirSelect("select-canal")
  await escolherOption("canal-301")
  abrirSelect("select-campanha")
  await escolherOption("campanha-311")
  preencher("input-tema", "lancamento atendente virtual")
  fireEvent.click(screen.getByTestId("botao-salvar-rascunho"))

  await waitFor(() => expect(screen.getByTestId("feedback-ok")).toBeInTheDocument())
  const post = chamadas.find((c) => c.method === "POST" && c.path === "/marketingglobal/briefs")
  expect(post?.body).toMatchObject({
    titulo: "Arte 1280x720 lançamento",
    canalId: 301,
    campanhaId: 311,
    tema: "lancamento atendente virtual",
  })
  expect(post?.body).not.toHaveProperty("status")
})

// ---------------------------------------------------------------------------
// 2. Modal de estimativa ANTES de qualquer enfileiramento
// ---------------------------------------------------------------------------

it("Gerar chama POST /geracao/estimativa e mostra custo por etapa + situação semanal antes de solicitar", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  await preencherMinimo()
  fireEvent.click(screen.getByTestId("botao-gerar"))

  // 1º: cria o rascunho (brief precisa existir para estimar com briefId).
  await waitFor(() => expect(screen.getByTestId("dialog-confirmar-gerar")).toBeInTheDocument())
  // 2º: estimativa (dry-run) — nenhuma solicitação ainda.
  await waitFor(() => expect(screen.getByTestId("estimativa-total")).toBeInTheDocument())
  expect(screen.getByTestId("estimativa-job-0")).toHaveTextContent("imagem")
  expect(screen.getByTestId("resumo-orcamento")).toBeInTheDocument()
  expect(chamadas.some((c) => c.path === "/geracao/estimativa")).toBe(true)
  expect(chamadas.some((c) => c.path === "/geracao/solicitar")).toBe(false)
  expect(chamadas.some((c) => c.path === "/fluxo/brief/status")).toBe(false)

  // Confirmação explícita no modal dispara a cadeia.
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))
  await waitFor(() => expect(screen.getByTestId("feedback-ok")).toBeInTheDocument())
  const idxFluxo = chamadas.findIndex((c) => c.path === "/fluxo/brief/status")
  const idxSolicitar = chamadas.findIndex((c) => c.path === "/geracao/solicitar")
  expect(idxFluxo).toBeGreaterThanOrEqual(0)
  expect(idxSolicitar).toBeGreaterThan(idxFluxo)
})

it("erro da estimativa (formato não gerável) é exibido no modal sem quebrar a tela", async () => {
  montarBundle({
    falharEstimativa: {
      status: 400,
      message: 'GeracaoService: formato "podcast" não é gerável (arte|video_30s|video_60s|short|carrossel)',
    },
  })
  await renderizar()

  await preencherMinimo()
  fireEvent.click(screen.getByTestId("botao-gerar"))
  await waitFor(() => expect(screen.getByTestId("erro-estimativa")).toBeInTheDocument())
  expect(screen.getByTestId("erro-estimativa")).toHaveTextContent(/não é gerável/)
  expect(screen.getByTestId("botao-confirmar-gerar")).toBeDisabled()
  expect(screen.getByTestId("solicitacao-screen")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// 3. Fluxo aprovar → solicitar (brief em rascunho nunca é solicitado)
// ---------------------------------------------------------------------------

it("fluxo completo: rascunho → aprovado_geracao (fluxo) → solicitar, com acompanhamento atualizado", async () => {
  const { chamadas, vivas } = montarBundle()
  await renderizar()

  await preencherMinimo()
  fireEvent.click(screen.getByTestId("botao-gerar"))
  await waitFor(() => expect(screen.getByTestId("estimativa-total")).toBeInTheDocument())
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))

  await waitFor(() => expect(screen.getByTestId("feedback-ok")).toBeInTheDocument())
  const fluxo = chamadas.find((c) => c.method === "POST" && c.path === "/fluxo/brief/status")
  expect(fluxo?.body).toMatchObject({ para: "aprovado_geracao" })
  const solicitar = chamadas.find((c) => c.method === "POST" && c.path === "/geracao/solicitar")
  expect(solicitar).toBeDefined()
  // O brief criado está aprovado_geracao no estado vivo (o fake recusa
  // solicitar em rascunho — a cadeia só passou porque o fluxo veio antes).
  expect(vivas[0]?.status).toBe("aprovado_geracao")

  // Acompanhamento atualizado após solicitar (GET /geracao/status?briefId=).
  await waitFor(() => expect(screen.getByTestId("painel-acompanhamento")).toBeInTheDocument())
  const job = await screen.findByTestId("job-701")
  expect(job).toHaveTextContent("imagem")
  expect(screen.getByTestId("peca-901")).toBeInTheDocument()
  expect(screen.getByTestId("peca-rev-901")).toHaveTextContent("1")
  expect(screen.getByTestId("custo-consolidado")).toHaveTextContent("R$ 90,00")
})

// ---------------------------------------------------------------------------
// 4. Bloqueio de orçamento (UC-09)
// ---------------------------------------------------------------------------

it("UC-09: estouro no estimativa exige confirmação explícita — confirmarEstouro=true (booleano estrito) só sai marcado", async () => {
  const { chamadas } = montarBundle({ estimativa: ESTIMATIVA_ESTOURO })
  await renderizar()

  await preencherMinimo()
  fireEvent.click(screen.getByTestId("botao-gerar"))
  await waitFor(() => expect(screen.getByTestId("bloqueio-estouro")).toBeInTheDocument())
  expect(screen.getByTestId("codigo-bloqueio")).toHaveTextContent("orcamento_estouro")

  // Sem marcar: botão bloqueado.
  expect(screen.getByTestId("botao-confirmar-gerar")).toBeDisabled()

  // Marca a confirmação: botão libera e o corpo leva booleano puro.
  fireEvent.click(screen.getByTestId("checkbox-confirmar-estouro"))
  expect(screen.getByTestId("botao-confirmar-gerar")).toBeEnabled()
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))

  await waitFor(() => expect(screen.getByTestId("feedback-ok")).toBeInTheDocument())
  const solicitar = chamadas.find((c) => c.path === "/geracao/solicitar")
  expect(solicitar?.body).toMatchObject({ confirmarEstouro: true })
  expect(typeof (solicitar?.body as Record<string, unknown>).confirmarEstouro).toBe("boolean")
})

it("UC-09: recusa 409 reativa mantém o modal com o motivo e o reenvio só sai com confirmarEstouro", async () => {
  const { chamadas } = montarBundle({ recusarEstouroSemConfirmar: true })
  await renderizar()

  await preencherMinimo()
  fireEvent.click(screen.getByTestId("botao-gerar"))
  await waitFor(() => expect(screen.getByTestId("estimativa-total")).toBeInTheDocument())
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))

  // O estimativa padrão não sinaliza bloqueio, mas o back recusa 409.
  // `textoDoErro` prioriza `details.motivo`/`details.codigo` do guard-rail.
  await waitFor(() => expect(screen.getByTestId("erro-solicitar")).toBeInTheDocument())
  expect(screen.getByTestId("erro-solicitar")).toHaveTextContent(/recusou o disparo/)
  expect(screen.getByTestId("codigo-erro-solicitar")).toHaveTextContent("orcamento_estouro")
  // Nenhuma solicitação com sucesso ainda.
  expect(chamadas.filter((c) => c.path === "/geracao/solicitar")).toHaveLength(1)

  // Sem checkbox de estouro no modal (estimativa não sinalizou), o reenvio
  // repete a chamada sem confirmarEstouro — o back recusa de novo (409),
  // provando que a tela nunca envia confirmarEstouro por conta própria.
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))
  await waitFor(() =>
    expect(chamadas.filter((c) => c.path === "/geracao/solicitar")).toHaveLength(2),
  )
  const segunda = chamadas.filter((c) => c.path === "/geracao/solicitar")[1]
  expect(segunda?.body).not.toHaveProperty("confirmarEstouro")
})

it("UC-09: esgotado (bloqueio absoluto) não tem confirmação — botão Gerar nunca habilita", async () => {
  montarBundle({ estimativa: ESTIMATIVA_ESGOTADO })
  await renderizar()

  await preencherMinimo()
  fireEvent.click(screen.getByTestId("botao-gerar"))
  await waitFor(() => expect(screen.getByTestId("bloqueio-esgotado")).toBeInTheDocument())
  expect(screen.getByTestId("codigo-bloqueio")).toHaveTextContent("orcamento_esgotado")
  // Nenhum checkbox de override existe para bloqueio absoluto.
  expect(screen.queryByTestId("checkbox-confirmar-estouro")).not.toBeInTheDocument()
  expect(screen.getByTestId("botao-confirmar-gerar")).toBeDisabled()
})

// ---------------------------------------------------------------------------
// 5. Acompanhamento e erros
// ---------------------------------------------------------------------------

it("acompanhamento: consulta GET /geracao/status?briefId= e exibe erro do back sem quebrar", async () => {
  montarBundle({ falharStatus: { status: 500, message: "falha interna" } })
  await renderizar()

  preencher("input-acompanhar-id", "331")
  fireEvent.click(screen.getByTestId("botao-acompanhar"))
  await waitFor(() => expect(screen.getByTestId("erro-status")).toBeInTheDocument())
  expect(screen.getByTestId("erro-status")).toHaveTextContent(/falha interna/)
  expect(screen.getByTestId("solicitacao-screen")).toBeInTheDocument()
})

it("perfil visualizador não escreve: botões de salvamento/geração desabilitados", async () => {
  montarAuth("visualizador")
  montarBundle()
  await renderizar()

  expect(screen.getByTestId("botao-salvar-rascunho")).toBeDisabled()
  expect(screen.getByTestId("botao-gerar")).toBeDisabled()
})

it("sem sessão a tela degrada com aviso (sem quebrar)", async () => {
  globalThis.__slBundle = undefined
  await renderizar()
  await waitFor(() => expect(screen.getByTestId("erro-carga")).toBeInTheDocument())
  expect(screen.getByTestId("solicitacao-screen")).toBeInTheDocument()
})
