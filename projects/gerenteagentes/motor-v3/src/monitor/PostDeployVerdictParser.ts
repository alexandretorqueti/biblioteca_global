/**
 * Parser do veredito do PostDeployVerifier (tarefa 971).
 *
 * A missão (`monitor.verificacao_pos_deploy`) exige resposta no formato:
 *
 *   VEREDITO: CONSISTENTE | INCONGRUENTE | INCONCLUSIVO
 *
 *   ## Findings
 *
 *   ### Tarefa: <task_id>
 *   - Descrição: <o que está errado>
 *   - Evidência: <sondagem empírica, logs, endpoints>
 *   - Severidade: high | medium | low
 *
 *   (repetir para cada tarefa com problema)
 *
 * O parser é tolerante: aceita variações de formatação, cercas de código,
 * texto extra antes/depois. Resposta sem VEREDITO é INCONCLUSIVO (reagenda
 * uma vez, depois notifica humano).
 *
 * Formatos aceitos nos findings (hardening 2026-12-17, veredito real da
 * sessão c85689f7 — tarefa 1315):
 *   - Rótulos de campo planos OU em negrito markdown:
 *       `- Descrição:` / `- **Descrição:**` (também `- **Descrição**:`)
 *       idem para `Evidência` e `Severidade`.
 *   - Cabeçalho de seção com sufixo entre parênteses:
 *       `### Tarefa: task-p18-1315 (subtarefa 2260 — ...)`
 *     Do primeiro extrai-se apenas o token `task-…` do INÍCIO da linha, para
 *     que `tasks.find(t => t.task_id === finding.taskId)` case.
 *   - Conteúdo de `Evidência` pode ocupar múltiplas linhas (lista numerada),
 *     terminando no próximo campo `- …` ou no fim da seção.
 */

import { healSplitContractKeywords } from '../shared/contractTextHeal.js'

export type PostDeployVerdictStatus = 'CONSISTENTE' | 'INCONGRUENTE' | 'INCONCLUSIVO'
export type PostDeployFindingSeverity = 'high' | 'medium' | 'low'

export interface PostDeployFinding {
  taskId: string
  description: string
  evidence: string
  severity: PostDeployFindingSeverity
}

export interface PostDeployVerdict {
  status: PostDeployVerdictStatus
  findings: PostDeployFinding[]
  /** Resposta bruta do worker. */
  raw: string
  /** false quando não foi possível extrair VEREDITO (resposta fora do contrato). */
  parseable: boolean
  /**
   * Preenchido pelo gate de alvo efetivo (subtarefa 6) quando um CONSISTENTE
   * foi BLOQUEADO por falta de prova no banco resolvido — persistido como
   * evidência auditável no verdict_json (não sobrescreve o veredito do modelo).
   */
  bloqueioAlvo?: { reasonCode: string; motivos: string[] }
}

const STATUS_VALUES: PostDeployVerdictStatus[] = ['CONSISTENTE', 'INCONGRUENTE', 'INCONCLUSIVO']
const SEVERITY_VALUES: PostDeployFindingSeverity[] = ['high', 'medium', 'low']

export function parsePostDeployVerdict(response: string): PostDeployVerdict {
  const raw = response ?? ''
  // Defesa (2026-12-15): reconstrói VEREDITO/valores rasgados por newline
  // (join("\n") do Console sobre fragmentos de streaming) antes de casar.
  const text = healSplitContractKeywords(stripCodeFences(raw))
  const status = matchStatus(text)
  const findings = extractFindings(text)

  if (status == null) {
    return {
      status: 'INCONCLUSIVO',
      findings: [],
      raw,
      parseable: false,
    }
  }

  return { status, findings, raw, parseable: true }
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim()
  const fenced = trimmed.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/)
  return fenced?.[1] ?? trimmed
}

function matchStatus(text: string): PostDeployVerdictStatus | null {
  const pattern = /^\s*VEREDITO\s*:\s*(.+)$/im
  const match = text.match(pattern)
  if (!match) return null
  const candidate = (match[1] ?? '').trim().toUpperCase()
  // Ordena do mais específico para o menos específico
  const ordered = [...STATUS_VALUES].sort((a, b) => b.length - a.length)
  return ordered.find(value => candidate.includes(value)) ?? null
}

// Normaliza rótulos de campo em negrito (`- **Descrição:**`, `- **Descrição**:`)
// para a forma plana (`- Descrição:`) antes de casar os regexes de campo.
// Só os três rótulos conhecidos são tocados — negrito inline dentro dos
// valores (ex.: "**`null`, fetch jamais executado**") permanece intacto.
const BOLD_FIELD_LABEL = /^(\s*-\s*)\*{1,2}\s*(Descrição|Evidência|Severidade)\s*:?\s*\*{1,2}\s*:?/gim

/**
 * Extrai o task_id do primeiro nome da seção de finding. Aceita o formato
 * limpo (`task-123`) e o formato com sufixo explicativo entre parênteses
 * (`task-p18-1315 (subtarefa 2260 — ...)`), mantendo apenas o token inicial.
 */
function extractTaskId(firstLine: string): string {
  const trimmed = firstLine.trim()
  const token = trimmed.match(/^task-[^\s()]+/i)
  if (token) return token[0]
  // Compat: ids que não começam com "task-" — primeiro token, sem sufixo entre parênteses.
  const fallback = trimmed.match(/^[^\s(]+/)
  return fallback?.[0] ?? trimmed
}

function extractFindings(text: string): PostDeployFinding[] {
  const findings: PostDeployFinding[] = []

  // Divide por seções de tarefa
  const taskSections = text.split(/^###\s*Tarefa\s*:\s*/im).slice(1) // Remove o texto antes do primeiro "### Tarefa:"

  for (const rawSection of taskSections) {
    const section = rawSection.replace(BOLD_FIELD_LABEL, (_m, bullet: string, label: string) => `${bullet}${label}:`)
    const lines = section.split('\n')
    const taskId = extractTaskId(lines[0] ?? '')
    if (!taskId) continue

    let description = ''
    let evidence = ''
    let severity: PostDeployFindingSeverity = 'medium'

    // Extrai campos
    const descMatch = section.match(/-\s*Descrição\s*:\s*(.+?)(?=\n-|$)/is)
    if (descMatch) description = descMatch[1]?.trim() ?? ''

    const evidenceMatch = section.match(/-\s*Evidência\s*:\s*(.+?)(?=\n-|$)/is)
    if (evidenceMatch) evidence = evidenceMatch[1]?.trim() ?? ''

    const severityMatch = section.match(/-\s*Severidade\s*:\s*(.+?)(?=\n|$)/i)
    if (severityMatch) {
      const severityCandidate = (severityMatch[1] ?? '').trim().toLowerCase()
      severity = SEVERITY_VALUES.find(s => severityCandidate.includes(s)) ?? 'medium'
    }

    if (description || evidence) {
      findings.push({ taskId, description, evidence, severity })
    }
  }

  return findings
}
