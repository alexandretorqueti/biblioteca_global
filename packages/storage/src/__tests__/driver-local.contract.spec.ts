// @vitest-environment node
/**
 * LocalDriver × suíte de contrato (macro #11, subtarefa 5).
 * Backend: pasta temporária dentro do próprio repositório (disco, nunca
 * memória) — "restart" = novo driver apontando para o mesmo diretório.
 */
import { afterAll, beforeAll } from "vitest"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { LocalDriver } from "../local"
import { executarSuiteContratoStorage, fluxoDeChunks } from "./suite-contrato"
import { Readable } from "node:stream"
import { expect, it, describe } from "vitest"

const RAIZ = resolve(__dirname, "../.tmp-test")
let diretorio = ""

beforeAll(async () => {
  await mkdir(RAIZ, { recursive: true })
  diretorio = await mkdtemp(join(RAIZ, "local-"))
})

afterAll(async () => {
  await rm(diretorio, { recursive: true, force: true })
})

executarSuiteContratoStorage({
  nome: "local",
  limiteBytes: 4 * 1024 * 1024,
  criar: () => new LocalDriver({ diretorioRaiz: diretorio, maxBytes: 4 * 1024 * 1024 }),
  reiniciar: () => undefined, // disco já é o estado; novo driver = restart
})

describe("LocalDriver — detalhes de implementação", () => {
  it("grava em disco em chunks (sem buffer integral): 32MB num único stream", async () => {
    const driver = new LocalDriver({ diretorioRaiz: diretorio, maxBytes: 64 * 1024 * 1024 })
    const total = 32 * 1024 * 1024
    const antes = process.memoryUsage().heapUsed
    let pico = antes
    const fonte = fluxoDeChunks(total, 1024 * 1024)
    const amostra = setInterval(() => {
      pico = Math.max(pico, process.memoryUsage().heapUsed)
    }, 25)
    try {
      const meta = await driver.put("peca/32/rev/1/grande.bin", fonte, {
        contentType: "application/octet-stream",
      })
      expect(meta.byteSize).toBe(total)
    } finally {
      clearInterval(amostra)
    }
    // RAM limitada: o heap não pode acompanhar os 32MB do arquivo.
    expect(pico - antes).toBeLessThan(32 * 1024 * 1024)
    const lido = await driver.get("peca/32/rev/1/grande.bin")
    let n = 0
    for await (const c of lido.stream) n += (c as Buffer).length
    expect(n).toBe(total)
  })

  it("não deixa arquivo .tmp órfão após rejeição por limite", async () => {
    const driver = new LocalDriver({ diretorioRaiz: diretorio, maxBytes: 1024 * 1024 })
    await expect(
      driver.put("peca/33/rev/1/estouro.bin", fluxoDeChunks(2 * 1024 * 1024, 65536)),
    ).rejects.toThrow(/limite/)
    const sobras = await readdirJoin(`${diretorio}/blobs/peca/33/rev/1`)
    expect(sobras.filter((f) => f.includes("tmp"))).toEqual([])
    expect(sobras).toEqual([])
  })

  it("Readable de arquivo viro put grava objeto de 0 bytes (edge)", async () => {
    const driver = new LocalDriver({ diretorioRaiz: diretorio })
    const meta = await driver.put("asset/0/vazio.txt", Readable.from([]))
    expect(meta.byteSize).toBe(0)
    expect((await driver.stat("asset/0/vazio.txt"))?.byteSize).toBe(0)
  })
})

async function readdirJoin(dir: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises")
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}
