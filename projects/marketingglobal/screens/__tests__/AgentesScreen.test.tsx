// @vitest-environment jsdom
/**
 * Testes da AgentesScreen (macro #11, subtarefa 4) — Configurações › Agentes.
 *
 * Padrão de mock dos testes de tela do monorepo (Provedores/Contas):
 * `useApi`/`useAuth` mockados via globalThis; a tela só fala com a API por
 * `bundle.http.request`, despachado aqui por method+path com estado vivo
 * (criar/editar/alternar/excluir refletem na grade pós-refresh, como no CRUD
 * real).
 *
 * Cobertura dos critérios de aceite:
 * - config.ts ↔ config.json ↔ registry: 'agentes_config' no grupo
 *   `configuracoes` como tela custom registrada, coexistindo com a declaração
 *   cadastro de referência 'agentes_config_cadastro' (nome/agenteId required,
 *   modeloDefaultId multipleChoice de provedores_modelos — precedente
 *   Provedores/Kanban);
 * - grade: nome, ID externo, Modelo padrão rotulado do catálogo (com aviso
 *   "(inativo)" quando o default aponta para modelo inativo), chip Ativo/
 *   Inativo, ordenação mais-recente-primeiro;
 * - seletor "Modelo padrão" lista APENAS modelos ativos (inativo some da lista
 *   em "novo"; ao editar, o valor atual inativo aparece DESABILITADO e é
 *   preservado no PUT se não for trocado);
 * - validações: required nome/agenteId com mensagem clara antes de qualquer
 *   POST; modelo fora do conjunto ativo bloqueado no front;
 * - unicidade de agenteId: 409 do backend (ER_DUP_ENTRY → "Registro
 *   duplicado") vira mensagem amigável apontando o campo, modal permanece
 *   aberta (POST e PUT);
 * - ativar/desativar via PUT parcial {ativo} reflete na grade;
 * - exclusão com confirmação → DELETE;
 * - perfil visualizador em modo leitura; sem sessão não quebra.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import AgentesScreen from "../AgentesScreen"
import { customScreens } from "../registry"
import { config } from "../../config"
import configJson from "../../config.json"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__agBundle ?? undefined,
}))
vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => globalThis.__agAuth ?? null,
}))

declare global {
  var __agBundle: { http: { request: unknown } } | undefined
  var __agAuth: { projeto: { slug: string; perfil: string } } | null
}

// ---------------------------------------------------------------------------
// Massas (linhas camelCase do CRUD genérico — espelho schema.ts/agentes_config
// e provedores_modelos; ids não colidem com os demais testes do projeto)
// ---------------------------------------------------------------------------

interface AgenteMassa {
  id: number
  nome: string
  agenteId: string
  modeloDefaultId: number | null
  ativo: boolean | null
}

interface ModeloMassa {
  id: number
  nome: string
  tipo: string | null
  ativo: boolean | null
}

const MODELOS_MASSA: ModeloMassa[] = [
  { id: 21, nome: "GPT-Image (primary)", tipo: "image", ativo: true },
  { id: 22, nome: "TTS pt-BR", tipo: "tts", ativo: true },
  { id: 23, nome: "FLUX dev", tipo: "image", ativo: false },
  { id: 24, nome: "Sora pontual", tipo: "video", ativo: true },
]

const AGENTES_MASSA: AgenteMassa[] = [
  { id: 31, nome: "Roteirista", agenteId: "roteirista-v1", modeloDefaultId: 21, ativo: true },
  { id: 32, nome: "Editor", agenteId: "editor-v1", modeloDefaultId: null, ativo: true },
  // Default aponta para modelo INATIVO (23): coluna sinaliza, modal preserva.
  { id: 33, nome: "Locutor", agenteId: "locutor-v1", modeloDefaultId: 23, ativo: true },
  { id: 34, nome: "Triagem", agenteId: "triagem-v1", modeloDefaultId: 22, ativo: false },
]

// ---------------------------------------------------------------------------
// Bundle falso com estado (espelha CRUD genérico: páginas, PUT parcial,
// unique de agente_id → ConflictException 409 "Registro duplicado")
// ---------------------------------------------------------------------------

interface Overrides {
  /** se falso, não há bundle (sem sessão de API). */
  comBundle?: boolean
}

interface Chamada {
  method: string
  path: string
  body?: unknown
}

function montarBundle(overrides: Overrides = {}): { request: ReturnType<typeof vi.fn>; chamadas: Chamada[] } {
  const vivas: AgenteMassa[] = AGENTES_MASSA.map((a) => ({ ...a }))
  let proximoId = 35

  const chamadas: Chamada[] = []
  const request = vi.fn(async (method: string, path: string, opts?: { query?: Record<string, string | number>; body?: unknown }) => {
    chamadas.push({ method, path, body: opts?.body })

    // ---- CRUD genérico de agentes_config -----------------------------------
    if (method === "GET" && path === "/marketingglobal/agentes_config") {
      return { items: vivas.map((a) => ({ ...a })), total: vivas.length, page: 1, pageSize: 100 }
    }
    if (method === "POST" && path === "/marketingglobal/agentes_config") {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      const agenteId = String(body.agenteId ?? "")
      if (vivas.some((a) => a.agenteId === agenteId)) {
        // Back real: ER_DUP_ENTRY → ConflictException("Registro duplicado").
        throw Object.assign(new Error("Conflito"), { status: 409, message: "Registro duplicado" })
      }
      const novo: AgenteMassa = {
        id: proximoId++,
        nome: String(body.nome ?? ""),
        agenteId,
        modeloDefaultId: typeof body.modeloDefaultId === "number" ? body.modeloDefaultId : null,
        ativo: body.ativo !== false,
      }
      vivas.push(novo)
      return { ...novo }
    }
    const put = path.match(/^\/marketingglobal\/agentes_config\/(\d+)$/)
    if (method === "PUT" && put) {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      const linha = vivas.find((a) => a.id === Number(put[1]))
      if (!linha) throw new Error("agente não existe")
      if (typeof body.agenteId === "string" && body.agenteId !== linha.agenteId) {
        if (vivas.some((a) => a.agenteId === body.agenteId && a.id !== linha.id)) {
          throw Object.assign(new Error("Conflito"), { status: 409, message: "Registro duplicado" })
        }
        linha.agenteId = body.agenteId
      }
      if (typeof body.nome === "string") linha.nome = body.nome
      if ("modeloDefaultId" in body) {
        linha.modeloDefaultId = typeof body.modeloDefaultId === "number" ? body.modeloDefaultId : null
      }
      if (typeof body.ativo === "boolean") linha.ativo = body.ativo
      return { ...linha }
    }
    const del = path.match(/^\/marketingglobal\/agentes_config\/(\d+)$/)
    if (method === "DELETE" && del) {
      const idx = vivas.findIndex((a) => a.id === Number(del[1]))
      if (idx >= 0) vivas.splice(idx, 1)
      return { ok: true }
    }

    // ---- Catálogo de provedores/modelos (leitura) ---------------------------
    if (method === "GET" && path === "/marketingglobal/provedores_modelos") {
      return { items: MODELOS_MASSA.map((m) => ({ ...m })), total: MODELOS_MASSA.length, page: 1, pageSize: 100 }
    }

    throw new Error(`chamada inesperada: ${method} ${path}`)
  })

  if (overrides.comBundle !== false) {
    globalThis.__agBundle = { http: { request } }
  }
  return { request, chamadas }
}

function montarAuth(perfil = "admin"): void {
  globalThis.__agAuth = { projeto: { slug: "marketingglobal", perfil } }
}

async function renderizar(): Promise<void> {
  render(
    <BibliotecaThemeProvider>
      <AgentesScreen />
    </BibliotecaThemeProvider>,
  )
  await waitFor(() => expect(screen.getByTestId("linha-agente-31")).toBeInTheDocument())
}

/** Abre o seletor "Modelo padrão" do modal e escolhe a opção do modelo id. */
async function selecionarModelo(id: number | "nenhum"): Promise<void> {
  // O `data-testid` fica na raiz do InputBase; quem abre o menu é o div com
  // role="combobox" (padrão MUI em jsdom).
  fireEvent.mouseDown(screen.getByRole("combobox"))
  const opcao =
    id === "nenhum"
      ? await screen.findByTestId("opcao-modelo-nenhum")
      : await screen.findByTestId(`opcao-modelo-${String(id)}`)
  fireEvent.click(opcao)
}

beforeEach(() => {
  montarAuth()
})

afterEach(() => {
  globalThis.__agBundle = undefined
  globalThis.__agAuth = null
})

// ---------------------------------------------------------------------------
// 1. Registro e sync: config.ts ↔ config.json ↔ registry
// ---------------------------------------------------------------------------

it("config declara 'Agentes' no grupo configuracoes como tela custom registrada, com cadastro de referência, em sync com config.json", () => {
  expect(customScreens["marketingglobal-agentes"]).toBe(AgentesScreen)

  const grupo = config.groups.find((g) => g.id === "configuracoes")
  expect(grupo).toBeDefined()
  const item = grupo?.items?.find((i) => i.id === "agentes_config")
  expect(item).toBeDefined()
  expect(item?.label).toBe("Agentes")
  expect(item?.path).toBe("agentes_config")
  expect(item?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-agentes" })

  // precedente Provedores/Kanban: a declaração cadastro de referência
  // coexiste no grupo — fonte de verdade dos campos/máscaras do CRUD genérico
  const ref = grupo?.items?.find((i) => i.id === "agentes_config_cadastro")
  expect(ref).toBeDefined()
  expect(ref?.screen.kind).toBe("cadastro")
  if (ref?.screen.kind !== "cadastro") throw new Error("referência deveria ser cadastro")
  expect(ref.screen.resource).toBe("agentes_config")
  const nome = ref.screen.fields?.find((f) => f.name === "nome")
  expect(nome?.required).toBe(true)
  const agenteId = ref.screen.fields?.find((f) => f.name === "agenteId")
  expect(agenteId?.required).toBe(true)
  expect(agenteId?.helperText).toBe("Identificador externo único (ex.: slug no motor)")
  const modelo = ref.screen.fields?.find((f) => f.name === "modeloDefaultId")
  expect(modelo?.type).toBe("multipleChoice")
  expect(modelo?.multipleChoice).toEqual({ resource: "provedores_modelos", idField: "id", displayField: "nome" })
  const ativo = ref.screen.fields?.find((f) => f.name === "ativo")
  expect(ativo?.type).toBe("switch")

  // vizinhos do grupo: Provedores (subtarefa 3) e Parâmetros & Brand Kit
  // (subtarefa 5) viraram tela custom neste mesmo macro, cada uma mantendo a
  // declaração cadastro de referência ao lado.
  const provedores = grupo?.items?.find((i) => i.id === "provedores_modelos")
  expect(provedores?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-provedores" })
  const params = grupo?.items?.find((i) => i.id === "configuracoes")
  expect(params?.screen).toEqual({ kind: "custom", componentId: "marketingglobal-configuracoes" })
  const paramsRef = grupo?.items?.find((i) => i.id === "configuracoes_cadastro")
  expect(paramsRef?.screen?.kind).toBe("cadastro")

  // as duas fontes de verdade continuam em sync após a troca da tela
  expect(configJson).toEqual(JSON.parse(JSON.stringify(config)))
})

// ---------------------------------------------------------------------------
// 2. Grade: colunas, rótulo do modelo (com aviso de inativo) e status
// ---------------------------------------------------------------------------

it("grade exibe nome, ID externo, modelo padrão rotulado, sinaliza default inativo e status ativo/inativo", async () => {
  montarBundle()
  await renderizar()

  // ordenação mais-recente-primeiro (id desc)
  const idsVisiveis = within(screen.getByTestId("grade-agentes"))
    .getAllByRole("row")
    .slice(1)
    .map((tr) => Number((tr.getAttribute("data-testid") ?? "").replace("linha-agente-", "")))
  expect(idsVisiveis).toEqual([34, 33, 32, 31])

  // linha 31 — default ativo (21)
  expect(screen.getByTestId("nome-agente-31")).toHaveTextContent("Roteirista")
  expect(screen.getByTestId("agenteid-agente-31")).toHaveTextContent("roteirista-v1")
  expect(screen.getByTestId("modelo-agente-31")).toHaveTextContent("GPT-Image (primary)")
  expect(screen.queryByTestId("modelo-inativo-31")).toBeNull()
  expect(screen.getByTestId("ativo-agente-31")).toHaveTextContent("Ativo")

  // linha 32 — sem default
  expect(screen.getByTestId("modelo-agente-32")).toHaveTextContent("—")

  // linha 33 — default aponta para modelo inativo (23)
  expect(screen.getByTestId("modelo-agente-33")).toHaveTextContent("FLUX dev")
  expect(screen.getByTestId("modelo-inativo-33")).toHaveTextContent("(inativo)")

  // linha 34 — agente inativo
  expect(screen.getByTestId("ativo-agente-34")).toHaveTextContent("Inativo")
})

it("carga consulta o CRUD de agentes_config e o catálogo de modelos paginado", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  const getAgentes = chamadas.find((c) => c.method === "GET" && c.path === "/marketingglobal/agentes_config")
  const getModelos = chamadas.find((c) => c.method === "GET" && c.path === "/marketingglobal/provedores_modelos")
  expect(getAgentes).toBeDefined()
  expect(getModelos).toBeDefined()
})

// ---------------------------------------------------------------------------
// 3. Seletor "Modelo padrão": apenas ativos
// ---------------------------------------------------------------------------

it("modal 'Novo agente' lista apenas modelos ativos no seletor (inativo ausente; '— nenhum —' presente)", async () => {
  montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-novo-agente"))

  expect(await screen.findByTestId("input-nome")).toBeInTheDocument()
  fireEvent.mouseDown(screen.getByRole("combobox"))

  const opcoes = await screen.findAllByRole("option")
  const rotulos = opcoes.map((o) => o.textContent ?? "")
  expect(rotulos.some((r) => r.includes("GPT-Image (primary)"))).toBe(true)
  expect(rotulos.some((r) => r.includes("TTS pt-BR"))).toBe(true)
  expect(rotulos.some((r) => r.includes("Sora pontual"))).toBe(true)
  // O MODELO INATIVO (FLUX dev, id 23) NUNCA aparece como opção selecionável.
  expect(rotulos.some((r) => r.includes("FLUX dev"))).toBe(false)
  expect(screen.getByTestId("opcao-modelo-nenhum")).toBeInTheDocument()
  expect(screen.getByTestId("aviso-modelo-so-ativos")).toHaveTextContent(
    "Apenas provedores/modelos ativos podem ser selecionados",
  )
})

// ---------------------------------------------------------------------------
// 4. Validções required antes de qualquer POST
// ---------------------------------------------------------------------------

it("required: nome e agenteId bloqueiam o envio com mensagens claras (nenhum POST)", async () => {
  const { request } = montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-novo-agente"))

  // submit vazio → reclama do nome, não chama a API
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  expect(await screen.findByTestId("erro-form")).toHaveTextContent("Nome é obrigatório.")
  expect(request).not.toHaveBeenCalledWith("POST", "/marketingglobal/agentes_config", expect.anything())

  // só nome → reclama do ID do agente
  fireEvent.change(screen.getByTestId("input-nome"), { target: { value: "Narrador" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  expect(screen.getByTestId("erro-form")).toHaveTextContent("ID do agente é obrigatório.")
  expect(request).not.toHaveBeenCalledWith("POST", "/marketingglobal/agentes_config", expect.anything())
})

// ---------------------------------------------------------------------------
// 5. Criar: body correto com modeloDefaultId numérico + refresh
// ---------------------------------------------------------------------------

it("cria agente com nome, agenteId, modeloDefaultId ativo (number) e ativo, e reflete a nova linha", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-novo-agente"))

  fireEvent.change(screen.getByTestId("input-nome"), { target: { value: "Narrador" } })
  fireEvent.change(screen.getByTestId("input-agente-id"), { target: { value: "narrador-v1" } })
  await selecionarModelo(24)
  expect(screen.getByRole("combobox")).toHaveTextContent("Sora pontual")

  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  await waitFor(() =>
    expect(screen.getByTestId("linha-agente-35")).toBeInTheDocument(),
  )
  const post = chamadas.find((c) => c.method === "POST" && c.path === "/marketingglobal/agentes_config")
  expect(post?.body).toEqual({ nome: "Narrador", agenteId: "narrador-v1", modeloDefaultId: 24, ativo: true })

  // feedback + refresh da grade
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("narrador-v1")
  expect(screen.getByTestId("nome-agente-35")).toHaveTextContent("Narrador")
  expect(screen.getByTestId("modelo-agente-35")).toHaveTextContent("Sora pontual")
})

it("criar sem seleção de modelo grava sem modeloDefaultId (coluna nullable)", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-novo-agente"))
  fireEvent.change(screen.getByTestId("input-nome"), { target: { value: "Sem Default" } })
  fireEvent.change(screen.getByTestId("input-agente-id"), { target: { value: "sem-default-v1" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  await waitFor(() => expect(screen.getByTestId("linha-agente-35")).toBeInTheDocument())
  const post = chamadas.find((c) => c.method === "POST" && c.path === "/marketingglobal/agentes_config")
  expect(post?.body).toEqual({ nome: "Sem Default", agenteId: "sem-default-v1", ativo: true })
  expect(screen.getByTestId("modelo-agente-35")).toHaveTextContent("—")
})

// ---------------------------------------------------------------------------
// 6. Unicidade de agenteId: 409 → mensagem amigável (POST e PUT)
// ---------------------------------------------------------------------------

it("violação de unicidade no criar (409 do backend) vira mensagem clara apontando o ID, modal permanece aberta", async () => {
  montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-novo-agente"))
  fireEvent.change(screen.getByTestId("input-nome"), { target: { value: "Duplicado" } })
  fireEvent.change(screen.getByTestId("input-agente-id"), { target: { value: "roteirista-v1" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  const erro = await screen.findByTestId("erro-form")
  expect(erro).toHaveTextContent(/já existe um agente com o ID do agente "roteirista-v1"/)
  expect(erro).toHaveTextContent(/precisa ser único/)
  // modal continua aberta para correção, sem refresh indevido da linha
  expect(screen.getByTestId("input-agente-id")).toHaveValue("roteirista-v1")
})

it("violação de unicidade no editar (409) também mostra mensagem amigável", async () => {
  montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-editar-31"))
  fireEvent.change(screen.getByTestId("input-agente-id"), { target: { value: "editor-v1" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  const erro = await screen.findByTestId("erro-form")
  expect(erro).toHaveTextContent(/já existe um agente com o ID do agente "editor-v1"/)
})

// ---------------------------------------------------------------------------
// 7. Editar: prefill, troca de modelo, PUT correto
// ---------------------------------------------------------------------------

it("editar carrega valores atuais, troca o modelo default e envia PUT com modeloDefaultId válido", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-editar-31"))

  // prefill fiel da linha (modelo default atual 21 ativo; switch ligado)
  expect(screen.getByTestId("input-nome")).toHaveValue("Roteirista")
  expect(screen.getByTestId("input-agente-id")).toHaveValue("roteirista-v1")
  expect(screen.getByRole("combobox")).toHaveTextContent("GPT-Image (primary)")
  const switchInput = screen.getByTestId("switch-ativo").querySelector('input[role="switch"]')
  expect(switchInput).toBeChecked()

  await selecionarModelo(24)
  fireEvent.change(screen.getByTestId("input-nome"), { target: { value: "Roteirista Sênior" } })
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  await waitFor(() => expect(screen.getByTestId("nome-agente-31")).toHaveTextContent("Roteirista Sênior"))
  const put = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/agentes_config/31")
  expect(put?.body).toEqual({
    nome: "Roteirista Sênior",
    agenteId: "roteirista-v1",
    modeloDefaultId: 24,
    ativo: true,
  })
  // grade reflete o novo default após refresh
  expect(screen.getByTestId("modelo-agente-31")).toHaveTextContent("Sora pontual")
})

it("editar agente com default inativo mantém o valor como opção desabilitada e o preserva no PUT", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-editar-33"))

  // valor atual (23, inativo) continua visível — não apagamos em silêncio
  fireEvent.mouseDown(screen.getByRole("combobox"))
  const opcaoInativa = await screen.findByTestId("opcao-modelo-inativo-atual")
  expect(opcaoInativa).toHaveTextContent("FLUX dev (inativo)")
  expect(opcaoInativa).toHaveAttribute("aria-disabled", "true")
  // com o menu aberto o `role="combobox"` original sai de cena; o Escape vai
  // no listbox do Menu (portal) e borbulha até o Modal fechá-lo
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" })

  // salvar sem tocar no seletor preserva modeloDefaultId = 23
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))
  await waitFor(() =>
    expect(chamadas.some((c) => c.method === "PUT" && c.path === "/marketingglobal/agentes_config/33")).toBe(true),
  )
  const put = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/agentes_config/33")
  expect((put?.body as Record<string, unknown>)?.modeloDefaultId).toBe(23)
})

it("editar pode limpar o modelo default ('— nenhum —' → PUT com null)", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-editar-31"))
  await selecionarModelo("nenhum")
  fireEvent.click(screen.getByTestId("botao-confirmar-form"))

  await waitFor(() => expect(screen.getByTestId("modelo-agente-31")).toHaveTextContent("—"))
  const put = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/agentes_config/31")
  expect(put?.body).toEqual({
    nome: "Roteirista",
    agenteId: "roteirista-v1",
    modeloDefaultId: null,
    ativo: true,
  })
})

// ---------------------------------------------------------------------------
// 8. Ativar/desativar (PUT parcial)
// ---------------------------------------------------------------------------

it("desativar envia PUT parcial {ativo:false} e a grade reflete 'Inativo'; ativar reverte", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-alternar-31"))
  await waitFor(() => expect(screen.getByTestId("ativo-agente-31")).toHaveTextContent("Inativo"))
  const put = chamadas.find((c) => c.method === "PUT" && c.path === "/marketingglobal/agentes_config/31")
  expect(put?.body).toEqual({ ativo: false }) // PUT parcial — só a coluna de status
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("desativado")

  fireEvent.click(screen.getByTestId("botao-alternar-31"))
  await waitFor(() => expect(screen.getByTestId("ativo-agente-31")).toHaveTextContent("Ativo"))
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("ativado")
})

// ---------------------------------------------------------------------------
// 9. Excluir com confirmação
// ---------------------------------------------------------------------------

it("excluir pede confirmação, chama DELETE e remove a linha da grade", async () => {
  const { chamadas } = montarBundle()
  await renderizar()

  fireEvent.click(screen.getByTestId("botao-excluir-32"))
  expect(await screen.findByTestId("excluir-alvo")).toHaveTextContent("Editor")
  fireEvent.click(screen.getByTestId("botao-confirmar-excluir"))

  await waitFor(() => expect(screen.queryByTestId("linha-agente-32")).toBeNull())
  expect(chamadas.some((c) => c.method === "DELETE" && c.path === "/marketingglobal/agentes_config/32")).toBe(true)
  expect(screen.getByTestId("feedback-acao")).toHaveTextContent("removido")
})

it("cancelar no diálogo de exclusão não chama DELETE", async () => {
  const { chamadas } = montarBundle()
  await renderizar()
  fireEvent.click(screen.getByTestId("botao-excluir-32"))
  fireEvent.click(await screen.findByTestId("botao-cancelar-excluir"))
  expect(chamadas.some((c) => c.method === "DELETE")).toBe(false)
  expect(screen.getByTestId("linha-agente-32")).toBeInTheDocument()
})

// ---------------------------------------------------------------------------
// 10. Perfis e ausência de sessão
// ---------------------------------------------------------------------------

it("perfil visualizador: criação e ações desabilitadas com aviso de somente-leitura", async () => {
  const { request } = montarBundle()
  montarAuth("visualizador")
  await renderizar()

  expect(screen.getByTestId("aviso-somente-leitura")).toBeInTheDocument()
  expect(screen.getByTestId("botao-novo-agente")).toBeDisabled()
  expect(screen.getByTestId("botao-editar-31")).toBeDisabled()
  expect(screen.getByTestId("botao-alternar-31")).toBeDisabled()
  expect(screen.getByTestId("botao-excluir-31")).toBeDisabled()
  expect(request).not.toHaveBeenCalledWith("POST", expect.anything(), expect.anything())
})

it("sem sessão (bundle ausente) não quebra: exibe mensagem de sessão indisponível", async () => {
  montarBundle({ comBundle: false })
  render(
    <BibliotecaThemeProvider>
      <AgentesScreen />
    </BibliotecaThemeProvider>,
  )
  const alerta = await screen.findByTestId("erro-carga")
  expect(alerta).toHaveTextContent("Sessão indisponível")
})
