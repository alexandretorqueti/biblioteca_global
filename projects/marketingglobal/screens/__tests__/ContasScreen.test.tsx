// @vitest-environment jsdom
/**
 * Testes da ContasScreen (macro #11, subtarefa 5) — contas sobre o cofre.
 *
 * Padrão de mock dos testes de tela do monorepo (Aprovacao/Producao/Agenda):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path.
 *
 * Cobertura dos critérios de aceite:
 * - config.ts ↔ config.json ↔ registry: item 'Contas' no grupo `publicacao`
 *   como tela custom registrada; `/canais` permanece cadastro com vínculo
 *   conta↔canal via multipleChoice (displayField label) e columnLabels;
 * - lista multi-conta por tipo (duas YouTube coexistem) com badge de
 *   statusCredencial + verificadoEm formatado; `credencialRef` só vira
 *   "no cofre" — ponteiro e segredo jamais aparecem no DOM;
 * - contas youtube: botão "Conectar com Google" abre um modal INFORMATIVO
 *   (passo-a-passo em pt-BR sobre a tela do Google + escolha da conta; SEM
 *   campo nem caminho de credencial manual para YouTube) →
 *   GET /contas/:id/youtube/authorize → window.location.assign(url)
 *   (redirect de página — sem pop-up, mobile-first); o segredo sai UMA única vez e some
 *   do DOM, do estado e de qualquer storage após a resposta (inclusive no
 *   erro);
 * - retorno OAuth (?oauth=done): banner + refetch + teste de conexão
 *   automático; cartão mostra "Conectada (upload + analytics)", canal
 *   vinculado (título/avatar) e quota restante vindos do diagnóstico;
 * - Testar conexão: resultado DETALHADO (canal, quota restante, aviso;
 *   expirada/erro trazem o motivo estático);
 * - Desconectar: ponteiro removido, badge volta a "Desconectada" e as ações
 *   que exigem credencial desabilitam;
 * - ações habilitadas/desabilitadas por status; não-admin em modo leitura;
 * - expirada/erro mostram aviso de reconectar (um clique reabre o fluxo);
 * - Nova conta: POST do CRUD genérico só com label/canalTipo/scopes.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import ContasScreen from "../ContasScreen"
import { customScreens } from "../registry"
import { config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__contasBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__contasAuth ?? null,
}))

declare global {
  var __contasBundle: unknown
  var __contasAuth: { projeto: { slug: string; perfil: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD genérico — espelho do schema.ts/contas)
// ---------------------------------------------------------------------------

interface ContaMassa {
  id: number
  canalTipo: string
  label: string
  scopes: string | null
  statusCredencial: string | null
  verificadoEm: string | null
  credencialRef: string | null
}

/** Valor do segredo no teste — NUNCA pode aparecer no DOM/storage. */
const CANARY = "SEGredo-CANARIO-42-inalteravel"
/** Ponteiros do cofre nas massas — também não podem ser renderizados. */
const MARCA_DO_PONTEIRO = "REF-CANARIA-cofre"

const CONTAS_MASSA: ContaMassa[] = [
  { id: 11, canalTipo: "youtube", label: "Canal principal", scopes: "youtube.upload", statusCredencial: "conectada", verificadoEm: "2026-12-01T10:00:00.000Z", credencialRef: `${MARCA_DO_PONTEIRO}-11` },
  // segunda conta YouTube: multi-conta por tipo precisa coexistir na lista
  { id: 12, canalTipo: "youtube", label: "Canal secundário", scopes: null, statusCredencial: "desconectada", verificadoEm: null, credencialRef: null },
  { id: 13, canalTipo: "instagram", label: "Reels da casa", scopes: null, statusCredencial: "expirada", verificadoEm: "2026-11-30T18:30:00.000Z", credencialRef: `${MARCA_DO_PONTEIRO}-13` },
  // conta instagram desconectada — alvo do teste da via secundária de credencial
  { id: 16, canalTipo: "instagram", label: "Instagram novo", scopes: null, statusCredencial: "desconectada", verificadoEm: null, credencialRef: null },
  { id: 14, canalTipo: "tiktok", label: "Tik main", scopes: null, statusCredencial: "erro", verificadoEm: "2026-11-29T09:00:00.000Z", credencialRef: `${MARCA_DO_PONTEIRO}-14` },
  { id: 15, canalTipo: "linkedin", label: "Sem credencial", scopes: null, statusCredencial: null, verificadoEm: null, credencialRef: null },
]

const VERIFICADO_POS_CONECTAR = "2026-12-05T14:00:00.000Z"
const VERIFICADO_POS_TESTE = "2026-12-05T16:00:00.000Z"
const VERIFICADO_POS_DESCONECTAR = "2026-12-05T17:00:00.000Z"
const VERIFICADO_POS_OAUTH = "2026-12-06T10:00:00.000Z"

/** Diagnóstico JSON persistido pelo teste de conexão real (canal+quota). */
const DIAG_CONECTADO = JSON.stringify({
  verificadoEm: VERIFICADO_POS_OAUTH,
  origem: "teste-conexao-youtube",
  escopos: ["https://www.googleapis.com/auth/youtube"],
  canal: { id: "UC-canario", titulo: "Canal do Canário", avatar: "https://cdn.example/avatar.png" },
  quota: { restante: 9500, usada: 500, limiteUpload: 1600 },
  aviso: null,
})

/** URL de consentimento devolvida pelo authorize (o back nunca devolve token). */
const URL_CONSENTIMENTO = "https://accounts.google.com/o/oauth2/v2/auth?canario=oauth"

// ---------------------------------------------------------------------------
// Bundle falso com estado (o status só muda quando o "servidor" aceita)
// ---------------------------------------------------------------------------

interface Overrides {
  conectarErro?: { status: number; message: string }
  testeResultado?: {
    status: string
    verificadoEm: string
    motivo: string | null
    canal?: { id: string; titulo: string; avatar: string | null } | null
    quotaRestante?: number | null
    aviso?: string | null
  }
  testeErro?: { status: number; message: string }
  criarErro?: { status: number; message: string }
  authorizeUrl?: string | null
  authorizeErro?: { status: number; message: string }
}

function montarBundle(overrides: Overrides = {}): { request: ReturnType<typeof vi.fn> } {
  const vivas: ContaMassa[] = CONTAS_MASSA.map((c) => ({ ...c }))
  let proximoId = 17

  const request = vi.fn(async (method: string, path: string, opts?: { query?: Record<string, string | number>; body?: unknown }) => {
    if (method === "GET" && path === "/marketingglobal/contas") {
      return { items: vivas.map((c) => ({ ...c })), total: vivas.length, page: 1, pageSize: 100 }
    }
    // CRUD genérico — create só aceita label/canalTipo/scopes (o back congela
    // os campos de credencial; o fake replica a barreira para o teste).
    if (method === "POST" && path === "/marketingglobal/contas") {
      if (overrides.criarErro) throw overrides.criarErro
      const body = (opts?.body ?? {}) as Record<string, unknown>
      for (const proibido of ["credencial", "credencialRef", "statusCredencial", "verificadoEm"]) {
        if (proibido in body) throw new Error(`CRUD não deveria receber ${proibido}`)
      }
      const nova: ContaMassa = {
        id: proximoId++,
        canalTipo: String(body.canalTipo),
        label: String(body.label),
        scopes: typeof body.scopes === "string" ? body.scopes : null,
        statusCredencial: null,
        verificadoEm: null,
        credencialRef: null,
      }
      vivas.push(nova)
      return { ...nova }
    }
    const conectar = path.match(/^\/contas\/(\d+)\/conectar$/)
    if (method === "POST" && conectar) {
      if (overrides.conectarErro) throw overrides.conectarErro
      const conta = vivas.find((c) => c.id === Number(conectar[1]))
      if (!conta) throw new Error("conta não existe")
      const body = (opts?.body ?? {}) as Record<string, unknown>
      const chaves = Object.keys(body)
      if (chaves.length !== 1 || chaves[0] !== "credencial" || typeof body.credencial !== "string") {
        throw new Error("esperado body { credencial: string }")
      }
      conta.statusCredencial = "conectada"
      conta.verificadoEm = VERIFICADO_POS_CONECTAR
      conta.credencialRef = `${MARCA_DO_PONTEIRO}-${String(conta.id)}`
      // Resposta SEM segredo: conta pública + metadados do cofre (nunca valor).
      return {
        conta: { ...conta },
        segredo: { chave: conta.credencialRef, algoritmo: "aes-256-gcm", versao: 1 },
      }
    }
    const teste = path.match(/^\/contas\/(\d+)\/teste-conexao$/)
    if (method === "POST" && teste) {
      if (overrides.testeErro) throw overrides.testeErro
      const conta = vivas.find((c) => c.id === Number(teste[1]))
      if (!conta) throw new Error("conta não existe")
      const resultado = overrides.testeResultado ?? {
        status: "conectada",
        verificadoEm: VERIFICADO_POS_TESTE,
        motivo: null,
      }
      conta.statusCredencial = resultado.status
      conta.verificadoEm = resultado.verificadoEm
      // O back persiste o diagnóstico JSON na coluna `scopes` (canal+quota,
      // sem segredo) — o fake replica para o cartão exibir canal/quota.
      if (resultado.status === "conectada" && conta.canalTipo === "youtube") {
        conta.scopes = DIAG_CONECTADO
      }
      return resultado
    }
    const authorize = path.match(/^\/contas\/(\d+)\/youtube\/authorize$/)
    if (method === "GET" && authorize) {
      if (overrides.authorizeErro) throw overrides.authorizeErro
      const conta = vivas.find((c) => c.id === Number(authorize[1]))
      if (!conta) throw new Error("conta não existe")
      if (overrides.authorizeUrl === null) return {}
      return { url: overrides.authorizeUrl ?? URL_CONSENTIMENTO }
    }
    const desconectar = path.match(/^\/contas\/(\d+)\/desconectar$/)
    if (method === "POST" && desconectar) {
      const conta = vivas.find((c) => c.id === Number(desconectar[1]))
      if (!conta) throw new Error("conta não existe")
      conta.statusCredencial = "desconectada"
      conta.verificadoEm = VERIFICADO_POS_DESCONECTAR
      conta.credencialRef = null
      return { conta: { ...conta } }
    }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  globalThis.__contasBundle = { http: { request } }
  return { request }
}

function montarAuth(perfil = "admin"): void {
  globalThis.__contasAuth = { projeto: { slug: "marketingglobal", perfil } }
}

/**
 * Stub completo do `window.location` para testes de redirect OAuth: o Location
 * do jsdom recusa `Object.create` (getter `search` exige instância válida),
 * então o stub replicá os campos lidos pela tela + `assign` espionado.
 * Restaurar com `restaurarLocation()` — o `vi.restoreAllMocks` do afterEach
 * NÃO reverte `Object.defineProperty`; a restauração do descriptor é feita
 * pelo `restaurarLocation()` que o próprio afterEach chama.
 */
// Descriptor físico do `window.location` do jsdom, capturado no carregamento
// do módulo (antes de qualquer stub). `Object.defineProperty` NÃO é revertido
// por `vi.restoreAllMocks` — sem isso, o stub do teste de redirect vazaria
// para os testes seguintes e `?oauth=done|error` nunca apareceria em
// `window.location.search` (regressão de 2026-12-06).
const DESCRIPTOR_LOCATION_ORIGINAL = Object.getOwnPropertyDescriptor(window, "location")

function stubLocationComAssign(assign: ReturnType<typeof vi.fn>): void {
  const stub = {
    href: "http://localhost/contas",
    pathname: "/contas",
    search: "",
    hash: "",
    origin: "http://localhost",
    host: "localhost",
    hostname: "localhost",
    protocol: "http:",
    port: "",
    ancestorOrigins: {},
    reload: vi.fn(),
    replace: vi.fn(),
    toString: () => "http://localhost/contas",
    assign,
  }
  Object.defineProperty(window, "location", { value: stub, writable: true, configurable: true })
}

/** Devolve o Location original ao jsdom (fim do stub de redirect). */
function restaurarLocation(): void {
  // `delete window.location` deixa o access undefined (o jsdom não recria a
  // propriedade entre testes do mesmo arquivo) — a restauração correta é
  // reaplicar o descriptor capturado no carregamento do módulo.
  if (DESCRIPTOR_LOCATION_ORIGINAL) {
    Object.defineProperty(window, "location", DESCRIPTOR_LOCATION_ORIGINAL)
  }
}

async function renderizar(): Promise<void> {
  render(
    <BibliotecaThemeProvider>
      <ContasScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("cartao-conta-11")).toBeInTheDocument())
}

/** Nenhum vestígio de segredo/ponteiro em DOM ou storage. */
function esperarZeroSegredoNoFront(): void {
  const html = document.body.innerHTML
  expect(html).not.toContain(CANARY)
  expect(html).not.toContain(MARCA_DO_PONTEIRO)
  for (const el of Array.from(document.querySelectorAll("input"))) {
    expect((el as HTMLInputElement).value).not.toContain(CANARY)
  }
  for (const chave of Object.keys(localStorage)) expect(localStorage.getItem(chave)).not.toContain(CANARY)
  for (const chave of Object.keys(sessionStorage)) expect(sessionStorage.getItem(chave)).not.toContain(CANARY)
}

beforeEach(() => {
  montarAuth()
  // URL limpa por teste (o retorno OAuth ?oauth=done é lido da URL real).
  window.history.replaceState(null, "", "/contas")
})

afterEach(() => {
  vi.restoreAllMocks()
  // Desfaz stubs de window.location (vi.restoreAllMocks não reverte
  // Object.defineProperty) — cada teste volta a ver a URL real do jsdom.
  restaurarLocation()
  delete globalThis.__contasBundle
  delete globalThis.__contasAuth
})

// ---------------------------------------------------------------------------
// 1. Registro e sync: config.ts ↔ config.json ↔ registry (/canais intocado)
// ---------------------------------------------------------------------------

it("config declara 'Contas' no grupo publicacao como tela custom registrada, em sync com config.json", () => {
  expect(customScreens["marketingglobal-contas"]).toBeDefined()

  const grupo = config.groups.find((g) => g.id === "publicacao")
  expect(grupo).toBeDefined()
  const item = grupo?.items?.find((i) => i.id === "contas")
  expect(item).toBeDefined()
  expect(item?.label).toBe("Contas")
  expect(item?.path).toBe("contas")
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-contas" })

  // as duas fontes de verdade continuam em sync após a troca da tela
  expect(configJson).toEqual(JSON.parse(JSON.stringify(config)))
})

it("/canais permanece tela cadastro com vínculo conta↔canal (multipleChoice label) e columnLabels da conta", () => {
  const grupo = config.groups.find((g) => g.id === "publicacao")
  const canais = grupo?.items?.find((i) => i.id === "canais")
  expect(canais?.screen?.kind).toBe("cadastro")

  const screenCanais = canais?.screen as {
    fields: Array<{ name: string; type?: string; multipleChoice?: { resource?: string; displayField?: string } }>
    overrides?: { columnLabels?: Record<string, string> }
  }
  const contaField = screenCanais.fields.find((f) => f.name === "contaId")
  expect(contaField?.type).toBe("multipleChoice")
  expect(contaField?.multipleChoice).toMatchObject({ resource: "contas", displayField: "label" })
  expect(screenCanais.overrides?.columnLabels?.contaId).toBe("Conta")
})

// ---------------------------------------------------------------------------
// 2. Lista: badges por status, verificadoEm formatado, "no cofre" — zero
//    ponteiro/segredo no DOM; multi-conta por tipo
// ---------------------------------------------------------------------------

it("lista multi-conta com badge de statusCredencial, verificadoEm pt-BR e 'no cofre', sem expor ponteiro ou segredo", async () => {
  montarBundle()
  await renderizar()

  // duas contas YouTube coexistem na lista
  expect(screen.getByTestId("cartao-conta-11")).toBeInTheDocument()
  expect(screen.getByTestId("cartao-conta-12")).toBeInTheDocument()
  expect(within(screen.getByTestId("cartao-conta-11")).getByText(/Tipo: YouTube/)).toBeInTheDocument()
  expect(within(screen.getByTestId("cartao-conta-12")).getByText(/Tipo: YouTube/)).toBeInTheDocument()

  // badge reflete o status da API (null → Desconectada)
  expect(screen.getByTestId("badge-status-11")).toHaveTextContent("Conectada")
  expect(screen.getByTestId("badge-status-12")).toHaveTextContent("Desconectada")
  expect(screen.getByTestId("badge-status-13")).toHaveTextContent("Expirada")
  expect(screen.getByTestId("badge-status-14")).toHaveTextContent("Erro")
  expect(screen.getByTestId("badge-status-15")).toHaveTextContent("Desconectada")

  // verificadoEm formatado em pt-BR; ausente é "—"
  expect(screen.getByTestId("verificado-conta-11")).toHaveTextContent("01/12/2026")
  expect(screen.getByTestId("verificado-conta-12")).toHaveTextContent("Verificado em: —")

  // ponteiro vira apenas "no cofre"; conta sem ponteiro não tem o chip
  expect(screen.getByTestId("cofre-conta-11")).toHaveTextContent("no cofre")
  expect(screen.queryByTestId("cofre-conta-12")).toBeNull()

  // a lista nunca contém canary: nem segredo, nem o valor do ponteiro
  esperarZeroSegredoNoFront()
})

// ---------------------------------------------------------------------------
// 3. Habilitação de ações por status (e modo leitura para não-admin)
// ---------------------------------------------------------------------------

it("ações habilitam/desabilitam por status: conectada não reconecta; sem ponteiro não testa/desconecta", async () => {
  montarBundle()
  await renderizar()

  expect(screen.getByTestId("botao-conectar-11")).toBeDisabled() // já conectada
  expect(screen.getByTestId("botao-conectar-12")).toBeEnabled() // desconectada → conectar
  expect(screen.getByTestId("botao-conectar-13")).toBeEnabled() // expirada → reconectar

  expect(screen.getByTestId("botao-testar-12")).toBeDisabled() // sem ponteiro
  expect(screen.getByTestId("botao-desconectar-12")).toBeDisabled() // sem ponteiro
  expect(screen.getByTestId("botao-testar-13")).toBeEnabled() // tem ponteiro
  expect(screen.getByTestId("botao-desconectar-15")).toBeDisabled() // sem ponteiro
})

it("perfil não-admin fica em modo leitura (sem criar conta nem mexer em credencial)", async () => {
  montarAuth("leitor")
  montarBundle()
  await renderizar()

  expect(screen.getByTestId("aviso-somente-leitura")).toBeInTheDocument()
  expect(screen.getByTestId("botao-nova-conta")).toBeDisabled()
  expect(screen.getByTestId("botao-conectar-12")).toBeDisabled()
  expect(screen.getByTestId("botao-testar-13")).toBeDisabled()
  expect(screen.getByTestId("botao-desconectar-14")).toBeDisabled()
})

// ---------------------------------------------------------------------------
// 4. Fluxo Conectar → Testar → Desconectar contra os endpoints (seq 1–2)
// ---------------------------------------------------------------------------

/**
 * Abre o dialog de credencial da conta 16 (instagram — sem fluxo OAuth):
 * o clique em "Conectar" abre direto o dialog de credencial (via secundária
 * para não-youtube; para youtube haveria o seletor antes).
 */
async function abrirDialogoCredencial(): Promise<HTMLElement> {
  fireEvent.click(screen.getByTestId("botao-conectar-16"))
  return screen.findByRole("dialog")
}

it("Conectar (via não-youtube) envia o segredo UMA única vez no POST dedicado e o descarta do DOM/estado após a resposta", async () => {
  const { request } = montarBundle()
  await renderizar()

  const modal = await abrirDialogoCredencial()
  fireEvent.change(within(modal).getByPlaceholderText(/cole a credencial/i), { target: { value: CANARY } })
  fireEvent.click(within(modal).getByTestId("botao-confirmar-conectar"))

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  // uma única chamada, corpo exato { credencial }, no endpoint do módulo contas
  const conectarCalls = request.mock.calls.filter((c) => String(c[1]).endsWith("/conectar"))
  expect(conectarCalls).toHaveLength(1)
  expect(conectarCalls[0]?.[0]).toBe("POST")
  expect(conectarCalls[0]?.[1]).toBe("/contas/16/conectar")
  expect(conectarCalls[0]?.[2]).toMatchObject({ body: { credencial: CANARY } })

  // o canary só viajou NAQUELA chamada — nunca em query, log ou outro body
  const chamadasComCanary = request.mock.calls.filter((c) => JSON.stringify(c).includes(CANARY))
  expect(chamadasComCanary).toHaveLength(1)

  // badge/verificado/update seguem a resposta do servidor (sem otimista)
  expect(screen.getByTestId("badge-status-16")).toHaveTextContent("Conectada")
  expect(screen.getByTestId("verificado-conta-16")).toHaveTextContent("05/12/2026")
  expect(screen.getByTestId("cofre-conta-16")).toHaveTextContent("no cofre")

  // após a resposta: nada de segredo (ou ponteiro) em DOM, inputs ou storage
  esperarZeroSegredoNoFront()
  expect(screen.queryByTestId("input-credencial")).toBeNull()
})

it("Conectar (não-youtube) com erro do servidor também fecha o dialog e descarta o segredo (badge não muda otimista)", async () => {
  montarBundle({ conectarErro: { status: 500, message: "Cofre indisponível" } })
  await renderizar()

  const modal = await abrirDialogoCredencial()
  fireEvent.change(within(modal).getByPlaceholderText(/cole a credencial/i), { target: { value: CANARY } })
  fireEvent.click(within(modal).getByTestId("botao-confirmar-conectar"))

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("Cofre indisponível")
  expect(screen.getByTestId("badge-status-16")).toHaveTextContent("Desconectada")
  esperarZeroSegredoNoFront()
})

it("Testar conexão atualiza badge+verificadoEm com a resposta (expiração simulada vira 'Expirada' + motivo)", async () => {
  montarBundle({
    testeResultado: { status: "expirada", verificadoEm: VERIFICADO_POS_TESTE, motivo: "token_expirado" },
  })
  await renderizar()

  // conta 13 está "expirada"; a API confirma e atualiza verificadoEm
  fireEvent.click(screen.getByTestId("botao-testar-13"))
  await waitFor(() =>
    expect(screen.getByTestId("verificado-conta-13")).toHaveTextContent("05/12/2026, 16:00:00"),
  )
  expect(screen.getByTestId("badge-status-13")).toHaveTextContent("Expirada")
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("Expirada — token_expirado")
  esperarZeroSegredoNoFront()
})

it("Testar conexão detalha resultado: canal vinculado + quota restante no feedback e no cartão", async () => {
  montarBundle({
    testeResultado: {
      status: "conectada",
      verificadoEm: VERIFICADO_POS_TESTE,
      motivo: "conectado (upload + analytics)",
      canal: { id: "UC-canario", titulo: "Canal do Canário", avatar: "https://cdn.example/avatar.png" },
      quotaRestante: 9500,
      aviso: null,
    },
  })
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-testar-11"))
  await waitFor(() => expect(screen.getByTestId("feedback-acao")).toBeInTheDocument())
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("Conectada — conectado (upload + analytics)")
  expect(screen.getByTestId("feedback-detalhe")).toHaveTextContent('canal "Canal do Canário"')
  expect(screen.getByTestId("feedback-detalhe")).toHaveTextContent("quota restante: 9500")

  // cartão reflete o diagnóstico persistido: canal + quota + badge estendido
  expect(screen.getByTestId("canal-titulo-11")).toHaveTextContent("Canal: Canal do Canário")
  expect(screen.getByTestId("quota-conta-11")).toHaveTextContent("Quota restante: 9500")
  expect(screen.getByTestId("badge-status-11")).toHaveTextContent("Conectada (upload + analytics)")
  expect(screen.getByTestId("avatar-canal")).toBeInTheDocument()
  esperarZeroSegredoNoFront()
})

// ---------------------------------------------------------------------------
// 4b. Fluxo OAuth YouTube (subtarefa 6 — UC-08 ponta a ponta com mocks)
// ---------------------------------------------------------------------------

it("conta youtube: 'Conectar com Google' abre modal informativo SEM campo de credencial → passo-a-passo visível → authorize + redirect de página", async () => {
  const { request } = montarBundle()
  const assign = vi.fn()
  // jsdom recusa `Object.create` no Location (getter `search` exige
  // instância válida) — stub completo com assign espionado.
  stubLocationComAssign(assign)

  await renderizar()

  // conta 12 é youtube desconectada; o botão abre o modal informativo único
  expect(screen.getByTestId("botao-conectar-12")).toHaveTextContent("Conectar com Google")
  fireEvent.click(screen.getByTestId("botao-conectar-12"))
  const dialog = await screen.findByRole("dialog")

  // aviso explícito: YouTube conecta exclusivamente pelo Google, sem senha aqui
  expect(within(dialog).getByTestId("aviso-fluxo-youtube")).toBeInTheDocument()
  expect(within(dialog).getByTestId("aviso-fluxo-youtube")).toHaveTextContent(/exclusivamente pelo Google/i)

  // passo-a-passo curto em pt-BR gerenciando a expectativa da tela do Google
  // e da escolha da conta ANTES do redirect sair do painel
  expect(within(dialog).getByTestId("passos-conexao-google")).toBeInTheDocument()
  expect(within(dialog).getByTestId("passos-conexao-google")).toHaveTextContent(/Você será levado ao Google/i)
  expect(within(dialog).getByTestId("passos-conexao-google")).toHaveTextContent(/Faça login na conta que deseja conectar/i)

  // NENHUM caminho de credencial manual para youtube (critério de aceite):
  // nem input, nem botão que leve a ele.
  expect(within(dialog).queryByTestId("input-credencial")).toBeNull()
  expect(screen.queryByText(/colar credencial manualmente/i)).toBeNull()

  fireEvent.click(within(dialog).getByTestId("botao-conectar-google"))
  await waitFor(() => expect(assign).toHaveBeenCalledTimes(1))

  // GET authorize com auth de sessão — resposta só com a URL de consentimento
  const authorizeCalls = request.mock.calls.filter((c) =>
    String(c[1]).endsWith("/youtube/authorize"),
  )
  expect(authorizeCalls).toHaveLength(1)
  expect(authorizeCalls[0]?.[0]).toBe("GET")
  expect(authorizeCalls[0]?.[1]).toBe("/contas/12/youtube/authorize")
  expect(authorizeCalls[0]?.[2]).toMatchObject({ auth: "access" })

  // redirect de página inteira (mobile-first, sem pop-up bloqueável)
  expect(assign).toHaveBeenCalledWith(URL_CONSENTIMENTO)

  // nenhum POST de credencial no fluxo OAuth — zero segredo no front
  const conectarCalls = request.mock.calls.filter((c) => String(c[1]).endsWith("/conectar"))
  expect(conectarCalls).toHaveLength(0)
  esperarZeroSegredoNoFront()
})

it("conta youtube nunca abre campo de credencial manual (nem como via secundária, em nenhum estado)", async () => {
  montarBundle()
  await renderizar()

  // clique no botão Conectar da conta youtube → único fluxo possível é o
  // informativo OAuth; não existe dialog nem caminho para digitar credencial.
  fireEvent.click(screen.getByTestId("botao-conectar-12"))
  const dialog = await screen.findByRole("dialog")

  expect(within(dialog).queryByText(/^Conectar credencial$/)).toBeNull()
  expect(within(dialog).queryByPlaceholderText(/cole a credencial/i)).toBeNull()
  expect(within(dialog).getByTestId("aviso-fluxo-youtube")).toBeInTheDocument()

  // o modal pode ser fechado sem deixar vestígio de segredo/caminho manual
  fireEvent.keyDown(dialog, { key: "Escape", code: "Escape", keyCode: 27 })
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  esperarZeroSegredoNoFront()
})

it("retorno ?oauth=done: banner de sucesso, refetch e teste automático exibem 'conectado (upload + analytics)' + canal + quota", async () => {
  window.history.replaceState(null, "", "/contas?oauth=done")
  const { request } = montarBundle({
    testeResultado: {
      status: "conectada",
      verificadoEm: VERIFICADO_POS_OAUTH,
      motivo: "conectado (upload + analytics)",
      canal: { id: "UC-canario", titulo: "Canal do Canário", avatar: "https://cdn.example/avatar.png" },
      quotaRestante: 9500,
      aviso: null,
    },
  })
  await renderizar()

  // banner de retorno visível
  expect(screen.getByTestId("banner-oauth-done")).toBeInTheDocument()

  // refetch automático (GET /contas) + teste de conexão automático da(s)
  // conta(s) youtube com status != desconectada (11 conectada; 12/16 não
  // entram — desconectadas não são alvo de teste pós-OAuth).
  await waitFor(() => {
    const testes = request.mock.calls.filter((c) => String(c[1]).endsWith("/teste-conexao"))
    expect(testes.length).toBeGreaterThan(0)
  })

  // status final UC-08: 'conectado (upload + analytics)' + canal + quota no cartão
  await waitFor(() =>
    expect(screen.getByTestId("badge-status-11")).toHaveTextContent("Conectada (upload + analytics)"),
  )
  expect(screen.getByTestId("canal-titulo-11")).toHaveTextContent("Canal: Canal do Canário")
  expect(screen.getByTestId("quota-conta-11")).toHaveTextContent("Quota restante: 9500")

  // o parâmetro é limpo da URL após o processamento (não sobrevive a F5)
  expect(window.location.search).toBe("")

  // nenhum token/segredo trafegou ou foi renderizado
  const chamadasComToken = request.mock.calls.filter((c) => {
    const texto = JSON.stringify(c)
    return texto.includes("access_token") || texto.includes("refresh_token") || texto.includes(CANARY)
  })
  expect(chamadasComToken).toHaveLength(0)
  esperarZeroSegredoNoFront()
})

it("retorno ?oauth=error: banner de erro orienta reconectar (nada gravado no cofre)", async () => {
  window.history.replaceState(null, "", "/contas?oauth=error")
  montarBundle()
  await renderizar()

  expect(screen.getByTestId("banner-oauth-error")).toBeInTheDocument()
  expect(window.location.search).toBe("")
})

it("conta expirada mostra ação de reconectar com um clique que reabre o consentimento OAuth", async () => {
  const assign = vi.fn()
  stubLocationComAssign(assign)
  // Cenário de token expirado: conta 12 (youtube) "expirada" com ponteiro no
  // cofre. O fake do montarBundle já trata GET /contas e o authorize.
  const { request } = montarBundle()
  // sobrescreve só a carga para entregar a conta 12 expirada
  const requestOriginal = request.getMockImplementation()
  request.mockImplementation(async (method: string, path: string, opts?: unknown) => {
    if (method === "GET" && path === "/marketingglobal/contas") {
      return {
        items: CONTAS_MASSA.map((c) =>
          c.id === 12
            ? {
                ...c,
                statusCredencial: "expirada",
                verificadoEm: "2026-12-04T09:00:00.000Z",
                credencialRef: `${MARCA_DO_PONTEIRO}-12`,
              }
            : { ...c },
        ),
        total: CONTAS_MASSA.length,
        page: 1,
        pageSize: 100,
      }
    }
    return requestOriginal ? requestOriginal(method, path, opts) : Promise.reject(new Error("sem impl"))
  })

  await renderizar()

  // aviso visível de reconexão + botão habilitado (expirada ≠ conectada)
  expect(screen.getByTestId("aviso-reconectar-12")).toBeInTheDocument()
  expect(screen.getByTestId("botao-conectar-12")).toBeEnabled()

  // um clique reabre o consentimento: dialog de escolha → Google → redirect
  fireEvent.click(screen.getByTestId("botao-conectar-12"))
  const dialog = await screen.findByRole("dialog")
  fireEvent.click(within(dialog).getByTestId("botao-conectar-google"))
  await waitFor(() => expect(assign).toHaveBeenCalledTimes(1))
  expect(assign).toHaveBeenCalledWith(URL_CONSENTIMENTO)

  const authorizeCalls = request.mock.calls.filter((c) =>
    String(c[1]).endsWith("/youtube/authorize"),
  )
  expect(authorizeCalls).toHaveLength(1)
  // nenhum POST de credencial no fluxo de reconexão OAuth
  const conectarCalls = request.mock.calls.filter((c) => String(c[1]).endsWith("/conectar"))
  expect(conectarCalls).toHaveLength(0)
  esperarZeroSegredoNoFront()
})

it("Desconectar remove o ponteiro: badge volta a Desconectada e testar/desconectar desabilitam", async () => {
  montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-desconectar-14"))
  await waitFor(() => expect(screen.getByTestId("badge-status-14")).toHaveTextContent("Desconectada"))

  expect(screen.queryByTestId("cofre-conta-14")).toBeNull()
  expect(screen.getByTestId("botao-testar-14")).toBeDisabled()
  expect(screen.getByTestId("botao-desconectar-14")).toBeDisabled()
  expect(screen.getByTestId("botao-conectar-14")).toBeEnabled()
  esperarZeroSegredoNoFront()
})

// ---------------------------------------------------------------------------
// 5. Nova conta via CRUD genérico — só label/canalTipo/scopes
// ---------------------------------------------------------------------------

it("Nova conta cria pelo CRUD genérico somente com label/canalTipo/scopes e a conta aparece na lista", async () => {
  const { request } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-nova-conta"))
  const modal = await screen.findByRole("dialog")
  // barreira da UI: sem rótulo não se cria
  expect(within(modal).getByTestId("botao-confirmar-nova")).toBeDisabled()
  fireEvent.click(within(modal).getByTestId("chip-tipo-instagram"))
  fireEvent.change(within(modal).getByPlaceholderText(/rótulo da conta/i), { target: { value: "Blog da empresa" } })
  fireEvent.change(within(modal).getByPlaceholderText(/escopos \(opcional\)/i), { target: { value: "basic" } })
  fireEvent.click(within(modal).getByTestId("botao-confirmar-nova"))

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  const criar = request.mock.calls.filter((c) => c[0] === "POST" && c[1] === "/marketingglobal/contas")
  expect(criar).toHaveLength(1)
  expect(criar[0]?.[2]).toMatchObject({
    body: { canalTipo: "instagram", label: "Blog da empresa", scopes: "basic" },
  })
  // nenhum campo de credencial sai do front no create
  const body = (criar[0] as [string, string, { body: Record<string, unknown> }])[2].body
  expect(Object.keys(body).sort()).toEqual(["canalTipo", "label", "scopes"])

  await waitFor(() => expect(screen.getByTestId("cartao-conta-17")).toBeInTheDocument())
  expect(screen.getByTestId("badge-status-17")).toHaveTextContent("Desconectada")
  expect(screen.getByTestId("botao-conectar-17")).toBeEnabled()
})

it("sem sessão (bundle ausente) a tela degrada com aviso, sem crash", async () => {
  globalThis.__contasBundle = undefined
  render(
    <BibliotecaThemeProvider>
      <ContasScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("erro-carga")).toBeInTheDocument())
  expect(screen.getByTestId("erro-carga")).toHaveTextContent("Sessão indisponível")
})
