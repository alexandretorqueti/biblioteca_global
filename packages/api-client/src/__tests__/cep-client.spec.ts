/**
 * Cliente CEP (ViaCEP) — specs com fetch stub (padrão
 * `vitrine-cliente-whatsapp-client.spec.ts`): o contrato
 * `{endereco, bairro, cidade, estado} | null` é garantido por mock —
 * sucesso, CEP inexistente (`{"erro": "true"}` string real do ViaCEP e
 * booleano legado; 404), falha de rede, CEP incompleto
 * sem requisição e normalização de máscara. O cliente NUNCA lança.
 */
import { describe, expect, it } from "vitest"
import type { FetchFn } from "../types"
import {
  CepClient,
  buscarEnderecoPorCep,
  createCepClient,
  normalizarCep,
} from "../cep-client"

interface RegistroRequest {
  url: string
  method: string
}

interface RespostaFake {
  status: number
  body?: unknown
  /** Lança em vez de responder (simula falha de rede). */
  falhaRede?: boolean
}

/** Fetch fake programável: responde por fila e registra o que saiu. */
class FakeFetch {
  requests: RegistroRequest[] = []
  private respostas: RespostaFake[] = []

  enqueue(...respostas: RespostaFake[]): void {
    this.respostas.push(...respostas)
  }

  readonly impl: FetchFn = async (url, init) => {
    this.requests.push({ url, method: init.method })
    const proxima = this.respostas.shift()
    if (!proxima) throw new Error("FakeFetch: resposta não enfileirada")
    if (proxima.falhaRede) throw new Error("network failure")
    const status = proxima.status
    const body = proxima.body
    return {
      status,
      json: async () => body,
    }
  }
}

const RESPOSTA_OK = {
  cep: "01310100",
  logradouro: "Avenida Paulista",
  complemento: "de 615 a 1510 - lado par",
  bairro: "Bela Vista",
  localidade: "São Paulo",
  uf: "SP",
  ibge: "3550308",
  ddd: "11",
}

describe("CepClient (ViaCEP)", () => {
  it("normaliza CEP com máscara para 8 dígitos antes da chamada", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: RESPOSTA_OK })
    const client = new CepClient({ fetchImpl: fake.impl })

    const resultado = await client.buscarPorCep("01310-100")

    expect(resultado).toEqual({
      endereco: "Avenida Paulista",
      bairro: "Bela Vista",
      cidade: "São Paulo",
      estado: "SP",
    })
    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0]!.url).toBe(
      "https://viacep.com.br/ws/01310100/json/",
    )
    expect(fake.requests[0]!.method).toBe("GET")
  })

  it("aceita CEP já com 8 dígitos (sem máscara)", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: RESPOSTA_OK })
    const client = new CepClient({ fetchImpl: fake.impl })

    const resultado = await client.buscarPorCep("01310100")

    expect(resultado).not.toBeNull()
    expect(fake.requests[0]!.url).toBe(
      "https://viacep.com.br/ws/01310100/json/",
    )
  })

  it("normalizarCep remove tudo que não for dígito", () => {
    expect(normalizarCep("01310-100")).toBe("01310100")
    expect(normalizarCep("01.310-100")).toBe("01310100")
    expect(normalizarCep("01310100")).toBe("01310100")
    expect(normalizarCep("abc123")).toBe("123")
    expect(normalizarCep("")).toBe("")
  })

  it("CEP com menos de 8 dígitos não dispara requisição e retorna null", async () => {
    const fake = new FakeFetch()
    const client = new CepClient({ fetchImpl: fake.impl })

    expect(await client.buscarPorCep("")).toBeNull()
    expect(await client.buscarPorCep("01310")).toBeNull()
    expect(await client.buscarPorCep("01310-10")).toBeNull()
    expect(fake.requests).toHaveLength(0)
  })

  it("CEP inexistente (erro: true) retorna null", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: { erro: true } })
    const client = new CepClient({ fetchImpl: fake.impl })

    expect(await client.buscarPorCep("99999999")).toBeNull()
    expect(fake.requests).toHaveLength(1)
  })

  // Payload REAL do ViaCEP verificado via curl https://viacep.com.br/ws/99999999/json/
  // → HTTP 200 com `{"erro": "true"}` (STRING), não booleano.
  it("CEP inexistente na forma real da API ({ erro: 'true' } string, HTTP 200) retorna null", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: { erro: "true" } })
    const client = new CepClient({ fetchImpl: fake.impl })

    expect(await client.buscarPorCep("99999-876")).toBeNull()
    expect(fake.requests).toHaveLength(1)
  })

  it("campo erro não-boleano nem string 'true' NÃO é tratado como inexistente", async () => {
    const fake = new FakeFetch()
    // `erro: "false"` (ou outro valor fora do contrato) deve mapear o registro,
    // não retornar null — o guard só reconhece as duas formas reais documentadas.
    fake.enqueue({ status: 200, body: { erro: "false", logradouro: "Rua B", uf: "RJ" } })
    const client = new CepClient({ fetchImpl: fake.impl })

    expect(await client.buscarPorCep("20040-020")).toEqual({
      endereco: "Rua B",
      bairro: "",
      cidade: "",
      estado: "RJ",
    })
  })

  it("HTTP 404 retorna null sem lançar", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 404, body: undefined })
    const client = new CepClient({ fetchImpl: fake.impl })

    expect(await client.buscarPorCep("01310100")).toBeNull()
  })

  it("falha de rede retorna null sem lançar", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 0, falhaRede: true })
    const client = new CepClient({ fetchImpl: fake.impl })

    expect(await client.buscarPorCep("01310100")).toBeNull()
  })

  it("resposta fora do contrato (não-objeto) retorna null", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: "texto solto" })
    const client = new CepClient({ fetchImpl: fake.impl })

    expect(await client.buscarPorCep("01310100")).toBeNull()
  })

  it("campos ausentes viram string vazia (nunca undefined)", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: { logradouro: "Rua A", uf: "SP" } })
    const client = new CepClient({ fetchImpl: fake.impl })

    expect(await client.buscarPorCep("01310100")).toEqual({
      endereco: "Rua A",
      bairro: "",
      cidade: "",
      estado: "SP",
    })
  })

  it("createCepClient/buscarEnderecoPorCep expostos pelo index do pacote", async () => {
    const fake = new FakeFetch()
    fake.enqueue({ status: 200, body: RESPOSTA_OK })

    const client = createCepClient({ fetchImpl: fake.impl })
    expect(client).toBeInstanceOf(CepClient)

    const resultado = await buscarEnderecoPorCep("01310-100", {
      fetchImpl: fake.impl,
    })
    expect(resultado?.endereco).toBe("Avenida Paulista")
  })
})
