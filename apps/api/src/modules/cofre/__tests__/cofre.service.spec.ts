// @vitest-environment node
/**
 * CofreService — contrato de aceite (macro #11, subtarefa 4 — REQ-NF-005).
 *
 * Cobre os critérios da spec:
 * - gravação sempre persiste APENAS ciphertext aes-256-gcm (`iv:tag:ciphertext`
 *   base64) + metadados; plaintext nunca toca o repositório;
 * - leitura pelo service retorna plaintext (uso server-side);
 * - rotação incrementa `versao` (com e sem novo valor) e rotação de CHAVE via
 *   env (janela `COFRE_ENCRYPTION_KEY_ANTERIOR`) re-cifra sem perda;
 * - validações com mensagens estáticas que não ecoam valor;
 * - consumo por ponteiro (`conta/<id>/oauth`, `provedor/<id>/chave`);
 * - repositório MySQL fala só com placeholders — valor jamais no texto SQL.
 *
 * Sem MySQL no ambiente: memória via `RepositorioCofreMemoria` (mesma postura
 * das specs irmãs) + executor fake para o SQL do repositorio MySQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Logger } from "@nestjs/common"
import { CofreCrypto } from "../cofre-crypto"
import { CofreService } from "../cofre.service"
import {
  RepositorioCofreMemoria,
  RepositorioCofreMySql,
  executorDoDb,
  type ExecutorSql,
} from "../cofre-repositorio"
import {
  ChaveCofreConfigError,
  ChaveSegredoInvalidaError,
  SegredoCorrompidoError,
  SegredoNaoEncontradoError,
  ValorSegredoInvalidoError,
  type RepositorioCofre,
} from "../cofre-tipos"
import { decryptValue } from "../../../common/crypto/generic"
import type { EnvService } from "../../../config/env.service"

const CHAVE_A = "a1".repeat(32) // 64 hex = 32 bytes
const CHAVE_B = "b2".repeat(32)
const PLAIN = "sk-vt…1234"

interface EnvFlexivel {
  cofreEncryptionKey: string
  cofreEncryptionKeyAnterior: string
}

/** Linhas do logger capturadas (prova de que log de service não vaza valor). */
let linhasLog: string[] = []

beforeAll(() => {
  linhasLog = []
  Logger.overrideLogger({
    log: (m: unknown) => linhasLog.push(String(m)),
    error: (m: unknown) => linhasLog.push(String(m)),
    warn: (m: unknown) => linhasLog.push(String(m)),
    debug: (m: unknown) => linhasLog.push(String(m)),
    verbose: (m: unknown) => linhasLog.push(String(m)),
  } as unknown as Logger)
})

afterAll(() => {
  Logger.overrideLogger(true as unknown as Logger)
})

function montarServico(env: EnvFlexivel = { cofreEncryptionKey: CHAVE_A, cofreEncryptionKeyAnterior: "" }) {
  const repo = new RepositorioCofreMemoria()
  const resolvedor = { paraProjeto: async (): Promise<RepositorioCofre> => repo }
  const crypto = new CofreCrypto(env as unknown as EnvService)
  const service = new CofreService(crypto, resolvedor)
  return { service, repo, env, crypto }
}

const RE_CIFRA = /^[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}$/

describe("CofreService.colocar — gravação sempre cifrada", () => {
  it("persista apenas ciphertext `iv:tag:ciphertext` + metadados; plaintext jamais na linha", async () => {
    const { service, repo } = montarServico()
    const meta = await service.colocar(7, "conta/3/oauth", PLAIN)

    const linha = repo.dump()[0]!
    expect(linha).toBeDefined()
    expect(linha.chave).toBe("conta/3/oauth")
    expect(linha.algoritmo).toBe("aes-256-gcm")
    expect(linha.versao).toBe(1)
    expect(linha.valorEncrypted).toMatch(RE_CIFRA)
    expect(linha.valorEncrypted).not.toContain(PLAIN)
    // round-trip cripto confirma que a cifra é a do plaintext (não lixo)
    expect(decryptValue(linha.valorEncrypted, { keyHexOrBase64: CHAVE_A, keyEnvName: "X" })).toBe(PLAIN)

    // retorno do service = SOMENTE metadados (sem valor em nenhuma chave)
    expect(Object.keys(meta).sort()).toEqual([
      "algoritmo",
      "atualizadoEm",
      "chave",
      "criadoEm",
      "versao",
    ])
    expect(JSON.stringify(meta)).not.toContain(PLAIN)
  })

  it("substituição incrementa versao e troca a cifra (IV novo a cada gravação)", async () => {
    const { service, repo } = montarServico()
    await service.colocar(1, "provedor/9/chave", "valor-um")
    const primeira = repo.dump()[0]!
    const meta2 = await service.colocar(1, "provedor/9/chave", "valor-dois")
    const segunda = repo.dump()[0]!

    expect(meta2.versao).toBe(2)
    expect(segunda.valorEncrypted).not.toBe(primeira.valorEncrypted)
    expect(await service.obter(1, "provedor/9/chave")).toBe("valor-dois")
  })

  it("rejeita chave inválida (vazia, non-string, >128, controle) sem ecoar valor", async () => {
    const { service } = montarServico()
    for (const bruta of ["", "   ", 42, null, "x".repeat(129), `conta${String.fromCharCode(0)}/1`]) {
      await expect(service.colocar(1, bruta, PLAIN)).rejects.toBeInstanceOf(
        ChaveSegredoInvalidaError,
      )
    }
    await expect(service.colocar(1, `conta${String.fromCharCode(0)}/1`, PLAIN)).rejects.toThrowError(
      /^Chave do segredo inv/,
    )
  })

  it("rejeita valor inválido (vazio, non-string, >1MiB) com mensagem que NÃO contém o valor", async () => {
    const { service } = montarServico()
    await expect(service.colocar(1, "k", "")).rejects.toBeInstanceOf(ValorSegredoInvalidoError)
    await expect(service.colocar(1, "k", 123)).rejects.toBeInstanceOf(ValorSegredoInvalidoError)
    await expect(service.colocar(1, "k", "z".repeat(1_048_577))).rejects.toBeInstanceOf(
      ValorSegredoInvalidoError,
    )
    const segredo = "SENHA…9999"
    await expect(service.colocar(1, "k", "")).rejects.toThrowError(/Valor do segredo inv/)
    await expect(service.colocar(1, "k", "y".repeat(1_048_577))).rejects.not.toThrowError(segredo)
  })

  it("sem chave de ambiente (ou malformada) → ChaveCofreConfigError sem ecoar material", async () => {
    const sem = montarServico({ cofreEncryptionKey: "", cofreEncryptionKeyAnterior: "" })
    await expect(sem.service.colocar(1, "k", "v")).rejects.toBeInstanceOf(ChaveCofreConfigError)
    const curta = montarServico({
      cofreEncryptionKey: "abcd",
      cofreEncryptionKeyAnterior: "",
    })
    await expect(curta.service.colocar(1, "k", "v")).rejects.toBeInstanceOf(ChaveCofreConfigError)
    expect((await capturaRejeicao(curta.service.colocar(1, "k", "v"))).message).not.toContain("abcd")
  })
})

async function capturaRejeicao(p: Promise<unknown>): Promise<Error> {
  try {
    await p
    throw new Error("esperava rejeição")
  } catch (erro) {
    return erro as Error
  }
}

describe("CofreService.obter — leitura plaintext SOMENTE server-side", () => {
  it("devolve o plaintext e loga apenas metadados", async () => {
    const { service } = montarServico()
    linhasLog = []
    await service.colocar(5, "conta/1/oauth", PLAIN)
    const valor = await service.obter(5, "conta/1/oauth")
    expect(valor).toBe(PLAIN)
    expect(linhasLog.some((l) => l.includes(PLAIN))).toBe(false)
    expect(linhasLog.some((l) => l.includes("conta/1/oauth"))).toBe(true)
  })

  it("chave inexistente → SegredoNaoEncontradoError (404 domain)", async () => {
    const { service } = montarServico()
    await expect(service.obter(5, "nao/existe")).rejects.toBeInstanceOf(SegredoNaoEncontradoError)
  })

  it("cifra corrompida/tag inválida → SegredoCorrompidoError com mensagem estática", async () => {
    const corrupta = montarServico()
    await corrupta.service.colocar(9, "x", "y")
    const lin = corrupta.repo.dump()[0]!
    const partes = lin.valorEncrypted.split(":")
    partes[1] = Buffer.alloc(16, 7).toString("base64") // tag falsa
    await corrupta.repo.gravar({ ...lin, valorEncrypted: partes.join(":") })
    const erro = await capturaRejeicao(corrupta.service.obter(9, "x"))
    expect(erro).toBeInstanceOf(SegredoCorrompidoError)
    expect(erro.message).not.toContain("y")
    expect(erro.message).not.toMatch(/authenticate|GCM|cipher/i)
  })
})

describe("CofreService.rotacionar — versao++ sem perda", () => {
  it("sem novo valor: re-cifra o MESMO plaintext e incrementa versao", async () => {
    const { service, repo } = montarServico()
    await service.colocar(3, "k", PLAIN)
    const cifraAntes = repo.dump()[0]!.valorEncrypted

    const meta = await service.rotacionar(3, "k")
    expect(meta.versao).toBe(2)
    const depois = repo.dump()[0]!
    expect(depois.valorEncrypted).not.toBe(cifraAntes)
    expect(await service.obter(3, "k")).toBe(PLAIN)
  })

  it("com novo valor: substitui segredo, versao++, valor antigo desaparece", async () => {
    const { service } = montarServico()
    await service.colocar(3, "k", "antigo")
    const meta = await service.rotacionar(3, "k", "novo")
    expect(meta.versao).toBe(2)
    expect(await service.obter(3, "k")).toBe("novo")
    await expect(service.rotacionar(3, "inexistente", "x")).rejects.toBeInstanceOf(
      SegredoNaoEncontradoError,
    )
  })

  it("rotação de CHAVE via env: cifra antiga legível na janela e re-cifrada sem perda", async () => {
    const env: EnvFlexivel = { cofreEncryptionKey: CHAVE_A, cofreEncryptionKeyAnterior: "" }
    const repo = new RepositorioCofreMemoria()
    const service = new CofreService(new CofreCrypto(env as unknown as EnvService), {
      paraProjeto: async () => repo,
    })
    await service.colocar(2, "k", PLAIN)
    const cifraComA = repo.dump()[0]!.valorEncrypted

    // Alex trocou a env: chave nova B, anterior A ainda na janela de rotação
    env.cofreEncryptionKey = CHAVE_B
    env.cofreEncryptionKeyAnterior = CHAVE_A

    // leitura autentica pela anterior → plaintext SEM perder, e re-cifra
    expect(await service.obter(2, "k")).toBe(PLAIN)
    const reCifrada = repo.dump()[0]!
    expect(reCifrada.versao).toBe(2)
    expect(reCifrada.valorEncrypted).not.toBe(cifraComA)
    // agora a linha só responde à chave nova (a anterior não é mais necessária)
    expect(decryptValue(reCifrada.valorEncrypted, { keyHexOrBase64: CHAVE_B, keyEnvName: "X" })).toBe(PLAIN)
    expect(() =>
      decryptValue(reCifrada.valorEncrypted, { keyHexOrBase64: CHAVE_A, keyEnvName: "X" }),
    ).toThrowError()

    // fechada a janela (sem anterior), o valor segue legível
    env.cofreEncryptionKeyAnterior = ""
    expect(await service.obter(2, "k")).toBe(PLAIN)
  })
})

describe("CofreService — ponteiros de consumo (REQ-I-006)", () => {
  it("credencialConta/chaveProvedor/resolverPonteiro resolvem server-side", async () => {
    const { service } = montarServico()
    await service.colocar(4, CofreService.chaveCredencialConta(12), OAUTH)
    await service.colocar(4, CofreService.chaveProvedorModelo(3), APIKEY)

    expect(await service.credencialConta(4, 12)).toBe(OAUTH)
    expect(await service.chaveProvedor(4, 3)).toBe(APIKEY)
    // o ponteiro gravado em contas.credencial_ref é o TEXTO da chave —
    // resolverPonteiro aceita esse texto tal como armazenado
    expect(await service.resolverPonteiro(4, "conta/12/oauth")).toBe(OAUTH)
    expect(CofreService.chaveCredencialConta(12)).toBe("conta/12/oauth")
    expect(CofreService.chaveProvedorModelo(3)).toBe("provedor/3/chave")
    await expect(service.credencialConta(4, -1)).rejects.toBeInstanceOf(
      ChaveSegredoInvalidaError,
    )
  })
})

const OAUTH = "***"
const APIKEY = "***"

describe("CofreService.listarMetadados — listagem sem valor nem cifra", () => {
  it("devolve apenas (chave, algoritmo, versao, datas) de todas as linhas", async () => {
    const { service } = montarServico()
    await service.colocar(8, "a/1", "secreto-um")
    await service.colocar(8, "b/2", "secreto-dois")
    const lista = await service.listarMetadados(8)
    expect(lista.map((m) => m.chave)).toEqual(["a/1", "b/2"])
    const bruto = JSON.stringify(lista)
    expect(bruto).not.toContain("secreto-um")
    expect(bruto).not.toContain("secreto-dois")
    for (const m of lista) {
      expect(Object.keys(m).sort()).toEqual([
        "algoritmo",
        "atualizadoEm",
        "chave",
        "criadoEm",
        "versao",
      ])
    }
    await expect(service.metadado(8, "a/1")).resolves.toMatchObject({ versao: 1 })
    await expect(service.metadado(8, "zz")).rejects.toBeInstanceOf(SegredoNaoEncontradoError)
  })
})

describe("RepositorioCofreMySql — SQL parametrizado (valor nunca no texto)", () => {
  interface Chamada {
    sql: string
    params: readonly unknown[]
  }

  function executorFake(linhas: Record<string, unknown>[] = []) {
    const chamadas: Chamada[] = []
    const executor = {
      execute: async (sql: string, params: readonly unknown[] = []): Promise<[unknown[], unknown]> => {
        chamadas.push({ sql, params })
        if (/WHERE chave = \?/.test(sql)) {
          const achada = linhas.filter((l) => l.chave === params[0])
          return [achada, []]
        }
        return [linhas, []]
      },
    } as unknown as ExecutorSql
    return { executor, chamadas }
  }

  const linhaRaw = {
    chave: "k",
    valor_encrypted: "aGk=:YGk=:Y2lwaGVy",
    algoritmo: "aes-256-gcm",
    versao: 3,
    criado_em: new Date("2026-01-01T00:00:00Z"),
    atualizado_em: new Date("2026-01-02T00:00:00Z"),
  }

  it("buscar/gravar/listar: cifra e valores viajam SOMENTE em placeholders", async () => {
    const { executor, chamadas } = executorFake([linhaRaw])
    const repo = new RepositorioCofreMySql(executor)

    const achada = await repo.buscar("k")
    expect(achada?.valorEncrypted).toBe(linhaRaw.valor_encrypted)
    expect(achada?.versao).toBe(3)

    await repo.gravar({ chave: "k", valorEncrypted: CIFRA_TESTE, algoritmo: "aes-256-gcm", versao: 4 })
    await repo.listarMetadados()

    expect(chamadas.length).toBeGreaterThanOrEqual(4)
    for (const c of chamadas) {
      expect(c.sql).not.toContain(CIFRA_TESTE)
      expect(c.sql).not.toContain("plaintext")
      // nenhum valor entre aspas literais nos SQL do cofre (só colacos/nomes)
      expect(c.sql).not.toMatch(/VALUES\s*\(\s*'/)
    }
    const gravar = chamadas.find((c) => c.sql.includes("ON DUPLICATE KEY UPDATE"))!
    expect(gravar.params).toEqual(["k", CIFRA_TESTE, "aes-256-gcm", 4])
    expect(gravar.sql.match(/\?/g)?.length).toBe(4)
    // listagem: SELECT de colunas NOMINADAS sem valor_encrypted
    const listar = chamadas.find((c) => /^SELECT/.test(c.sql) && !c.sql.includes("valor_encrypted"))!
    expect(listar).toBeDefined()
  })

  it("executorDoDb usa o pool mysql2 ($client) com params default", async () => {
    const vistos: [string, readonly unknown[]][] = []
    const db = {
      $client: {
        execute: async (sql: string, params: readonly unknown[]) => {
          vistos.push([sql, params])
          return [[], []] as [unknown[], unknown]
        },
      },
    }
    const exec = executorDoDb(db)
    await exec.execute("SELECT 1", [])
    expect(vistos[0]?.[0]).toBe("SELECT 1")
    // sem superfície ($client nem query) → throw síncrono claro
    expect(() => executorDoDb({})).toThrowError(/superfície SQL/)
  })
})

const CIFRA_TESTE = "aGVsbG8=:d29ybGQ=:Y2lwaGVyVHh0"
