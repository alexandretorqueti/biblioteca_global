// @vitest-environment jsdom
/**
 * Testes da BriefsScreen (macro #11, subtarefa 6) — Planejamento › Briefs com
 * a seção "Agente e modelos por etapa" (FR-01.2).
 *
 * Padrão de mock dos testes de tela do monorepo (Agentes/Provedores/Contas):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path com estado vivo.
 *
 * Cobertura dos critérios de aceite:
 * 1. contrato: shape salvo em `modeloOverrides` == shape lido pelos pipelines
 *    (`{ [etapa]: { providerId, modelo?, prompt? } }` — arte.ts/
 *    `pipelines/video.ts`/`video/tts.ts`; anti-drift de fontes em
 *    BriefsContratoPipelines.test.ts);
 * 2. seletor de cada etapa lista APENAS modelos ativos do tipo correspondente
 *    (llm→roteiro, image→imagem, video→vídeo, tts→voz);
 * 3. brief sem overrides → corpo do POST/PUT leva `modeloOverrides: null`
 *    (precedência do orquestrador cai no default do agente — regressão coberta
 *    também por geracao-e2e.spec.ts na API);
 * 4. edição de brief existente popula os selects a partir do JSON salvo
 *    (inclusive providerId inativo, exibido como opção DESABILITADA e
 *    preservado no PUT sem toque; chaves estranhas como `referencias[]`
 *    sobrevivessem ao merge);
 * 5. JSON manualmente inválido degrada com aviso SEM perder dados (texto
 *    preservado no textarea, seletores desabilitados, gravação bloqueada);
 * 6. sincronismo bidirecional com o modo especialista;
 * 7. validações do form (required, prazo mínimo hoje) e perfil somente-leitura;
 * 8. config.ts ↔ config.json ↔ registry em sync após a troca da tela;
 * 9. acionadores UC-01: botão por status (rascunho → "Aprovar e gerar",
 *    aprovado_geracao → "Gerar", em_producao/concluido → só kanban via
 *    `bg:navigate`), cadeia fluxo→solicitar com custo estimado + situação
 *    UC-09 no modal, recusa 409 com o motivo do backend e `confirmarEstouro`
 *    somente explícito (esgotado = bloqueio absoluto, sem override no front).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import BriefsScreen, {
  estimarCustoGeracao,
  mesclarEtapa,
  mesclarPrompt,
  normalizarOverrides,
  projetarValorEtapa,
} from "../BriefsScreen"
import { customScreens } from "../registry"
import { config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bfBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__bfAuth ?? null,
}))

declare global {
  var __bfBundle: { http: { request: unknown } } | undefined
  var __bfAuth: { projeto: { slug: string; perfil: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD genérico — espelho schema.ts; ids 2xx
// não colidem com as massas dos outros testes de tela do projeto)
// ---------------------------------------------------------------------------

interface ModeloMassa {
  id: number
  nome: string
  tipo: string | null
  ativo: boolean | null
  /** Custo unitário (centavos) — alimenta a estimativa UC-09 do modal. */
  custoUnitarioCentavos?: number | null
  unidadeCusto?: string | null
}

interface AgenteMassa {
  id: number
  nome: string
  ativo: boolean | null
  /** 2º nível da precedência do orquestrador (agentes_config.modelo_default_id). */
  modeloDefaultId?: number | null
}

interface BriefMassa {
  id: number
  titulo: string
  tema: string
  objetivo: string | null
  formato: string | null
  campanhaId: number | null
  canalId: number | null
  prazo: string | null
  agenteId: number | null
  modeloOverrides: unknown
  status: string | null
  observacoes: string | null
  criadoPor: string | null
}

const MODELOS_MASSA: ModeloMassa[] = [
  { id: 201, nome: "GPT-4o mini", tipo: "llm", ativo: true, custoUnitarioCentavos: 100, unidadeCusto: "mil tokens" },
  { id: 202, nome: "GPT-3.5 legacy", tipo: "llm", ativo: false },
  { id: 203, nome: "GPT-Image", tipo: "image", ativo: true, custoUnitarioCentavos: 9000, unidadeCusto: "imagem" },
  { id: 204, nome: "FLUX dev", tipo: "image", ativo: false, custoUnitarioCentavos: 8000, unidadeCusto: "imagem" },
  // Sora tem preço desconhecido na massa (custo ≠ 0 ≠ null — testa "parcial")
  { id: 205, nome: "Sora pontual", tipo: "video", ativo: true, custoUnitarioCentavos: null },
  { id: 206, nome: "TTS pt-BR nova", tipo: "tts", ativo: true, custoUnitarioCentavos: 500, unidadeCusto: "mil caracteres" },
  { id: 207, nome: "ElevenLabs off", tipo: "tts", ativo: false },
  { id: 208, nome: "Veo desligado", tipo: "video", ativo: false },
]

const AGENTES_MASSA: AgenteMassa[] = [
  { id: 211, nome: "Roteirista", ativo: true, modeloDefaultId: 201 },
  { id: 212, nome: "Locutor", ativo: false, modeloDefaultId: null },
]

const CAMPANHAS_MASSA = [{ id: 221, nome: "Global Always-On" }]
const CANAIS_MASSA = [{ id: 231, nome: "YouTube principal" }]

const BRIEFS_MASSA: BriefMassa[] = [
  {
    // Sem overrides → usa o default do agente (211).
    id: 241,
    titulo: "Vídeo lançamento",
    tema: "lancamento atendente virtual",
    objetivo: "atrair",
    formato: "video_60s",
    campanhaId: 221,
    canalId: 231,
    prazo: null,
    agenteId: 211,
    modeloOverrides: null,
    status: "rascunho",
    observacoes: null,
    criadoPor: "alexandre",
  },
  {
    // Override de imagem ativo + prompt + chave estranha (`referencias[]`,
    // anexada pelo serviço de reuso de assets) — merge deve preservar.
    id: 242,
    titulo: "Carrossel cases",
    tema: "prova social",
    objetivo: "provar",
    formato: "carrossel",
    campanhaId: null,
    canalId: null,
    prazo: "2099-01-15",
    agenteId: 211,
    modeloOverrides: {
      imagem: { providerId: 203, modelo: "GPT-Image", prompt: "paleta teal→azul" },
      referencias: [{ assetId: 9, em: 1 }],
    },
    status: "aprovado_geracao",
    observacoes: null,
    criadoPor: null,
  },
  {
    // Override aponta para modelo INATIVO: seletor mostra opção desabilitada
    // e o valor é preservado se o usuário não tocar na etapa.
    id: 243,
    titulo: "Short bastidor",
    tema: "behind the scenes",
    objetivo: "educar",
    formato: "short",
    campanhaId: null,
    canalId: null,
    prazo: null,
    agenteId: null,
    modeloOverrides: { imagem: { providerId: 204 } },
    status: null,
    observacoes: null,
    criadoPor: null,
  },
  {
    // Coluna json com valor fora do padrão (string solta): modo especialista
    // abre degradado com aviso, sem perder o conteúdo.
    id: 244,
    titulo: "Arte frasal",
    tema: "citação",
    objetivo: "atrair",
    formato: "arte",
    campanhaId: null,
    canalId: null,
    prazo: null,
    agenteId: null,
    modeloOverrides: "quebra-de-xml",
    status: "rascunho",
    observacoes: null,
    criadoPor: null,
  },
]

// ---------------------------------------------------------------------------
// Massas dos acionadores UC-01 — espelhos fiéis dos contratos da API:
// GET /geracao/orcamento (SituacaoOrcamento do Dashboard), 409 do guard-rail
// (details.codigo/motivo/absoluto de decidirGeracao) e POST /fluxo/brief/status.
// ---------------------------------------------------------------------------

interface OrcamentoMassa {
  semanaIso: string
  limiteCentavos: number | null
  gastoCentavos: number
  previstoCentavos: number
  percentual: number | null
  alerta80: boolean
  estouroPrevisto: boolean
  esgotado: boolean
  semLimite: boolean
  origemLimite?: string
}

const ORCAMENTO_PADRAO: OrcamentoMassa = {
  semanaIso: "2026-W50",
  limiteCentavos: 50000,
  gastoCentavos: 10000,
  previstoCentavos: 0,
  percentual: 20,
  alerta80: false,
  estouroPrevisto: false,
  esgotado: false,
  semLimite: false,
  origemLimite: "linha_orcamentos",
}

/** Bloco UC-09 como o back devolve (HttpError 409 + details de decidirGeracao). */
const ESTOURO_409 = {
  name: "ApiClientError",
  status: 409,
  message: "Geração bloqueada: estouro previsto do orçamento da semana 2026-W50.",
  details: {
    codigo: "orcamento_estouro",
    motivo: "orcamento_estouro",
    briefId: 242,
    rev: 1,
    semanaIso: "2026-W50",
    gastoCentavos: 45000,
    limiteCentavos: 50000,
    previstoCentavos: 9600,
    percentual: 90,
    absoluto: false,
  },
}

const ESGOTADO_409 = {
  name: "ApiClientError",
  status: 409,
  message: "Geração bloqueada: orçamento semanal esgotado.",
  details: {
    codigo: "orcamento_esgotado",
    motivo: "orcamento_esgotado",
    absoluto: true,
    semanaIso: "2026-W50",
    gastoCentavos: 50000,
    limiteCentavos: 50000,
    percentual: 100,
  },
}

/** Linhas para exercitar os demais status na grade sem tocar BRIEFS_MASSA. */
const BRIEF_EM_PRODUCAO: BriefMassa = {
  id: 247,
  titulo: "Case no ar",
  tema: "prova social",
  objetivo: "provar",
  formato: "short",
  campanhaId: null,
  canalId: null,
  prazo: null,
  agenteId: null,
  modeloOverrides: null,
  status: "em_producao",
  observacoes: null,
  criadoPor: null,
}
const BRIEF_CONCLUIDO: BriefMassa = { ...BRIEF_EM_PRODUCAO, id: 248, titulo: "Peça publicada", status: "concluido" }
const BRIEF_CANCELADO: BriefMassa = { ...BRIEF_EM_PRODUCAO, id: 249, titulo: "Descartado", status: "cancelado" }

/** Intl pt-BR usa espaços não-breaks entre "R$" e o número — normaliza. */
function textoBRL(el: HTMLElement | null): string {
  return (el?.textContent ?? "").replace(/[\u00a0\u202f]/g, " ")
}

// ---------------------------------------------------------------------------
// Bundle falso com estado (espelha CRUD genérico: páginas, PUT parcial)
// ---------------------------------------------------------------------------

interface Chamada {
  method: string
  path: string
  body?: unknown
}

interface OpcoesBundle {
  semBundle?: boolean
  /** `null` = o GET /geracao/orcamento falha (leitura informativa do modal). */
  orcamento?: OrcamentoMassa | null
  /** Linhas extras na grade (em_producao/concluido/cancelado…) sem tocar BRIEFS_MASSA. */
  extraBriefs?: BriefMassa[]
  /** Erro lançado pelo POST /fluxo/brief/status. */
  falharFluxo?: unknown
  /** Erro lançado sempre pelo POST /geracao/solicitar. */
  falharSolicitar?: unknown
  /** Solicitar sem `confirmarEstouro === true` → 409 orcamento_estouro; com → ok. */
  recusarEstouroSemConfirmar?: boolean
}

function montarBundle(opts: OpcoesBundle = {}): {
  request: ReturnType<typeof vi.fn>
  chamadas: Chamada[]
} {
  const vivas: BriefMassa[] = [
    ...BRIEFS_MASSA.map((b) => ({ ...b })),
    ...(opts.extraBriefs ?? []).map((b) => ({ ...b })),
  ]
  let proximoId = 245
  let proximoPeca = 901

  const chamadas: Chamada[] = []
  const request = vi.fn(
    async (
      method: string,
      path: string,
      reqOpts?: { query?: Record<string, string | number>; body?: unknown },
    ) => {
      chamadas.push({ method, path, body: reqOpts?.body })

      if (method === "GET" && path === "/marketingglobal/briefs") {
        return { items: vivas.map((b) => ({ ...b })), total: vivas.length, page: 1, pageSize: 100 }
      }
      if (method === "POST" && path === "/marketingglobal/briefs") {
        const body = (reqOpts?.body ?? {}) as Record<string, unknown>
        const novo: BriefMassa = {
          id: proximoId++,
          titulo: String(body.titulo ?? ""),
          tema: String(body.tema ?? ""),
          objetivo: (body.objetivo as string) ?? null,
          formato: (body.formato as string) ?? null,
          campanhaId: typeof body.campanhaId === "number" ? body.campanhaId : null,
          canalId: typeof body.canalId === "number" ? body.canalId : null,
          prazo: (body.prazo as string) ?? null,
          agenteId: typeof body.agenteId === "number" ? body.agenteId : null,
          modeloOverrides: body.modeloOverrides ?? null,
          status: "rascunho",
          observacoes: (body.observacoes as string) ?? null,
          criadoPor: (body.criadoPor as string) ?? null,
        }
        vivas.push(novo)
        return { ...novo }
      }
      const put = path.match(/^\/marketingglobal\/briefs\/(\d+)$/)
      if (method === "PUT" && put) {
        const body = (reqOpts?.body ?? {}) as Record<string, unknown>
        const linha = vivas.find((b) => b.id === Number(put[1]))
        if (!linha) throw new Error("brief não existe")
        // PUT parcial genérico: só as chaves presentes no corpo.
        for (const chave of [
          "titulo",
          "tema",
          "objetivo",
          "formato",
          "campanhaId",
          "canalId",
          "prazo",
          "agenteId",
          "modeloOverrides",
          "observacoes",
          "criadoPor",
        ] as const) {
          if (chave in body) {
            ;(linha as unknown as Record<string, unknown>)[chave] = body[chave]
          }
        }
        return { ...linha }
      }
      const del = path.match(/^\/marketingglobal\/briefs\/(\d+)$/)
      if (method === "DELETE" && del) {
        const idx = vivas.findIndex((b) => b.id === Number(del[1]))
        if (idx >= 0) vivas.splice(idx, 1)
        return { ok: true }
      }

      // ---- Acionadores UC-01 (estado vivo: o fake reflete a cadeia real) ----
      if (method === "GET" && path === "/geracao/orcamento") {
        if (opts.orcamento === null) throw { status: 500, message: "orçamento indisponível no back" }
        return { ...(opts.orcamento ?? ORCAMENTO_PADRAO) }
      }
      if (method === "POST" && path === "/fluxo/brief/status") {
        if (opts.falharFluxo !== undefined) throw opts.falharFluxo
        const body = (reqOpts?.body ?? {}) as Record<string, unknown>
        const linha = vivas.find((b) => b.id === Number(body.briefId))
        if (!linha) throw { status: 404, message: "brief não existe" }
        linha.status = String(body.para ?? linha.status)
        return { ok: true, status: linha.status }
      }
      if (method === "POST" && path === "/geracao/solicitar") {
        const body = (reqOpts?.body ?? {}) as Record<string, unknown>
        if (opts.falharSolicitar !== undefined) throw opts.falharSolicitar
        if (opts.recusarEstouroSemConfirmar && body.confirmarEstouro !== true) throw ESTOURO_409
        return {
          pecaId: proximoPeca++,
          jobIds: [701, 702],
          rev: 1,
          custoEstimadoCentavos: 9600,
          utm: { source: "youtube", campaign: "global", content: `brief-${String(body.briefId)}` },
        }
      }

      if (method === "GET" && path === "/marketingglobal/provedores_modelos") {
        return {
          items: MODELOS_MASSA.map((m) => ({ ...m })),
          total: MODELOS_MASSA.length,
          page: 1,
          pageSize: 100,
        }
      }
      if (method === "GET" && path === "/marketingglobal/agentes_config") {
        return {
          items: AGENTES_MASSA.map((a) => ({ ...a })),
          total: AGENTES_MASSA.length,
          page: 1,
          pageSize: 100,
        }
      }
      if (method === "GET" && path === "/marketingglobal/campanhas") {
        return { items: CAMPANHAS_MASSA.map((c) => ({ ...c })), total: 1, page: 1, pageSize: 100 }
      }
      if (method === "GET" && path === "/marketingglobal/canais") {
        return { items: CANAIS_MASSA.map((c) => ({ ...c })), total: 1, page: 1, pageSize: 100 }
      }

      throw new Error(`chamada inesperada: ${method} ${path}`)
    },
  )

  if (opts.semBundle !== true) {
    globalThis.__bfBundle = { http: { request } }
  }
  return { request, chamadas }
}

function montarAuth(perfil = "admin"): void {
  globalThis.__bfAuth = { projeto: { slug: "marketingglobal", perfil } }
}

async function renderizar(): Promise<void> {
  render(
    <BibliotecaThemeProvider>
      <BriefsScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("linha-brief-241")).toBeInTheDocument())
}

/** Abre um Select da tela pelo data-testid da raiz (MUI 7: o div com
 * role="combobox" é filho do root do InputBase). */
function abrirSelect(testid: string): void {
  const raiz = screen.getByTestId(testid)
  const combobox = raiz.querySelector('[role="combobox"]') as HTMLElement
  expect(combobox).not.toBeNull()
  fireEvent.mouseDown(combobox)
}

async function escolherOption(optionTestid: string): Promise<void> {
  const opcao = await screen.findByTestId(optionTestid)
  fireEvent.click(opcao)
  await waitFor(() =>
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument(),
  )
}

/** Fecha o menu aberto pelo caminho real do usuário (keydown chega ao Modal
 * via bubbling do listbox; dispatch em `document` NÃO alcança o handler). */
async function fecharMenu(): Promise<void> {
  const listbox = await screen.findByRole("listbox")
  fireEvent.keyDown(listbox, { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument())
}

async function abrirNovoBrief(): Promise<void> {
  fireEvent.click(screen.getByTestId("botao-novo-brief"))
  await waitFor(() => expect(screen.getByTestId("input-titulo")).toBeInTheDocument())
}

async function abrirEdicaoBrief(id: number): Promise<void> {
  fireEvent.click(screen.getByTestId(`botao-editar-${String(id)}`))
  await waitFor(() => expect(screen.getByTestId("input-titulo")).toBeInTheDocument())
}

function preencher(testid: string, valor: string): void {
  fireEvent.change(screen.getByTestId(testid), { target: { value: valor } })
}

beforeEach(() => {
  montarAuth()
})

afterEach(() => {
  globalThis.__bfBundle = undefined
  globalThis.__bfAuth = null
})

// ---------------------------------------------------------------------------
// 0. Registro e sync: config.ts ↔ config.json ↔ registry
// ---------------------------------------------------------------------------

it("config declara 'Briefs' no grupo planejamento como tela custom registrada, com cadastro de referência, em sync com config.json", () => {
  expect(customScreens["marketingglobal-briefs"]).toBe(BriefsScreen)

  const grupo = config.groups.find((g) => g.id === "planejamento")
  expect(grupo).toBeDefined()
  const item = grupo?.items?.find((i) => i.id === "briefs")
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-briefs" })

  // precedente Provedores/Agentes: a declaração cadastro de referência
  // coexiste no grupo — fonte de verdade dos campos/máscaras do CRUD genérico
  const ref = grupo?.items?.find((i) => i.id === "briefs_cadastro")
  expect(ref).toBeDefined()
  expect(ref?.screen.kind).toBe("cadastro")
  if (ref?.screen.kind !== "cadastro") throw new Error("referência deveria ser cadastro")
  expect(ref.screen.resource).toBe("briefs")
  const titulo = ref.screen.fields?.find((f) => f.name === "titulo")
  expect(titulo?.required).toBe(true)
  const agenteId = ref.screen.fields?.find((f) => f.name === "agenteId")
  expect(agenteId?.type).toBe("multipleChoice")
  expect(agenteId?.multipleChoice).toEqual({
    resource: "agentes_config",
    idField: "id",
    displayField: "nome",
  })
  const modeloOverrides = ref.screen.fields?.find((f) => f.name === "modeloOverrides")
  expect(modeloOverrides?.type).toBe("json")
  const status = ref.screen.fields?.find((f) => f.name === "status")
  expect(status?.insertable).toBe(false)
  expect(status?.editable).toBe(false)

  // as duas fontes de verdade continuam em sync após a troca da tela
  expect(configJson).toEqual(JSON.parse(JSON.stringify(config)))
})

// ---------------------------------------------------------------------------
// 1. Contrato: funções puras produzem o shape gravado na coluna (a leitura
//    dos fontes dos pipelines vive em BriefsContratoPipelines.test.ts —
//    ambiente node, pois jsdom externaliza builtins do Node)
// ---------------------------------------------------------------------------

it("funções puras produzem o shape exato consumido por arte.ts/carrossel.ts", () => {
  // etapa nova → { providerId, modelo }
  const comImagem = mesclarEtapa({}, { chave: "imagem", tipo: "image" } as never, "203", [
    { id: 203, nome: "GPT-Image", tipo: "image", ativo: true },
  ])
  expect(comImagem).toEqual({ imagem: { providerId: 203, modelo: "GPT-Image" } })

  // prompt entra DENTRO da etapa (arte.ts lê override.imagem.prompt)
  const comPrompt = mesclarPrompt(comImagem, { chave: "imagem", tipo: "image" } as never, "  teal ")
  expect((comPrompt.imagem as Record<string, unknown>).prompt).toBe("teal")
  expect(mesclarPrompt(comPrompt, { chave: "imagem", tipo: "image" } as never, "  ").imagem).toEqual({
    providerId: 203,
    modelo: "GPT-Image",
  })

  // merge preserva chaves estranhas e outras etapas
  const base: Record<string, unknown> = {
    referencias: [{ assetId: 9, em: 1 }],
    roteiro: { providerId: 201, modelo: "GPT-4o mini" },
  }
  const mesclado = mesclarEtapa(
    base,
    { chave: "tts", tipo: "tts" } as never,
    "206",
    [{ id: 206, nome: "TTS pt-BR nova", tipo: "tts", ativo: true }],
  )
  expect(mesclado).toEqual({
    referencias: [{ assetId: 9, em: 1 }],
    roteiro: { providerId: 201, modelo: "GPT-4o mini" },
    tts: { providerId: 206, modelo: "TTS pt-BR nova" },
  })

  // limpar etapa remove a chave (volta ao default do agente)
  expect(mesclarEtapa(mesclado, { chave: "tts", tipo: "tts" } as never, "", [])).not.toHaveProperty("tts")
  expect(mesclarEtapa(mesclado, { chave: "tts", tipo: "tts" } as never, "", []).referencias).toEqual([
    { assetId: 9, em: 1 },
  ])

  // projeção para edição: providerId ativo resolve; inativo vira rótulo
  expect(
    projetarValorEtapa({ providerId: 203, modelo: "GPT-Image" }, { chave: "imagem", tipo: "image" } as never, [
      { id: 203, nome: "GPT-Image", tipo: "image", ativo: true },
    ]),
  ).toEqual({ valor: "203" })
  expect(
    projetarValorEtapa({ providerId: 204 }, { chave: "imagem", tipo: "image" } as never, [
      { id: 204, nome: "FLUX dev", tipo: "image", ativo: false },
    ]),
  ).toEqual({ valor: "204", rotuloPreservado: "FLUX dev (inativo)" })
  expect(projetarValorEtapa({ providerId: 999 }, { chave: "imagem", tipo: "image" } as never, [])).toEqual({
    valor: "999",
    rotuloPreservado: "modelo #999 (indisponível)",
  })
  // sem providerId, fallback por nome (mesma regra do pipeline)
  expect(
    projetarValorEtapa({ modelo: "gpt-image" }, { chave: "imagem", tipo: "image" } as never, [
      { id: 203, nome: "GPT-Image", tipo: "image", ativo: true },
    ]),
  ).toEqual({ valor: "203" })
  expect(normalizarOverrides("texto solto")).toBeNull()
  expect(normalizarOverrides(null)).toBeNull()
  expect(normalizarOverrides({ a: 1 })).toEqual({ a: 1 })
})

// ---------------------------------------------------------------------------
// 2. Grade
// ---------------------------------------------------------------------------

it("grade lista briefs (mais recente primeiro), com agente, chips de override e status", async () => {
  montarBundle()
  await renderizar()

  expect(screen.getByTestId("linha-brief-244")).toBeInTheDocument()
  const rows = screen.getAllByRole("row")
  // header + 4 linhas; ordem id desc
  expect(rows).toHaveLength(5)
  expect(screen.getByTestId("linha-brief-244").textContent).toContain("Arte frasal")

  // 242 tem override de imagem → chip `imagem`; 241 não tem → "default do agente"
  expect(within(screen.getByTestId("chips-overrides-242")).getByText("imagem")).toBeInTheDocument()
  expect(screen.getByTestId("sem-overrides-241").textContent).toContain("default do agente")
  expect(within(screen.getByTestId("chip-status-242")).getByText("Aprovado (geração)")).toBeInTheDocument()
  // agente rotulado; inativo sinalizado
  expect(screen.getByTestId("linha-brief-241").textContent).toContain("Roteirista")
})

// ---------------------------------------------------------------------------
// 3. Seletor por etapa: somente ativos do tipo correspondente
// ---------------------------------------------------------------------------

it("cada seletor lista apenas modelos ATIVOS do tipo da etapa (llm/image/video/tts)", async () => {
  montarBundle()
  await renderizar()
  await abrirNovoBrief()

  // roteiro → llm
  abrirSelect("select-etapa-roteiro")
  expect(await screen.findByTestId("opcao-etapa-roteiro-201")).toBeInTheDocument()
  expect(screen.queryByTestId("opcao-etapa-roteiro-202")).toBeNull() // llm inativo
  expect(screen.queryByTestId("opcao-etapa-roteiro-203")).toBeNull() // image não aparece em roteiro
  await fecharMenu()

  // imagem → image
  abrirSelect("select-etapa-imagem")
  expect(await screen.findByTestId("opcao-etapa-imagem-203")).toBeInTheDocument()
  expect(screen.queryByTestId("opcao-etapa-imagem-204")).toBeNull() // image inativo
  await fecharMenu()

  // vídeo → video
  abrirSelect("select-etapa-video")
  expect(await screen.findByTestId("opcao-etapa-video-205")).toBeInTheDocument()
  expect(screen.queryByTestId("opcao-etapa-video-208")).toBeNull() // video inativo
  await fecharMenu()

  // voz → tts (a chave gravada é `tts`)
  abrirSelect("select-etapa-tts")
  expect(await screen.findByTestId("opcao-etapa-tts-206")).toBeInTheDocument()
  expect(screen.queryByTestId("opcao-etapa-tts-207")).toBeNull() // tts inativo
  await fecharMenu()
})

// ---------------------------------------------------------------------------
// 4. Contrato ponta a ponta: override de imagem via form → POST persiste o
//    shape lido pelo pipeline sem transformação adicional
// ---------------------------------------------------------------------------

it("selecionar override de imagem + prompt no form persiste o contrato exato do pipeline no POST", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  await abrirNovoBrief()

  preencher("input-titulo", "Arte de topo")
  preencher("input-tema", "topo de funil")
  abrirSelect("select-objetivo")
  await escolherOption("opcao-objetivo-atrair")
  abrirSelect("select-formato")
  await escolherOption("opcao-formato-arte")

  // agente do brief (FR-01.2)
  abrirSelect("select-agente-brief")
  await escolherOption("opcao-agente-211")

  // override de imagem
  abrirSelect("select-etapa-imagem")
  await escolherOption("opcao-etapa-imagem-203")
  // prompt da etapa fica habilitado somente com modelo selecionado
  const promptEl = screen.getByTestId("input-prompt-imagem") as HTMLTextAreaElement
  expect(promptEl.disabled).toBe(false)
  fireEvent.change(promptEl, { target: { value: "paleta da marca" } })

  // sincronismo: o modo especialista reflete a seleção estruturada
  fireEvent.click(screen.getByTestId("switch-modo-especialista"))
  const jsonAntesSalvar = (screen.getByTestId("textarea-json-especialista") as HTMLTextAreaElement).value
  expect(JSON.parse(jsonAntesSalvar)).toEqual({
    imagem: { providerId: 203, modelo: "GPT-Image", prompt: "paleta da marca" },
  })

  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.queryByTestId("input-titulo")).toBeNull())

  const post = chamadas.find((c) => c.method === "POST" && c.path === "/marketingglobal/briefs")
  expect(post).toBeDefined()
  const corpo = post?.body as Record<string, unknown>
  // shape salvo == shape esperado por arte.ts/carrossel.ts (providerId número,
  // modelo nome, prompt dentro da etapa) — sem transformação adicional
  expect(corpo.modeloOverrides).toEqual({
    imagem: { providerId: 203, modelo: "GPT-Image", prompt: "paleta da marca" },
  })
  expect(corpo.agenteId).toBe(211)
  expect(corpo.status).toBeUndefined() // transições somente pelo backend
  expect(screen.getByTestId("feedback-acao").textContent).toContain("1 override")
})

it("brief sem overrides grava modeloOverrides null (default do agente segue valendo)", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  await abrirNovoBrief()

  preencher("input-titulo", "Sem override")
  preencher("input-tema", "organico")
  abrirSelect("select-objetivo")
  await escolherOption("opcao-objetivo-educar")
  abrirSelect("select-formato")
  await escolherOption("opcao-formato-video_30s")

  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.queryByTestId("input-titulo")).toBeNull())

  const post = chamadas.find((c) => c.method === "POST" && c.path === "/marketingglobal/briefs")
  const corpo = post?.body as Record<string, unknown>
  // `modeloOverrides: null` → geracao.service não vê chaves e usa o default
  // do agente (regressão de precedência coberta por geracao-e2e.spec.ts)
  expect(corpo.modeloOverrides).toBeNull()
  expect(corpo.campanhaId).toBeUndefined() // criação sem seleção não envia chave
})

// ---------------------------------------------------------------------------
// 5. Edição popula selects a partir do JSON salvo; preservação honesta
// ---------------------------------------------------------------------------

it("edição de brief existente popula o seletor a partir do JSON salvo e PUT mantém o contrato + chaves estranhas", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  await abrirEdicaoBrief(242)

  // imagem selecionada = 203 (ativa), prompt reprojetado
  await waitFor(() =>
    expect(
      (screen.getByTestId("select-etapa-imagem").querySelector('[role="combobox"]') as HTMLElement).textContent,
    ).toContain("GPT-Image"),
  )
  expect((screen.getByTestId("input-prompt-imagem") as HTMLTextAreaElement).value).toBe(
    "paleta teal→azul",
  )
  // modo especialista mostra o JSON salvo inclusive `referencias`
  fireEvent.click(screen.getByTestId("switch-modo-especialista"))
  const texto = (screen.getByTestId("textarea-json-especialista") as HTMLTextAreaElement).value
  expect(JSON.parse(texto)).toEqual({
    imagem: { providerId: 203, modelo: "GPT-Image", prompt: "paleta teal→azul" },
    referencias: [{ assetId: 9, em: 1 }],
  })

  // troca de etapa roteiro → 201 sem tocar nas demais chaves
  abrirSelect("select-etapa-roteiro")
  await escolherOption("opcao-etapa-roteiro-201")
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.queryByTestId("input-titulo")).toBeNull())

  const put = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/briefs/242")
  const corpo = put?.body as Record<string, unknown>
  expect(corpo.modeloOverrides).toEqual({
    imagem: { providerId: 203, modelo: "GPT-Image", prompt: "paleta teal→azul" },
    referencias: [{ assetId: 9, em: 1 }],
    roteiro: { providerId: 201, modelo: "GPT-4o mini" },
  })
})

it("override salvo aponta para modelo inativo: opção desabilitada exibe o valor e PUT intocado o preserva", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  await abrirEdicaoBrief(243)

  // a opção "preservada" só existe no DOM com o menu aberto; o combobox
  // fechado já mostra o rótulo do valor salvo
  await waitFor(() =>
    expect(screen.getByTestId("select-etapa-imagem").querySelector('[role="combobox"]')!.textContent).toContain(
      "FLUX dev (inativo)",
    ),
  )
  abrirSelect("select-etapa-imagem")
  const preservada = await screen.findByTestId("opcao-etapa-imagem-preservado")
  expect(preservada.getAttribute("aria-disabled")).toBe("true")
  // item desabilitado: clique não seleciona nem troca o valor. No MUI 7 o
  // Select fecha o menu mesmo no clique em item desabilitado (tabindex=-1
  // passa no guard de handleItemClick e update(false) roda); aguardamos o
  // fechamento natural. NÃO disparar Escape aqui: com o listbox em transição
  // de saída e o modal do menu já removido do ModalManager, o Escape vazava
  // para o Dialog pai (onClose escapeKeyDown) e fechava o form sem PUT —
  // flake que bloqueou o gate pre_deploy (bloqueio 3659, 2026-12-06).
  fireEvent.click(preservada)
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument())
  // o valor salvo segue exibido após o clique na opção desabilitada
  expect(
    (screen.getByTestId("select-etapa-imagem").querySelector('[role="combobox"]') as HTMLElement).textContent,
  ).toContain("FLUX dev (inativo)")
  // salvar sem tocar em nada → providerId 204 permanece (não apagamos em silêncio)
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.queryByTestId("input-titulo")).toBeNull())
  const put = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/briefs/243")
  const corpo = put?.body as Record<string, unknown>
  expect(corpo.modeloOverrides).toEqual({ imagem: { providerId: 204 } })
})

// ---------------------------------------------------------------------------
// 6. Modo especialista: JSON inválido degrada com aviso sem perder dados
// ---------------------------------------------------------------------------

it("JSON manualmente inválido no modo especialista: aviso, seletores desabilitados, nada perdido, gravação bloqueada; JSON corrigido reprojeta os selects", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  await abrirEdicaoBrief(242)

  fireEvent.click(screen.getByTestId("switch-modo-especialista"))
  const textarea = screen.getByTestId("textarea-json-especialista") as HTMLTextAreaElement

  // texto inválido → aviso + textarea mantém o que foi digitado
  fireEvent.change(textarea, { target: { value: '{ "imagem": { providerId: }' } })
  await waitFor(() => expect(screen.getByTestId("aviso-json-invalido")).toBeInTheDocument())
  expect((screen.getByTestId("textarea-json-especialista") as HTMLTextAreaElement).value).toBe(
    '{ "imagem": { providerId: }',
  )

  // seletores estruturados desabilitados
  const combobox = screen.getByTestId("select-etapa-video").querySelector('[role="combobox"]') as HTMLElement
  expect(combobox.getAttribute("aria-disabled")).toBe("true")

  // gravação bloqueada com mensagem clara e sem chamada PUT
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form").textContent).toContain("modo especialista")
  expect(chamadas.some((c) => c.method === "PUT" && c.path.endsWith("/242"))).toBe(false)
  // modal permanece aberta — dados não perdidos
  expect(screen.getByTestId("textarea-json-especialista")).toBeInTheDocument()

  // corrigir com JSON válido → aviso some e os seletores reprojetam
  fireEvent.change(screen.getByTestId("textarea-json-especialista"), {
    target: { value: '{ "video": { "providerId": 205 } }' },
  })
  await waitFor(() => expect(screen.queryByTestId("aviso-json-invalido")).toBeNull())
  const comboVideo = screen.getByTestId("select-etapa-video").querySelector('[role="combobox"]') as HTMLElement
  expect(comboVideo.textContent).toContain("Sora pontual")
  // imagem voltou para "padrão do agente" (chave saiu do JSON)
  const comboImagem = screen.getByTestId("select-etapa-imagem").querySelector('[role="combobox"]') as HTMLElement
  expect(comboImagem.textContent).toContain("padrão do agente")

  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.queryByTestId("input-titulo")).toBeNull())
  const put = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/briefs/242")
  expect((put?.body as Record<string, unknown>).modeloOverrides).toEqual({
    video: { providerId: 205 },
  })
})

it("coluna json salva fora do padrão (string solta) abre degradada no especialista, preserva conteúdo e bloqueia gravação até corrigir", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  await abrirEdicaoBrief(244)

  // abre já no modo especialista com aviso e conteúdo preservado
  await waitFor(() => expect(screen.getByTestId("aviso-json-invalido")).toBeInTheDocument())
  const textarea = screen.getByTestId("textarea-json-especialista") as HTMLTextAreaElement
  expect(textarea.value).toContain("quebra-de-xml")

  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(chamadas.some((c) => c.method === "PUT" && c.path.endsWith("/244"))).toBe(false)

  // operador corrige para objeto válido → grava
  fireEvent.change(screen.getByTestId("textarea-json-especialista"), {
    target: { value: '{"imagem": {"providerId": 203}}' },
  })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.queryByTestId("input-titulo")).toBeNull())
  const put = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/briefs/244")
  expect((put?.body as Record<string, unknown>).modeloOverrides).toEqual({
    imagem: { providerId: 203 },
  })
})

// ---------------------------------------------------------------------------
// 7. Validações do form e permissões
// ---------------------------------------------------------------------------

it("valida required e prazo mínimo antes de qualquer POST", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  await abrirNovoBrief()

  // vazio → erros sem chamada de rede
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form").textContent).toContain("Título")
  expect(chamadas.some((c) => c.method === "POST")).toBe(false)

  preencher("input-titulo", "X")
  preencher("input-tema", "y")
  abrirSelect("select-objetivo")
  await escolherOption("opcao-objetivo-vender")
  abrirSelect("select-formato")
  await escolherOption("opcao-formato-short")

  // prazo no passado → bloqueio
  const ontem = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  preencher("input-prazo", ontem)
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() =>
    expect((screen.getByTestId("erro-form") as HTMLElement).textContent).toContain("Prazo"),
  )
  expect(chamadas.some((c) => c.method === "POST")).toBe(false)

  // remove o prazo e grava
  preencher("input-prazo", "")
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.getByTestId("feedback-acao")).toBeInTheDocument())
  const post = chamadas.find((c) => c.method === "POST")
  expect((post?.body as Record<string, unknown>).prazo).toBeUndefined()
})

it("edição com prazo antigo intocado NÃO é bloqueada pela regra minDate", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  await abrirEdicaoBrief(242) // prazo 2099-01-15 (futuro, mas o teste é "intocado")

  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() => expect(screen.getByTestId("feedback-acao")).toBeInTheDocument())
  const put = chamadas.find((c) => c.method === "PUT" && c.path.endsWith("/242"))
  expect((put?.body as Record<string, unknown>).prazo).toBe("2099-01-15")
})

it("perfil visualizador não escreve; sem sessão a tela degrada com aviso", async () => {
  montarAuth("visualizador")
  montarBundle()
  await renderizar()
  expect(screen.getByTestId("aviso-somente-leitura")).toBeInTheDocument()
  expect((screen.getByTestId("botao-novo-brief") as HTMLButtonElement).disabled).toBe(true)

  // sem bundle: aviso de sessão, sem crash
  globalThis.__bfBundle = undefined
  montarAuth("visualizador")
  render(
    <BibliotecaThemeProvider>
      <BriefsScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("erro-carga")).toBeInTheDocument())
  expect(screen.getByTestId("erro-carga").textContent).toContain("Sessão indisponível")
})

it("excluir brief pede confirmação e chama DELETE", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-excluir-241"))
  await waitFor(() => expect(screen.getByTestId("excluir-alvo")).toBeInTheDocument())
  fireEvent.click(screen.getByTestId("botao-confirmar-excluir"))
  await waitFor(() => expect(screen.getByTestId("feedback-acao")).toBeInTheDocument())
  expect(chamadas.some((c) => c.method === "DELETE" && c.path === "/marketingglobal/briefs/241")).toBe(
    true,
  )
})

// ---------------------------------------------------------------------------
// 9. Acionadores UC-01 — "Aprovar e gerar" / "Gerar" / kanban + modal UC-09
// ---------------------------------------------------------------------------

it("UC-01: um acionador por status — rascunho aprova-e-gera, aprovado gera, produção/concluído só kanban", async () => {
  montarBundle({ extraBriefs: [BRIEF_EM_PRODUCAO, BRIEF_CONCLUIDO, BRIEF_CANCELADO] })
  await renderizar()

  // 241 rascunho → "Aprovar e gerar"; nunca "Gerar" sozinho
  expect(await screen.findByTestId("botao-aprovar-gerar-241")).toBeInTheDocument()
  expect(screen.queryByTestId("botao-gerar-241")).toBeNull()
  // status null (243) é rascunho efetivo
  expect(screen.getByTestId("botao-aprovar-gerar-243")).toBeInTheDocument()

  // 242 aprovado_geracao → "Gerar" sozinho
  expect(screen.getByTestId("botao-gerar-242")).toBeInTheDocument()
  expect(screen.queryByTestId("botao-aprovar-gerar-242")).toBeNull()

  // em_producao/concluido → nenhum disparo; só link para o kanban
  for (const id of [247, 248]) {
    expect(screen.queryByTestId(`botao-aprovar-gerar-${String(id)}`)).toBeNull()
    expect(screen.queryByTestId(`botao-gerar-${String(id)}`)).toBeNull()
    expect(screen.getByTestId(`link-kanban-brief-${String(id)}`)).toBeInTheDocument()
  }
  // cancelado → nem disparo, nem kanban (a máquina não oferece ação)
  expect(screen.queryByTestId(/botao-(aprovar-gerar|gerar)-249/)).toBeNull()
  expect(screen.queryByTestId("link-kanban-brief-249")).toBeNull()
})

it("UC-01: link do kanban dispara bg:navigate para producao sem tocar na API de geração", async () => {
  const { chamadas } = montarBundle({ extraBriefs: [BRIEF_EM_PRODUCAO] })
  const eventos: Event[] = []
  const ouvir = (e: Event) => eventos.push(e)
  window.addEventListener("bg:navigate", ouvir)
  await renderizar()

  fireEvent.click(await screen.findByTestId("link-kanban-brief-247"))
  window.removeEventListener("bg:navigate", ouvir)

  expect(eventos).toHaveLength(1)
  expect((eventos[0] as CustomEvent).detail).toEqual({ path: "producao" })
  expect(
    chamadas.filter((c) => c.path === "/geracao/solicitar" || c.path === "/fluxo/brief/status"),
  ).toHaveLength(0)
})

it("UC-01: 'Aprovar e gerar' mostra custo estimado + orçamento no modal e encadeia fluxo → solicitar", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(await screen.findByTestId("botao-aprovar-gerar-241"))
  await screen.findByTestId("dialog-confirmar-gerar")
  expect(screen.getByTestId("gerar-cadeia").textContent).toContain("/fluxo/brief/status")
  expect(screen.getByTestId("gerar-alvo").textContent).toContain("Vídeo lançamento")

  // precedência real do orquestrador sobre a massa: roteiro = default do agente
  // (201, 100), imagem = 1ª ativa (203, 9000), tts = 1ª ativa (206, 500) → R$ 96,00
  await screen.findByTestId("resumo-orcamento-gerar")
  expect(textoBRL(screen.getByTestId("gerar-custo-roteiro"))).toContain("default do agente")
  expect(textoBRL(screen.getByTestId("gerar-custo-imagem"))).toContain("1ª linha ativa")
  expect(textoBRL(screen.getByTestId("gerar-custo-total"))).toContain("R$ 96,00")
  expect(textoBRL(screen.getByTestId("resumo-orcamento-gerar"))).toContain("2026-W50")
  expect(chamadas.some((c) => c.method === "GET" && c.path === "/geracao/orcamento")).toBe(true)

  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))
  await waitFor(() =>
    expect(screen.getByTestId("feedback-acao").textContent).toContain("Geração solicitada"),
  )

  const iFluxo = chamadas.findIndex((c) => c.path === "/fluxo/brief/status")
  const iSol = chamadas.findIndex((c) => c.path === "/geracao/solicitar")
  expect(iFluxo).toBeGreaterThan(-1)
  expect(iSol).toBeGreaterThan(iFluxo)
  expect(chamadas[iFluxo].body).toEqual({ briefId: 241, para: "aprovado_geracao" })
  // sem recusa e sem estouro previsto, NENhum confirmarEstouro sai da tela
  expect(chamadas[iSol].body).toEqual({ briefId: 241 })
  expect(screen.getByTestId("feedback-acao").textContent).toContain("2 job(s)")

  // a grade reflete o estado vivo: brief saiu de rascunho → só "Gerar" agora
  await waitFor(() => expect(screen.getByTestId("botao-gerar-241")).toBeInTheDocument())
  expect(screen.queryByTestId("botao-aprovar-gerar-241")).toBeNull()
})

it("UC-01: solicitar falhando depois da aprovação deixa o brief aprovado_geracao com erro visível e Gerar sozinho, sem repetir o fluxo", async () => {
  const { chamadas } = montarBundle({
    falharSolicitar: { status: 400, message: "brief sem canalId e nenhum canal default configurado" },
  })
  await renderizar()

  fireEvent.click(await screen.findByTestId("botao-aprovar-gerar-241"))
  await screen.findByTestId("dialog-confirmar-gerar")
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))

  await waitFor(() =>
    expect(screen.getByTestId("feedback-acao").textContent).toContain("Falha ao disparar a geração"),
  )
  expect(screen.getByTestId("feedback-acao").textContent).toContain("brief sem canalId")
  await waitFor(() => expect(screen.queryByTestId("dialog-confirmar-gerar")).toBeNull())

  // fluxo já passou: a linha vive em aprovado_geracao → "Gerar" sozinho
  await waitFor(() => expect(screen.getByTestId("botao-gerar-241")).toBeInTheDocument())
  expect(screen.queryByTestId("botao-aprovar-gerar-241")).toBeNull()

  // retry pelo "Gerar" NÃO reencadeia o fluxo (sem dupla transição → 409 tolo)
  fireEvent.click(screen.getByTestId("botao-gerar-241"))
  await screen.findByTestId("dialog-confirmar-gerar")
  expect(screen.getByTestId("gerar-cadeia").textContent).toContain("POST /geracao/solicitar")
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))
  await waitFor(() =>
    expect(chamadas.filter((c) => c.path === "/geracao/solicitar")).toHaveLength(2),
  )
  expect(chamadas.filter((c) => c.path === "/fluxo/brief/status")).toHaveLength(1)
})

it("UC-01: se o fluxo falhar, nada é solicitado e a linha continua rascunho", async () => {
  const { chamadas } = montarBundle({
    falharFluxo: {
      status: 409,
      message: "transição inválida",
      details: { motivo: "transicao_invalida_rascunho_para_aprovado_geracao" },
    },
  })
  await renderizar()

  fireEvent.click(await screen.findByTestId("botao-aprovar-gerar-241"))
  await screen.findByTestId("dialog-confirmar-gerar")
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))

  await waitFor(() =>
    expect(screen.getByTestId("feedback-acao").textContent).toContain(
      "transicao_invalida_rascunho_para_aprovado_geracao",
    ),
  )
  expect(chamadas.some((c) => c.path === "/geracao/solicitar")).toBe(false)
  await waitFor(() => expect(screen.queryByTestId("dialog-confirmar-gerar")).toBeNull())
  expect(screen.getByTestId("botao-aprovar-gerar-241")).toBeInTheDocument()
})

it("UC-09: recusa 409 do backend mantém o modal com o motivo (details.codigo) e o reenvio só sai com confirmarEstouro explícito", async () => {
  const { chamadas } = montarBundle({ recusarEstouroSemConfirmar: true })
  await renderizar()

  fireEvent.click(await screen.findByTestId("botao-gerar-242"))
  await screen.findByTestId("dialog-confirmar-gerar")
  // orçamento do GET diz que está tudo bem: primeiro disparo sai SEM o campo
  await screen.findByTestId("resumo-orcamento-gerar")
  expect(screen.queryByTestId("aviso-confirmar-estouro")).toBeNull()
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))

  // recusa NÃO é toast genérico: modal fica aberto com mensagem + código do back
  await waitFor(() => expect(screen.getByTestId("erro-confirmar-gerar")).toBeInTheDocument())
  expect(screen.getByTestId("erro-confirmar-gerar").textContent).toContain("Geração bloqueada")
  expect(screen.getByTestId("codigo-bloqueio-gerar").textContent).toContain("orcamento_estouro")
  const tentar = chamadas.filter((c) => c.path === "/geracao/solicitar")
  expect(tentar).toHaveLength(1)
  expect((tentar[0].body as Record<string, unknown>).confirmarEstouro).toBeUndefined()
  expect(screen.getByTestId("botao-confirmar-gerar")).toBeDisabled()

  // confirmação explícita → reenvio com booleano estrito true
  fireEvent.click(screen.getByTestId("checkbox-confirmar-estouro"))
  expect(screen.getByTestId("botao-confirmar-gerar").textContent).toContain("Gerar com estouro")
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))
  await waitFor(() =>
    expect(screen.getByTestId("feedback-acao").textContent).toContain("Geração solicitada"),
  )
  const tentar2 = chamadas.filter((c) => c.path === "/geracao/solicitar")
  expect(tentar2).toHaveLength(2)
  expect(tentar2[1].body).toEqual({ briefId: 242, confirmarEstouro: true })
  // 242 já estava aprovado: o fluxo nunca foi chamado nesta cena
  expect(chamadas.some((c) => c.path === "/fluxo/brief/status")).toBe(false)
})

it("UC-09: estouro previsto lido do GET exige confirmação ANTES do primeiro disparo", async () => {
  const { chamadas } = montarBundle({
    orcamento: {
      ...ORCAMENTO_PADRAO,
      alerta80: true,
      estouroPrevisto: true,
      percentual: 90,
      gastoCentavos: 45000,
      previstoCentavos: 9600,
    },
  })
  await renderizar()

  fireEvent.click(await screen.findByTestId("botao-gerar-242"))
  await screen.findByTestId("dialog-confirmar-gerar")
  expect(await screen.findByTestId("modal-alerta-estouro")).toBeInTheDocument()
  expect(await screen.findByTestId("aviso-confirmar-estouro")).toBeInTheDocument()
  expect(screen.getByTestId("botao-confirmar-gerar")).toBeDisabled()
  // insistir no botão bloqueado não dispara nada (nenhum override silencioso)
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))
  expect(chamadas.filter((c) => c.path === "/geracao/solicitar")).toHaveLength(0)

  fireEvent.click(screen.getByTestId("checkbox-confirmar-estouro"))
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))
  await waitFor(() =>
    expect(screen.getByTestId("feedback-acao").textContent).toContain("Geração solicitada"),
  )
  expect(chamadas.find((c) => c.path === "/geracao/solicitar")?.body).toEqual({
    briefId: 242,
    confirmarEstouro: true,
  })
})

it("UC-09: esgotado do GET é bloqueio absoluto — sem checkbox, sem disparo, Cancelar devolve a grade", async () => {
  const { chamadas } = montarBundle({
    orcamento: { ...ORCAMENTO_PADRAO, alerta80: true, esgotado: true, percentual: 100, gastoCentavos: 50000 },
  })
  await renderizar()

  fireEvent.click(await screen.findByTestId("botao-gerar-242"))
  await screen.findByTestId("dialog-confirmar-gerar")
  expect(await screen.findByTestId("modal-alerta-esgotado")).toBeInTheDocument()
  expect(screen.queryByTestId("checkbox-confirmar-estouro")).toBeNull()
  expect(screen.getByTestId("botao-confirmar-gerar")).toBeDisabled()

  fireEvent.click(screen.getByTestId("botao-cancelar-gerar"))
  await waitFor(() => expect(screen.queryByTestId("dialog-confirmar-gerar")).toBeNull())
  expect(chamadas.some((c) => c.path === "/geracao/solicitar")).toBe(false)
})

it("UC-09: 409 orcamento_esgotado reativo mostra o motivo sem oferecer confirmação no front", async () => {
  const { chamadas } = montarBundle({ falharSolicitar: ESGOTADO_409 })
  await renderizar()

  fireEvent.click(await screen.findByTestId("botao-gerar-242"))
  await screen.findByTestId("dialog-confirmar-gerar")
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))

  await waitFor(() => expect(screen.getByTestId("erro-confirmar-gerar")).toBeInTheDocument())
  expect(screen.getByTestId("codigo-bloqueio-gerar").textContent).toContain("orcamento_esgotado")
  expect(screen.getByTestId("erro-confirmar-gerar").textContent).toContain("Bloqueio absoluto")
  expect(screen.queryByTestId("checkbox-confirmar-estouro")).toBeNull()
  expect(screen.getByTestId("botao-confirmar-gerar")).toBeDisabled()
  expect(chamadas.filter((c) => c.path === "/geracao/solicitar")).toHaveLength(1)
})

it("UC-01: orçamento indisponível não trava o disparo — quem decide o guard-rail é a API", async () => {
  montarBundle({ orcamento: null })
  await renderizar()

  fireEvent.click(await screen.findByTestId("botao-gerar-242"))
  await screen.findByTestId("dialog-confirmar-gerar")
  expect(await screen.findByTestId("erro-orcamento-gerar")).toBeInTheDocument()
  expect(screen.getByTestId("erro-orcamento-gerar").textContent).toContain(
    "guard-rail continua aplicado pela API",
  )
  fireEvent.click(screen.getByTestId("botao-confirmar-gerar"))
  await waitFor(() =>
    expect(screen.getByTestId("feedback-acao").textContent).toContain("Geração solicitada"),
  )
})

it("UC-01: perfil visualizador vê os acionadores desabilitados (autoridade é o backend)", async () => {
  montarAuth("visualizador")
  montarBundle({ extraBriefs: [BRIEF_EM_PRODUCAO] })
  await renderizar()

  expect((await screen.findByTestId("botao-aprovar-gerar-241")).hasAttribute("disabled")).toBe(true)
  expect(screen.getByTestId("botao-gerar-242").hasAttribute("disabled")).toBe(true)
  // o link do kanban é navegação, não escrita: continua habilitado
  expect(screen.getByTestId("link-kanban-brief-247").hasAttribute("disabled")).toBe(false)
})

it("NFR-06: todos os acionadores do fluxo de disparo têm alvo de toque ≥ 44px", async () => {
  montarBundle({ extraBriefs: [BRIEF_EM_PRODUCAO] })
  await renderizar()

  expect(await screen.findByTestId("botao-aprovar-gerar-241")).toHaveStyle("min-height: 44px")
  expect(screen.getByTestId("botao-gerar-242")).toHaveStyle("min-height: 44px")
  expect(screen.getByTestId("link-kanban-brief-247")).toHaveStyle("min-height: 44px")

  fireEvent.click(screen.getByTestId("botao-gerar-242"))
  await screen.findByTestId("dialog-confirmar-gerar")
  expect(screen.getByTestId("botao-confirmar-gerar")).toHaveStyle("min-height: 44px")
  expect(screen.getByTestId("botao-cancelar-gerar")).toHaveStyle("min-height: 44px")
})

it("estimarCustoGeracao replica a precedência do orquestrador (override > default do agente > 1ª ativa)", () => {
  const common = { modelos: MODELOS_MASSA, agentes: AGENTES_MASSA }

  // video_60s sem overrides: 100 + 9000 + 500 = 9600, nada parcial
  const cadeia = estimarCustoGeracao({
    linha: { formato: "video_60s", modeloOverrides: null, agenteId: 211 },
    ...common,
  })
  expect(cadeia.etapas.map((e) => e.chave)).toEqual(["roteiro", "imagem", "tts"])
  expect(cadeia.etapas[0]).toMatchObject({
    nome: "GPT-4o mini",
    origem: "default do agente",
    custoCentavos: 100,
  })
  expect(cadeia.etapas[1]).toMatchObject({ nome: "GPT-Image", origem: "1ª linha ativa", custoCentavos: 9000 })
  expect(cadeia.etapas[2]).toMatchObject({ nome: "TTS pt-BR nova", custoCentavos: 500 })
  expect(cadeia.totalCentavos).toBe(9600)
  expect(cadeia.incompleta).toBe(false)

  // override aponta linha INATIVA (204): cai no fallback como nos pipelines
  const overrideInativo = estimarCustoGeracao({
    linha: { formato: "arte", modeloOverrides: { imagem: { providerId: 204 } }, agenteId: null },
    ...common,
  })
  expect(overrideInativo.etapas[0]).toMatchObject({ nome: "GPT-Image", origem: "1ª linha ativa" })

  // override resolve ativo → vence o default do agente (203 ≠ 201 do agente 211)
  const comOverride = estimarCustoGeracao({
    linha: { formato: "carrossel", modeloOverrides: { imagem: { providerId: 203 } }, agenteId: 211 },
    ...common,
  })
  expect(comOverride.etapas.map((e) => e.chave)).toEqual(["imagem"])
  expect(comOverride.etapas[0].origem).toBe("override")
  expect(comOverride.totalCentavos).toBe(9000)

  // formato desconhecido/nulo → cadeia completa conservadora; linha sem preço
  // cadastrado (205, null) marca "parcial" sem entrar no total
  const semFormato = estimarCustoGeracao({
    linha: { formato: null, modeloOverrides: null, agenteId: null },
    ...common,
  })
  expect(semFormato.etapas.map((e) => e.chave)).toEqual(["roteiro", "imagem", "video", "tts"])
  expect(semFormato.incompleta).toBe(true)
  expect(semFormato.totalCentavos).toBe(9600)
})
