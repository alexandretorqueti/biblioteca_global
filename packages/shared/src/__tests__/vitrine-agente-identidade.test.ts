/**
 * Contrato «identidade pública do agente» (tarefa "Melhorias no chat do
 * atendente virtual", subtarefa 1). Fixa a forma de saída do backend para o
 * widget de chat: nome + foto ambos nulláveis e objeto `.strict()` — campo
 * novo no back não vaza para a UI sem decisão de contrato.
 */
import { describe, expect, it } from "vitest"
import { agenteIdentidadePublicaSchema } from "../index"

describe("agenteIdentidadePublicaSchema", () => {
  it("aceita identidade completa (nome + foto data URL)", () => {
    expect(
      agenteIdentidadePublicaSchema.safeParse({
        nome: "Isabela",
        fotoDataUrl: "data:image/webp;base64,U0dW",
      }).success,
    ).toBe(true)
  })

  it("aceita nulls (não configurado → UI usa padrão)", () => {
    expect(
      agenteIdentidadePublicaSchema.safeParse({
        nome: null,
        fotoDataUrl: null,
      }).success,
    ).toBe(true)
    expect(
      agenteIdentidadePublicaSchema.safeParse({
        nome: "Isabela",
        fotoDataUrl: null,
      }).success,
    ).toBe(true)
  })

  it("rejeita chaves extras (strict)", () => {
    expect(
      agenteIdentidadePublicaSchema.safeParse({
        nome: null,
        fotoDataUrl: null,
        pedidoId: 77,
      }).success,
    ).toBe(false)
  })

  it("rejeita tipos errados e campos ausentes", () => {
    expect(
      agenteIdentidadePublicaSchema.safeParse({
        nome: 12,
        fotoDataUrl: null,
      }).success,
    ).toBe(false)
    expect(
      agenteIdentidadePublicaSchema.safeParse({
        nome: null,
        fotoDataUrl: ["data:image/png;base64,AAAA"],
      }).success,
    ).toBe(false)
    expect(agenteIdentidadePublicaSchema.safeParse({ nome: null }).success).toBe(
      false,
    )
    expect(agenteIdentidadePublicaSchema.safeParse({}).success).toBe(false)
  })
})
