// @vitest-environment node
/**
 * Critério de aceite (macro #11, subtarefa 5): upload de arquivo de 500MB
 * conclui com sucesso com uso de memória do processo LIMITADO (sem buffer
 * inteiro em RAM); acima de 500MB → rejeição clara (LimiteTamanhoExcedido,
 * mapeado a 413 na API).
 *
 * Executa sobre o driver local (o backend determinístico disponível em CI;
 * o driver S3 compartilha a MESMA suíte de contrato e o mesmo contador de
 * limite em streaming — ver driver-s3.contract.spec.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createReadStream, createWriteStream } from "node:fs"
import { join, resolve } from "node:path"
import { LocalDriver } from "../local"

const MB = 1024 * 1024
const LIMITE = 500 * MB
const RAIZ = resolve(__dirname, "../.tmp-test")

let diretorio = ""
let caminhoFonte = ""

beforeAll(async () => {
  await rm(RAIZ, { recursive: true, force: true }).catch(() => undefined)
  await mkdir(RAIZ, { recursive: true })
  diretorio = await mkdtemp(join(RAIZ, "quinhentos-"))
  // fonte real de 500MB em disco (arquivo de teste, removido no afterAll)
  caminhoFonte = join(diretorio, "fonte.bin")
  const chunk = Buffer.alloc(MB, 3) // 1MB
  await new Promise<void>((resolver, rejeitar) => {
    const out = createWriteStream(caminhoFonte)
    out.on("finish", resolver)
    out.on("error", rejeitar)
    for (let i = 0; i < 500; i++) out.write(chunk)
    out.end()
  })
}, 120_000)

afterAll(async () => {
  await rm(diretorio, { recursive: true, force: true })
})

describe("upload de 500MB (limite duro da fábrica)", () => {
  it(
    "conclui com sucesso e memória do processo limitada (O(chunk), sem buffer integral)",
    async () => {
      const driver = new LocalDriver({ diretorioRaiz: join(diretorio, "storage"), maxBytes: LIMITE })
      const linhaBase = process.memoryUsage().heapUsed
      let picoHeap = linhaBase
      const fonte = createReadStream(caminhoFonte, { highWaterMark: 64 * 1024 })
      const amostrador = setInterval(() => {
        const { heapUsed } = process.memoryUsage()
        if (heapUsed > picoHeap) picoHeap = heapUsed
      }, 10)
      try {
        const meta = await driver.put("peca/500/rev/1/video-master.mp4", fonte, {
          contentType: "video/mp4",
        })
        expect(meta.byteSize).toBe(LIMITE)
        expect(meta.etag).toHaveLength(64) // sha256 hex do stream
      } finally {
        clearInterval(amostrador)
      }
      const deltaPico = picoHeap - linhaBase
      // 500MB de arquivo jamais podem virar 500MB de heap: margem de 96MB
      // cobre buffers do próprio stream (highWaterMark 64KB × estágios).
      expect(deltaPico).toBeLessThan(96 * MB)
      // download round-trip
      const lido = await driver.get("peca/500/rev/1/video-master.mp4")
      let total = 0
      for await (const c of lido.stream) total += (c as Buffer).length
      expect(total).toBe(LIMITE)
    },
    240_000,
  )

  it("500MB + 1 byte com tamanho declarado → rejeição imediata, nada é gravado", async () => {
    const driver = new LocalDriver({ diretorioRaiz: join(diretorio, "storage2"), maxBytes: LIMITE })
    await expect(
      driver.put("peca/501/rev/1/video.mp4", createReadStream(caminhoFonte), {
        byteSizeDeclarado: LIMITE + 1,
      }),
    ).rejects.toMatchObject({ name: "LimiteTamanhoExcedidoError", maxBytes: LIMITE })
    expect(await driver.stat("peca/501/rev/1/video.mp4")).toBeNull()
  })

  it("500MB + 1 byte SEM declaração → aborta no stream e não deixa objeto parcial", async () => {
    const driver = new LocalDriver({ diretorioRaiz: join(diretorio, "storage3"), maxBytes: LIMITE })
    // fonte com 1 byte a mais que o limite
    const fonteMaior = join(diretorio, "fonte-maior.bin")
    await rm(fonteMaior, { force: true })
    await new Promise<void>((resolver, rejeitar) => {
      const out = createWriteStream(fonteMaior)
      out.on("finish", resolver)
      out.on("error", rejeitar)
      const chunk = Buffer.alloc(MB, 3)
      for (let i = 0; i < 500; i++) out.write(chunk)
      out.end(Buffer.from("x")) // +1 byte
    })
    await expect(
      driver.put("peca/502/rev/1/video.mp4", createReadStream(fonteMaior)),
    ).rejects.toThrow(/limite/i)
    expect(await driver.stat("peca/502/rev/1/video.mp4")).toBeNull()
    await rm(fonteMaior, { force: true })
  }, 180_000)

  it("regenerar não sobrescreve: rev 1 permanece e rev 2 é a cópia nova (fluxo da fábrica)", async () => {
    const driver = new LocalDriver({ diretorioRaiz: join(diretorio, "storage4"), maxBytes: LIMITE })
    await writeFile(join(diretorio, "r1.bin"), Buffer.alloc(2 * MB, 1))
    await driver.put(
      "peca/503/rev/1/video.mp4",
      createReadStream(join(diretorio, "r1.bin")),
    )
    await expect(
      driver.put("peca/503/rev/1/video.mp4", createReadStream(caminhoFonte)),
    ).rejects.toThrow(/sobrescrita|existe/i)
    const anterior = await driver.get("peca/503/rev/1/video.mp4")
    let n = 0
    for await (const c of anterior.stream) n += (c as Buffer).length
    expect(n).toBe(2 * MB) // rev anterior intacta
    await driver.put("peca/503/rev/2/video.mp4", createReadStream(caminhoFonte))
    const duas = await driver.list("peca/503/rev/")
    expect(duas.map((m) => m.chave)).toEqual([
      "peca/503/rev/1/video.mp4",
      "peca/503/rev/2/video.mp4",
    ])
  }, 180_000)
})
