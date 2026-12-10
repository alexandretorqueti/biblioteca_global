/**
 * Vitrine cliente — WhatsApp autenticado (tarefa "Associação ao WhatsApp",
 * subtarefa 5).
 *
 * Specs com fetch stub (padrão `whatsapp-client.spec.ts`/`api-client.spec.ts`):
 * as três funções atravessam o ApiHttpClient REAL — prova de que o
 * api-client é a única camada HTTP e de que os erros de transporte seguem o
 * padrão do pacote (`ApiClientError` com status/mensagem do servidor):
 * - rotas/métodos exatos do controller (`/vitrine/cliente/whatsapp`,
 *   `.../qr`, `.../alcance`), sempre `auth: "access"` (Bearer do token
 *   store; identidade resolvida server-side pelo `sub`);
 * - request de alcance validado LOCALMENTE pelo schema strict shared ANTES
 *   de sair (combinações incoerentes/chave extra/E.164 inválido nunca viram
 *   requisição);
 * - resposta fora do contrato zod vira `ApiClientError` INVALID_RESPONSE
 *   (nunca dado inventado para a tela);
 * - poll aceita payload SEM `numerosBloqueados` (campo aditivo opcional até
 *   a coluna existir) e com `lista_negra` quando presente.
 */
import { describe, expect, it } from "vitest"
import type { FetchFn } from "../types"
import { ApiClientError } from "../errors"
import { ApiHttpClient } from "../http"
import {
  vitrineClienteWhatsappConsultar,
  vitrineClienteWhatsappDefinirAlcance,
  vitrineClienteWhatsappGerarQr,
} from "../vitrine-cliente-whatsapp-client"

interface RegistroRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: unknown
}

interface RespostaFake {
  status: number
  body?: unknown
}

/** Fetch fake programável: responde por fila e registra o que saiu. */
class FakeFetch {
  requests: RegistroRequest[] = []
  private respostas: RespostaFake[] = []

  enqueue(...respostas: RespostaFake[]): void {
    this.respostas.push(...respostas)
  }

  handler: FetchFn = async (url, init) => {
    this.requests.push({
      url,
      method: init.method,
      headers: init.headers,
      body:
        init.body === undefined
          ? undefined
          : typeof init.body === "string"
            ? (JSON.parse(init.body) as unknown)
            : init.body,
    })
    const resposta = this.respostas.shift() ?? { status: 200, body: {} }
    return {
      status: resposta.status,
      json: async () => resposta.body,
      text: async () => JSON.stringify(resposta.body ?? null),
    }
  }
}

const POLL = {
  statusPareamento: "qr_gerado",
  qr: "data:image/png;base64,QUFB",
  expiresAt: "2026-12-10T15:30:00.000Z",
  alcance: "whitelist",
  numerosPermitidos: ["+5511999998888"],
  numerosBloqueados: null,
} as const

const QR = {
  qr: "data:image/png;base64,QUFB",
  expiresAt: "2026-12-10T15:30:00.000Z",
} as const

const ALCANCE = {
  alcance: "lista_negra",
  numerosPermitidos: null,
  numerosBloqueados: ["+5511999997777"],
} as const

function montar(fake: FakeFetch): ApiHttpClient {
  return new ApiHttpClient({
    baseUrl: "https://api.test/api",
    tokens: {
      getAccessToken: () => "access-token",
      getRefreshToken: () => null,
      setAccessToken: () => undefined,
      setRefreshToken: () => undefined,
    },
    fetchImpl: fake.handler,
  })
}

describe("vitrineClienteWhatsappConsultar", () => {
  it("usa GET /vitrine/cliente/whatsapp com token de acesso e devolve o poll validado", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: POLL })

    await expect(vitrineClienteWhatsappConsultar(montar(fake))).resolves.toEqual(POLL)

    expect(fake.requests).toHaveLength(1)
    const [pedido] = fake.requests
    expect(pedido?.method).toBe("GET")
    expect(pedido?.url).toBe("https://api.test/api/vitrine/cliente/whatsapp")
    expect(pedido?.headers.Authorization).toBe("Bearer access-token")
    expect(pedido?.body).toBeUndefined()
  })

  it("poll legado SEM numerosBloqueados continua válido (campo aditivo opcional)", async () => {
    const legado = {
      statusPareamento: "pendente",
      qr: null,
      expiresAt: null,
      alcance: "todos",
      numerosPermitidos: null,
    }
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: legado })

    await expect(vitrineClienteWhatsappConsultar(montar(fake))).resolves.toEqual(legado)
  })

  it("status de pareamento fora do enum vira INVALID_RESPONSE (nunca dado inventado)", async () => {
    const fake = new FakeFetch()
    fake.enqueue({
      status: 200,
      body: { ...POLL, statusPareamento: "conectado" },
    })

    await expect(vitrineClienteWhatsappConsultar(montar(fake))).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("404 do backend (nenhum atendente ativo) chega como ApiClientError do padrão do pacote", async () => {
    const fake = new FakeFetch()
    fake.enqueue({
      status: 404,
      body: {
        code: "NOT_FOUND",
        message: "Nenhum atendente ativo vinculado ao seu usuário",
      },
    })

    const erro = await vitrineClienteWhatsappConsultar(montar(fake)).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(ApiClientError)
    expect(erro).toMatchObject({
      status: 404,
      code: "NOT_FOUND",
      message: "Nenhum atendente ativo vinculado ao seu usuário",
    })
  })
})

describe("vitrineClienteWhatsappGerarQr", () => {
  it("usa POST /vitrine/cliente/whatsapp/qr com token de acesso", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 201, body: QR })

    await expect(vitrineClienteWhatsappGerarQr(montar(fake))).resolves.toEqual(QR)

    const [pedido] = fake.requests
    expect(pedido?.method).toBe("POST")
    expect(pedido?.url).toBe("https://api.test/api/vitrine/cliente/whatsapp/qr")
    expect(pedido?.headers.Authorization).toBe("Bearer access-token")
  })

  it("QR fora do formato data URL vira INVALID_RESPONSE", async () => {
    const fake = new FakeFetch()
    fake.enqueue({
      status: 201,
      body: { qr: "https://exemplo.test/qr.png", expiresAt: QR.expiresAt },
    })

    await expect(vitrineClienteWhatsappGerarQr(montar(fake))).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("409 (já pareado) propaga o ApiClientError com a mensagem do servidor", async () => {
    const fake = new FakeFetch()
    fake.enqueue({
      status: 409,
      body: { code: "CONFLICT", message: "WhatsApp já pareado com este atendente" },
    })

    await expect(vitrineClienteWhatsappGerarQr(montar(fake))).rejects.toMatchObject({
      status: 409,
      code: "CONFLICT",
      message: "WhatsApp já pareado com este atendente",
    })
  })
})

describe("vitrineClienteWhatsappDefinirAlcance", () => {
  it("usa PUT /vitrine/cliente/whatsapp/alcance com o corpo strict e devolve o estado gravado", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: ALCANCE })

    await expect(
      vitrineClienteWhatsappDefinirAlcance(montar(fake), {
        alcance: "lista_negra",
        numerosBloqueados: ["+5511999997777"],
      }),
    ).resolves.toEqual(ALCANCE)

    const [pedido] = fake.requests
    expect(pedido?.method).toBe("PUT")
    expect(pedido?.url).toBe("https://api.test/api/vitrine/cliente/whatsapp/alcance")
    expect(pedido?.headers.Authorization).toBe("Bearer access-token")
    expect(pedido?.headers["Content-Type"]).toBe("application/json")
    expect(pedido?.body).toEqual({
      alcance: "lista_negra",
      numerosBloqueados: ["+5511999997777"],
    })
  })

  it("whitelist sem numerosPermitidos é barrada ANTES de sair (nenhuma requisição)", async () => {
    const fake = new FakeFetch()

    await expect(
      vitrineClienteWhatsappDefinirAlcance(montar(fake), { alcance: "whitelist" }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" })

    expect(fake.requests).toHaveLength(0)
  })

  it("alcance 'todos' com lista é barrado localmente (regra cruzada do shared)", async () => {
    const fake = new FakeFetch()

    await expect(
      vitrineClienteWhatsappDefinirAlcance(montar(fake), {
        alcance: "todos",
        numerosPermitidos: ["+5511999998888"],
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" })

    expect(fake.requests).toHaveLength(0)
  })

  it("número fora do E.164 nunca vira requisição", async () => {
    const fake = new FakeFetch()

    await expect(
      vitrineClienteWhatsappDefinirAlcance(montar(fake), {
        alcance: "lista_negra",
        numerosBloqueados: ["5511999997777"],
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" })

    expect(fake.requests).toHaveLength(0)
  })

  it("resposta fora do contrato vira INVALID_RESPONSE", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: { alcance: "lista_negra" } })

    await expect(
      vitrineClienteWhatsappDefinirAlcance(montar(fake), {
        alcance: "lista_negra",
        numerosBloqueados: ["+5511999997777"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
  })
})
