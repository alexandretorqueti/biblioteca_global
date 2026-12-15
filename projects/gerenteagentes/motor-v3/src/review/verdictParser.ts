import { healSplitContractKeywords } from '../shared/contractTextHeal.js'

/**
 * Parser do veredito estruturado do analista (V1) — tarefa task-p2-1207, subtarefa 1.
 *
 * Ver `docs/REVISAO-ANALISTA-SUBTAREFAS.md` §4 V1. Este módulo é uma FUNÇÃO PURA:
 * zero I/O, zero rede, zero banco, zero bus — ele apenas converte o texto que o
 * analista devolveu na revisão de uma subtarefa no contrato tipado abaixo, no
 * espírito tolerante do `parseAnalystReply` (src/analysis/AnalystReply.ts).
 *
 * Contrato esperado (tolerante a formatação):
 *
 *   VEREDITO: aprovado | reprovado
 *   CONFIANÇA: <0-100>%            (aceita também CONFIANCA / CONFIDENCE, com ou sem %)
 *   RESUMO: <1 parágrafo>
 *   MOTIVOS: <lista, se reprovado>
 *   ORIENTACOES_PARA_O_DEV: <o que corrigir / o que analisar na justificativa>
 *   PERGUNTA_POR_CRITERIO: <bloco V3, repetível>
 *   JUSTIFICATIVA_DA_CONFIANCA: <obrigatório se confiança < 70>
 *
 * Regras do parser:
 * - Aceita variações de maiúsculas/minúsculas, acentuação de CONFIANÇA,
 *   markdown bold (`**`), cercas de código (```), `%` presente ou ausente,
 *   múltiplas quebras de linha e indentação.
 * - Confiança fora de 0–100 é clampada; valor não numérico ou ausente vira `null`
 *   (registra a ausência, NÃO invalida o veredito).
 * - Veredito ausente, ilegível ou ambíguo (valores conflitantes, valor fora do
 *   domínio) resulta em `unavailable` — nunca aprovação silenciosa.
 * - O texto integral é preservado em `raw` (incluindo a JUSTIFICATIVA_DA_CONFIANCA).
 *   A obrigatoriedade dessa justificativa quando confiança < 70 é aplicada a
 *   jusgate (WorkerLauncher/review runner), não aqui.
 *
 * Modo de falha → evento de catálogo: `review_verdict_unparseable` (ver §6 do
 * desenho); a constante abaixo materializa esse vínculo sem fazer wiring de
 * banco/RabbitMQ (isso pertence à tarefa T9 do catálogo).
 */

/** Veredito do analista para a rodada de revisão. */
export type ReviewVerdict = 'aprovado' | 'reprovado' | 'unavailable'

/**
 * Item do bloco `PERGUNTA_POR_CRITERIO` (V3). Campos opcionais para consumo
 * futuro pela verificação de cobertura (`structuralChecks.ts`, T4) e pelo
 * grounding check de citações (`citationCheck.ts`, T3).
 */
export interface ParsedCriterion {
  /** Nome/identificador do critério quando declarável (ex.: `CRITERIO: <texto>`). */
  criterio?: string
  /** Pergunta formulada pelo analista sobre o critério. */
  pergunta?: string
  /** Evidência citada (`arquivo:linha — "trecho"`), extraída quando presente. */
  evidencia?: string
  /** Texto bruto do bloco, como o parser o capturou. */
  raw: string
}

/** Contrato de saída do parser (V1). */
export interface ParsedVerdict {
  verdict: ReviewVerdict
  /** Confiança declarada 0–100 (clampada); `null` quando ausente ou não numérica. */
  confidence: number | null
  /** Texto de RESUMO (parágrafo ou continuação de múltiplas linhas) ou `''`. */
  summary: string
  /** Itens de MOTIVOS (linhas/bullets), normalizados; `[]` quando ausente. */
  reasons: string[]
  /** Texto de ORIENTACOES_PARA_O_DEV ou `''`. */
  guidance: string
  /** Blocos PERGUNTA_POR_CRITERIO capturados; `[]` quando ausente. */
  criteria: ParsedCriterion[]
  /** Texto integral da resposta, sem alterações. */
  raw: string
  /** Texto de JUSTIFICATIVA_DA_CONFIANCA ou `''` (apenas capturado aqui). */
  confidenceJustification: string
}

/**
 * Evento de catálogo associado ao modo de falha "veredito ilegível/ausente"
 * (`verdict: 'unavailable'`). Ver §6 de `docs/REVISAO-ANALISTA-SUBTAREFAS.md`.
 *
 * Este parser NÃO dispara o evento — ele apenas expõe o código para que o
 * wiring (catálogo/reações, tarefa T9) e o review runner consumam a mesma
 * constante. Seed de banco/RabbitMQ é responsabilidade da T9.
 */
export const REVIEW_VERDICT_UNPARSEABLE_EVENT = 'review_verdict_unparseable'

/** Valores aceitos para o campo VEREDITO. */
const VERDICT_VALUES: readonly string[] = ['aprovado', 'reprovado']

/**
 * Chaves reconhecidas pelo parser, na forma NORMALIZADA (sem acento, caixa
 * alta) — a mesma forma produzida por `normalizeForKey`. As constantes DEVEM
 * estar sem acento: a comparação acontece após normalização (CONFIANÇA ≡
 * CONFIANCA ≡ CONFIDENCE).
 */
const KEY_VEREDITO = 'VEREDITO'
const KEY_CONFIDENCE = ['CONFIANCA', 'CONFIDENCE']
const KEY_RESUMO = 'RESUMO'
const KEY_MOTIVOS = 'MOTIVOS'
const KEY_ORIENTACOES = 'ORIENTACOES_PARA_O_DEV'
const KEY_CRITERIO = 'PERGUNTA_POR_CRITERIO'
const KEY_CONFIDENCE_JUSTIFICATION = 'JUSTIFICATIVA_DA_CONFIANCA'

/** Todas as chaves do contrato, na forma normalizada. */
const ALL_KEYS: readonly string[] = [
  KEY_VEREDITO,
  ...KEY_CONFIDENCE,
  KEY_RESUMO,
  KEY_MOTIVOS,
  KEY_ORIENTACOES,
  KEY_CRITERIO,
  KEY_CONFIDENCE_JUSTIFICATION,
]

/** Linha já normalizada/detectada, com a chave reconhecida (se houver). */
interface NormalizedLine {
  /** Linha original, preservada. */
  original: string
  /** Linha normalizada para comparação (sem markdown/bullet/acentos, caixa alta). */
  key: string
  /** Valor após a chave, preservando acentos e caixa originais; `''` quando a chave está vazia. */
  value: string
  /** true quando a linha inicia com uma chave reconhecida do contrato. */
  isKeyLine: boolean
  /** Nome da chave reconhecida (forma normalizada); `null` quando não é linha de chave. */
  keyName: string | null
}

/**
 * Remove cercas de código Markdown (``` ... ```), mantendo o texto interno.
 * Conservador: só remove as linhas de delimitador de cerca.
 */
function stripCodeFences(text: string): string {
  return text
    .split(/\r?\n/)
    .filter(line => !/^\s*```/.test(line))
    .join('\n')
}

/**
 * Normaliza uma linha para COMPARAÇÃO de chave: remove markdown bold (`**`),
 * bullet de lista, heading Markdown, espaços múltiplos, acentos e coloca em
 * caixa alta. Usada apenas para decidir qual chave a linha inicia — o VALOR
 * extraído sai da forma crua (`extractValueAfterKey`).
 */
function normalizeForKey(line: string): string {
  const cleaned = line
    .replace(/\*\*/g, '') // markdown bold
    .replace(/^\s*[-*]\s+/, '') // bullet de lista
    .replace(/^\s*#+\s*/, '') // heading Markdown
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
}

/**
 * Extrai o VALOR de uma linha que inicia com `keyName` (forma normalizada),
 * preservando acentos/caixa originais do texto. Retorna `null` quando a linha
 * não casa com a chave.
 *
 * Casa no INÍCIO da linha: a chave pode vir seguida de `:` ou espaço (ou ser a
 * linha inteira). Ex.: `- **CONFIANÇA**: 90%` → `90%`.
 */
function extractValueAfterKey(line: string, keyName: string): string | null {
  const cleaned = line.replace(/\*\*/g, '').normalize('NFC')
  const normalized = normalizeForKey(cleaned)
  if (!normalized.startsWith(keyName)) return null
  if (normalized.length > keyName.length) {
    const next = normalized.charAt(keyName.length)
    if (next !== ':' && next !== ' ') return null
  }

  // Pula indentação/bullet/heading antes da chave (linhas podem ser indentadas
  // ou vir como bullet de lista). Não consome ':' nem letras.
  let pos = 0
  while (pos < cleaned.length && /[\s#]/.test(cleaned.charAt(pos))) pos++
  const bullet = cleaned.charAt(pos)
  if (bullet === '-' || bullet === '*') {
    pos++
    while (pos < cleaned.length && /\s/.test(cleaned.charAt(pos))) pos++
  }

  // O nome da chave pode conter acentos (CONFIANÇA, JUSTIFICATIVA_DA_CONFIANÇA),
  // então o comprimento na forma normalizada NÃO vale na crua. Percorre a crua
  // character a character, comparando cada caractere com a forma normalizada
  // correspondente, até consumir keyName.
  let consumed = 0
  let normPos = 0
  while (consumed < keyName.length && pos < cleaned.length) {
    const ch = cleaned.charAt(pos)
    const chNorm = ch
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
    if (chNorm === keyName.charAt(consumed)) {
      consumed += 1
      normPos += 1
    } else {
      // Caractere não casa com a chave esperada.
      return null
    }
    pos += 1
  }
  if (consumed < keyName.length) return null
  // Verifica o delimitador após a chave na forma normalizada.
  if (normPos < normalized.length) {
    const next = normalized.charAt(normPos)
    if (next !== ':' && next !== ' ') return null
  }

  // Valor = restante da linha crua após a chave, sem `:`/espaços iniciais.
  const rest = cleaned.slice(pos).replace(/^[\s:]+/, '')
  return rest.trim()
}

/**
 * Divide o texto em linhas normalizadas e marca aquelas que iniciam uma chave
 * do contrato, extraindo o valor (quando inline).
 */
function toNormalizedLines(text: string): NormalizedLine[] {
  const cleaned = stripCodeFences(text)
  const lines = cleaned.split(/\r?\n/)
  const result: NormalizedLine[] = []

  for (const original of lines) {
    const key = normalizeForKey(original)
    let value = ''
    let isKeyLine = false
    let keyName: string | null = null

    for (const name of ALL_KEYS) {
      const extracted = extractValueAfterKey(original, name)
      if (extracted !== null) {
        value = extracted
        isKeyLine = true
        keyName = name
        break
      }
    }

    result.push({ original, key, value, isKeyLine, keyName })
  }

  return result
}

/**
 * true quando a linha inicia com `keyName` (forma normalizada).
 */
function lineStartsWithKey(line: NormalizedLine, keyName: string): boolean {
  return line.isKeyLine && line.keyName === keyName
}

/**
 * Coleta o conteúdo pertencente a uma chave: o valor inline da linha de chave
 * (se não vazio) mais todas as linhas de continuação até a próxima linha de
 * chave reconhecida (ou o fim). Linhas em branco encerram a captura (RESUMO é
 * 1 parágrafo; o texto extra fora do contrato não vaza para a seção).
 */
function collectSection(lines: NormalizedLine[], keyName: string): string {
  const parts: string[] = []
  let capturing = false

  for (const line of lines) {
    if (line.isKeyLine) {
      capturing = line.keyName === keyName
      if (capturing && line.value) {
        parts.push(line.value)
      }
      continue
    }
    if (!capturing) continue
    if (line.original.trim() === '') break // fim do parágrafo/seção
    parts.push(line.original.trim())
  }

  return parts.join('\n').trim()
}

/**
 * Interpreta o campo VEREDITO a partir de todas as ocorrências da chave.
 *
 * Regra de segurança: qualquer ambiguidade (valores de domínio conflitantes,
 * valor fora do domínio, múltiplas declarações divergentes) resulta em
 * `'unavailable'` — nunca aprovação silenciosa. Ausência também é `unavailable`.
 */
function parseVerdict(lines: NormalizedLine[]): ReviewVerdict {
  const occurrences: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    if (!lineStartsWithKey(line, KEY_VEREDITO)) continue

    if (line.value) {
      occurrences.push(line.value)
    } else {
      // Veredito pode estar nas linhas seguintes (continuação).
      const next = lines.slice(i + 1).find(l => l.original.trim() !== '')
      if (next) occurrences.push(next.original.trim())
    }
  }

  if (occurrences.length === 0) {
    return 'unavailable'
  }

  const seen = new Set<ReviewVerdict>()
  for (const occurrence of occurrences) {
    const clean = occurrence
      .replace(/\*\*/g, '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim()

    // Valor exato do domínio (aprovado | reprovado).
    const exact = VERDICT_VALUES.find(v => v === clean)
    if (exact) {
      seen.add(exact as ReviewVerdict)
      continue
    }

    // Sinônimos tolerantes.
    if (/^(aprovado|aprovacao|ok|lgtm|approve[d]?)$/.test(clean)) {
      seen.add('aprovado')
      continue
    }
    if (/^(reprovado|reprovacao|rejeitado|reject(ed)?|n[aã]o[- ]aprovado)$/.test(clean)) {
      seen.add('reprovado')
      continue
    }

    // Valor fora do domínio → ambíguo → unavailable.
    return 'unavailable'
  }

  if (seen.size === 1) {
    return seen.values().next().value as ReviewVerdict
  }

  // Múltiplos valores de domínio conflitantes → ambíguo.
  return 'unavailable'
}

/**
 * Interpreta o campo de confiança. Retorna `null` quando ausente ou não
 * numérico (registra a ausência sem invalidar o veredito); valores fora de
 * 0–100 são clampados para o intervalo.
 */
function parseConfidence(lines: NormalizedLine[]): number | null {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const isConfidenceKey = line.keyName !== null && KEY_CONFIDENCE.includes(line.keyName)
    if (!line.isKeyLine || !isConfidenceKey) continue

    // Valor pode estar inline ("CONFIANCA: 90%") ou na linha seguinte.
    let text = line.value.replace(/\*\*/g, '')
    if (!text) {
      const next = lines.slice(i + 1).find(l => l.original.trim() !== '')
      if (!next) return null
      text = next.original.trim()
    }

    // Aceita "90", "90%", "90 %", "-20" — pega o primeiro número (com sinal).
    const match = text.match(/(-?\d+(?:[.,]\d+)?)/)
    const numericText = match?.[1]
    if (!numericText) return null

    const parsed = Number.parseFloat(numericText.replace(',', '.'))
    if (!Number.isFinite(parsed)) return null

    // Clamp 0–100: fora do intervalo é clampado (não invalida).
    return Math.min(100, Math.max(0, Math.round(parsed)))
  }

  return null
}

/**
 * Divide o texto de MOTIVOS em itens de lista (linhas/bullets) ou, na
 * ausência de marcadores, em linhas individuais.
 */
function parseReasons(text: string): string[] {
  if (!text) return []

  const items: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\*\*/g, '').trim()
    if (!line) continue

    // Bullet explícito: "-", "*", "•" ou item numerado "1." / "1)".
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s*(.+)$/)
    if (bullet) {
      const item = (bullet[1] ?? '').trim()
      if (item) items.push(item)
      continue
    }

    // Linha sem marcador: cada linha vira um item (tolerante).
    items.push(line)
  }

  return items
}

/**
 * Captura os blocos `PERGUNTA_POR_CRITERIO` (podem se repetir). Cada bloco vai
 * da sua linha de chave até a próxima linha de chave reconhecida ou o fim.
 * Campos `criterio`/`pergunta`/`evidencia` são extraídos tolerantes e ficam
 * opcionais para consumo futuro (V2/V3).
 */
function parseCriteria(lines: NormalizedLine[]): ParsedCriterion[] {
  const criteria: ParsedCriterion[] = []
  let current: NormalizedLine[] | null = null

  const flush = () => {
    if (!current || current.length === 0) return
    const raw = current.map(l => l.original).join('\n').trim()
    const text = current.map(l => l.value || l.original.trim()).join('\n')
    // Normaliza acentos só para o matching dos subcampos (CRITERIO/PERGUNTA/EVIDENCIA).
    const textForMatch = text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')

    // Subcampos ancorados no INÍCIO de uma linha (multiline) — evita casar com
    // prefixos/sufixos das chaves do bloco (ex.: PERGUNTA_POR_CRITERIO).
    const perguntaMatch = textForMatch.match(/^PERGUNTA\s*[:\-]\s*(.+)$/im)
    const evidenciaMatch = textForMatch.match(/^EVIDENCIA\s*[:\-]\s*(.+)$/im)

    // Quando o bloco declara o critério inline (`PERGUNTA_POR_CRITERIO: <x>`),
    // o valor da própria chave é o critério; senão, procura a sublinha CRITERIO:.
    const criterioMatch = textForMatch.match(/^CRITERIO\s*[:\-]\s*(.+)$/im)
    const inlineValue = (current[0]?.value ?? '').trim()
    const criterio = inlineValue || (criterioMatch?.[1] ?? '').trim()

    criteria.push({
      criterio: criterio || undefined,
      pergunta: (perguntaMatch?.[1] ?? '').trim() || undefined,
      evidencia: (evidenciaMatch?.[1] ?? '').trim() || undefined,
      raw,
    })
    current = null
  }

  for (const line of lines) {
    if (lineStartsWithKey(line, KEY_CRITERIO)) {
      flush()
      current = [line]
      continue
    }
    if (line.isKeyLine) {
      // Outra linha de chave do contrato encerra o bloco atual.
      if (current) flush()
      continue
    }
    if (current && line.original.trim() !== '') {
      current.push(line)
    }
  }
  flush()

  return criteria
}

/**
 * Faz o parse tolerante da resposta do analista e devolve o contrato V1.
 *
 * FUNÇÃO PURA: não lança exceção para texto malformado (retorna `unavailable`
 * com `raw` preservado) e não realiza qualquer I/O.
 */
export function parseReviewVerdict(text: string): ParsedVerdict {
  const raw = typeof text === 'string' ? text : ''
  // Defesa (2026-12-15): reconstrói VEREDITO/APROVADO/REPROVADO rasgados por
  // newline (join("\n") do Console sobre fragmentos de streaming) antes do
  // casamento por linha — ver src/shared/contractTextHeal.ts.
  const lines = toNormalizedLines(healSplitContractKeywords(raw))

  const verdict = parseVerdict(lines)
  const confidence = parseConfidence(lines)
  const summary = collectSection(lines, KEY_RESUMO)
  const reasons = parseReasons(collectSection(lines, KEY_MOTIVOS))
  const guidance = collectSection(lines, KEY_ORIENTACOES)
  const criteria = parseCriteria(lines)
  const confidenceJustification = collectSection(lines, KEY_CONFIDENCE_JUSTIFICATION)

  return {
    verdict,
    confidence,
    summary,
    reasons,
    guidance,
    criteria,
    raw,
    confidenceJustification,
  }
}
