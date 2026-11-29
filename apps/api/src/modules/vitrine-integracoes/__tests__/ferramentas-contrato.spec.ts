// @vitest-environment node
/**
 * Unit tests do contrato versionado de tools dinâmicas (macro #10, posição
 * 9/11 — subtarefa 2). Função pura — sem Nest, sem banco.
 *
 * Matriz: payload válido passa; extra/ausente/malformado rejeitados pelo
 * parse strict; método não-GET IMPOSSÍVEL por construção; cabeçalho sensível
 * rejeitado no parse; `parseManifestoFerramentasV1` falha tipada (nunca
 * ZodError crua).
 */
import { describe, expect, it } from "vitest"
import { ZodError } from "zod"
import {
  FerramentasContratoError,
  VITRINE_FERRAMENTAS_CONTRATO_VERSAO,
  ehCabecalhoSensivel,
  ferramentaIntegracaoV1Schema,
  manifestoFerramentasV1Schema,
  normalizarNomeCabecalho,
  parseManifestoFerramentasV1,
} from "../ferramentas-contrato"

const FERRAMENTA_VALIDA = {
  contratoVersao: 1,
  slug: "crm-do-cliente-10",
  nome: "CRM do Cliente",
  descricao: "Consulta somente-leitura (GET) à API externa \"CRM do Cliente\".",
  urlBase: "https://crm.example.com/api",
  metodo: "GET",
  headersNaoSensiveis: { "X-Fonte": "vitrine" },
  limiteRequisicoesMinuto: 60,
  entradaSchema: { formato: "query", parametros: [] },
}

const MANIFESTO_VALIDO = {
  contratoVersao: 1,
  ferramentas: [FERRAMENTA_VALIDA],
}

describe("ferramentaIntegracaoV1Schema — aceitação", () => {
  it("tool v1 completa passa", () => {
    expect(ferramentaIntegracaoV1Schema.safeParse(FERRAMENTA_VALIDA).success).toBe(true)
  })

  it("limite nulo passa (sem limite configurado)", () => {
    expect(
      ferramentaIntegracaoV1Schema.safeParse({
        ...FERRAMENTA_VALIDA,
        limiteRequisicoesMinuto: null,
      }).success,
    ).toBe(true)
  })

  it("entradaSchema com parâmetros válidos passa", () => {
    expect(
      ferramentaIntegracaoV1Schema.safeParse({
        ...FERRAMENTA_VALIDA,
        entradaSchema: {
          formato: "query",
          parametros: [{ nome: "id", tipo: "string", obrigatorio: true, descricao: "registro" }],
        },
      }).success,
    ).toBe(true)
  })
})

describe("ferramentaIntegracaoV1Schema — rejeições estruturais", () => {
  it("campo extra é rejeitado (strict)", () => {
    expect(
      ferramentaIntegracaoV1Schema.safeParse({ ...FERRAMENTA_VALIDA, credenciaisCifradas: "x" })
        .success,
    ).toBe(false)
  })

  it("campo ausente é rejeitado", () => {
    const semDescricao: Record<string, unknown> = { ...FERRAMENTA_VALIDA }
    delete semDescricao.descricao
    expect(ferramentaIntegracaoV1Schema.safeParse(semDescricao).success).toBe(false)
  })

  it("cada método não-GET é rejeitado — somente leitura por construção", () => {
    for (const metodo of ["POST", "PUT", "PATCH", "DELETE", "get", "Head"]) {
      expect(ferramentaIntegracaoV1Schema.safeParse({ ...FERRAMENTA_VALIDA, metodo }).success).toBe(
        false,
      )
    }
  })

  it("contratoVersao divergente no objeto da tool é rejeitado", () => {
    for (const versao of [0, 2, "1", null]) {
      expect(
        ferramentaIntegracaoV1Schema.safeParse({ ...FERRAMENTA_VALIDA, contratoVersao: versao })
          .success,
      ).toBe(false)
    }
  })

  it("slug fora de kebab-case é rejeitado", () => {
    for (const slug of ["CRM do Cliente", "crm_cliente", "crm/cliente", ""]) {
      expect(ferramentaIntegracaoV1Schema.safeParse({ ...FERRAMENTA_VALIDA, slug }).success).toBe(
        false,
      )
    }
  })

  it("urlBase malformada é rejeitada", () => {
    for (const urlBase of ["crm.example.com", "ftp://crm.example.com", "not a url"]) {
      expect(
        ferramentaIntegracaoV1Schema.safeParse({ ...FERRAMENTA_VALIDA, urlBase }).success,
      ).toBe(false)
    }
  })

  it("cabeçalho sensível no headersNaoSensiveis é rejeitado pelo parse", () => {
    for (const nome of ["Authorization", "X-Api-Key", "Cookie", "X-Access-Token", "Proxy-Authorization"]) {
      const resultado = ferramentaIntegracaoV1Schema.safeParse({
        ...FERRAMENTA_VALIDA,
        headersNaoSensiveis: { [nome]: "segredo-qualquer" },
      })
      expect(resultado.success, nome).toBe(false)
    }
  })

  it("valor de header não-string é rejeitado", () => {
    expect(
      ferramentaIntegracaoV1Schema.safeParse({
        ...FERRAMENTA_VALIDA,
        headersNaoSensiveis: { "X-Fonte": 42 },
      }).success,
    ).toBe(false)
  })

  it("entradaSchema com corpo (formato != query) é rejeitado", () => {
    expect(
      ferramentaIntegracaoV1Schema.safeParse({
        ...FERRAMENTA_VALIDA,
        entradaSchema: { formato: "json", parametros: [] },
      }).success,
    ).toBe(false)
  })
})

describe("ehCabecalhoSensivel / normalizarNomeCabecalho", () => {
  it("normaliza para minúsculo alfanumérico", () => {
    expect(normalizarNomeCabecalho("X-Api-Key")).toBe("xapikey")
    expect(normalizarNomeCabecalho(" Proxy-Authorization ")).toBe("proxyauthorization")
  })

  it("detecta variações de nomes sensíveis", () => {
    for (const nome of [
      "authorization",
      "Authorization",
      "AUTHORIZATION",
      "x-api-key",
      "apikey",
      "API Key",
      "Cookie",
      "Set-Cookie",
      "x-access-token",
      "bearer-token",
      "client_secret",
      "X-Credencial",
    ]) {
      expect(ehCabecalhoSensivel(nome), nome).toBe(true)
    }
  })

  it("não marca cabeçalhos comuns como sensíveis", () => {
    for (const nome of ["X-Fonte", "Content-Type", "Accept", "X-Request-Id", "User-Agent"]) {
      expect(ehCabecalhoSensivel(nome), nome).toBe(false)
    }
  })
})

describe("parseManifestoFerramentasV1 — falhas tipadas", () => {
  it("manifesto válido passa e devolve o dado parseado", () => {
    const manifesto = parseManifestoFerramentasV1(MANIFESTO_VALIDO)
    expect(manifesto.ferramentas).toHaveLength(1)
    expect(manifesto.contratoVersao).toBe(VITRINE_FERRAMENTAS_CONTRATO_VERSAO)
  })

  it("versão divergente → FerramentasContratoError versao_invalida", () => {
    const erro = (() => {
      try {
        parseManifestoFerramentasV1({ ...MANIFESTO_VALIDO, contratoVersao: 2 })
        return null
      } catch (e) {
        return e
      }
    })()
    expect(erro).toBeInstanceOf(FerramentasContratoError)
    expect((erro as FerramentasContratoError).codigo).toBe("versao_invalida")
    expect((erro as FerramentasContratoError).versaoRecebida).toBe(2)
  })

  it("manifesto com tool fora do contrato → contrato_violado com problemas", () => {
    let erro: unknown
    try {
      parseManifestoFerramentasV1({
        contratoVersao: 1,
        ferramentas: [{ ...FERRAMENTA_VALIDA, metodo: "POST" }],
      })
      erro = null
    } catch (e) {
      erro = e
    }
    expect(erro).toBeInstanceOf(FerramentasContratoError)
    expect(erro).not.toBeInstanceOf(ZodError)
    const fe = erro as FerramentasContratoError
    expect(fe.codigo).toBe("contrato_violado")
    expect(fe.problemas.length).toBeGreaterThan(0)
  })

  it("entrada não-objeto / array / null é rejeitada com erro tipado", () => {
    for (const raw of [null, undefined, 42, "x", []]) {
      expect(() => parseManifestoFerramentasV1(raw)).toThrow(FerramentasContratoError)
    }
  })

  it("campo extra no manifesto (raiz) é rejeitado (strict)", () => {
    expect(manifestoFerramentasV1Schema.safeParse({ ...MANIFESTO_VALIDO, token: "x" }).success).toBe(
      false,
    )
  })
})
