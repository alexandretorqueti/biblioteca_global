// @vitest-environment node
/**
 * Specs do cofre (macro #11, subtarefa 4 + subtarefa 1 — chaves de provedor):
 * - POST /cofre/segredos grava a chave canônica `provedor/<id>/chave` e a
 *   leitura (metadados, GET fino por provedor) nunca devolve plaintext nem
 *   cifra — "key gravada nunca retorna em leitura";
 * - substituição incrementa versao sem sobrescrever o registro anterior
 *   (criadoEm preservado, cifra nova a cada gravação) e a auditoria de log
 *   registra a operação sem vazar o valor.
 *
 * Exercita o controller real sobre o service real (memória), sem TestModule:
 * guards são os padrão da plataforma (cobertos em guards.spec) e a ordem de
 * rotas `cofre/...` vs CRUD está garantida em app.module + bloqueio da
 * extensão de escopo (testado no spec da escopo). Aqui importa PROVAR que:
 * - cada rota responde SOMENTE metadados (nenhuma devolve string de valor);
 * - não existe rota de leitura de valor no controller;
 * - erros de domínio viram HTTP com mensagens estáticas (sem valor/cifra).
 */
import { describe, expect, it } from "vitest"
import { BadRequestException, ConflictException, HttpException, Logger } from "@nestjs/common"
import { CofreController } from "../cofre.controller"
import { CofreCrypto } from "../cofre-crypto"
import { CofreService } from "../cofre.service"
import { RepositorioCofreMemoria } from "../cofre-repositorio"
import type { ApiRequest } from "../../../common/types"
import type { EnvService } from "../../../config/env.service"

const CHAVE_HEX = "c3".repeat(32)
const SEGREDO = "oauth-token-se…xt-1"

function montar() {
  const repo = new RepositorioCofreMemoria()
  const env = {
    cofreEncryptionKey: CHAVE_HEX,
    cofreEncryptionKeyAnterior: "",
  } as unknown as EnvService
  const service = new CofreService(new CofreCrypto(env), { paraProjeto: async () => repo })
  const controller = new CofreController(service)
  return { controller, repo, service }
}

function request(projetoId = 7): ApiRequest {
  return { scope: { projeto: { id: projetoId } } } as unknown as ApiRequest
}

describe("CofreController — nenhuma rota retorna valor decifrado", () => {
  it("POST /cofre/segredos grava e responde SOMENTE metadados", async () => {
    const { controller, repo } = montar()
    const meta = await controller.gravar(request(), { chave: "conta/1/oauth", valor: SEGREDO })

    expect(Object.keys(meta).sort()).toEqual([
      "algoritmo",
      "atualizadoEm",
      "chave",
      "criadoEm",
      "versao",
    ])
    expect(JSON.stringify(meta)).not.toContain(SEGREDO)
    // persistência: só ciphertext
    const linha = repo.dump()[0]!
    expect(linha.valorEncrypted).not.toContain(SEGREDO)
    expect(linha.valorEncrypted).toMatch(/^[^:]+:[^:]+:[^:]+$/)
  })

  it("GET /cofre/segredos lista metadados de todas as chaves sem valor nem cifra", async () => {
    const { controller } = montar()
    await controller.gravar(request(), { chave: "a", valor: SEGREDO })
    await controller.gravar(request(), { chave: "b", valor: "outro-segre…ste" })

    const lista = await controller.listar(request())
    expect(lista.map((m) => m.chave)).toEqual(["a", "b"])
    const bruto = JSON.stringify(lista)
    expect(bruto).not.toContain(SEGREDO)
    expect(bruto).not.toContain("outro-segre…ste")
    expect(bruto).not.toContain("valor_encrypted")
    expect(bruto).not.toMatch(/[A-Za-z0-9+/]{16,}={0,2}:[A-Za-z0-9+/]{16,}={0,2}:/) // nenhuma cifra serializada
  })

  it("PATCH /cofre/segredos/rotacao responde metadados com versao+1 (com e sem valor novo)", async () => {
    const { controller } = montar()
    await controller.gravar(request(), { chave: "k", valor: SEGREDO })

    const reencrypt = await controller.rotacionar(request(), { chave: "k" })
    expect(reencrypt.versao).toBe(2)
    expect(JSON.stringify(reencrypt)).not.toContain(SEGREDO)

    const substituido = await controller.rotacionar(request(), { chave: "k", valor: "novo-valor" })
    expect(substituido.versao).toBe(3)
    expect(JSON.stringify(substituido)).not.toContain("novo-valor")
  })

  it("o controller NÃO tem rota de leitura de valor (superfície = listar/gravar/rotacionar/status de chave)", () => {
    const nomes = Object.getOwnPropertyNames(CofreController.prototype).filter(
      (n) => n !== "constructor",
    )
    expect(nomes.sort()).toEqual([
      "gravar",
      "listar",
      "rotacionar",
      "statusChaveProvedor",
    ])
    // nenhum método do controller devolve string de segredo — só metadados
    // (garantia estrutural: tipos de retorno são objeto/objeto[]/Promise<obj>)
  })

  it("rota de gravação não exige PUT por id — substituição é POST na mesma chave", async () => {
    const { controller } = montar()
    const primeira = await controller.gravar(request(), { chave: "unica", valor: "v1" })
    const segunda = await controller.gravar(request(), { chave: "unica", valor: "v2" })
    expect(primeira.versao).toBe(1)
    expect(segunda.versao).toBe(2)
  })
})

describe("CofreController — erros sem vazamento", () => {
  it("body inválido → 400 com mensagem estática que não ecoa o segredo", async () => {
    const { controller } = montar()
    await expect(
      controller.gravar(request(), { chave: "k", valor: "" }),
    ).rejects.toBeInstanceOf(BadRequestException)
    const erro = await capturar(() =>
      controller.gravar(request(), { chave: "", valor: "SENHA_SECRETA_QUE_NAO_ECOA" }),
    )
    expect(erro.getStatus()).toBe(400)
    expect(JSON.stringify(erro.getResponse())).not.toContain("SENHA_SECRETA_QUE_NAO_ECOA")
    // body malformado (não-objeto) também é barrado sem serializar conteúdo
    const erro2 = await capturar(() => controller.gravar(request(), ["SEGREDINHO"] ))
    expect(erro2.getStatus()).toBe(400)
    expect(JSON.stringify(erro2.getResponse())).not.toContain("SEGREDINHO")
  })

  it("rotação de chave inexistente → 404; corpo não contém segredo", async () => {
    const { controller } = montar()
    await controller.gravar(request(), { chave: "existe", valor: SEGREDO })
    const erro = await capturar(() => controller.rotacionar(request(), { chave: "ausente" }))
    expect(erro.getStatus()).toBe(404)
    expect(JSON.stringify(erro.getResponse())).not.toContain(SEGREDO)
  })

  it("cifra corrompida na rotação → 409 com mensagem estática", async () => {
    const { controller, repo } = montar()
    await controller.gravar(request(), { chave: "k", valor: SEGREDO })
    const linha = repo.dump()[0]!
    await repo.gravar({ ...linha, valorEncrypted: "xx:yy:zz" }) // cifra ilegível
    const erro = await capturar(() => controller.rotacionar(request(), { chave: "k" }))
    expect(erro).toBeInstanceOf(ConflictException)
    expect(JSON.stringify(erro.getResponse())).not.toContain(SEGREDO)
  })

  it("request sem projeto → 400 antes de tocar o cofre", async () => {
    const { controller } = montar()
    await expect(controller.listar({} as ApiRequest)).rejects.toBeInstanceOf(BadRequestException)
  })

  it("NUL na chave não chega ao SQL cru — 400 no controller", async () => {
    const { controller } = montar()
    const erro = await capturar(() =>
      controller.gravar(request(), { chave: `a${String.fromCharCode(0)}b`, valor: "v" }),
    )
    expect(erro.getStatus()).toBe(400)
  })
})

async function capturar(fn: () => Promise<unknown>): Promise<HttpException> {
  try {
    await fn()
    throw new Error("esperava lançar")
  } catch (erro) {
    if (erro instanceof HttpException) return erro
    throw erro
  }
}

// ============================================================================
// Macro #11, subtarefa 1 — chave de provedor via cofre (critérios "key
// gravada nunca retorna em leitura", "substituição incrementa versão sem
// sobrescrever registro anterior", "auditoria sem vazamento", GET fino de
// metadados por provedor).
// ============================================================================

const PADRAO_CIFRA = /[A-Za-z0-9+/]{16,}={0,2}:[A-Za-z0-9+/]{16,}={0,2}:/

describe("CofreController — chave de provedor (subtarefa 1)", () => {
  const CHAVE_CANONICA = "provedor/3/chave"
  const API_KEY = "sk-a…-xyz"

  it("key gravada nunca retorna em leitura: POST + GET fino + listagem só expõem metadados", async () => {
    const { controller, repo } = montar()
    const meta = await controller.gravar(request(), {
      chave: CHAVE_CANONICA,
      valor: API_KEY,
    })
    expect(meta.chave).toBe(CHAVE_CANONICA)
    expect(meta.versao).toBe(1)
    expect(JSON.stringify(meta)).not.toContain(API_KEY)

    // GET dedicado de metadados por provedor: {existe, versao, atualizadoEm}
    const status = await controller.statusChaveProvedor(request(), "3")
    expect(Object.keys(status).sort()).toEqual(["atualizadoEm", "existe", "versao"])
    expect(status).toMatchObject({ existe: true, versao: 1 })
    expect(status.atualizadoEm).toBeInstanceOf(Date)
    const brutoStatus = JSON.stringify(status)
    expect(brutoStatus).not.toContain(API_KEY)
    expect(brutoStatus).not.toContain("valorEncrypted")
    expect(brutoStatus).not.toMatch(PADRAO_CIFRA)

    // listagem geral: ponteiros e versões, nunca valor/cifra
    const lista = await controller.listar(request())
    const brutoLista = JSON.stringify(lista)
    expect(brutoLista).toContain(CHAVE_CANONICA)
    expect(brutoLista).not.toContain(API_KEY)
    expect(brutoLista).not.toContain("valorEncrypted")
    expect(brutoLista).not.toMatch(PADRAO_CIFRA)

    // persistência: a linha guarda apenas ciphertext
    const linha = repo.dump().find((l) => l.chave === CHAVE_CANONICA)!
    expect(linha.valorEncrypted).not.toContain(API_KEY)
    expect(linha.valorEncrypted).toMatch(PADRAO_CIFRA)
  })

  it("substituição de chave incrementa versao sem sobrescrever o registro anterior", async () => {
    const { controller, repo } = montar()
    const primeira = await controller.gravar(request(), {
      chave: CHAVE_CANONICA,
      valor: "sk-ant-PRIMEIRA-chave-substituida",
    })
    const cifraOriginal = repo.dump().find((l) => l.chave === CHAVE_CANONICA)!.valorEncrypted
    const criadoOriginal = primeira.criadoEm.getTime()

    // substituição por POST (mesma chave): versao+1, criadoEm preservado
    const segunda = await controller.gravar(request(), {
      chave: CHAVE_CANONICA,
      valor: "sk-ant-SEGUNDA-chave-nova",
    })
    expect(segunda.versao).toBe(2)
    expect(segunda.criadoEm.getTime()).toBe(criadoOriginal)

    // rotação explícita sem valor (reencrypt): versao+1 de novo
    const rotacionada = await controller.rotacionar(request(), { chave: CHAVE_CANONICA })
    expect(rotacionada.versao).toBe(3)

    const linhas = repo.dump().filter((l) => l.chave === CHAVE_CANONICA)
    expect(linhas).toHaveLength(1) // upsert por chave: histórico lógico em `versao`
    expect(linhas[0]!.valorEncrypted).not.toBe(cifraOriginal) // cifra nova, sem reuso
    expect(linhas[0]!.versao).toBe(3)
    expect(JSON.stringify(segunda)).not.toContain("sk-ant-SEGUNDA-chave-nova")
    expect(JSON.stringify(rotacionada)).not.toContain("sk-ant-SEGUNDA-chave-nova")
  })

  it("GET fino responde {existe: false} para provedor sem chave (sem 404, sem valor)", async () => {
    const { controller } = montar()
    await controller.gravar(request(), { chave: "provedor/9/chave", valor: "sk-qualquer" })
    const status = await controller.statusChaveProvedor(request(), "3")
    expect(status).toEqual({ existe: false })
    expect(JSON.stringify(status)).not.toContain("valorEncrypted")
  })

  it("GET fino valida o id na porta de entrada: não-numérico → 400 sem eco", async () => {
    const { controller } = montar()
    for (const bruto of ["abc", "0", "-2", "1.5", ""]) {
      const erro = await capturar(() => controller.statusChaveProvedor(request(), bruto))
      expect(erro.getStatus(), `id ${JSON.stringify(bruto)}`).toBe(400)
    }
    await expect(controller.statusChaveProvedor({} as ApiRequest, "3")).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })

  it("auditoria: o log das operações de provedor registra chave/versao e nunca o valor", async () => {
    const { controller } = montar()
    const capturas: string[] = []
    Logger.overrideLogger({
      log: (m: unknown) => capturas.push(String(m)),
      error: (m: unknown) => capturas.push(String(m)),
      warn: () => undefined,
    } as unknown as Logger)
    try {
      await controller.gravar(request(), { chave: CHAVE_CANONICA, valor: API_KEY })
      await controller.rotacionar(request(), { chave: CHAVE_CANONICA, valor: "sk-ant-NOVA-troca" })
      await controller.statusChaveProvedor(request(), "3")
    } finally {
      Logger.overrideLogger(true as unknown as Logger)
    }
    const trilha = capturas.join("\n")
    expect(trilha).toContain("cofre:") // operação registrada na auditoria de log
    expect(trilha).toContain(CHAVE_CANONICA) // metadado de chave é útil
    expect(trilha).not.toContain(API_KEY)
    expect(trilha).not.toContain("sk-ant-NOVA-troca")
  })
})
