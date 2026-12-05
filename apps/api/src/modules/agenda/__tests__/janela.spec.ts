// @vitest-environment node
/**
 * Subtarefa 1 (macro #11, "Agenda editorial") — parser de `canais.janela_padrao`
 * e cálculo da próxima janela (função pura, sem NestJS/MySQL).
 */
import { describe, expect, it } from "vitest"

import { parseJanela, proximaJanela } from "../janela"

describe("parseJanela", () => {
  it("HH:mm e variantes com h, 24h, com e sem zero à esquerda", () => {
    expect(parseJanela("19:00")).toEqual({ hora: 19, minuto: 0, dias: null })
    expect(parseJanela("7:05")).toEqual({ hora: 7, minuto: 5, dias: null })
    expect(parseJanela("19h")).toEqual({ hora: 19, minuto: 0, dias: null })
    expect(parseJanela("19h30")).toEqual({ hora: 19, minuto: 30, dias: null })
    expect(parseJanela("0H0")).toEqual({ hora: 0, minuto: 0, dias: null })
  })

  it("inteiro avulso único vira hora", () => {
    expect(parseJanela("20")).toEqual({ hora: 20, minuto: 0, dias: null })
    expect(parseJanela("19 seg,qua")).toEqual({ hora: 19, minuto: 0, dias: [1, 3] })
  })

  it("dias opcionais: nomes pt-BR (abreviados, extensos, com acento, maiúsculos)", () => {
    expect(parseJanela("19:00 seg,qua,sex")).toEqual({ hora: 19, minuto: 0, dias: [1, 3, 5] })
    expect(parseJanela("SEG / QUA / SEX 07:30")).toEqual({ hora: 7, minuto: 30, dias: [1, 3, 5] })
    expect(parseJanela("sábado 12:00")).toEqual({ hora: 12, minuto: 0, dias: [6] })
    expect(parseJanela("terca, quinta 18:00")).toEqual({ hora: 18, minuto: 0, dias: [2, 4] })
    expect(parseJanela("domingo 08h")).toEqual({ hora: 8, minuto: 0, dias: [0] })
    expect(parseJanela("18:00 segunda-feira e quarta-feira")).toEqual({
      hora: 18,
      minuto: 0,
      dias: [1, 3],
    })
  })

  it("dias opcionais: números ISO 1..7 (1=seg … 7=dom)", () => {
    expect(parseJanela("19:00 1,3,5")).toEqual({ hora: 19, minuto: 0, dias: [1, 3, 5] })
    expect(parseJanela("19:00 7")).toEqual({ hora: 19, minuto: 0, dias: [0] })
  })

  it("sem hora configurável ou fora do intervalo → null (não configura janela)", () => {
    expect(parseJanela(null)).toBeNull()
    expect(parseJanela(undefined)).toBeNull()
    expect(parseJanela("")).toBeNull()
    expect(parseJanela("   ")).toBeNull()
    expect(parseJanela("abc")).toBeNull()
    expect(parseJanela("25:00")).toBeNull()
    expect(parseJanela("19:70")).toBeNull()
    // "1,3,5" sozinho NÃO tem relógio — múltiplos inteiros são dias, não hora.
    expect(parseJanela("1,3,5")).toBeNull()
  })
})

describe("proximaJanela", () => {
  // 2026-12-05 é SÁBADO (datas locais — o cálculo é intencionalmente no fuso
  // do servidor, que é o sentido de "janela 19h diário" para o publicador).
  const sab15 = new Date(2026, 11, 5, 15, 0, 0)

  it("diária: hoje se a hora ainda vai chegar; amanhã se já passou", () => {
    const j = parseJanela("19:00")!
    expect(proximaJanela(j, sab15)).toEqual(new Date(2026, 11, 5, 19, 0, 0))
    expect(proximaJanela(j, new Date(2026, 11, 5, 19, 30, 0))).toEqual(
      new Date(2026, 11, 6, 19, 0, 0),
    )
  })

  it("instante exatamente na janela vale (>= a partir de)", () => {
    const j = parseJanela("19:00")!
    expect(proximaJanela(j, new Date(2026, 11, 5, 19, 0, 0))).toEqual(
      new Date(2026, 11, 5, 19, 0, 0),
    )
  })

  it("com dias: pula para o próximo dia da lista", () => {
    const j = parseJanela("19:00 seg,qua,sex")!
    // sex 19:30 com janela seg/qua/sex → seg 7/12 é o próximo dia da lista.
    expect(proximaJanela(j, sab15)).toEqual(new Date(2026, 11, 7, 19, 0, 0))
    // Janela só sexta: sex 19:30 → próxima sexta (+7 dias).
    const jSex = parseJanela("19:00 sex")!
    const sexTarde = new Date(2026, 11, 4, 19, 30, 0) // 2026-12-04 = sexta
    expect(proximaJanela(jSex, sexTarde)).toEqual(new Date(2026, 11, 11, 19, 0, 0))
  })

  it("a partir inválido → null", () => {
    const j = parseJanela("19:00")!
    expect(proximaJanela(j, new Date("x"))).toBeNull()
  })
})
