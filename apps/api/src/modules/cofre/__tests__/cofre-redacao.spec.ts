// @vitest-environment node
/**
 * Redação global de logs + filtro de exceções (macro #11, subtarefa 4 —
 * critério "nenhum vazamento de segredos em logs da API / serialização do
 * filtro nunca contém payload do cofre").
 *
 * Cobre as duas camadas independentes:
 * 1. por NOME de campo (`valor`, `token`, `authorization`, `*encryptionkey`…)
 *    em JSON/inspect serializado;
 * 2. por VALOR conhecido — segredos que o cofre manuseou (plaintext e
 *    material de chave) somem de qualquer linha de log/erro.
 * E a ligação real: `configureApp` instala `RedactingLogger` como logger
 * global; `ApiExceptionFilter` redige antes de responder/gravar.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BadRequestException, Logger } from "@nestjs/common"
import type { ConfigService } from "@nestjs/config"
import {
  MARCA_REDACTED,
  RedactingLogger,
  limparSegredosRegistrados,
  redagirTexto,
  redagirValor,
  registrarSegredoConhecido,
} from "../../../common/logs"
import { ApiExceptionFilter } from "../../../common/filters/api-exception.filter"
import { EnvService } from "../../../config/env.service"
import { configureApp } from "../../../bootstrap"
import { CofreCrypto } from "../../../modules/cofre/cofre-crypto"
import { CofreService } from "../../../modules/cofre/cofre.service"
import { RepositorioCofreMemoria } from "../../../modules/cofre/cofre-repositorio"
import type { EnvService as EnvServiceType } from "../../../config/env.service"

const SEGREDO = "oauth_plaint…a123"
const CHAVE_HEX = "f4".repeat(32)

/** Sink capturável para o RedactingLogger. */
function sink() {
  const linhas: string[] = []
  const destino = {
    log: (m: string) => linhas.push(`log:${m}`),
    error: (m: string) => linhas.push(`error:${m}`),
    warn: (m: string) => linhas.push(`warn:${m}`),
    debug: (m: string) => linhas.push(`debug:${m}`),
    verbose: (m: string) => linhas.push(`verbose:${m}`),
  }
  return { linhas, destino }
}

beforeEach(() => limparSegredosRegistrados())
afterEach(() => limparSegredosRegistrados())

describe("RedactingLogger — tudo que passa pelo LoggerService sai redigido", () => {
  it("mascara campos sensíveis serializados (JSON e inspect)", () => {
    const { linhas, destino } = sink()
    const logger = new RedactingLogger(destino)

    logger.log(JSON.stringify({ chave: "conta/1/oauth", valor: SEGREDO, versao: 1 }))
    logger.error(`falha ao gravar token=${SEGREDO}; authorization: '***'`)
    logger.warn({ senha: "p@ss", cofreEncryptionKey: CHAVE_HEX })

    const bruto = linhas.join("\n")
    expect(bruto).not.toContain(SEGREDO)
    expect(bruto).not.toContain("p@ss")
    expect(bruto).not.toContain(CHAVE_HEX)
    expect(bruto).toContain(MARCA_REDACTED)
    // metadado legítimo permanece (utilidade do log preservada)
    expect(bruto).toContain("conta/1/oauth")
    expect(bruto).toContain("versao")
  })

  it("redagirTexto é a primitiva por trás da máscara (JSON e KV)", () => {
    registrarSegredoConhecido(SEGREDO)
    const json = redagirTexto(`payload ${JSON.stringify({ valor: SEGREDO, chave: "k" })}`)
    expect(json).not.toContain(SEGREDO)
    expect(json).toContain(MARCA_REDACTED)
    // campo sensível em forma key=value também sai mascarado
    const kv = redagirTexto(`senha=supersecreta user=alex`)
    expect(kv).not.toContain("supersecreta")
    expect(kv).toContain("user=alex")
  })

  it("mascara ocorrências literais de segredos registrados em QUALQUER posição", () => {
    const { linhas, destino } = sink()
    const logger = new RedactingLogger(destino)
    registrarSegredoConhecido(SEGREDO)
    registrarSegredoConhecido(CHAVE_HEX)

    logger.log(`retry com ${SEGREDO} e chave ${CHAVE_HEX.toUpperCase()}`)
    logger.debug?.(`objeto: ${CHAVE_HEX}`)

    expect(linhas.join("\n")).not.toContain(SEGREDO)
    expect(linhas.join("\n")).not.toContain(CHAVE_HEX)
    expect(linhas.join("\n")).not.toContain(CHAVE_HEX.toUpperCase()) // variante case
    expect(linhas.join("\n")).toContain(MARCA_REDACTED)
  })

  it("valores comuns NÃO são mascarados (sem ruído): texto livre e número passam", () => {
    const { linhas, destino } = sink()
    const logger = new RedactingLogger(destino)
    logger.log("cofre: segredo gravado chave=conta/2/oauth versao=3")
    expect(linhas[0]).toContain("chave=conta/2/oauth")
    expect(linhas[0]).not.toContain(MARCA_REDACTED)
  })
})

describe("redagirValor — objetos/erros para log e resposta de erro", () => {
  it("preserva estrutura, mascara campos sensíveis em qualquer profundidade", () => {
    const saida = redagirValor({
      chave: "provedor/3/chave",
      valor: SEGREDO,
      nested: { array: [{ accessToken: SEGREDO }, { ok: true }] },
    }) as Record<string, unknown>
    expect(saida.chave).toBe("provedor/3/chave")
    expect(saida.valor).toBe(MARCA_REDACTED)
    const arr = saida.nested as { array: Record<string, unknown>[] }
    expect(arr.array[0]?.accessToken).toBe(MARCA_REDACTED)
    expect(arr.array[1]?.ok).toBe(true)
  })

  it("Error vira descrição textual já redigida (sem material)", () => {
    registrarSegredoConhecido(SEGREDO)
    const saida = redagirValor(new Error(`auth falhou: ${SEGREDO}`)) as Record<string, unknown>
    expect(saida.name).toBe("Error")
    expect(JSON.stringify(saida)).not.toContain(SEGREDO)
  })
})

describe("ApiExceptionFilter — nunca serializa payload do cofre", () => {
  function criarFiltro(expose = true, prod = false) {
    const config = {
      get: (k: string) =>
        k === "API_EXPOSE_REAL_ERRORS"
          ? String(expose)
          : k === "NODE_ENV"
            ? prod
              ? "production"
              : "development"
            : undefined,
    } as unknown as ConfigService
    const env = new EnvService(config)
    const tarefas = { criarTarefaErro: vi.fn().mockResolvedValue(undefined) }
    return { filtro: new ApiExceptionFilter(env, tarefas as never), tarefas }
  }

  function host(response: { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> }, request: Record<string, unknown> = {}) {
    return {
      switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }),
    } as never
  }

  function responseMock() {
    const response = { status: vi.fn(), json: vi.fn() }
    response.status.mockReturnValue(response)
    return response
  }

  it("HttpException com body do cofre no payload → resposta mascara valor, mantém metadado", () => {
    const { filtro } = criarFiltro(true, false)
    const response = responseMock()
    const exception = new BadRequestException({
      message: `valor ilegível: ${SEGREDO}`,
      valor: SEGREDO,
      chave: "conta/1/oauth",
      code: "COFRE_X",
    })
    registrarSegredoConhecido(SEGREDO)

    filtro.catch(exception, host(response))

    const corpo = JSON.stringify(response.json.mock.calls[0]?.[0] ?? {})
    expect(corpo).not.toContain(SEGREDO)
    expect(corpo).toContain("conta/1/oauth") // metadado de chave é útil
  })

  it("erro não-HTTP com segredo na mensagem (modo dev exposto) → mensagem redigida", () => {
    const { filtro } = criarFiltro(true, false)
    const response = responseMock()
    registrarSegredoConhecido(SEGREDO)
    registrarSegredoConhecido(CHAVE_HEX)
    const erro = new Error(`decrypt falhou ${SEGREDO} chave ${CHAVE_HEX}`)
    erro.stack = `Error: decrypt falhou ${SEGREDO}\n  at f (/app/x.ts:1:1)`

    filtro.catch(erro, host(response))

    const corpo = JSON.stringify(response.json.mock.calls[0]?.[0] ?? {})
    expect(corpo).not.toContain(SEGREDO)
    expect(corpo).not.toContain(CHAVE_HEX)
  })

  it("registro interno de erro de tarefa recebe mensagem já redigida", async () => {
    const { filtro, tarefas } = criarFiltro(true, false)
    const response = responseMock()
    registrarSegredoConhecido(SEGREDO)
    filtro.catch(
      new Error(`boom ${SEGREDO}`),
      host(response, { method: "post", route: { path: "/api/cofre/segredos" }, scope: { projeto: { id: 3 } } }),
    )
    await vi.waitFor(() => expect(tarefas.criarTarefaErro).toHaveBeenCalledOnce())
    const chamada = tarefas.criarTarefaErro.mock.calls[0] as unknown[]
    expect(JSON.stringify(chamada)).not.toContain(SEGREDO)
    expect(JSON.stringify(chamada)).toContain("boom")
  })

  it("em produção sanitiza por completo (nada vaza mesmo sem redação ativa)", () => {
    const { filtro } = criarFiltro(true, true)
    const consoleEspiao = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const response = responseMock()
    registrarSegredoConhecido(SEGREDO)
    filtro.catch(new Error(`boom ${SEGREDO}`), host(response))
    expect(JSON.stringify(response.json.mock.calls[0]?.[0] ?? {})).not.toContain(SEGREDO)
    consoleEspiao.mockRestore()
  })
})

describe("CofreService + redação — defesa em profundidade integrada", () => {
  it("plaintext lido pelo service fica mascarado em QUALQUER log posterior", async () => {
    const repo = new RepositorioCofreMemoria()
    const env = {
      cofreEncryptionKey: CHAVE_HEX,
      cofreEncryptionKeyAnterior: "",
    } as unknown as EnvServiceType
    const service = new CofreService(new CofreCrypto(env), { paraProjeto: async () => repo })
    await service.colocar(1, "k", SEGREDO)
    const valor = await service.obter(1, "k")
    expect(valor).toBe(SEGREDO)

    // qualquer logger global que tente escrever o segredo agora sai mascarado
    const { linhas, destino } = sink()
    new RedactingLogger(destino).log(`consumidor usou ${valor} no adapter`)
    expect(linhas.join("\n")).not.toContain(SEGREDO)
    // e o logger do próprio service (via override global) nunca vê plaintext
    const capturas: string[] = []
    Logger.overrideLogger({
      log: (m: unknown) => capturas.push(String(m)),
      error: (m: unknown) => capturas.push(String(m)),
      warn: () => undefined,
    } as unknown as Logger)
    await service.obter(1, "k")
    Logger.overrideLogger(true as unknown as Logger)
    expect(capturas.join("\n")).not.toContain(SEGREDO)
    expect(capturas.join("\n")).toContain("cofre: segredo lido")
  })
})

describe("bootstrap — logger global instalado", () => {
  it("configureApp usa RedactingLogger como LoggerService global", () => {
    const useLogger = vi.fn()
    const app = {
      useWebSocketAdapter: vi.fn(),
      setGlobalPrefix: vi.fn(),
      enableCors: vi.fn(),
      useGlobalPipes: vi.fn(),
      useLogger,
    }
    configureApp(app as never)
    expect(useLogger).toHaveBeenCalledTimes(1)
    expect(useLogger.mock.calls[0]?.[0]).toBeInstanceOf(RedactingLogger)
  })
})
