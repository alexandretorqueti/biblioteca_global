// @vitest-environment node
/**
 * Unit tests do helper canônico de colunas de data/hora (tarefa 1241 —
 * `TypeError: iso.split is not a function`).
 *
 * Cobrem as três representações de cada coluna: string (ISO com "T", formato
 * MySQL com espaço), `Date` cru do mysql2 (incluindo `toString()`), e
 * null/undefined/valor inválido — que NUNCA podem lançar (o TypeError do
 * incidente era exatamente um `.split` em valor não-string).
 *
 * A suíte raiz roda com TZ=UTC (vitest.config.ts) — as `Date` locais dos
 * testes são, portanto, UTC.
 */
import { describe, expect, it } from "vitest"
import {
  parseColunaData,
  parseColunaHora,
  parseColunaDatetime,
  formatarDataMysql,
  formatarHoraMysql,
} from "../datetime-colunas"

describe("parseColunaData", () => {
  it('"YYYY-MM-DD" → Date à meia-noite local', () => {
    const d = parseColunaData("2026-12-09")
    expect(d).toBeInstanceOf(Date)
    expect(d!.getFullYear()).toBe(2026)
    expect(d!.getMonth()).toBe(11)
    expect(d!.getDate()).toBe(9)
    expect(d!.getHours()).toBe(0)
    expect(d!.getMinutes()).toBe(0)
    expect(d!.getSeconds()).toBe(0)
  })

  it('"YYYY-MM-DD HH:MM:SS" (MySQL) → meia-noite local (descarta hora)', () => {
    const d = parseColunaData("2026-12-09 14:30:45")
    expect(d).not.toBeNull()
    expect(formatarDataMysql(d!)).toBe("2026-12-09")
  })

  it('ISO com "T" → meia-noite local', () => {
    const d = parseColunaData("2026-12-09T08:00:00")
    expect(d).not.toBeNull()
    expect(formatarDataMysql(d!)).toBe("2026-12-09")
  })

  it("Date cru do mysql2 → componentes getFullYear/getMonth/getDate (meia-noite)", () => {
    // mysql2 devolve Date local; o parse usa os componentes locais.
    const cru = new Date(2026, 11, 9, 15, 45, 30)
    const d = parseColunaData(cru)
    expect(d).not.toBeNull()
    expect(d!.getFullYear()).toBe(2026)
    expect(d!.getMonth()).toBe(11)
    expect(d!.getDate()).toBe(9)
    expect(d!.getHours()).toBe(0)
  })

  it("toString de Date é string — não lança, preserva a data via parse numérico", () => {
    // Caso do incidente: String(Date) → "Tue Dec 09 2026 ..." — não pode
    // explodir; parseColunaData não é o parser de datetime (esse é o
    // parseColunaDatetime), mas não pode lançar TypeError.
    const s = new Date(2026, 11, 9).toString()
    expect(() => parseColunaData(s)).not.toThrow()
  })

  it("null → null", () => {
    expect(parseColunaData(null)).toBeNull()
  })

  it("undefined → null", () => {
    expect(parseColunaData(undefined)).toBeNull()
  })

  it("string vazia → null", () => {
    expect(parseColunaData("")).toBeNull()
  })

  it("string inválida → null (nunca lança)", () => {
    expect(parseColunaData("não-é-data")).toBeNull()
    // "2026-99-99" não é rejeitado pelo JS (Date(2026,98,98) faz roll-over)
    // — comportamento do construtor local; o importante é não lançar.
    expect(() => parseColunaData("2026-99-99")).not.toThrow()
  })

  it("Date inválida (Invalid Date) → null", () => {
    expect(parseColunaData(new Date(NaN))).toBeNull()
  })
})

describe("parseColunaHora", () => {
  it('"HH:MM:SS" → componentes', () => {
    expect(parseColunaHora("14:30:45")).toEqual({ h: 14, m: 30, s: 45 })
  })

  it('"HH:MM" → segundos 0', () => {
    expect(parseColunaHora("09:05")).toEqual({ h: 9, m: 5, s: 0 })
  })

  it("Date → horas locais do Date", () => {
    const d = new Date(2026, 11, 9, 14, 30, 45)
    expect(parseColunaHora(d)).toEqual({ h: 14, m: 30, s: 45 })
  })

  it("null → {0,0,0}", () => {
    expect(parseColunaHora(null)).toEqual({ h: 0, m: 0, s: 0 })
  })

  it("undefined → {0,0,0}", () => {
    expect(parseColunaHora(undefined)).toEqual({ h: 0, m: 0, s: 0 })
  })

  it("string vazia → {0,0,0}", () => {
    expect(parseColunaHora("")).toEqual({ h: 0, m: 0, s: 0 })
  })

  it("string inválida → {0,0,0} (nunca lança)", () => {
    expect(parseColunaHora("xyz")).toEqual({ h: 0, m: 0, s: 0 })
    expect(parseColunaHora("12:ab:cd")).toEqual({ h: 12, m: 0, s: 0 })
  })

  it("Date inválida → {0,0,0}", () => {
    expect(parseColunaHora(new Date(NaN))).toEqual({ h: 0, m: 0, s: 0 })
  })
})

describe("parseColunaDatetime", () => {
  it('"YYYY-MM-DD HH:MM:SS" → Date local completo', () => {
    const d = parseColunaDatetime("2026-12-09 14:30:45")
    expect(d).not.toBeNull()
    expect(formatarDataMysql(d!)).toBe("2026-12-09")
    expect(formatarHoraMysql(d!)).toBe("14:30:45")
  })

  it('ISO com "T" → Date local completo', () => {
    const d = parseColunaDatetime("2026-12-09T08:15:30")
    expect(d).not.toBeNull()
    expect(formatarDataMysql(d!)).toBe("2026-12-09")
    expect(formatarHoraMysql(d!)).toBe("08:15:30")
  })

  it("toString de Date (caso do degradação silenciosa) → parse tolerante", () => {
    const cru = new Date(2026, 11, 9, 14, 30, 45)
    // Antes: String(Date) → "Wed Dec 09 2026 14:30:45 GMT+0000 ..." que
    // degradava silenciosamente. O helper reconhece o formato toString
    // (regex dedicada) e reconstrói o instante exato.
    const s = cru.toString()
    const reconstruida = parseColunaDatetime(s)
    expect(reconstruida).not.toBeNull()
    expect(reconstruida!.getTime()).toBe(cru.getTime())
    // E o Date cru sempre round-trip:
    expect(parseColunaDatetime(cru)!.getTime()).toBe(cru.getTime())
  })

  it("Date cru → mesmo instante", () => {
    const cru = new Date(2026, 11, 9, 14, 30, 45)
    expect(parseColunaDatetime(cru)!.getTime()).toBe(cru.getTime())
  })

  it("null → null", () => {
    expect(parseColunaDatetime(null)).toBeNull()
  })

  it("undefined → null", () => {
    expect(parseColunaDatetime(undefined)).toBeNull()
  })

  it("string inválida → null (nunca lança)", () => {
    expect(parseColunaDatetime("lixo")).toBeNull()
  })

  it("Date inválida → null", () => {
    expect(parseColunaDatetime(new Date(NaN))).toBeNull()
  })
})

describe("formatarDataMysql / formatarHoraMysql (ida — normalização)", () => {
  it("Date → 'YYYY-MM-DD' local", () => {
    expect(formatarDataMysql(new Date(2026, 11, 9))).toBe("2026-12-09")
    expect(formatarDataMysql(new Date(2026, 0, 1))).toBe("2026-01-01")
  })

  it("Date → 'HH:MM:SS' local", () => {
    expect(formatarHoraMysql(new Date(2026, 11, 9, 14, 5, 3))).toBe("14:05:03")
    expect(formatarHoraMysql(new Date(2026, 11, 9, 0, 0, 0))).toBe("00:00:00")
  })

  it("round-trip data: formata → parse → formata = idempotente", () => {
    const d = new Date(2026, 11, 9, 23, 59, 59)
    const texto = formatarDataMysql(d)
    expect(formatarDataMysql(parseColunaData(texto)!)).toBe(texto)
  })

  it("round-trip datetime: formata → parse → formata = idempotente", () => {
    const d = new Date(2026, 11, 9, 14, 30, 45)
    const texto =
      formatarDataMysql(d) + " " + formatarHoraMysql(d)
    const volta = parseColunaDatetime(texto)
    expect(volta!.getTime()).toBe(d.getTime())
  })
})
