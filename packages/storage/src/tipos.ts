/**
 * Contratos do object storage (macro #11 "Fundação", subtarefa 5 —
 * REQ-NF-004/REQ-I-006).
 *
 * Interface ÚNICA `put/get/stat/list` com dois drivers intercambiáveis:
 * - `LocalDriver` — pasta em disco (dev/teste; persistente, SEM memoryStorage);
 * - `S3Driver` — protocolo S3 via HTTP assinado (minIO/S3-compatível).
 *
 * IMUTABILIDADE (regra de negócio): `put` NUNCA sobrescreve uma chave
 * existente — os dois drivers falham com `ObjetoExistenteError` e o objeto
 * antigo permanece intacto e download-ável. "Regenerar" significa gravar em
 * `rev_N+1` (chaves canônicas em `chaves.ts`), nunca substituir `rev_N`.
 *
 * Streaming: o corpo trafega como `Readable` do Node em chunks; nenhum driver
 * materializa o arquivo inteiro em RAM (limite de memória O(chunk/peça)).
 */
import type { Readable } from "node:stream"

/** Identificador do driver em metadados/telemetria. */
export type NomeDriver = "local" | "s3"

/** Metadados canônicos de um objeto armazenado. */
export interface MetaObjeto {
  /** Chave completa no bucket/diretório (ex.: `peca/42/rev/1/final.mp4`). */
  chave: string
  /** Tamanho em bytes do objeto. */
  byteSize: number
  /** MIME gravado no upload (default application/octet-stream). */
  contentType: string
  /**
   * Identificador de conteúdo do driver (sha256 hex no local; ETag S3 —
   * no multipart S3 o ETag é composto, tratar como opaco).
   */
  etag: string
  /** Última modificação em ISO-8601. */
  ultimoModificado: string
  /** Driver que produziu o metadado. */
  driver: NomeDriver
}

/** Opções de gravação. */
export interface OpcoesPut {
  /** MIME do objeto (default `application/octet-stream`). */
  contentType?: string
  /**
   * Tamanho declarado (content-length). Quando informado e acima do limite
   * do driver, a rejeição é IMEDIATA, antes de ler qualquer byte do corpo.
   */
  byteSizeDeclarado?: number
}

/** Resultado de leitura: metadados + stream (nunca Buffer inteiro). */
export interface ResultadoGet {
  meta: MetaObjeto
  stream: Readable
}

/** Contrato comum aos dois drivers. */
export interface StorageDriver {
  readonly nome: NomeDriver

  /**
   * Grava um objeto novo a partir de um stream. NUNCA sobrescreve: chave em
   * uso → `ObjetoExistenteError` (conteúdo antigo intacto). Acima do limite
   * de bytes → `LimiteTamanhoExcedidoError` (nada permanece gravado).
   */
  put(chave: string, fonte: Readable, opcoes?: OpcoesPut): Promise<MetaObjeto>

  /** Lê o objeto como stream. Ausente → `ObjetoNaoEncontradoError`. */
  get(chave: string): Promise<ResultadoGet>

  /** Metadados ou `null` quando a chave não existe (sem exceção). */
  stat(chave: string): Promise<MetaObjeto | null>

  /**
   * Lista objetos sob `prefixo`, ordenados por chave (ascendente).
   * `limite` máximo de itens (default 1000).
   */
  list(prefixo: string, limite?: number): Promise<MetaObjeto[]>

  /**
   * URL de download com expiração (opcional por driver: S3 implementa
   * presigned V4; o driver local usa o proxy interno da API — ausência é
   * feature detection legítima).
   */
  urlAssinada?(chave: string, ttlSegundos?: number): string
}

// ============================================================================
// Erros de domínio (mapeáveis a HTTP pela camada da API)
// ============================================================================

/** Chave fora do formato canônico / traversal de path. → 400 */
export class ChaveInvalidaError extends Error {
  constructor(mensagem = "Chave de objeto inválida") {
    super(mensagem)
    this.name = "ChaveInvalidaError"
  }
}

/** `put` em chave existente — imutabilidade. → 409 */
export class ObjetoExistenteError extends Error {
  constructor(public readonly chave: string) {
    super(`Objeto já existe na chave '${chave}' — sobrescrita é proibida; grave na próxima revisão (rev_N+1)`)
    this.name = "ObjetoExistenteError"
  }
}

/** Chave inexistente em get/download. → 404 */
export class ObjetoNaoEncontradoError extends Error {
  constructor(public readonly chave: string) {
    super(`Objeto não encontrado: '${chave}'`)
    this.name = "ObjetoNaoEncontradoError"
  }
}

/** Corpo acima do limite de bytes do upload. → 413 */
export class LimiteTamanhoExcedidoError extends Error {
  constructor(
    public readonly maxBytes: number,
    mensagem?: string,
  ) {
    super(mensagem ?? `Arquivo excede o limite de ${maxBytes} bytes do armazenamento`)
    this.name = "LimiteTamanhoExcedidoError"
  }
}
