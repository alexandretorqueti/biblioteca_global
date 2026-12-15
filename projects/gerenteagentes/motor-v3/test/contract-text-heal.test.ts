// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { healSplitContractKeywords } from '../src/shared/contractTextHeal.js'
import { parsePostDeployVerdict } from '../src/monitor/PostDeployVerdictParser.js'
import { parseMonitorVerdict } from '../src/monitor/MonitorVerdictParser.js'
import { parseReviewVerdict } from '../src/review/verdictParser.js'

// Contexto (2026-12-15): o Console juntava blocos de streaming de uma mesma
// mensagem com "\n", rasgando keywords de contrato ("VER"+"EDITO: CONSISTENTE").
// O parser de pós-deploy não casava → INCONCLUSIVO falso → reenvio da missão da
// verificação + alerta postdeploy_inconclusivo (bloqueio falso no chat). Raiz
// corrigida no Console; aqui fica a defesa do Motor (dados já corrompidos e
// caminhos irmãos de parsing).

describe('healSplitContractKeywords', () => {
  it('reconstrói VEREDITO rasgado por newline', () => {
    expect(healSplitContractKeywords('VER\nEDITO: CONSISTENTE')).toBe('VEREDITO: CONSISTENTE')
    expect(healSplitContractKeywords('VE\r\n REDITO : INCONGRUENTE')).toBe('VEREDITO : INCONGRUENTE')
  })

  it('reconstrói valores de domínio rasgados', () => {
    expect(healSplitContractKeywords('VEREDITO: CONSIS\nTENTE')).toBe('VEREDITO: CONSISTENTE')
    expect(healSplitContractKeywords('STATUS: PARCIALMENTE_ RESOLVIDO')).toBe(
      'STATUS: PARCIALMENTE_ RESOLVIDO', // só newline rasga; espaço sozinho não é o bug
    )
    expect(healSplitContractKeywords('STATUS: PARCIALMENTE\n_RESOLVIDO')).toBe('STATUS: PARCIALMENTE_RESOLVIDO')
  })

  it('não toca em texto contíguo nem em prosa com quebras normais', () => {
    const limpo = 'Relatório final\n\nO sistema está VEREDITO... digo, consistente.\nFim.'
    expect(healSplitContractKeywords(limpo)).toBe(limpo)
    const prosa = 'A rota passou por Denver\nE o serviço voltou.\n'
    expect(healSplitContractKeywords(prosa)).toBe(prosa)
  })

  it('respeita fronteira de letra (não rasga palavras maiores)', () => {
    // "OVER\nEDIT" não é VEREDITO (letra colada antes/depois).
    expect(healSplitContractKeywords('OVER\nEDIT do arquivo')).toBe('OVER\nEDIT do arquivo')
  })
})

describe('parsePostDeployVerdict com resposta fragmentada pelo Console', () => {
  it('classifica CONSISTENTE quando a keyword foi partida no meio', () => {
    const raw = 'VER\nEDITO: CONSISTENTE\n\nRe-verificação ao vivo do mesmo batch — todas as conclusões se mantêm.'
    const verdict = parsePostDeployVerdict(raw)
    expect(verdict.parseable).toBe(true)
    expect(verdict.status).toBe('CONSISTENTE')
  })

  it('classifica INCONGRUENTE com findings mesmo com valor rasgado', () => {
    const raw = [
      'VEREDITO: INCONGRU\nENTE',
      '',
      '## Findings',
      '',
      '### Tarefa: task-9',
      '- Descrição: endpoint fora do ar',
      '- Evidência: curl retornou 503',
      '- Severidade: high',
    ].join('\n')
    const verdict = parsePostDeployVerdict(raw)
    expect(verdict.parseable).toBe(true)
    expect(verdict.status).toBe('INCONGRUENTE')
    expect(verdict.findings[0]?.taskId).toBe('task-9')
  })
})

describe('parseMonitorVerdict com resposta fragmentada pelo Console', () => {
  it('casa STATUS/valores rasgados por newline', () => {
    const raw = [
      'STAT',
      'US: RESOLVIDO',
      'ORIGEM: MO',
      'TOR',
      'CAUSA: join do console',
      'CORREÇÃO: heal no parser',
    ].join('\n')
    const verdict = parseMonitorVerdict(raw)
    expect(verdict.parseable).toBe(true)
    expect(verdict.status).toBe('RESOLVIDO')
    expect(verdict.origin).toBe('MOTOR')
  })
})

describe('parseReviewVerdict com resposta fragmentada pelo Console', () => {
  it('extrai veredito quando a keyword foi partida', () => {
    const raw = [
      'VER',
      'EDITO: ap',
      'rovado',
      'RESUMO: entrega coerente',
    ].join('\n')
    const parsed = parseReviewVerdict(raw)
    expect(parsed.verdict).toBe('aprovado')
  })
})
