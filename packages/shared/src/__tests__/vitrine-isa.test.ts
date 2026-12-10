// @vitest-environment node
/**
 * Testes do contrato da ponte ISA→formulário (macro #10, fase 2, posição
 * 11/11 — subtarefa 1). `vitrineIsaMensagemSchema` é estrita por construção:
 * versão exata, dois tipos, whitelist espelhada de `vitrinePedidoDadosSchema`
 * SEM consentimento LGPD (jamais preenchível pela ISA) e sem campos de
 * arquivo/texto livre/fluxo. `extrairBlocosIsa` remove blocos
 * ```vitrine-isa``` do texto exibido, retorna só payloads válidos e nunca
 * lança (descarte com console.warn).
 */
import { describe, expect, it, vi } from "vitest"
import {
  VITRINE_ISA_VERSAO,
  extrairBlocosIsa,
  vitrineIsaCamposSchema,
  vitrineIsaMensagemSchema,
} from "../vitrine-isa"

/** Console portável (tsconfig do shared não traz lib DOM/Node). */
const consolo = () =>
  (globalThis as unknown as {
    console: { warn: (...dados: unknown[]) => void }
  }).console

const PRENDIMENTO_COMPLETO = {
  nomeNegocio: "Barbearia Navalha de Ouro",
  nomeContato: "João da Silva",
  nomeAgente: "Isabel",
  email: "joao@navalhadeouro.com.br",
  telefone: "(21) 98816-1553",
  plano: "Pro",
  ciclo: "anual",
  informacoesNegocio: "Atendo de terça a domingo, 3 cadeiras.",
}

describe("vitrineIsaMensagemSchema — mensagens válidas", () => {
  it("aceita abrir_formulario com a versão correta", () => {
    const resultado = vitrineIsaMensagemSchema.safeParse({
      versao: VITRINE_ISA_VERSAO,
      tipo: "abrir_formulario",
    })
    expect(resultado.success).toBe(true)
  })

  it("aceita preenchimento com todos os campos da whitelist", () => {
    const resultado = vitrineIsaMensagemSchema.safeParse({
      versao: VITRINE_ISA_VERSAO,
      tipo: "preenchimento",
      campos: PRENDIMENTO_COMPLETO,
    })
    expect(resultado.success).toBe(true)
  })

  it("aceita preenchimento incremental (campos parciais) e origem livre", () => {
    const resultado = vitrineIsaMensagemSchema.safeParse({
      versao: VITRINE_ISA_VERSAO,
      tipo: "preenchimento",
      campos: { nomeNegocio: "Barbearia" },
      origem: "coleta de dados — etapa 2",
    })
    expect(resultado.success).toBe(true)
    if (resultado.success) {
      expect(resultado.data).toMatchObject({ campos: { nomeNegocio: "Barbearia" } })
    }
  })

  it("absorve nomeAgente automaticamente (opcional incremental, espelho de dados)", () => {
    expect(vitrineIsaCamposSchema.safeParse({ nomeAgente: "Ava" }).success).toBe(true)
    expect(
      vitrineIsaMensagemSchema.safeParse({
        versao: VITRINE_ISA_VERSAO,
        tipo: "preenchimento",
        campos: { nomeAgente: "Ava" },
      }).success,
    ).toBe(true)
    // Limites espelhados de vitrine-pedidos: min 2 e max 60.
    expect(vitrineIsaCamposSchema.safeParse({ nomeAgente: "a" }).success).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({ nomeAgente: "a".repeat(61) }).success,
    ).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({ nomeAgente: "a".repeat(60) }).success,
    ).toBe(true)
  })

  it("versão é a constante 'vitrine-isa/v1'", () => {
    expect(VITRINE_ISA_VERSAO).toBe("vitrine-isa/v1")
  })
})

describe("vitrineIsaMensagemSchema — rejeições", () => {
  it("rejeita mensagem sem versao", () => {
    expect(
      vitrineIsaMensagemSchema.safeParse({ tipo: "abrir_formulario" }).success,
    ).toBe(false)
  })

  it("rejeita versão diferente", () => {
    expect(
      vitrineIsaMensagemSchema.safeParse({
        versao: "vitrine-isa/v2",
        tipo: "abrir_formulario",
      }).success,
    ).toBe(false)
  })

  it("rejeita tipo desconhecido", () => {
    expect(
      vitrineIsaMensagemSchema.safeParse({
        versao: VITRINE_ISA_VERSAO,
        tipo: "enviar_pedido",
        campos: {},
      }).success,
    ).toBe(false)
  })

  it("rejeita campos fora da whitelist no topo da mensagem", () => {
    expect(
      vitrineIsaMensagemSchema.safeParse({
        versao: VITRINE_ISA_VERSAO,
        tipo: "abrir_formulario",
        pedidoId: 42,
      }).success,
    ).toBe(false)
  })

  it("rejeita consentimentoLgpd na whitelist (checkbox é manual, por construção)", () => {
    expect(
      vitrineIsaMensagemSchema.safeParse({
        versao: VITRINE_ISA_VERSAO,
        tipo: "preenchimento",
        campos: { ...PRENDIMENTO_COMPLETO, consentimentoLgpd: true },
      }).success,
    ).toBe(false)
    expect(vitrineIsaCamposSchema.safeParse({ consentimentoLgpd: true }).success).toBe(false)
  })

  it("rejeita campos de arquivo, texto livre e chaves de fluxo no campos", () => {
    for (const proibido of [
      { arquivos: ["a.pdf"] },
      { textoLivre: "qualsquer coisa" },
      { status: "pago" },
      { planoId: 3 },
      { id: 1 },
    ]) {
      expect(vitrineIsaCamposSchema.safeParse(proibido).success).toBe(false)
      expect(
        vitrineIsaMensagemSchema.safeParse({
          versao: VITRINE_ISA_VERSAO,
          tipo: "preenchimento",
          campos: proibido,
        }).success,
      ).toBe(false)
    }
  })

  it("rejeita overflow de maxLength espelhando vitrine-pedidos", () => {
    expect(
      vitrineIsaCamposSchema.safeParse({ nomeNegocio: "x".repeat(161) }).success,
    ).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({ nomeContato: "x".repeat(161) }).success,
    ).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({ email: `${"x".repeat(160)}@a.com` }).success,
    ).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({ telefone: "1".repeat(21) }).success,
    ).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({ plano: "x".repeat(121) }).success,
    ).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({ nomeAgente: "x".repeat(61) }).success,
    ).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({
        informacoesNegocio: "x".repeat(50_001),
      }).success,
    ).toBe(false)
    // Na fronteira exata do maxLength, passa.
    expect(vitrineIsaCamposSchema.safeParse({ nomeNegocio: "x".repeat(160) }).success).toBe(
      true,
    )
    expect(vitrineIsaCamposSchema.safeParse({ plano: "x".repeat(120) }).success).toBe(true)
  })

  it("rejeita telefone fora da regra BR e ciclo fora do enum", () => {
    expect(vitrineIsaCamposSchema.safeParse({ telefone: "12345" }).success).toBe(false)
    expect(
      vitrineIsaCamposSchema.safeParse({ telefone: "(21) 98816-1553" }).success,
    ).toBe(true)
    expect(vitrineIsaCamposSchema.safeParse({ ciclo: "vitalicio" }).success).toBe(false)
    expect(vitrineIsaCamposSchema.safeParse({ ciclo: "mensal" }).success).toBe(true)
  })

  it("rejeita email malformado no preenchimento", () => {
    expect(vitrineIsaCamposSchema.safeParse({ email: "nao-e-email" }).success).toBe(false)
  })
})

describe("extrairBlocosIsa", () => {
  it("texto sem bloco passa intacto", () => {
    const texto = "Olá! Sou a ISA. Me conte o nome do seu negócio."
    const resultado = extrairBlocosIsa(texto)
    expect(resultado.mensagens).toEqual([])
    expect(resultado.resto).toBe(texto)
  })

  it("menciona 'vitrine-isa' fora de bloco de código sem alterar o texto", () => {
    const texto = "O protocolo vitrine-isa/v1 é aberto e seguro."
    const resultado = extrairBlocosIsa(texto)
    expect(resultado.mensagens).toEqual([])
    expect(resultado.resto).toBe(texto)
  })

  it("extrai bloco válido e remove do texto exibido", () => {
    const payload = {
      versao: VITRINE_ISA_VERSAO,
      tipo: "preenchimento",
      campos: { nomeNegocio: "Barbearia" },
    }
    const texto = `Perfeito!\n\n\`\`\`vitrine-isa\n${JSON.stringify(payload)}\n\`\`\`\n\nPosso continuar?`
    const resultado = extrairBlocosIsa(texto)
    expect(resultado.mensagens).toEqual([payload])
    expect(resultado.resto).not.toContain("vitrine-isa")
    expect(resultado.resto).toContain("Perfeito!")
    expect(resultado.resto).toContain("Posso continuar?")
  })

  it("extrai múltiplos blocos de uma mesma mensagem (inclusive abrir_formulario)", () => {
    const texto = [
      "Vamos lá!",
      "```vitrine-isa",
      JSON.stringify({ versao: VITRINE_ISA_VERSAO, tipo: "abrir_formulario" }),
      "```",
      "Me diga o nome do negócio.",
      "```vitrine-isa",
      JSON.stringify({
        versao: VITRINE_ISA_VERSAO,
        tipo: "preenchimento",
        campos: { nomeNegocio: "Barbearia" },
        origem: "etapa-1",
      }),
      "```",
    ].join("\n")
    const resultado = extrairBlocosIsa(texto)
    expect(resultado.mensagens).toHaveLength(2)
    expect(resultado.mensagens[0]).toEqual({
      versao: VITRINE_ISA_VERSAO,
      tipo: "abrir_formulario",
    })
    expect(resultado.mensagens[1]).toMatchObject({ tipo: "preenchimento" })
    expect(resultado.resto).not.toContain("vitrine-isa\n")
    expect(resultado.resto).toContain("Vamos lá!")
    expect(resultado.resto).toContain("Me diga o nome do negócio.")
  })

  it("descarta bloco com JSON malformado: sem retorno, com console.warn, sem lançar", () => {
    const warn = vi.spyOn(consolo(), "warn").mockImplementation(() => undefined)
    const texto = `Ok.\n\n\`\`\`vitrine-isa\n{ isto não é json }\n\`\`\``
    const resultado = extrairBlocosIsa(texto)
    expect(resultado.mensagens).toEqual([])
    expect(resultado.resto).not.toContain("isto não é json")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain("JSON malformado")
    warn.mockRestore()
  })

  it("descarta bloco com payload fora do contrato (consentimento/overflow/versão errada)", () => {
    const warn = vi.spyOn(consolo(), "warn").mockImplementation(() => undefined)
    const invalidos = [
      { versao: VITRINE_ISA_VERSAO, tipo: "preenchimento", campos: { consentimentoLgpd: true } },
      { versao: "outra/v1", tipo: "abrir_formulario" },
      { versao: VITRINE_ISA_VERSAO, tipo: "preenchimento", campos: { nomeNegocio: "" } },
      { versao: VITRINE_ISA_VERSAO, tipo: "chutar_balde" },
    ]
    for (const payload of invalidos) {
      warn.mockClear()
      const texto = "```vitrine-isa\n" + JSON.stringify(payload) + "\n```"
      const resultado = extrairBlocosIsa(texto)
      expect(resultado.mensagens).toEqual([])
      expect(resultado.resto).not.toContain("vitrine-isa")
      expect(warn).toHaveBeenCalledTimes(1)
    }
    warn.mockRestore()
  })

  it("texto sem bloco nenhum (caso 'bloco ausente') mantém texto e lista vazia", () => {
    const texto = "A ISA pode citar ```vitrine-isa``` num exemplo quebrado — sem fechamento."
    const resultado = extrairBlocosIsa(texto)
    expect(resultado.mensagens).toEqual([])
    expect(resultado.resto).toBe(texto)
  })
})
