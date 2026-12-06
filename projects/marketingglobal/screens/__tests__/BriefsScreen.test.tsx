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
 * 8. config.ts ↔ config.json ↔ registry em sync após a troca da tela.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import BriefsScreen, {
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
}

interface AgenteMassa {
  id: number
  nome: string
  ativo: boolean | null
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
  { id: 201, nome: "GPT-4o mini", tipo: "llm", ativo: true },
  { id: 202, nome: "GPT-3.5 legacy", tipo: "llm", ativo: false },
  { id: 203, nome: "GPT-Image", tipo: "image", ativo: true },
  { id: 204, nome: "FLUX dev", tipo: "image", ativo: false },
  { id: 205, nome: "Sora pontual", tipo: "video", ativo: true },
  { id: 206, nome: "TTS pt-BR nova", tipo: "tts", ativo: true },
  { id: 207, nome: "ElevenLabs off", tipo: "tts", ativo: false },
  { id: 208, nome: "Veo desligado", tipo: "video", ativo: false },
]

const AGENTES_MASSA: AgenteMassa[] = [
  { id: 211, nome: "Roteirista", ativo: true },
  { id: 212, nome: "Locutor", ativo: false },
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
// Bundle falso com estado (espelha CRUD genérico: páginas, PUT parcial)
// ---------------------------------------------------------------------------

interface Chamada {
  method: string
  path: string
  body?: unknown
}

function montarBundle(opts: { semBundle?: boolean } = {}): {
  request: ReturnType<typeof vi.fn>
  chamadas: Chamada[]
} {
  const vivas: BriefMassa[] = BRIEFS_MASSA.map((b) => ({ ...b }))
  let proximoId = 245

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
