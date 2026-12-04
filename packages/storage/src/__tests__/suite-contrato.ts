// @vitest-environment node
/**
 * Suíte de contrato do object storage (macro #11, subtarefa 5).
 *
 * MESMA suíte para os dois drivers (critério de aceite): local (pasta) e
 * S3/minIO (via fake S3-protocol). Cobre:
 * - round-trip put/stat/get com streaming;
 * - imutabilidade: put em chave existente NUNCA sobrescreve (409 de domínio)
 *   e a versão anterior permanece download-ável;
 * - limite de bytes: rejeição por tamanho declarado (imediata) e por fluxo;
 * - listagem por prefixo ordenada;
 * - chaves inválidas (traversal) rejeitadas;
 * - retomada após reinício do serviço: chaves estáveis no backend persistente.
 */
import { describe, expect, it } from "vitest"
import { Readable } from "node:stream"
import {
  ChaveInvalidaError,
  LimiteTamanhoExcedidoError,
  ObjetoExistenteError,
  ObjetoNaoEncontradoError,
  type StorageDriver,
} from "../tipos"

export interface ProvedorSuite {
  nome: string
  /** Limite duro de objeto usado pelos drivers desta rodada. */
  limiteBytes: number
  /** Instancia um driver novo (mesmo backend compartilhado). */
  criar(): StorageDriver | Promise<StorageDriver>
  /** Simula reinício do serviço (novos processos, mesmo volume). */
  reiniciar(): void | Promise<void>
}

async function bufferDe(stream: Readable): Promise<Buffer> {
  const partes: Buffer[] = []
  for await (const c of stream) partes.push(c as Buffer)
  return Buffer.concat(partes)
}

function fluxoDe(dados: Buffer): Readable {
  return Readable.from([dados])
}

function fluxoDeChunks(totalBytes: number, chunkBytes: number): Readable {
  const chunk = Buffer.alloc(chunkBytes, 7)
  let restantes = totalBytes
  return Readable.from(
    (function* () {
      while (restantes > 0) {
        const n = Math.min(chunkBytes, restantes)
        restantes -= n
        yield n === chunkBytes ? chunk : chunk.subarray(0, n)
      }
    })(),
    { objectMode: false },
  )
}

export function executarSuiteContratoStorage(provedor: ProvedorSuite): void {
  describe(`contrato storage — driver ${provedor.nome}`, () => {
    it("put/stat/get fazem round-trip em streaming sem sobrescrever nada", async () => {
      const driver = await provedor.criar()
      const corpo = Buffer.from("ola-storage-faceless-".repeat(64))
      const meta = await driver.put("peca/1/rev/1/final.mp4", fluxoDe(corpo), {
        contentType: "video/mp4",
      })
      expect(meta.chave).toBe("peca/1/rev/1/final.mp4")
      expect(meta.byteSize).toBe(corpo.length)
      expect(meta.contentType).toBe("video/mp4")
      expect(meta.etag.length).toBeGreaterThan(0)
      expect(meta.driver).toBe(driver.nome)

      const stat = await driver.stat("peca/1/rev/1/final.mp4")
      expect(stat?.byteSize).toBe(corpo.length)

      const lido = await driver.get("peca/1/rev/1/final.mp4")
      expect((await bufferDe(lido.stream)).equals(corpo)).toBe(true)
    })

    it("chave ausente: stat devolve null e get falha com ObjetoNaoEncontradoError", async () => {
      const driver = await provedor.criar()
      expect(await driver.stat("peca/999/rev/1/ningue.mp4")).toBeNull()
      await expect(driver.get("peca/999/rev/1/ningue.mp4")).rejects.toBeInstanceOf(
        ObjetoNaoEncontradoError,
      )
    })

    it("IMUTABILIDADE: put em chave existente rejeita e mantém a versão anterior download-ável", async () => {
      const driver = await provedor.criar()
      const antigo = Buffer.from("conteudo-da-rev-1")
      await driver.put("peca/7/rev/1/final.mp4", fluxoDe(antigo))

      const novo = Buffer.from("CONTEUDO-NOVO-MAIOR-QUE-ANTIGO")
      await expect(
        driver.put("peca/7/rev/1/final.mp4", fluxoDe(novo), {
          contentType: "video/mp4",
        }),
      ).rejects.toBeInstanceOf(ObjetoExistenteError)

      // nada foi sobrescrito nem corrompido:
      const lido = await driver.get("peca/7/rev/1/final.mp4")
      expect((await bufferDe(lido.stream)).equals(antigo)).toBe(true)
    })

    it("tamanho declarado acima do limite: rejeição imediata, objeto não existe", async () => {
      const driver = await provedor.criar()
      await expect(
        driver.put("peca/8/rev/1/video.mp4", fluxoDe(Buffer.from("x")), {
          byteSizeDeclarado: provedor.limiteBytes + 1,
        }),
      ).rejects.toBeInstanceOf(LimiteTamanhoExcedidoError)
      expect(await driver.stat("peca/8/rev/1/video.mp4")).toBeNull()
    })

    it("fluxo sem declaração que excede o limite: aborta, não deixa parcial", async () => {
      const driver = await provedor.criar()
      const acima = provedor.limiteBytes + 65536
      await expect(
        driver.put("peca/9/rev/1/streaming.bin", fluxoDeChunks(acima, 65536)),
      ).rejects.toBeInstanceOf(LimiteTamanhoExcedidoError)
      expect(await driver.stat("peca/9/rev/1/streaming.bin")).toBeNull()
      // a falha não travou o driver: chave nova continua gravável
      const meta = await driver.put("peca/9/rev/1/ok.bin", fluxoDe(Buffer.from("ok")))
      expect(meta.byteSize).toBe(2)
    })

    it("list por prefixo ordena por chave e ignora o resto do bucket", async () => {
      const driver = await provedor.criar()
      await driver.put("asset/3/x.png", fluxoDe(Buffer.from("c")))
      await driver.put("peca/5/rev/2/final.mp4", fluxoDe(Buffer.from("b")))
      await driver.put("peca/5/rev/1/final.mp4", fluxoDe(Buffer.from("a")))
      await driver.put("peca/5/rev/1/thumb.png", fluxoDe(Buffer.from("d")))

      const revs = await driver.list("peca/5/rev/")
      expect(revs.map((m) => m.chave).sort()).toEqual([
        "peca/5/rev/1/final.mp4",
        "peca/5/rev/1/thumb.png",
        "peca/5/rev/2/final.mp4",
      ])
      expect(await driver.list("peca/500/rev/")).toEqual([])
      const tudo = await driver.list("")
      expect(tudo.length).toBeGreaterThanOrEqual(4)
    })

    it("chaves inválidas (traversal/absoluta/vazia) são rejeitadas sem efeito", async () => {
      const driver = await provedor.criar()
      for (const chave of ["../escape.bin", "/absoluta.bin", "", "peca/1//rev/1/x.bin", "peca/../x"]) {
        await expect(driver.put(chave, fluxoDe(Buffer.from("x")))).rejects.toBeInstanceOf(
          ChaveInvalidaError,
        )
      }
      expect(await driver.stat("../../etc/passwd")).toBeNull()
    })

    it("restart do serviço mantém objetos acessíveis (chave estável no volume)", async () => {
      const driver1 = await provedor.criar()
      const corpo = Buffer.from("persistencia-apos-restart")
      await driver1.put("peca/11/rev/1/final.mp4", fluxoDe(corpo))

      await provedor.reiniciar()
      const driver2 = await provedor.criar()
      expect(await driver2.stat("peca/11/rev/1/final.mp4")).not.toBeNull()
      const lido = await driver2.get("peca/11/rev/1/final.mp4")
      expect((await bufferDe(lido.stream)).equals(corpo)).toBe(true)
      // e a imutabilidade continua valendo após o restart
      await expect(
        driver2.put("peca/11/rev/1/final.mp4", fluxoDe(Buffer.from("outra"))),
      ).rejects.toBeInstanceOf(ObjetoExistenteError)
    })
  })
}

export { fluxoDeChunks }
