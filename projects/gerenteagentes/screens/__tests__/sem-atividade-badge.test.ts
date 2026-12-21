/**
 * Testes do selector puro do badge "Sem atividade há Xmin / retomada n/2" da
 * tela de detalhe do painel do Motor (tarefa task-p2-panel-badge — subtarefa 2).
 * Cobre os critérios de aceite da subtarefa: limiar, formatos PT-BR exatos e a
 * presença/ausência do sufixo "(retomada n/M)" conforme `budgetResumeCount`.
 */
import { describe, expect, it } from "vitest"
import {
  derivarBadgeSemAtividade,
  descreverAssinaturaFalha,
  LIMIAR_SEM_ATIVIDADE_MS,
  montarTextoCompleto,
  RETOMADAS_DENOMINADOR_DEFAULT,
} from "../sem-atividade-badge"

const DENOM = String(RETOMADAS_DENOMINADOR_DEFAULT)

const AGORA = Date.parse("2026-12-21T18:00:00.000Z")

function inputParcial(sobrescritas: Partial<Parameters<typeof derivarBadgeSemAtividade>[0]> = {}) {
  return { hasActiveExecutionWithLease: true, ...sobrescritas } as Parameters<typeof derivarBadgeSemAtividade>[0]
}

describe("derivarBadgeSemAtividade", () => {
  it("retorna null quando não há execução ativa com lease vivo", () => {
    const resultado = derivarBadgeSemAtividade(
      inputParcial({ hasActiveExecutionWithLease: false, lastActivityAt: AGORA - 3_600_000 }),
      AGORA,
    )
    expect(resultado).toBeNull()
  })

  it("retorna null quando lastActivityAt é null/ausente (dados insuficientes)", () => {
    for (const lastActivityAt of [null, undefined]) {
      const resultado = derivarBadgeSemAtividade(inputParcial({ lastActivityAt }), AGORA)
      expect(resultado).toBeNull()
    }
  })

  it("retorna null dentro do limiar (< 10 minutos parado)", () => {
    // Exatamente no limiar também não dispara (exigência: > limiar estrito).
    for (const diffMs of [1, 5 * 60_000, LIMIAR_SEM_ATIVIDADE_MS - 1, LIMIAR_SEM_ATIVIDADE_MS]) {
      const resultado = derivarBadgeSemAtividade(
        inputParcial({ lastActivityAt: AGORA - diffMs }),
        AGORA,
      )
      expect(resultado).toBeNull()
    }
  })

  it("acima do limiar retorna badge com minutos inteiros arredondados para baixo", () => {
    // +9min59s acima → floor de minutos ainda dá 9… mas o disparo exige > limiar;
    // usamos +2h exatas e um caso fracionado.
    const exato = derivarBadgeSemAtividade(inputParcial({ lastActivityAt: AGORA - 7_200_000 }), AGORA)
    expect(exato).not.toBeNull()
    expect(exato!.minutosParado).toBe(120)

    const fracionario = derivarBadgeSemAtividade(
      inputParcial({ lastActivityAt: AGORA - (LIMIAR_SEM_ATIVIDADE_MS + 30_000) }),
      AGORA,
    )
    expect(fracionario).not.toBeNull()
    expect(fracionario!.minutosParado).toBe(10) // floor de 10m30s = 10
  })

  it("sem budgetResumeCount disponível não monta sufixo de retomada", () => {
    for (const budgetResumeCount of [null, undefined]) {
      const resultado = derivarBadgeSemAtividade(
        inputParcial({ lastActivityAt: AGORA - 6 * LIMIAR_SEM_ATIVIDADE_MS, budgetResumeCount }),
        AGORA,
      )
      expect(resultado).not.toBeNull()
      expect(resultado!.retomada).toBeUndefined()
    }
  })

  it("com budgetResumeCount persistido monta o sufixo '(retomada n/2)'", () => {
    const base = { lastActivityAt: AGORA - 45 * 60_000 } as const

    const semRetomadas = derivarBadgeSemAtividade(inputParcial({ ...base, budgetResumeCount: null }), AGORA)
    expect(semRetomadas).not.toBeNull()
    // Denominador default documentado da env MOTOR_BUDGET_RESUMES (=2).
    expect(DENOM).toBe("2")
    expect(semRetomadas!.retomada).toBeUndefined()

    const primeira = derivarBadgeSemAtividade(inputParcial({ ...base, budgetResumeCount: 1 }), AGORA)
    expect(primeira!.retomada).toBe(`(retomada 1/${DENOM})`)

    const comoString = derivarBadgeSemAtividade(inputParcial({ ...base, budgetResumeCount: "2" }), AGORA)
    expect(comoString!.retomada).toBe(`(retomada 2/${DENOM})`)
  })

  it("é determinística para a mesma entrada (função pura)", () => {
    const entrada = inputParcial({ lastActivityAt: AGORA - LIMIAR_SEM_ATIVIDADE_MS - 1 })
    expect(derivarBadgeSemAtividade(entrada, AGORA)).toEqual(derivarBadgeSemAtividade(entrada, AGORA))
  })

  it("aceita lastActivityAt como Date e string ISO sem alterar o cálculo", () => {
    const iso = new Date(AGORA - 30 * 60_000).toISOString()
    const viaDate = derivarBadgeSemAtividade(inputParcial({ lastActivityAt: new Date(iso) }), AGORA)
    const viaIso = derivarBadgeSemAtividade(inputParcial({ lastActivityAt: iso }), AGORA)
    expect(viaDate).not.toBeNull()
    expect(viaIso).not.toBeNull()
    expect(viaDate!.minutosParado).toBe(30)
    expect(viaIso!.minutosParado).toBe(viaDate!.minutosParado)
  })

  it("não dispara quando o relógio informado é anterior à última atividade (diff negativo)", () => {
    const resultado = derivarBadgeSemAtividade(inputParcial({ lastActivityAt: AGORA + 5 * LIMIAR_SEM_ATIVIDADE_MS }), AGORA)
    expect(resultado).toBeNull()
  })
})

describe("texto do badge (formatos PT-BR exatos)", () => {
  it("'Sem atividade há Xmin' sem sufixo", () => {
    expect(montarTextoCompleto(12)).toBe("Sem atividade há 12min")
  })

  it("base + sufixo '(retomada n/2)'", () => {
    expect(montarTextoCompleto(45, "(retomada 1/2)")).toBe("Sem atividade há 45min (retomada 1/2)")
    expect(montarTextoCompleto(7, "(retomada 2/2)")).toBe("Sem atividade há 7min (retomada 2/2)")
  })

  it("sufixo null vira texto base sem espaço extra", () => {
    expect(montarTextoCompleto(3, null)).toBe("Sem atividade há 3min")
    expect(montarTextoCompleto(3, undefined)).toBe("Sem atividade há 3min")
  })
})

describe("descreverAssinaturaFalha (tooltip/acessibilidade opcional)", () => {
  it("mapeia as assinaturas persistidas para PT-BR legível", () => {
    expect(descreverAssinaturaFalha("context_compaction")).toContain("compactação")
    expect(descreverAssinaturaFalha("output_limit")).toContain("limite de saída")
    expect(descreverAssinaturaFalha("run_timeout")).toContain("timeout")
  })

  it("null/vazio devolve null; valor desconhecido entra com o código cru", () => {
    expect(descreverAssinaturaFalha(null)).toBeNull()
    expect(descreverAssinaturaFalha(undefined)).toBeNull()
    expect(descreverAssinaturaFalha("   ")).toBeNull()

    // Caso desconhecido: não explode e carrega a assinatura persistida.
    const desconhecida = descreverAssinaturaFalha("provider_error")!
    expect(typeof desconhecida).toBe("string")
    expect(desconhecida.length > 0).toBe(true)
    expect(desconhecida).toContain("provider_error")
  })
})
