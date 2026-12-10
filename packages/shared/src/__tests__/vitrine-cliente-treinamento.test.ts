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
