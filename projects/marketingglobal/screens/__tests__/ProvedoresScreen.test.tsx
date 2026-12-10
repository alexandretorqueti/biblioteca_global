// @vitest-environment jsdom
/**
 * Testes da ProvedoresScreen (macro #11, subtarefa 3) — Provedores & Modelos
 * com fluxo de chave via cofre.
 *
 * Padrão de mock dos testes de tela do monorepo (Contas/Aprovacao/Producao):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path.
 *
 * Cobertura dos critérios de aceite:
 * - config.ts ↔ config.json ↔ registry: item 'provedores_modelos' no grupo
 *   `configuracoes` como tela custom registrada, coexistindo com a declaração
 *   cadastro de referência 'provedores_modelos_cadastro' (precedente
 *   Kanban/Jobs — fonte de verdade dos campos/máscaras do CRUD genérico);
 *   demais itens intactos;
 * - grade: nome, tipo (llm/image/video/tts), endpoint, ativo, custo unitário
 *   com máscara money BRL (centavos → "R$ X,XX") e status da chave vindo do
 *   endpoint de METADADOS da subtarefa 1 (definida — vN · data / não definida);
 * - NENHUM valor de segredo ou ponteiro renderizado (chave fake CANÁRIO nunca
 *   aparece em DOM/storage; GET de metadado nunca devolve valor);
 * - modal "Definir/substituir chave": write-only (type=password, começa vazio,
 *   nunca repopulado por leitura), submete APENAS para /cofre/segredos (nenhum
 *   chamado CRUD no fluxo) e a grade re-reflete o metadado pós-gravacao;
 * - rotação via PATCH /cofre/segredos/rotacao (sem valor no body);
 * - formulário: required nome, enum tipo, money BRL → centavos inteiros no
 *   body, ativo switch, `chaveRef` ausente do body (barreira no fake),
 *   refresh pós-gravacao (criar/editar/excluir);
 * - perfis: cofre é admin-only no CRUD continua admin/gerente/operador;
 *   visualizador em modo leitura; sem sessão não quebra.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import ProvedoresScreen from "../ProvedoresScreen"
import { customScreens } from "../registry"
import { config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__provBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__provAuth ?? null,
}))

declare global {
  var __provBundle: { http: { request: unknown } } | undefined
  var __provAuth: { projeto: { slug: string; perfil: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD genérico — espelho schema.ts/provedores_modelos)
// ---------------------------------------------------------------------------

interface ProvedorMassa {
  id: number
  nome: string
  tipo: string | null
  endpoint: string | null
  ativo: boolean | null
  custoUnitarioCentavos: number | null
  unidadeCusto: string | null
  chaveRef: string | null
}

/** Valor de chave digitado no teste — NUNCA pode aparecer no DOM/storage. */
const CANARY = "sk-prov-CANARIO-9931-9931-inalteravel"
/** Ponteiros do cofre nas massas — também não podem ser renderizados. */
const MARCA_DO_PONTEIRO = "REF-CANARIA-cofre"

const PROVEDORES_MASSA: ProvedorMassa[] = [
  {
    id: 21,
    nome: "GPT-Image (primary)",
    tipo: "image",
    endpoint: "https://api.openai.com/v1/images",
    ativo: true,
    custoUnitarioCentavos: 1250,
    unidadeCusto: "imagem",
    chaveRef: `${MARCA_DO_PONTEIRO}-21`,
  },
  {
    id: 22,
    nome: "TTS pt-BR",
    tipo: "tts",
    endpoint: null,
    ativo: true,
    custoUnitarioCentavos: 40,
    unidadeCusto: "minuto",
    chaveRef: null,
  },
  {
    id: 23,
    nome: "FLUX dev",
    tipo: "image",
    endpoint: null,
    ativo: false,
    custoUnitarioCentavos: null,
    unidadeCusto: null,
    chaveRef: `${MARCA_DO_PONTEIRO}-23`,
  },
  {
    id: 24,
    nome: "Sora pontual",
    tipo: "video",
    endpoint: "https://sora.example",
    ativo: true,
    custoUnitarioCentavos: 900000,
    unidadeCusto: "segundo",
    chaveRef: null,
  },
]

const DATA_V3 = "2026-12-01T10:00:00.000Z"
const DATA_POS_GRAVAR = "2026-12-05T20:30:00.000Z"

// ---------------------------------------------------------------------------
// Bundle falso com estado (vault só expõe METADADOS — valor fica no servidor)
// ---------------------------------------------------------------------------

interface EstadoChave {
  existe: boolean
  versao: number
  atualizadoEm: string | null
}

interface Overrides {
  /** se falso, não há bundle (sem sessão de API). */
  comBundle?: boolean
  /** GET de metadados do provedor N falha (status indisponível na grade). */
  chaveStatusFalhoPara?: number[]
}

interface Chamada {
  method: string
  path: string
  body?: unknown
}

function montarBundle(overrides: Overrides = {}): { request: ReturnType<typeof vi.fn>; chamadas: Chamada[] } {
  const vivas: ProvedorMassa[] = PROVEDORES_MASSA.map((p) => ({ ...p }))
  const cofre: Record<number, EstadoChave> = {
    21: { existe: true, versao: 3, atualizadoEm: DATA_V3 },
    22: { existe: false, versao: 0, atualizadoEm: null },
    23: { existe: true, versao: 1, atualizadoEm: DATA_V3 },
    24: { existe: false, versao: 0, atualizadoEm: null },
  }
  /** Os valores cifrados moram AQUI (lado servidor). Nunca retornam em GET. */
  const valoresForamGravados: Record<string, string> = {}
  let proximoId = 26

  const chamadas: Chamada[] = []
  const request = vi.fn(async (method: string, path: string, opts?: { query?: Record<string, string | number>; body?: unknown }) => {
    chamadas.push({ method, path, body: opts?.body })

    // ---- CRUD genérico do escopo -------------------------------------------
    if (method === "GET" && path === "/marketingglobal/provedores_modelos") {
      return { items: vivas.map((p) => ({ ...p })), total: vivas.length, page: 1, pageSize: 100 }
    }
    if (method === "POST" && path === "/marketingglobal/provedores_modelos") {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      // Barreira espelhada do config: chaveRef é insertable false — a tela
      // jamais deveria mandar o campo (o fake falha se mandar).
      if ("chaveRef" in body) throw new Error("CRUD não deveria receber chaveRef")
      const novo: ProvedorMassa = {
        id: proximoId++,
        nome: String(body.nome ?? ""),
        tipo: typeof body.tipo === "string" ? body.tipo : null,
        endpoint: typeof body.endpoint === "string" ? body.endpoint : null,
        ativo: body.ativo === true,
        custoUnitarioCentavos: typeof body.custoUnitarioCentavos === "number" ? body.custoUnitarioCentavos : null,
        unidadeCusto: typeof body.unidadeCusto === "string" ? body.unidadeCusto : null,
        chaveRef: null,
      }
      vivas.push(novo)
      return { ...novo }
    }
    const put = path.match(/^\/marketingglobal\/provedores_modelos\/(\d+)$/)
    if (method === "PUT" && put) {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      if ("chaveRef" in body) throw new Error("CRUD não deveria receber chaveRef")
      const linha = vivas.find((p) => p.id === Number(put[1]))
      if (!linha) throw new Error("provedor não existe")
      if (typeof body.nome === "string") linha.nome = body.nome
      if (typeof body.tipo === "string") linha.tipo = body.tipo
      linha.endpoint = typeof body.endpoint === "string" ? body.endpoint : null
      linha.unidadeCusto = typeof body.unidadeCusto === "string" ? body.unidadeCusto : null
      linha.custoUnitarioCentavos = typeof body.custoUnitarioCentavos === "number" ? body.custoUnitarioCentavos : null
      linha.ativo = body.ativo === true
      return { ...linha }
    }
    const del = path.match(/^\/marketingglobal\/provedores_modelos\/(\d+)$/)
    if (method === "DELETE" && del) {
      const idx = vivas.findIndex((p) => p.id === Number(del[1]))
      if (idx >= 0) vivas.splice(idx, 1)
      return { ok: true }
    }

    // ---- Cofre: metadados por provedor (subtarefa 1) ------------------------
    const meta = path.match(/^\/cofre\/provedores\/(\d+)\/chave$/)
    if (method === "GET" && meta) {
      const id = Number(meta[1])
      if (overrides.chaveStatusFalhoPara?.includes(id)) {
        throw Object.assign(new Error("cofre indisponível"), { status: 503 })
      }
      const estado = cofre[id] ?? { existe: false, versao: 0, atualizadoEm: null }
      // Resposta fina: existe/versao/atualizadoEm — NUNCA o valor.
      return { existe: estado.existe, ...(estado.existe ? { versao: estado.versao, atualizadoEm: estado.atualizadoEm } : {}) }
    }

    // ---- Cofre: gravar/substituir segredo (POST) ----------------------------
    if (method === "POST" && path === "/cofre/segredos") {
      const body = opts?.body as { chave?: unknown; valor?: unknown } | undefined
      if (!body || typeof body.chave !== "string" || typeof body.valor !== "string") {
        throw new Error("POST /cofre/segredos exige {chave, valor}")
      }
      // Body é EXATAMENTE {chave, valor}: nada de metadados extras do front.
      expect(Object.keys(body).sort()).toEqual(["chave", "valor"])
      const m = body.chave.match(/^provedor\/(\d+)\/chave$/)
      if (!m) throw new Error(`chave canônica inesperada: ${body.chave}`)
      const id = Number(m[1])
      valoresForamGravados[body.chave] = body.valor // fica "no servidor"
      const estado = cofre[id] ?? { existe: false, versao: 0, atualizadoEm: null }
      estado.existe = true
      estado.versao += 1
      estado.atualizadoEm = DATA_POS_GRAVAR
      cofre[id] = estado
      // Resposta = metadados apenas; o valor nunca volta.
      return {
        chave: body.chave,
        algoritmo: "aes-256-gcm",
        versao: estado.versao,
        criadoEm: DATA_V3,
        atualizadoEm: estado.atualizadoEm,
      }
    }

    // ---- Cofre: rotação (PATCH, sem valor) ----------------------------------
    if (method === "PATCH" && path === "/cofre/segredos/rotacao") {
      const body = opts?.body as { chave?: unknown } | undefined
      if (!body || typeof body.chave !== "string") throw new Error("rotacao exige {chave}")
      expect(Object.keys(body).sort()).toEqual(["chave"])
      const m = body.chave.match(/^provedor\/(\d+)\/chave$/)
      if (!m) throw new Error(`chave canônica inesperada: ${body.chave}`)
      const estado = cofre[Number(m[1])]
      if (!estado?.existe) throw new Error("não há chave para rotacionar")
      estado.versao += 1
      estado.atualizadoEm = DATA_POS_GRAVAR
      return {
        chave: body.chave,
        algoritmo: "aes-256-gcm",
        versao: estado.versao,
        criadoEm: DATA_V3,
        atualizadoEm: estado.atualizadoEm,
      }
    }

    throw new Error(`chamada inesperada: ${method} ${path}`)
  })

  if (overrides.comBundle !== false) {
    globalThis.__provBundle = { http: { request } }
  }
  return { request, chamadas }
}

function montarAuth(perfil = "admin"): void {
  globalThis.__provAuth = { projeto: { slug: "marketingglobal", perfil } }
}

async function renderizar(): Promise<void> {
  render(
    <BibliotecaThemeProvider>
      <ProvedoresScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("linha-provedor-21")).toBeInTheDocument())
}

/** Nenhum vestígio de segredo/ponteiro em DOM, inputs ou storage. */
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
  globalThis.__provBundle = undefined
  globalThis.__provAuth = null
})

// ---------------------------------------------------------------------------
// 1. Registro e sync: config.ts ↔ config.json ↔ registry
// ---------------------------------------------------------------------------

it("config declara 'Provedores & Modelos' no grupo configuracoes como tela custom registrada, em sync com config.json", () => {
  expect(customScreens["marketingglobal-provedores"]).toBe(ProvedoresScreen)

  const grupo = config.groups.find((g) => g.id === "configuracoes")
  expect(grupo).toBeDefined()
  const item = grupo?.items?.find((i) => i.id === "provedores_modelos")
  expect(item).toBeDefined()
  expect(item?.label).toBe("Provedores & Modelos")
  expect(item?.path).toBe("provedores_modelos")
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-provedores" })

  // precedente Kanban/Jobs: a declaração cadastro de referência coexiste no
  // grupo — fonte de verdade dos campos/máscaras do CRUD genérico (o teste
  // money/BRL/pt-BR da API a encontra por resource, não por id de item)
  const ref = grupo?.items?.find((i) => i.id === "provedores_modelos_cadastro")
  expect(ref).toBeDefined()
  expect(ref?.screen.kind).toBe("cadastro")
  if (ref?.screen.kind !== "cadastro") throw new Error("referência deveria ser cadastro")
  expect(ref.screen.resource).toBe("provedores_modelos")
  const custo = ref.screen.fields?.find((f) => f.name === "custoUnitarioCentavos")
  expect(custo).toBeDefined()
  expect(custo?.type).toBe("money")
  expect(custo?.currency).toBe("BRL")
  expect(custo?.currencyLocale).toBe("pt-BR")
  const chaveRef = ref.screen.fields?.find((f) => f.name === "chaveRef")
  expect(chaveRef).toBeDefined()
  expect(chaveRef?.insertable).toBe(false)
  expect(chaveRef?.editable).toBe(false)

  // vizinhos do grupo: Agentes virou tela custom na subtarefa 4 deste mesmo
  // macro (a declaração cadastro permaneceu como referência
  // 'agentes_config_cadastro'); Parâmetros & Brand Kit virou tela custom na
  // subtarefa 5 (referência 'configuracoes_cadastro').
  const agentes = grupo?.items?.find((i) => i.id === "agentes_config")
  const params = grupo?.items?.find((i) => i.id === "configuracoes")
  expect(agentes?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-agentes" })
  expect(params?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-configuracoes" })
  const paramsRef = grupo?.items?.find((i) => i.id === "configuracoes_cadastro")
  expect(paramsRef?.screen?.kind).toBe("cadastro")

  // as duas fontes de verdade continuam em sync após a troca da tela
  expect(configJson).toEqual(JSON.parse(JSON.stringify(config)))
})

// ---------------------------------------------------------------------------
// 2. Grade: colunas, máscara money BRL e status da chave via metadados —
//    zero segredo/ponteiro no DOM
// ---------------------------------------------------------------------------

it("grade exibe nome, tipo, endpoint, ativo, custo com máscara BRL e status da chave (definida vN · data / não definida), sem segredo nem ponteiro", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  // nome + tipo + endpoint

  expect(screen.getByTestId("nome-provedor-21")).toHaveTextContent("GPT-Image (primary)")
  expect(screen.getByTestId("tipo-provedor-21")).toHaveTextContent("Imagem")
  expect(screen.getByTestId("tipo-provedor-22")).toHaveTextContent("TTS")
  expect(screen.getByTestId("tipo-provedor-24")).toHaveTextContent("Vídeo")
  expect(screen.getByTestId("endpoint-provedor-21")).toHaveTextContent("https://api.openai.com/v1/images")
  expect(screen.getByTestId("endpoint-provedor-22")).toHaveTextContent("—") // sem endpoint

  // ativo
  expect(screen.getByTestId("ativo-provedor-21")).toHaveTextContent("Ativo")
  expect(screen.getByTestId("ativo-provedor-23")).toHaveTextContent("Inativo")

  // custo unitário: centavos → money BRL; ausente é "—"
  expect(screen.getByTestId("custo-provedor-21")).toHaveTextContent(/R\$\s*12,50/)
  expect(screen.getByTestId("custo-provedor-22")).toHaveTextContent(/R\$\s*0,40/)
  expect(screen.getByTestId("custo-provedor-24")).toHaveTextContent(/R\$\s*9\.000,00/)
  expect(screen.getByTestId("custo-provedor-23")).toHaveTextContent("—")

  // status da chave vem do endpoint de METADADOS (subtarefa 1), nunca da linha
  expect(screen.getByTestId("status-chave-21")).toHaveTextContent(/definida — v3 · 01\/12\/2026/)
  expect(screen.getByTestId("status-chave-23")).toHaveTextContent(/definida — v1/)
  expect(screen.getByTestId("status-chave-22")).toHaveTextContent("não definida")

  // a tela consultou o endpoint fino por linha, só com GET (o GET de metadado
  // jamais devolve valor — o fake nunca retorna `valor`)
  const metas = chamadas.filter((c) => c.path.startsWith("/cofre/provedores/"))
  expect(metas.length).toBeGreaterThanOrEqual(4)
  expect(metas.every((c) => c.method === "GET")).toBe(true)

  // nem segredo, nem o valor do ponteiro aparecem em lugar algum
  esperarZeroSegredoNoFront()
})

it("falha no endpoint de metadados degrada por linha ('status indisponível') sem travar a grade", async () => {
  montarBundle({ chaveStatusFalhoPara: [24] })
  await renderizar()

  expect(screen.getByTestId("status-chave-24")).toHaveTextContent("status indisponível")
  expect(screen.getByTestId("status-chave-21")).toHaveTextContent(/definida — v3/)
  esperarZeroSegredoNoFront()
})

// ---------------------------------------------------------------------------
// 3. Modal de chave: write-only, submete só para o cofre, refresh pós-gravacao
// ---------------------------------------------------------------------------

it("modal 'Definir chave' é write-only, submite apenas para /cofre/segredos e a grade reflete o metadado pós-gravacao", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-chave-22"))
  const input = await screen.findByTestId("input-chave")
  expect(input).toHaveAttribute("type", "password")
  // nunca preenchido por leitura — começa vazio sempre
  expect((input as HTMLInputElement).value).toBe("")

  // botão desabilitado enquanto nada é digitado
  expect(screen.getByTestId("botao-confirmar-chave")).toBeDisabled()

  fireEvent.change(input, { target: { value: CANARY } })
  expect(screen.getByTestId("botao-confirmar-chave")).toBeEnabled()
  fireEvent.click(screen.getByTestId("botao-confirmar-chave"))

  await waitFor(() =>
    expect(chamadas.some((c) => c.method === "POST" && c.path === "/cofre/segredos")).toBe(true),
  )
  const gravacao = chamadas.find((c) => c.method === "POST" && c.path === "/cofre/segredos")!
  expect(gravacao.body).toEqual({ chave: "provedor/22/chave", valor: CANARY })

  // NENHUM contato com o CRUD de provedores nesse fluxo (nem PUT de chaveRef,
  // nem POST/PUT/DELETE) — o segredo só passou pelo cofre.
  expect(
    chamadas.filter((c) => c.method !== "GET" && c.path.startsWith("/marketingglobal/")),
  ).toHaveLength(0)

  // modal fechou e o campo saiu do DOM; valor não sobrevive em lugar nenhum
  await waitFor(() => expect(screen.queryByTestId("input-chave")).toBeNull())
  esperarZeroSegredoNoFront()

  // pós-gravacao: grade relê METADADOS e mostra "definida — v1 · data"
  await waitFor(() =>
    expect(screen.getByTestId("status-chave-22")).toHaveTextContent(/definida — v1 · 05\/12\/2026/),
  )
})

it("modal 'Substituir chave' nunca repopula o campo (mesmo com chave existente) e descarta o valor no cancelamento", async () => {
  montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-chave-21"))
  const input = await screen.findByTestId("input-chave")
  // provedor 21 JÁ tem chave definida (v3) — e mesmo assim o campo está vazio
  expect((input as HTMLInputElement).value).toBe("")
  expect(input).toHaveAttribute("type", "password")

  fireEvent.change(input, { target: { value: CANARY } })
  fireEvent.click(screen.getByTestId("botao-cancelar-chave"))
  await waitFor(() => expect(screen.queryByTestId("input-chave")).toBeNull())
  esperarZeroSegredoNoFront()

  // reabrir: continua vazio — nunca re-buscado
  fireEvent.click(screen.getByTestId("botao-chave-21"))
  expect(await screen.findByTestId("input-chave")).toHaveValue("")
  fireEvent.click(screen.getByTestId("botao-cancelar-chave"))
  esperarZeroSegredoNoFront()
})

it("rotação chama PATCH /cofre/segredos/rotacao sem valor e versão sobe na grade", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-rotacionar-21"))
  fireEvent.click(await screen.findByTestId("botao-confirmar-rotacionar"))

  await waitFor(() =>
    expect(chamadas.some((c) => c.method === "PATCH" && c.path === "/cofre/segredos/rotacao")).toBe(true),
  )
  const rot = chamadas.find((c) => c.method === "PATCH" && c.path === "/cofre/segredos/rotacao")!
  expect(rot.body).toEqual({ chave: "provedor/21/chave" }) // sem valor — rotação não reenvia segredo
  await waitFor(() =>
    expect(screen.getByTestId("status-chave-21")).toHaveTextContent(/definida — v4/),
  )
  esperarZeroSegredoNoFront()
})

// ---------------------------------------------------------------------------
// 4. Formulário criar/editar: validações, money → centavos, chaveRef ausente,
//    refresh pós-gravacao
// ---------------------------------------------------------------------------

it("criação exige nome e tipo do enum; custo em reais vira centavos no body; chaveRef jamais entra; lista atualiza pós-gravacao", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-novo-provedor"))
  const confirmar = await screen.findByTestId("botao-confirmar-form")
  expect(confirmar).toBeDisabled() // nome vazio

  fireEvent.change(screen.getByTestId("input-nome"), { target: { value: "HeyGen novo" } })
  expect(screen.getByTestId("botao-confirmar-form")).toBeDisabled() // falta tipo enum

  fireEvent.click(screen.getByTestId("chip-tipo-video"))
  expect(screen.getByTestId("botao-confirmar-form")).toBeEnabled()

  // money BRL: FieldMoney parseia "2,5" → 2,5 reais → 250 centavos no body
  fireEvent.change(screen.getByLabelText("Custo unitário"), { target: { value: "2,5" } })
  fireEvent.change(screen.getByTestId("input-unidade"), { target: { value: "segundo" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  await waitFor(() =>
    expect(
      chamadas.some((c) => c.method === "POST" && c.path === "/marketingglobal/provedores_modelos"),
    ).toBe(true),
  )
  const criacao = chamadas.find((c) => c.method === "POST" && c.path === "/marketingglobal/provedores_modelos")!
  expect(criacao.body).toEqual({
    nome: "HeyGen novo",
    tipo: "video",
    ativo: true,
    custoUnitarioCentavos: 250,
    unidadeCusto: "segundo",
  })
  expect(criacao.body).not.toHaveProperty("chaveRef")

  // refresh pós-gravacao: a nova linha aparece na grade
  await waitFor(() => expect(screen.getByTestId("linha-provedor-26")).toBeInTheDocument())
  expect(screen.getByTestId("custo-provedor-26")).toHaveTextContent(/R\$\s*2,50/)
  esperarZeroSegredoNoFront()
})

it("custo negativo bloqueia o submit com mensagem de validação", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-novo-provedor"))
  fireEvent.change(await screen.findByTestId("input-nome"), { target: { value: "Ruim" } })
  fireEvent.click(screen.getByTestId("chip-tipo-llm"))
  fireEvent.change(screen.getByLabelText("Custo unitário"), { target: { value: "-5" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  await waitFor(() => expect(screen.getByTestId("erro-form")).toHaveTextContent(/maior ou igual a zero/))
  expect(
    chamadas.filter((c) => c.method === "POST" && c.path.startsWith("/marketingglobal/")),
  ).toHaveLength(0)
})

it("edição pré-preenche com dados da linha (nunca com segredo), envia PUT sem chaveRef e reflete na grade", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-editar-21"))
  const nome = await screen.findByTestId("input-nome")
  expect(nome).toHaveValue("GPT-Image (primary)")
  expect(screen.getByTestId("chip-tipo-image")).toHaveClass("MuiChip-colorPrimary")
  // exibição do custo na modal é money pt-BR (12,50 reais ← 1250 centavos);
  // Intl usa NBSP entre "R$" e o número — normalizado para comparação
  expect((screen.getByLabelText("Custo unitário") as HTMLInputElement).value.replace(/\u00a0/g, " ")).toBe("R$ 12,50")
  // `data-testid` vai para a raiz do Switch; o estado mora no input interno
  const switchInput = screen.getByTestId("switch-ativo").querySelector('input[role="switch"]')
  expect(switchInput).toBeInTheDocument()
  expect(switchInput).toBeChecked()
  // chave/ponteiro não aparecem no formulário de edição
  esperarZeroSegredoNoFront()

  fireEvent.change(nome, { target: { value: "GPT-Image (primary) v2" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  await waitFor(() =>
    expect(
      chamadas.some((c) => c.method === "PUT" && c.path === "/marketingglobal/provedores_modelos/21"),
    ).toBe(true),
  )
  const edicao = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/provedores_modelos/21")!
  const corpo = edicao.body as Record<string, unknown>
  expect(corpo.nome).toBe("GPT-Image (primary) v2")
  expect(corpo.custoUnitarioCentavos).toBe(1250)
  expect(corpo).not.toHaveProperty("chaveRef")

  await waitFor(() => expect(screen.getByTestId("nome-provedor-21")).toHaveTextContent("v2"))
  esperarZeroSegredoNoFront()
})

it("exclusão confirma e a linha sai da grade (CRUD DELETE + refresh)", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-excluir-23"))
  fireEvent.click(await screen.findByTestId("botao-confirmar-excluir"))

  await waitFor(() =>
    expect(
      chamadas.some((c) => c.method === "DELETE" && c.path === "/marketingglobal/provedores_modelos/23"),
    ).toBe(true),
  )
  await waitFor(() => expect(screen.queryByTestId("linha-provedor-23")).toBeNull())
})

// ---------------------------------------------------------------------------
// 5. Perfis e sessão
// ---------------------------------------------------------------------------

it("operador edita o cadastro mas não toca no cofre; visualizador é somente leitura", async () => {
  montarBundle()
  montarAuth("operador")
  await renderizar()

  expect(screen.getByTestId("botao-editar-21")).toBeEnabled()
  expect(screen.getByTestId("botao-novo-provedor")).toBeEnabled()
  // ações do cofre são admin-only no backend — desabilitadas aqui
  expect(screen.getByTestId("botao-chave-21")).toBeDisabled()
  expect(screen.getByTestId("botao-rotacionar-21")).toBeDisabled()
})

it("visualizador: aviso de somente-leitura e nenhuma ação de escrita habilitada", async () => {
  montarBundle()
  montarAuth("visualizador")
  await renderizar()

  expect(screen.getByTestId("aviso-somente-leitura")).toBeInTheDocument()
  expect(screen.getByTestId("botao-novo-provedor")).toBeDisabled()
  expect(screen.getByTestId("botao-editar-21")).toBeDisabled()
  expect(screen.getByTestId("botao-excluir-21")).toBeDisabled()
  expect(screen.getByTestId("botao-chave-21")).toBeDisabled()
  // leitura do status continua visível
  expect(screen.getByTestId("status-chave-21")).toHaveTextContent(/definida — v3/)
})

it("sem sessão de API: tela degrada com aviso, sem chamar endpoints e sem crash", async () => {
  montarAuth()
  // sem bundle: useApi devolve undefined
  render(
    <BibliotecaThemeProvider>
      <ProvedoresScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("erro-carga")).toHaveTextContent("Sessão indisponível"))
  expect(screen.queryByTestId("grade-provedores")).toBeNull()
})

// ---------------------------------------------------------------------------
// 6. Regra faceless/escopo: o grid nunca renderiza o ponteiro nem valor cru
// ---------------------------------------------------------------------------

it("nem a modal nem a grade contêm o ponteiro chaveRef em texto ou atributo", async () => {
  montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-chave-21"))
  await screen.findByTestId("input-chave")
  const html = document.body.innerHTML
  expect(html).not.toContain(MARCA_DO_PONTEIRO)
  expect(html).not.toContain("chaveRef")
  expect(within(screen.getByTestId("grade-provedores")).getByText("Chave (cofre)")).toBeInTheDocument()
})
