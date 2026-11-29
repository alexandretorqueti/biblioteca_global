// @vitest-environment node
/**
 * Unit tests do contrato de cadastro de `integracoes_externas` (macro #10,
 * posição 9/11 — subtarefa 1; REQ-F-024/REQ-I-005).
 *
 * Função pura — sem Nest, sem banco. Matriz: cada regra com payload
 * violador gera `issues` nomeando o campo; payloads válidos passam; o valor
 * de `credenciaisCifradas` NUNCA aparece em nenhuma mensagem.
 */
import { describe, expect, it } from "vitest"
import {
  TIPOS_AUTENTICACAO,
  validarContratoIntegracao,
} from "../integracoes-contrato"

const CAMPOS = (problemas: ReturnType<typeof validarContratoIntegracao>) =>
  problemas.map((p) => p.campo)

const VALIDO = {
  nome: "CRM do Cliente",
  urlBase: "https://crm.example.com/api",
  tipoAutenticacao: "api_key",
  headers: { "X-Fonte": "vitrine" },
  limiteRequisicoesMinuto: 60,
  credenciaisCifradas: "segredo-que-nao-eco-aqui",
}

describe("validarContratoIntegracao — aceitação", () => {
  it("payload completo válido passa", () => {
    expect(validarContratoIntegracao(VALIDO)).toEqual([])
  })

  it("payload vazio passa (campos obrigatórios são papel do Zod)", () => {
    expect(validarContratoIntegracao({})).toEqual([])
  })

  it("update parcial: só o campo enviado é validado", () => {
    expect(validarContratoIntegracao({ urlBase: "https://novo.example.com" })).toEqual([])
  })

  it("http também é aceito; limite=1 é o menor válido; headers {} é válido", () => {
    expect(
      validarContratoIntegracao({
        urlBase: "http://intranet.local:8080/api",
        limiteRequisicoesMinuto: 1,
        headers: {},
      }),
    ).toEqual([])
  })

  it("limite null (limpar) e credenciais null (limpar) passam", () => {
    expect(
      validarContratoIntegracao({ limiteRequisicoesMinuto: null, credenciaisCifradas: null }),
    ).toEqual([])
  })

  it("os três tipos de autenticação do enum passam", () => {
    for (const tipo of TIPOS_AUTENTICACAO) {
      expect(validarContratoIntegracao({ tipoAutenticacao: tipo })).toEqual([])
    }
  })
})

describe("validarContratoIntegracao — urlBase", () => {
  it.each([
    ["relativa sem scheme", "crm.example.com/api"],
    ["só caminho", "/api/v1"],
    ["scheme inválido", "ftp://crm.example.com"],
    ["vazio", ""],
    ["texto quebrado", "https://"],
    ["não-string", 42],
  ])("urlBase %s → issue no campo", (_rotulo, urlBase) => {
    expect(CAMPOS(validarContratoIntegracao({ urlBase }))).toContain("urlBase")
  })
})

describe("validarContratoIntegracao — headers", () => {
  it.each([
    ["array", ["X-Fonte"]],
    ["null explícito (cadastro não limpa por null)", null],
    ["scalar string", "X-Fonte: vitrine"],
    ["número", 7],
  ])("headers %s → issue no campo", (_rotulo, headers) => {
    expect(CAMPOS(validarContratoIntegracao({ headers }))).toContain("headers")
  })

  it("objeto com valor não-string → issue nomeando a chave do header", () => {
    const problemas = validarContratoIntegracao({
      headers: { "X-Ok": "sim", "X-Errado": 123, "X-Boola": true },
    })
    expect(CAMPOS(problemas)).toEqual(["headers"])
    expect(problemas[0]?.problema).toContain("X-Errado")
    expect(problemas[0]?.problema).toContain("X-Boola")
  })
})

describe("validarContratoIntegracao — limiteRequisicoesMinuto", () => {
  it.each([
    ["zero", 0],
    ["negativo", -5],
    ["fracionário", 1.5],
    ["string", "60"],
    ["booleano", true],
  ])("limite %s → issue no campo", (_rotulo, limiteRequisicoesMinuto) => {
    expect(CAMPOS(validarContratoIntegracao({ limiteRequisicoesMinuto }))).toContain(
      "limiteRequisicoesMinuto",
    )
  })
})

describe("validarContratoIntegracao — tipoAutenticacao", () => {
  it("valor fora do enum → issue nomeando o valor e as opções", () => {
    const problemas = validarContratoIntegracao({ tipoAutenticacao: "bearer" })
    expect(CAMPOS(problemas)).toEqual(["tipoAutenticacao"])
    expect(problemas[0]?.problema).toContain("api_key, oauth2, nenhuma")
  })
})

describe("validarContratoIntegracao — somenteLeitura ingravável (fase 1)", () => {
  it.each([
    ["true", true],
    ["false", false],
    ["null", null],
  ])("presença de somenteLeitura=%s → issue no campo", (_rotulo, somenteLeitura) => {
    expect(CAMPOS(validarContratoIntegracao({ somenteLeitura }))).toContain("somenteLeitura")
  })

  it("campo ausente (o normal do painel) passa", () => {
    expect(validarContratoIntegracao({ ...VALIDO })).toEqual([])
  })
})

describe("validarContratoIntegracao — credenciais sem eco", () => {
  const SEGREDO = "SUPER-SEGREDO-NAO-ECHO"

  it("credenciais não-string → issue genérica sem o valor", () => {
    const problemas = validarContratoIntegracao({ credenciaisCifradas: { segredo: SEGREDO } })
    expect(CAMPOS(problemas)).toEqual(["credenciaisCifradas"])
    expect(JSON.stringify(problemas)).not.toContain(SEGREDO)
  })

  it("payload inválido em vários campos nunca ecoa as credenciais", () => {
    const problemas = validarContratoIntegracao({
      ...VALIDO,
      urlBase: "api.example.com",
      headers: [],
      limiteRequisicoesMinuto: 0,
      tipoAutenticacao: "bearer",
      somenteLeitura: false,
      credenciaisCifradas: SEGREDO,
    })
    expect(problemas.length).toBeGreaterThan(3)
    expect(JSON.stringify(problemas)).not.toContain(SEGREDO)
  })
})
