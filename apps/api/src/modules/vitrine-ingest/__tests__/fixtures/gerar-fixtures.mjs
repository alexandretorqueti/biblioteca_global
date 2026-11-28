#!/usr/bin/env node
/**
 * Gerador dos fixtures binários REAIS do ingest da vitrine (macro #10,
 * posição 6/11 — subtarefa 1). Executar a partir da raiz do repositório:
 *
 *   node apps/api/src/modules/vitrine-ingest/__tests__/fixtures/gerar-fixtures.mjs
 *
 * Produz ao lado deste script:
 *   - conhecimento.pdf  — PDF mínimo válido (1 página, Helvetica, texto
 *     extraível) construído byte a byte com tabela xref correta;
 *   - conhecimento.docx — DOCX OOXML mínimo (zip STORE com CRC32 próprio,
 *     sem dependência nova) com word/document.xml;
 *   - conhecimento.txt  — texto com CRLF, CR, espaços/tabulações múltiplos
 *     e 3+ linhas em branco (material para o normalizarTexto).
 *
 * Os fixtures são commitados; os testes os leem diretamente (não executam
 * este script). Este arquivo documenta a procedência binária.
 */
import process from "node:process"
import { Buffer } from "node:buffer"
import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const aqui = dirname(fileURLToPath(import.meta.url))

// ============================================================================
// PDF mínimo (pdf.js do pdf-parse exige xref com offsets reais em BYTES)
// ============================================================================
const LINHAS_PDF = ["Treinamento Vitrine IA", "Produto: atendimento virtual", "Frete: digital imediato"]

function construirPdf(linhas) {
  // Conteúdo: BT/Tf/Td/Tj por linha (pdf.js emite um item de texto por Tj).
  let fluxo = "BT /F1 12 Tf "
  let y = 720
  for (const linha of linhas) {
    const escapado = linha.replace(/([()\\])/g, "\\$1")
    fluxo += `1 0 0 1 72 ${y} Tm (${escapado}) Tj `
    y -= 18
  }
  fluxo += "ET"

  const objetos = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
      "/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(fluxo, "latin1")} >>\nstream\n${fluxo}\nendstream`,
  ]

  let corpo = "%PDF-1.4\n"
  const offsets = []
  for (const [i, obj] of objetos.entries()) {
    offsets.push(Buffer.byteLength(corpo, "latin1"))
    corpo += `${i + 1} 0 obj\n${obj}\nendobj\n`
  }
  const inicioXref = Buffer.byteLength(corpo, "latin1")
  corpo += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) {
    corpo += `${String(off).padStart(10, "0")} 00000 n \n`
  }
  corpo +=
    `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${inicioXref}\n%%EOF\n`
  return Buffer.from(corpo, "latin1")
}

// ============================================================================
// DOCX mínimo — zip STORE (método 0) com CRC32 próprio
// ============================================================================
const TABELA_CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = TABELA_CRC[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function zipStore(entradas) {
  const locais = []
  const centrais = []
  let offset = 0
  for (const { nome, dados } of entradas) {
    const nomeBuf = Buffer.from(nome, "utf8")
    const crc = crc32(dados)
    const cab = Buffer.alloc(30)
    cab.writeUInt32LE(0x04034b50, 0) // local file header
    cab.writeUInt16LE(20, 4) // version needed
    cab.writeUInt16LE(0, 6) // flags
    cab.writeUInt16LE(0, 8) // method = STORE
    cab.writeUInt16LE(0, 10) // mod time
    cab.writeUInt16LE(0x21, 12) // mod date (1980-01-01 válido p/ unzip)
    cab.writeUInt32LE(crc, 14)
    cab.writeUInt32LE(dados.length, 18)
    cab.writeUInt32LE(dados.length, 22)
    cab.writeUInt16LE(nomeBuf.length, 26)
    cab.writeUInt16LE(0, 28)
    locais.push(cab, nomeBuf, dados)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0, 8)
    cdh.writeUInt16LE(0, 10)
    cdh.writeUInt16LE(0, 12)
    cdh.writeUInt16LE(0x21, 14)
    cdh.writeUInt32LE(crc, 16)
    cdh.writeUInt32LE(dados.length, 20)
    cdh.writeUInt32LE(dados.length, 24)
    cdh.writeUInt16LE(nomeBuf.length, 28)
    cdh.writeUInt32LE(offset, 42)
    centrais.push(cdh, nomeBuf)
    offset += cab.length + nomeBuf.length + dados.length
  }
  const corpoLocal = Buffer.concat(locais)
  const corpoCentral = Buffer.concat(centrais)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entradas.length, 8)
  eocd.writeUInt16LE(entradas.length, 10)
  eocd.writeUInt32LE(corpoCentral.length, 12)
  eocd.writeUInt32LE(corpoLocal.length, 16)
  return Buffer.concat([corpoLocal, corpoCentral, eocd])
}

const CONTEUDO_DOCX = ["Manual da loja Vitrine IA", "Atendentes virtuais 24 horas por dia"]

function construirDocx(paragrafos) {
  const body = paragrafos
    .map(
      (p) =>
        `<w:p><w:r><w:t xml:space="preserve">${p
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")}</w:t></w:r></w:p>`,
    )
    .join("")
  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${body}</w:body></w:document>`
  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `</Types>`
  const rels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`
  return zipStore([
    { nome: "[Content_Types].xml", dados: Buffer.from(contentTypes, "utf8") },
    { nome: "_rels/.rels", dados: Buffer.from(rels, "utf8") },
    { nome: "word/document.xml", dados: Buffer.from(documentXml, "utf8") },
  ])
}

// ============================================================================
// TXT com ruído de formatação (material do normalizarTexto)
// ============================================================================
const TXT_RUIDO =
  "Lista de preços da vitrine\r\n" +
  "   Plano   Básico\t\t  R$ 297,00\r\n" +
  "  Plano   Profissional\tR$ 697,00\r\n\r\n\r\n\r\n" +
  "Observação: entrega\timediata.  \n\rFim.\r\n\r\n\r\n\r\n\r\n"

writeFileSync(join(aqui, "conhecimento.pdf"), construirPdf(LINHAS_PDF))
writeFileSync(join(aqui, "conhecimento.docx"), construirDocx(CONTEUDO_DOCX))
writeFileSync(join(aqui, "conhecimento.txt"), Buffer.from(TXT_RUIDO, "utf8"))

// Validador rápido do próprio gerador (sem deps): PDF magic + zip magic.
const pdf = construirPdf(LINHAS_PDF)
const docx = construirDocx(CONTEUDO_DOCX)
if (pdf.subarray(0, 4).toString("latin1") !== "%PDF") throw new Error("PDF inválido")
if (docx.readUInt32LE(0) !== 0x04034b50) throw new Error("DOCX (zip) inválido")

process.stdout.write(
  JSON.stringify({
    gerados: ["conhecimento.pdf", "conhecimento.docx", "conhecimento.txt"],
    bytes: { pdf: pdf.length, docx: docx.length, txt: Buffer.byteLength(TXT_RUIDO, "utf8") },
  }) + "\n",
)
