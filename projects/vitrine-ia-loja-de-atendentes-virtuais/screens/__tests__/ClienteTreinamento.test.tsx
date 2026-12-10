// @vitest-environment jsdom
/**
 * ClienteTreinamento — tela custom «Treinamento» (tarefa "Ambiente
 * Administrativo do Cliente", subtarefa 5).
 *
 * Prova os critérios de aceite:
 * - registry: a chave de `customScreens` É o `componentId` exportado pela
 *   tela (padrão registry.ts do projeto);
 * - config: grupo "Cliente" com rota `treinamento` custom + roleFilter
 *   ["visualizador"], e o config continua válido contra o zod de shared
 *   (o import já executa o .parse da fonte);
 * - fluxo completo: enviar texto → POST responde 'pendente' (fire-and-forget
 *   do backend) → a tela sincroniza e o item aparece 'sincronizado';
 *   anexar .txt idem; anexar .pdf é BLOQUEADO no front sem nenhuma
 *   requisição (a rejeição server-side do contorno é provada na suíte do
 *   api-client/subtarefa 4);
 * - lista/refetch via api-client apenas: tráfego passa pelo bundle mockado,
 *   fetch global nunca é chamado;
 * - «Sincronizar» por item e «Sincronizar todos» refletem o status devolvido
 *   pelo servidor;
 * - visualizador vê "Treinamento" no menu; admin NÃO vê.
 *
 * Seção «Imagem da sua IA» (subtarefa 6): seleção de preset com destaque e
 * salvamento via definirFoto (blob válido), bloqueio client-side de arquivo
 * cru > 5 MB e de formato não-imagem (sem nenhuma requisição), fluxo
 * upload→crop (arrastar/redimensionar por Pointer Events)→definirFoto com blob
 * ≤ 2 MB, remoção via DELETE e preview persistido vindo do GET ia. Canvas,
 * Image e object URL são stubados no ambiente (jsdom não decodifica imagens);
 * nenhuma dependência nova é necessária.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import {
  clearCustomScreens,
  GeradorSistema,
  registerCustomScreens,
} from "@biblioteca-global/ui"
import { ApiClientError } from "@biblioteca-global/api-client"
import {
  geradorSistemaConfigSchema,
  VITRINE_FOTO_IA_MAX_BYTES,
  type VitrineClienteTreinamentoItem,
} from "@biblioteca-global/shared"
import type { CadastroDataSource } from "@biblioteca-global/shared"
import { config } from "../../config"
import ClienteTreinamento, { componentId } from "../cliente-treinamento"
import { customScreens } from "../registry"

interface Chamada {
  method: string
  path: string
  body?: unknown
  auth?: string
}

const MENSAGEM_TXT_ONLY =
  "Tipo de arquivo não permitido. Aceito: TXT (texto puro, extensão .txt)."

function itemBase(
  id: number,
  overrides: Partial<VitrineClienteTreinamentoItem> = {},
): VitrineClienteTreinamentoItem {
  return {
    id,
    pedidoId: 77,
    tipoConteudo: "texto_livre",
    conteudo: `treinamento ${id}`,
    nomeOriginal: null,
    statusSync: "sincronizado",
    createdAt: "2026-12-10T12:00:00.000Z",
    ...overrides,
  }
}

const estado = vi.hoisted(() => ({
  chamadas: [] as Chamada[],
  itens: [] as unknown[],
  /** Quando true, o próximo /sincronizar marca 'falha' (caminho de erro). */
  sincronizarFalha: false,
  /** Identidade da IA no backend fake (subtarefa 6): GET ia / POST / DELETE foto. */
  nomeAgente: null as string | null,
  fotoIa: null as string | null,
}))

// Backend fake de /vitrine/cliente/treinamentos (subtask 4) — mesma forma de
// resposta ({ itens }), mesma regra de whitelist .txt e mesmo comportamento
// fire-and-forget: POST persiste 'pendente'; /sincronizar aguarda e devolve o
// status final. O bundle é ESTÁVEL (cache no fechamento) como no app real
// (padrão ClienteMeusDados.test).
vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: {
    http: {
      request: (
        m: string,
        p: string,
        o?: { body?: unknown; auth?: string },
      ) => Promise<unknown>
    }
  } | null = null
  const request = async (
    method: string,
    path: string,
    opts?: { body?: unknown; auth?: string },
  ): Promise<unknown> => {
    estado.chamadas.push({ method, path, body: opts?.body, auth: opts?.auth })
    const listar = () => ({ itens: estado.itens.map((i) => ({ ...(i as object) })) })
    if (path === "/vitrine/cliente/treinamentos" && method === "GET") {
      return listar()
    }
    if (path === "/vitrine/cliente/treinamentos" && method === "POST") {
      const corpo = (opts?.body ?? {}) as { conteudo?: unknown }
      if (typeof corpo.conteudo !== "string" || corpo.conteudo.trim() === "") {
        throw new ApiClientError(400, "HTTP_400", "O treinamento não pode ser texto vazio.")
      }
      if ("pedidoId" in corpo) {
        throw new ApiClientError(400, "HTTP_400", "Campo não permitido: pedidoId")
      }
      estado.itens.push(
        itemBase(estado.itens.length + 1, {
          tipoConteudo: "texto_livre",
          conteudo: corpo.conteudo,
          statusSync: "pendente",
        }),
      )
      return listar()
    }
    if (path === "/vitrine/cliente/treinamentos/upload" && method === "POST") {
      const form = opts?.body
      if (!(form instanceof FormData)) {
        throw new ApiClientError(400, "HTTP_400", "Arquivo recebido sem conteúdo")
      }
      const arquivo = form.get("arquivo") as File | null
      if (!arquivo) {
        throw new ApiClientError(400, "HTTP_400", "Arquivo recebido sem conteúdo")
      }
      // Whitelist server-side (subtask 4): a extensão É o contrato.
      if (!/\.txt$/i.test(arquivo.name)) {
        throw new ApiClientError(400, "HTTP_400", MENSAGEM_TXT_ONLY)
      }
      const texto = await arquivo.text()
      if (!texto.trim()) {
        throw new ApiClientError(400, "HTTP_400", `Arquivo "${arquivo.name}" está vazio.`)
      }
      estado.itens.push(
        itemBase(estado.itens.length + 1, {
          tipoConteudo: "txt",
          conteudo: texto,
          nomeOriginal: arquivo.name,
          statusSync: "pendente",
        }),
      )
      return listar()
    }
    if (path === "/vitrine/cliente/treinamentos/sincronizar" && method === "POST") {
      const status = estado.sincronizarFalha ? "falha" : "sincronizado"
      for (const item of estado.itens) {
        (item as { statusSync: string }).statusSync = status
      }
      return listar()
    }
    // Identidade da IA (subtarefa 2/3 no backend; aqui o espelho do contrato):
    // GET ia devolve { nomeAgente, fotoDataUrl }; POST foto exige multipart
    // com Blob png/jpg/webp ≤ 2 MB; DELETE zera a foto.
    if (path === "/vitrine/cliente/treinamentos/ia" && method === "GET") {
      return { nomeAgente: estado.nomeAgente, fotoDataUrl: estado.fotoIa }
    }
    if (path === "/vitrine/cliente/treinamentos/foto" && method === "POST") {
      const form = opts?.body
      if (!(form instanceof FormData)) {
        throw new ApiClientError(400, "HTTP_400", "Imagem recebida sem conteúdo — reenvie o campo 'arquivo' em multipart/form-data.")
      }
      const arquivo = form.get("arquivo")
      if (!(arquivo instanceof Blob)) {
        throw new ApiClientError(400, "HTTP_400", "Imagem recebida sem conteúdo")
      }
      const nome = (arquivo as File).name ?? ""
      if (!/\.(png|jpe?g|webp)$/i.test(nome)) {
        throw new ApiClientError(400, "HTTP_400", "Formato de imagem não permitido. Aceito: PNG, JPEG ou WEBP.")
      }
      if (arquivo.size > VITRINE_FOTO_IA_MAX_BYTES) {
        throw new ApiClientError(400, "HTTP_400", "A foto da IA deve ter no máximo 2 MB.")
      }
      estado.fotoIa = `data:${arquivo.type || "image/webp"};base64,FOTASALVA`
      return { nomeAgente: estado.nomeAgente, fotoDataUrl: estado.fotoIa }
    }
    if (path === "/vitrine/cliente/treinamentos/foto" && method === "DELETE") {
      estado.fotoIa = null
      return { nomeAgente: estado.nomeAgente, fotoDataUrl: null }
    }
    throw new Error(`rota inesperada no teste: ${method} ${path}`)
  }
  return { useApi: () => (bundle ??= { http: { request } }) }
})

function dataSourceFake(): CadastroDataSource<Record<string, unknown>> {
  return {
    list: async () => [],
    create: async (values) => ({ id: 1, ...values }),
    update: async (row, values) => ({ ...row, ...values }),
    remove: async () => undefined,
    getRowId: (row) => Number(row.id),
  }
}

/** Monta o sistema e navega até «Treinamento» pelo menu (perfil dado). */
async function abrirTreinamento(perfil: "admin" | "visualizador"): Promise<void> {
  render(
    <GeradorSistema
      config={config}
      perfil={perfil}
      runtime={{ getDataSource: () => dataSourceFake() }}
    />,
  )
  await userEvent.click(screen.getByRole("button", { name: "Abrir menu" }))
  await userEvent.click(await screen.findByRole("button", { name: "Treinamento" }))
  // Drawer em saída mantém aria-hidden nos irmãos por ~225 ms; a heading
  // marca o fim da transição (padrão ClienteMeusDados.test).
  await screen.findByRole("heading", { name: "Treinamento" })
}

function arquivoInput(testid = "input-upload-txt"): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(
    `input[type="file"][data-testid="${testid}"]`,
  )
  if (!input) throw new Error(`input ${testid} ausente na tela Treinamento`)
  return input
}

// ── Ambiente de imagem (subtarefa 6) ──────────────────────────────────────
// jsdom não decodifica imagens nem implementa canvas: Image, getContext,
// toDataURL e object URL são stubados por teste. A base64 abaixo é válida e
// decodifica para um Blob pequeno (≤ 2 MB) — o restante do contrato (nome
// vindo do MIME, tamanho, formato) é exercitado de verdade pelo api-client.
const B64_FOTO = "aGVsbG8tZm90by1kZS1pYS1kYS12aXRyaW5lLTIwMjY="

function dataUrlStub(mime: string): string {
  return `data:${mime};base64,${B64_FOTO}`
}

class ImageStub {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  naturalWidth = 800
  naturalHeight = 600
  private _src = ""
  get src(): string {
    return this._src
  }
  set src(valor: string) {
    this._src = valor
    setTimeout(() => this.onload?.(), 0)
  }
}

let ctxCanvasFake: { drawImage: ReturnType<typeof vi.fn>; clearRect: ReturnType<typeof vi.fn> }

function mockAmbienteImagem(): void {
  ctxCanvasFake = { drawImage: vi.fn(), clearRect: vi.fn() }
  const proto = HTMLCanvasElement.prototype as unknown as {
    getContext: (id: string) => unknown
    toDataURL: (mime?: string) => string
  }
  vi.spyOn(proto, "getContext").mockImplementation((id: string) =>
    id === "2d" ? ctxCanvasFake : null,
  )
  vi.spyOn(proto, "toDataURL").mockImplementation((mime?: string) =>
    mime && mime.startsWith("image/") ? dataUrlStub(mime) : dataUrlStub("image/png"),
  )
  vi.stubGlobal("Image", ImageStub)
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => "blob:foto-ia-stub"),
    configurable: true,
    writable: true,
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  })
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  estado.chamadas.length = 0
  estado.itens.length = 0
  estado.sincronizarFalha = false
  estado.nomeAgente = null
  estado.fotoIa = null
  registerCustomScreens(customScreens)
  fetchSpy = vi.fn()
  vi.stubGlobal("fetch", fetchSpy)
  mockAmbienteImagem()
})

afterEach(() => {
  clearCustomScreens()
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  estado.chamadas.length = 0
})

describe("registry + config (contrato da subtarefa 5)", () => {
  it("registra a tela pelo componentId exportado (padrão registry.ts)", () => {
    expect(customScreens[componentId]).toBe(ClienteTreinamento)
  })

  it("config continua válido contra o zod de shared e declara a rota do cliente", () => {
    expect(geradorSistemaConfigSchema.safeParse(config).success).toBe(true)
    const grupo = config.groups.find((g) => g.id === "cliente")
    expect(grupo, "grupo Cliente deve existir").toBeDefined()
    const item = grupo?.items.find((i) => i.id === "treinamento")
    expect(item?.label).toBe("Treinamento")
    expect(item?.path).toBe("treinamento")
    expect(item?.roleFilter).toEqual(["visualizador"])
    expect(item?.screen).toEqual({ kind: "custom", componentId })
  })
})

describe("ClienteTreinamento em runtime (perfil visualizador)", () => {
  it("carrega a lista via api-client (GET com auth access) e nunca por fetch", async () => {
    estado.itens.push(itemBase(1, { conteudo: "Política de trocas da loja" }))
    await abrirTreinamento("visualizador")

    expect(await screen.findByText("Política de trocas da loja")).toBeInTheDocument()
    const get = estado.chamadas.find(
      (c) => c.method === "GET" && c.path === "/vitrine/cliente/treinamentos",
    )
    expect(get).toMatchObject({ auth: "access" })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("fluxo texto: enviar → 'sincronizado' na lista (POST + sincronização)", async () => {
    await abrirTreinamento("visualizador")
    expect(screen.getByText("Nenhum treinamento enviado ainda.")).toBeInTheDocument()

    const campo = screen.getByLabelText("Novo treinamento (texto)")
    await userEvent.type(campo, "Horário de atendimento: 9h às 18h")
    await userEvent.click(screen.getByRole("button", { name: "Enviar texto" }))

    // POST cria 'pendente' (fire-and-forget do back); a tela sincroniza e o
    // item aparece 'sincronizado' sem ação extra do usuário.
    expect(await screen.findByText("Horário de atendimento: 9h às 18h")).toBeInTheDocument()
    expect(await screen.findByText("Sincronizado")).toBeInTheDocument()
    expect(
      await screen.findByText("Treinamentos sincronizados com o agente."),
    ).toBeInTheDocument()

    const post = estado.chamadas.find(
      (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos",
    )
    expect(post).toMatchObject({ auth: "access", body: { conteudo: "Horário de atendimento: 9h às 18h" } })
    expect(
      estado.chamadas.some(
        (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos/sincronizar",
      ),
    ).toBe(true)
    expect(fetchSpy).not.toHaveBeenCalled()
    // Campo limpo após envio bem-sucedido.
    expect((screen.getByLabelText("Novo treinamento (texto)") as HTMLTextAreaElement).value).toBe("")
  })

  it("fluxo upload .txt: anexar → item 'txt' sincronizado com nome do arquivo", async () => {
    await abrirTreinamento("visualizador")

    const arquivo = new File(["Regras de desconto de fim de ano"], "regras.txt", {
      type: "text/plain",
    })
    fireEvent.change(arquivoInput(), { target: { files: [arquivo] } })

    expect(await screen.findByText("Regras de desconto de fim de ano")).toBeInTheDocument()
    expect(screen.getByText("regras.txt")).toBeInTheDocument()
    expect(screen.getByText("Arquivo .txt")).toBeInTheDocument()
    expect(await screen.findByText("Sincronizado")).toBeInTheDocument()

    const upload = estado.chamadas.find(
      (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos/upload",
    )
    expect(upload).toBeDefined()
    expect(upload?.body).toBeInstanceOf(FormData)
    expect((upload?.body as FormData).get("arquivo")).toBeInstanceOf(File)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it(".pdf é bloqueado no front: Alert canônico e NENHUMA requisição de upload", async () => {
    await abrirTreinamento("visualizador")

    const pdf = new File(["%PDF-1.7"], "contrato.pdf", { type: "application/pdf" })
    fireEvent.change(arquivoInput(), { target: { files: [pdf] } })

    expect(await screen.findByText(MENSAGEM_TXT_ONLY)).toBeInTheDocument()
    expect(
      estado.chamadas.some((c) => c.path === "/vitrine/cliente/treinamentos/upload"),
    ).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("botão 'Sincronizar' por item reflete status novo; 'Sincronizar todos' idem", async () => {
    estado.itens.push(
      itemBase(1, { conteudo: "Item com falha", statusSync: "falha" }),
      itemBase(2, { conteudo: "Item pendente", statusSync: "pendente" }),
    )
    await abrirTreinamento("visualizador")

    const linha1 = await screen.findByTestId("treinamento-item-1")
    expect(within(linha1).getByText("Falha")).toBeInTheDocument()

    await userEvent.click(within(linha1).getByRole("button", { name: "Sincronizar" }))
    expect(
      await within(screen.getByTestId("treinamento-item-1")).findByText("Sincronizado"),
    ).toBeInTheDocument()
    // A recomposição do backend é por pedido: o outro item também converge.
    expect(
      within(screen.getByTestId("treinamento-item-2")).getByText("Sincronizado"),
    ).toBeInTheDocument()
    expect(
      estado.chamadas.filter(
        (c) => c.path === "/vitrine/cliente/treinamentos/sincronizar",
      ),
    ).toHaveLength(1)

    // Em massa com falha simulada: alerta honesto de pendências.
    estado.sincronizarFalha = true
    estado.itens.forEach((i) => ((i as { statusSync: string }).statusSync = "pendente"))
    await userEvent.click(screen.getByRole("button", { name: "Sincronizar todos" }))
    // scoped na linha: apos a falha em massa, AMBAS as linhas mostram "Falha"
    // (query global seria ambigua).
    expect(
      await within(screen.getByTestId("treinamento-item-1")).findByText("Falha"),
    ).toBeInTheDocument()
    expect(
      await screen.findByText(/Sincronização concluída com pendências/),
    ).toBeInTheDocument()
  })

  it("texto vazio/sozinho-espaço: botão desabilitado e nenhuma requisição sai", async () => {
    await abrirTreinamento("visualizador")
    const campo = screen.getByLabelText("Novo treinamento (texto)")
    await userEvent.type(campo, "   ")
    expect(screen.getByRole("button", { name: "Enviar texto" })).toBeDisabled()
    await userEvent.type(campo, "x")
    expect(screen.getByRole("button", { name: "Enviar texto" })).toBeEnabled()
    expect(
      estado.chamadas.some(
        (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos",
      ),
    ).toBe(false)
  })
})

describe("roleFilter do grupo Cliente", () => {
  it("admin NÃO vê 'Treinamento' (rota exclusiva do perfil do cliente)", async () => {
    render(
      <GeradorSistema
        config={config}
        perfil="admin"
        runtime={{ getDataSource: () => dataSourceFake() }}
      />,
    )
    await userEvent.click(screen.getByRole("button", { name: "Abrir menu" }))
    await screen.findByRole("button", { name: "Planos" })
    expect(
      screen.queryByRole("button", { name: "Treinamento" }),
    ).not.toBeInTheDocument()
  })
})

describe("Seção «Imagem da sua IA» (subtarefa 6)", () => {
  function postFoto(): Chamada | undefined {
    return estado.chamadas.find(
      (c) => c.method === "POST" && c.path === "/vitrine/cliente/treinamentos/foto",
    )
  }

  function blobDoPost(form: unknown): File {
    expect(form).toBeInstanceOf(FormData)
    const arquivo = (form as FormData).get("arquivo")
    expect(arquivo).toBeInstanceOf(Blob)
    return arquivo as File
  }

  it("preview inicial vem do GET ia (estado persiste ao recarregar a tela)", async () => {
    estado.fotoIa = "data:image/webp;base64,ATUALPERSISTIDA"
    await abrirTreinamento("visualizador")

    const get = await screen.findByTestId("preview-foto-ia")
    expect(
      within(get).getByRole("img", { name: "Imagem atual da sua IA" }),
    ).toHaveAttribute("src", estado.fotoIa ?? "")
    expect(
      estado.chamadas.find(
        (c) => c.method === "GET" && c.path === "/vitrine/cliente/treinamentos/ia",
      ),
    ).toMatchObject({ auth: "access" })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("sem foto configurada, preview mostra a imagem padrão e Remover fica desabilitado", async () => {
    await abrirTreinamento("visualizador")
    const preview = await screen.findByTestId("preview-foto-ia")
    expect(within(preview).getByText("Imagem padrão")).toBeInTheDocument()
    expect(within(preview).queryByRole("img")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Remover foto" })).toBeDisabled()
  })

  it("seleciona preset com destaque visual e salvar envia blob válido via definirFoto", async () => {
    await abrirTreinamento("visualizador")
    const presetBtn = await screen.findByTestId("preset-robo-classico")

    expect(screen.getByRole("button", { name: "Salvar imagem escolhida" })).toBeDisabled()
    expect(presetBtn).toHaveAttribute("aria-pressed", "false")

    await userEvent.click(presetBtn)
    expect(presetBtn).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "Salvar imagem escolhida" })).toBeEnabled()

    await userEvent.click(screen.getByRole("button", { name: "Salvar imagem escolhida" }))
    expect(await screen.findByText("Foto da IA atualizada.")).toBeInTheDocument()

    const arquivo = blobDoPost(postFoto()?.body)
    expect(arquivo.size).toBeGreaterThan(0)
    expect(arquivo.size).toBeLessThanOrEqual(VITRINE_FOTO_IA_MAX_BYTES)
    expect(arquivo.type).toBe("image/webp")
    expect(arquivo.name).toBe("foto.webp")
    // A prévia passa a ser a resposta validada do servidor (nunca input ecoado).
    expect(
      within(screen.getByTestId("preview-foto-ia")).getByRole("img"),
    ).toHaveAttribute("src", "data:image/webp;base64,FOTASALVA")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("arquivo cru acima de 5 MB é bloqueado com mensagem objetiva e NENHUMA requisição", async () => {
    await abrirTreinamento("visualizador")
    await screen.findByTestId("input-foto-ia")

    const grande = new File(["x"], "muito-grande.png", { type: "image/png" })
    Object.defineProperty(grande, "size", { value: 6 * 1024 * 1024 })
    fireEvent.change(arquivoInput("input-foto-ia"), { target: { files: [grande] } })

    expect(
      await screen.findByText(/O limite para upload é 5 MB/),
    ).toBeInTheDocument()
    expect(postFoto()).toBeUndefined()
    expect(
      estado.chamadas.some((c) => c.path === "/vitrine/cliente/treinamentos/foto"),
    ).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("formato não-imagem (GIF) é rejeitado com a whitelist objetiva, sem requisição", async () => {
    await abrirTreinamento("visualizador")
    await screen.findByTestId("input-foto-ia")

    const gif = new File(["GIF89a"], "animacao.gif", { type: "image/gif" })
    fireEvent.change(arquivoInput("input-foto-ia"), { target: { files: [gif] } })

    expect(
      await screen.findByText(/Formato de imagem não permitido\. Aceito: PNG, JPEG ou WEBP\./),
    ).toBeInTheDocument()
    expect(postFoto()).toBeUndefined()
  })

  it("fluxo upload→crop: modal abre, seleção é arrastável/redimensionável e Aplicar chama definirFoto com blob ≤ 2 MB", async () => {
    await abrirTreinamento("visualizador")
    await screen.findByTestId("input-foto-ia")

    const png = new File(["fake-png"], "minha-foto.png", { type: "image/png" })
    fireEvent.change(arquivoInput("input-foto-ia"), { target: { files: [png] } })

    // Modal com seleção quadrada inicial: fonte 800×600 → escala 0.4 →
    // lado 600 px de fonte = 240 px de tela, centrado em x (100 → 40 px).
    const dialog = await screen.findByRole("dialog")
    const selecao = within(dialog).getByTestId("selecao-crop")
    expect(selecao).toHaveStyle({ width: "240px", height: "240px", left: "40px", top: "0px" })

    // Redimensionar pela alça SE: ponteiro em (200,200) de tela → (500,500)
    // de fonte → lado mínimo(px-x, py-y)=400 de fonte = 160 px de tela.
    fireEvent.pointerDown(within(dialog).getByTestId("ala-crop-se"), {
      clientX: 280,
      clientY: 240,
      pointerId: 1,
    })
    fireEvent.pointerMove(within(dialog).getByTestId("ala-crop-se"), {
      clientX: 200,
      clientY: 200,
      pointerId: 1,
    })
    expect(selecao).toHaveStyle({ width: "160px" })
    fireEvent.pointerUp(within(dialog).getByTestId("ala-crop-se"), { pointerId: 1 })

    // Arrastar o corpo: +40 px de tela = +100 px de fonte → x 100→200 = 80 px.
    fireEvent.pointerDown(selecao, { clientX: 150, clientY: 80, pointerId: 1 })
    fireEvent.pointerMove(selecao, { clientX: 190, clientY: 80, pointerId: 1 })
    expect(selecao).toHaveStyle({ left: "80px" })
    fireEvent.pointerUp(selecao, { pointerId: 1 })

    await userEvent.click(within(dialog).getByRole("button", { name: "Aplicar recorte" }))

    expect(await screen.findByText("Foto da IA atualizada.")).toBeInTheDocument()
    const arquivo = blobDoPost(postFoto()?.body)
    expect(arquivo.type).toBe("image/webp")
    expect(arquivo.name).toBe("foto.webp")
    expect(arquivo.size).toBeGreaterThan(0)
    expect(arquivo.size).toBeLessThanOrEqual(VITRINE_FOTO_IA_MAX_BYTES)
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(
      within(screen.getByTestId("preview-foto-ia")).getByRole("img"),
    ).toHaveAttribute("src", "data:image/webp;base64,FOTASALVA")
    // O crop exportado é quadrado de 512: o canvas recebe drawImage com o
    // lado pedido (seleção final 200,0,400 → destino 512×512).
    expect(ctxCanvasFake.drawImage).toHaveBeenLastCalledWith(
      expect.anything(),
      200,
      0,
      400,
      400,
      0,
      0,
      512,
      512,
    )
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("remover foto chama DELETE e o preview volta ao padrão", async () => {
    estado.fotoIa = "data:image/webp;base64,ATUALPERSISTIDA"
    await abrirTreinamento("visualizador")
    await screen.findByRole("img", { name: "Imagem atual da sua IA" })

    await userEvent.click(screen.getByRole("button", { name: "Remover foto" }))

    expect(
      await screen.findByText("Foto da IA removida — o chat voltou à imagem padrão."),
    ).toBeInTheDocument()
    expect(
      estado.chamadas.find(
        (c) => c.method === "DELETE" && c.path === "/vitrine/cliente/treinamentos/foto",
      ),
    ).toMatchObject({ auth: "access" })
    expect(estado.fotoIa).toBeNull()
    expect(
      within(screen.getByTestId("preview-foto-ia")).getByText("Imagem padrão"),
    ).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
