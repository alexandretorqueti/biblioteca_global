// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão — subtarefa 2147 (task 1276, 2026-12-12): o addendum de
// completion_kind vivia só no header hardcoded. Quando o promptResolver
// respondia o template gerenciado (`dev.primeira_rodada_tarefa`), o header era
// substituído e o contrato de external_operation (rótulos "O que foi feito" /
// "Como verificar") desaparecia do briefing — mas o gate continuava cobrando.
// Sessão 3351 rodou 12 minutos sem nunca ter sido ensinada e teve ::DONE::
// recusado.
//
// Contrato corrigido: o protocolo de completion_kind é INVARIANTE do header —
// o template que não ensina recebe o acréscimo; o que já ensina não duplica.
// (Mesma filosofia da restrição absoluta de caminho, incidente 2026-12-03.)
// ---------------------------------------------------------------------------
import { describe, expect, it } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import {
  buildCompletionKindBriefing,
  buildExternalEvidenceRebriefMessage,
  completionKindProtocolGuard,
} from '../src/shared/completionKindBriefing.js'

function consumerWithResolver(template: string | null): any {
  const resolver = template === null
    ? undefined
    : { resolve: async () => ({ text: template, source: 'library' }) }
  return new SubtaskExecutionConsumer(
    {}, {}, {}, {}, {}, { append: async () => undefined },
    undefined, undefined, undefined, {}, resolver,
  )
}

const baseContext = (completionKind: string | null) => ({
  taskId: 'task-1276',
  taskTitle: 'Monitor — fila de eventos da sessão',
  taskDescription: 'expor eventos da sessão no monitor',
  subtaskId: 2147,
  seq: 4,
  title: 'Validar operação externa',
  scope: 'monitor',
  deliverables: [],
  acceptanceCriteria: [],
  repoPath: '/data/workspace/projects/codigofonte/biblioteca-global/projects/gerenteagentes',
  baseBranch: 'base-desenvolvimento',
  agentId: 'programador-senior',
  completionKind,
})

const TEMPLATE_SEM_CONTRATO = 'Analise a tarefa **TITULOTAREFA** no workspace **WORKSPACE** e conclua com ::DONE:: na última linha.'
const TEMPLATE_COM_CONTRATO = [
  'Missão **TITULOTAREFA** em **WORKSPACE**.',
  'Responda "O que foi feito: ..." e "Como verificar: ..." antes de ::DONE::.',
].join('\n')

describe('completion_kind × template gerenciado (invariante do briefing)', () => {
  it('external_operation + template sem rótulos → header carrega o contrato', async () => {
    const prompt = await consumerWithResolver(TEMPLATE_SEM_CONTRATO)
      .buildPrompt(baseContext('external_operation'), '/tmp/ws-qualquer')
    expect(prompt.header).toContain('O que foi feito')
    expect(prompt.header).toContain('Como verificar')
    expect(prompt.header).toContain('RESTRICAO ABSOLUTA DE CAMINHO')
  })

  it('external_operation + template que já ensina → sem duplicação do contrato', async () => {
    const prompt = await consumerWithResolver(TEMPLATE_COM_CONTRATO)
      .buildPrompt(baseContext('external_operation'), '/tmp/ws-qualquer')
    const ocorrencias = prompt.header.split('O que foi feito').length - 1
    expect(ocorrencias).toBe(1)
  })

  it('template sem ::NO_CHANGES:: em kind code_change → instrução legacy acrescida', async () => {
    const prompt = await consumerWithResolver(TEMPLATE_SEM_CONTRATO)
      .buildPrompt(baseContext('code_change'), '/tmp/ws-qualquer')
    expect(prompt.header).toContain('::NO_CHANGES::')
  })

  it('sem promptResolver → header hardcoded preserva o contrato external_operation', async () => {
    const prompt = await consumerWithResolver(null)
      .buildPrompt(baseContext('external_operation'), '/tmp/ws-qualquer')
    expect(prompt.header).toContain('O que foi feito')
    expect(prompt.header).toContain('Como verificar')
  })
})

describe('fonte única do ensino (gate × briefing × re-brief)', () => {
  it('guard não acrescenta nada quando o template já ensina o marcador', () => {
    expect(completionKindProtocolGuard('use ::DONE:: e ::NO_CHANGES::', null)).toEqual([])
    expect(completionKindProtocolGuard('nada ensinado', 'external_operation')).toHaveLength(3)
  })

  it('briefing external_operation contém exatamente os rótulos que hasExternalOperationEvidence cobra', () => {
    const linhas = buildCompletionKindBriefing('external_operation')
    const texto = linhas.join('\n')
    expect(texto).toContain('O que foi feito')
    expect(texto).toContain('Como verificar')
  })

  it('re-brief de evidência é único e ordena manter ::DONE:: na última linha', () => {
    const msg = buildExternalEvidenceRebriefMessage()
    expect(msg).toContain('O que foi feito')
    expect(msg).toContain('Como verificar')
    expect(msg).toContain('::DONE::')
    expect(msg).toContain('reorientação corretiva única')
  })
})
