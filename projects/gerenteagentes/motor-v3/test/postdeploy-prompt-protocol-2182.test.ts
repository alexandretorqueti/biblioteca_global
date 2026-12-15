// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão — tarefa "Parede ::DONE:: da verificação pós-deploy" (subtarefa
// 2182, batch 1929 / deploy c3bab4a4, 2026-12-15).
//
// Mesma família da regra 7510a9b9 (completion-kind-briefing-invariant): o
// template gerenciado `monitor.verificacao_pos_deploy` (v1 ativa no banco de
// produção, 2597 chars) ensina o contrato VEREDITO/Findings mas NUNCA ensinou
// `::DONE::` — e `parseReply` (src/primitives/session.ts) cobra o marcador
// para qualquer sessionKind. O monitor trabalhou ~14min, emitiu
// "VEREDITO: INCONGRUENTE" com achado real e o veredito foi descartado
// (exaustão por violação de formato, raw vazio gravado).
//
// Contrato corrigido: o protocolo de conclusão é INVARIANTE do texto resolvido
// — template que não ensina `::DONE::` recebe o acréscimo; o que já ensina não
// duplica. `prompts_execucoes.prompt_final` registra o texto EXATAMENTE
// enviado (guard incluído). O formato VEREDITO/Findings ensinado é o mesmo
// que `PostDeployVerdictParser.parsePostDeployVerdict` parseia.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  PostDeployPromptResolver,
  POSTDEPLOY_VERIFICATION_PROMPT_KEY,
  type PostDeployPromptMarkers,
} from '../src/monitor/PostDeployPromptResolver.js'
import {
  buildPostDeployProtocolBriefing,
  postDeployProtocolGuard,
} from '../src/shared/completionKindBriefing.js'
import { parsePostDeployVerdict } from '../src/monitor/PostDeployVerdictParser.js'

/**
 * Fragmento do template v1 real (prompts_versoes id 58, dumpado do banco de
 * produção em 15/12): ensina VEREDITO/Findings e NÃO ensina ::DONE::.
 */
const TEMPLATE_V1_FRAGMENTS = [
  '## Missão — Verificação Semântica Pós-Deploy (Monitor)',
  'Batch: **BATCHID**',
  '**TAREFAS**',
  '**COMMITS**',
  '**TESTRUNS**',
  '**DIAGNOSTICOS**',
  'VEREDITO: CONSISTENTE | INCONGRUENTE | INCONCLUSIVO',
  '## Findings',
  '### Tarefa: <task_id>',
  '- Descrição: <o que está errado>',
  '- Evidência: <sondagem empírica, logs, endpoints, responses>',
  '- Severidade: high | medium | low',
].join('\n')

/** Template sem marcadores de render — para comparação byte-a-byte no-op. */
const TEMPLATE_RENDERIZADO = [
  '## Missão — Verificação Semântica Pós-Deploy (Monitor)',
  'Batch: deploy-1929',
  '#### Tarefa task-001: Tarefa de exemplo',
  '**Descrição:** descrição',
  '**Critérios de aceite:** critério',
  '**Subtarefas:**',
  '- 1. st [analysis] — done',
  '_(nenhum commit registrado)_',
  '_(nenhum test_run registrado)_',
  '_(sem diagnósticos de erro)_',
  'VEREDITO: CONSISTENTE | INCONGRUENTE | INCONCLUSIVO',
  '## Findings',
  '### Tarefa: <task_id>',
  '- Descrição: <o que está errado>',
  '- Evidência: <sondagem empírica, logs, endpoints, responses>',
  '- Severidade: high | medium | low',
].join('\n')

/** Template que já ensina o marcador (pós-migration 0137 ou edição manual). */
const TEMPLATE_COM_DONE = `${TEMPLATE_RENDERIZADO}\n\nFinalize com ::DONE:: na última linha.`

function markers(overrides: Partial<PostDeployPromptMarkers> = {}): PostDeployPromptMarkers {
  return {
    batchId: 'deploy-1929',
    tasks: [{
      taskId: 'task-001',
      title: 'Tarefa de exemplo',
      description: 'descrição',
      criteria: 'critério',
      subtasks: [{ id: 1, titulo: 'st', completion_kind: 'analysis', status: 'done' }],
    }],
    commits: [],
    testRuns: [],
    deployDiagnostics: { last_error: null, started_at: null, finished_at: null },
    ...overrides,
  }
}

function fakePool(activeRow: { prompt_id: number; version_id: number; texto: string } | null) {
  const queries: { sql: string; params: unknown[] }[] = []
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const normalized = String(sql).replace(/\s+/g, ' ').trim()
      queries.push({ sql: normalized, params: params ?? [] })
      if (normalized.includes('FROM prompts_agentes p')) {
        return [activeRow ? [activeRow] : [], []]
      }
      if (normalized.startsWith('INSERT INTO prompts_execucoes')) {
        return [{ insertId: 77 }, []]
      }
      return [{ affectedRows: 1 }, []]
    }),
  } as unknown as Pool
  return { pool, queries }
}

describe('postDeployProtocolGuard (fonte única — completionKindBriefing)', () => {
  it('template sem ::DONE:: → recebe o ensino do marcador', () => {
    // Template SEM contrato VEREDITO/Findings → briefing completo.
    const guardCompleto = postDeployProtocolGuard('Analise o batch **BATCHID** e relate.')
    const textoCompleto = guardCompleto.join('\n')
    expect(textoCompleto).toContain('::DONE::')
    expect(textoCompleto).toContain('VEREDITO')
    expect(textoCompleto).toContain('Findings')
    // Só-leitura ensinado (missão do monitor não altera código/Git).
    expect(textoCompleto.toLowerCase()).toContain('somente leitura')

    // Template JÁ com contrato (caso da v1 ativa): só a instrução de conclusão.
    const guardParcial = postDeployProtocolGuard(TEMPLATE_V1_FRAGMENTS)
    const textoParcial = guardParcial.join('\n')
    expect(textoParcial).toContain('::DONE::')
    expect(textoParcial).not.toContain('VEREDITO: CONSISTENTE')
  })

  it('template já com ::DONE:: → no-op (não duplica)', () => {
    expect(postDeployProtocolGuard(TEMPLATE_COM_DONE)).toEqual([])
    expect(postDeployProtocolGuard('qualquer coisa ::DONE:: aqui')).toEqual([])
  })

  it('briefing completo ensina o formato exato que o parser parseia', () => {
    const texto = buildPostDeployProtocolBriefing().join('\n')
    for (const fragment of ['VEREDITO: CONSISTENTE', 'VEREDITO: INCONGRUENTE', 'VEREDITO: INCONCLUSIVO', '## Findings', '### Tarefa:', '- Descrição:', '- Evidência:', '- Severidade:', '::DONE::']) {
      expect(texto).toContain(fragment)
    }
  })

  it('texto ensinado é parseável pelo PostDeployVerdictParser (contrato ↔ parser)', () => {
    // O formato ensinado no briefing, quando seguido pelo agente, produz um
    // veredito parseável — prova de que ensino e parser compartilham o contrato.
    const respostaDoAgente = [
      'Inspecionei produção.',
      'VEREDITO: INCONGRUENTE',
      '',
      '## Findings',
      '',
      '### Tarefa: task-001',
      '- Descrição: botão invisível no viewport',
      '- Evidência: browser 375x667 sem o botão Regenerar',
      '- Severidade: high',
      '::DONE::',
    ].join('\n')
    const verdict = parsePostDeployVerdict(respostaDoAgente)
    expect(verdict.status).toBe('INCONGRUENTE')
    expect(verdict.parseable).toBe(true)
    expect(verdict.findings).toHaveLength(1)
    expect(verdict.findings[0]).toMatchObject({ taskId: 'task-001', severity: 'high' })
  })
})

describe('PostDeployPromptResolver — guard aplicado no texto resolvido e auditado', () => {
  it('(a) template v1 sem ::DONE:: → texto final ensina o marcador e o contrato', async () => {
    const { pool } = fakePool({ prompt_id: 6401, version_id: 58, texto: TEMPLATE_V1_FRAGMENTS })
    const resolved = await new PostDeployPromptResolver(pool).resolve('deploy-1929', markers())

    expect(resolved.text).toContain('::DONE::')
    expect(resolved.text).toContain('VEREDITO: CONSISTENTE | INCONGRUENTE | INCONCLUSIVO')
    expect(resolved.text).toContain('## Findings')
    // Marcadores renderizados (nenhum ** sobra) e chave correta.
    expect(resolved.text).not.toContain('**BATCHID**')
    expect(resolved.text).toContain('deploy-1929')
    expect(resolved.versionId).toBe(58)
  })

  it('(b) template já com ::DONE:: → guard não duplica (texto idêntico ao render)', async () => {
    const { pool } = fakePool({ prompt_id: 6401, version_id: 60, texto: TEMPLATE_COM_DONE })
    const resolved = await new PostDeployPromptResolver(pool).resolve('deploy-1929', markers())

    expect(resolved.text).toBe(TEMPLATE_COM_DONE)
    expect(resolved.text.split('::DONE::').length - 1).toBe(1)
  })

  it('(c) prompts_execucoes.prompt_final registra o texto EXATAMENTE enviado (guard incluído)', async () => {
    const { pool, queries } = fakePool({ prompt_id: 6401, version_id: 58, texto: TEMPLATE_V1_FRAGMENTS })
    const resolved = await new PostDeployPromptResolver(pool).resolve('deploy-1929', markers())

    const update = queries.find(q => q.sql.startsWith('UPDATE prompts_execucoes'))
    expect(update).toBeDefined()
    expect(update!.params[0]).toBe(resolved.text) // prompt_final == texto enviado
    expect(String(update!.params[0])).toContain('::DONE::')
    const insert = queries.find(q => q.sql.startsWith('INSERT INTO prompts_execucoes'))
    expect(insert!.params).toEqual([6401, 58, POSTDEPLOY_VERIFICATION_PROMPT_KEY, 'batch:deploy-1929'])
  })

  it('(c2) com template já completo, prompt_final também é o texto exato (no-op)', async () => {
    const { pool, queries } = fakePool({ prompt_id: 6401, version_id: 60, texto: TEMPLATE_COM_DONE })
    const resolved = await new PostDeployPromptResolver(pool).resolve('deploy-1929', markers())
    const update = queries.find(q => q.sql.startsWith('UPDATE prompts_execucoes'))
    expect(update!.params[0]).toBe(resolved.text)
    expect(resolved.text).toBe(TEMPLATE_COM_DONE)
  })

  it('falha com prompt_configuration_missing quando não há versão ativa', async () => {
    const { pool } = fakePool(null)
    await expect(new PostDeployPromptResolver(pool).resolve('deploy-x', markers()))
      .rejects.toThrow(`prompt_configuration_missing: prompt ativo não encontrado: ${POSTDEPLOY_VERIFICATION_PROMPT_KEY}`)
  })
})
