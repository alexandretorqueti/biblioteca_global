import { describe, expect, it } from "vitest"
import { ApiClientError, isApiClientError } from "../index"

/**
 * `isApiClientError` — guard estrutural (adição sem breaking change).
 *
 * Prova central: um erro lançado por UMA cópia do módulo (simulada aqui por
 * uma segunda definição da classe e por um objeto serializado com
 * name/status/code) deve ser classificado pela OUTRA cópia — situação real
 * quando o bundler duplica `errors.ts` entre chunks e `instanceof` cru
 * passaria a devolver false, mandando um 5xx do servidor para o ramo de
 * «falha de transporte» das telas.
 */

/** Segunda cópia da classe (mesma marca do construtor, protótipo diferente). */
class ApiClientErrorOutraCopia extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = "ApiClientError"
  }
}

describe("isApiClientError (guard estrutural)", () => {
  it("aceita instância real da classe exportada", () => {
    const erro = new ApiClientError(502, "HTTP_502", "Bad gateway")
    expect(isApiClientError(erro)).toBe(true)
    // Estreitamento útil: status/code/message acessíveis.
    if (isApiClientError(erro)) {
      expect(erro.status).toBe(502)
      expect(erro.code).toBe("HTTP_502")
      expect(erro.message).toBe("Bad gateway")
    }
  })

  it("classifica erro lançado por OUTRA cópia do módulo (instanceof cru falha)", () => {
    const outra = new ApiClientErrorOutraCopia(502, "HTTP_502", "Upstream indisponível")
    expect(outra instanceof ApiClientError).toBe(false)
    expect(isApiClientError(outra)).toBe(true)
    if (isApiClientError(outra)) {
      expect(outra.status).toBe(502)
      expect(outra.code).toBe("HTTP_502")
    }
  })

  it("classifica objeto serializado com name/status/code (travessia de fronteira de módulo)", () => {
    const serializado = Object.assign(
      new Error("Não foi possível gerar o QR"),
      { name: "ApiClientError", status: 502, code: "HTTP_502" },
    )
    expect(serializado instanceof ApiClientError).toBe(false)
    expect(isApiClientError(serializado)).toBe(true)
  })

  it("rejeita rejeição de transporte (TypeError de fetch) — ramo de internet", () => {
    expect(isApiClientError(new TypeError("Failed to fetch"))).toBe(false)
  })

  it("rejeita Error genérico e marcas incompletas", () => {
    expect(isApiClientError(new Error("boom"))).toBe(false)
    // name certo sem status numérico não é suficiente
    expect(
      isApiClientError(Object.assign(new Error("sem status"), { name: "ApiClientError" })),
    ).toBe(false)
    // status não-numérico não vale
    expect(
      isApiClientError(
        Object.assign(new Error("status ruim"), {
          name: "ApiClientError",
          status: "502",
        }),
      ),
    ).toBe(false)
  })

  it("rejeita não-Errors e valores primitivos", () => {
    expect(isApiClientError({ name: "ApiClientError", status: 502 })).toBe(false)
    expect(isApiClientError(null)).toBe(false)
    expect(isApiClientError(undefined)).toBe(false)
    expect(isApiClientError("ApiClientError")).toBe(false)
    expect(isApiClientError(502)).toBe(false)
  })
})

describe("ApiClientError (comportamento existente preservado)", () => {
  it("mantém nome, status, code e detalhes", () => {
    const erro = new ApiClientError(409, "CONFLICT", "Já pareado", { a: 1 })
    expect(erro).toBeInstanceOf(Error)
    expect(erro.name).toBe("ApiClientError")
    expect(erro.status).toBe(409)
    expect(erro.code).toBe("CONFLICT")
    expect(erro.details).toEqual({ a: 1 })
  })

  it("fromResponse continua fabricando HTTP_<status> sem code no corpo", () => {
    const erro = ApiClientError.fromResponse(502, { status: "erro" })
    expect(erro.code).toBe("HTTP_502")
    expect(erro.status).toBe(502)
    expect(isApiClientError(erro)).toBe(true)
  })
})
