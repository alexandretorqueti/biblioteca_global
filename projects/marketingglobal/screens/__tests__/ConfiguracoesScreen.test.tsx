// @vitest-environment jsdom
/**
 * Testes da ConfiguracoesScreen (macro #11, subtarefa 5) — Configurações ›
 * Parâmetros & Brand Kit.
 *
 * Padrão de mock dos testes de tela do monorepo (Provedores/Agentes/Contas):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path com estado vivo
 * (criar/editar/excluir refletem na grade pós-refresh, como no CRUD real — a
 * coluna `valor` é json, então o "banco" guarda o valor JS já parseado que a
 * tela envia no corpo).
 *
 * Cobertura dos critérios de aceite:
 * - config.ts ↔ config.json ↔ registry: 'configuracoes' virou tela custom
 *   registrada, coexistindo com a declaração cadastro de referência
 *   'configuracoes_cadastro' (precedente Provedores/Agentes);
 * - grade: chave, chip de chave canônica, preview do valor json, ordenação
 *   mais-recente-primeiro;
 * - editor brandkit: prefill a partir do registro, cor não-hex bloqueada com
 *   erro claro (nenhum PUT), merge preserva campos extras (logoUrl), grade
 *   reabre com o valor correto (persistência de json válido estruturado);
 * - editor voz: obrigatória, voz do fundador BLOQUEADA (faceless), velocidade
 *   fora da faixa bloqueada, `idioma: "pt-BR"` fixo no valor salvo;
 * - editor termos: chips pré-preenchidos (trim), adicionar (botão e Enter),
 *   vazio/duplicado barrados com aviso, remover, texto em digitação entra no
 *   save, lista vazia salvável com aviso do fallback documentado, e o aviso
 *   de efeito imediato no validador (sem deploy) visível;
 * - chave desconhecida: editor JSON — inválido bloqueia no form com erro
 *   claro (nenhum POST/PUT), válido salva parseado, vazio salva null, string
 *   json do banco tolerada e regravada como json de verdade;
 * - unicidade de chave: colisão local barrada ANTES de chamar a API; 409 do
 *   backend (configuracoes_chave_unica) vira mensagem amigável e o modal
 *   permanece aberto;
 * - exclusão com confirmação → DELETE reflete na grade (aviso canônico na
 *   confirmação de chave canônica);
 * - perfil visualizador em modo leitura; sem sessão não quebra.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import ConfiguracoesScreen from "../ConfiguracoesScreen"
import { customScreens } from "../registry"
import { config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__cfgBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__cfgAuth ?? null,
}))

declare global {
  var __cfgBundle: { http: { request: unknown } } | undefined
  var __cfgAuth: { projeto: { slug: string; perfil: string } } | null
}

// ---------------------------------------------------------------------------
// Massa (linhas camelCase do CRUD genérico — espelho schema.ts/configuracoes;
// ids 41+ não colidem com os demais testes do projeto; colisão de id entre
// arquivos nunca aconteceu e cada arquivo mantém seu store próprio)
// ---------------------------------------------------------------------------

interface ConfigMassa {
  id: number
  chave: string
  valor: unknown
  descricao: string | null
}

const CONFIG_MASSA: ConfigMassa[] = [
  {
    id: 41,
    chave: "brandkit",
    valor: {
      paleta: { primaria: "#0E7C7B", fundo: "#FFFFFF" },
      fontes: { titulo: "Inter" },
      tom: "direto, técnico, sem enrolação",
      logoUrl: "https://cdn.global/logo.png",
    },
    descricao: "Identidade visual das peças",
  },
  { id: 42, chave: "voz_tts_padrao", valor: { voz: "nova-brazil-1", idioma: "pt-BR" }, descricao: "Voz default do TTS" },
  { id: 43, chave: "termos_bloqueados", valor: ["clone de rosto", " sotaque "], descricao: "Extras do faceless" },
  { id: 44, chave: "limites", valor: { max_itens: 50 }, descricao: null },
  // mysql2 pode entregar a coluna json como STRING — a tela precisa tolerar.
  { id: 45, chave: "retry_backoff_ms", valor: "[1000, 2000]", descricao: "string json" },
]

interface BundleFake {
  request: ReturnType<typeof vi.fn>
  vivas: ConfigMassa[]
}

function montarBundle(opts: { comBundle?: boolean } = {}): BundleFake {
  const vivas = CONFIG_MASSA.map((c) =>
    typeof c.valor === "object" && c.valor !== null ? { ...c, valor: structuredClone(c.valor) } : { ...c },
  )
  let proximoId = 46
  const request = vi.fn(async (method: string, path: string, reqOpts?: { body?: unknown }) => {
    // ---- listagem (CRUD genérico, pageSize máx 100) ------------------------
    if (method === "GET" && path === "/marketingglobal/configuracoes") {
      const itens = vivas
        .map((v) => ({ ...v }))
        .sort((a, b) => Number(b.id) - Number(a.id))
      return { items: itens, total: itens.length, page: 1, pageSize: 100 }
    }
    // ---- criação -------------------------------------------------------------
    if (method === "POST" && path === "/marketingglobal/configuracoes") {
      const body = (reqOpts?.body ?? {}) as Record<string, unknown>
      const chave = String(body.chave ?? "")
      const norma = chave.trim().toLowerCase()
      if (vivas.some((v) => String(v.chave).trim().toLowerCase() === norma)) {
        // espelha ER_DUP_ENTRY → 409 do CRUD genérico (configuracoes_chave_unica)
        throw Object.assign(new Error("Registro duplicado"), { status: 409 })
      }
      const novo: ConfigMassa = {
        id: proximoId++,
        chave,
        valor: body.valor ?? null,
        descricao: typeof body.descricao === "string" ? body.descricao : null,
      }
      vivas.push(novo)
      return { ...novo }
    }
    // ---- edição (PUT parcial do CRUD genérico) -------------------------------
    const put = path.match(/^\/marketingglobal\/configuracoes\/(\d+)$/)
    if (method === "PUT" && put) {
      const linha = vivas.find((v) => v.id === Number(put[1]))
      if (!linha) throw new Error(`linha ${put[1]} não existe`)
      const body = (reqOpts?.body ?? {}) as Record<string, unknown>
      if (typeof body.chave === "string") {
        const norma = body.chave.trim().toLowerCase()
        if (
          vivas.some((v) => v.id !== linha.id && String(v.chave).trim().toLowerCase() === norma)
        ) {
          throw Object.assign(new Error("Registro duplicado"), { status: 409 })
        }
        linha.chave = body.chave
      }
      if ("valor" in body) linha.valor = body.valor
      if ("descricao" in body) linha.descricao = typeof body.descricao === "string" ? body.descricao : null
      return { ...linha }
    }
    // ---- exclusão -------------------------------------------------------------
    if (method === "DELETE" && put) {
      const idx = vivas.findIndex((v) => v.id === Number(put[1]))
      if (idx >= 0) vivas.splice(idx, 1)
      return { ok: true }
    }
    throw new Error(`chamada inesperada: ${method} ${path}`)
  })
  if (opts.comBundle !== false) {
    globalThis.__cfgBundle = { http: { request } }
  }
  return { request, vivas }
}

function montarAuth(perfil = "admin"): void {
  globalThis.__cfgAuth = { projeto: { slug: "marketingglobal", perfil } }
}

async function renderizar(): Promise<BundleFake> {
  const fake = montarBundle()
  render(
    <BibliotecaThemeProvider>
      <ConfiguracoesScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("linha-config-41")).toBeInTheDocument())
  return fake
}

/** Abre o modal de edição de uma linha e espera o editor da chave aparecer. */
async function editar(id: number): Promise<void> {
  fireEvent.click(screen.getByTestId(`botao-editar-${String(id)}`))
  await waitFor(() => expect(screen.getByTestId("input-chave")).toBeInTheDocument())
}

/** Preenche editor brandkit a partir do modal aberto. */
async function ateEditorBrandKit(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId("editor-brandkit")).toBeInTheDocument())
}
async function ateEditorVoz(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId("editor-voz")).toBeInTheDocument())
}
async function ateEditorTermos(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId("editor-termos")).toBeInTheDocument())
}
async function ateEditorJson(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId("editor-json")).toBeInTheDocument())
}

function setCampo(testid: string, valor: string): void {
  fireEvent.change(screen.getByTestId(testid), { target: { value: valor } })
}

async function salvar(): Promise<void> {
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
}

/** Última chamada PUT/POST para a linha/corpo correspondente. */
function corpoEnviado(request: ReturnType<typeof vi.fn>, method: string, path: string): Record<string, unknown> {
  const chamada = request.mock.calls
    .slice()
    .reverse()
    .find(([m, p]) => m === method && p === path)
  if (!chamada) throw new Error(`nenhuma chamada ${method} ${path}`)
  return (chamada[2] as { body?: Record<string, unknown> })?.body ?? {}
}

beforeEach(() => {
  montarAuth()
})

afterEach(() => {
  globalThis.__cfgBundle = undefined
  globalThis.__cfgAuth = null
})

// ---------------------------------------------------------------------------
// Registro & declaração
// ---------------------------------------------------------------------------

it("config.ts/config.json/registry: configuracoes vira tela custom com cadastro de referência (subtarefa 5)", () => {
  expect(customScreens["marketingglobal-configuracoes"]).toBe(ConfiguracoesScreen)
  const grupo = config.groups?.find((g) => g.id === "configuracoes")
  const item = grupo?.items?.find((i) => i.id === "configuracoes")
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-configuracoes" })
  expect(item?.label).toBe("Parâmetros & Brand Kit")

  // a declaração cadastro genérico permanece como referência, com os campos
  // que a tela honra ao gravar as mesmas colunas
  const ref = grupo?.items?.find((i) => i.id === "configuracoes_cadastro")
  expect(ref?.screen.kind).toBe("cadastro")
  if (ref?.screen.kind !== "cadastro") throw new Error("referência deveria ser cadastro")
  expect(ref.screen.resource).toBe("configuracoes")
  const campos = (ref.screen.fields ?? []).map((f) => [f.name, f.type, f.required])
  expect(campos).toEqual([
    ["chave", "text", true],
    ["valor", "json", false],
    ["descricao", "text", false],
  ])

  // as duas fontes de verdade continuam em sync
  expect(configJson).toEqual(JSON.parse(JSON.stringify(config)))
})

// ---------------------------------------------------------------------------
// Grade
// ---------------------------------------------------------------------------

it("grade: linhas, chips de chave canônica, preview json e ordenação mais-recente-primeiro", async () => {
  await renderizar()
  const grade = screen.getByTestId("grade-configuracoes")
  expect(within(grade).getByTestId("chave-config-45")).toHaveTextContent("retry_backoff_ms")
  expect(within(grade).getByTestId("chave-config-41")).toHaveTextContent("brandkit")

  // canônicas ganham chip com rótulo amigável; demais ganham "JSON livre"
  expect(screen.getByTestId("chip-canonical-41")).toHaveTextContent("Brand Kit")
  expect(screen.getByTestId("chip-canonical-42")).toHaveTextContent("Voz TTS")
  expect(screen.getByTestId("chip-canonical-43")).toHaveTextContent("Termos bloqueados")
  expect(screen.getByTestId("chip-livre-44")).toHaveTextContent("JSON livre")
  expect(screen.getByTestId("chip-livre-45")).toHaveTextContent("JSON livre")

  // preview do valor (json) — inclusive vindo como string do banco
  expect(screen.getByTestId("valor-preview-41")).toHaveTextContent("#0E7C7B")
  expect(screen.getByTestId("valor-preview-45")).toHaveTextContent("1000")

  // ordenação id desc: 45 antes de 44, 44 antes de 41...
  const linhas = screen.getAllByTestId(/^linha-config-/)
  expect(linhas.map((l) => l.getAttribute("data-testid"))).toEqual([
    "linha-config-45",
    "linha-config-44",
    "linha-config-43",
    "linha-config-42",
    "linha-config-41",
  ])
})

// ---------------------------------------------------------------------------
// Editor estruturado: brandkit
// ---------------------------------------------------------------------------

it("brandkit: prefill, cor não-hex bloqueia sem chamar API, save grava json válido preservando extras, grade reabre com o valor correto", async () => {
  const fake = await renderizar()

  await editar(41)
  await ateEditorBrandKit()
  // prefill a partir do registro
  expect(screen.getByTestId("input-paleta-primaria")).toHaveValue("#0E7C7B")
  expect(screen.getByTestId("input-paleta-fundo")).toHaveValue("#FFFFFF")
  expect(screen.getByTestId("input-fonte-titulo")).toHaveValue("Inter")
  expect(screen.getByTestId("input-tom-marca")).toHaveValue("direto, técnico, sem enrolação")

  // cor inválida: erro claro no form, NENHUMA gravação
  setCampo("input-paleta-primaria", "vermelho")
  await salvar()
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form")).toHaveTextContent('Cor "Primária" precisa ser hex no formato #RGB ou #RRGGBB')
  expect(fake.request).not.toHaveBeenCalledWith("PUT", "/marketingglobal/configuracoes/41", expect.anything())

  // corrige e salva: hex válido, fonte corpo nova, extras preservados
  setCampo("input-paleta-primaria", "#FF0000")
  setCampo("input-fonte-corpo", "Roboto")
  await salvar()
  await waitFor(() => expect(screen.queryByTestId("erro-form")).not.toBeInTheDocument())
  const corpo = corpoEnviado(fake.request, "PUT", "/marketingglobal/configuracoes/41")
  expect(corpo.chave).toBe("brandkit")
  const valor = corpo.valor as Record<string, unknown>
  expect(valor.paleta).toEqual({ primaria: "#FF0000", fundo: "#FFFFFF" }) // merge, sem slot fantasma
  expect(valor.fontes).toEqual({ titulo: "Inter", corpo: "Roboto" })
  expect(valor.tom).toBe("direto, técnico, sem enrolação")
  expect(valor.logoUrl).toBe("https://cdn.global/logo.png") // campo extra documentado preservado
  expect(corpo.descricao).toBe("Identidade visual das peças")

  // grade reabre com o valor correto (persistência de json estruturado)
  await waitFor(() => expect(screen.getByTestId("valor-preview-41")).toHaveTextContent("#FF0000"))
  await editar(41)
  await ateEditorBrandKit()
  expect(screen.getByTestId("input-paleta-primaria")).toHaveValue("#FF0000")
  expect(screen.getByTestId("input-fonte-corpo")).toHaveValue("Roboto")
})

it("brandkit novo em branco: recusa gravação vazia com orientação clara (para remover, exclua na grade)", async () => {
  const fake = await renderizar()
  fireEvent.click(screen.getByTestId("botao-nova-configuracao"))
  await waitFor(() => expect(screen.getByTestId("input-chave")).toBeInTheDocument())
  setCampo("input-chave", "brandkit")
  await ateEditorBrandKit()
  await salvar()
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form")).toHaveTextContent("Preencha ao menos um campo do brand kit")
  expect(fake.request).not.toHaveBeenCalledWith("POST", "/marketingglobal/configuracoes", expect.anything())
})

// ---------------------------------------------------------------------------
// Editor estruturado: voz_tts_padrao
// ---------------------------------------------------------------------------

it("voz: prefill, fundador bloqueado (faceless), vazia bloqueada, velocidade fora da faixa bloqueada, save sempre pt-BR", async () => {
  const fake = await renderizar()
  await editar(42)
  await ateEditorVoz()
  expect(screen.getByTestId("input-voz-padrao")).toHaveValue("nova-brazil-1")

  // vazia
  setCampo("input-voz-padrao", "   ")
  await salvar()
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form")).toHaveTextContent("Voz padrão é obrigatória")

  // voz do fundador — regra faceless de código, não de confiança
  setCampo("input-voz-padrao", "Clone da Voz do Alexandre")
  await salvar()
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form")).toHaveTextContent("voz do fundador é bloqueada")

  // velocidade fora da faixa
  setCampo("input-voz-padrao", "jorge-brazil")
  setCampo("input-voz-velocidade", "3")
  await salvar()
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form")).toHaveTextContent("Velocidade deve ser número entre 0.5 e 2")

  // válido: idioma fixo pt-BR no valor gravado, velocidade parseada
  setCampo("input-voz-velocidade", "1,1")
  await salvar()
  await waitFor(() => expect(screen.queryByTestId("erro-form")).not.toBeInTheDocument())
  const corpo = corpoEnviado(fake.request, "PUT", "/marketingglobal/configuracoes/42")
  expect(corpo.valor).toEqual({ voz: "jorge-brazil", idioma: "pt-BR", velocidade: 1.1 })
})

// ---------------------------------------------------------------------------
// Editor estruturado: termos_bloqueados
// ---------------------------------------------------------------------------

it("termos: chips preenchidos com trim, avisos (imediato + fallback) visíveis, adicionar/remover, vazio e duplicado barrados", async () => {
  await renderizar()
  await editar(43)
  await ateEditorTermos()

  // aviso explícito de effect imediato (critério de aceite)
  expect(screen.getByTestId("aviso-termos-imediatos")).toHaveTextContent("sem deploy")
  // lista vazia mantém o fallback documentado — exibido na UI
  expect(screen.getByTestId("aviso-fallback-termos")).toHaveTextContent("rosto do fundador")
  expect(screen.getByTestId("aviso-fallback-termos")).toHaveTextContent("voz do Alexandre")

  // prefill com trim do valor do banco
  expect(screen.getByTestId("chip-termo-0")).toHaveTextContent("clone de rosto")
  expect(screen.getByTestId("chip-termo-1")).toHaveTextContent("sotaque")

  // termo vazio: barrado no editor, lista não muda
  setCampo("input-novo-termo", "   ")
  fireEvent.click(screen.getByTestId("botao-adicionar-termo"))
  expect(screen.getByTestId("aviso-termo-invalido")).toHaveTextContent("não pode ser vazio")
  expect(screen.queryByTestId("chip-termo-2")).not.toBeInTheDocument()

  // duplicado insensível a caixa/acentos
  setCampo("input-novo-termo", "Clone de Rosto")
  fireEvent.click(screen.getByTestId("botao-adicionar-termo"))
  expect(screen.getByTestId("aviso-termo-invalido")).toHaveTextContent("duplicado")

  // adicionar via Enter
  setCampo("input-novo-termo", "marca d'água")
  fireEvent.keyDown(screen.getByTestId("input-novo-termo"), { key: "Enter" })
  await waitFor(() => expect(screen.getByTestId("chip-termo-2")).toHaveTextContent("marca d'água"))

  // remover o primeiro chip
  fireEvent.click(within(screen.getByTestId("chip-termo-0")).getByTestId("DeleteOutlineRoundedIcon"))
  await waitFor(() => expect(screen.queryByTestId("chip-termo-2")).not.toBeInTheDocument())
  expect(screen.getByTestId("chip-termo-0")).toHaveTextContent("sotaque")
})

it("termos: save grava array exato (texto em digitação incluído), e lista vazia é salva com fallback preservado", async () => {
  const fake = await renderizar()
  await editar(43)
  await ateEditorTermos()

  // remove tudo
  fireEvent.click(within(screen.getByTestId("chip-termo-0")).getByTestId("DeleteOutlineRoundedIcon"))
  fireEvent.click(within(screen.getByTestId("chip-termo-0")).getByTestId("DeleteOutlineRoundedIcon"))
  await waitFor(() => expect(screen.getByTestId("termos-vazios")).toBeInTheDocument())

  // lista vazia é estado válido — salva sem erro (fallback documentado segue ativo)
  await salvar()
  await waitFor(() => expect(screen.queryByTestId("erro-form")).not.toBeInTheDocument())
  const putVazio = corpoEnviado(fake.request, "PUT", "/marketingglobal/configuracoes/43")
  expect(putVazio.valor).toEqual([])
  await waitFor(() => expect(screen.getByTestId("valor-preview-43")).toHaveTextContent("[]"))

  // reabre, adiciona chips e texto em digitação; nada digitado se perde
  await editar(43)
  await ateEditorTermos()
  setCampo("input-novo-termo", "rosto do alexandre")
  fireEvent.click(screen.getByTestId("botao-adicionar-termo"))
  await waitFor(() => expect(screen.getByTestId("chip-termo-0")).toBeInTheDocument())
  setCampo("input-novo-termo", "assinatura do fundador") // digitado SEM apertar adicionar
  await salvar()
  await waitFor(() => expect(screen.queryByTestId("erro-form")).not.toBeInTheDocument())
  const putCheio = corpoEnviado(fake.request, "PUT", "/marketingglobal/configuracoes/43")
  expect(putCheio.valor).toEqual(["rosto do alexandre", "assinatura do fundador"])
})

// ---------------------------------------------------------------------------
// Chave desconhecida: editor JSON
// ---------------------------------------------------------------------------

it("chave desconhecida: JSON inválido bloqueia no form com erro claro (sem PUT); válido salva parseado", async () => {
  const fake = await renderizar()
  await editar(44)
  await ateEditorJson()

  // prefill pretty-print do json do banco
  expect(screen.getByTestId("input-json-valor")).toHaveValue('{\n  "max_itens": 50\n}')

  setCampo("input-json-valor", '{ max_itens: 50,, }')
  await salvar()
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form")).toHaveTextContent("JSON inválido na aba Valor")
  expect(fake.request).not.toHaveBeenCalledWith("PUT", "/marketingglobal/configuracoes/44", expect.anything())

  setCampo("input-json-valor", '{ "max_itens": 80 }')
  await salvar()
  await waitFor(() => expect(screen.queryByTestId("erro-form")).not.toBeInTheDocument())
  const corpo = corpoEnviado(fake.request, "PUT", "/marketingglobal/configuracoes/44")
  expect(corpo.valor).toEqual({ max_itens: 80 }) // objeto parseado, nunca string duplamente codificada
})

it("string json vinda do banco é tolerada, exibida parseada e regravada como json de verdade", async () => {
  const fake = await renderizar()
  await editar(45)
  await ateEditorJson()
  expect(screen.getByTestId("input-json-valor")).toHaveValue("[\n  1000,\n  2000\n]")
  await salvar()
  await waitFor(() => expect(screen.queryByTestId("erro-form")).not.toBeInTheDocument())
  const corpo = corpoEnviado(fake.request, "PUT", "/marketingglobal/configuracoes/45")
  expect(corpo.valor).toEqual([1000, 2000])
})

it("nova chave desconhecida com JSON vazio grava valor nulo", async () => {
  const fake = await renderizar()
  fireEvent.click(screen.getByTestId("botao-nova-configuracao"))
  await waitFor(() => expect(screen.getByTestId("input-chave")).toBeInTheDocument())
  setCampo("input-chave", "flag_beta")
  await ateEditorJson()
  setCampo("input-descricao", "feature flag sem valor definido")
  await salvar()
  await waitFor(() => expect(screen.getByTestId("linha-config-46")).toBeInTheDocument())
  const corpo = corpoEnviado(fake.request, "POST", "/marketingglobal/configuracoes")
  expect(corpo).toEqual({ chave: "flag_beta", valor: null, descricao: "feature flag sem valor definido" })
})

// ---------------------------------------------------------------------------
// Unicidade de chave
// ---------------------------------------------------------------------------

it("chave duplicada: colisão local barrada ANTES da API; 409 do backend vira mensagem clara e modal continua aberto", async () => {
  const fake = await renderizar()

  // 1) contra as linhas carregadas: nenhum POST acontece
  fireEvent.click(screen.getByTestId("botao-nova-configuracao"))
  await waitFor(() => expect(screen.getByTestId("input-chave")).toBeInTheDocument())
  setCampo("input-chave", "BRANDKIT") // mesma normalização do índice único
  await salvar()
  await waitFor(() => expect(screen.getByTestId("erro-form")).toBeInTheDocument())
  expect(screen.getByTestId("erro-form")).toHaveTextContent("chave é única")
  const postsAntes = fake.request.mock.calls.filter(([m]) => m === "POST").length
  expect(postsAntes).toBe(0)

  // 2) corrida: linha criada fora da tela (estado local desatualizado) → 409 real
  fake.vivas.push({ id: 99, chave: "campanha_padrao", valor: "global", descricao: null })
  setCampo("input-chave", "campanha_padrao")
  await salvar()
  await waitFor(() =>
    expect(screen.getByTestId("erro-form")).toHaveTextContent(
      'já existe uma configuração com a chave "campanha_padrao"',
    ),
  )
  // modal permanece aberto para corrigir sem perder o formulário
  expect(screen.getByTestId("input-chave")).toBeInTheDocument()
  expect(screen.getByTestId("botao-confirmar-form")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// Exclusão
// ---------------------------------------------------------------------------

it("exclusão: confirmação com aviso canônico, DELETE reflete na grade; cancelamento não chama API", async () => {
  const fake = await renderizar()

  // cancelar não exclui
  fireEvent.click(screen.getByTestId("botao-excluir-45"))
  await waitFor(() => expect(screen.getByTestId("excluir-alvo")).toBeInTheDocument())
  fireEvent.click(screen.getByTestId("botao-cancelar-excluir"))
  expect(fake.request).not.toHaveBeenCalledWith("DELETE", "/marketingglobal/configuracoes/45", expect.anything())

  // confirmar exclui (chave desconhecida: sem aviso canônico)
  fireEvent.click(screen.getByTestId("botao-excluir-45"))
  await waitFor(() => expect(screen.getByTestId("excluir-alvo")).toBeInTheDocument())
  expect(screen.queryByTestId("excluir-aviso-canonical")).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId("botao-confirmar-excluir"))
  await waitFor(() => expect(screen.queryByTestId("linha-config-45")).not.toBeInTheDocument())
  expect(fake.request).toHaveBeenCalledWith(
    "DELETE",
    "/marketingglobal/configuracoes/45",
    expect.objectContaining({ auth: "access" }),
  )

  // chave canônica: confirmação explica a consequência no validador
  fireEvent.click(screen.getByTestId("botao-excluir-43"))
  await waitFor(() => expect(screen.getByTestId("excluir-aviso-canonical")).toBeInTheDocument())
  expect(screen.getByTestId("excluir-aviso-canonical")).toHaveTextContent("fallback documentado")
  fireEvent.click(screen.getByTestId("botao-cancelar-excluir"))
  expect(screen.getByTestId("linha-config-43")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// Modos de leitura / sessão ausente
// ---------------------------------------------------------------------------

it("perfil visualizador: somente leitura (novo/editar/excluir desabilitados, aviso visível)", async () => {
  globalThis.__cfgAuth = { projeto: { slug: "marketingglobal", perfil: "visualizador" } }
  const fake = montarBundle()
  render(
    <BibliotecaThemeProvider>
      <ConfiguracoesScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("linha-config-41")).toBeInTheDocument())
  expect(screen.getByTestId("aviso-somente-leitura")).toBeInTheDocument()
  expect(screen.getByTestId("botao-nova-configuracao")).toBeDisabled()
  expect(screen.getByTestId("botao-editar-41")).toBeDisabled()
  expect(screen.getByTestId("botao-excluir-41")).toBeDisabled()
  expect(fake.request).toHaveBeenCalledTimes(1) // só a listagem
})

it("sem sessão (bundle ausente): erro de carga amigável sem chamadas e sem crash", async () => {
  montarBundle({ comBundle: false })
  render(
    <BibliotecaThemeProvider>
      <ConfiguracoesScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("erro-carga")).toBeInTheDocument())
  expect(screen.getByTestId("erro-carga")).toHaveTextContent("Sessão indisponível")
  expect(screen.queryByTestId("grade-configuracoes")).not.toBeInTheDocument()
})
