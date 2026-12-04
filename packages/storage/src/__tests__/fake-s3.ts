// @vitest-environment node
/**
 * Fake S3 para a suíte de contrato (macro #11, subtarefa 5).
 *
 * Subconjunto do protocolo S3 (path-style) que o S3Driver exercita, com
 * DISK BACKED (sem buffer integral em RAM) e versionamento de bucket
 * habilitável — mesmo comportamento que se espera do minIO no compose:
 * - PUT/HEAD/GET objeto; GET ?list-type=2&prefix=;
 * - Multipart: POST ?uploads / PUT ?partNumber&uploadId / POST ?uploadId /
 *   DELETE ?uploadId;
 * - PUT ?versioning (registro); sobrescrita mantém versões anteriores.
 *
 * Exige `Authorization: AWS4-HMAC-SHA256 ...` em toda requisição (o contrato
 * do driver inclui assinatura V4) e conta as requisições assinadas.
 */
import { createHash, randomUUID } from "node:crypto"
import {
  createReadStream,
  createWriteStream,
} from "node:fs"
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat as fsStat,
  writeFile,
  appendFile,
} from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join, resolve } from "node:path"

interface ObjetoFake {
  caminho: string
  byteSize: number
  etag: string
  contentType: string
  ultimoModificado: string
}

export class FakeS3Server {
  readonly diretorio: string
  private readonly servidor: Server
  private readonly objetos = new Map<string, ObjetoFake>()
  private readonly uploads = new Map<
    string,
    { chave: string; dir: string; contentType?: string }
  >()
  private versioningHabilitado = false
  requisicoesAssinadas = 0
  requisicoesSemAssinatura = 0
  private pronto!: Promise<void>
  private portaInterna = 0

  constructor(diretorioRaiz: string) {
    this.diretorio = diretorioRaiz
    this.servidor = createServer((req, res) => {
      void this.tratar(req, res).catch((erro) => {
        res.statusCode = 500
        res.end(String(erro))
      })
    })
  }

  static async criar(): Promise<FakeS3Server> {
    const dir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "fake-s3-"))
    const fake = new FakeS3Server(dir)
    await fake.iniciar()
    return fake
  }

  async iniciar(): Promise<void> {
    await new Promise<void>((resolver) => this.servidor.listen(0, "127.0.0.1", resolver))
    this.portaInterna = (this.servidor.address() as AddressInfo).port
    this.pronto = Promise.resolve()
  }

  async parar(): Promise<void> {
    await new Promise<void>((resolver) => this.servidor.close(() => resolver()))
    await rm(this.diretorio, { recursive: true, force: true })
  }

  get endpoint(): string {
    return `http://127.0.0.1:${this.portaInterna}`
  }

  get bucketTemVersionamento(): boolean {
    return this.versioningHabilitado
  }

  private chaveDaUrl(url: URL): string {
    // path-style: /{bucket}/{chave...}
    const semBucket = url.pathname.replace(/^\/[^/]+\/?/, "/").replace(/^\/+/, "")
    return decodeURIComponent(semBucket)
  }

  private caminhoArquivo(chave: string): string {
    return resolve(this.diretorio, "objects", ...chave.split("/"))
  }

  private async tratar(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const auth = req.headers["authorization"]
    if (typeof auth === "string" && auth.startsWith("AWS4-HMAC-SHA256")) {
      this.requisicoesAssinadas++
    } else {
      this.requisicoesSemAssinatura++
      res.statusCode = 403
      res.end("<Error><Code>AccessDenied</Code></Error>")
      return
    }
    const url = new URL(req.url ?? "/", this.endpoint)
    const chave = this.chaveDaUrl(url)
    const metodo = req.method ?? "GET"

    // ?versioning no bucket (PUT /{bucket}?versioning)
    if (url.searchParams.has("versioning") && metodo === "PUT") {
      const corpo = await this.lerCorpo(req, join(this.diretorio, `vers-${randomUUID()}`))
      if (/<Status>Enabled<\/Status>/.test(corpo)) this.versioningHabilitado = true
      res.statusCode = 200
      res.end()
      return
    }

    // ListObjectsV2: GET /{bucket}?list-type=2&prefix=
    if (chave === "" && metodo === "GET") {
      const prefixo = url.searchParams.get("prefix") ?? ""
      const itens: string[] = []
      for (const [k, meta] of [...this.objetos.entries()].sort()) {
        if (!k.startsWith(prefixo)) continue
        itens.push(
          `<Contents><Key>${k}</Key><LastModified>${meta.ultimoModificado}</LastModified><ETag>&quot;${meta.etag}&quot;</ETag><Size>${meta.byteSize}</Size></Contents>`,
        )
      }
      res.statusCode = 200
      res.setHeader("content-type", "application/xml")
      res.end(
        `<?xml version="1.0"?><ListBucketResult><Name>bucket</Name><IsTruncated>false</IsTruncated>${itens.join("")}</ListBucketResult>`,
      )
      return
    }

    // Multipart lifecycle
    const uploadId = url.searchParams.get("uploadId") ?? undefined
    const partNumber = url.searchParams.get("partNumber") ?? undefined

    if (metodo === "POST" && !uploadId && url.searchParams.has("uploads")) {
      const id = randomUUID()
      this.uploads.set(id, {
        chave,
        dir: join(this.diretorio, "up", id),
        contentType: (req.headers["content-type"] as string) ?? "application/octet-stream",
      })
      await mkdir(join(this.diretorio, "up", id), { recursive: true })
      res.statusCode = 200
      res.setHeader("content-type", "application/xml")
      res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
      return
    }
    if (metodo === "PUT" && uploadId && partNumber) {
      const up = this.uploads.get(uploadId)
      if (!up) {
        res.statusCode = 404
        res.end("<Error><Code>NoSuchUpload</Code></Error>")
        return
      }
      const destino = join(up.dir, `${partNumber}.part`)
      const hash = createHash("sha256")
      let tamanho = 0
      await new Promise<void>((resolver, rejeitar) => {
        const out = createWriteStream(destino)
        req.on("data", (c: Buffer) => {
          hash.update(c)
          tamanho += c.length
        })
        req.pipe(out)
        out.on("finish", resolver)
        req.on("error", rejeitar)
      })
      res.statusCode = 200
      res.setHeader("etag", `"${hash.digest("hex")}"`)
      res.end()
      return
    }
    if (metodo === "POST" && uploadId) {
      const up = this.uploads.get(uploadId)
      if (!up) {
        res.statusCode = 404
        res.end("<Error><Code>NoSuchUpload</Code></Error>")
        return
      }
      const xml = await this.lerCorpo(req, join(this.diretorio, `cmp-${randomUUID()}`))
      const nums = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]))
      await this.registrarVersao(chave)
      const destino = this.caminhoArquivo(chave)
      await mkdir(dirname(destino), { recursive: true })
      const tmpFinal = `${destino}.merge-${randomUUID()}`
      const out = createWriteStream(tmpFinal)
      const hash = createHash("sha256")
      let total = 0
      for (const n of nums.sort((a, b) => a - b)) {
        const parte = join(up.dir, `${n}.part`)
        const dados = await readFile(parte)
        hash.update(dados)
        total += dados.length
        out.write(dados)
      }
      await new Promise<void>((resolver) => out.end(resolver))
      await rename(tmpFinal, destino)
      await rm(up.dir, { recursive: true, force: true })
      this.uploads.delete(uploadId)
      const etag = `${hash.digest("hex")}-${nums.length}`
      this.objetos.set(chave, {
        caminho: destino,
        byteSize: total,
        etag,
        contentType:
          up.contentType ??
          (req.headers["content-type"] as string) ??
          "application/octet-stream",
        ultimoModificado: new Date().toISOString(),
      })
      res.statusCode = 200
      res.setHeader("content-type", "application/xml")
      res.end(`<CompleteMultipartUploadResult><ETag>&quot;${etag}&quot;</ETag></CompleteMultipartUploadResult>`)
      return
    }
    if (metodo === "DELETE" && uploadId) {
      const up = this.uploads.get(uploadId)
      if (up) {
        await rm(up.dir, { recursive: true, force: true })
        this.uploads.delete(uploadId)
      }
      res.statusCode = 204
      res.end()
      return
    }

    // Objeto simples
    if (metodo === "PUT") {
      await this.registrarVersao(chave)
      const destino = this.caminhoArquivo(chave)
      await mkdir(dirname(destino), { recursive: true })
      const tmp = `${destino}.put-${randomUUID()}`
      const hash = createHash("sha256")
      let tamanho = 0
      await new Promise<void>((resolver, rejeitar) => {
        const s = createWriteStream(tmp)
        req.on("data", (c: Buffer) => {
          hash.update(c)
          tamanho += c.length
        })
        req.pipe(s)
        s.on("finish", resolver)
        req.on("error", rejeitar)
      })
      await rename(tmp, destino)
      const etag = hash.digest("hex")
      this.objetos.set(chave, {
        caminho: destino,
        byteSize: tamanho,
        etag,
        contentType: (req.headers["content-type"] as string) ?? "application/octet-stream",
        ultimoModificado: new Date().toISOString(),
      })
      res.statusCode = 200
      res.setHeader("etag", `"${etag}"`)
      res.end()
      return
    }
    if (metodo === "HEAD" || metodo === "GET") {
      const obj = this.objetos.get(chave)
      let st: Awaited<ReturnType<typeof fsStat>> | null = null
      try {
        st = await fsStat(obj ? obj.caminho : this.caminhoArquivo(chave))
      } catch {
        st = null
      }
      if (!obj || !st) {
        res.statusCode = 404
        if (metodo === "GET") res.end("<Error><Code>NoSuchKey</Code></Error>")
        else res.end()
        return
      }
      res.statusCode = 200
      res.setHeader("content-length", String(obj.byteSize))
      res.setHeader("content-type", obj.contentType)
      res.setHeader("etag", `"${obj.etag}"`)
      res.setHeader("last-modified", new Date(obj.ultimoModificado).toUTCString())
      if (metodo === "HEAD") {
        res.end()
        return
      }
      createReadStream(obj.caminho).pipe(res)
      return
    }

    res.statusCode = 405
    res.end("<Error><Code>MethodNotAllowed</Code></Error>")
  }

  /** Versão anterior vai para o histórico (semântica de bucket versioned). */
  private async registrarVersao(chave: string): Promise<void> {
    const atual = this.objetos.get(chave)
    if (!atual) return
    await mkdir(join(this.diretorio, "versions"), { recursive: true })
    await appendFile(
      join(this.diretorio, "versions", `${chave.replace(/\//g, "__")}.jsonl`),
      JSON.stringify({ versionId: randomUUID(), ...atual }) + "\n",
    ).catch(() => undefined)
  }

  private async lerCorpo(
    req: import("node:http").IncomingMessage,
    tmp: string,
  ): Promise<string> {
    await new Promise<void>((resolver, rejeitar) => {
      const out = createWriteStream(tmp)
      req.pipe(out)
      out.on("finish", resolver)
      req.on("error", rejeitar)
    })
    const texto = (await readFile(tmp, "utf8")).toString()
    await rm(tmp, { force: true })
    return texto
  }

  /** Permite ao teste inspecionar a lista crua (paranoia de contrato). */
  async listarChaves(): Promise<string[]> {
    return [...this.objetos.keys()]
  }

  /** Simula reinício do serviço: mesmo disco, estado re-idratado. */
  async reiniciar(): Promise<void> {
    await new Promise<void>((resolver) => this.servidor.close(() => resolver()))
    this.objetos.clear()
    await this.iniciar()
    // re-idrata o índice a partir do disco (chave estável em volume persistente)
    const base = join(this.diretorio, "objects")
    const andar = async (dir: string, rel: string): Promise<void> => {
      let nomes: string[]
      try {
        nomes = await readdir(dir)
      } catch {
        return
      }
      for (const n of nomes) {
        const absoluto = join(dir, n)
        const r = rel ? `${rel}/${n}` : n
        const st = await fsStat(absoluto).catch(() => null)
        if (!st) continue
        if (st.isDirectory()) await andar(absoluto, r)
        else {
          this.objetos.set(r, {
            caminho: absoluto,
            byteSize: st.size,
            etag: "reidratado",
            contentType: "application/octet-stream",
            ultimoModificado: st.mtime.toISOString(),
          })
        }
      }
    }
    await andar(base, "")
  }
}
