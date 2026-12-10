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
  vitrineWhatsappAlcanceSchema,
  vitrineWhatsappPollRespostaSchema,
  vitrineWhatsappQrRespostaSchema,
  vitrineWhatsappStatusPareamentoSchema,
  VITRINE_WHATSAPP_BLACKLIST_MAX,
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

  it("alcance aceita exatamente 'todos' | 'whitelist' | 'lista_negra'", () => {
    expect(vitrineWhatsappAlcanceSchema.options).toEqual([
      "todos",
      "whitelist",
      "lista_negra",
    ])
  })

  it("estados fora do enum são rejeitados", () => {
    expect(vitrineWhatsappStatusPareamentoSchema.safeParse("paireado").success).toBe(false)
    expect(vitrineWhatsappStatusPareamentoSchema.safeParse(null).success).toBe(false)
    expect(vitrineWhatsappAlcanceSchema.safeParse("blacklist").success).toBe(false)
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

  it("lista_negra com lista E.164 não vazia é válido", () => {
    const parse = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "lista_negra",
      numerosBloqueados: ["+5511999998888", "+5521988887777"],
    })
    expect(parse.success).toBe(true)
  })

  it("lista_negra sem lista → issue custom nomeando a regra", () => {
    const parse = vitrineWhatsappAlcanceRequestSchema.safeParse({ alcance: "lista_negra" })
    expect(parse.success).toBe(false)
    expect(parse.error?.issues[0]?.message).toMatch(/lista_negra exige numerosBloqueados/)
  })

  it("lista_negra com lista vazia → rejeita", () => {
    expect(
      vitrineWhatsappAlcanceRequestSchema.safeParse({ alcance: "lista_negra", numerosBloqueados: [] }).success,
    ).toBe(false)
  })

  it("lista_negra com número fora de E.164 → rejeita nomeando o formato", () => {
    const parse = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "lista_negra",
      numerosBloqueados: ["5511999998888"],
    })
    expect(parse.success).toBe(false)
    expect(parse.error?.issues[0]?.message).toMatch(/E\.164/)
  })

  it("lista_negra acima do máximo é rejeitada", () => {
    const numeros = Array.from(
      { length: VITRINE_WHATSAPP_BLACKLIST_MAX + 1 },
      (_, i) => `+5511${String(90000000 + i)}`,
    )
    expect(
      vitrineWhatsappAlcanceRequestSchema.safeParse({ alcance: "lista_negra", numerosBloqueados: numeros }).success,
    ).toBe(false)
  })

  it("lista_negra NÃO aceita numerosPermitidos (e whitelist não aceita numerosBloqueados)", () => {
    const negada1 = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "lista_negra",
      numerosBloqueados: ["+5511999998888"],
      numerosPermitidos: ["+5521988887777"],
    })
    expect(negada1.success).toBe(false)
    expect(negada1.error?.issues[0]?.message).toMatch(/não usa numerosPermitidos/)
    const negada2 = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "whitelist",
      numerosPermitidos: ["+5511999998888"],
      numerosBloqueados: ["+5521988887777"],
    })
    expect(negada2.success).toBe(false)
    expect(negada2.error?.issues[0]?.message).toMatch(/não usa numerosBloqueados/)
  })

  it("todos COM qualquer lista (permitida ou bloqueada) → rejeita", () => {
    const parse1 = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "todos",
      numerosBloqueados: ["+5511999998888"],
    })
    expect(parse1.success).toBe(false)
    expect(parse1.error?.issues[0]?.message).toMatch(/não usa numerosBloqueados/)
    const parse2 = vitrineWhatsappAlcanceRequestSchema.safeParse({
      alcance: "todos",
      numerosPermitidos: [],
      numerosBloqueados: [],
    })
    expect(parse2.success).toBe(true) // listas vazias são equivalentes a ausentes
  })

  it("lista_negra também barrada pela strictness (chaves extras)", () => {
    expect(
      vitrineWhatsappAlcanceRequestSchema.safeParse({
        alcance: "lista_negra",
        numerosBloqueados: ["+5511999998888"],
        id: 3,
      }).success,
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

  it("poll: os 6 campos exatos; qr null é permitido; nada interno passa", () => {
    const base = {
      statusPareamento: "qr_gerado",
      qr: "data:image/png;base64,AAA",
      expiresAt: EXPIRES,
      alcance: "todos",
      numerosPermitidos: null,
      numerosBloqueados: null,
    }
    expect(vitrineWhatsappPollRespostaSchema.safeParse(base).success).toBe(true)
    expect(vitrineWhatsappPollRespostaSchema.safeParse({ ...base, qr: null }).success).toBe(true)
    expect(vitrineWhatsappPollRespostaSchema.safeParse({ ...base, agenteId: 20 }).success).toBe(false)
    expect(vitrineWhatsappPollRespostaSchema.safeParse({ ...base, status: "pago" }).success).toBe(false)
  })

  it("poll/alcance resposta: formato antigo (sem numerosBloqueados) continua válido — campo é aditivo", () => {
    const legado = {
      statusPareamento: "qr_gerado",
      qr: "data:image/png;base64,AAA",
      expiresAt: EXPIRES,
      alcance: "todos",
      numerosPermitidos: null,
    }
    expect(vitrineWhatsappPollRespostaSchema.safeParse(legado).success).toBe(true)
    expect(
      vitrineWhatsappPollRespostaSchema.safeParse({ ...legado, numerosBloqueados: ["+5511999998888"] }).success,
    ).toBe(true)
    expect(
      vitrineWhatsappAlcanceRespostaSchema.safeParse({ alcance: "whitelist", numerosPermitidos: ["+5511999998888"] }).success,
    ).toBe(true)
  })

  it("alcance resposta: only alcance + numerosPermitidos + numerosBloqueados", () => {
    expect(
      vitrineWhatsappAlcanceRespostaSchema.safeParse({ alcance: "whitelist", numerosPermitidos: ["+5511999998888"], numerosBloqueados: null }).success,
    ).toBe(true)
    expect(
      vitrineWhatsappAlcanceRespostaSchema.safeParse({ alcance: "lista_negra", numerosPermitidos: null, numerosBloqueados: ["+5511999998888"] }).success,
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

  it("validarAlcanceWhatsapp: lista_negra exige E.164 não vazio, dedup e limite", () => {
    expect(validarAlcanceWhatsapp("lista_negra", undefined)).toHaveLength(1)
    expect(validarAlcanceWhatsapp("lista_negra", [])).toHaveLength(1)
    expect(validarAlcanceWhatsapp("lista_negra", undefined, ["+5511999998888"])).toEqual([])
    expect(validarAlcanceWhatsapp("lista_negra", undefined, ["11999998888"])).toHaveLength(1)
    // Lista duplicada não é problema de validação (dedup é papel do compositor/normalizador).
    expect(
      validarAlcanceWhatsapp("lista_negra", undefined, ["+5511999998888", "+5511999998888"]),
    ).toEqual([])
    const acima = Array.from(
      { length: VITRINE_WHATSAPP_BLACKLIST_MAX + 1 },
      (_, i) => `+5511${String(90000000 + i)}`,
    )
    expect(validarAlcanceWhatsapp("lista_negra", undefined, acima)).toHaveLength(1)
  })

  it("validarAlcanceWhatsapp: 'todos' rejeita QUALQUER lista; modos não aceitam a lista do outro", () => {
    expect(validarAlcanceWhatsapp("todos", undefined, ["+5511999998888"])).toHaveLength(1)
    expect(validarAlcanceWhatsapp("todos", ["+5511999998888"], ["+5521988887777"])).toHaveLength(2)
    // whitelist com bloqueados / lista_negra com permitidos → problema
    expect(
      validarAlcanceWhatsapp("whitelist", ["+5511999998888"], ["+5521988887777"]),
    ).toHaveLength(1)
    expect(
      validarAlcanceWhatsapp("lista_negra", ["+5511999998888"], ["+5521988887777"]),
    ).toHaveLength(1)
  })

  it("validarAlcanceWhatsapp aceita as listas como string JSON (driver MySQL)", () => {
    expect(validarAlcanceWhatsapp("lista_negra", undefined, '["+5511999998888"]')).toEqual([])
    expect(validarAlcanceWhatsapp("lista_negra", undefined, '["11999998888"]')).toHaveLength(1)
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
