/**
 * D8/T12 — Parser PURO da seção `PONTOS_DE_INCERTEZA` do protocolo `::DONE::` do DEV.
 *
 * Contrato: módulo PURO (zero I/O — sem fs, child_process, rede, banco, relógio ou
 * aleatoriedade; sem import de outros módulos), mesma técnica dos módulos V de `src/review`.
 * Extrai a seção declarada pelo DEV na resposta para injeção no prompt de revisão (T6).
 *
 * Grama canônica aceita:
 * - Cabeçalho: linha cujo conteúdo é `PONTOS_DE_INCERTEZA`, com maiúsculas/minúsculas
 *   livres, tolerando `:` (opcional) no final — ex.: `PONTOS_DE_INCERTEZA:`, `Pontos_de_Incerteza`.
 *   O cabeçalho deve estar no INÍCIO da linha (após indentação opcional, que não conta como
 *   conteúdo e é removida do parse).
 * - Itens (forma principal): linhas seguintes começando com `- ` ou `* ` (após indentação).
 * - Itens (forma secundária inline): itens separados por `;` na própria linha do cabeçalho —
 *   ex.: `PONTOS_DE_INCERTEZA: ponto A; ponto B; ponto C`.
 * - Fim da seção: linha vazia, novo cabeçalho de seção ou a linha de marcadores `::DONE::`.
 *
 * Normalização dos itens: trim; vazios descartados; teto de `MAX_ITEMS` itens (excedentes
 * descartados) e `MAX_ITEM_LENGTH` caracteres por item (corte direto por `String#slice` —
 * string em memória, não coluna MySQL, corte por caracteres é seguro aqui).
 *
 * Regra de ouro (D8): a seção NUNCA é gate — o incentivo do DEV é enviesado para aprovar
 * o próprio trabalho, então o resultado é apenas insumo de auditoria/calibração (V5/V6, T6).
 *
 * Este parser APENAS extrai: não muta a resposta nem o material, e não altera as regex
 * `/::DONE::/i` e `/::NO_CHANGES::/i` de `primitives/session.ts` nem do WorkerLauncher —
 * a seção é conteúdo anterior à última linha de marcadores.
 */

/** Nome canônico da seção do protocolo (constante de protocolo). */
export const PONTOS_DE_INCERTEZA_HEADER = 'PONTOS_DE_INCERTEZA'

/** Teto de itens por seção (excedentes são descartados). */
export const MAX_DEV_UNCERTAINTY_ITEMS = 20

/** Teto de caracteres por item (excedente é cortado). */
export const MAX_DEV_UNCERTAINTY_ITEM_LENGTH = 400

/**
 * Regex de cabeçalho (forma pura): `PONTOS_DE_INCERTEZA` no início da linha (indentação
 * tolerada), case-insensitive, SEM conteúdo adicional após o cabeçalho (com ou sem `:` final).
 */
const HEADER_PATTERN = /^[ \t]*pontos_de_incerteza[ \t]*:?[ \t]*$/i

/**
 * Regex de cabeçalho inline (forma secundária): `PONTOS_DE_INCERTEZA` no início da linha
 * seguido de `:` e do conteúdo inline na mesma linha (itens separados por `;`).
 */
const INLINE_HEADER_PATTERN = /^[ \t]*pontos_de_incerteza[ \t]*:[ \t]*(\S.*)$/i

/** Regex de bullet de item (forma principal): `- ` ou `* ` após indentação opcional. */
const BULLET_PATTERN = /^[ \t]*[-*][ \t]+/

/**
 * Linha que encerra a seção: linha de marcadores do protocolo — contém `::DONE::` ou
 * `::NO_CHANGES::` (case-insensitive), sozinhos ou em qualquer posição da linha.
 */
const MARKER_LINE_PATTERN = /::(?:DONE|NO_CHANGES)::/i

/** Linha que encerra a seção: cabeçalho de seção declarada (qualquer `::NOME::` como conteúdo da linha). */
const SECTION_HEADER_LINE_PATTERN = /^[ \t]*::[A-Za-z_]+::[ \t]*$/

/**
 * Faz o parse da seção `PONTOS_DE_INCERTEZA` de uma resposta do DEV.
 *
 * @param text resposta completa do DEV (ou qualquer texto contendo a seção).
 * @returns lista de pontos normalizados (trim, não vazios, teto aplicado).
 *   `[]` quando não há seção, o cabeçalho está vazio ou o texto é inválido. Nunca lança.
 */
export function parseDevUncertaintySection(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return []

  const lines = text.split(/\r?\n/)
  const items: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''

    // Forma secundária inline: cabeçalho + itens separados por ';' na própria linha.
    const inlineMatch = INLINE_HEADER_PATTERN.exec(line)
    if (inlineMatch) {
      const inline = inlineMatch[1] ?? ''
      for (const part of inline.split(';')) {
        pushItem(items, part)
        if (items.length >= MAX_DEV_UNCERTAINTY_ITEMS) return items
      }
      return items
    }

    if (!HEADER_PATTERN.test(line)) continue

    // Cabeçalho puro (forma principal): bullets nas linhas seguintes até o fim da seção.
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j] ?? ''

      // Fim: linha de marcadores do protocolo, novo cabeçalho de seção ou linha vazia.
      if (MARKER_LINE_PATTERN.test(next)) break
      if (next.trim().length === 0) break
      if (SECTION_HEADER_LINE_PATTERN.test(next.trim())) break
      if (HEADER_PATTERN.test(next)) break
      if (INLINE_HEADER_PATTERN.test(next)) break

      const bullet = BULLET_PATTERN.exec(next)
      if (!bullet) continue // linha que não é bullet é ignorada (pertence a outro contexto)

      pushItem(items, next.slice(bullet[0].length))
      if (items.length >= MAX_DEV_UNCERTAINTY_ITEMS) return items
    }

    return items
  }

  return items
}

/** Normaliza um item bruto (trim + corte de teto) e adiciona à lista, descartando vazios. */
function pushItem(items: string[], raw: string): void {
  const item = raw.trim()
  if (item.length === 0) return
  items.push(item.length > MAX_DEV_UNCERTAINTY_ITEM_LENGTH ? item.slice(0, MAX_DEV_UNCERTAINTY_ITEM_LENGTH) : item)
}
