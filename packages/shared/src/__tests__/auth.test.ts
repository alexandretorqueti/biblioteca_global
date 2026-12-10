import { describe, expect, it } from "vitest"
import {
  mascararCpf,
  perfilAtualizacaoRequestSchema,
  resetPasswordRequestSchema,
} from "../auth"

describe("contrato self-service «Meus Dados» (PATCH /auth/perfil)", () => {
  it("aceita payload parcial com nome, telefone e e-mail", () => {
    expect(
      perfilAtualizacaoRequestSchema.parse({
        nome: "Maria da Silva",
        telefone: "(11) 99999-8888",
        email: "maria@exemplo.com",
      }),
    ).toEqual({
      nome: "Maria da Silva",
      telefone: "(11) 99999-8888",
      email: "maria@exemplo.com",
    })
    expect(perfilAtualizacaoRequestSchema.parse({ nome: "Maria" })).toEqual({
      nome: "Maria",
    })
  })

  it("aceita objeto vazio (PATCH no-op)", () => {
    expect(perfilAtualizacaoRequestSchema.parse({})).toEqual({})
  })

  it("rejeita campos fora do DTO — strict (senha/cpf/ativo/perfil/id)", () => {
    expect(() =>
      perfilAtualizacaoRequestSchema.parse({ senha: "qualquer" }),
    ).toThrow()
    expect(() =>
      perfilAtualizacaoRequestSchema.parse({ cpf: "123.456.789-00" }),
    ).toThrow()
    expect(() =>
      perfilAtualizacaoRequestSchema.parse({ ativo: false }),
    ).toThrow()
    expect(() =>
      perfilAtualizacaoRequestSchema.parse({ perfil: "admin" }),
    ).toThrow()
    expect(() => perfilAtualizacaoRequestSchema.parse({ id: 99 })).toThrow()
    expect(() =>
      perfilAtualizacaoRequestSchema.parse({
        nome: "Ok",
        username: "invasor",
      }),
    ).toThrow()
  })

  it("rejeita valores impossíveis de representar no cadastro", () => {
    expect(() => perfilAtualizacaoRequestSchema.parse({ email: "nao-e-email" })).toThrow()
    expect(() => perfilAtualizacaoRequestSchema.parse({ nome: "" })).toThrow()
    expect(() => perfilAtualizacaoRequestSchema.parse({ nome: "   " })).toThrow()
    expect(() => perfilAtualizacaoRequestSchema.parse({ nome: "n".repeat(151) })).toThrow()
    expect(() =>
      perfilAtualizacaoRequestSchema.parse({ telefone: "t".repeat(31) }),
    ).toThrow()
    expect(() => perfilAtualizacaoRequestSchema.parse({ nome: null })).toThrow()
    expect(() => perfilAtualizacaoRequestSchema.parse({ email: null })).toThrow()
  })

  it("apara espaços dos valores aceitos", () => {
    expect(
      perfilAtualizacaoRequestSchema.parse({ nome: "  Maria  " }).nome,
    ).toBe("Maria")
  })

  it("mascararCpf nunca devolve cpf em claro", () => {
    expect(mascararCpf("123.456.789-00")).toBe("***.***.***-**")
    expect(mascararCpf(null)).toBeNull()
  })
})

describe("contrato POST /auth/reset-password", () => {
  it("aceita codigo de 6 dígitos + novaSenha mínima (regras de set/change-password)", () => {
    expect(
      resetPasswordRequestSchema.parse({
        codigo: "123456",
        novaSenha: "nova-senha-123",
      }),
    ).toEqual({ codigo: "123456", novaSenha: "nova-senha-123" })
  })

  it("strict: rejeita e-mail/usuarioId no payload (destinatário vem do token)", () => {
    expect(() =>
      resetPasswordRequestSchema.parse({
        codigo: "123456",
        novaSenha: "nova-senha-123",
        email: "alvo@exemplo.com",
      }),
    ).toThrow()
    expect(() =>
      resetPasswordRequestSchema.parse({
        codigo: "123456",
        novaSenha: "nova-senha-123",
        usuarioId: 42,
      }),
    ).toThrow()
  })

  it("rejeita código fora de 6 caracteres e senha abaixo do mínimo já usado", () => {
    expect(() =>
      resetPasswordRequestSchema.parse({ codigo: "12345", novaSenha: "nova-senha-123" }),
    ).toThrow()
    expect(() =>
      resetPasswordRequestSchema.parse({ codigo: "1234567", novaSenha: "nova-senha-123" }),
    ).toThrow()
    expect(() =>
      resetPasswordRequestSchema.parse({ codigo: "123456", novaSenha: "1234567" }),
    ).toThrow()
    expect(() =>
      resetPasswordRequestSchema.parse({ novaSenha: "nova-senha-123" }),
    ).toThrow()
  })
})
