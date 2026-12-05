// @vitest-environment node
/**
 * Spec da semana ISO (macro #11, guard-rails, subtarefa 1).
 * Critérios: semanaIsoDe(2026-12-05) === "2026-W49"; bordas de semana
 * (domingo/segunda, ISO) e de ano cobertas; janela [início, fim] para as
 * somas de orçamento. Suíte roda com TZ=UTC (config do repo), e a
 * implementação usa apenas getters UTC — determinística em qualquer fuso.
 */
import { describe, expect, it } from "vitest"
import {
  janelaDaSemanaDe,
  janelaDaSemanaIso,
  parseSemanaIso,
  semanaIsoDe,
} from "../semana-iso"

const umDia = 86_400_000

describe("semanaIsoDe", () => {
  it("2026-12-05 → 2026-W49 (aceite)", () => {
    expect(semanaIsoDe(new Date("2026-12-05T00:00:00Z"))).toBe("2026-W49")
    expect(semanaIsoDe(new Date("2026-12-05T23:59:59.999Z"))).toBe("2026-W49")
  })

  it("bordas intra-semana: segunda abre, domingo fecha", () => {
    expect(semanaIsoDe(new Date("2026-11-30T00:00:00Z"))).toBe("2026-W49") // segunda
    expect(semanaIsoDe(new Date("2026-12-06T23:59:59Z"))).toBe("2026-W49") // domingo
    expect(semanaIsoDe(new Date("2026-12-07T00:00:00Z"))).toBe("2026-W50") // segunda
  })

  it("bordas de ano ISO (semana vaza o ano gregoriano)", () => {
    expect(semanaIsoDe(new Date("2025-12-28T12:00:00Z"))).toBe("2025-W52") // domingo
    expect(semanaIsoDe(new Date("2025-12-29T12:00:00Z"))).toBe("2026-W01") // segunda → ano 26
    expect(semanaIsoDe(new Date("2026-01-01T12:00:00Z"))).toBe("2026-W01") // quinta
    expect(semanaIsoDe(new Date("2026-12-31T12:00:00Z"))).toBe("2026-W53") // ano longo
    expect(semanaIsoDe(new Date("2027-01-03T12:00:00Z"))).toBe("2026-W53") // domingo ainda W53
    expect(semanaIsoDe(new Date("2027-01-04T12:00:00Z"))).toBe("2027-W01")
  })

  it("varre 3 anos consecutivos sem buraco: cada dia cai na janela da própria semana", () => {
    const dia = new Date("2025-12-01T00:00:00Z")
    const fim = new Date("2028-01-31T00:00:00Z")
    while (dia <= fim) {
      const semana = semanaIsoDe(dia)
      const { inicio, fim: fimSemana } = janelaDaSemanaIso(semana)
      expect(+dia >= +inicio && +dia <= +fimSemana, dia.toISOString()).toBe(true)
      expect(semanaIsoDe(inicio)).toBe(semana)
      expect(semanaIsoDe(fimSemana)).toBe(semana)
      expect(+fimSemana - +inicio).toBe(7 * umDia - 1)
      dia.setUTCDate(dia.getUTCDate() + 1)
    }
  })

  it("rejeita data inválida", () => {
    expect(() => semanaIsoDe(new Date("não-data"))).toThrow(TypeError)
  })
})

describe("parseSemanaIso / janelaDaSemanaIso", () => {
  it("formato canônico", () => {
    expect(parseSemanaIso("2026-W49")).toEqual({ ano: 2026, semana: 49 })
  })

  it("janela de 2026-W49: segunda 30/nov 00:00 → domingo 06/dez 23:59:59.999 (UTC)", () => {
    const j = janelaDaSemanaIso("2026-W49")
    expect(j.semanaIso).toBe("2026-W49")
    expect(j.inicio.toISOString()).toBe("2026-11-30T00:00:00.000Z")
    expect(j.fim.toISOString()).toBe("2026-12-06T23:59:59.999Z")
  })

  it("janela de semana que vaza o ano (2026-W01 começa em 2025)", () => {
    const j = janelaDaSemanaIso("2026-W01")
    expect(j.inicio.toISOString()).toBe("2025-12-29T00:00:00.000Z")
    expect(j.fim.toISOString()).toBe("2026-01-04T23:59:59.999Z")
  })

  it("rejeita formato inválido e semanas inexistentes", () => {
    expect(() => parseSemanaIso("2026-49")).toThrow(/AAAA-WSS/)
    expect(() => parseSemanaIso("2026-W4")).toThrow(/AAAA-WSS/)
    expect(() => parseSemanaIso("2026-W00")).toThrow(/1\.\.53/)
    expect(() => parseSemanaIso("2026-W54")).toThrow(/1\.\.53/)
    // round-trip: 2025 tem 52 semanas; 2026 tem 53
    expect(() => janelaDaSemanaIso("2025-W53")).toThrow(/inexistente/)
    expect(() => janelaDaSemanaIso("2026-W53")).not.toThrow()
  })

  it("janelaDaSemanaDe compõe data → janela (somas de gasto da semana)", () => {
    const j = janelaDaSemanaDe(new Date("2026-12-05T06:58:00Z"))
    expect(j.semanaIso).toBe("2026-W49")
    expect(j.inicio.toISOString()).toBe("2026-11-30T00:00:00.000Z")
  })
})
