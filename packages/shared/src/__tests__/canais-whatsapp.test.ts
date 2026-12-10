// @vitest-environment node
/**
 * Testes do contrato de política do WhatsApp para o BFF/gateway
 * (`whatsappPoliticaRequestSchema` — POST /api/whatsapp/policy,
 * endurecimento). Cobre strictness (accountId + bloqueados[] + alcance;
 * campos extras rejeitados), o formato E.164, o limite espelhado da
 * whitelist e o espelho do enum de alcance da vitrine.
 */
import { describe, expect, it } from "vitest"
import { whatsappPoliticaRequestSchema } from "../canais-whatsapp"
import {
  VITRINE_WHATSAPP_BLACKLIST_MAX,
  VITRINE_WHATSAPP_WHITELIST_MAX,
} from "../vitrine-whatsapp"

describe("whatsappPoliticaRequestSchema — contrato do BFF (POST /api/whatsapp/policy)", () => {
  it("aceita accountId + bloqueados E.164 + alcance 'lista_negra'", () => {
    const parse = whatsappPoliticaRequestSchema.safeParse({
      accountId: "wa-123",
      bloqueados: ["+5511999998888", "+5521988887777"],
      alcance: "lista_negra",
    })
    expect(parse.success).toBe(true)
  })

  it("aceita os 3 alcances do enum da vitrine (espelho aditivo)", () => {
    for (const alcance of ["todos", "whitelist", "lista_negra"] as const) {
      expect(
        whatsappPoliticaRequestSchema.safeParse({
          accountId: "wa-123",
          bloqueados: [],
          alcance,
        }).success,
      ).toBe(true)
    }
  })

  it("rejeita alcance fora do enum", () => {
    expect(
      whatsappPoliticaRequestSchema.safeParse({
        accountId: "wa-123",
        bloqueados: [],
        alcance: "blacklist",
      }).success,
    ).toBe(false)
  })

  it("exige os 3 campos (ausência → rejeita)", () => {
    expect(
      whatsappPoliticaRequestSchema.safeParse({ accountId: "wa-123", alcance: "todos" }).success,
    ).toBe(false)
    expect(
      whatsappPoliticaRequestSchema.safeParse({ bloqueados: [], alcance: "todos" }).success,
    ).toBe(false)
    expect(
      whatsappPoliticaRequestSchema.safeParse({ accountId: "wa-123", bloqueados: [] }).success,
    ).toBe(false)
  })

  it("rejeita campos extras (strict — nada de id interno/credencial)", () => {
    expect(
      whatsappPoliticaRequestSchema.safeParse({
        accountId: "wa-123",
        bloqueados: [],
        alcance: "todos",
        agentId: 7,
      }).success,
    ).toBe(false)
    expect(
      whatsappPoliticaRequestSchema.safeParse({
        accountId: "wa-123",
        bloqueados: [],
        alcance: "todos",
        token: "***",
      }).success,
    ).toBe(false)
  })

  it("rejeita números fora do E.164 nomeando o formato", () => {
    const parse = whatsappPoliticaRequestSchema.safeParse({
      accountId: "wa-123",
      bloqueados: ["5511999998888"],
      alcance: "lista_negra",
    })
    expect(parse.success).toBe(false)
    expect(parse.error?.issues[0]?.message).toMatch(/E\.164/)
  })

  it("respeita o limite espelhado da whitelist (BLACKLIST_MAX)", () => {
    const acima = Array.from(
      { length: VITRINE_WHATSAPP_BLACKLIST_MAX + 1 },
      (_, i) => `+5511${String(90000000 + i)}`,
    )
    const parse = whatsappPoliticaRequestSchema.safeParse({
      accountId: "wa-123",
      bloqueados: acima,
      alcance: "lista_negra",
    })
    expect(parse.success).toBe(false)
    expect(parse.error?.issues[0]?.message).toMatch(/máximo/)
    // Espelhado: o limite da lista negra é o mesmo da whitelist.
    expect(VITRINE_WHATSAPP_BLACKLIST_MAX).toBe(VITRINE_WHATSAPP_WHITELIST_MAX)
  })

  it("accountId fora do formato (vazio/longo demais) é rejeitado", () => {
    expect(
      whatsappPoliticaRequestSchema.safeParse({
        accountId: "",
        bloqueados: [],
        alcance: "todos",
      }).success,
    ).toBe(false)
  })
})
