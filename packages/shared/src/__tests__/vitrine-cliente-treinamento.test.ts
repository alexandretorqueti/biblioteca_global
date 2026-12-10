/**
 * Contratos «Treinamento» do cliente da vitrine (tarefa "Ambiente
 * Administrativo do Cliente", subtarefa 5).
 *
 * Fixa a forma exata da resposta das quatro rotas e o DTO strict do POST de
 * texto: enums fechados, item `.strict()` (campo novo no back NÃO vaza para
 * a UI sem decisão de contrato) e `pedidoId` impossível no request.
 */
import { describe, expect, it } from "vitest"
import {
  VITRINE_TEXTO_LIVRE_MAX_CHARS,
  vitrineClienteTreinamentoItemSchema,
  vitrineClienteTreinamentoRespostaSchema,
  vitrineClienteTreinamentoTextoRequestSchema,
  vitrineClienteIaSchema,
  vitrineFotoIaMimeSchema,
  VITRINE_FOTO_IA_MIMES,
  VITRINE_FOTO_IA_MAX_BYTES,
  VITRINE_FOTO_IA_DATA_URL_REGEX,
} from "../index"

const ITEM_VALIDO = {
  id: 12,
  pedidoId: 77,
  tipoConteudo: "txt",
  conteudo: "informação para a IA",
  nomeOriginal: "notas.txt",
  statusSync: "pendente",
  createdAt: "2026-12-10T12:00:00.000Z",
}

describe("vitrineClienteTreinamentoItemSchema", () => {
  it("aceita a forma projetada pelo serviço (subtarefa 4)", () => {
    expect(vitrineClienteTreinamentoItemSchema.safeParse(ITEM_VALIDO).success).toBe(true)
    expect(
      vitrineClienteTreinamentoItemSchema.safeParse({
        ...ITEM_VALIDO,
        tipoConteudo: "texto_livre",
        nomeOriginal: null,
        statusSync: "sincronizado",
      }).success,
    ).toBe(true)
  })

  it("rejeita enums fora do contrato e chaves extras (strict)", () => {
    expect(
      vitrineClienteTreinamentoItemSchema.safeParse({
        ...ITEM_VALIDO,
        statusSync: "processando",
      }).success,
    ).toBe(false)
    expect(
      vitrineClienteTreinamentoItemSchema.safeParse({
        ...ITEM_VALIDO,
        caminhoArmazenamento: "treinamento/x",
      }).success,
    ).toBe(false)
  })
})

describe("vitrineClienteTreinamentoRespostaSchema", () => {
  it("exige a lista `itens` e nada além dela", () => {
    expect(
      vitrineClienteTreinamentoRespostaSchema.safeParse({ itens: [ITEM_VALIDO] }).success,
    ).toBe(true)
    expect(vitrineClienteTreinamentoRespostaSchema.safeParse({ itens: [] }).success).toBe(true)
    expect(vitrineClienteTreinamentoRespostaSchema.safeParse({ itens: {} }).success).toBe(false)
    expect(
      vitrineClienteTreinamentoRespostaSchema.safeParse({
        itens: [ITEM_VALIDO],
        total: 1,
      }).success,
    ).toBe(false)
  })
})

describe("vitrineClienteTreinamentoTextoRequestSchema", () => {
  it("só `conteudo` sai: não vazio, limite do backend, sem pedidoId", () => {
    expect(
      vitrineClienteTreinamentoTextoRequestSchema.safeParse({ conteudo:  " texto " }).data,
    ).toEqual({ conteudo: "texto" })
    expect(
      vitrineClienteTreinamentoTextoRequestSchema.safeParse({ conteudo: "   " }).success,
    ).toBe(false)
    expect(
      vitrineClienteTreinamentoTextoRequestSchema.safeParse({
        conteudo: "x".repeat(VITRINE_TEXTO_LIVRE_MAX_CHARS + 1),
      }).success,
    ).toBe(false)
    expect(
      vitrineClienteTreinamentoTextoRequestSchema.safeParse({
        conteudo: "ok",
        pedidoId: 77,
      }).success,
    ).toBe(false)
  })
})

describe("vitrineClienteIaSchema", () => {
  it("aceita nome+foto, ambos nulláveis (não configurado)", () => {
    expect(
      vitrineClienteIaSchema.safeParse({
        nomeAgente: "Isabela",
        fotoDataUrl: "data:image/png;base64,aW1hZ2Vt==",
      }).success,
    ).toBe(true)
    expect(
      vitrineClienteIaSchema.safeParse({ nomeAgente: null, fotoDataUrl: null })
        .success,
    ).toBe(true)
  })

  it("rejeita chaves extras (strict) e tipos errados", () => {
    expect(
      vitrineClienteIaSchema.safeParse({
        nomeAgente: null,
        fotoDataUrl: null,
        pedidoId: 77,
      }).success,
    ).toBe(false)
    expect(
      vitrineClienteIaSchema.safeParse({ nomeAgente: 12, fotoDataUrl: null })
        .success,
    ).toBe(false)
    expect(
      vitrineClienteIaSchema.safeParse({ nomeAgente: null }).success,
    ).toBe(false)
  })
})

describe("validadores de foto da IA", () => {
  it("MIME final: somente png/jpeg/webp (enum e lista batem)", () => {
    for (const mime of ["image/png", "image/jpeg", "image/webp"]) {
      expect(vitrineFotoIaMimeSchema.safeParse(mime).success).toBe(true)
    }
    for (const mime of ["image/gif", "image/svg+xml", "", "IMAGE/PNG"]) {
      expect(vitrineFotoIaMimeSchema.safeParse(mime).success).toBe(false)
    }
    expect([...VITRINE_FOTO_IA_MIMES]).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
    ])
  })

  it("teto de 2 MB pós-crop exposto como constante", () => {
    expect(VITRINE_FOTO_IA_MAX_BYTES).toBe(2 * 1024 * 1024)
  })

  it("regex de data URL: aceita base64 válido dos MIMEs permitidos", () => {
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test("data:image/png;base64,aWQ="))
      .toBe(true)
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test("data:image/jpeg;base64,/9j+AB=="))
      .toBe(true)
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test("data:image/webp;base64,AAAA"))
      .toBe(true)
  })

  it("regex de data URL: rejeita MIME fora, url comum, payload vazio/sujo", () => {
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test("data:image/gif;base64,AAAA"))
      .toBe(false)
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test("data:image/svg+xml;base64,AAAA"))
      .toBe(false)
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test("https://x/y.png")).toBe(false)
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test("data:image/png;base64,")).toBe(
      false,
    )
    expect(
      VITRINE_FOTO_IA_DATA_URL_REGEX.test("data:image/png;base64,AAAA ____"),
    ).toBe(false)
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test("data:image/png,AAAA")).toBe(
      false,
    )
  })
})
