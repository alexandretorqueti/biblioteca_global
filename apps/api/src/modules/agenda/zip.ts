/**
 * Gravador de ZIP próprio — ManualPack (macro #11, "Agenda editorial",
 * subtarefa 2; UC-04/REQ-F-023).
 *
 * Sem dependência nova: assina local file headers + central directory +
 * EOCD à mão sobre Buffers, com compressão via `node:zlib` (`deflateRaw`).
 * Cada entrada escolhe o MENOR modo entre store (método 0) e deflate
 * (método 8) — o formato ZIP guarda o método por entrada, e leitores
 * independentes (unzip/`zipfile`/7z) resolvem ambos.
 *
 * Determinismo (artefato imutável versionado): timestamp DOS fixo em
 * 1980-01-01 00:00:00 — as MESMAS entradas produzem os MESMOS bytes, o que
 * torna a comparação `byteSize + etag` da regravação meaningful.
 *
 * Limites: 32-bit (sem ZIP64) — coerente com o teto de objeto do storage
 * (500 MiB) e com no máximo poucas entradas por pack; estourar é erro de
 * uso, não truncamento silencioso.
 */
import { deflateRawSync } from "node:zlib"

export interface EntradaZip {
  /** Nome da entrada no arquivo (já sanitizado — `nomeArquivoSeguro`). */
  nome: string
  dados: Buffer
}

export interface EntradaZipEscrita {
  nome: string
  /** Método aplicado: 0 = store, 8 = deflate. */
  methodo: 0 | 8
  bytes: number
  bytesComprimidos: number
  crc32: number
}

export interface ResultadoZip {
  bytes: Buffer
  entradas: EntradaZipEscrita[]
}

/** Timestamp fixo 1980-01-01 00:00:00 (epoch do formato ZIP/DOS). */
const DOS_TIME = 0
const DOS_DATE = (0 << 9) | (1 << 5) | 1

const MAX_ENTRADAS = 0xffff
const MAX_U32 = 0xffff_ffff

// ----------------------------------------------------------------------------
// CRC-32 (IEEE 802.3, polinômio reverso 0xEDB88320) — tabela construída uma
// vez por processo. `zlib.crc32` só existe a partir do Node 22.2; a tabela
// própria mantém o writer independente da versão do runtime.
// ----------------------------------------------------------------------------

const TABELA_CRC32 = (() => {
  const tabela = new Int32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1
    tabela[i] = c
  }
  return tabela
})()

export function crc32(dados: Buffer): number {
  let c = 0xff_ff_ff_ff
  for (let i = 0; i < dados.length; i++) {
    c = TABELA_CRC32[(c ^ (dados[i] ?? 0)) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xff_ff_ff_ff) >>> 0
}

// ----------------------------------------------------------------------------
// Writer
// ----------------------------------------------------------------------------

/**
 * Empacota `entradas` em um arquivo ZIP (formato 32-bit, sem comentários).
 * Nomes vazios/repetidos e estouro de limites são erros de programação do
 * chamador — lançados, nunca silenciosos.
 */
export function criarZip(entradas: readonly EntradaZip[]): ResultadoZip {
  if (entradas.length === 0 || entradas.length > MAX_ENTRADAS) {
    throw new Error(`criarZip: número de entradas inválido (${String(entradas.length)})`)
  }
  const nomes = new Set<string>()

  const locais: Buffer[] = []
  const centrais: Buffer[] = []
  const escritas: EntradaZipEscrita[] = []
  let offset = 0

  for (const entrada of entradas) {
    const nome = Buffer.from(entrada.nome ?? "", "utf8")
    if (nome.length === 0) throw new Error("criarZip: nome de entrada vazio")
    if (nome.length > 0xff_ff) throw new Error("criarZip: nome de entrada grande demais")
    if (nomes.has(entrada.nome)) {
      throw new Error(`criarZip: nome de entrada duplicado (${entrada.nome})`)
    }
    nomes.add(entrada.nome)

    const dados = Buffer.isBuffer(entrada.dados) ? entrada.dados : Buffer.from(entrada.dados ?? "")
    if (dados.length > MAX_U32) {
      throw new Error(`criarZip: entrada ${entrada.nome} excede 4 GiB (sem ZIP64)`)
    }
    const crc = crc32(dados)
    const deflate = deflateRawSync(dados, { level: 9 })
    // Menor vence; entrada vazia fica em store (deflate de vazio tem ruído).
    const usarDeflate = dados.length > 0 && deflate.length < dados.length
    const payload = usarDeflate ? deflate : dados
    const methodo: 0 | 8 = usarDeflate ? 8 : 0
    if (payload.length > MAX_U32) {
      throw new Error(`criarZip: entrada ${entrada.nome} comprimida excede 4 GiB`)
    }

    // UTF-8 (bit 11) só quando o nome tem bytes não-ASCII — nomes canônicos
    // passam por `nomeArquivoSeguro` e são ASCII (flag 0).
    const flags = /[^\x20-\x7e]/.test(entrada.nome) ? 0x0800 : 0x0000

    const cabecalhoLocal = Buffer.alloc(30)
    cabecalhoLocal.writeUInt32LE(0x0403_4b50, 0) // local file header
    cabecalhoLocal.writeUInt16LE(20, 4) // versão mínima (2.0)
    cabecalhoLocal.writeUInt16LE(flags, 6)
    cabecalhoLocal.writeUInt16LE(methodo, 8)
    cabecalhoLocal.writeUInt16LE(DOS_TIME, 10)
    cabecalhoLocal.writeUInt16LE(DOS_DATE, 12)
    cabecalhoLocal.writeUInt32LE(crc, 14)
    cabecalhoLocal.writeUInt32LE(payload.length, 18)
    cabecalhoLocal.writeUInt32LE(dados.length, 22)
    cabecalhoLocal.writeUInt16LE(nome.length, 26)
    cabecalhoLocal.writeUInt16LE(0, 28) // extra: nenhum

    locais.push(cabecalhoLocal, nome, payload)

    const cabecalhoCentral = Buffer.alloc(46)
    cabecalhoCentral.writeUInt32LE(0x0201_4b50, 0) // central directory header
    cabecalhoCentral.writeUInt16LE(20, 4) // versão de origem (2.0)
    cabecalhoCentral.writeUInt16LE(20, 6) // versão mínima (2.0)
    cabecalhoCentral.writeUInt16LE(flags, 8)
    cabecalhoCentral.writeUInt16LE(methodo, 10)
    cabecalhoCentral.writeUInt16LE(DOS_TIME, 12)
    cabecalhoCentral.writeUInt16LE(DOS_DATE, 14)
    cabecalhoCentral.writeUInt32LE(crc, 16)
    cabecalhoCentral.writeUInt32LE(payload.length, 20)
    cabecalhoCentral.writeUInt32LE(dados.length, 24)
    cabecalhoCentral.writeUInt16LE(nome.length, 28)
    cabecalhoCentral.writeUInt16LE(0, 30) // extra
    cabecalhoCentral.writeUInt16LE(0, 32) // comentário
    cabecalhoCentral.writeUInt16LE(0, 34) // disco de origem
    cabecalhoCentral.writeUInt16LE(0, 36) // atributos internos
    cabecalhoCentral.writeUInt32LE(0, 38) // atributos externos
    cabecalhoCentral.writeUInt32LE(offset, 42) // offset do header local
    centrais.push(cabecalhoCentral, nome)

    offset += 30 + nome.length + payload.length
    escritas.push({
      nome: entrada.nome,
      methodo,
      bytes: dados.length,
      bytesComprimidos: payload.length,
      crc32: crc,
    })
  }

  const corpoCentral = Buffer.concat(centrais)
  const fim = Buffer.alloc(22)
  fim.writeUInt32LE(0x0605_4b50, 0) // end of central directory
  fim.writeUInt16LE(0, 4) // disco
  fim.writeUInt16LE(0, 6) // disco inicial do CD
  fim.writeUInt16LE(entradas.length, 8)
  fim.writeUInt16LE(entradas.length, 10)
  fim.writeUInt32LE(corpoCentral.length, 12)
  fim.writeUInt32LE(offset, 16)
  fim.writeUInt16LE(0, 20) // comentário: nenhum

  return {
    bytes: Buffer.concat([...locais, corpoCentral, fim]),
    entradas: escritas,
  }
}
