// @vitest-environment jsdom
/**
 * AssinaturasAdmin — tela admin de assinaturas (tarefa 1268/S8 — R7).
 *
 * Prova os critérios de aceite no nível da tela:
 * - registry/config: a chave de `customScreens` É o `componentId` exportado,
 *   e o menu "Assinaturas" existe com roleFilter admin + tela custom (o
 *   import de `../../config` já executa o `.parse` do zod da fonte);
 * - UI não fala HTTP: todo tráfego passa pelo bundle mockado (o client real
 *   da api-client valida/responde pelos contratos shared) — `fetch` global
 *   fica espionado e jamais chamado;
 * - lista atrasada: chip "Atrasada", devedor em centavos formatado, meses
 *   pagos e próxima cobrança visíveis; filtro "somente atrasadas" refaz o
 *   GET com a query;
 * - lançamento manual: modal pré-preenche o valor do ciclo, envia o corpo
 *   tipado SEM `projetoId`, e o 409 do servidor (mesma competência já
 *   lançada pelo webhook) aparece literal no Alert — a linha não some;
 * - comprovante: upload executa ANTES do lançamento (POST multipart →
 *   assetId) e a chave entra no corpo do lançamento;
 * - cancelamento (rota admin da S7) exige confirmação explícita e a
 *   mensagem do backend volta íntegra; pedidos cancelada/expirada nunca
 *   expõem ação de lançamento (botão desabilitado — o gate é da API também).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { ApiClientError } from "@biblioteca-global/api-client"
import type { VitrineAssinaturaAdminItem } from "@biblioteca-global/shared"
import { config } from "../../config"
import AssinaturasAdmin, { componentId } from "../AssinaturasAdmin"
import { customScreens } from "../registry"

interface Chamada {
  method: string
  path: string
  body?: unknown
}

/** Linha da lista no formato EXATO do contrato strict (o client valida). */
function item(
  sob: Partial<VitrineAssinaturaAdminItem> & { pedidoId: number },
): VitrineAssinaturaAdminItem {
  return {
    nomeNegocio: "Negocio",
    nomeContato: "Contato",
    email: "a@b.c",
    ciclo: "mensal",
    statusPedido: "entregue",
    planoNome: "Plus",
    planoProdutoSlug: "mensal-plus",
    statusAssinatura: "ativa",
    proximaCobranca: "2099-01-10T03:00:00.000Z",
    mesesPagos: 1,
    atrasada: false,
    valorCicloCentavos: 29700,
    valorDevidoCentavos: 0,
    ...sob,
  }
}

const estado = vi.hoisted(() => ({
  chamadas: [] as Chamada[],
  assinaturas: [] as Record<string, unknown>[],
}))

// Bundle fake na MESMA especificação do hook usado pelas telas-irmãs
// (mock relativo ao arquivo de teste: 4 níveis acima = raiz do monorepo).
vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: { http: { request: (m: string, p: string, o?: { body?: unknown }) => Promise<unknown> } } | null = null
  const request = async (
    method: string,
    path: string,
    opts?: { body?: unknown },
  ): Promise<unknown> => {
    estado.chamadas.push({ method, path, body: opts?.body })
    if (method === "GET" && path.startsWith("/vitrine/assinaturas?") === false && path === "/vitrine/assinaturas") {
      const url = new URL(path, "http://api.local")
      return responderLista(url.searchParams)
    }
    if (method === "GET" && path.startsWith("/vitrine/assinaturas?")) {
      const url = new URL(path, "http://api.local")
      return responderLista(url.searchParams)
    }
    if (method === "POST" && path === "/vitrine/assinaturas/lancar-pagamento") {
      const body = (opts?.body ?? {}) as Record<string, unknown>
      if ("projetoId" in body) {
        throw new ApiClientError(400, "HTTP_400", "Campo não permitido: projetoId")
      }
      if (body.pedidoId === 12) {
        // Mesmo mês já aprovado via webhook — 409 literal do backend.
        throw new ApiClientError(
          409,
          "HTTP_409",
          "O mês 2026-12 já tem cobrança aprovada (webhook do provedor, ciclo 3) — lançamento duplicado recusado.",
        )
      }
      return {
        pagamentoId: 888,
        pedidoId: body.pedidoId,
        instalamento: 4,
        referenciaMes: "2026-12",
        valorCentavos: body.valorCentavos,
        statusAssinatura: "ativa",
        reativacaoAcionada: true,
        assetComprovanteId: body.assetComprovanteId ?? null,
        mensagem: "Ciclo 4 lançado como pago (competência 2026-12).",
      }
    }
    if (method === "POST" && path === "/vitrine/assinaturas/comprovantes") {
      if (!(opts?.body instanceof FormData)) {
        throw new ApiClientError(400, "HTTP_400", "esperava multipart")
      }
      return {
        assetId: 90,
        tipo: "imagem",
        mime: "image/png",
        nomeOriginal: "pix.png",
        byteSize: 3,
        chave: "asset/90/pix.png",
      }
    }
    if (method === "POST" && /^\/vitrine\/assinaturas\/\d+\/cancelar$/.test(path)) {
      return {
        statusAssinatura: "cancelada",
        assinaturaCanceladaEm: "2026-12-11T12:00:00.000Z",
        mensagem: "Assinatura cancelada — renovações cessam; nada é estornado.",
      }
    }
    throw new ApiClientError(404, "HTTP_404", `rota não mapeada: ${method} ${path}`)
  }
  function responderLista(params: URLSearchParams): unknown {
    const page = Number(params.get("page") ?? "1")
    const pageSize = Number(params.get("pageSize") ?? "20")
    const atrasadas = params.get("somenteAtrasadas") === "true"
    const filtradas = atrasadas
      ? estado.assinaturas.filter((i) => i.atrasada === true)
      : estado.assinaturas
    const inicio = (page - 1) * pageSize
    return {
      itens: filtradas.slice(inicio, inicio + pageSize),
      total: filtradas.length,
      page,
      pageSize,
    }
  }
  return {
    useApi: () => {
      if (!bundle) {
        bundle = { http: { request } }
      }
      return bundle
    },
  }
})

beforeEach(() => {
  estado.chamadas.length = 0
  estado.assinaturas = [
    item({
      pedidoId: 12,
      nomeNegocio: "Bar do Ze",
      statusAssinatura: "ativa",
      proximaCobranca: "2026-12-01T03:00:00.000Z",
      atrasada: true,
      mesesPagos: 5,
      valorDevidoCentavos: 29700,
    }),
    item({
      pedidoId: 11,
      nomeNegocio: "Pizzaria Bem",
      statusAssinatura: "inadimplente",
      proximaCobranca: null,
      atrasada: true,
      mesesPagos: 3,
      valorDevidoCentavos: 29700,
    }),
    item({
      pedidoId: 10,
      nomeNegocio: "Pet Shop Aurora",
      ciclo: "anual",
      statusAssinatura: "ativa",
      valorCicloCentavos: 1196400,
      mesesPagos: 12,
    }),
    item({
      pedidoId: 9,
      nomeNegocio: "Clinica Vida",
      statusAssinatura: "cancelada",
      mesesPagos: 4,
      valorCicloCentavos: null,
      planoProdutoSlug: null,
    }),
  ]
})

afterEach(() => {
  cleanup()
})

describe("AssinaturasAdmin — registro e config (R7)", () => {
  it("registry exporta a tela pela chave componentId e o menu admin referencia a tela", () => {
    expect(componentId).toBe("vitrine-assinaturas-admin")
    expect(customScreens[componentId]).toBe(AssinaturasAdmin)
    const grupo = config.groups.flatMap((g) => g.items).find((i) => i.id === "assinaturas")
    expect(grupo).toBeDefined()
    expect(grupo?.roleFilter).toEqual(["admin"])
    expect(grupo?.screen).toEqual({ kind: "custom", componentId: "vitrine-assinaturas-admin" })
  })
})

describe("AssinaturasAdmin — lista e gates visuais", () => {
  it("renderiza atrasadas com chip, devido formatado e meses pagos; sem HTTP direto", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    render(<AssinaturasAdmin />)
    const linha = await screen.findByTestId("linha-12")
    expect(within(linha).getByTestId("chip-atrasada-12")).toHaveTextContent("Atrasada")
    expect(linha).toHaveTextContent("Bar do Ze")
    expect(linha).toHaveTextContent("R$ 297,00")
    expect(screen.getByTestId("linha-11")).toHaveTextContent("Inadimplente")
    // Cancelada: sem ação de lançamento habilitada e sem botão cancelar.
    const linhaCancelada = screen.getByTestId("linha-9")
    expect(within(linhaCancelada).getByTestId("btn-lancar-9")).toBeDisabled()
    expect(within(linhaCancelada).queryByTestId("btn-cancelar-9")).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("filtro «somente atrasadas» refaz o GET com a query", async () => {
    render(<AssinaturasAdmin />);
    await screen.findByTestId("linha-12")
    const checkbox = screen.getByTestId("filtro-atrasadas") as HTMLInputElement
    await userEvent.click(checkbox)
    await waitFor(() => {
      const get = estado.chamadas.filter((c) => c.method === "GET").at(-1)
      expect(get?.path).toContain("somenteAtrasadas=true")
    })
    await waitFor(() => {
      expect(screen.queryByTestId("linha-10")).toBeNull()
      expect(screen.getByTestId("linha-11")).toBeInTheDocument()
    })
  })
})

/** Campo real de um TextField pelo testid do wrapper (MUI põe o atributo na raiz). */
function campo(container: HTMLElement, testId: string): HTMLElement {
  const raiz = within(container).getByTestId(testId)
  return (raiz.querySelector("input, textarea") ?? raiz) as HTMLElement
}

describe("AssinaturasAdmin — lançamento manual com comprovante", () => {
  it("upload do anexo sai antes do lançamento e o assetId vai no corpo tipado", async () => {
    render(<AssinaturasAdmin />);
    await screen.findByTestId("linha-11")
    await userEvent.click(screen.getByTestId("btn-lancar-11"))
    const modal = await screen.findByRole("dialog")
    // Valor do ciclo pré-preenchido a partir do preço exibido (core).
    expect(campo(modal, "campo-valor")).toHaveValue("29700")
    await userEvent.type(campo(modal, "campo-motivo"), "PIX avulso 10/12 — gateway indisponivel")
    await userEvent.upload(
      campo(modal, "input-comprovante-arquivo"),
      new File([Buffer.from("png")], "pix.png", { type: "image/png" }),
    )
    await waitFor(() => {
      const upload = estado.chamadas.find(
        (c) => c.method === "POST" && c.path === "/vitrine/assinaturas/comprovantes",
      )
      expect(upload).toBeDefined()
      expect(upload?.body).toBeInstanceOf(FormData)
    })
    await userEvent.click(within(modal).getByTestId("btn-confirmar-lancamento"))
    await waitFor(() => {
      const lancar = estado.chamadas.find(
        (c) => c.method === "POST" && c.path === "/vitrine/assinaturas/lancar-pagamento",
      )
      expect(lancar?.body).toMatchObject({
        pedidoId: 11,
        valorCentavos: 29700,
        assetComprovanteId: 90,
      })
    })
    const corpo = estado.chamadas.find(
      (c) => c.path === "/vitrine/assinaturas/lancar-pagamento",
    )?.body as Record<string, unknown>
    expect("projetoId" in corpo).toBe(false)
    expect(await screen.findByTestId("alerta-sucesso")).toHaveTextContent(
      "reativada e atendente em reativação automática",
    )
  })

  it("motivo ausente bloqueia localmente; 409 do servidor aparece literal e a linha fica", async () => {
    render(<AssinaturasAdmin />);
    await screen.findByTestId("linha-12")
    await userEvent.click(screen.getByTestId("btn-lancar-12"))
    const modal = await screen.findByRole("dialog")
    await userEvent.click(within(modal).getByTestId("btn-confirmar-lancamento"))
    expect(await screen.findByTestId("alerta-erro")).toHaveTextContent(
      "Descreva o motivo do lançamento",
    )
    expect(
      estado.chamadas.some((c) => c.path === "/vitrine/assinaturas/lancar-pagamento"),
    ).toBe(false)
    await userEvent.type(campo(modal, "campo-motivo"), "pix avulso recebido")
    await userEvent.click(within(modal).getByTestId("btn-confirmar-lancamento"))
    expect(await screen.findByTestId("alerta-erro")).toHaveTextContent(
      "O mês 2026-12 já tem cobrança aprovada (webhook do provedor, ciclo 3)",
    )
    expect(screen.getByTestId("linha-12")).toBeInTheDocument()
  })
})

describe("AssinaturasAdmin — cancelamento (rota admin S7)", () => {
  it("exige confirmação explícita e devolve a mensagem do backend", async () => {
    render(<AssinaturasAdmin />);
    await screen.findByTestId("linha-12")
    await userEvent.click(screen.getByTestId("btn-cancelar-12"))
    const dialog = await screen.findByText(
      "Cancelar assinatura de Bar do Ze?",
    )
    expect(dialog).toBeInTheDocument()
    await userEvent.click(screen.getByTestId("btn-confirmar-cancelamento"))
    await waitFor(() => {
      expect(
        estado.chamadas.some(
          (c) => c.method === "POST" && c.path === "/vitrine/assinaturas/12/cancelar",
        ),
      ).toBe(true)
    })
    expect(await screen.findByTestId("alerta-sucesso")).toHaveTextContent(
      "renovações cessam; nada é estornado",
    )
  })
})
