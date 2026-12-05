// @vitest-environment node
/**
 * StorageService (macro #11, subtarefa 5) — regras de domínio sobre o
 * `@biblioteca-global/storage`:
 * - chave canônica `peca/{id}/rev/{N}/{arquivo}` com rev auto-incrementada
 *   (regenerar ⇒ rev_N+1, NUNCA sobrescreve; rev anterior segue baixável);
 * - `asset/{id}/{arquivo}` imutável (repetição → ObjetoExistenteError);
 * - restart do serviço (nova instância, mesmo volume) mantém chaves estáveis.
 *
 * Driver local em pasta temporária DENTRO do worktree (disco, sem mock de
 * FS) — o contrato completo dos dois drivers roda em packages/storage.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Readable } from "node:stream"
import { ObjetoExistenteError } from "@biblioteca-global/storage"
import { StorageService } from "../storage.service"
import type { EnvService } from "../../../config/env.service"

// Subdiretório PRÓPRIO: o `rm(RAIZ)` do beforeAll/afterAll roda em fork
// concorrente ao do storage.controller.spec.ts — compartilhar a raiz apaga
// fixtures um do outro (corrida observada no gate, 2026-12-05).
const RAIZ = resolve(__dirname, "../.tmp-test/service")
let diretorio = ""

function envFake(dir: string): EnvService {
  return {
    storageDriver: "local",
    storageDir: dir,
    storageMaxBytes: 500 * 1024 * 1024,
    storagePartBytes: 16 * 1024 * 1024,
    storagePresignedTtlSegundos: 3600,
  } as unknown as EnvService
}

function fluxo(texto: string): Readable {
  return Readable.from([Buffer.from(texto, "utf8")])
}

async function textoDe(stream: Readable): Promise<string> {
  const partes: Buffer[] = []
  for await (const c of stream) partes.push(c as Buffer)
  return Buffer.concat(partes).toString("utf8")
}

function novoServico(dir = diretorio): StorageService {
  return new StorageService(envFake(dir))
}

beforeAll(async () => {
  await rm(RAIZ, { recursive: true, force: true }).catch(() => undefined)
  await mkdir(RAIZ, { recursive: true })
  diretorio = await mkdtemp(join(RAIZ, "api-"))
})

afterAll(async () => {
  await rm(RAIZ, { recursive: true, force: true })
})

describe("StorageService — versionamento imutável peca/rev_N", () => {
  it("primeira gravação de uma peça cai em rev 1 com chave canônica", async () => {
    const service = novoServico()
    const r = await service.gravarPeca(101, "final.mp4", fluxo("arte-v1"), "video/mp4")
    expect(r.chave).toBe("peca/101/rev/1/final.mp4")
    expect(r.rev).toBe(1)
    expect(r.byteSize).toBe(Buffer.byteLength("arte-v1"))
    expect(r.contentType).toBe("video/mp4")
  })

  it("regenerar CRIA rev_N+1 e nunca sobrescreve: rev anterior continua baixável", async () => {
    const service = novoServico()
    await service.gravarPeca(102, "final.mp4", fluxo("rev-um"), "video/mp4")
    const segunda = await service.gravarPeca(102, "final.mp4", fluxo("rev-dois"), "video/mp4")
    expect(segunda.rev).toBe(2)
    expect(segunda.chave).toBe("peca/102/rev/2/final.mp4")

    // rev 1 intacta (conteúdo original, não a nova)
    const v1 = await service.baixar("peca/102/rev/1/final.mp4")
    expect(await textoDe(v1.stream)).toBe("rev-um")
    const v2 = await service.baixar("peca/102/rev/2/final.mp4")
    expect(await textoDe(v2.stream)).toBe("rev-dois")

    // e a terceira vai para rev 3 (a próxima livre, não repete número)
    const terceira = await service.gravarPeca(103, "x.png", fluxo("z"), "image/png")
    expect(terceira.rev).toBe(1) // peça diferente: começa em 1
    const ainda102 = await service.gravarPeca(102, "thumb.png", fluxo("t"), "image/png")
    expect(ainda102.chave).toBe("peca/102/rev/3/thumb.png")
  })

  it("repetição direta no mesmo nível do driver é recusada (ObjetoExistenteError)", async () => {
    const service = novoServico()
    await service.gravarAsset(201, "broll.mp4", fluxo("a"), "video/mp4")
    await expect(
      service.gravarAsset(201, "broll.mp4", fluxo("b"), "video/mp4"),
    ).rejects.toBeInstanceOf(ObjetoExistenteError)
    const mantida = await service.baixar("asset/201/broll.mp4")
    expect(await textoDe(mantida.stream)).toBe("a")
  })

  it("nome de arquivo hostil é sanitizado antes de virar chave", async () => {
    const service = novoServico()
    const r = await service.gravarPeca(104, "../../etc/passwd", fluxo("x"), "text/plain")
    expect(r.chave).toBe("peca/104/rev/1/passwd")
  })

  it("tamanho acima de 500MiB declared → rejeição sem gravar (413 na API)", async () => {
    const service = novoServico()
    await expect(
      service.gravarPeca(105, "gigante.mp4", fluxo("x"), "video/mp4", 500 * 1024 * 1024 + 1),
    ).rejects.toThrow(/limite/i)
    expect(await service.estatisticas("peca/105/rev/1/gigante.mp4")).toBeNull()
  })

  it("restart do serviço (instância nova, mesmo volume) não perde objetos", async () => {
    const antes = novoServico()
    await antes.gravarPeca(106, "final.mp4", fluxo("persistida"), "video/mp4")

    const depois = novoServico() // simula processo renascido
    const achado = await depois.baixar("peca/106/rev/1/final.mp4")
    expect(await textoDe(achado.stream)).toBe("persistida")
    const proxima = await depois.gravarPeca(106, "final.mp4", fluxo("nova"), "video/mp4")
    expect(proxima.rev).toBe(2) // continua contando de onde parou
  })

  it("urlDeAcesso: local cai para proxy interno; s3 usaria presigned", async () => {
    const service = novoServico()
    await service.gravarPeca(107, "a.mp4", fluxo("q"), "video/mp4")
    const url = service.urlDeAcesso("peca/107/rev/1/a.mp4")
    expect(url).toBe("/api/storage/objeto?chave=peca%2F107%2Frev%2F1%2Fa.mp4")
  })

  it("lista revs de uma peça (prefixo canônico)", async () => {
    const service = novoServico()
    const itens = await service.listar("peca/102/rev/")
    expect(itens.map((m) => m.chave)).toEqual([
      "peca/102/rev/1/final.mp4",
      "peca/102/rev/2/final.mp4",
      "peca/102/rev/3/thumb.png",
    ])
  })
})
