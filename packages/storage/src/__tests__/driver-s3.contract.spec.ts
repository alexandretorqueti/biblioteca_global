// @vitest-environment node
/**
 * S3Driver × MESMA suíte de contrato do driver local (macro #11, subtarefa 5
 * — critério "driver local e driver minIO passam na mesma suite de contrato").
 *
 * Backend: fake S3-protocol disk-backed (mesma gramática de requisições que o
 * minIO exercita: PUT/HEAD/GET, multipart, ListObjectsV2, assinatura V4
 * obrigatória). "Restart" = reinício do servidor + novo driver, mesmo volume.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mkdir, mkdtemp } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Readable } from "node:stream"
import { S3Driver } from "../s3"
import { executarSuiteContratoStorage, fluxoDeChunks } from "./suite-contrato"
import { FakeS3Server } from "./fake-s3"

const RAIZ = resolve(__dirname, "../.tmp-test")
let fake: FakeS3Server
let diretorio = ""

const LIMITE = 4 * 1024 * 1024

function criarDriver(): S3Driver {
  return new S3Driver({
    endpoint: fake.endpoint,
    bucket: "marketing-global",
    region: "us-east-1",
    accessKeyId: "minioadmin",
    secretAccessKey: "minioadmin-secreto-de-teste",
    maxBytes: LIMITE,
    partBytes: 1024 * 1024, // força multipart no teste de estouro e no extra abaixo
    multipartLimiarBytes: 1024 * 1024,
  })
}

beforeAll(async () => {
  await mkdir(RAIZ, { recursive: true })
  diretorio = await mkdtemp(join(RAIZ, "s3-"))
  fake = new FakeS3Server(diretorio)
  await fake.iniciar()
  // bucket `marketing-global` nasce com versionamento habilitado (o compose
  // faz o mesmo via minio-init; aqui exercitamos a chamada de provisionamento
  // PutBucketVersioning do próprio driver).
  await criarDriver().habilitarVersionamento()
})

afterAll(async () => {
  await fake.parar()
})

executarSuiteContratoStorage({
  nome: "s3/minIO",
  limiteBytes: LIMITE,
  criar: () => criarDriver(),
  reiniciar: () => fake.reiniciar(),
})

describe("S3Driver — detalhes de protocolo", () => {
  it("todo tráfego sai assinado (AWS4-HMAC-SHA256 presente em cada requisição)", async () => {
    expect(fake.requisicoesSemAssinatura).toBe(0)
    expect(fake.requisicoesAssinadas).toBeGreaterThan(0)
  })

  it("acima do limiar usa multipart e o round-trip preserva o conteúdo", async () => {
    const driver = criarDriver()
    const total = 3 * 1024 * 1024 + 123 // 3 peças e meia
    await driver.put(
      "peca/41/rev/1/movie.mp4",
      fluxoDeChunks(total, 64 * 1024),
      { contentType: "video/mp4" },
    )
    const lido = await driver.get("peca/41/rev/1/movie.mp4")
    let n = 0
    for await (const c of lido.stream) n += (c as Buffer).length
    expect(n).toBe(total)
    expect(lido.meta.contentType).toBe("video/mp4")
    expect(lido.meta.etag).toMatch(/-\d+$/) // ETag composto de multipart
  })

  it("estouro de limite no meio de um multipart aborta o upload (sem parcial)", async () => {
    const driver = criarDriver()
    await expect(
      driver.put("peca/42/rev/1/grande.bin", fluxoDeChunks(LIMITE + 1024, 64 * 1024)),
    ).rejects.toThrow(/limite/)
    expect(await driver.stat("peca/42/rev/1/grande.bin")).toBeNull()
  })

  it("urlAssinada devolve presigned V4 com X-Amz-Signature e credencial do bucket", () => {
    const driver = criarDriver()
    const url = driver.urlAssinada!("peca/1/rev/1/final.mp4", 60)
    expect(url).toContain("X-Amz-Signature=")
    expect(url).toContain("X-Amz-Expires=60")
    expect(url).toContain("/marketing-global/peca/1/rev/1/final.mp4")
  })

  it("list pagina via ListObjectsV2 (prefixo)", async () => {
    const driver = criarDriver()
    for (let i = 1; i <= 3; i++) {
      await driver.put(`peca/43/rev/${i}/f.mp4`, Readable.from([Buffer.from(`v${i}`)]))
    }
    const itens = await driver.list("peca/43/rev/")
    expect(itens.map((m) => m.chave)).toEqual([
      "peca/43/rev/1/f.mp4",
      "peca/43/rev/2/f.mp4",
      "peca/43/rev/3/f.mp4",
    ])
  })
})
