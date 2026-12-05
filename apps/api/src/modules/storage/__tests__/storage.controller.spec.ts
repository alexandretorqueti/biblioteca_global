// @vitest-environment node
/**
 * StorageController (macro #11, subtarefa 5) — superfície HTTP das rotas
 * `storage/*` com o driver local real (pasta temporária no worktree):
 * - POST peca: 201 canônico, rev auto, sanitização de nome;
 * - corpo acima de 500MiB → 413 (declaração via content-length e também
 *   detecção em streaming quando o cliente mente no header);
 * - GET stat/objeto/lista/url; 404 para chave ausente; 400 traversal;
 * - download via proxy preserva bytes e marca immutable no cache-control.
 *
 * Sem Nest test module: o controller é uma classe — instância direta com
 * service real; @Req/@Res são stubs fiéis ao contrato Express usado.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Readable, Writable } from "node:stream"
import { HttpException, HttpStatus } from "@nestjs/common"
import type { Request, Response } from "express"
import { StorageService } from "../storage.service"
import { StorageController } from "../storage.controller"
import type { EnvService } from "../../../config/env.service"

// Subdiretório PRÓPRIO: o `rm(RAIZ)` do beforeAll/afterAll roda em fork
// concorrente ao do storage.service.spec.ts — compartilhar a raiz apaga
// fixtures um do outro (corrida observada no gate, 2026-12-05).
const RAIZ = resolve(__dirname, "../.tmp-test/controller")
let diretorio = ""
let controller: StorageController

function envFake(dir: string): EnvService {
  return {
    storageDriver: "local",
    storageDir: dir,
    storageMaxBytes: 500 * 1024 * 1024,
    storagePartBytes: 16 * 1024 * 1024,
    storagePresignedTtlSegundos: 3600,
  } as unknown as EnvService
}

/** Request fake: async-iterável (Readable.from(request) é como o controller lê). */
function requestFake(opts: {
  body: AsyncIterable<Buffer>
  contentType?: string
  contentLength?: number
}): Request {
  return {
    headers: {
      "content-type": opts.contentType ?? "application/octet-stream",
      ...(opts.contentLength !== undefined
        ? { "content-length": String(opts.contentLength) }
        : {}),
    },
    [Symbol.asyncIterator]: opts.body[Symbol.asyncIterator].bind(opts.body),
  } as unknown as Request
}

function bodyDe(texto: string): AsyncIterable<Buffer> {
  return Readable.from([Buffer.from(texto, "utf8")])
}

interface ResFake extends Writable {
  headers: Record<string, string>
  statusCode: number
  jsonBody: unknown
  partes: Buffer[]
  status(c: number): ResFake
  setHeader(k: string, v: string): void
  json(b: unknown): ResFake
}

function responseFake(): ResFake {
  const partes: Buffer[] = []
  const res = new Writable({
    write(chunk, _enc, cb) {
      partes.push(chunk as Buffer)
      cb()
    },
  }) as ResFake
  res.headers = {}
  res.statusCode = 200
  res.jsonBody = undefined
  res.partes = partes
  res.status = (c: number) => {
    res.statusCode = c
    return res
  }
  res.setHeader = (k: string, v: string) => {
    res.headers[k.toLowerCase()] = String(v)
  }
  res.json = (b: unknown) => {
    res.jsonBody = b
    return res
  }
  return res
}

async function esperaHttp(fn: () => Promise<unknown>): Promise<HttpException> {
  try {
    await fn()
  } catch (erro) {
    expect(erro).toBeInstanceOf(HttpException)
    return erro as HttpException
  }
  throw new Error("esperava HttpException, mas nada lançou")
}

beforeAll(async () => {
  await rm(RAIZ, { recursive: true, force: true }).catch(() => undefined)
  await mkdir(RAIZ, { recursive: true })
  diretorio = await mkdtemp(join(RAIZ, "api-ctrl-"))
  controller = new StorageController(new StorageService(envFake(diretorio)))
})

afterAll(async () => {
  await rm(RAIZ, { recursive: true, force: true })
})

describe("StorageController — rotas storage/*", () => {
  it("POST peca/:id grava na rev livre e devolve metadados canônicos", async () => {
    const r = await controller.gravarPeca(
      "301",
      "final.mp4",
      requestFake({ body: bodyDe("arte-final"), contentType: "video/mp4" }),
    )
    expect(r).toMatchObject({
      chave: "peca/301/rev/1/final.mp4",
      rev: 1,
      byteSize: 10,
      contentType: "video/mp4",
    })
  })

  it("POST peca/:id com pecaId inválido → 400; nome hostil é sanitizado", async () => {
    const erro = await esperaHttp(() =>
      controller.gravarPeca("abc", "x.mp4", requestFake({ body: bodyDe("q") })),
    )
    expect(erro.getStatus()).toBe(HttpStatus.BAD_REQUEST)

    const r = await controller.gravarPeca(
      "302",
      "..%2Fshadow",
      requestFake({ body: bodyDe("q") }),
    )
    expect(r.chave.startsWith("peca/302/rev/1/")).toBe(true)
    expect(r.chave).not.toContain("..")
  })

  it("content-length > 500MiB → 413 ANTES de ler o corpo", async () => {
    let lido = 0
    const corpoLento = (async function* () {
      const chunk = Buffer.alloc(1024 * 1024, 1)
      for (let i = 0; i < 64; i++) {
        lido += chunk.length
        yield chunk
      }
    })()
    const erro = await esperaHttp(() =>
      controller.gravarPeca(
        "303",
        "enorme.mp4",
        requestFake({
          body: corpoLento,
          contentLength: 500 * 1024 * 1024 + 1,
        }),
      ),
    )
    expect(erro.getStatus()).toBe(HttpStatus.PAYLOAD_TOO_LARGE)
    expect(lido).toBe(0) // stream da requisição jamais foi consumido
  })

  it("cliente mente o content-length e passa do limite → 413 no streaming, sem parcial", async () => {
    const MB = 1024 * 1024
    // limite do env fake é 500MiB; usamos um service com limite baixo p/ teste
    const servicePequeno = new StorageService({
      storageDriver: "local",
      storageDir: diretorio,
      storageMaxBytes: 2 * MB,
      storagePartBytes: 16 * MB,
      storagePresignedTtlSegundos: 3600,
    } as unknown as EnvService)
    const ctrl = new StorageController(servicePequeno)
    const grande = (async function* () {
      const chunk = Buffer.alloc(64 * 1024, 2)
      for (let i = 0; i < 40; i++) yield chunk // 2.5MB > 2MB
    })()
    const erro = await esperaHttp(() =>
      ctrl.gravarPeca("304", "mp4", requestFake({ body: grande, contentLength: 100 })),
    )
    expect(erro.getStatus()).toBe(HttpStatus.PAYLOAD_TOO_LARGE)
    expect(await servicePequeno.estatisticas("peca/304/rev/1/mp4")).toBeNull()
  })

  it("GET stat → 404 para ausente, 400 para traversal", async () => {
    const ausente = await esperaHttp(() => controller.stat("peca/9999/rev/1/ningue.mp4"))
    expect(ausente.getStatus()).toBe(HttpStatus.NOT_FOUND)
    const traversal = await esperaHttp(() => controller.stat("../../etc/passwd"))
    expect(traversal.getStatus()).toBe(HttpStatus.BAD_REQUEST)
  })

  it("GET objeto faz proxy do download com cache immutable e bytes intactos", async () => {
    await controller.gravarPeca(
      "305",
      "take1.mp4",
      requestFake({ body: bodyDe("bytes-originais"), contentType: "video/mp4" }),
    )
    const res = responseFake()
    await controller.objeto("peca/305/rev/1/take1.mp4", res as unknown as Response)
    expect(res.statusCode).toBe(200)
    expect(res.headers["cache-control"]).toContain("immutable")
    expect(res.headers["content-type"]).toBe("video/mp4")
    expect(Buffer.concat(res.partes).toString("utf8")).toBe("bytes-originais")
  })

  it("GET objeto inexistente → 404 JSON", async () => {
    const res = responseFake()
    await controller.objeto("peca/9998/rev/1/x.mp4", res as unknown as Response)
    expect(res.statusCode).toBe(404)
    expect(res.jsonBody).toMatchObject({ message: "objeto não encontrado" })
  })

  it("GET lista e GET url funcionam sobre a peça gravada (local → proxy interno)", async () => {
    const lista = await controller.listar("peca/305/rev/", "10")
    expect(lista.map((m) => m.chave)).toEqual(["peca/305/rev/1/take1.mp4"])

    const r = await controller.url("peca/305/rev/1/take1.mp4", undefined)
    expect(r.url).toBe("/api/storage/objeto?chave=peca%2F305%2Frev%2F1%2Ftake1.mp4")
    expect(r.meta.byteSize).toBe(15)

    const expRuim = await esperaHttp(() => controller.url("peca/305/rev/1/take1.mp4", "0"))
    expect(expRuim.getStatus()).toBe(HttpStatus.BAD_REQUEST)
  })

  it("restart do serviço mantém chaves acessíveis pela mesma rota", async () => {
    const renascido = new StorageController(new StorageService(envFake(diretorio)))
    const meta = await renascido.stat("peca/305/rev/1/take1.mp4")
    expect(meta?.byteSize).toBe(15)
  })
})
