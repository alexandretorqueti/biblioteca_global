import { chavePermitidaNoCatalogo, configuracaoPorChave, MOTOR_CONFIGURACOES } from "../api/motor-configuracoes.catalog"
import { DEFAULT_TIMEZONE } from "../src/shared/timezone"

describe("catálogo de configurações do motor", () => {
  it("tem chaves únicas e defaults válidos", () => {
    const chaves = MOTOR_CONFIGURACOES.map((config) => config.chave)
    expect(new Set(chaves).size).toBe(chaves.length)
    for (const config of MOTOR_CONFIGURACOES) {
      expect(config.descricao).not.toBe("")
      expect(config.regraValidacao).not.toBe("")
      expect(config.validar(config.valorPadrao)).toBe(true)
    }
  })

  it("valida o limite de paralelismo", () => {
    const config = configuracaoPorChave("motor.max_workers")!
    expect(config.validar(1)).toBe(true)
    expect(config.validar(0)).toBe(false)
    expect(config.validar(101)).toBe(false)
    expect(config.validar("2")).toBe(false)
  })

  it("expõe e valida o limite de entregas", () => {
    const config = configuracaoPorChave("motor.max_delivery_attempts")!
    expect(config.valorPadrao).toBe(20)
    expect(config.validar(1)).toBe(true)
    expect(config.validar(20)).toBe(true)
    expect(config.validar(0)).toBe(false)
    expect(config.validar(201)).toBe(false)
  })

  it("expõe metadados suficientes para a tela editar cada valor", () => {
    // Namespace operável do catálogo: chaves da tela usam prefixo "motor."; flags de
    // governança do motor-v3 mantêm a grafia exata consumida pelo resolver (MOTOR_REVIEW_*).
    expect(MOTOR_CONFIGURACOES.every((config) =>
      chavePermitidaNoCatalogo(config.chave) &&
      ["number", "string", "boolean"].includes(config.tipo),
    )).toBe(true)
  })

  describe("motor.timezone", () => {
    it("existe no catálogo com padrão America/Sao_Paulo", () => {
      const config = configuracaoPorChave("motor.timezone")!
      expect(config).toBeDefined()
      expect(config.chave).toBe("motor.timezone")
      expect(config.tipo).toBe("string")
      expect(config.valorPadrao).toBe(DEFAULT_TIMEZONE)
      expect(config.regraValidacao).toContain("IANA")
    })

    it("aceita identificadores IANA válidos", () => {
      const config = configuracaoPorChave("motor.timezone")!
      expect(config.validar("America/Sao_Paulo")).toBe(true)
      expect(config.validar("America/New_York")).toBe(true)
      expect(config.validar("Europe/London")).toBe(true)
      expect(config.validar("UTC")).toBe(true)
    })

    it("rejeita valores inválidos", () => {
      const config = configuracaoPorChave("motor.timezone")!
      expect(config.validar("")).toBe(false)
      expect(config.validar("Invalid/Zone")).toBe(false)
      expect(config.validar(42)).toBe(false)
      expect(config.validar(null)).toBe(false)
      expect(config.validar(undefined)).toBe(false)
    })
  })

})

// ============================================================================
// Flags de governança da revisão — ST3 da tarefa catalogo-config-flags-revisao-1.
// As chaves MOTOR_REVIEW_* nasceram fora do catálogo e eram invisíveis na tela;
// a paridade chave↔descrição↔validador abaixo é o que impede o retorno.
// ============================================================================
  // ============================================================================
  // Flags de governança da revisão (tarefa catalogo-config-flags-revisao-1, ST3).
  // As chaves MOTOR_REVIEW_* nasceram fora do catálogo e eram invisíveis na tela;
  // a paridade chave↔descrição↔validador abaixo é o que impede o retorno.
  // ============================================================================
describe("flags de revisao", () => {
  /** Marcadores de custo/risco por chave: a descrição precisa dizer ao operador o
   *  efeito operacional e o que custa — sem isso, ligar flag às cegas é aposta. */
  const MARCADORES_CUSTO_RISCO: Record<string, RegExp> = {
    MOTOR_REVIEW_ENABLED: /diverg/i,
    MOTOR_REVIEW_OUTCOMES_ENABLED: /maturação|7 dias/i,
    MOTOR_REVIEW_SECOND_OPINION_ENABLED: /custo|chamadas|latência/i,
    MOTOR_REVIEW_REJECTION_ENABLED: /bloque/i,
  }

  it("as 4 flags MOTOR_REVIEW_* existem com tipo boolean e valorPadrao false", () => {
    for (const chave of Object.keys(MARCADORES_CUSTO_RISCO)) {
      const config = configuracaoPorChave(chave)
      expect(config, `chave ${chave} deve existir no catálogo`).toBeDefined()
      expect(config!.tipo).toBe("boolean")
      expect(config!.valorPadrao).toBe(false)
      expect(config!.regraValidacao).toContain("booleano")
    }
  })

  it("validar aceita apenas true/false e rejeita 1, 0, 'true', '' e null", () => {
    for (const chave of Object.keys(MARCADORES_CUSTO_RISCO)) {
      const config = configuracaoPorChave(chave)!
      // O resolver do motor lê sem cache e aceita grafias soltas no banco (1/true/on),
      // mas a TELA só pode gravar booleano estrito — o validador é a fronteira.
      expect(config.validar(true)).toBe(true)
      expect(config.validar(false)).toBe(true)
      expect(config.validar(1)).toBe(false)
      expect(config.validar(0)).toBe(false)
      expect(config.validar("true")).toBe(false)
      expect(config.validar("")).toBe(false)
      expect(config.validar(null)).toBe(false)
    }
  })

  it("descricao nao vazia e com marcador de custo/risco por chave", () => {
    for (const [chave, marcador] of Object.entries(MARCADORES_CUSTO_RISCO)) {
      const descricao = configuracaoPorChave(chave)!.descricao
      expect(descricao.length).not.toBe(0)
      expect(marcador.test(descricao), `descrição de ${chave} deve citar efeito/custo (${marcador})`).toBe(true)
    }
  })

  it("travas genéricas de paridade valem para TODO o catálogo, incluindo entradas de S2", () => {
    // Paridade chave↔descrição↔validador para cada entrada — sem exceção por grupo.
    for (const config of MOTOR_CONFIGURACOES) {
      expect(config.chave.trim().length, "chave não pode ser vazia/espaços").not.toBe(0)
      expect(new Set([config.chave]).size).toBe(1)
      expect(config.descricao.trim().length, `${config.chave}: descrição obrigatória`).not.toBe(0)
      expect(config.regraValidacao.trim().length, `${config.chave}: regraValidacao obrigatória`).not.toBe(0)
      expect(typeof config.validar).toBe("function")
      expect(config.validar(config.valorPadrao)).toBe(true)
      // Metadados suficientes para a tela: tipo conhecido + editável pelo contrato da resposta.
      expect(["number", "string", "boolean"]).toContain(config.tipo)
    }
    // As chaves de auditoria S2 também estão cobertas pelas travas acima; trava explícita
    // de que continuam presentes e booleanas (não podem sumir em refatoração do catálogo).
    const entradasS2 = [
      "MOTOR_SUBTASK_REVIEW_ENABLED",
      "governed_failure_analysis_terminal",
      "governed_failure_analysis_model_fallback",
      "governed_failure_analysis_invalid_reply",
    ] as const
    for (const chave of entradasS2) {
      const config = configuracaoPorChave(chave)
      expect(config, `entrada S2 ${chave} deve permanecer no catálogo`).toBeDefined()
      expect(config!.tipo).toBe("boolean")
      expect(MARCADORES_CUSTO_RISCO[chave]).toBeUndefined() // só MOTOR_REVIEW_* tem marcador próprio
    }
  })
})

// ============================================================================
// Concorrência da lane pós-deploy — tarefa Detalhes em Verificação pós deploy.
// MOTOR_POSTDEPLOY_MAX_CONCURRENT nasceu como env-only; agora é operável na tela,
// resolvido dinamicamente pelo PostDeployVerifier (banco > env > default 1). A
// paridade abaixo trava o contrato do catálogo para que a chave não volte a sumir.
// ============================================================================
describe("MOTOR_POSTDEPLOY_MAX_CONCURRENT", () => {
  it("existe no catálogo com tipo number e valorPadrao 1", () => {
    const config = configuracaoPorChave("MOTOR_POSTDEPLOY_MAX_CONCURRENT")!
    expect(config).toBeDefined()
    expect(config.chave).toBe("MOTOR_POSTDEPLOY_MAX_CONCURRENT")
    expect(config.tipo).toBe("number")
    expect(config.valorPadrao).toBe(1)
    expect(config.regraValidacao).toContain("inteiro entre 1 e 100")
  })

  it("aceita apenas inteiros positivos de 1 a 100", () => {
    const config = configuracaoPorChave("MOTOR_POSTDEPLOY_MAX_CONCURRENT")!
    expect(config.validar(1)).toBe(true)
    expect(config.validar(2)).toBe(true)
    expect(config.validar(100)).toBe(true)
    expect(config.validar(0)).toBe(false)
    expect(config.validar(-1)).toBe(false)
    expect(config.validar(1.5)).toBe(false)
    expect(config.validar(101)).toBe(false)
    expect(config.validar("3")).toBe(false) // tela só grava número estrito; o parser dinâmico do verifier é mais tolerante por design documentado
    expect(config.validar(null)).toBe(false)
  })

  it("descreve a lane read-only própria e nunca a cota do pipeline", () => {
    const descricao = configuracaoPorChave("MOTOR_POSTDEPLOY_MAX_CONCURRENT")!.descricao.toLowerCase()
    expect(descricao).toContain("lane")
    expect(descricao).toMatch(/read.?only|própria/i)
    expect(descricao).toContain("motor_provider_limits") // cita para dizer que NÃO consome a cota do pipeline
  })

  it("entra no namespace operável (prefixo MOTOR_ permitido)", () => {
    expect(chavePermitidaNoCatalogo("MOTOR_POSTDEPLOY_MAX_CONCURRENT")).toBe(true)
  })
})

describe("motor.postdeploy.require_idle", () => {
  it("existe no catálogo com tipo boolean e valorPadrao true (fail-safe ligado)", () => {
    const config = configuracaoPorChave("motor.postdeploy.require_idle")!
    expect(config).toBeDefined()
    expect(config.tipo).toBe("boolean")
    expect(config.valorPadrao).toBe(true)
    expect(config.regraValidacao).toBe("booleano")
  })

  it("aceita apenas booleanos estritos (tela grava switch; parser do motor é mais tolerante por design documentado)", () => {
    const config = configuracaoPorChave("motor.postdeploy.require_idle")!
    expect(config.validar(true)).toBe(true)
    expect(config.validar(false)).toBe(true)
    expect(config.validar(1)).toBe(false)
    expect(config.validar(0)).toBe(false)
    expect(config.validar("true")).toBe(false)
    expect(config.validar(null)).toBe(false)
  })

  it("descreve os dois consumidores (gate de início + pausa/yield) sem citar cota do pipeline", () => {
    const descricao = configuracaoPorChave("motor.postdeploy.require_idle")!.descricao.toLowerCase()
    expect(descricao).toContain("pós-deploy")
    expect(descricao).toMatch(/repouso|idle/)
    // Cita o leitor compartilhado para rastreabilidade "quem conta e quem usa".
    expect(descricao).toContain("postdeployrequiresidlequery")
  })
})
