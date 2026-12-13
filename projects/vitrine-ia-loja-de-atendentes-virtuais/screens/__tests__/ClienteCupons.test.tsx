// @vitest-environment jsdom
/**
 * ClienteCupons — área do DONO de cupons (tarefa 1269/S6 — C6/C8).
 *
 * Prova os critérios de aceite:
 * - registry/config: `customScreens["vitrine-cliente-cupons"]` É o
 *   componentId exportado; o item vive no grupo "Cliente" com roleFilter
 *   ["visualizador"] (mesma família de meus-dados/treinamento/whatsapp) e o
 *   config inteiro continua válido contra o zod de shared (o import executa
 *   o .parse da fonte);
 * - meus cupons com saldo DISPONÍVEL/TOTAL e previsão de liberação vindos do
 *   endpoint de saldo (ledger derivado — a tela nunca inventa número);
 * - extrato detalhado (tipo, valor, liberação, status, motivo de cancelamento);
 * - histórico de resgates: valor/data/status, motivo quando recusado e
 *   COMPROVANTE (asset) somente quando pago;
 * - chave PIX editável: formato inválido barrado client-side SEM HTTP; válida
 *   vai a PUT /vitrine/cliente/cupons/:id/chave-pix com body só {chavePix}
 *   (identidade nunca no payload);
 * - resgate ≤ saldo disponível: acima do saldo mostra erro e NÃO envia; no
 *   limite, POST /vitrine/cliente/cupons/resgates com {cupomId, valorCentavos};
 * - UI não fala HTTP: todo tráfego passa pelo bundle mockado (api-client) e
 *   fetch global nunca é chamado.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import type {
  VitrineCupomExtratoItem,
  VitrineCupomResgateItem,
  VitrineCupomSaldo,
} from "@biblioteca-global/shared"
import { config } from "../../config"
import ClienteCupons, { componentId } from "../cliente-cupons"
import { customScreens } from "../registry"

interface Chamada {
  method: string
  path: string
  body?: unknown
  query?: Record<string, unknown>
  auth?: string
}

const CUPOM: Record<string, unknown> = {
  cupomId: 5,
  codigo: "PARCEIRO50",
  status: "ativo",
  descontoSetupPct: 50,
  descontoMensalidadePct: 50,
  duracaoMeses: 3,
  redistributionSetupTipo: "percentual",
  redistributionSetupValor: 20,
  redistributionMensalidadePct: 10,
  redistributionMeses: 6,
  chavePix: "ana@pix.com",
  validade: null,
  maxUsos: null,
  usosCount: 2,
  saldoDisponivelCentavos: 4000,
  saldoTotalCentavos: 9000,
  criadoEm: "2026-12-01T10:00:00.000Z",
}

const SALDO: VitrineCupomSaldo = {
  cupomId: 5,
  codigoCupom: "PARCEIRO50",
  saldoTotalCentavos: 9000,
  saldoDisponivelCentavos: 4000,
  saldoAVencerCentavos: 5000,
  resgatesPendentesCentavos: 0,
  proximaLiberacaoEm: "2027-01-05T12:00:00.000Z",
  chavePix: "ana@pix.com",
}

const EXTRATO: VitrineCupomExtratoItem[] = [
  {
    creditoId: 900,
    cupomId: 5,
    codigoCupom: "PARCEIRO50",
    pedidoId: 321,
    tipo: "setup",
    mesReferencia: null,
    valorCentavos: 2985,
    origem: "venda",
    status: "ativo",
    criadoEm: "2026-12-02T09:00:00.000Z",
    liberadoEm: "2027-01-01T09:00:00.000Z",
    motivoCancelamento: null,
  },
  {
    creditoId: 901,
    cupomId: 5,
    codigoCupom: "PARCEIRO50",
    pedidoId: 321,
    tipo: "mensalidade",
    mesReferencia: 1,
    valorCentavos: 1485,
    origem: "venda",
    status: "cancelado",
    criadoEm: "2026-12-02T09:00:00.000Z",
    liberadoEm: "2027-02-01T09:00:00.000Z",
    motivoCancelamento: "Estorno da venda 321",
  },
]

const RESGATES: VitrineCupomResgateItem[] = [
  {
    resgateId: 70,
    cupomId: 5,
    codigoCupom: "PARCEIRO50",
    valorCentavos: 3000,
    status: "pago",
    solicitadoEm: "2026-12-05T11:00:00.000Z",
    atualizadoEm: "2026-12-06T15:00:00.000Z",
    aprovadoPor: null,
    comprovanteAssetId: 4100,
    motivoRecusa: null,
  },
  {
    resgateId: 71,
    cupomId: 5,
    codigoCupom: "PARCEIRO50",
    valorCentavos: 1000,
    status: "recusado",
    solicitadoEm: "2026-12-07T11:00:00.000Z",
    atualizadoEm: "2026-12-08T15:00:00.000Z",
    aprovadoPor: null,
    comprovanteAssetId: null,
    motivoRecusa: "Saldo ainda em vesting",
  },
]

const estado = vi.hoisted(() => ({
  chamadas: [] as Array<Record<string, unknown>>,
  chavePixEnviada: "sem chamada" as unknown,
  resgateCriado: null as Record<string, unknown> | null,
  falharLista: false,
}))

function registrarChamada(chamada: Chamada): void {
  estado.chamadas.push(chamada as Record<string, unknown>)
}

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
    registrarChamada({ method, path, ...opts })
    if (method === "GET" && path === "/vitrine/cliente/cupons") {
      if (estado.falharLista) {
        const { ApiClientError } = await import("@biblioteca-global/api-client")
        throw new ApiClientError(404, "NOT_FOUND", "Cupom não pertence a você")
      }
      return { itens: [CUPOM], total: 1 }
    }
    if (method === "GET" && path === "/vitrine/cliente/cupons/saldo") {
      return SALDO
    }
    if (method === "GET" && path === "/vitrine/cliente/cupons/extrato") {
      return { itens: EXTRATO, total: EXTRATO.length, page: 1, pageSize: 100 }
    }
    if (method === "GET" && path === "/vitrine/cliente/cupons/resgates") {
      return { itens: RESGATES, total: RESGATES.length }
    }
    if (method === "PUT" && /^\/vitrine\/cliente\/cupons\/\d+\/chave-pix$/.test(path)) {
      estado.chavePixEnviada = opts.body
      return { ...CUPOM, chavePix: (opts.body as { chavePix: string | null }).chavePix }
    }
    if (method === "POST" && path === "/vitrine/cliente/cupons/resgates") {
      estado.resgateCriado = opts.body as Record<string, unknown>
      return {
        resgateId: 72,
        cupomId: 5,
        codigoCupom: "PARCEIRO50",
        valorCentavos: (opts.body as { valorCentavos: number }).valorCentavos,
        status: "pendente",
        solicitadoEm: "2026-12-12T12:00:00.000Z",
        atualizadoEm: "2026-12-12T12:00:00.000Z",
        aprovadoPor: null,
        comprovanteAssetId: null,
        motivoRecusa: null,
      }
    }
    throw new Error(`rota não esperada: ${method} ${path}`)
  }
  // Bundle ESTÁVEL como no app real (contexto memoizado) — bundle novo por
  // render re-dispara a carga e reseta formulários (padrão das specs irmã).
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
      <ClienteCupons />
    </BibliotecaThemeProvider>,
  )
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  estado.chamadas.length = 0
  estado.chavePixEnviada = "sem chamada"
  estado.resgateCriado = null
  estado.falharLista = false
  fetchSpy = vi.fn()
  vi.stubGlobal("fetch", fetchSpy)
})

afterEach(() => {
  vi.unstubAllGlobals()
  cleanup()
})

describe("contrato registry + config (C6/C8)", () => {
  it("registry registra a tela pela chave componentId exportada", () => {
    expect(componentId).toBe("vitrine-cliente-cupons")
    expect(customScreens[componentId]).toBe(ClienteCupons)
  })

  it("config expõe a tela no grupo Cliente com roleFilter [visualizador]", () => {
    const grupo = config.groups.find((g) => g.id === "cliente")
    expect(grupo, "grupo Cliente deve existir").toBeDefined()
    const item = grupo?.items.find((i) => i.id === "cupons")
    expect(item, "item 'cupons' no grupo Cliente").toBeDefined()
    expect(item?.roleFilter).toEqual(["visualizador"])
    expect(item?.screen).toEqual({ kind: "custom", componentId: "vitrine-cliente-cupons" })
  })

  it("admin/gerente/operador NÃO veem o item do dono (roleFilter só visualizador)", () => {
    const item = config.groups
      .flatMap((g) => g.items)
      .find((i) => i.id === "cupons")
    expect(item?.roleFilter).not.toContain("admin")
  })
})

describe("carregamento da área do dono", () => {
  it("renderiza meus cupons com saldo disponível/total e previsão de liberação", async () => {
    renderizar()
    const card = await screen.findByTestId("cupom-5")
    expect(within(card).getByTestId("cupom-codigo-5")).toHaveTextContent("PARCEIRO50")
    expect(within(card).getByTestId("cupom-saldo-disponivel-5")).toHaveTextContent("R$ 40,00")
    expect(within(card).getByTestId("cupom-saldo-total-5")).toHaveTextContent("R$ 90,00")
    expect(within(card).getByTestId("cupom-proxima-liberacao-5")).toBeInTheDocument()
    // Saldo é DERIVADO — lido do endpoint específico do cupom, nunca do list.
    const saldo = chamadasDe("GET", "/vitrine/cliente/cupons/saldo")
    expect(saldo).toHaveLength(1)
    expect(saldo[0].query).toMatchObject({ cupomId: 5 })
  })

  it("extrato detalha tipo, valor, liberação e motivo de cancelamento", async () => {
    renderizar()
    await screen.findByTestId("cupom-5")
    const linhaSetup = await screen.findByTestId("extrato-linha-900")
    expect(within(linhaSetup).getByTestId("extrato-tipo-900")).toHaveTextContent(/implantação/i)
    expect(within(linhaSetup).getByTestId("extrato-valor-900")).toHaveTextContent("R$ 29,85")
    const linhaCancelada = await screen.findByTestId("extrato-linha-901")
    expect(within(linhaCancelada).getByTestId("extrato-motivo-901")).toHaveTextContent(
      "Estorno da venda 321",
    )
  })

  it("histórico de resgates mostra comprovante quando pago e motivo quando recusado", async () => {
    renderizar()
    await screen.findByTestId("cupom-5")
    const pago = await screen.findByTestId("resgate-70")
    expect(within(pago).getByTestId("resgate-comprovante-70")).toHaveTextContent("asset 4100")
    expect(within(pago).queryByTestId("resgate-motivo-70")).toBeNull()
    const recusado = await screen.findByTestId("resgate-71")
    expect(within(recusado).getByTestId("resgate-motivo-71")).toHaveTextContent(
      "Saldo ainda em vesting",
    )
    expect(within(recusado).queryByTestId("resgate-comprovante-71")).toBeNull()
  })
})

describe("chave PIX editável (C6)", () => {
  it("formato inválido é barrado client-side SEM nenhuma chamada HTTP", async () => {
    const user = userEvent.setup()
    renderizar()
    await screen.findByTestId("cupom-5")
    const campo = screen.getByTestId("campo-chave-pix-5")
    await user.clear(campo)
    await user.type(campo, "chave-invalida-xyz")
    await user.click(screen.getByTestId("btn-salvar-chave-5"))
    expect(await screen.findByTestId("alerta-erro")).toHaveTextContent(/Chave PIX inválida/i)
    expect(chamadasDe("PUT", /chave-pix/)).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("formato válido envia PUT com body apenas {chavePix} (identidade nunca no payload)", async () => {
    const user = userEvent.setup()
    renderizar()
    await screen.findByTestId("cupom-5")
    const campo = screen.getByTestId("campo-chave-pix-5")
    await user.clear(campo)
    await user.type(campo, "novo@pix.com")
    await user.click(screen.getByTestId("btn-salvar-chave-5"))
    await screen.findByTestId("alerta-sucesso")
    const chamadas = chamadasDe("PUT", "/vitrine/cliente/cupons/5/chave-pix")
    expect(chamadas).toHaveLength(1)
    expect(estado.chavePixEnviada).toEqual({ chavePix: "novo@pix.com" })
  })
})

describe("solicitação de resgate ≤ saldo disponível (C6)", () => {
  it("valor ACIMA do saldo mostra erro e não envia nada", async () => {
    const user = userEvent.setup()
    renderizar()
    await screen.findByTestId("cupom-5")
    await user.click(screen.getByTestId("btn-solicitar-resgate-5"))
    const modal = await screen.findByTestId("modal-resgate")
    await user.type(within(modal).getByTestId("campo-valor-resgate"), "5000")
    await user.click(within(modal).getByTestId("btn-confirmar-resgate"))
    expect(await screen.findByTestId("alerta-erro")).toHaveTextContent(
      /excede o saldo disponível/,
    )
    expect(estado.resgateCriado).toBeNull()
    expect(chamadasDe("POST", "/vitrine/cliente/cupons/resgates")).toHaveLength(0)
  })

  it("valor dentro do saldo envia POST {cupomId, valorCentavos} sem identidade", async () => {
    const user = userEvent.setup()
    renderizar()
    await screen.findByTestId("cupom-5")
    await user.click(screen.getByTestId("btn-solicitar-resgate-5"))
    const modal = await screen.findByTestId("modal-resgate")
    await user.type(within(modal).getByTestId("campo-valor-resgate"), "3000")
    await user.click(within(modal).getByTestId("btn-confirmar-resgate"))
    await waitFor(() => expect(estado.resgateCriado).not.toBeNull())
    expect(estado.resgateCriado).toEqual({ cupomId: 5, valorCentavos: 3000 })
    expect(await screen.findByTestId("alerta-sucesso")).toHaveTextContent(/Resgate solicitado/)
  })

  it("valor não numérico é barrado sem HTTP", async () => {
    const user = userEvent.setup()
    renderizar()
    await screen.findByTestId("cupom-5")
    await user.click(screen.getByTestId("btn-solicitar-resgate-5"))
    const modal = await screen.findByTestId("modal-resgate")
    await user.type(within(modal).getByTestId("campo-valor-resgate"), "abc")
    await user.click(within(modal).getByTestId("btn-confirmar-resgate"))
    expect(await screen.findByTestId("alerta-erro")).toHaveTextContent(/centavos/)
    expect(estado.resgateCriado).toBeNull()
  })
})

describe("isolamento e transporte", () => {
  it("nenhum pedido HTTP sai direto da UI — tudo pelo api-client (fetch intacto)", async () => {
    renderizar()
    await screen.findByTestId("cupom-5")
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(estado.chamadas.length).toBeGreaterThan(0)
    // Toda chamada autenticada usa a sessão do projeto (auth "access") — o
    // dono é resolvido pelo token no servidor, jamais enviado no payload.
    for (const chamada of estado.chamadas as unknown as Chamada[]) {
      expect(chamada.auth, `${chamada.method} ${chamada.path}`).toBe("access")
    }
  })

  it("erro canônico do servidor (404 cupom alheio) chega como Alert, sem dados inventados", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    estado.falharLista = true
    renderizar()
    expect(await screen.findByTestId("alerta-erro")).toHaveTextContent(
      "Cupom não pertence a você",
    )
    // Sem lista, a tela não inventa cupons nem saldos.
    expect(screen.queryByTestId("cupom-5")).toBeNull()
  })
})
