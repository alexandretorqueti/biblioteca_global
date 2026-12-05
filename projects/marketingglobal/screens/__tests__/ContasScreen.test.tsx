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
 * - Conectar: o segredo sai UMA única vez no POST dedicado e some do DOM,
 *   do estado e de qualquer storage após a resposta (inclusive no erro);
 * - Testar conexão: badge/verificadoEm seguem a resposta (expiração
 *   simulada reflete "Expirada" + motivo);
 * - Desconectar: ponteiro removido, badge volta a "Desconectada" e as ações
 *   que exigem credencial desabilitam;
 * - ações habilitadas/desabilitadas por status; não-admin em modo leitura;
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
  { id: 14, canalTipo: "tiktok", label: "Tik main", scopes: null, statusCredencial: "erro", verificadoEm: "2026-11-29T09:00:00.000Z", credencialRef: `${MARCA_DO_PONTEIRO}-14` },
  { id: 15, canalTipo: "linkedin", label: "Sem credencial", scopes: null, statusCredencial: null, verificadoEm: null, credencialRef: null },
]

const VERIFICADO_POS_CONECTAR = "2026-12-05T14:00:00.000Z"
const VERIFICADO_POS_TESTE = "2026-12-05T16:00:00.000Z"
const VERIFICADO_POS_DESCONECTAR = "2026-12-05T17:00:00.000Z"

// ---------------------------------------------------------------------------
// Bundle falso com estado (o status só muda quando o "servidor" aceita)
// ---------------------------------------------------------------------------

interface Overrides {
  conectarErro?: { status: number; message: string }
  testeResultado?: { status: string; verificadoEm: string; motivo: string | null }
  testeErro?: { status: number; message: string }
  criarErro?: { status: number; message: string }
}

function montarBundle(overrides: Overrides = {}): { request: ReturnType<typeof vi.fn> } {
  const vivas: ContaMassa[] = CONTAS_MASSA.map((c) => ({ ...c }))
  let proximoId = 16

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
      return resultado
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
})

afterEach(() => {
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

it("Conectar envia o segredo UMA única vez no POST dedicado e o descarta do DOM/estado após a resposta", async () => {
  const { request } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-conectar-12"))
  const modal = await screen.findByRole("dialog")
  fireEvent.change(within(modal).getByPlaceholderText(/cole a credencial/i), { target: { value: CANARY } })
  fireEvent.click(within(modal).getByTestId("botao-confirmar-conectar"))

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  // uma única chamada, corpo exato { credencial }, no endpoint do módulo contas
  const conectarCalls = request.mock.calls.filter((c) => String(c[1]).endsWith("/conectar"))
  expect(conectarCalls).toHaveLength(1)
  expect(conectarCalls[0]?.[0]).toBe("POST")
  expect(conectarCalls[0]?.[1]).toBe("/contas/12/conectar")
  expect(conectarCalls[0]?.[2]).toMatchObject({ body: { credencial: CANARY } })

  // o canary só viajou NAQUELA chamada — nunca em query, log ou outro body
  const chamadasComCanary = request.mock.calls.filter((c) => JSON.stringify(c).includes(CANARY))
  expect(chamadasComCanary).toHaveLength(1)

  // badge/verificado/update seguem a resposta do servidor (sem otimista)
  expect(screen.getByTestId("badge-status-12")).toHaveTextContent("Conectada")
  expect(screen.getByTestId("verificado-conta-12")).toHaveTextContent("05/12/2026")
  expect(screen.getByTestId("cofre-conta-12")).toHaveTextContent("no cofre")

  // após a resposta: nada de segredo (ou ponteiro) em DOM, inputs ou storage
  esperarZeroSegredoNoFront()
  expect(screen.queryByTestId("input-credencial")).toBeNull()
})

it("Conectar com erro do servidor também fecha o dialog e descarta o segredo (badge não muda otimista)", async () => {
  montarBundle({ conectarErro: { status: 500, message: "Cofre indisponível" } })
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-conectar-12"))
  const modal = await screen.findByRole("dialog")
  fireEvent.change(within(modal).getByPlaceholderText(/cole a credencial/i), { target: { value: CANARY } })
  fireEvent.click(within(modal).getByTestId("botao-confirmar-conectar"))

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("Cofre indisponível")
  expect(screen.getByTestId("badge-status-12")).toHaveTextContent("Desconectada")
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

  await waitFor(() => expect(screen.getByTestId("cartao-conta-16")).toBeInTheDocument())
  expect(screen.getByTestId("badge-status-16")).toHaveTextContent("Desconectada")
  expect(screen.getByTestId("botao-conectar-16")).toBeEnabled()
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
