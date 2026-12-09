// @vitest-environment node
/**
 * Testes unitários do parser determinístico Markdown → payload v1
 * (macro #10 — subtarefa 1 do adapter Forjador).
 *
 * Cobre os critérios de aceite:
 * - Função pura, sem Nest/HTTP/banco, tipagem estrita (zero any);
 * - Saída do caso feliz passa em parsePersonalidadeResponseV1 (barreira real);
 * - identidade.nome/papel/missao ausentes ou vazios → PersonalidadeContratoError
 *   com codigo='contrato_invalido' (spec cobre os três);
 * - Listas acima dos limites do contrato são truncadas deterministicamente
 *   (tracos≤12, vocabulario≤20, regras≤30, condicoes≤10);
 * - npx vitest run verde;
 * - Chamadas repetidas com a mesma entrada produzem saída idêntica
 *   (exceto geradoEm quando não injetado).
 */
import { describe, expect, it } from "vitest"
import {
  PersonalidadeContratoError,
  VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  VITRINE_PERSONALIDADE_TRACOS_MAX,
  VITRINE_PERSONALIDADE_VOCABULARIO_MAX,
  VITRINE_PERSONALIDADE_REGRAS_MAX,
  VITRINE_PERSONALIDADE_CONDICOES_TRANSBORDO_MAX,
  parsePersonalidadeResponseV1,
} from "@biblioteca-global/shared"
import type { ForjadorPersonaTexts } from "../../forjador/forjador.types"
import {
  parsePersonalidadeMdParaResponseV1,
  parsePersonalidadeMdParaJsonV1,
} from "../personalidade.parser-md"

// ---------------------------------------------------------------------------
// Payloads de exemplo
// ---------------------------------------------------------------------------

/** Persona completa: todos os campos parseáveis. */
const PERSONA_COMPLETA: ForjadorPersonaTexts = {
  identity: [
    "# Identidade",
    "Nome: Ana Bot",
    "Papel: Atendente virtual da Doceria da Ana",
    "Missão: Tirar dúvidas do cardápio e registrar encomendas pelo WhatsApp.",
    "## Traços",
    "- simpática",
    "- objetiva",
    "- prestativa",
  ].join("\n"),
  soul: [
    "# Tom de Voz",
    "Estilo: Informal e caloroso, como se fosse a própria Ana falando com amigos.",
    "Formalidade: informal",
    "Usar Emojis: sim",
    "## Vocabulário",
    "- delicious",
    "- sob encomenda",
    "- fresquinho",
  ].join("\n"),
  agents: [
    "# Regras de Conduta",
    "Situação: Cliente pergunta sobre preço de bolo customizado",
    "Ação: Informar que orçamentos são confirmados pela equipe humana.",
    "Situação: Cliente pede cancelamento após confirmação",
    "Ação: Registrar solicitação e informar prazo de 24h para retorno.",
    "# Transbordo",
    "Ativo: sim",
    "- Cliente solicita atendimento humano",
    "- Pagamento recusado",
    "Mensagem: Vou chamar alguém do time para continuar com você!",
  ].join("\n"),
}

/** Persona mínima: só o obrigatório (nome/papel/missao); resto usa fallbacks. */
const PERSONA_MINIMA: ForjadorPersonaTexts = {
  identity: "Nome: Bot\nPapel: Assistente\nMissão: Ajudar clientes.",
  soul: "Sou um assistente prestativo.",
  agents: "- Responda com clareza.",
}

/** Persona sem rótulos obrigatórios → erro. */
const PERSONA_SEM_ROTULOS: ForjadorPersonaTexts = {
  identity: "Sou um robô qualquer.\nFaço coisas.",
  soul: "Falo de um jeito estranho.",
  agents: "Não sei regras.",
}

/** Persona com lista excedente de traços (>12). */
const PERSONA_TRACOS_EXCEDENTES: ForjadorPersonaTexts = {
  identity: [
    "Nome: Excesso",
    "Papel: Teste",
    "Missão: Testar truncamento.",
    "## Traços",
    ...Array.from({ length: 20 }, (_, i) => `- traço-${i + 1}`),
  ].join("\n"),
  soul: "Estilo: neutro.",
  agents: "- Regra um.",
}

/** Persona com vocabulário excedente (>20). */
const PERSONA_VOCABULARIO_EXCEDENTE: ForjadorPersonaTexts = {
  identity: "Nome: Vocab\nPapel: Teste\nMissão: Testar vocabulário.",
  soul: [
    "Estilo: neutro.",
    "## Vocabulário",
    ...Array.from({ length: 30 }, (_, i) => `- palavra-${i + 1}`),
  ].join("\n"),
  agents: "- Regra.",
}

/** Persona com regras excedentes (>30). */
const PERSONA_REGRAS_EXCEDENTES: ForjadorPersonaTexts = {
  identity: "Nome: Regras\nPapel: Teste\nMissão: Testar regras.",
  soul: "Estilo: formal.",
  agents: [
    "# Regras",
    ...Array.from({ length: 40 }, (_, i) => `- Regra número ${i + 1}`),
  ].join("\n"),
}

/** Persona com condições de transbordo excedentes (>10). */
const PERSONA_CONDICOES_EXCEDENTES: ForjadorPersonaTexts = {
  identity: "Nome: Transb\nPapel: Teste\nMissão: Testar transbordo.",
  soul: "Estilo: neutro.",
  agents: [
    "# Transbordo",
    "Ativo: sim",
    ...Array.from({ length: 15 }, (_, i) => `- Condição ${i + 1}`),
    "Mensagem: Aguarde.",
  ].join("\n"),
}

/** Variations de aliases: English labels. */
const PERSONA_ALIASES_EN: ForjadorPersonaTexts = {
  identity: [
    "Name: Ana Bot",
    "Role: Virtual attendant",
    "Mission: Help customers.",
    "## Traits",
    "- friendly",
    "- clear",
  ].join("\n"),
  soul: [
    "Style: Warm and informal.",
    "Formality: informal",
    "Emojis: yes",
    "## Vocabulary",
    "- hello",
    "- thanks",
  ].join("\n"),
  agents: [
    "# Rules",
    "- Be polite.",
    "# Escalation",
    "Active: true",
    "- Customer asks for human",
    "Message: Connecting you to our team.",
  ].join("\n"),
}

/** Persona com identidade vazia (nome presente mas vazio). */
const PERSONA_NOME_VAZIO: ForjadorPersonaTexts = {
  identity: "Nome:\nPapel: Bot\nMissão: Ajudar.",
  soul: "Estilo: neutro.",
  agents: "- Regra.",
}

/** Persona sem papel. */
const PERSONA_SEM_PAPEL: ForjadorPersonaTexts = {
  identity: "Nome: Bot\nMissão: Ajudar.",
  soul: "Estilo: neutro.",
  agents: "- Regra.",
}

/** Persona sem missão. */
const PERSONA_SEM_MISSAO: ForjadorPersonaTexts = {
  identity: "Nome: Bot\nPapel: Assistente",
  soul: "Estilo: neutro.",
  agents: "- Regra.",
}

/**
 * IDENTITY.md LITERAL da linha 11 de core.personas_forjadas (pedido 208,
 * 719 code points). Template padrao do OpenClaw: rotulos com bullet
 * (`- Name:`, `- Creature:`, `- Vibe:`, `- Emoji:`, `- Avatar:`) e o
 * objetivo como frase `**Objetivo do projeto:**` dentro da secao
 * `## Projeto` — sem rotulo `Missao`. Transcrito verbatim do banco
 * (regressao fix-parser-identity-missao-1).
 */
const IDENTITY_LINHA_11 = `# IDENTITY.md - Who Am I?

- Name: Amigo Fiel
- Creature: recepcionista digital de pet shop
- Vibe: caloroso, prestativo, organizado; fala como um atendente de confiança, nao como um call center
- Emoji: 🐶
- Avatar: _(a definir)_

---

## Projeto

Este agente e dedicado ao projeto: **Pet Shop Amigo Fiel** — pet shop de banho, tosa e veterinaria na Rua das Laranjeiras 100, Rio de Janeiro, segunda a sábado das 8h às 18h.

**Objetivo do projeto:** ser o primeiro ponto de contato dos clientes pelo WhatsApp: informar, agendar e fidelizar.

**Meu papel no projeto:** responder tutores, confirmar preços (banho pequeno R$ 60, banho e tosa R$ 120), gerenciar agendamentos e encaminhar duvidas de saude para o veterinario.`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const GERADO_EM_FIXO = "2026-12-07T12:00:00Z"

function parseComFixo(texts: ForjadorPersonaTexts, correlationId?: string) {
  return parsePersonalidadeMdParaResponseV1(texts, correlationId, GERADO_EM_FIXO)
}

/** Identidade sob teste + soul/agents mínimos (já validados pela suíte). */
function personaComIdentity(identity: string): ForjadorPersonaTexts {
  return { identity, soul: PERSONA_MINIMA.soul, agents: PERSONA_MINIMA.agents }
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe("parsePersonalidadeMdParaResponseV1 — caso feliz (persona completa)", () => {
  it("saída passa na barreira real parsePersonalidadeResponseV1 sem erro", () => {
    const resultado = parseComFixo(PERSONA_COMPLETA, "corr-001")
    expect(() => parsePersonalidadeResponseV1(resultado)).not.toThrow()
    const validado = parsePersonalidadeResponseV1(resultado)
    expect(validado.contratoVersao).toBe(VITRINE_PERSONALIDADE_CONTRATO_VERSAO)
  })

  it("extrai identidade corretamente do IDENTITY.md", () => {
    const r = parseComFixo(PERSONA_COMPLETA)
    expect(r.identidade.nome).toBe("Ana Bot")
    expect(r.identidade.papel).toBe("Atendente virtual da Doceria da Ana")
    expect(r.identidade.missao).toBe("Tirar dúvidas do cardápio e registrar encomendas pelo WhatsApp.")
    expect(r.identidade.tracos).toEqual(["simpática", "objetiva", "prestativa"])
  })

  it("extrai tom corretamente do SOUL.md", () => {
    const r = parseComFixo(PERSONA_COMPLETA)
    expect(r.tom.estilo).toContain("Informal")
    expect(r.tom.formalidade).toBe("informal")
    expect(r.tom.usarEmojis).toBe(true)
    expect(r.tom.vocabulario).toEqual(["delicious", "sob encomenda", "fresquinho"])
  })

  it("extrai regras e transbordo corretamente do AGENTS.md", () => {
    const r = parseComFixo(PERSONA_COMPLETA)
    expect(r.regras.length).toBeGreaterThanOrEqual(2)
    expect(r.regras[0]?.situacao).toBeTruthy()
    expect(r.regras[0]?.acao).toBeTruthy()
    expect(r.transbordo.ativo).toBe(true)
    expect(r.transbordo.condicoes).toContain("Cliente solicita atendimento humano")
    expect(r.transbordo.mensagem).toBe("Vou chamar alguém do time para continuar com você!")
  })

  it("carimba correlationId quando informado", () => {
    const r = parseComFixo(PERSONA_COMPLETA, "pedido-xyz")
    expect(r.correlationId).toBe("pedido-xyz")
  })

  it("não inclui correlationId quando não informado", () => {
    const r = parseComFixo(PERSONA_COMPLETA)
    expect(r.correlationId).toBeUndefined()
  })

  it("carimba geradoEm quando injetado", () => {
    const r = parseComFixo(PERSONA_COMPLETA)
    expect(r.geradoEm).toBe(GERADO_EM_FIXO)
  })

  it("geradoEm tem no máximo 64 caracteres", () => {
    const r = parseComFixo(PERSONA_COMPLETA)
    expect((r.geradoEm ?? "").length).toBeLessThanOrEqual(64)
  })
})

describe("parsePersonalidadeMdParaResponseV1 — persona mínima (fallbacks)", () => {
  it("saída passa na barreira real", () => {
    const r = parseComFixo(PERSONA_MINIMA)
    expect(() => parsePersonalidadeResponseV1(r)).not.toThrow()
  })

  it("extrai nome/papel/missao dos rótulos", () => {
    const r = parseComFixo(PERSONA_MINIMA)
    expect(r.identidade.nome).toBe("Bot")
    expect(r.identidade.papel).toBe("Assistente")
    expect(r.identidade.missao).toBe("Ajudar clientes.")
  })

  it("usa fallback para tracos quando seção não existe", () => {
    const r = parseComFixo(PERSONA_MINIMA)
    expect(r.identidade.tracos.length).toBeGreaterThan(0)
    expect(r.identidade.tracos.length).toBeLessThanOrEqual(VITRINE_PERSONALIDADE_TRACOS_MAX)
  })

  it("usa fallback para regras quando seção não existe", () => {
    const r = parseComFixo(PERSONA_MINIMA)
    expect(r.regras.length).toBeGreaterThan(0)
    expect(r.regras.length).toBeLessThanOrEqual(VITRINE_PERSONALIDADE_REGRAS_MAX)
  })

  it("formalidade default é 'neutro' quando ausente", () => {
    const r = parseComFixo(PERSONA_MINIMA)
    expect(r.tom.formalidade).toBe("neutro")
  })

  it("usarEmojis default é false quando ausente", () => {
    const r = parseComFixo(PERSONA_MINIMA)
    expect(r.tom.usarEmojis).toBe(false)
  })

  it("vocabulario default é [] quando ausente", () => {
    const r = parseComFixo(PERSONA_MINIMA)
    expect(r.tom.vocabulario).toEqual([])
  })
})

describe("parsePersonalidadeMdParaResponseV1 — erros de contrato", () => {
  it("identidade.nome ausente → PersonalidadeContratoError codigo='contrato_invalido'", () => {
    expect(() => parseComFixo(PERSONA_SEM_ROTULOS)).toThrow(PersonalidadeContratoError)
    try {
      parseComFixo(PERSONA_SEM_ROTULOS)
    } catch (e) {
      expect(e).toBeInstanceOf(PersonalidadeContratoError)
      expect((e as PersonalidadeContratoError).codigo).toBe("contrato_invalido")
    }
  })

  it("identidade.nome vazio → PersonalidadeContratoError", () => {
    expect(() => parseComFixo(PERSONA_NOME_VAZIO)).toThrow(PersonalidadeContratoError)
  })

  it("identidade.papel ausente → PersonalidadeContratoError", () => {
    expect(() => parseComFixo(PERSONA_SEM_PAPEL)).toThrow(PersonalidadeContratoError)
  })

  it("identidade.missao ausente → PersonalidadeContratoError", () => {
    expect(() => parseComFixo(PERSONA_SEM_MISSAO)).toThrow(PersonalidadeContratoError)
  })

  it("erro contém codigo='contrato_invalido' e problemas descritivos", () => {
    try {
      parseComFixo(PERSONA_SEM_ROTULOS)
      expect.unreachable("Deveria ter lançado erro")
    } catch (e) {
      expect(e).toBeInstanceOf(PersonalidadeContratoError)
      const erro = e as PersonalidadeContratoError
      expect(erro.codigo).toBe("contrato_invalido")
      expect(erro.problemas.length).toBeGreaterThan(0)
      expect(erro.versaoEsperada).toBe(VITRINE_PERSONALIDADE_CONTRATO_VERSAO)
    }
  })

  it("nunca lança Error crua (sempre PersonalidadeContratoError)", () => {
    try {
      parseComFixo(PERSONA_SEM_ROTULOS)
      expect.unreachable("Deveria ter lançado erro")
    } catch (e) {
      expect(e).toBeInstanceOf(PersonalidadeContratoError)
      expect((e as Error).name).toBe("PersonalidadeContratoError")
      // PersonalidadeContratoError extends Error, mas o tipo concreto é sempre o do contrato
      expect((e as PersonalidadeContratoError).codigo).toBe("contrato_invalido")
    }
  })
})

describe("parsePersonalidadeMdParaResponseV1 — truncamento determinístico", () => {
  it("tracos ≤ 12 mesmo com lista maior", () => {
    const r = parseComFixo(PERSONA_TRACOS_EXCEDENTES)
    expect(r.identidade.tracos.length).toBeLessThanOrEqual(VITRINE_PERSONALIDADE_TRACOS_MAX)
    expect(r.identidade.tracos.length).toBe(VITRINE_PERSONALIDADE_TRACOS_MAX)
    // Preserva ordem: primeiros 12
    expect(r.identidade.tracos[0]).toBe("traço-1")
    expect(r.identidade.tracos[11]).toBe("traço-12")
  })

  it("vocabulario ≤ 20 mesmo com lista maior", () => {
    const r = parseComFixo(PERSONA_VOCABULARIO_EXCEDENTE)
    expect(r.tom.vocabulario.length).toBeLessThanOrEqual(VITRINE_PERSONALIDADE_VOCABULARIO_MAX)
    expect(r.tom.vocabulario.length).toBe(VITRINE_PERSONALIDADE_VOCABULARIO_MAX)
    expect(r.tom.vocabulario[0]).toBe("palavra-1")
    expect(r.tom.vocabulario[19]).toBe("palavra-20")
  })

  it("regras ≤ 30 mesmo com lista maior", () => {
    const r = parseComFixo(PERSONA_REGRAS_EXCEDENTES)
    expect(r.regras.length).toBeLessThanOrEqual(VITRINE_PERSONALIDADE_REGRAS_MAX)
    expect(r.regras.length).toBe(VITRINE_PERSONALIDADE_REGRAS_MAX)
  })

  it("condicoes ≤ 10 mesmo com lista maior", () => {
    const r = parseComFixo(PERSONA_CONDICOES_EXCEDENTES)
    expect(r.transbordo.condicoes.length).toBeLessThanOrEqual(VITRINE_PERSONALIDADE_CONDICOES_TRANSBORDO_MAX)
    expect(r.transbordo.condicoes.length).toBe(VITRINE_PERSONALIDADE_CONDICOES_TRANSBORDO_MAX)
  })

  it("saída truncada passa na barreira real", () => {
    for (const persona of [PERSONA_TRACOS_EXCEDENTES, PERSONA_VOCABULARIO_EXCEDENTE, PERSONA_REGRAS_EXCEDENTES, PERSONA_CONDICOES_EXCEDENTES]) {
      const r = parseComFixo(persona)
      expect(() => parsePersonalidadeResponseV1(r)).not.toThrow()
    }
  })
})

describe("parsePersonalidadeMdParaResponseV1 — variações de aliases (pt/en)", () => {
  it("aceita aliases em inglês (Name/Role/Mission/Traits/Style/Formality/Emojis/Vocabulary/Rules/Escalation/Active)", () => {
    const r = parseComFixo(PERSONA_ALIASES_EN)
    expect(() => parsePersonalidadeResponseV1(r)).not.toThrow()
    expect(r.identidade.nome).toBe("Ana Bot")
    expect(r.identidade.papel).toBe("Virtual attendant")
    expect(r.identidade.missao).toBe("Help customers.")
    expect(r.identidade.tracos).toEqual(["friendly", "clear"])
    expect(r.tom.formalidade).toBe("informal")
    expect(r.tom.usarEmojis).toBe(true)
    expect(r.tom.vocabulario).toEqual(["hello", "thanks"])
    expect(r.transbordo.ativo).toBe(true)
  })

  it("aceita 'Creature' como alias de papel", () => {
    const persona: ForjadorPersonaTexts = {
      identity: "Nome: X\nCreature: Um robô\nMission: Ajudar.",
      soul: "Estilo: neutro.",
      agents: "- Regra.",
    }
    const r = parseComFixo(persona)
    expect(r.identidade.papel).toBe("Um robô")
  })

  it("aceita 'Vibe' como alias de traços", () => {
    const persona: ForjadorPersonaTexts = {
      identity: "Nome: Y\nPapel: Z\nMissão: W.\nVibe: criativo, enérgico",
      soul: "Estilo: neutro.",
      agents: "- Regra.",
    }
    const r = parseComFixo(persona)
    expect(r.identidade.tracos).toContain("criativo")
    expect(r.identidade.tracos).toContain("enérgico")
  })
})

describe("parsePersonalidadeMdParaResponseV1 — idempotência", () => {
  it("mesma entrada + mesmo geradoEm → saída idêntica", () => {
    const r1 = parseComFixo(PERSONA_COMPLETA, "corr-idem")
    const r2 = parseComFixo(PERSONA_COMPLETA, "corr-idem")
    expect(r1).toEqual(r2)
  })

  it("mesma entrada sem geradoEm injetado → saída idêntica exceto geradoEm", () => {
    const r1 = parsePersonalidadeMdParaResponseV1(PERSONA_COMPLETA, "corr-idem")
    const r2 = parsePersonalidadeMdParaResponseV1(PERSONA_COMPLETA, "corr-idem")
    // Remove geradoEm para comparação (pode diferir por milissegundos)
    const semG1 = { ...r1 }
    delete semG1.geradoEm
    const semG2 = { ...r2 }
    delete semG2.geradoEm
    expect(semG1).toEqual(semG2)
    // geradoEm deve ser string ISO válida
    expect(() => new Date(r1.geradoEm!).toISOString()).not.toThrow()
    expect(() => new Date(r2.geradoEm!).toISOString()).not.toThrow()
  })

  it("10 chamadas repetidas produzem resultados idênticos (com geradoEm fixo)", () => {
    const resultados = Array.from({ length: 10 }, () => parseComFixo(PERSONA_COMPLETA, "corr-10x"))
    const primeiro = resultados[0]
    for (const r of resultados.slice(1)) {
      expect(r).toEqual(primeiro)
    }
  })
})

describe("parsePersonalidadeMdParaJsonV1 — versão JSON", () => {
  it("retorna string JSON válida que passa na barreira", () => {
    const json = parsePersonalidadeMdParaJsonV1(PERSONA_COMPLETA, "corr-json", GERADO_EM_FIXO)
    expect(typeof json).toBe("string")
    expect(() => parsePersonalidadeResponseV1(json)).not.toThrow()
    const validado = parsePersonalidadeResponseV1(json)
    expect(validado.identidade.nome).toBe("Ana Bot")
  })

  it("JSON é determinístico (mesma entrada → mesma string, com geradoEm fixo)", () => {
    const j1 = parsePersonalidadeMdParaJsonV1(PERSONA_COMPLETA, "corr-det", GERADO_EM_FIXO)
    const j2 = parsePersonalidadeMdParaJsonV1(PERSONA_COMPLETA, "corr-det", GERADO_EM_FIXO)
    expect(j1).toBe(j2)
  })

  it("aceita opcoes (4º arg): missao sai do fallback e JSON passa na barreira", () => {
    const json = parsePersonalidadeMdParaJsonV1(
      personaComIdentity("- Nome: Bot\n- Papel: Assistente"),
      undefined,
      GERADO_EM_FIXO,
      { missaoFallback: "Descreve o negócio." },
    )
    expect(() => parsePersonalidadeResponseV1(json)).not.toThrow()
    const validado = parsePersonalidadeResponseV1(json)
    expect(validado.identidade.missao).toBe("Descreve o negócio.")
  })
})

// ---------------------------------------------------------------------------
// Template OpenClaw do IDENTITY.md (bullets) + cadeia de fallbacks de missão
// (fix-parser-identity-missao-1 — E2E pedido 208, personas_forjadas id=11)
// ---------------------------------------------------------------------------

/** Identidade completa da linha 11: mesmo soul/agents mínimos do resto da suíte. */
const IDENTITY_LINHA_11_TEXTS: ForjadorPersonaTexts = personaComIdentity(IDENTITY_LINHA_11)

/** Traços esperados derivados de `- Vibe:` (split por vírgula E ponto-e-vírgula). */
const TRACOS_DA_LINHA_11 = [
  "caloroso",
  "prestativo",
  "organizado",
  "fala como um atendente de confiança",
  "nao como um call center",
]

describe("parseIdentity — IDENTITY.md template OpenClaw (linha 11 / pedido 208)", () => {
  it("fixture é literal do banco: 719 code points (= CHAR_LENGTH MySQL; JS length = 720 pelo emoji)", () => {
    expect(Array.from(IDENTITY_LINHA_11).length).toBe(719)
  })

  it("nome/papel vêm dos bullets; missao do rótulo 'Objetivo do projeto' (fallback a)", () => {
    const r = parseComFixo(IDENTITY_LINHA_11_TEXTS)
    expect(r.identidade.nome).toBe("Amigo Fiel")
    expect(r.identidade.papel).toBe("recepcionista digital de pet shop")
    expect(r.identidade.missao).toBe(
      "ser o primeiro ponto de contato dos clientes pelo WhatsApp: informar, agendar e fidelizar.",
    )
  })

  it("tracos derivado de '- Vibe:' (nunca TRACOS_FALLBACK), cada item ≤120", () => {
    const r = parseComFixo(IDENTITY_LINHA_11_TEXTS)
    expect(r.identidade.tracos).toEqual(TRACOS_DA_LINHA_11)
    expect(r.identidade.tracos).not.toEqual(["atencioso", "claro", "objetivo"])
    for (const t of r.identidade.tracos) expect(t.length).toBeLessThanOrEqual(120)
  })

  it("primeira ocorrência mantida: '- Creature:' antes de '**Meu papel no projeto:**' define papel", () => {
    const r = parseComFixo(IDENTITY_LINHA_11_TEXTS)
    expect(r.identidade.papel).toBe("recepcionista digital de pet shop")
    expect(r.identidade.papel).not.toContain("responder tutores")
  })

  it("Emoji/Avatar não interferem no match (bullets antes de Name também)", () => {
    const identity = [
      "- Avatar: _(a definir)_",
      "- Emoji: 🐶",
      "- Name: Zé Bot",
      "- Creature: recepcionista",
      "- Missão: Atender bem.",
    ].join("\n")
    const r = parseComFixo(personaComIdentity(identity))
    expect(r.identidade.nome).toBe("Zé Bot")
    expect(r.identidade.papel).toBe("recepcionista")
    expect(r.identidade.missao).toBe("Atender bem.")
  })

  it("saída da linha 11 passa na barreira real e é idempotente", () => {
    const r1 = parseComFixo(IDENTITY_LINHA_11_TEXTS, "corr-11")
    expect(() => parsePersonalidadeResponseV1(r1)).not.toThrow()
    expect(r1).toEqual(parseComFixo(IDENTITY_LINHA_11_TEXTS, "corr-11"))
  })
})

describe("parseIdentity — rótulos com bullet e aliases acento-insensitive", () => {
  it("'- Missão:' com til + bullet resolve no rótulo principal (normalização NFD)", () => {
    const r = parseComFixo(personaComIdentity("- Nome: Bot\n- Papel: Assistente\n- Missão: Ajudar clientes."))
    expect(r.identidade.missao).toBe("Ajudar clientes.")
  })

  it("formato antigo sem bullet continua funcionando (retrocompatível)", () => {
    const r = parseComFixo(personaComIdentity("Nome: Ana\nPapel: Atendente\nMissão: Vender bolos."))
    expect(r.identidade.nome).toBe("Ana")
    expect(r.identidade.papel).toBe("Atendente")
    expect(r.identidade.missao).toBe("Vender bolos.")
  })

  it("variante com bullet + bold '- **Objetivo:** ...' resolve missao", () => {
    const r = parseComFixo(
      personaComIdentity("- Nome: Bot\n- Creature: Assistente\n- **Objetivo:** atender clientes do pet shop."),
    )
    expect(r.identidade.missao).toBe("atender clientes do pet shop.")
  })
})

describe("parseIdentity — fallbacks (b) parágrafo da seção Projeto e (c) missaoFallback", () => {
  it("sem rótulos de missão: primeiro parágrafo da seção Projeto (fallback b)", () => {
    const identity = [
      "- Name: Bot",
      "- Creature: Assistente",
      "",
      "## Projeto",
      "",
      "Loja de bolos artesanais em Curitiba, aberta de terça a domingo.",
      "Atende também pelo WhatsApp.",
      "",
      "Segundo parágrafo que não deve ser usado.",
    ].join("\n")
    const r = parseComFixo(personaComIdentity(identity))
    expect(r.identidade.missao).toBe("Loja de bolos artesanais em Curitiba, aberta de terça a domingo. Atende também pelo WhatsApp.")
  })

  it("sem rótulos e sem seção Projeto: missaoFallback do chamador (fallback c)", () => {
    const r = parsePersonalidadeMdParaResponseV1(
      personaComIdentity("- Name: Bot\n- Creature: Assistente"),
      undefined,
      GERADO_EM_FIXO,
      { missaoFallback: "Pet shop de banho e tosa na Rua das Laranjeiras 100." },
    )
    expect(r.identidade.missao).toBe("Pet shop de banho e tosa na Rua das Laranjeiras 100.")
  })

  it("rótulo 'Objetivo do projeto' tem precedência sobre missaoFallback", () => {
    const r = parsePersonalidadeMdParaResponseV1(IDENTITY_LINHA_11_TEXTS, undefined, GERADO_EM_FIXO, {
      missaoFallback: "NÃO DEVE SER USADA",
    })
    expect(r.identidade.missao).toContain("ser o primeiro ponto de contato")
  })

  it("seção Projeto tem precedência sobre missaoFallback", () => {
    const identity = ["- Nome: Bot", "- Papel: Assistente", "", "## Projeto", "", "Pequena clínica veterinária de bairro."].join("\n")
    const r = parsePersonalidadeMdParaResponseV1(personaComIdentity(identity), undefined, GERADO_EM_FIXO, {
      missaoFallback: "NÃO DEVE SER USADA",
    })
    expect(r.identidade.missao).toBe("Pequena clínica veterinária de bairro.")
  })

  it("missaoFallback longo é truncado em ≤1000", () => {
    const r = parsePersonalidadeMdParaResponseV1(
      personaComIdentity("- Nome: Bot\n- Papel: Assistente"),
      undefined,
      GERADO_EM_FIXO,
      { missaoFallback: "x".repeat(1500) },
    )
    expect(r.identidade.missao.length).toBe(1000)
  })

  it("TODOS os fallbacks falham (seção Projeto sem parágrafo) → erro com problemas preservados", () => {
    const identity = ["- Nome: Bot", "- Papel: Assistente", "", "## Projeto", "", "---", ""].join("\n")
    try {
      parseComFixo(personaComIdentity(identity))
      expect.unreachable("Deveria ter lançado PersonalidadeContratoError")
    } catch (e) {
      expect(e).toBeInstanceOf(PersonalidadeContratoError)
      const erro = e as PersonalidadeContratoError
      expect(erro.codigo).toBe("contrato_invalido")
      expect(erro.message).toBe("Campos obrigatórios de identidade não parseáveis do IDENTITY.md")
      expect(erro.problemas[0]?.message).toContain("identidade.missao ausente ou vazio")
    }
  })

  it("assinatura antiga (3 args) mantém erro quando nada resolve (retrocompatível)", () => {
    expect(() => parseComFixo(personaComIdentity("- Nome: Bot\n- Papel: Assistente"))).toThrow(
      PersonalidadeContratoError,
    )
  })

  it("nome/papel continuam obrigatórios mesmo com missaoFallback (validação não relaxada)", () => {
    expect(() =>
      parsePersonalidadeMdParaResponseV1(personaComIdentity("- Name: Bot"), undefined, GERADO_EM_FIXO, {
        missaoFallback: "qualquer coisa válida",
      }),
    ).toThrow(PersonalidadeContratoError)
  })
})
