// @vitest-environment jsdom
/**
 * CuponsAdmin — fila de resgates + usos/estorno (tarefa 1269/S6 — C7/C8).
 *
 * Prova os critérios de aceite:
 * - registry/config: componentId `vitrine-cupons-admin` registrado; grupo
 *   "Cupons" com cadastro resource `cupons` (contadores derivados readOnly)
 *   e tela custom de resgates — ambos roleFilter [admin, gerente, operador];
 * - fila: listar com filtro por status (query) e paginação; aprovar envia só
 *   {resgateId}; recusar EXIGE motivo (botão desabilitado < 3 chars; body
 *   {resgateId, motivo}); marcar pago EXIGE comprovante via módulo de assets
 *   (upload multipart → assetId → body {resgateId, assetComprovanteId});
 * - usos: listar por cupom com snapshot congelado e status do pedido; estorno
 *   POST /vitrine/admin/pedidos/:id/estorno com {motivo?} e feedback do
 *   número de créditos cancelados;
 * - papel: gerente (leitura) NÃO vê nenhum botão de escrita — espelho front
 *   da guarda Roles('admin') do backend;
 * - identidade nunca sai do payload (chaves exatas dos bodies) e UI não faz
 *   fetch direto (tudo via api-client tipado).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import { config } from "../../config"
import CuponsAdmin, { componentId } from "../CuponsAdmin"
import { customScreens } from "../registry"

interface Chamada {
  method: string
  path: string
  body?: unknown
  query?: Record<string, unknown>
  auth?: string
}

const RESGATE_PENDENTE: Record<string, unknown> = {
  resgateId: 77,
  cupomId: 5,
  codigoCupom: "PARCEIRO50",
  valorCentavos: 4000,
  status: "pendente",
  solicitadoEm: "2026-12-10T12:00:00.000Z",
  atualizadoEm: "2026-12-10T12:00:00.000Z",
  aprovadoPor: null,
  comprovanteAssetId: null,
  motivoRecusa: null,
}

function resgateCom(patch: Record<string, unknown>): Record<string, unknown> {
  return { ...RESGATE_PENDENTE, ...patch }
}

const USO: Record<string, unknown> = {
  usoId: 10,
  cupomId: 5,
  pedidoId: 321,
  valorDescontadoCentavos: 8910,
  snapshotRegras: {
    codigo: "PARCEIRO50",
    descontoSetupPct: 50,
    descontoMensalidadePct: 50,
    duracaoMeses: 3,
    redistributionSetupTipo: "percentual",
    redistributionSetupValor: 20,
    redistributionMensalidadePct: 10,
    redistributionMeses: 6,
    validade: null,
    maxUsos: null,
    capturadoEm: "2026-12-02T09:00:00.000Z",
  },
  criadoEm: "2026-12-02T09:00:00.000Z",
  statusPedido: "pago",
}

const estado = vi.hoisted(() => ({
  perfil: "admin" as "admin" | "gerente" | "operador" | "visualizador",
  chamadas: [] as Array<Record<string, unknown>>,
  fila: [] as Array<Record<string, unknown>>,
  uploadOk: true,
}))

function registrar(chamada: Chamada): void {
  estado.chamadas.push(chamada as Record<string, unknown>)
}

/** Espelho da transição server-side: a fila responde o item atualizado. */
function aplicarTransicao(body: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const alvo = estado.fila.find((r) => r.resgateId === body.resgateId) ?? RESGATE_PENDENTE
  const atualizado = { ...alvo, ...patch, atualizadoEm: "2026-12-12T12:00:00.000Z" }
  estado.fila = estado.fila.map((r) => (r.resgateId === atualizado.resgateId ? atualizado : r))
  return atualizado
}

vi.mock("../../../../apps/web/src/auth/AuthContext", () => ({
  useAuth: () => ({
    projeto: { id: 8509, slug: "vitrine-ia", perfil: estado.perfil },
  }),
}))

vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: {
    http: {
      request: (
        method: string,
        path: string,
        opts?: { body?: unknown; auth?: string; query?: Record<string, unknown> },
      ) => Promise<unknown>
    }
  } | null = null
  const request = async (
    method: string,
    path: string,
    opts: { body?: unknown; auth?: string; query?: Record<string, unknown> } = {},
  ): Promise<unknown> => {
    registrar({ method, path, ...opts })
    if (method === "GET" && path === "/vitrine/admin/cupons/resgates") {
      const status = opts.query?.status
      const itens =
        typeof status === "string"
          ? estado.fila.filter((r) => r.status === status)
          : estado.fila
      return { itens, total: itens.length, page: 1, pageSize: 20 }
    }
    if (method === "POST" && path === "/vitrine/admin/cupons/resgates/aprovar") {
      return aplicarTransicao(opts.body as Record<string, unknown>, {
        status: "aprovado",
        aprovadoPor: 1,
      })
    }
    if (method === "POST" && path === "/vitrine/admin/cupons/resgates/recusar") {
      return aplicarTransicao(opts.body as Record<string, unknown>, {
        status: "recusado",
        motivoRecusa: (opts.body as { motivo: string }).motivo,
      })
    }
    if (method === "POST" && path === "/vitrine/admin/cupons/resgates/marcar-pago") {
      return aplicarTransicao(opts.body as Record<string, unknown>, {
        status: "pago",
        comprovanteAssetId: (opts.body as { assetComprovanteId: number }).assetComprovanteId,
      })
    }
    if (method === "GET" && /^\/vitrine\/admin\/cupons\/\d+\/usos$/.test(path)) {
      return { itens: [USO], total: 1, page: 1, pageSize: 20 }
    }
    if (method === "POST" && /^\/vitrine\/admin\/pedidos\/\d+\/estorno$/.test(path)) {
      return {
        ok: true,
        pedidoId: 321,
        cancelados: 2,
        motivo:
          (opts.body as { motivo?: string })?.motivo ?? "Estorno registrado pelo administrador",
      }
    }
    if (method === "POST" && path === "/vitrine/assinaturas/comprovantes") {
      if (!estado.uploadOk) {
        const { ApiClientError } = await import("@biblioteca-global/api-client")
        throw new ApiClientError(500, "UPLOAD_FALHOU", "Storage indisponível")
      }
      return {
        assetId: 4100,
        tipo: "imagem",
        mime: "image/png",
        nomeOriginal: "comprovante.png",
        byteSize: 3,
        chave: "asset/4100/comprovante.png",
      }
    }
    throw new Error(`rota não esperada: ${method} ${path}`)
  }
  return {
    useApi: () => (bundle ??= { http: { request } }),
  }
})

function chamadasDe(method: string, path: string | RegExp): Chamada[] {
  return (estado.chamadas as unknown as Chamada[]).filter((c) => {
    if (c.method !== method) return false
    return typeof path === "string" ? c.path === path : path.test(c.path)
  })
}

function renderizar(): ReturnType<typeof render> {
  return render(
    <BibliotecaThemeProvider>
      <CuponsAdmin />
    </BibliotecaThemeProvider>,
  )
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  estado.chamadas.length = 0
  estado.fila = [resgateCom({})]
  estado.uploadOk = true
  estado.perfil = "admin"
  fetchSpy = vi.fn()
  vi.stubGlobal("fetch", fetchSpy)
})

afterEach(() => {
  vi.unstubAllGlobals()
  cleanup()
})

describe("contrato registry + config (C7/C8)", () => {
  it("registry registra a tela pela chave componentId exportada", () => {
    expect(componentId).toBe("vitrine-cupons-admin")
    expect(customScreens[componentId]).toBe(CuponsAdmin)
  })

  it("grupo Cupons: cadastro resource 'cupons' e fila custom com roleFilter de gestão", () => {
    const grupo = config.groups.find((g) => g.id === "cupons")
    expect(grupo, "grupo Cupons deve existir").toBeDefined()
    const cadastro = grupo?.items.find((i) => i.id === "cupons_gestao")
    expect(cadastro?.roleFilter).toEqual(["admin", "gerente", "operador"])
    expect(cadastro?.screen).toMatchObject({ kind: "cadastro", resource: "cupons" })
    const fila = grupo?.items.find((i) => i.id === "cupons_resgates")
    expect(fila?.roleFilter).toEqual(["admin", "gerente", "operador"])
    expect(fila?.screen).toEqual({ kind: "custom", componentId: "vitrine-cupons-admin" })
  })

  it("contadores derivados do cadastro são readOnly (insertable/editable false)", () => {
    const grupo = config.groups.find((g) => g.id === "cupons")
    const tela = grupo?.items.find((i) => i.id === "cupons_gestao")?.screen as
      | { fields: Array<{ name: string; insertable?: boolean; editable?: boolean }> }
      | undefined
    expect(tela).toBeDefined()
    for (const nome of ["usosCount", "saldoTotalCentavos", "saldoDisponivelCentavos"]) {
      const campo = tela?.fields.find((f) => f.name === nome)
      expect(campo, `campo derivado ${nome}`).toBeDefined()
      expect(campo?.insertable, `${nome} nunca entra pelo formulário`).toBe(false)
      expect(campo?.editable, `${nome} nunca edita`).toBe(false)
    }
  })
})

describe("fila de resgates", () => {
  it("lista resgates com valor BRL e status; filtro por status vai na query", async () => {
    renderizar()
    const linha = await screen.findByTestId("resgate-77")
    expect(within(linha).getByTestId("resgate-valor-77")).toHaveTextContent("R$ 40,00")
    expect(within(linha).getByTestId("resgate-status-77")).toHaveTextContent("Pendente")
    await userEvent.click(screen.getByRole("combobox", { name: /Status/i }))
    await userEvent.click(await screen.findByRole("option", { name: "Aprovado" }))
    await waitFor(() => {
      const chamada = chamadasDe("GET", "/vitrine/admin/cupons/resgates").at(-1)
      expect(chamada?.query).toMatchObject({ status: "aprovado" })
    })
  })

  it("aprovar envia apenas {resgateId} e reflete o status retornado pelo servidor", async () => {
    const user = userEvent.setup()
    renderizar()
    await user.click(await screen.findByTestId("btn-aprovar-77"))
    expect(await screen.findByTestId("alerta-sucesso")).toHaveTextContent(/77 aprovado/)
    const chamadas = chamadasDe("POST", "/vitrine/admin/cupons/resgates/aprovar")
    expect(chamadas).toHaveLength(1)
    // Identidade do operador NUNCA no payload — só o id do resgate.
    expect(chamadas[0].body).toEqual({ resgateId: 77 })
    expect(await screen.findByTestId("resgate-status-77")).toHaveTextContent("Aprovado")
    // Aprovado ⇒ botão "Marcar pago" surge no lugar de aprovar/recusar.
    expect(screen.getByTestId("btn-marcar-pago-77")).toBeInTheDocument()
    expect(screen.queryByTestId("btn-aprovar-77")).toBeNull()
  })

  it("recusar exige motivo: confirmar desabilitado até 3 caracteres; body estrito", async () => {
    const user = userEvent.setup()
    renderizar()
    await user.click(await screen.findByTestId("btn-recusar-77"))
    const confirmar = await screen.findByTestId("btn-confirmar-recusa")
    expect(confirmar).toBeDisabled()
    const campo = screen.getByTestId("campo-motivo-recusa")
    await user.type(campo, "ab")
    expect(confirmar).toBeDisabled()
    await user.type(campo, "c")
    await waitFor(() => expect(confirmar).toBeEnabled())
    await user.click(confirmar)
    expect(await screen.findByTestId("alerta-sucesso")).toHaveTextContent("recusado com motivo")
    const chamada = chamadasDe("POST", "/vitrine/admin/cupons/resgates/recusar")[0]
    expect(chamada.body).toEqual({ resgateId: 77, motivo: "abc" })
    expect(await screen.findByTestId("resgate-motivo-77")).toHaveTextContent("abc")
  })

  it("marcar pago exige comprovante anexado via módulo de assets (upload multipart)", async () => {
    estado.fila = [resgateCom({ status: "aprovado", aprovadoPor: 1 })]
    const user = userEvent.setup()
    renderizar()
    await user.click(await screen.findByTestId("btn-marcar-pago-77"))
    const confirmar = await screen.findByTestId("btn-confirmar-pagamento")
    // Sem anexo, nada de "pago" — o contrato exige assetComprovanteId.
    expect(confirmar).toBeDisabled()
    const arquivo = new File(["png"], "comprovante.png", { type: "image/png" })
    await user.upload(screen.getByTestId("input-comprovante"), arquivo)
    expect(await screen.findByTestId("anexo-pronto")).toHaveTextContent("asset 4100")
    await waitFor(() => expect(confirmar).toBeEnabled())
    await user.click(confirmar)
    const upload = chamadasDe("POST", "/vitrine/assinaturas/comprovantes")
    expect(upload).toHaveLength(1)
    expect(upload[0].body).toBeInstanceOf(FormData)
    const chamada = chamadasDe("POST", "/vitrine/admin/cupons/resgates/marcar-pago")[0]
    expect(chamada.body).toEqual({ resgateId: 77, assetComprovanteId: 4100 })
    expect(await screen.findByTestId("resgate-comprovante-77")).toHaveTextContent("asset 4100")
  })

  it("falha do upload NÃO marca pago e mantém o erro canônico na tela", async () => {
    estado.fila = [resgateCom({ status: "aprovado", aprovadoPor: 1 })]
    estado.uploadOk = false
    const user = userEvent.setup()
    renderizar()
    await user.click(await screen.findByTestId("btn-marcar-pago-77"))
    await user.upload(screen.getByTestId("input-comprovante"), new File(["x"], "c.png"))
    expect(await screen.findByTestId("alerta-erro")).toHaveTextContent("Storage indisponível")
    expect(chamadasDe("POST", "/vitrine/admin/cupons/resgates/marcar-pago")).toHaveLength(0)
    expect(await screen.findByTestId("resgate-status-77")).toHaveTextContent("Aprovado")
  })
})

describe("usos por cupom + estorno", () => {
  it("consulta usos por cupom com snapshot congelado e status do pedido", async () => {
    const user = userEvent.setup()
    renderizar()
    await user.click(screen.getByTestId("aba-usos"))
    await user.type(screen.getByTestId("campo-cupom-id"), "5")
    await user.click(screen.getByTestId("btn-carregar-usos"))
    const linha = await screen.findByTestId("uso-10")
    expect(within(linha).getByTestId("uso-pedido-10")).toHaveTextContent("321")
    expect(within(linha).getByTestId("uso-snapshot-10")).toHaveTextContent("setup 50%")
    expect(chamadasDe("GET", "/vitrine/admin/cupons/5/usos")).toHaveLength(1)
  })

  it("estorno envia {motivo} para o endpoint admin e reporta créditos cancelados", async () => {
    const user = userEvent.setup()
    renderizar()
    await user.click(screen.getByTestId("aba-usos"))
    await user.type(screen.getByTestId("campo-cupom-id"), "5")
    await user.click(screen.getByTestId("btn-carregar-usos"))
    await user.click(await screen.findByTestId("btn-estornar-321"))
    await user.type(await screen.findByTestId("campo-motivo-estorno"), "Venda cancelada")
    await user.click(screen.getByTestId("btn-confirmar-estorno"))
    expect(await screen.findByTestId("alerta-sucesso")).toHaveTextContent(
      "2 lançamento(s) de crédito cancelado(s)",
    )
    const chamada = chamadasDe("POST", "/vitrine/admin/pedidos/321/estorno")[0]
    expect(chamada.body).toEqual({ motivo: "Venda cancelada" })
  })

  it("estorno sem motivo omite a chave do body (contrato opcional)", async () => {
    const user = userEvent.setup()
    renderizar()
    await user.click(screen.getByTestId("aba-usos"))
    await user.type(screen.getByTestId("campo-cupom-id"), "5")
    await user.click(screen.getByTestId("btn-carregar-usos"))
    await user.click(await screen.findByTestId("btn-estornar-321"))
    await user.click(await screen.findByTestId("btn-confirmar-estorno"))
    await waitFor(() =>
      expect(chamadasDe("POST", "/vitrine/admin/pedidos/321/estorno")).toHaveLength(1),
    )
    expect(chamadasDe("POST", "/vitrine/admin/pedidos/321/estorno")[0].body).toEqual({})
  })
})

describe("papel (C7/C8): escrita exclusiva de admin", () => {
  it.each(["gerente", "operador"] as const)(
    "%s vê a fila mas NENHUMA ação de escrita",
    async (perfil) => {
      estado.perfil = perfil
      renderizar()
      const linha = await screen.findByTestId("resgate-77")
      expect(within(linha).getByText("somente admin")).toBeInTheDocument()
      expect(screen.queryByTestId("btn-aprovar-77")).toBeNull()
      expect(screen.queryByTestId("btn-recusar-77")).toBeNull()
      expect(screen.queryByTestId("btn-marcar-pago-77")).toBeNull()
      // Aba usos também fica sem o botão de estorno.
      await userEvent.click(screen.getByTestId("aba-usos"))
      await userEvent.type(screen.getByTestId("campo-cupom-id"), "5")
      await userEvent.click(screen.getByTestId("btn-carregar-usos"))
      expect(await screen.findByTestId("uso-10"))
      expect(screen.queryByTestId("btn-estornar-321")).toBeNull()
    },
  )
})

describe("transporte", () => {
  it("nenhum HTTP direto da UI — tudo pelo api-client (fetch global intacto)", async () => {
    renderizar()
    await screen.findByTestId("resgate-77")
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(estado.chamadas.length).toBeGreaterThan(0)
  })
})
