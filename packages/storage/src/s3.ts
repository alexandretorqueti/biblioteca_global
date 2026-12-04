/**
 * S3Driver — object storage pelo PROTOCOLO S3 via HTTP assinado
 * (AWS Signature V4 implementado com node:crypto; sem SDK externo —
 * aponta para minIO ou qualquer endpoint S3-compatível).
 *
 * IMUTABILIDADE: `put` faz HEAD de existência antes de gravar e falha com
 * `ObjetoExistenteError` se a chave já existe (o versionamento do bucket —
 * habilitado no provisionamento — é a rede de segurança por baixo: mesmo em
 * corrida, a versão anterior permanece download-ável por versionId).
 *
 * Streaming: uploads até `multipartLimiarBytes` vão em um PUT (um chunk na
 * RAM); maiores fluem por Multipart Upload — cada peça (default 16MB) é
 * montada, assinada e enviada antes de ler a seguinte. Memória do processo
 * O(partBytes), nunca O(arquivo), mesmo em 500MB. Downloads expõem o stream
 * da resposta HTTP diretamente (nunca buffer).
 */
import {
  createHash,
  createHmac,
} from "node:crypto"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import type { IncomingMessage } from "node:http"
import type { Readable } from "node:stream"
import { validarChave } from "./chaves"
import {
  LimiteTamanhoExcedidoError,
  ObjetoExistenteError,
  ObjetoNaoEncontradoError,
  type MetaObjeto,
  type OpcoesPut,
  type ResultadoGet,
  type StorageDriver,
} from "./tipos"

export interface ConfigS3 {
  /** URL do endpoint (ex.: http://minio:9000). Path-style. */
  endpoint: string
  bucket: string
  region?: string
  accessKeyId: string
  secretAccessKey: string
  /** Limite duro por objeto (default 500MB). */
  maxBytes?: number
  /** Tamanho de cada peça do multipart (default 16MB). */
  partBytes?: number
  /** Acima disto usa multipart (default = partBytes). */
  multipartLimiarBytes?: number
  /** Timeout por requisição, ms (default 120s). */
  timeoutMs?: number
}

const SHA256_VAZIO =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD"

// ------------------------------------------------------------------ helpers

function sha256Hex(dados: string | Buffer): string {
  return createHash("sha256").update(dados).digest("hex")
}

function hmac(chave: Buffer | string, dados: string): Buffer {
  return createHmac("sha256", chave).update(dados, "utf8").digest()
}

function amzDate(agora: Date): { amzDate: string; dateStamp: string } {
  const iso = agora.toISOString().replace(/[:-]|\.\d{3}/g, "") // yyyymmddthhmmssz
  return { amzDate: iso, dateStamp: iso.slice(0, 8) }
}

/** URI-encode estilo AWS (unreserved passa; '/' opcional). */
function uriEncode(componente: string, preserveSlash = false): string {
  let out = ""
  for (const byte of Buffer.from(componente, "utf8")) {
    const char = String.fromCharCode(byte)
    if (/[A-Za-z0-9._~-]/.test(char) || (preserveSlash && char === "/")) {
      out += char
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
    }
  }
  return out
}

function canonicalQuery(
  query: Record<string, string | undefined>,
): string {
  const pares: Array<[string, string]> = []
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) {
      pares.push([uriEncode(k), ""])
    } else {
      pares.push([uriEncode(k), uriEncode(v)])
    }
  }
  pares.sort((a, b) => (a[0] === b[0] ? a[1] < b[1] ? -1 : 1 : a[0] < b[0] ? -1 : 1))
  return pares.map(([k, v]) => `${k}=${v}`).join("&")
}

function xmlUnescape(valor: string): string {
  return valor
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

interface RespostaS3 {
  status: number
  headers: IncomingMessage["headers"]
  /** Stream da resposta — sempre consumido ou destruído pelo chamador. */
  stream: IncomingMessage
}

// -------------------------------------------------------------------- driver

export class S3Driver implements StorageDriver {
  readonly nome = "s3" as const
  private readonly base: URL
  private readonly bucket: string
  private readonly region: string
  private readonly accessKeyId: string
  private readonly secretAccessKey: string
  private readonly maxBytes: number
  private readonly partBytes: number
  private readonly multipartLimiarBytes: number
  private readonly timeoutMs: number

  constructor(config: ConfigS3) {
    this.base = new URL(config.endpoint)
    this.bucket = config.bucket
    this.region = config.region ?? "us-east-1"
    this.accessKeyId = config.accessKeyId
    this.secretAccessKey = config.secretAccessKey
    this.maxBytes = config.maxBytes ?? 524288000
    this.partBytes = config.partBytes ?? 16777216
    this.multipartLimiarBytes =
      config.multipartLimiarBytes ?? this.partBytes
    this.timeoutMs = config.timeoutMs ?? 120_000
    if (!this.bucket || !this.accessKeyId || !this.secretAccessKey) {
      throw new Error("S3Driver: bucket/accessKeyId/secretAccessKey obrigatórios")
    }
  }

  // ------------------------------------------------------------------ sig v4

  /** Assina e dispara uma requisição ao endpoint. */
  private async solicitar(
    metodo: string,
    chaveOuPath: string,
    query: Record<string, string | undefined> = {},
    extraHeaders: Record<string, string> = {},
    corpo?: Buffer,
    payloadHash?: string,
  ): Promise<RespostaS3> {
    const path = chaveOuPath.startsWith("/")
      ? chaveOuPath
      : `/${chaveOuPath}`
    const canonicalUri = uriEncode(path, true)
    const canonicalQs = canonicalQuery(query)
    const host = this.base.host
    const { amzDate, dateStamp } = amzDate2()

    const hashPayload =
      payloadHash ??
      (corpo !== undefined ? sha256Hex(corpo) : metodo === "GET" || metodo === "HEAD" ? SHA256_VAZIO : UNSIGNED_PAYLOAD)

    const cabecalhos: Record<string, string> = {
      host,
      "x-amz-content-sha256": hashPayload,
      "x-amz-date": amzDate,
    }
    for (const [k, v] of Object.entries(extraHeaders)) {
      cabecalhos[k.toLowerCase()] = String(v).trim()
    }
    const nomesAssinados = Object.keys(cabecalhos).sort()
    const canonicalHeaders = nomesAssinados
      .map((h) => `${h}:${cabecalhos[h]!.trim()}\n`)
      .join("")
    const signedHeaders = nomesAssinados.join(";")
    const canonicalRequest = [
      metodo,
      canonicalUri,
      canonicalQs,
      canonicalHeaders,
      signedHeaders,
      hashPayload,
    ].join("\n")
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n")
    const signingKey = hmac(
      hmac(
        hmac(
          hmac(`AWS4${this.secretAccessKey}`, dateStamp),
          this.region,
        ),
        "s3",
      ),
      "aws4_request",
    )
    const signature = hmac(signingKey, stringToSign).toString("hex")

    const url = new URL(this.base.href)
    url.pathname = "/"
    url.search = ""
    const reqUrl = new URL(canonicalUri + (canonicalQs ? `?${canonicalQs}` : ""), url)
    const modulo = reqUrl.protocol === "https:" ? httpsRequest : httpRequest
    const headersFinais: Record<string, string> = {}
    for (const [k, v] of Object.entries(cabecalhos)) headersFinais[k] = v
    headersFinais["host"] = host
    headersFinais["Authorization"] =
      `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    if (corpo !== undefined) headersFinais["content-length"] = String(corpo.length)

    return await new Promise<RespostaS3>((resolver, rejeitar) => {
      const req = modulo(
        reqUrl,
        {
          method: metodo,
          headers: headersFinais,
        },
        (res) => resolver({ status: res.statusCode ?? 0, headers: res.headers, stream: res }),
      )
      req.setTimeout(this.timeoutMs, () => req.destroy(new Error(`timeout S3 (${metodo} ${path})`)))
      req.on("error", rejeitar)
      if (corpo !== undefined) req.end(corpo)
      else req.end()
    })
  }

  private caminho(chave: string): string {
    // Path-style: /{bucket}/{chave}. A codificação canônica acontece em
    // `solicitar` (uriEncode) — aqui a chave validada já é segura.
    return `/${this.bucket}/${validarChave(chave)}`
  }

  // -------------------------------------------------------------------- put

  async put(
    chave: string,
    fonte: Readable,
    opcoes: OpcoesPut = {},
  ): Promise<MetaObjeto> {
    const path = this.caminho(chave)
    const maxBytes = this.maxBytes
    if (
      typeof opcoes.byteSizeDeclarado === "number" &&
      Number.isFinite(opcoes.byteSizeDeclarado) &&
      opcoes.byteSizeDeclarado > maxBytes
    ) {
      throw new LimiteTamanhoExcedidoError(maxBytes)
    }

    // Condição de imutabilidade: a chave não pode existir.
    if (await this.stat(chave)) {
      throw new ObjetoExistenteError(chave)
    }

    const contentType = opcoes.contentType || "application/octet-stream"
    const etag = await this.enviar(path, fonte, contentType, maxBytes)
    return {
      chave,
      byteSize: etag.total,
      contentType,
      etag: etag.etag,
      ultimoModificado: new Date().toISOString(),
      driver: "s3",
    }
  }

  /**
   * Envia o corpo em PUT simples (≤ limiar) ou multipart, lendo `fonte` em
   * peças sequenciais — memória O(partBytes).
   */
  private async enviar(
    path: string,
    fonte: Readable,
    contentType: string,
    maxBytes: number,
  ): Promise<{ etag: string; total: number }> {
    // Lê a primeira peça. Se a fonte couber aqui, é PUT simples.
    const primeira = await lerChunkes(fonte, this.partBytes, maxBytes, maxBytes)
    if (primeira.terminou && primeira.buffer.length <= this.multipartLimiarBytes) {
      const res = await this.solicitar(
        "PUT",
        path,
        {},
        { "content-type": contentType },
        primeira.buffer,
      )
      await escotar(res)
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`S3 PUT falhou (${res.status}) em ${path}`)
      }
      return { etag: normalizarEtag(res.headers["etag"]), total: primeira.buffer.length }
    }

    // Multipart: create → partes sequenciais → complete.
    const ini = await this.solicitar("POST", path, { uploads: undefined }, { "content-type": contentType })
    const iniCorpo = await lerTexto(ini.stream)
    if (ini.status < 200 || ini.status >= 300) {
      throw new Error(`S3 CreateMultipartUpload falhou (${ini.status}): ${iniCorpo.slice(0, 200)}`)
    }
    const uploadId = /<UploadId>([^<]+)</.exec(iniCorpo)?.[1]
    if (!uploadId) throw new Error("S3 CreateMultipartUpload sem UploadId")

    let total = primeira.buffer.length
    const partes: Array<{ numero: number; etag: string }> = []
    try {
      partes.push(
        await this.enviarParte(path, uploadId, 1, primeira.buffer),
      )
      let numero = 2
      while (!fonte.readableEnded) {
        const pedaco = await lerChunkes(fonte, this.partBytes, maxBytes - total, maxBytes)
        if (pedaco.buffer.length === 0) break
        total += pedaco.buffer.length
        if (total > maxBytes) throw new LimiteTamanhoExcedidoError(maxBytes)
        partes.push(await this.enviarParte(path, uploadId, numero++, pedaco.buffer))
        if (pedaco.terminou) break
      }
    } catch (erro) {
      // Não deixar upload órfão nem objeto parcial.
      await this.solicitar("DELETE", path, { uploadId }).then((r) => escotar(r)).catch(() => undefined)
      fonte.destroy()
      throw erro
    }
    if (total > maxBytes) {
      await this.solicitar("DELETE", path, { uploadId }).then((r) => escotar(r)).catch(() => undefined)
      throw new LimiteTamanhoExcedidoError(maxBytes)
    }

    const xml = completarXml(partes)
    const fim = await this.solicitar("POST", path, { uploadId }, {}, Buffer.from(xml, "utf8"))
    const fimCorpo = await lerTexto(fim.stream)
    if (fim.status < 200 || fim.status >= 300) {
      throw new Error(`S3 CompleteMultipartUpload falhou (${fim.status}): ${fimCorpo.slice(0, 200)}`)
    }
    const etag = normalizarEtag(
      /<ETag>"?([^"<]+)"?<\/ETag>/.exec(fimCorpo)?.[1] ?? `multi-${partes.length}`,
    )
    return { etag, total }
  }

  private async enviarParte(
    path: string,
    uploadId: string,
    numero: number,
    buffer: Buffer,
  ): Promise<{ numero: number; etag: string }> {
    const res = await this.solicitar(
      "PUT",
      path,
      { partNumber: String(numero), uploadId },
      {},
      buffer,
    )
    await escotar(res)
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`S3 UploadPart ${numero} falhou (${res.status})`)
    }
    return { numero, etag: normalizarEtag(res.headers["etag"]) }
  }

  // -------------------------------------------------------------------- get

  async get(chave: string): Promise<ResultadoGet> {
    const res = await this.solicitar("GET", this.caminho(chave))
    if (res.status === 404 || res.status === 403) {
      await escotar(res)
      throw new ObjetoNaoEncontradoError(chave)
    }
    if (res.status < 200 || res.status >= 300) {
      const corpo = await lerTexto(res.stream)
      throw new Error(`S3 GET falhou (${res.status}): ${corpo.slice(0, 200)}`)
    }
    return { meta: metaDeHeaders(chave, res.headers), stream: res.stream }
  }

  // ------------------------------------------------------------------- stat

  async stat(chave: string): Promise<MetaObjeto | null> {
    let path: string
    try {
      path = this.caminho(chave)
    } catch {
      return null
    }
    const res = await this.solicitar("HEAD", path)
    await escotar(res)
    if (res.status === 404 || res.status === 403) return null
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`S3 HEAD falhou (${res.status})`)
    }
    return metaDeHeaders(chave, res.headers)
  }

  // ------------------------------------------------------------------- list

  async list(prefixo: string, limite = 1000): Promise<MetaObjeto[]> {
    const out: MetaObjeto[] = []
    let token: string | undefined
    for (;;) {
      const query: Record<string, string | undefined> = {
        "list-type": "2",
        prefix: prefixo,
        "max-keys": String(Math.min(Math.max(limite - out.length, 1), 1000)),
      }
      if (token) query["continuation-token"] = token
      const res = await this.solicitar(
        "GET",
        `/${this.bucket}`,
        query,
      )
      const xml = await lerTexto(res.stream)
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`S3 ListObjectsV2 falhou (${res.status}): ${xml.slice(0, 200)}`)
      }
      for (const bloco of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const corpo = bloco[1]!
        const chave = xmlUnescape(/<Key>([^<]+)<\/Key>/.exec(corpo)?.[1] ?? "")
        if (!chave) continue
        out.push({
          chave,
          byteSize: Number(/<Size>(\d+)<\/Size>/.exec(corpo)?.[1] ?? "0"),
          contentType: "application/octet-stream",
          etag: normalizarEtag(/<ETag>"?([^"<]+)"?<\/ETag>/.exec(corpo)?.[1] ?? ""),
          ultimoModificado:
            /<LastModified>([^<]+)<\/LastModified>/.exec(corpo)?.[1] ?? "",
          driver: "s3",
        })
      }
      const truncado = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1]
      if (!truncado || !token || out.length >= limite) break
    }
    out.sort((a, b) => (a.chave < b.chave ? -1 : a.chave > b.chave ? 1 : 0))
    return out.slice(0, limite)
  }

  // -------------------------------------------------------------- versao

  /**
   * Provisionamento: habilita versionamento no bucket
   * (`PUT /{bucket}?versioning` com Status=Enabled). Idempotente; o compose
   * da stack faz o mesmo via minio-init — este método serve a testes e a
   * setups programáticos.
   */
  async habilitarVersionamento(): Promise<void> {
    const xml =
      '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>'
    const res = await this.solicitar(
      "PUT",
      `/${this.bucket}`,
      { versioning: undefined },
      { "content-type": "application/xml" },
      Buffer.from(xml, "utf8"),
    )
    await escotar(res)
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`S3 PutBucketVersioning falhou (${res.status})`)
    }
  }

  // -------------------------------------------------------------- presigned

  /** URL pré-assinada V4 (GET) — expira em `ttlSegundos` (default 15min). */
  urlAssinada(chave: string, ttlSegundos = 900): string {
    const path = this.caminho(chave)
    const { amzDate, dateStamp } = amzDate2()
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`
    const query: Record<string, string | undefined> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.accessKeyId}/${scope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(Math.max(1, Math.min(ttlSegundos, 604800))),
      "X-Amz-SignedHeaders": "host",
    }
    const canonicalQs = canonicalQuery(query)
    const canonicalRequest = [
      "GET",
      uriEncode(path, true),
      canonicalQs,
      `host:${this.base.host}\n`,
      "host",
      UNSIGNED_PAYLOAD,
    ].join("\n")
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n")
    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${this.secretAccessKey}`, dateStamp), this.region), "s3"),
      "aws4_request",
    )
    const signature = hmac(signingKey, stringToSign).toString("hex")
    const url = new URL(this.base.href)
    url.pathname = uriEncode(path, true)
    url.search = `${canonicalQs}&X-Amz-Signature=${signature}`
    return url.toString()
  }
}

// ---------------------------------------------------------------- internos

function amzDate2(): { amzDate: string; dateStamp: string } {
  return amzDate(new Date())
}

function normalizarEtag(etag: string | string[] | undefined): string {
  const bruto = Array.isArray(etag) ? etag[0] : etag
  // cabeçalho traz `"hex"`; XML traz entidade `&quot;hex&quot;`.
  return (bruto ?? "").replace(/&quot;|"/g, "")
}

function metaDeHeaders(
  chave: string,
  headers: IncomingMessage["headers"],
): MetaObjeto {
  return {
    chave,
    byteSize: Number(headers["content-length"] ?? "0"),
    contentType: headers["content-type"] ?? "application/octet-stream",
    etag: normalizarEtag(headers["etag"]),
    ultimoModificado: headers["last-modified"]
      ? new Date(headers["last-modified"]).toISOString()
      : "",
    driver: "s3",
  }
}

/** Descarta o corpo de uma resposta sem stream de interesse. */
async function escotar(res: RespostaS3): Promise<void> {
  await new Promise<void>((resolver) => {
    res.stream.resume()
    res.stream.on("end", resolver)
    res.stream.on("error", () => resolver())
    res.stream.on("close", () => resolver())
  })
}

async function lerTexto(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  stream.on("data", (c) => chunks.push(c as Buffer))
  await new Promise<void>((resolver, rejeitar) => {
    stream.on("end", resolver)
    stream.on("error", rejeitar)
  })
  return Buffer.concat(chunks).toString("utf8")
}

/**
 * Extrai até `maxTotal` bytes de `fonte` (ou até o fim). Estouro de
 * `orçamento` → LimiteTamanhoExcedido imediato (sem reter o restante).
 *
 * NÃO usa `for await` com return antecipado: sair cedo de um for-await
 * destrói o Readable (AbortError) e mataria a fonte no meio de um multipart.
 * Loop pull via read() + eventos 'readable'/'end' — memória O(maxTotal).
 */
async function lerChunkes(
  fonte: Readable,
  maxTotal: number,
  orcamento: number,
  limiteReal: number,
): Promise<{ buffer: Buffer; terminou: boolean }> {
  const chunks: Buffer[] = []
  let tamanho = 0
  for (;;) {
    if (tamanho >= maxTotal) {
      return { buffer: Buffer.concat(chunks, tamanho), terminou: false }
    }
    let chunk = fonte.read() as Buffer | null
    if (chunk === null) {
      if (fonte.readableEnded) {
        return { buffer: Buffer.concat(chunks, tamanho), terminou: true }
      }
      await esperarDados(fonte)
      continue
    }
    if (tamanho + chunk.length > orcamento) {
      fonte.destroy()
      throw new LimiteTamanhoExcedidoError(limiteReal)
    }
    chunks.push(chunk)
    tamanho += chunk.length
  }
}

function esperarDados(fonte: Readable): Promise<void> {
  return new Promise((resolver, rejeitar) => {
    const limpar = () => {
      fonte.off("readable", naReadable)
      fonte.off("end", naFim)
      fonte.off("error", noErro)
      fonte.off("close", naFim)
    }
    const naReadable = () => {
      limpar()
      resolver()
    }
    const naFim = () => {
      limpar()
      resolver()
    }
    const noErro = (erro: Error) => {
      limpar()
      rejeitar(erro)
    }
    fonte.once("readable", naReadable)
    fonte.once("end", naFim)
    fonte.once("error", noErro)
    fonte.once("close", naFim)
  })
}

function completarXml(partes: Array<{ numero: number; etag: string }>): string {
  const itens = partes
    .sort((a, b) => a.numero - b.numero)
    .map(
      (p) =>
        `<Part><PartNumber>${p.numero}</PartNumber><ETag>${p.etag}</ETag></Part>`,
    )
    .join("")
  return `<CompleteMultipartUpload>${itens}</CompleteMultipartUpload>`
}
