// @vitest-environment node
/**
 * Testes de contrato do gerador de personalidades (macro #10, posição 5/11 —
 * subtarefa 1; REQ-F-022/REQ-F-023/REQ-I-003). Determinísticos: sem rede,
 * sem banco, sem agentes reais — apenas payloads de exemplo (fixtures) contra
 * os schemas Zod e a barreira `parsePersonalidadeResponseV1`.
 *
 * Garantias cobertas:
 * - payload v1 válido aceito (request e response);
 * - campo extra rejeitado (strict, em qualquer nível);
 * - campo obrigatório ausente rejeitado;
 * - versão desconhecida/futura rejeitada com erro tipado próprio;
 * - JSON malformado rejeitado com erro tipado;
 * - ZodError nunca vaza crua para o consumidor.
 */
import { describe, expect, it } from "vitest"
import { ZodError } from "zod"
import {
  VITRINE_NOME_AGENTE_MAX,
  VITRINE_PERSONALIDADE_ARQUIVO_MAX_BYTES,
  VITRINE_PERSONALIDADE_ARQUIVOS_MAX,
  VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  VITRINE_PERSONALIDADE_DESCRICAO_MAX,
  VITRINE_PERSONALIDADE_DESCRICAO_MIN,
  VITRINE_PERSONALIDADE_NOME_NEGOCIO_MAX,
  VITRINE_PERSONALIDADE_REGRAS_MAX,
  PersonalidadeContratoError,
  personalidadeArquivoSchema,
  personalidadeRequestV1Schema,
  personalidadeResponseV1Schema,
  parsePersonalidadeResponseV1,
} from "../index.js"

// ---------------------------------------------------------------------------
// Fixtures — payloads de exemplo na forma exata do contrato v1
// ---------------------------------------------------------------------------

/** Response v1 canônico (formato do JSON gravado em agentes_provisionados.personalidade). */
const RESPOSTA_V1_VALIDA = {
  contratoVersao: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  identidade: {
    nome: "Isa",
    papel: "Atendente virtual da Barbearia Navalha de Ouro",
    missao: "Agendar cortes e tirar dúvidas sobre serviços, preços e horários.",
    tracos: ["cordial", "direta", "proativa"],
  },
  tom: {
    estilo: "Conversa informal de barbearia, frases curtas, objeções respondidas com exemplos.",
    formalidade: "informal",
    vocabulario: ["corte", "barba", "agendar"],
    usarEmojis: true,
  },
  regras: [
    {
      situacao: "Cliente pergunta preço",
      acao: "Informar a tabela vigente do serviço citado e oferecer agendamento.",
    },
    {
      situacao: "Cliente pede reembolso",
      acao: "Não prometer reembolso; registrar o interesse e acionar transbordo humano.",
    },
  ],
  transbordo: {
    ativo: true,
    condicoes: ["Reclamação formal", "Cliente pede atendente humano"],
    mensagem: "Vou chamar um atendente humano por aqui, pode ser?",
  },
  correlationId: "pers-0001",
  geradoEm: "2026-11-28T18:00:00.000Z",
}

/** Request v1 canônico (dados do negócio + material + idempotência). */
const REQUEST_V1_VALIDO = {
  contratoVersao: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  nomeNegocio: "Barbearia Navalha de Ouro",
  descricaoNegocio:
    "Barbearia no centro do Rio de Janeiro, agendamento por WhatsApp, fila de espera aos sábados.",
  textoLivre: "Trabalhamos de terça a domingo, três cadeiras, pagamento via Pix na hora.",
  arquivos: [{ nome: "tabela-de-precos.txt", conteudo: "Corte R$ 60, barba R$ 40, combo R$ 90." }],
  correlationId: "pedido-77-pers-01",
}

/** Cópia sem uma chave (evita `delete` em propriedade obrigatória tipada). */
function semChave<T extends Record<string, unknown>>(obj: T, chave: keyof T): Partial<T> {
  const copia: Record<string, unknown> = { ...obj }
  delete copia[chave as string]
  return copia as Partial<T>
}

/** Executa `fn` esperando `PersonalidadeContratoError` com o código informado. */
function esperarErroTipado(
  fn: () => unknown,
  codigo: "json_invalido" | "versao_desconhecida" | "contrato_invalido",
): PersonalidadeContratoError {
  const erro = ((): unknown => {
    try {
      fn()
      return undefined
    } catch (e) {
      return e
    }
  })()
  expect(erro).toBeInstanceOf(PersonalidadeContratoError)
  expect(erro).toBeInstanceOf(Error)
  const tipado = erro as PersonalidadeContratoError
  expect(tipado.name).toBe("PersonalidadeContratoError")
  expect(tipado.codigo).toBe(codigo)
  expect(tipado.versaoEsperada).toBe(VITRINE_PERSONALIDADE_CONTRATO_VERSAO)
  return tipado
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

describe("personalidade v1 — request", () => {
  it("aceita o payload canônico completo", () => {
    expect(personalidadeRequestV1Schema.safeParse(REQUEST_V1_VALIDO).success).toBe(true)
  })

  it("aceita o mínimo obrigatório (versão, negócio, descrição)", () => {
    const minimo = {
      contratoVersao: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
      nomeNegocio: "Clínica Vida",
      descricaoNegocio: "Clínica de fisioterapia em Curitiba com agendamento online.",
    }
    expect(personalidadeRequestV1Schema.safeParse(minimo).success).toBe(true)
  })

  it("rejeita campo extra (strict)", () => {
    expect(
      personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, provedor: "gptqualquer" }).success,
    ).toBe(false)
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        arquivos: [{ nome: "a.txt", conteudo: "conteudo valido", mime: "text/plain" }],
      }).success,
    ).toBe(false)
  })

  it("nomeAgente é opcional, com trim e teto de 60 chars (task-p16-1254)", () => {
    // ausente — comportamento legado (chave omitida ou undefined)
    expect(personalidadeRequestV1Schema.safeParse(REQUEST_V1_VALIDO).success).toBe(true)
    expect(
      personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, nomeAgente: undefined }).success,
    ).toBe(true)
    // no limite exato
    expect(
      personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, nomeAgente: "n".repeat(VITRINE_NOME_AGENTE_MAX) })
        .success,
    ).toBe(true)
    // acima do limite — rejeitado
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        nomeAgente: "n".repeat(VITRINE_NOME_AGENTE_MAX + 1),
      }).success,
    ).toBe(false)
    // trim aplicado no parse
    const parseado = personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, nomeAgente: " Cafezinho " })
    expect(parseado.success && parseado.data.nomeAgente).toBe("Cafezinho")
  })

  it("rejeita campo obrigatório ausente", () => {
    expect(personalidadeRequestV1Schema.safeParse(semChave(REQUEST_V1_VALIDO, "descricaoNegocio")).success).toBe(false)
    expect(personalidadeRequestV1Schema.safeParse(semChave(REQUEST_V1_VALIDO, "nomeNegocio")).success).toBe(false)
    expect(personalidadeRequestV1Schema.safeParse(semChave(REQUEST_V1_VALIDO, "contratoVersao")).success).toBe(false)
  })

  it("rejeita versão de contrato diferente da suportada", () => {
    for (const versao of [2, 0, "1", null, undefined]) {
      expect(
        personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, contratoVersao: versao }).success,
      ).toBe(false)
    }
  })

  it("aplica os limites de descrição do negócio (min/max)", () => {
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        descricaoNegocio: "a".repeat(VITRINE_PERSONALIDADE_DESCRICAO_MIN - 1),
      }).success,
    ).toBe(false)
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        descricaoNegocio: "a".repeat(VITRINE_PERSONALIDADE_DESCRICAO_MIN),
      }).success,
    ).toBe(true)
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        descricaoNegocio: "a".repeat(VITRINE_PERSONALIDADE_DESCRICAO_MAX),
      }).success,
    ).toBe(true)
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        descricaoNegocio: "a".repeat(VITRINE_PERSONALIDADE_DESCRICAO_MAX + 1),
      }).success,
    ).toBe(false)
  })

  it("rejeita nomeNegocio acima do limite e de tipo errado", () => {
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        nomeNegocio: "n".repeat(VITRINE_PERSONALIDADE_NOME_NEGOCIO_MAX + 1),
      }).success,
    ).toBe(false)
    expect(personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, nomeNegocio: 42 }).success).toBe(false)
  })

  it("limita quantidade de arquivos (máx. espelhado do precedente)", () => {
    const arquivo = { nome: "a.txt", conteudo: "conteudo valido" }
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        arquivos: Array.from({ length: VITRINE_PERSONALIDADE_ARQUIVOS_MAX }, () => arquivo),
      }).success,
    ).toBe(true)
    expect(
      personalidadeRequestV1Schema.safeParse({
        ...REQUEST_V1_VALIDO,
        arquivos: Array.from({ length: VITRINE_PERSONALIDADE_ARQUIVOS_MAX + 1 }, () => arquivo),
      }).success,
    ).toBe(false)
  })

  it("trata correlationId como opcional, com limite de 100 caracteres", () => {
    expect(personalidadeRequestV1Schema.safeParse(semChave(REQUEST_V1_VALIDO, "correlationId")).success).toBe(true)
    expect(
      personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, correlationId: "c".repeat(100) }).success,
    ).toBe(true)
    expect(
      personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, correlationId: "c".repeat(101) }).success,
    ).toBe(false)
    expect(personalidadeRequestV1Schema.safeParse({ ...REQUEST_V1_VALIDO, correlationId: "" }).success).toBe(false)
  })
})

describe("personalidade v1 — arquivo de material", () => {
  it("aceita conteúdo no limite de bytes UTF-8 e rejeita acima dele", () => {
    expect(
      personalidadeArquivoSchema.safeParse({
        nome: "limite.txt",
        conteudo: "a".repeat(VITRINE_PERSONALIDADE_ARQUIVO_MAX_BYTES),
      }).success,
    ).toBe(true)
    expect(
      personalidadeArquivoSchema.safeParse({
        nome: "acima.txt",
        conteudo: "a".repeat(VITRINE_PERSONALIDADE_ARQUIVO_MAX_BYTES + 1),
      }).success,
    ).toBe(false)
  })

  it("rejeita conteúdo vazio e nome inválido", () => {
    expect(personalidadeArquivoSchema.safeParse({ nome: "a.txt", conteudo: "" }).success).toBe(false)
    expect(personalidadeArquivoSchema.safeParse({ nome: "", conteudo: "x" }).success).toBe(false)
    expect(
      personalidadeArquivoSchema.safeParse({ nome: "n".repeat(201), conteudo: "conteudo valido" }).success,
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Response (schema)
// ---------------------------------------------------------------------------

describe("personalidade v1 — response (schema)", () => {
  it("aceita o payload canônico", () => {
    expect(personalidadeResponseV1Schema.safeParse(RESPOSTA_V1_VALIDA).success).toBe(true)
  })

  it("aceita sem os opcionais correlationId/geradoEm", () => {
    const semOpcionais = {
      ...semChave(RESPOSTA_V1_VALIDA, "correlationId"),
    }
    delete (semOpcionais as Record<string, unknown>)["geradoEm"]
    expect(personalidadeResponseV1Schema.safeParse(semOpcionais).success).toBe(true)
  })

  it("rejeita campo extra em qualquer nível (strict)", () => {
    expect(
      personalidadeResponseV1Schema.safeParse({ ...RESPOSTA_V1_VALIDA, promptInterno: "segredo" }).success,
    ).toBe(false)
    expect(
      personalidadeResponseV1Schema.safeParse({
        ...RESPOSTA_V1_VALIDA,
        identidade: { ...RESPOSTA_V1_VALIDA.identidade, modelo: "qualquer" },
      }).success,
    ).toBe(false)
    expect(
      personalidadeResponseV1Schema.safeParse({
        ...RESPOSTA_V1_VALIDA,
        transbordo: { ...RESPOSTA_V1_VALIDA.transbordo, telefone: "+5521999999999" },
      }).success,
    ).toBe(false)
  })

  it("rejeita campo obrigatório ausente (topo e aninhados)", () => {
    for (const chave of ["contratoVersao", "identidade", "tom", "regras", "transbordo"] as const) {
      expect(personalidadeResponseV1Schema.safeParse(semChave(RESPOSTA_V1_VALIDA, chave)).success).toBe(false)
    }
    expect(
      personalidadeResponseV1Schema.safeParse({
        ...RESPOSTA_V1_VALIDA,
        identidade: semChave(RESPOSTA_V1_VALIDA.identidade, "missao"),
      }).success,
    ).toBe(false)
  })

  it("rejeita regras vazia, acima do máximo e com item malformado", () => {
    expect(personalidadeResponseV1Schema.safeParse({ ...RESPOSTA_V1_VALIDA, regras: [] }).success).toBe(false)
    const regra = { situacao: "pergunta", acao: "responder" }
    expect(
      personalidadeResponseV1Schema.safeParse({
        ...RESPOSTA_V1_VALIDA,
        regras: Array.from({ length: VITRINE_PERSONALIDADE_REGRAS_MAX + 1 }, () => regra),
      }).success,
    ).toBe(false)
    expect(
      personalidadeResponseV1Schema.safeParse({ ...RESPOSTA_V1_VALIDA, regras: [{ situacao: "só situação" }] }).success,
    ).toBe(false)
  })

  it("rejeita enum de formalidade e tipos errados", () => {
    expect(
      personalidadeResponseV1Schema.safeParse({
        ...RESPOSTA_V1_VALIDA,
        tom: { ...RESPOSTA_V1_VALIDA.tom, formalidade: "muito formal" },
      }).success,
    ).toBe(false)
    expect(
      personalidadeResponseV1Schema.safeParse({
        ...RESPOSTA_V1_VALIDA,
        tom: { ...RESPOSTA_V1_VALIDA.tom, usarEmojis: "sim" },
      }).success,
    ).toBe(false)
  })

  it("rejeita versão futura/desconhecida no schema", () => {
    expect(
      personalidadeResponseV1Schema.safeParse({ ...RESPOSTA_V1_VALIDA, contratoVersao: 2 }).success,
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Barreira versionada parsePersonalidadeResponseV1
// ---------------------------------------------------------------------------

describe("parsePersonalidadeResponseV1 — aceita e rejeita com erro tipado", () => {
  it("retorna o payload v1 válido parseado", () => {
    const resultado = parsePersonalidadeResponseV1(RESPOSTA_V1_VALIDA)
    expect(resultado.identidade.nome).toBe("Isa")
    expect(resultado.tom.formalidade).toBe("informal")
    expect(resultado.regras).toHaveLength(2)
    expect(resultado.transbordo.ativo).toBe(true)
    expect(resultado.correlationId).toBe("pers-0001")
  })

  it("aceita a resposta entregue como string JSON válida", () => {
    const comoString = JSON.stringify(RESPOSTA_V1_VALIDA)
    expect(() => parsePersonalidadeResponseV1(comoString)).not.toThrow()
    expect(parsePersonalidadeResponseV1(comoString)).toEqual(RESPOSTA_V1_VALIDA)
  })

  it("rejeita campo extra com contrato_invalido (strict via barreira)", () => {
    const erro = esperarErroTipado(
      () => parsePersonalidadeResponseV1({ ...RESPOSTA_V1_VALIDA, instrucoesOcultas: "x" }),
      "contrato_invalido",
    )
    expect(erro.problemas.length).toBeGreaterThan(0)
    expect(erro.cause).toBeInstanceOf(ZodError)
    expect(erro.versaoRecebida).toBe(VITRINE_PERSONALIDADE_CONTRATO_VERSAO)
  })

  it("rejeita campo obrigatório ausente com contrato_invalido e problemas apontando o campo", () => {
    const erro = esperarErroTipado(
      () => parsePersonalidadeResponseV1(semChave(RESPOSTA_V1_VALIDA, "transbordo")),
      "contrato_invalido",
    )
    expect(erro.problemas.some((p) => p.path[0] === "transbordo")).toBe(true)
  })

  it("rejeita versão futura com versao_desconhecida e a versão recebida", () => {
    const erro = esperarErroTipado(
      () => parsePersonalidadeResponseV1({ ...RESPOSTA_V1_VALIDA, contratoVersao: 2 }),
      "versao_desconhecida",
    )
    expect(erro.versaoRecebida).toBe(2)
    expect(erro.problemas).toHaveLength(0)
  })

  it("rejeita versão em formato errado (string 'v1') com versao_desconhecida", () => {
    const erro = esperarErroTipado(
      () => parsePersonalidadeResponseV1({ ...RESPOSTA_V1_VALIDA, contratoVersao: "v1" }),
      "versao_desconhecida",
    )
    expect(erro.versaoRecebida).toBe("v1")
  })

  it("rejeita objeto sem contratoVersao (contrato anterior implícito) com contrato_invalido", () => {
    const erro = esperarErroTipado(() => parsePersonalidadeResponseV1(semChave(RESPOSTA_V1_VALIDA, "contratoVersao")), "contrato_invalido")
    expect(erro.problemas.some((p) => p.path[0] === "contratoVersao")).toBe(true)
  })

  it("rejeita JSON malformado com json_invalido e causa SyntaxError", () => {
    const erro = esperarErroTipado(() => parsePersonalidadeResponseV1('{"contratoVersao": 1,,,}'), "json_invalido")
    expect(erro.cause).toBeInstanceOf(SyntaxError)
    expect(erro.problemas).toHaveLength(0)
  })

  it("rejeita não-objeto (número, null, array, booleano) com contrato_invalido", () => {
    for (const bruto of [42, null, [], true]) {
      expect(() => parsePersonalidadeResponseV1(bruto)).toThrow(PersonalidadeContratoError)
      try {
        parsePersonalidadeResponseV1(bruto)
      } catch (e) {
        expect((e as PersonalidadeContratoError).codigo).toBe("contrato_invalido")
        expect((e as PersonalidadeContratoError).cause).toBeInstanceOf(ZodError)
      }
    }
  })

  it("nunca propaga ZodError crua — toda falha é PersonalidadeContratoError", () => {
    const casos: unknown[] = [
      { contratoVersao: 1 },
      { ...RESPOSTA_V1_VALIDA, identidade: null },
      "resposta em texto livre, não JSON",
      "{quebrado",
      { contratoVersao: 99 },
    ]
    for (const bruto of casos) {
      try {
        parsePersonalidadeResponseV1(bruto)
        expect.unreachable("deveria ter rejeitado")
      } catch (erro) {
        expect(erro).toBeInstanceOf(PersonalidadeContratoError)
        expect(erro).not.toBeInstanceOf(ZodError)
      }
    }
  })

  it("é determinística — mesma entrada produz sempre o mesmo resultado", () => {
    const primeira = parsePersonalidadeResponseV1(RESPOSTA_V1_VALIDA)
    const segunda = parsePersonalidadeResponseV1(RESPOSTA_V1_VALIDA)
    expect(segunda).toEqual(primeira)

    const invalida = { ...RESPOSTA_V1_VALIDA, regras: [] }
    const c1 = esperarErroTipado(() => parsePersonalidadeResponseV1(invalida), "contrato_invalido")
    const c2 = esperarErroTipado(() => parsePersonalidadeResponseV1(invalida), "contrato_invalido")
    expect(c2.codigo).toBe(c1.codigo)
    expect(c2.problemas.map((p) => `${String(p.path)}:${p.message}`)).toEqual(
      c1.problemas.map((p) => `${String(p.path)}:${p.message}`),
    )
  })
})
