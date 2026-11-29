// @vitest-environment node
/**
 * Testes dos contratos públicos do WhatsApp da vitrine (macro #10, posição
 * 8/11 — subtarefa 1). REQ-F-018/019, REQ-I-004, REQ-D-009.
 *
 * Cobre a strictness dos schemas (chaves extras/ausentes), o espelho do
 * enum de `schema.ts`, o formato E.164 e a regra canônica
 * `validarAlcanceWhatsapp` — a mesma função consumida pelo endpoint público
 * e pela extensão de escopo do CRUD.
 */
import { describe, expect, it } from "vitest"
import {
  isE164,
  isVitrineTokenAcompanhamento,
  normalizarListaNumeros,
  validarAlcanceWhatsapp,
  vitrineWhatsappAlcanceRequestSchema,
  vitrineWhatsappAlcanceRespostaSchema,
  vitrineWhatsappPollRespostaSchema,
  vitrineWhatsappQrRespostaSchema,
  vitrineWhatsappStatusPareamentoSchema,
  VITRINE_WHATSAPP_WHITELIST_MAX,
} from "../vitrine-whatsapp"

const TOKEN_VALIDO = "a".repeat(64)
const EXPIRES = "2026-11-29T12:00:00.000-03:00"

describe("vitrine-whatsapp — enums espelho do schema.ts", () => {
  it("status_pareamento aceita exatamente os 4 estados", () => {
    expect(vitrineWhatsappStatusPareamentoSchema.options).toEqual([
      "pendente",
      "qr_gerado",
      "pareado",
      "expirado",
    ])
  })

  it("estados fora do enum são rejeitados", () => {
    expect(vitrineWhatsappStatusPareamentoSchema.safeParse("paireado").success).toBe(false)
    expect(vitrineWhatsappStatusPareamentoSchema.safeParse(null).success).toBe(false)
  })
})

describe("vitrine-whatsapp — request de alcance (strict + regras)", () => {
  it("todos sem lista é válido", () => {
    expect(vitrineWhatsappAlcanceRequestSchema.safeParse({ alcance: "todos" }).success).toBe(true)
    expect(
      vitrineWhatsappAlcanceRequestSchema.safeParse({ alcance: "todos", numerosPermitidos: [] }).success,
    ).toBe(true)
  })

  it("whitelist com lista E.164 não vazia é válido", () => {
    const parse = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "whitelist",
      numerosPermitidos: ["+5511999998888", "+5521988887777"],
    })
    expect(parse.success).toBe(true)
  })

  it("whitelist sem lista → 400 via issue custom", () => {
    const parse = vitrineWhatsappAlcanceRequestSchema.safeParse({ alcance: "whitelist" })
    expect(parse.success).toBe(false)
    expect(parse.error?.issues[0]?.message).toMatch(/whitelist exige/)
  })

  it("whitelist com lista vazia → rejeita", () => {
    expect(
      vitrineWhatsappAlcanceRequestSchema.safeParse({ alcance: "whitelist", numerosPermitidos: [] }).success,
    ).toBe(false)
  })

  it("número fora de E.164 → rejeita nomeando o formato", () => {
    const parse = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "whitelist",
      numerosPermitidos: ["5511999998888"],
    })
    expect(parse.success).toBe(false)
    expect(parse.error?.issues[0]?.message).toMatch(/E\.164/)
  })

  it("todos COM números → rejeita (estado ambíguo não persiste)", () => {
    const parse = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "todos",
      numerosPermitidos: ["+5511999998888"],
    })
    expect(parse.success).toBe(false)
    expect(parse.error?.issues[0]?.message).toMatch(/não usa numerosPermitidos/)
  })

  it("chaves extras/de fluxo são rejeitadas (strict)", () => {
    expect(
      vitrineWhatsappAlcanceRequestSchema.safeParse({
        alcance: "todos",
        statusPareamento: "pareado",
      }).success,
    ).toBe(false)
    expect(
      vitrineWhatsappAlcanceRequestSchema.safeParse({
        alcance: "todos",
        id: 7,
      }).success,
    ).toBe(false)
  })

  it("whitelist acima do máximo de números é rejeitada", () => {
    const numeros = Array.from(
      { length: VITRINE_WHATSAPP_WHITELIST_MAX + 1 },
      (_, i) => `+55119${String(10000000 + i)}`,
    )
    expect(
      vitrineWhatsappAlcanceRequestSchema.safeParse({ alcance: "whitelist", numerosPermitidos: numeros }).success,
    ).toBe(false)
  })
})

describe("vitrine-whatsapp — respostas (strict)", () => {
  it("QR: exige data URL + expiresAt ISO com offset; chave extra vaza 400 no parse", () => {
    expect(
      vitrineWhatsappQrRespostaSchema.safeParse({ qr: "data:image/png;base64,AAA", expiresAt: EXPIRES }).success,
    ).toBe(true)
    expect(
      vitrineWhatsappQrRespostaSchema.safeParse({ qr: "https://x/qr.png", expiresAt: EXPIRES }).success,
    ).toBe(false)
    expect(
      vitrineWhatsappQrRespostaSchema.safeParse({
        qr: "data:image/png;base64,AAA",
        expiresAt: EXPIRES,
        accountId: "vitrine-1",
      }).success,
    ).toBe(false)
  })

  it("poll: os 5 campos exatos; qr null é permitido; nada interno passa", () => {
    const base = {
      statusPareamento: "qr_gerado",
      qr: "data:image/png;base64,AAA",
      expiresAt: EXPIRES,
      alcance: "todos",
      numerosPermitidos: null,
    }
    expect(vitrineWhatsappPollRespostaSchema.safeParse(base).success).toBe(true)
    expect(vitrineWhatsappPollRespostaSchema.safeParse({ ...base, qr: null }).success).toBe(true)
    expect(vitrineWhatsappPollRespostaSchema.safeParse({ ...base, agenteId: 20 }).success).toBe(false)
    expect(vitrineWhatsappPollRespostaSchema.safeParse({ ...base, status: "pago" }).success).toBe(false)
  })

  it("alcance resposta: only alcance + numerosPermitidos", () => {
    expect(
      vitrineWhatsappAlcanceRespostaSchema.safeParse({ alcance: "whitelist", numerosPermitidos: ["+5511999998888"] }).success,
    ).toBe(true)
    expect(
      vitrineWhatsappAlcanceRespostaSchema.safeParse({ alcance: "whitelist", ultimoQrGeradoEm: "x" }).success,
    ).toBe(false)
  })
})

describe("vitrine-whatsapp — helpers canônicos", () => {
  it("isE164 aceita/rejeita o formato internacional", () => {
    expect(isE164("+5511999998888")).toBe(true)
    expect(isE164("+14155552671")).toBe(true)
    expect(isE164("5511999998888")).toBe(false)
    expect(isE164("+011999998888")).toBe(false)
    expect(isE164("+55 11 99999-8888")).toBe(false)
    expect(isE164(42)).toBe(false)
  })

  it("token reusa o formato hex-64 da vitrine", () => {
    expect(isVitrineTokenAcompanhamento(TOKEN_VALIDO)).toBe(true)
    expect(isVitrineTokenAcompanhamento("abc")).toBe(false)
    expect(isVitrineTokenAcompanhamento("A".repeat(64))).toBe(false)
    expect(isVitrineTokenAcompanhamento(undefined)).toBe(false)
  })

  it("validarAlcanceWhatsapp: vazio = OK; erros nomeiam a regra", () => {
    expect(validarAlcanceWhatsapp("todos", undefined)).toEqual([])
    expect(validarAlcanceWhatsapp("whitelist", ["+5511999998888"])).toEqual([])
    expect(validarAlcanceWhatsapp("whitelist", [])).toHaveLength(1)
    expect(validarAlcanceWhatsapp("whitelist", ["11999998888"])).toHaveLength(1)
    expect(validarAlcanceWhatsapp("whitelist", undefined)).toHaveLength(1)
    expect(validarAlcanceWhatsapp("todos", ["+5511999998888"])).toHaveLength(1)
    expect(validarAlcanceWhatsapp("qualquer", undefined)[0]).toMatch(/deve ser/)
  })

  it("validarAlcanceWhatsapp aceita a lista como string JSON (driver MySQL)", () => {
    expect(validarAlcanceWhatsapp("whitelist", '["+5511999998888"]')).toEqual([])
    expect(validarAlcanceWhatsapp("whitelist", '["11999998888"]')).toHaveLength(1)
  })

  it("normalizarListaNumeros: null/ausente→undefined, string JSON, filtro de não-strings", () => {
    expect(normalizarListaNumeros(null)).toBeUndefined()
    expect(normalizarListaNumeros(undefined)).toBeUndefined()
    expect(normalizarListaNumeros("")).toBeUndefined()
    expect(normalizarListaNumeros("lixo")).toBeUndefined()
    expect(normalizarListaNumeros('["+5511999998888"]')).toEqual(["+5511999998888"])
    expect(normalizarListaNumeros(["+5511999998888", 7])).toEqual(["+5511999998888"])
  })
})
