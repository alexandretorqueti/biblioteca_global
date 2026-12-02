/**
 * Fusão pura de conflitos em arquivos de registro aditivos.
 *
 * A âncora de uma inserção é a quantidade de linhas da base que já foram
 * consumidas antes dela. Inserções no mesmo ponto são ordenadas pelo conteúdo
 * (comparação lexicográfica por unidades UTF-16), independentemente do lado
 * que as produziu. Linhas inseridas idênticas são mantidas uma única vez.
 *
 * O algoritmo só aceita variantes que contêm a base inteira como subsequência:
 * assim, deleção ou edição de qualquer linha existente torna o conflito
 * não-aditivo. A quebra de linha precisa ser compatível e os dois lados devem
 * concordar sobre o newline final; em caso contrário a fusão retorna null para
 * o chamador usar o fallback.
 */

export type AdditiveConflictClassification = 'puramente aditivo' | 'não-aditivo'

interface ParsedText {
  lines: string[]
  newline: string | null
  finalNewline: boolean
}

interface Insertion {
  anchor: number
  line: string
  /** Conteúdo com whitespace à esquerda/direita normalizado (dedup semântica). */
  normalized: string
  /** Posição original da inserção no variant (para reconstrução estável). */
  position: number
  side: 0 | 1
}

interface VariantAnalysis {
  insertions: Insertion[]
}

function isWhitespaceLine(line: string): boolean {
  return line.trim().length === 0
}

/** Whitespace de borda não é conteúdo: `  }` vs `}` são a mesma linha. */
function normalizeLine(line: string): string {
  return line.replace(/^\s+|\s+$/g, '')
}

function parseText(raw: string): ParsedText {
  const finalNewline = /(?:\r\n|\r|\n)$/.test(raw)
  const newlineMatches = raw.match(/\r\n|\r|\n/g) ?? []
  const newline = newlineMatches[0] ?? null
  const parts = raw.split(/\r\n|\r|\n/)
  if (finalNewline) parts.pop()
  return { lines: parts, newline, finalNewline }
}

/**
 * Contém `variant` todas as linhas de conteúdo de `base` em ordem?
 * Linhas de whitespace puro (vazias) são estruturais — ignoradas do lado da
 * base: formatação de linha em branco entre blocos não torna o conflito
 * não-aditivo (incidente b3621/task-p2-1161: o `char` importado no schema.ts
 * colidiu com o whitespace de contexto do git, e a inserção do `funcionalidadeId`
 * apareceu 'editada' porque o blank line anterior foi tratado como conteúdo).
 */
function containsBaseContent(base: string[], variant: string[]): boolean {
  let baseIndex = 0
  for (const line of variant) {
    if (baseIndex >= base.length) break
    const target = base[baseIndex]!
    if (isWhitespaceLine(target)) continue
    if (target === line) baseIndex += 1
  }
  while (baseIndex < base.length && isWhitespaceLine(base[baseIndex]!)) baseIndex += 1
  return baseIndex === base.length
}

const SCAN_WINDOW = 3

/**
 * Um blank line da base sobrevive ao merge apenas se ao menos um dos
 * variants o contém em posição correspondente (mesma linha de conteúdo
 * anterior, como subsequência). Se nenhum dos dois tem o blank nesse ponto,
 * o conflito deslocou o hunk e o blank é estrutural — suprimir evita blank
 * line duplicado/posicionado errado (incidente b3621/task-p2-1161).
 */
function blankSurvives(basePosition: number, base: string[], ours: string[], theirs: string[]): boolean {
  let anchor = -1
  for (let i = basePosition - 1; i >= 0; i -= 1) {
    if (!isWhitespaceLine(base[i]!)) { anchor = i; break }
  }
  if (anchor === -1) return true // blank no começo: preserva (conservador)

  const hasBlank = (variant: string[]): boolean => {
    let vi = -1
    for (let k = 0; k < variant.length; k += 1) {
      if (variant[k] === base[anchor]!) { vi = k; break }
    }
    if (vi === -1) return true // âncora ausente: conservador, preserva
    const nextContent = ((): string | null => {
      for (let i = basePosition + 1; i < base.length; i += 1) {
        if (!isWhitespaceLine(base[i]!)) return base[i]!
      }
      return null
    })()
    // Procura o blank entre o âncora e o conteúdo seguinte no variant.
    // O blank pode estar APÓS linhas inseridas (ex. base: A, blank, B;
    // variant: A, X, blank, B — o blank sobrevive mesmo com inserção entre
    // âncora e blank). Percorre até encontrar nextContent; se encontra
    // whitespace antes, o blank sobrevive.
    for (let k = vi + 1; k < variant.length; k += 1) {
      if (variant[k] === nextContent) return false // chegou no conteúdo seguinte sem blank
      if (nextContent === null) return true // variant termina: preserva
      if (isWhitespaceLine(variant[k]!)) return true // blank encontrado antes do conteúdo
      // Linha de conteúdo que não é nextContent: continuação (inserção ou
      // outra linha) — continua procurando o blank até nextContent.
    }
    return nextContent === null // variant termina no âncora: preserva
  }
  return hasBlank(ours) || hasBlank(theirs)
}

/**
 * Casa as linhas de conteúdo da base contra o variant como subseqüência,
 * permitindo: (1) linhas de whitespace da base ignoradas; (2) deslocamento
 * de hunk do git — se a linha esperada não casa agora, pula ATÉ 3 linhas do
 * variant (janela do contexto do git) procurando a linha de conteúdo da base.
 * Isso aceita o caso real b3621: o git marca `} from "drizzle-orm/mysql-core"`
 * (base) como editada e insere `} from "drizzle-orm/mysql-core"` + blank line
 * no lugar dela, mas o conteúdo real está todo presente no variant.
 */
function matchBaseContent(base: string[], variant: string[]): boolean {
  const SCAN_WINDOW = 3
  let baseIndex = 0
  let vIndex = 0
  while (baseIndex < base.length) {
    const target = base[baseIndex]!
    if (isWhitespaceLine(target)) { baseIndex += 1; continue }
    // Procura a linha de conteúdo da base dentro de uma janela do variant
    let found = -1
    for (let k = 0; k < SCAN_WINDOW && vIndex + k < variant.length; k += 1) {
      if (variant[vIndex + k] === target) { found = k; break }
    }
    if (found === -1) {
      // Linha de conteúdo ausente na janela → deleção/edição real.
      // Última chance: procura no resto do variant (deslocamento longo).
      found = variant.indexOf(target, vIndex)
      if (found === -1) return false
      vIndex = found
    } else {
      vIndex += found
    }
    vIndex += 1
    baseIndex += 1
  }
  return true
}

function analyzeVariant(base: string[], variant: string[], side: 0 | 1): VariantAnalysis | null {
  const insertions: Insertion[] = []
  let baseIndex = 0
  let vIndex = 0

  while (vIndex < variant.length) {
    const line = variant[vIndex]!
    if (baseIndex < base.length && line === base[baseIndex]) {
      // Casa: consome a linha da base.
      baseIndex += 1
    } else if (isWhitespaceLine(line)) {
      // Whitespace extra do variant: não é conteúdo; a linha de base vazia
      // correspondente já é pulada no ramo de conteúdo (targetIndex).
    } else if (baseIndex >= base.length) {
      // Linha de conteúdo além do fim da base: inserção no fim.
      insertions.push({ anchor: base.length, line, normalized: normalizeLine(line), position: vIndex, side })
    } else {
      // Linha de conteúdo do variant que não casa com a base atual: procura a
      // linha esperada da base numa janela (deslocamento de hunk do git —
      // ex. blank line inserido antes faz o git marcar a base como "editada").
      // Se achar, tudo entre o cursor e a posição encontrada é inserção.
      // Se a linha esperada for whitespace, pula as linhas de whitespace da
      // base e procura a próxima linha de conteúdo (blank lines estruturais
      // não são âncora: incidente b3621 — variant sem o blank line da base
      // deixava o cursor preso na linha vazia e o resto virava "inserção").
      let target = base[baseIndex]!
      let targetIndex = baseIndex
      while (targetIndex < base.length && isWhitespaceLine(target)) {
        targetIndex += 1
        target = base[targetIndex]!
      }
      let found = -1
      if (targetIndex < base.length) {
        for (let k = 0; k < SCAN_WINDOW && vIndex + k < variant.length; k += 1) {
          if (variant[vIndex + k] === target) { found = k; break }
        }
        if (found === -1) found = variant.indexOf(target, vIndex)
      }
      if (found === -1) {
        // Linha de conteúdo da base ausente do variant: o restante do
        // variant é inserção antes do fim, ou deleção (matchBaseContent
        // rejeita abaixo).
        for (let k = vIndex; k < variant.length; k += 1) {
          const l = variant[k]!
          if (!isWhitespaceLine(l)) {
            insertions.push({ anchor: base.length, line: l, normalized: normalizeLine(l), position: k, side })
          }
        }
        vIndex = variant.length
        break
      }
      for (let k = vIndex; k < vIndex + found; k += 1) {
        const l = variant[k]!
        if (!isWhitespaceLine(l)) {
          // Âncora: a inserção vai ANTES da linha base[targetIndex] (a
          // próxima linha de conteúdo da base). Quando targetIndex > baseIndex
          // (blank lines puladas), a inserção vai antes do blank — âncora =
          // baseIndex (a última linha de conteúdo consumida). Quando
          // targetIndex === baseIndex, âncora = baseIndex (a linha em si).
          // Em ambos os casos: âncora = baseIndex (a linha base cujo cursor
          // está parado) — a inserção vai ANTES dela.
          const anchor = baseIndex
          insertions.push({ anchor, line: l, normalized: normalizeLine(l), position: k, side })
        }
      }
      // Consome as linhas de whitespace puladas + a linha de conteúdo casada.
      baseIndex = targetIndex + 1
      // Cursor do variant: as linhas [vIndex, vIndex+found) foram inserção e
      // a linha vIndex+found é a casada → pular até DEPOIS dela (o `+= 1`
      // no fim da iteração cobre a própria linha casada).
      vIndex = vIndex + found
    }
    vIndex += 1
  }

  // A variant that does not contain every base content line deleted or edited one.
  if (baseIndex !== base.length && !matchBaseContent(base, variant)) return null
  return { insertions }
}

function compatibleNewline(base: ParsedText, ours: ParsedText, theirs: ParsedText): string | null {
  const styles = [base.newline, ours.newline, theirs.newline].filter((value): value is string => value !== null)
  if (styles.length === 0) return ''
  if (styles.some(style => style !== styles[0])) return null

  if (ours.finalNewline !== theirs.finalNewline) return null
  return styles[0]!
}

function analyze(rawBase: string, rawVariant: string, side: 0 | 1): VariantAnalysis | null {
  const base = parseText(rawBase)
  const variant = parseText(rawVariant)
  return analyzeVariant(base.lines, variant.lines, side)
}

export function detectAdditiveConflict(
  baseRaw: string,
  oursRaw: string,
  theirsRaw: string,
): AdditiveConflictClassification {
  const base = parseText(baseRaw)
  return analyzeVariant(base.lines, parseText(oursRaw).lines, 0) !== null
    && analyzeVariant(base.lines, parseText(theirsRaw).lines, 1) !== null
    ? 'puramente aditivo'
    : 'não-aditivo'
}

/**
 * Dedup semântica: duas inserções com o mesmo conteúdo normalizado
 * (whitespace de borda ignorado) são a mesma linha. O merge mantém a forma
 * do primeiro (ordem lexicográfica/por lado) e descarta as demais, evitando
 * duplicar linhas de fechamento que divergem só em indentação
 * (incidente b3621/task-p2-1161: `  }\n}\n}` vs `}\n}\n}`).
 */

export function mergeAdditive(
  baseRaw: string,
  oursRaw: string,
  theirsRaw: string,
): string | null {
  const base = parseText(baseRaw)
  const ours = parseText(oursRaw)
  const theirs = parseText(theirsRaw)
  const newline = compatibleNewline(base, ours, theirs)
  if (newline === null) return null

  const oursAnalysis = analyze(baseRaw, oursRaw, 0)
  const theirsAnalysis = analyze(baseRaw, theirsRaw, 1)
  if (oursAnalysis === null || theirsAnalysis === null) return null

  // Ordenação determinística: âncora (posição na base), depois conteúdo
  // (lexicográfico), depois lado (ours antes de theirs — o git também dá
  // prioridade ao lado nosso em conflito). A posição original do variant NÃO
  // é usada: ela não é comparável entre os dois lados (cada variant tem a sua
  // própria numeração) e ordenar por ela colocava inserções de um lado depois
  // de linhas de conteúdo da base do outro (duplicava `const b = 2`).
  const allInsertions = [...oursAnalysis.insertions, ...theirsAnalysis.insertions]
    .sort((left, right) => {
      if (left.anchor !== right.anchor) return left.anchor - right.anchor
      if (left.normalized !== right.normalized) return left.normalized < right.normalized ? -1 : 1
      return left.side - right.side
    })

  // Dedup semântica: conteúdo idêntico (whitespace de borda ignorado) em
  // qualquer âncora → mantém uma única linha (a do primeiro na ordenação).
  const seen = new Set<string>()
  const mergedInsertions: Array<{ anchor: number; line: string }> = []
  for (const insertion of allInsertions) {
    if (seen.has(insertion.normalized)) continue
    seen.add(insertion.normalized)
    mergedInsertions.push({ anchor: insertion.anchor, line: insertion.line })
  }

  // Reconstrução determinística: âncora N = inserção vai ANTES da linha N da
  // base (ou depois da linha N-1). As inserções com âncora N são emitidas
  // ANTES da linha base[N]. Blank lines da base que não têm inserções
  // ancoradas nelas são suprimidos quando nenhum dos variants os contém no
  // ponto correspondente (incidente b3621/task-p2-1161).
  const mergedLines: string[] = []
  let nextInsertion = 0
  for (let position = 0; position <= base.lines.length; position += 1) {
    while (nextInsertion < mergedInsertions.length && mergedInsertions[nextInsertion]!.anchor === position) {
      mergedLines.push(mergedInsertions[nextInsertion]!.line)
      nextInsertion += 1
    }
    if (position < base.lines.length) {
      const line = base.lines[position]!
      if (isWhitespaceLine(line) && !blankSurvives(position, base.lines, ours.lines, theirs.lines)) continue
      mergedLines.push(line)
    }
  }

  return mergedLines.join(newline) + (ours.finalNewline ? newline : '')
}
