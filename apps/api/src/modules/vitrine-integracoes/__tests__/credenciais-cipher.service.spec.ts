// @vitest-environment node
/**
 * Unit tests do `CredenciaisCipherService` (macro #10, posição 9/11 —
 * subtarefa 1; REQ-F-024/REQ-NF-002).
 *
 * Sem Nest boot: serviço instanciado direto com EnvService fake. Cobre:
 * - cifra AES-256-GCM com marca `enc:v1:` e round-trip com a chave;
 * - IV novo por chamada (cifradas distintas do mesmo claro);
 * - idempotência: valor já cifrado pela MESMA chave não é dupla-cifrado;
 * - texto que FINGE a marca é tratada como claro (gravação sempre fica
 *   decryptável pela chave configurada);
 * - chave errada/formato inválido → erro limpo SEM material na mensagem;
 * - chave ausente/tamanho errado → erro nomeando a variável (RF-22);
 * - material sensível nunca aparece em mensagens.
 */
import { describe, expect, it } from "vitest"
import type { EnvService } from "../../../config/env.service"
import {
  CredenciaisCipherService,
  MARCA_CIPHER_V1,
  VITRINE_INTEGRACOES_ENCRYPTION_KEY_ENV,
} from "../credenciais-cipher.service"

/** Chaves de teste (32 bytes em hex) — nunca são segredos reais. */
const CHAVE_A = "a".repeat(64)
const CHAVE_B = "b".repeat(64)

function serviçoCom(key: string): CredenciaisCipherService {
  const env = { vitrineIntegracoesEncryptionKey: key } as unknown as EnvService
  return new CredenciaisCipherService(env)
}

describe("CredenciaisCipherService — cifra e round-trip", () => {
  const serviço = serviçoCom(CHAVE_A)
  const CLARO = "client-secret-🔒 multi-linha: com:dos-pontos"

  it("cifrado tem a marca + 3 segmentos base64 (iv:tag:ciphertext)", () => {
    const cifrado = serviço.cifrar(CLARO)
    expect(cifrado.startsWith(MARCA_CIPHER_V1)).toBe(true)
    const partes = cifrado.slice(MARCA_CIPHER_V1.length).split(":")
    expect(partes).toHaveLength(3)
    for (const parte of partes) expect(parte).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
  })

  it("decifrar(cifrar(x)) === x (inclusive unicode e dois-pontos)", () => {
    for (const claro of [CLARO, "x", "aes:v1:nao-sou-cifra"]) {
      expect(serviço.decifrar(serviço.cifrar(claro))).toBe(claro)
    }
  })

  it("valor vazio não é cifrável — erro claro (limpar a coluna é gravar null)", () => {
    expect(() => serviço.cifrar("")).toThrow(/Nada a cifrar/)
    expect(() => serviço.cifrarSeNecessario("")).toThrow(/Nada a cifrar/)
  })

  it("IV novo a cada cifra: duas saídas distintas decryptáveis para o mesmo claro", () => {
    const c1 = serviço.cifrar(CLARO)
    const c2 = serviço.cifrar(CLARO)
    expect(c1).not.toBe(c2)
    expect(serviço.decifrar(c1)).toBe(CLARO)
    expect(serviço.decifrar(c2)).toBe(CLARO)
  })

  it("cifrarSeNecessario é idempotente para ciphertext da mesma chave", () => {
    const umaVez = serviço.cifrarSeNecessario(CLARO)
    const duasVezes = serviço.cifrarSeNecessario(umaVez)
    expect(duasVezes).toBe(umaVez)
    expect(serviço.decifrar(duasVezes)).toBe(CLARO)
  })

  it("texto que finge a marca é tratado como claro (gravação fica decryptável)", () => {
    const fingido = `${MARCA_CIPHER_V1}Znp6:Znp6:Znp6` // forma válida, decrypt impossível
    expect(serviço.pareceCifrado(fingido)).toBe(true)
    const gravado = serviço.cifrarSeNecessario(fingido)
    expect(gravado).not.toBe(fingido)
    expect(serviço.decifrar(gravado)).toBe(fingido)
  })

  it("texto claro sem marca nunca passa direto", () => {
    const gravado = serviço.cifrarSeNecessario("AES:TOP-SECRET")
    expect(gravado.startsWith(MARCA_CIPHER_V1)).toBe(true)
    expect(gravado).not.toContain("TOP-SECRET")
  })
})

describe("CredenciaisCipherService — falhas limpas, sem material", () => {
  const A = serviçoCom(CHAVE_A)
  const B = serviçoCom(CHAVE_B)
  const CLARO = "segredo-que-nao-pode-aparecer"

  it("pareceCifrado rejeita valores sem marca ou com estrutura errada", () => {
    expect(A.pareceCifrado("")).toBe(false)
    expect(A.pareceCifrado("AES:x:y")).toBe(false)
    expect(A.pareceCifrado(`${MARCA_CIPHER_V1}a:b`)).toBe(false)
    expect(A.pareceCifrado(`${MARCA_CIPHER_V1}a:b:c:`)).toBe(false)
    expect(A.pareceCifrado(`${MARCA_CIPHER_V1}a:b::`)).toBe(false)
    expect(A.pareceCifrado(`${MARCA_CIPHER_V1}a:b:??`)).toBe(false)
  })

  it("decifrar com chave errada falha limpo sem vazar material", () => {
    const cifrado = A.cifrar(CLARO)
    let erro: unknown
    try {
      B.decifrar(cifrado)
      expect.unreachable("decifrar deveria falhar com outra chave")
    } catch (e) {
      erro = e
    }
    const mensagem = String((erro as Error).message)
    expect(mensagem).toMatch(/Credencial inválida/)
    expect(mensagem).not.toContain(CLARO)
    expect(mensagem).not.toContain(cifrado)
    expect(mensagem).not.toContain(CHAVE_B)
  })

  it("decifrar de valor fora do formato falha limpo", () => {
    expect(() => A.decifrar("texto-qualquer")).toThrow(/Credencial inválida/)
    expect(() => A.decifrar(`${MARCA_CIPHER_V1}nao-base64!!!:b:c`)).toThrow(/Credencial inválida/)
  })

  it("chave ausente → erro nomeando a variável de ambiente (RF-22)", () => {
    const semChave = serviçoCom("")
    expect(() => semChave.cifrar("x")).toThrow(
      new RegExp(`Variável de ambiente ausente: ${VITRINE_INTEGRACOES_ENCRYPTION_KEY_ENV}`),
    )
  })

  it("chave com tamanho errado → erro claro sem eco da chave", () => {
    const chaveCurta = "abc123"
    const serviço = serviçoCom(chaveCurta)
    let erro: unknown
    try {
      serviço.cifrar("x")
      expect.unreachable("cifrar deveria falhar")
    } catch (e) {
      erro = e
    }
    expect(String((erro as Error).message)).toMatch(/32 bytes/)
    expect(String((erro as Error).message)).not.toContain(chaveCurta)
  })

  it("cifrarSeNecessario nunca devolve o claro como chegou", () => {
    const saida = A.cifrarSeNecessario(CLARO)
    expect(saida).not.toBe(CLARO)
    expect(saida).not.toContain(CLARO)
  })
})
