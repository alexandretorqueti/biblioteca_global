/**
 * V2 — Grounding check das citações da revisão do analista (`REVISAO-ANALISTA-SUBTAREFAS.md` §4 V2).
 *
 * Contrato: módulo PURO (zero I/O — sem fs, child_process, rede, banco e sem import de
 * outros módulos de review). Verifica se as evidências `arquivo:linha — "trecho"` citadas
 * pelo analista existem de fato no diff da rodada (detecção mecânica de alucinação da revisão).
 *
 * - `parseReviewDiff(rawUnifiedDiff)`: parse de diff unified (`git diff`) em hunks por arquivo.
 * - `checkReviewCitations(input)`: valida as citações de `criteria[].evidencia` contra o diff
 *   (`evidence.kind === 'diff'`) ou contra o relatório do DEV (`evidence.kind === 'relatorio'`,
 *   subtarefa sem código — D3). A entrada `criteria[]` é tipada estruturalmente
 *   (`{ criterio?: string; evidencia?: string | null }`) para ser compatível por posição com
 *   `ParsedVerdict.criteria[]` quando T2/`verdictParser` existir, mantendo T3 paralelizável.
 *
 * Normalização dos dois lados (espec §4 V2): trim + colapso de whitespace interno a espaço
 * único; no modo diff, os prefixos de linha (`+`, `-`, espaço) são removidos de cada linha de
 * hunk antes de compor o texto pesquisável do arquivo. Matching case-sensitive.
 *
 * Regras do modo diff:
 * - arquivo citado ausente do diff → invalid `arquivo_fora_do_diff`;
 * - arquivo presente mas trecho não casa → invalid `trecho_nao_encontrado`;
 * - linha citada fora da janela do hunk é TOLERADA se o trecho bater;
 * - trecho sem âncora de arquivo é procurado em todos os arquivos do diff.
 *
 * Regras do modo relatório: arquivo/linha são ignorados; trecho deve aparecer no texto
 * normalizado do relatório; ausente → `trecho_nao_encontrado` (jamais `arquivo_fora_do_diff`).
 *
 * Saída: `{ citations_total, citations_valid, invalid[] }` — alimenta as colunas
 * `citations_total`/`citations_valid`/`citations_invalid` de `motor_subtask_reviews` (§5)
 * e a métrica V8 (taxa de citações válidas por modelo).
 *
 * Fora de escopo (outras subtarefas): política de rebaixar confiança/segunda opinião (V6/T5),
 * taxa por modelo (V8/T11), wiring no WorkerLauncher (T7), parsing do veredito (T2).
 */

/** Critério da revisão como consumido por V2 (tipagem estrutural — compatível com `ParsedVerdict.criteria[]` de T2). */
export type ReviewCitationCriterion = {
  criterio?: string
  evidencia?: string | null
}

/** Arquivo do diff parseado: path normalizado + linhas de hunk (conteúdo, sem cabeçalhos). */
export type ReviewDiffFile = {
  path: string
  hunkLines: string[]
}

/** Evidência contra a qual as citações são verificadas. */
export type ReviewCitationEvidence =
  | { kind: 'diff'; files: ReviewDiffFile[] }
  | { kind: 'relatorio'; text: string }

/** Entrada de `checkReviewCitations`. */
export type ReviewCitationCheckInput = {
  criteria: readonly ReviewCitationCriterion[]
  evidence: ReviewCitationEvidence
}

/** Motivos de invalidação (conjunto fechado). */
export type ReviewCitationInvalidReason = 'arquivo_fora_do_diff' | 'trecho_nao_encontrado'

/** Citação inválida detectada. */
export type ReviewCitationInvalid = {
  arquivo: string | null
  linha: number | null
  trecho: string
  motivo: ReviewCitationInvalidReason
}

/** Resultado do grounding check. */
export type ReviewCitationCheckResult = {
  citations_total: number
  citations_valid: number
  invalid: ReviewCitationInvalid[]
}

/** Citação extraída de um `evidencia` (uso interno do extrator). */
type ExtractedCitation = {
  arquivo: string | null
  linha: number | null
  trecho: string
}

/**
 * Normalização canônica dos dois lados do comparador: colapsa whitespace interno a espaço
 * único e faz trim. Usada em trecho, texto de hunk e texto de relatório.
 */
function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Normaliza o path de um diff: remove prefixos `a/`, `b/` e `./` (ordem: `./` primeiro).
 * Caminhos com `/dev/null` nunca chegam aqui — são descartados no parse.
 */
function normalizeDiffPath(rawPath: string): string {
  let out = rawPath.trim()
  if (out.startsWith('./')) out = out.slice(2)
  if (out.startsWith('a/') || out.startsWith('b/')) out = out.slice(2)
  return out
}

/** Path de lado `---`/`+++` de um hunk; `/dev/null` vira `null` (lado inexistente). */
function sidePath(rawSide: string): string | null {
  const trimmed = rawSide.trim()
  if (trimmed === '' || trimmed === '/dev/null') return null
  return normalizeDiffPath(trimmed)
}

/**
 * Resolve o path final de um arquivo de diff: lado novo (`+++`) tem precedência; se for
 * `/dev/null` (arquivo deletado), usa o lado antigo (`---`); fallback: cabeçalho `diff --git`.
 */
function resolveFilePath(bPath: string | null, aPath: string | null, gitPath: string | null): string | null {
  return bPath ?? aPath ?? gitPath
}

/**
 * Parse de diff unified (`git diff`) em hunks por arquivo.
 *
 * Ignora cabeçalhos `--- `/`+++ `/`@@`, marcadores `\ No newline at end of file`, linhas de
 * metadados (`index`, `new file mode`, etc.) e o cabeçalho `diff --git` (usado só como
 * fallback de path). `path` é normalizado (strip de `a/`, `b/`, `./`). Arquivos sem path
 * utilizável (ambos os lados `/dev/null` e sem cabeçalho `diff --git`) são descartados.
 * Hunks múltiplos do mesmo arquivo são agregados em `hunkLines` (na ordem do diff).
 */
export function parseReviewDiff(rawUnifiedDiff: string): ReviewDiffFile[] {
  const files: ReviewDiffFile[] = []
  const byPath = new Map<string, ReviewDiffFile>()
  let gitPath: string | null = null
  let aPath: string | null = null
  let bPath: string | null = null
  let current: ReviewDiffFile | null = null
  let inHunk = false

  const fileFor = (path: string | null): ReviewDiffFile | null => {
    if (!path) return null
    let file = byPath.get(path)
    if (!file) {
      file = { path, hunkLines: [] }
      byPath.set(path, file)
      files.push(file)
    }
    return file
  }

  for (const rawLine of rawUnifiedDiff.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine

    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
      gitPath = match ? normalizeDiffPath(match[2] ?? '') : null
      aPath = null
      bPath = null
      current = null
      inHunk = false
      continue
    }
    if (line.startsWith('--- ')) {
      aPath = sidePath(line.slice(4))
      inHunk = false
      current = null
      continue
    }
    if (line.startsWith('+++ ')) {
      bPath = sidePath(line.slice(4))
      inHunk = false
      current = null
      continue
    }
    if (line.startsWith('@@')) {
      const path = resolveFilePath(bPath, aPath, gitPath)
      current = fileFor(path)
      inHunk = current !== null
      continue
    }
    if (!inHunk || current === null) continue

    // Marcador "\ No newline at end of file" — ignorado (não é conteúdo).
    if (line.startsWith('\\')) continue
    // Linhas de conteúdo do hunk: adicionadas, removidas e contexto.
    if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
      current.hunkLines.push(line)
    }
  }

  return files
}

/** Âncora de citação: caminho com extensão + linha opcional (`:linha` ou `:linha-fim`). */
const CITATION_ANCHOR_RE =
  /(?<![A-Za-z0-9_])((?:[A-Za-z0-9_@.\-/]*[A-Za-z0-9_\-])?\.[A-Za-z0-9]+)(?::(\d+)(?:-(\d+))?)?/g

/** Trechos entre aspas: `"…"`, `“…”`, `'…'`, `‘…’`, `` `…` ``. */
const QUOTED_SPAN_RE =
  /"([^"]*)"|\u201C([^\u201D]*)\u201D|'([^']*)'|\u2018([^\u2019]*)\u2019|`([^`]*)`/g

/** Fallback sem aspas: texto após travessão/hífen seguinte à âncora (`—`, `–`, ` - `). */
const DASH_TRECHO_RE = /(?:—|–| - )\s*([^\n]+)/

/**
 * Extrai citações de um `evidencia` (tolerante):
 * - cada âncora `arquivo[:linha[-fim]]` casa com o trecho quoted mais à sua frente;
 * - âncora sem quoted span usa o fallback de travessão/hífen seguinte à âncora;
 * - quoted spans sem âncora anterior viram citações com `arquivo = null` (busca em todos os
 *   arquivos no modo diff);
 * - evidencia SEM nenhum trecho extraível (prosa pura, ou âncora sem trecho) NÃO conta como
 *   citação — decisões de ausência de evidência pertencem a V1/V3, não a V2.
 */
export function extractCitations(evidencia: string): ExtractedCitation[] {
  const anchors = [...evidencia.matchAll(CITATION_ANCHOR_RE)].map((match) => ({
    arquivo: normalizeDiffPath(match[1] ?? ''),
    linha: match[2] !== undefined ? Number.parseInt(match[2], 10) : null,
    start: match.index,
    end: match.index + match[0].length,
  }))

  const quotes = [...evidencia.matchAll(QUOTED_SPAN_RE)].map((match) => {
    const trecho = match.slice(1).find((group) => group !== undefined) ?? ''
    return { trecho, start: match.index, end: match.index + match[0].length }
  })

  const usedQuotes = new Set<number>()
  const citations: ExtractedCitation[] = []

  const pushCitation = (arquivo: string | null, linha: number | null, trecho: string): void => {
    const normalized = normalizeWhitespace(trecho)
    if (normalized !== '') citations.push({ arquivo, linha, trecho: normalized })
  }

  for (let anchorIndex = 0; anchorIndex < anchors.length; anchorIndex++) {
    const anchor = anchors[anchorIndex]
    if (anchor === undefined) continue
    // Trecho quoted mais à frente da âncora (antes da próxima âncora, se houver).
    const nextAnchor = anchorIndex + 1 < anchors.length ? anchors[anchorIndex + 1] : undefined
    const nextAnchorStart = nextAnchor !== undefined ? nextAnchor.start : evidencia.length
    let bestQuoteIndex = -1
    for (let quoteIndex = 0; quoteIndex < quotes.length; quoteIndex++) {
      if (usedQuotes.has(quoteIndex)) continue
      const quote = quotes[quoteIndex]
      if (quote === undefined) continue
      if (quote.start < anchor.end || quote.start >= nextAnchorStart) continue
      const bestQuote = bestQuoteIndex >= 0 ? quotes[bestQuoteIndex] : undefined
      if (bestQuote === undefined || quote.start < bestQuote.start) bestQuoteIndex = quoteIndex
    }
    const bestQuote = bestQuoteIndex >= 0 ? quotes[bestQuoteIndex] : undefined
    if (bestQuote !== undefined) {
      usedQuotes.add(bestQuoteIndex)
      pushCitation(anchor.arquivo, anchor.linha, bestQuote.trecho)
      continue
    }
    // Fallback sem aspas: texto após travessão/hífen seguinte à âncora.
    const tail = evidencia.slice(anchor.end, nextAnchorStart)
    const dashMatch = DASH_TRECHO_RE.exec(tail)
    if (dashMatch) pushCitation(anchor.arquivo, anchor.linha, dashMatch[1] ?? '')
  }

  // Quoted spans sem âncora associada → citação sem arquivo (busca em todos os arquivos).
  quotes.forEach((quote, quoteIndex) => {
    if (usedQuotes.has(quoteIndex)) return
    pushCitation(null, null, quote.trecho)
  })

  return citations
}

/**
 * Compõe o texto pesquisável de um arquivo do diff: remove o prefixo de cada linha de hunk
 * (`+`, `-`, espaço), normaliza cada linha e concatena com espaço único — assim um trecho
 * multi-linha (cujos newlines colapsam a espaço) casa contra o texto contínuo normalizado.
 */
function buildDiffSearchText(hunkLines: readonly string[]): string {
  const parts: string[] = []
  for (const rawLine of hunkLines) {
    const line = rawLine.startsWith('+') || rawLine.startsWith('-') || rawLine.startsWith(' ')
      ? rawLine.slice(1)
      : rawLine
    const normalized = normalizeWhitespace(line)
    if (normalized !== '') parts.push(normalized)
  }
  return parts.join(' ')
}

/**
 * Função principal do grounding check V2. Valida as citações de `criteria[].evidencia`
 * contra o diff da rodada (`evidence.kind === 'diff'`) ou contra o relatório do DEV
 * (`evidence.kind === 'relatorio'` — subtarefa sem código, D3).
 *
 * Saída: `{ citations_total, citations_valid, invalid[] }`. `invalid[].motivo` é restrito a
 * `'arquivo_fora_do_diff' | 'trecho_nao_encontrado'`; no modo relatório esse motivo jamais
 * é emitido (arquivo/linha são ignorados na validação).
 */
export function checkReviewCitations(input: ReviewCitationCheckInput): ReviewCitationCheckResult {
  const { criteria, evidence } = input

  const citations: ExtractedCitation[] = []
  for (const criterion of criteria) {
    const evidencia = criterion.evidencia
    if (typeof evidencia !== 'string' || evidencia.trim() === '') continue
    citations.push(...extractCitations(evidencia))
  }

  const invalid: ReviewCitationInvalid[] = []

  if (evidence.kind === 'diff') {
    const fileTexts = new Map<string, string>()
    for (const file of evidence.files) {
      fileTexts.set(normalizeDiffPath(file.path), buildDiffSearchText(file.hunkLines))
    }
    for (const citation of citations) {
      if (citation.arquivo !== null) {
        const fileText = fileTexts.get(normalizeDiffPath(citation.arquivo))
        if (fileText === undefined) {
          invalid.push({
            arquivo: citation.arquivo,
            linha: citation.linha,
            trecho: citation.trecho,
            motivo: 'arquivo_fora_do_diff',
          })
          continue
        }
        // Linha citada fora da janela do hunk é tolerada: o match é só do trecho.
        if (!fileText.includes(citation.trecho)) {
          invalid.push({
            arquivo: citation.arquivo,
            linha: citation.linha,
            trecho: citation.trecho,
            motivo: 'trecho_nao_encontrado',
          })
        }
        continue
      }
      // Trecho sem âncora de arquivo: procurado em todos os arquivos do diff.
      const found = [...fileTexts.values()].some((text) => text.includes(citation.trecho))
      if (!found) {
        invalid.push({
          arquivo: null,
          linha: null,
          trecho: citation.trecho,
          motivo: 'trecho_nao_encontrado',
        })
      }
    }
  } else {
    // Modo relatório (subtarefa sem código): arquivo/linha ignorados; trecho validado
    // contra o texto normalizado do relatório do DEV.
    const reportText = normalizeWhitespace(evidence.text)
    for (const citation of citations) {
      if (!reportText.includes(citation.trecho)) {
        invalid.push({
          arquivo: citation.arquivo,
          linha: citation.linha,
          trecho: citation.trecho,
          motivo: 'trecho_nao_encontrado',
        })
      }
    }
  }

  return {
    citations_total: citations.length,
    citations_valid: citations.length - invalid.length,
    invalid,
  }
}
