/**
 * Regressão do parser compartilhado de `orderBy` (task-p2-1437).
 * Pina a gramática canônica e as mensagens 400 exatas usadas pelo CRUD genérico.
 */
import { BadRequestException } from "@nestjs/common"
import { describe, expect, it } from "vitest"

import { parsearItemOrderBy, parsearOrderBy } from "../order-by.parser"

describe("parsearItemOrderBy — tolerância a campo simples (novo)", () => {
  it('"id" vira id:asc', () => {
    expect(parsearItemOrderBy("id")).toEqual({ campo: "id", direction: "asc" })
  })

  it('campo com espaços é trimado antes de virar asc (" titulo ")', () => {
    expect(parsearItemOrderBy(" titulo ")).toEqual({ campo: "titulo", direction: "asc" })
  })

  it('item vazio após trim mantém mensagem antiga (`orderBy inválido: ""`)', () => {
    // Antes da mudança um item vazio caía em partes.length < 2 → mesma mensagem.
    expect(() => parsearItemOrderBy("")).toThrowError(BadRequestException)
    try {
      parsearItemOrderBy("")
    } catch (e) {
      expect((e as Error).message).toBe("orderBy inválido: ")
    }
  })

  it('":asc" (só direção) continua `campo vazio em ":asc"`', () => {
    try {
      parsearItemOrderBy(":asc")
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException)
      expect((e as Error).message).toBe('orderBy inválido: campo vazio em ":asc"')
    }
  })

  it('"a:b:c:d" (>3 partes) continua `orderBy inválido: a:b:c:d`', () => {
    try {
      parsearItemOrderBy("a:b:c:d")
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException)
      expect((e as Error).message).toBe("orderBy inválido: a:b:c:d")
    }
  })

  it('"criado_em:sobre" mantém mensagem de direction com a parte BRUTA recebida', () => {
    try {
      parsearItemOrderBy("criado_em:Sobre") // maiúsculas → mensagem reproduz o bruto, não o lowercased
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException)
      expect((e as Error).message).toBe("direction inválida: Sobre (use asc ou desc)")
    }
  })

  it('direção é case-insensitive ("DESC"/"Asc") como antes', () => {
    expect(parsearItemOrderBy("id:DESC")).toEqual({ campo: "id", direction: "desc" })
    expect(parsearItemOrderBy("id:Asc")).toEqual({ campo: "id", direction: "asc" })
  })

  it('valuesLast numérico e string preservam conversão antiga ("tipo:desc:video|123")', () => {
    expect(parsearItemOrderBy("tipo:desc:video|123")).toEqual({
      campo: "tipo",
      direction: "desc",
      valuesLast: ["video", 123],
    })
  })

  it('"campo::v1" (parte central vazia) mantém `direction inválida:` com parte vazia', () => {
    try {
      parsearItemOrderBy("campo::v1")
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException)
      expect((e as Error).message).toBe("direction inválida:  (use asc ou desc)")
    }
  })
})

describe("parsearOrderBy — múltiplos campos separados por vírgula", () => {
  it('"criado_em,id,tipo:desc:v1|v2" mistura os formatos sem alterar a ordem', () => {
    expect(parsearOrderBy("criado_em,id,tipo:desc:v1|v2")).toEqual([
      { campo: "criado_em", direction: "asc" }, // simples → asc (novo comportamento tolerante)
      { campo: "id", direction: "asc" }, // simples → asc (novo comportamento tolerante)
      { campo: "tipo", direction: "desc", valuesLast: ["v1", "v2"] },
    ])
  })

  it('gramática antiga completa segue idêntica ("campo:asc,campo:desc")', () => {
    expect(parsearOrderBy("titulo:asc,preco:desc")).toEqual([
      { campo: "titulo", direction: "asc" },
      { campo: "preco", direction: "desc" },
    ])
  })

  it('erro em qualquer item aborta o parse inteiro com a mensagem canônica', () => {
    try {
      // O PRIMEIRO item inválido aborta o parse inteiro, na ordem de envio:
      // `titulo:id` tem direção "id" → error message reproduzindo parte BRUTA recebida;
      // segundo campo (`bad:x`) nunca chega ao parser pois anterior já falhou.
      parsearOrderBy("titulo:id,bad:x")
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException)
      expect((e as Error).message).toBe("direction inválida: id (use asc ou desc)")
    }
  })

  it('"id,criado_em:sobre" propaga o erro do segundo item (primeiro já seria válido)', () => {
    try {
      parsearOrderBy("id,criado_em:sobre")
      expect.unreachable()
    } catch (e) {
      expect((e as Error).message).toBe("direction inválida: sobre (use asc ou desc)")
    }
  })
})
