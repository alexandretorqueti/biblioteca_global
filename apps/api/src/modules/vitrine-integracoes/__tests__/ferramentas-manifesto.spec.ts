// @vitest-environment node
/**
 * Unit tests de `montarFerramentas` — manifesto por cliente (macro #10,
 * posição 9/11 — subtarefa 2). Função pura: a prova de "liga/desliga sem
 * redeploy" é a resolução por chamada entre duas invocações consecutivas.
 *
 * Matriz: ativa → tool presente; desativada → some na próxima resolução;
 * somente-GET por construção; credenciais AUSENTES do manifesto (mesmo
 * presentes na linha); headers sensíveis filtrados; slug/ordem
 * determinísticos; entradaSchema derivado do cadastro; dado fora do
 * contrato → falha limpa nomeada.
 */
import { describe, expect, it } from "vitest"
import { FerramentasContratoError } from "../ferramentas-contrato"
import {
  derivarEntradaSchema,
  derivarSlugIntegracao,
  filtrarHeadersNaoSensiveis,
  montarFerramentas,
  type LinhaIntegracaoExterna,
} from "../ferramentas-manifesto"

const CREDENCIAL_FINGIDA = "enc:v1:QUJDREVGR0hJSktMTU5BOG:Rk9PQkFSQkdaMTIz:U0VDUkVUTUFUUkVUQUxCUkFU"
const SEGREDO_CLARO = "sk-live-supersecreto"

const LINHA_ATIVA: LinhaIntegracaoExterna = {
  id: 10,
  nome: "CRM do Cliente",
  urlBase: "https://crm.example.com/api",
  headers: { "X-Fonte": "vitrine", Authorization: `Bearer ${SEGREDO_CLARO}`, "x-api-key": SEGREDO_CLARO },
  limiteRequisicoesMinuto: 60,
  somenteLeitura: true,
  ativo: true,
  credenciaisCifradas: CREDENCIAL_FINGIDA,
}

const CAMPOS_DO_CONTRATO = [
  "contratoVersao",
  "slug",
  "nome",
  "descricao",
  "urlBase",
  "metodo",
  "headersNaoSensiveis",
  "limiteRequisicoesMinuto",
  "entradaSchema",
] as const

describe("montarFerramentas — ativa vira tool, desativada some (sem redeploy)", () => {
  it("linha ativo=true produz tool com contrato v1 carimbado", () => {
    const manifesto = montarFerramentas([LINHA_ATIVA])
    expect(manifesto.contratoVersao).toBe(1)
    expect(manifesto.ferramentas).toHaveLength(1)
    const tool = manifesto.ferramentas[0]!
    expect(tool.slug).toBe("crm-do-cliente-10")
    expect(tool.nome).toBe("CRM do Cliente")
    expect(tool.urlBase).toBe("https://crm.example.com/api")
    expect(tool.metodo).toBe("GET")
    expect(tool.limiteRequisicoesMinuto).toBe(60)
    expect(tool.contratoVersao).toBe(1)
  })

  it("desativar entre duas chamadas remove a tool na resolução seguinte", () => {
    const linhas: LinhaIntegracaoExterna[] = [{ ...LINHA_ATIVA }]
    expect(montarFerramentas(linhas).ferramentas).toHaveLength(1)
    linhas[0] = { ...linhas[0]!, ativo: false }
    expect(montarFerramentas(linhas).ferramentas).toHaveLength(0)
    // reativar: volta na resolução seguinte — nada além da linha mudou
    linhas[0] = { ...linhas[0]!, ativo: true }
    expect(montarFerramentas(linhas).ferramentas).toHaveLength(1)
  })

  it("ativo !== true (false, undefined, 0, 'true' string) não vira tool", () => {
    for (const ativo of [false, undefined, 0, "true", null]) {
      const linhas = [{ ...LINHA_ATIVA, ativo }] as unknown as LinhaIntegracaoExterna[]
      expect(montarFerramentas(linhas).ferramentas, String(ativo)).toHaveLength(0)
    }
  })

  it("lista vazia → manifesto válido sem ferramentas", () => {
    expect(montarFerramentas([])).toEqual({ contratoVersao: 1, ferramentas: [] })
  })
})

describe("montarFerramentas — somente leitura e estrutura do contrato", () => {
  it("toda tool exposta tem exatamente os campos do contrato (sem spread)", () => {
    const manifesto = montarFerramentas([
      LINHA_ATIVA,
      { ...LINHA_ATIVA, id: 11, nome: "ERP", urlBase: "https://erp.example.com" },
    ])
    for (const tool of manifesto.ferramentas) {
      expect(Object.keys(tool).sort()).toEqual([...CAMPOS_DO_CONTRATO].sort())
    }
  })

  it("somenteLeitura=false na linha não permite método de escrita: tool continua GET", () => {
    const manifesto = montarFerramentas([{ ...LINHA_ATIVA, somenteLeitura: false }])
    expect(manifesto.ferramentas[0]!.metodo).toBe("GET")
  })
})

describe("montarFerramentas — ausência total de credenciais (REQ-NF-002)", () => {
  it("manifesto serializado não contém ciphertext, segredo claro nem nome de cabeçalho sensível", () => {
    const serializado = JSON.stringify(montarFerramentas([LINHA_ATIVA]))
    expect(serializado).not.toContain("credenciaisCifradas")
    expect(serializado).not.toContain("enc:v1:")
    expect(serializado).not.toContain(SEGREDO_CLARO)
    expect(serializado).not.toContain("Authorization")
    expect(serializado).not.toContain("api-key")
    expect(serializado).not.toContain("Bearer")
  })

  it("headersNaoSensiveis mantém apenas os cabeçalhos inofensivos", () => {
    const tool = montarFerramentas([LINHA_ATIVA]).ferramentas[0]!
    expect(tool.headersNaoSensiveis).toEqual({ "X-Fonte": "vitrine" })
  })

  it("linha SEM credenciaisCifradas produz manifesto idêntico (campo é descartado, não transformado)", () => {
    const semCredencial: LinhaIntegracaoExterna = { ...LINHA_ATIVA }
    delete semCredencial.credenciaisCifradas
    expect(montarFerramentas([semCredencial])).toEqual(montarFerramentas([LINHA_ATIVA]))
  })
})

describe("montarFerramentas — derivações determinísticas", () => {
  it("slug: acentos e espaços normalizados, sufixo numérico do id", () => {
    expect(derivarSlugIntegracao({ id: 3, nome: "Gestão de Estoque — ÁáÉé" })).toBe(
      "gestao-de-estoque-aaee-3",
    )
    expect(derivarSlugIntegracao({ id: 7, nome: "!!!" })).toBe("integracao-7")
    // determinístico: mesma entrada → mesma saída
    expect(derivarSlugIntegracao(LINHA_ATIVA)).toBe(derivarSlugIntegracao(LINHA_ATIVA))
    // nomes repetidos não colidem (id desempata)
    expect(derivarSlugIntegracao({ id: 1, nome: "CRM" })).not.toBe(
      derivarSlugIntegracao({ id: 2, nome: "CRM" }),
    )
  })

  it("entradaSchema derivado dos placeholders da urlBase cadastrada (sem coluna nova)", () => {
    const entrada = derivarEntradaSchema({ urlBase: "https://api.x.com/pedidos/{pedidoId}/itens/{itemId}" })
    expect(entrada.formato).toBe("query")
    expect(entrada.parametros).toEqual([
      {
        nome: "pedidoId",
        tipo: "string",
        obrigatorio: true,
        descricao: 'segmento de path "{pedidoId}" da urlBase cadastrada',
      },
      {
        nome: "itemId",
        tipo: "string",
        obrigatorio: true,
        descricao: 'segmento de path "{itemId}" da urlBase cadastrada',
      },
    ])
    expect(derivarEntradaSchema({ urlBase: "https://api.x.com/simple" })).toEqual({
      formato: "query",
      parametros: [],
    })
    // dedupe por nome
    expect(
      derivarEntradaSchema({ urlBase: "https://api.x.com/{id}/a/{id}" }).parametros.map((p) => p.nome),
    ).toEqual(["id"])
  })

  it("filtrarHeadersNaoSensiveis: só objeto plano de strings não sensíveis, ordenado", () => {
    expect(filtrarHeadersNaoSensiveis(undefined)).toEqual({})
    expect(filtrarHeadersNaoSensiveis(["Authorization"])).toEqual({})
    expect(filtrarHeadersNaoSensiveis("x")).toEqual({})
    expect(filtrarHeadersNaoSensiveis({ "X-B": 1, "X-A": "ok" })).toEqual({ "X-A": "ok" })
    expect(
      Object.keys(filtrarHeadersNaoSensiveis({ "X-Zeta": "z", "X-Alpha": "a", "X-Mio": "m" })),
    ).toEqual(["X-Alpha", "X-Mio", "X-Zeta"])
  })

  it("limite inválido (0, -1, 1.5, string) vira null; válido passa", () => {
    for (const limite of [0, -3, 2.5, "60"]) {
      const linhas = [{ ...LINHA_ATIVA, limiteRequisicoesMinuto: limite }] as unknown as LinhaIntegracaoExterna[]
      expect(montarFerramentas(linhas).ferramentas[0]!.limiteRequisicoesMinuto).toBeNull()
    }
    expect(montarFerramentas([{ ...LINHA_ATIVA, limiteRequisicoesMinuto: 1 }]).ferramentas[0]!.limiteRequisicoesMinuto).toBe(1)
  })

  it("manifesto ordenado por slug — duas resoluções sobre a mesma base produzem saída idêntica", () => {
    const linhas = [
      { ...LINHA_ATIVA, id: 22, nome: "Zebra API" },
      { ...LINHA_ATIVA, id: 5, nome: "Alpha API" },
      { ...LINHA_ATIVA, id: 11, nome: "Meio API" },
    ]
    const primeiro = montarFerramentas(linhas)
    const segundo = montarFerramentas(linhas)
    expect(segundo).toEqual(primeiro)
    expect(primeiro.ferramentas.map((f) => f.slug)).toEqual([
      "alpha-api-5",
      "meio-api-11",
      "zebra-api-22",
    ])
  })
})

describe("montarFerramentas — dado fora do contrato falha limpo", () => {
  it("urlBase ilegível como URL → FerramentasContratoError nomeado (nunca manifesto parcial)", () => {
    let erro: unknown
    try {
      montarFerramentas([{ ...LINHA_ATIVA, urlBase: "não-é-url" }])
      erro = null
    } catch (e) {
      erro = e
    }
    expect(erro).toBeInstanceOf(FerramentasContratoError)
    expect((erro as FerramentasContratoError).codigo).toBe("contrato_violado")
    // a mensagem não ecoa material sensível da linha
    expect((erro as Error).message).not.toContain(SEGREDO_CLARO)
    expect((erro as Error).message).not.toContain(CREDENCIAL_FINGIDA)
  })

  it("nome vazio → contrato_violado", () => {
    expect(() => montarFerramentas([{ ...LINHA_ATIVA, nome: "   " }])).toThrow(
      FerramentasContratoError,
    )
  })
})
