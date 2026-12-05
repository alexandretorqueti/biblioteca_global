/**
 * Chaves canônicas do object storage (macro #11, subtarefa 5).
 *
 * Formas únicas aceitas pelos construtores:
 * - `peca/{pecaId}/rev/{N}/{arquivo}` — artefatos revisáveis de peça;
 *   `rev` casa com a coluna `pecas.rev` do schema (regenerar ⇒ rev_N+1,
 *   nunca sobrescreve rev_N);
 * - `asset/{assetId}/{arquivo}` — biblioteca de assets.
 *
 * `validarChave` é o guarda genérico (listagem, download): caracteres por
 * segmento, sem `..`, sem barra dupla, sem caminho absoluto — traversal é
 * bloqueado antes de qualquer efeito em disco/HTTP.
 */
import { basename } from "node:path"
import { ChaveInvalidaError } from "./tipos"

/** Segmento de chave: alfanumérico ponto/underscore/hyphen. */
const SEGMENTO_OK = /^[A-Za-z0-9._-]+$/

const LIMITE_CHAVE = 1024

/**
 * Sanitiza o nome de arquivo vindo do cliente: `basename` (elimina path
 * traversal do nome declarado) + substituição de caracteres fora do
 * conjunto seguro por `_`. Nunca vazio: cai em `arquivo`.
 */
export function nomeArquivoSeguro(nome: string): string {
  const semCaminho = basename((nome ?? "").replace(/\\/g, "/"))
  // Pontos à esquerda viram '_': nada de "..foo"/".." como nome final.
  const sanitizado = semCaminho
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
  return (sanitizado.length > 0 ? sanitizado : "arquivo").slice(0, 255)
}

/** Inteiro positivo seguro para ids/revs de chave. */
function idPositivo(valor: number, nome: string): number {
  if (!Number.isSafeInteger(valor) || valor <= 0) {
    throw new ChaveInvalidaError(`${nome} deve ser inteiro positivo`)
  }
  return valor
}

/** Guarda genérica de chave (mesma semântica nos dois drivers). */
export function validarChave(chave: string): string {
  if (
    typeof chave !== "string" ||
    chave.length === 0 ||
    chave.length > LIMITE_CHAVE ||
    chave.startsWith("/")
  ) {
    throw new ChaveInvalidaError()
  }
  const segmentos = chave.split("/")
  if (
    segmentos.some(
      (s) => s.length === 0 || s === "." || s === ".." || !SEGMENTO_OK.test(s),
    )
  ) {
    throw new ChaveInvalidaError()
  }
  return chave
}

/** `peca/{pecaId}/rev/{N}/{arquivo}`. */
export function chavePeca(
  pecaId: number,
  rev: number,
  arquivo: string,
): string {
  idPositivo(pecaId, "pecaId")
  idPositivo(rev, "rev")
  return validarChave(`peca/${pecaId}/rev/${rev}/${nomeArquivoSeguro(arquivo)}`)
}

/** Prefixo de todas as revisões de uma peça: `peca/{pecaId}/rev/`. */
export function prefixoRevsPeca(pecaId: number): string {
  idPositivo(pecaId, "pecaId")
  return `peca/${pecaId}/rev/`
}

/** `asset/{assetId}/{arquivo}`. */
export function chaveAsset(assetId: number, arquivo: string): string {
  idPositivo(assetId, "assetId")
  return validarChave(`asset/${assetId}/${nomeArquivoSeguro(arquivo)}`)
}

/** Extrai o número de revisão de uma chave de peça (`null` se não é do padrão). */
export function revDaChavePeca(chave: string): number | null {
  const m = /^peca\/(\d+)\/rev\/(\d+)\//.exec(chave)
  return m ? Number(m[2]) : null
}
