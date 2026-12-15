/**
 * Parser do veredito do Monitor-Resolvedor.
 *
 * A missão (`monitor.resolucao_bloqueio`) exige resposta no formato:
 *
 *   STATUS: RESOLVIDO | PARCIALMENTE_RESOLVIDO | NAO_RESOLVIDO
 *   ORIGEM: DEV | TESTES_DEV | MOTOR | EXTERNO
 *   CAUSA: ... CORREÇÃO: ... VALIDAÇÃO: ... DEPLOY: ... RETOMADA: ...
 *   MENSAGEM_CHAT: ...
 *   ERRO_RESUMIDO: ... SOLUCAO_RESUMIDA: ... SOLUCAO_UTILIZADA_ID: ... (opcionais)
 *
 * O parser é tolerante: aceita variações sem acento, headers em qualquer
 * caixa, cercas de código e texto extra antes/depois. Resposta sem STATUS
 * é `parseable=false` e tratada de forma conservadora (bloqueio permanece).
 *
 * task-p2-1180 (documentação de soluções): os headers opcionais alimentam o
 * catálogo do Monitor. Ausentes, `errorSummary`/`solutionSummary` caem na
 * truncagem de CAUSA/CORREÇÃO e `usedSolutionId` é `null` (used_existing=false
 * no registro).
 */

import { healSplitContractKeywords } from '../shared/contractTextHeal.js'

export type MonitorVerdictStatus = 'RESOLVIDO' | 'PARCIALMENTE_RESOLVIDO' | 'NAO_RESOLVIDO'
export type MonitorVerdictOrigin = 'DEV' | 'TESTES_DEV' | 'MOTOR' | 'EXTERNO' | 'DESCONHECIDA'

export interface MonitorVerdict {
  status: MonitorVerdictStatus
  origin: MonitorVerdictOrigin
  cause: string
  correction: string
  validation: string
  deploy: string
  resumption: string
  /** Mensagem destinada ao chat da tarefa (MENSAGEM_CHAT ou síntese). */
  chatMessage: string
  /** ERRO_RESUMIDO; fallback: CAUSA truncada (registro no catálogo). */
  errorSummary: string
  /** SOLUCAO_RESUMIDA; fallback: CORREÇÃO truncada (registro no catálogo). */
  solutionSummary: string
  /** SOLUCAO_UTILIZADA_ID numérico quando presente; null caso contrário. */
  usedSolutionId: number | null
  /** Resposta bruta do worker. */
  raw: string
  /** false quando não foi possível extrair STATUS (resposta fora do contrato). */
  parseable: boolean
}

const SECTION_HEADERS = ['CAUSA', 'CORREÇÃO', 'CORRECAO', 'VALIDAÇÃO', 'VALIDACAO', 'DEPLOY', 'RETOMADA', 'MENSAGEM_CHAT', 'ERRO_RESUMIDO', 'SOLUCAO_RESUMIDA', 'SOLUCAO_UTILIZADA_ID'] as const

const STATUS_VALUES: MonitorVerdictStatus[] = ['RESOLVIDO', 'PARCIALMENTE_RESOLVIDO', 'NAO_RESOLVIDO']
const ORIGIN_VALUES: MonitorVerdictOrigin[] = ['DEV', 'TESTES_DEV', 'MOTOR', 'EXTERNO']

export function parseMonitorVerdict(response: string): MonitorVerdict {
  const raw = response ?? ''
  // Defesa (2026-12-15): ver contractTextHeal — reconstrói headers/valores
  // de contrato rasgados por newline antes do casamento por linha.
  const text = healSplitContractKeywords(stripCodeFences(raw))
  const status = matchEnum(text, 'STATUS', STATUS_VALUES)
  const origin = matchEnum(text, 'ORIGEM', ORIGIN_VALUES) ?? 'DESCONHECIDA'
  const sections = extractSections(text)
  const cause = sections.get('CAUSA') ?? ''
  const correction = sections.get('CORREÇÃO') ?? sections.get('CORRECAO') ?? ''
  const validation = sections.get('VALIDAÇÃO') ?? sections.get('VALIDACAO') ?? ''
  const deploy = sections.get('DEPLOY') ?? ''
  const resumption = sections.get('RETOMADA') ?? ''
  const explicitChat = (sections.get('MENSAGEM_CHAT') ?? '').trim()
  const errorSummary = summarize(sections.get('ERRO_RESUMIDO'), cause, ERROR_SUMMARY_MAX)
  const solutionSummary = summarize(sections.get('SOLUCAO_RESUMIDA'), correction, SOLUTION_SUMMARY_MAX)
  const usedSolutionId = parseSolutionId(sections.get('SOLUCAO_UTILIZADA_ID'))
  if (status == null) {
    return {
      status: 'NAO_RESOLVIDO', origin: 'DESCONHECIDA',
      cause, correction, validation, deploy, resumption,
      errorSummary, solutionSummary, usedSolutionId,
      chatMessage: explicitChat || 'O Monitor executou a missão, mas a resposta não seguiu o contrato de veredito (STATUS ausente). O bloqueio permanece para revisão.',
      raw, parseable: false,
    }
  }
  const chatMessage = explicitChat || synthesizeChatMessage({ status, origin, cause, correction, validation })
  return { status, origin, cause, correction, validation, deploy, resumption, errorSummary, solutionSummary, usedSolutionId, chatMessage, raw, parseable: true }
}

/** Mesma capacidade da coluna `error_summary` (motor_error_solutions). */
const ERROR_SUMMARY_MAX = 500
/** Truncagem do resumo de solução derivado de CORREÇÃO (coluna é TEXT, mas o registro pede síntese). */
const SOLUTION_SUMMARY_MAX = 1000

/** Header opcional com fallback truncado (CAUSA/CORREÇÃO) para os resumos do catálogo. */
function summarize(primary: string | undefined, fallback: string, max: number): string {
  const value = (primary ?? '').trim()
  if (value) return value
  const derived = (fallback ?? '').trim()
  return derived.length > max ? `${derived.slice(0, max - 1)}…` : derived
}

function parseSolutionId(raw: string | undefined): number | null {
  const match = (raw ?? '').match(/\d+/)
  if (!match) return null
  const value = Number(match[0])
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim()
  const fenced = trimmed.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/)
  return fenced?.[1] ?? trimmed
}

function matchEnum<T extends string>(text: string, header: string, values: T[]): T | null {
  const pattern = new RegExp(`^\\s*${header}\\s*:\\s*(.+)$`, 'im')
  const match = text.match(pattern)
  if (!match) return null
  const candidate = (match[1] ?? '').trim().toUpperCase()
  // Ordena do mais específico para o menos específico (PARCIALMENTE_RESOLVIDO antes de RESOLVIDO,
  // NAO_RESOLVIDO antes de RESOLVIDO) para não casar prefixos.
  const ordered = [...values].sort((a, b) => b.length - a.length)
  return ordered.find(value => candidate.includes(value)) ?? null
}

function extractSections(text: string): Map<string, string> {
  const headerPattern = new RegExp(`^\\s*(${SECTION_HEADERS.join('|')})\\s*:`, 'img')
  const marks: Array<{ header: string; start: number; contentStart: number }> = []
  let match: RegExpExecArray | null
  while ((match = headerPattern.exec(text)) !== null) {
    marks.push({ header: (match[1] ?? '').toUpperCase(), start: match.index, contentStart: match.index + match[0].length })
  }
  const sections = new Map<string, string>()
  marks.forEach((mark, index) => {
    const next = marks[index + 1]
    const end = next ? next.start : text.length
    // CONTEÚDO até o próximo header; ignora linhas STATUS/ORIGEM soltas no meio
    const content = text.slice(mark.contentStart, end)
      .replace(/^\s*(STATUS|ORIGEM)\s*:.*$/gim, '')
      .trim()
    if (!sections.has(mark.header)) sections.set(mark.header, content)
  })
  return sections
}

function synthesizeChatMessage(verdict: {
  status: MonitorVerdictStatus
  origin: MonitorVerdictOrigin
  cause: string
  correction: string
  validation: string
}): string {
  const parts = [
    `O Monitor analisou o bloqueio e classificou a origem como ${verdict.origin}.`,
    verdict.cause ? `Causa: ${verdict.cause}` : null,
    verdict.correction && verdict.correction !== 'nenhuma' ? `Correção: ${verdict.correction}` : null,
    verdict.validation ? `Validação: ${verdict.validation}` : null,
    verdict.status === 'RESOLVIDO'
      ? 'Bloqueio resolvido; a tarefa segue seu curso.'
      : 'Não foi possível resolver completamente; o bloqueio permanece para revisão.',
  ]
  return parts.filter(Boolean).join('\n')
}
