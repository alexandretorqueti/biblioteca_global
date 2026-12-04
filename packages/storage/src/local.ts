/**
 * LocalDriver — object storage em pasta (macro #11, subtarefa 5).
 *
 * Fallback de dev/teste do driver S3: MESMA interface `put/get/stat/list`,
 * persistente em disco (sem memoryStorage — padrão do módulo anexos de
 * gestao-de-tarefas-global, porém aqui com stream em vez de buffer).
 *
 * Layout (raiz configurável):
 * - `<raiz>/blobs/<chave>`  — conteúdo do objeto;
 * - `<raiz>/.meta/<chave>.json` — metadados (contentType, etag, datas).
 *
 * IMUTABILIDADE: checagem de existência + escrita exclusiva (flag `wx` no
 * tmp e re-checagem antes do rename) — corrida na mesma chave resulta em
 * `ObjetoExistenteError`, nunca sobrescrita. Falha no meio do stream não
 * deixa objeto parcial (o tmp é removido; o blob final só existe completo).
 */
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat as fsStat,
  writeFile,
} from "node:fs/promises"
import { dirname, resolve, sep } from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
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

export interface ConfigLocal {
  /** Diretório raiz do armazenamento (volume persistente). */
  diretorioRaiz: string
  /** Limite duro por objeto (default 500MB — 524288000). */
  maxBytes?: number
  /** Tamanho de chunk do stream (default 64KB). */
  chunkBytes?: number
}

/** Metadado persistido no sidecar `.meta`. */
interface MetaLocal {
  contentType: string
  etag: string
  byteSize: number
  ultimoModificado: string
}

/** Sinal interno: estouro de limite detectado durante a leitura do stream. */
class EstouroLimiteError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`fluxo excedeu ${maxBytes} bytes`)
    this.name = "EstouroLimiteError"
  }
}

export class LocalDriver implements StorageDriver {
  readonly nome = "local" as const
  private readonly raiz: string
  private readonly maxBytes: number
  private readonly chunkBytes: number

  constructor(config: ConfigLocal) {
    this.raiz = resolve(config.diretorioRaiz)
    this.maxBytes = config.maxBytes ?? 524288000
    this.chunkBytes = config.chunkBytes ?? 65536
  }

  // ------------------------------------------------------------------ paths

  /** Resolve a chave DENTRO da raiz, com guarda anti-traversal (400 antes). */
  private caminhoDe(chave: string, subdir: "blobs" | ".meta"): string {
    validarChave(chave)
    const base = resolve(this.raiz, subdir)
    const caminho = resolve(base, ...chave.split("/"))
    if (!caminho.startsWith(base + sep) && caminho !== base) {
      throw new ObjetoNaoEncontradoError(chave)
    }
    return caminho
  }

  private caminhoBlob(chave: string): string {
    return this.caminhoDe(chave, "blobs")
  }

  private caminhoMeta(chave: string): string {
    return this.caminhoDe(chave, ".meta") + ".json"
  }

  private async lerMetaLadoCarro(chave: string): Promise<MetaLocal | null> {
    try {
      return JSON.parse(
        await readFile(this.caminhoMeta(chave), "utf8"),
      ) as MetaLocal
    } catch {
      return null
    }
  }

  // -------------------------------------------------------------------- put

  async put(
    chave: string,
    fonte: Readable,
    opcoes: OpcoesPut = {},
  ): Promise<MetaObjeto> {
    const caminho = this.caminhoBlob(chave)
    const maxBytes = this.maxBytes
    if (
      typeof opcoes.byteSizeDeclarado === "number" &&
      Number.isFinite(opcoes.byteSizeDeclarado) &&
      opcoes.byteSizeDeclarado > maxBytes
    ) {
      // Rejeição imediata: nenhum byte do corpo é lido.
      throw new LimiteTamanhoExcedidoError(maxBytes)
    }
    // Existência primeiro (conflito declarado antes de qualquer efeito).
    if (await this.stat(chave)) {
      throw new ObjetoExistenteError(chave)
    }

    await mkdir(dirname(caminho), { recursive: true })
    await mkdir(dirname(this.caminhoMeta(chave)), { recursive: true })

    // Caminho temporário POR UPLOAD: o blob final só aparece completo.
    const tmp = `${caminho}.tmp-${process.pid}-${Date.now()}`
    const hash = createHash("sha256")
    let lidos = 0
    const contador = new Transform({
      highWaterMark: this.chunkBytes,
      transform(chunk: Buffer, _enc, cb) {
        lidos += chunk.length
        if (lidos > maxBytes) {
          cb(new EstouroLimiteError(maxBytes))
          return
        }
        hash.update(chunk)
        cb(null, chunk)
      },
    })

    let criado = false
    const saida = createWriteStream(tmp, { flags: "wx" })
    saida.on("open", () => {
      criado = true
    })
    try {
      // fonte -> contador (hash/limite) -> tmp, em chunks; RAM O(chunkBytes).
      await pipeline(fonte, contador, saida)
    } catch (erro) {
      if (criado) await rm(tmp, { force: true }).catch(() => undefined)
      if (erro instanceof EstouroLimiteError) {
        throw new LimiteTamanhoExcedidoError(maxBytes)
      }
      if (await this.stat(chave)) throw new ObjetoExistenteError(chave)
      throw erro
    }

    // Re-checagem imediatamente antes do rename (imutabilidade sob corrida).
    if (await this.stat(chave)) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw new ObjetoExistenteError(chave)
    }
    await rename(tmp, caminho)

    const meta: MetaLocal = {
      contentType: opcoes.contentType || "application/octet-stream",
      etag: hash.digest("hex"),
      byteSize: lidos,
      ultimoModificado: new Date().toISOString(),
    }
    await writeFile(this.caminhoMeta(chave), JSON.stringify(meta), "utf8")
    return { chave, driver: "local", ...meta }
  }

  // -------------------------------------------------------------------- get

  async get(chave: string): Promise<ResultadoGet> {
    const meta = await this.stat(chave)
    if (!meta) throw new ObjetoNaoEncontradoError(chave)
    return { meta, stream: createReadStream(this.caminhoBlob(chave)) }
  }

  // ------------------------------------------------------------------- stat

  async stat(chave: string): Promise<MetaObjeto | null> {
    let caminho: string
    try {
      caminho = this.caminhoBlob(chave)
    } catch {
      return null
    }
    try {
      const st = await fsStat(caminho)
      if (!st.isFile()) return null
      const lado = await this.lerMetaLadoCarro(chave)
      return {
        chave,
        byteSize: lado?.byteSize ?? st.size,
        contentType: lado?.contentType ?? "application/octet-stream",
        etag: lado?.etag ?? "",
        ultimoModificado: lado?.ultimoModificado ?? st.mtime.toISOString(),
        driver: "local",
      }
    } catch {
      return null
    }
  }

  // ------------------------------------------------------------------- list

  async list(prefixo: string, limite = 1000): Promise<MetaObjeto[]> {
    // Valida segmento a segmento; o vazio final (prefixo terminando em '/')
    // é permitido como diretório lógico.
    if (prefixo !== "") {
      const segmentos = prefixo.split("/")
      const ultimo = segmentos.length - 1
      for (let i = 0; i <= ultimo; i++) {
        if (i === ultimo && segmentos[i] === "") continue
        validarChave(segmentos[i]!)
      }
    }
    const out: MetaObjeto[] = []
    await this.caminhar(resolve(this.raiz, "blobs"), "", prefixo, out)
    out.sort((a, b) => (a.chave < b.chave ? -1 : a.chave > b.chave ? 1 : 0))
    return out.slice(0, limite)
  }

  private async caminhar(
    dirAbsoluto: string,
    dirRelativo: string,
    prefixo: string,
    out: MetaObjeto[],
  ): Promise<void> {
    let nomes: string[]
    try {
      nomes = await readdir(dirAbsoluto)
    } catch {
      return // diretório inexistente = prefixo vazio
    }
    for (const nome of nomes.sort()) {
      const relativo = dirRelativo ? `${dirRelativo}/${nome}` : nome
      const absoluto = resolve(dirAbsoluto, nome)
      const st = await fsStat(absoluto).catch(() => null)
      if (!st) continue
      if (st.isDirectory()) {
        await this.caminhar(absoluto, relativo, prefixo, out)
      } else if (st.isFile() && relativo.startsWith(prefixo)) {
        const meta = await this.stat(relativo)
        if (meta) out.push(meta)
      }
    }
  }
}
