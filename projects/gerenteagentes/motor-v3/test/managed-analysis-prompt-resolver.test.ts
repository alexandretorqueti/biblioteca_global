// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { ManagedAnalysisPromptResolver } from '../src/analysis/ManagedAnalysisPromptResolver.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'

describe('ManagedAnalysisPromptResolver', () => {
  it('substitui o schema inline por referência versionada e mantém o schema para validação', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[{
        prompt_id: 1, version_id: 48,
        texto: 'Analise **TITULOTAREFA**.\n**CONTRATOSAIDA**',
        contract_version_id: 9, instrucoes: 'Somente JSON.',
        schema_json: JSON.stringify({ type: 'object' }), exemplo_json: JSON.stringify({ ok: true }),
      }]])
      .mockResolvedValueOnce([[]])
      // GF16: lookup do funcionalidade_id — tarefa sem funcionalidade.
      .mockResolvedValueOnce([[{ id: 5, funcionalidade_id: null }]])
      .mockResolvedValueOnce([{ insertId: 77 }])
      .mockResolvedValueOnce([{}])
    const pool = { query } as any
    const artifacts = { materialize: vi.fn(async () => ({ path: '/runtime/contract.json', version: 9, sha256: 'abc123' })) }
    const resolver = new ManagedAnalysisPromptResolver(pool, artifacts as any)
    const task: TaskSnapshot = {
      taskId: 'task-1', title: 'Tarefa', description: 'Descrição', taskType: 'desenvolvimento',
      agentId: 'agente', projectSlug: 'projeto', repoPath: '/repo', status: 'planned',
      paused: false, terminal: false, analysisStartedAt: null, subtaskCount: 0,
    }

    const resolved = await resolver.resolve(task, 'execution-1')

    expect(resolved.text).toContain('Caminho: /runtime/contract.json')
    expect(resolved.text).toContain('SHA-256: abc123')
    expect(resolved.text).not.toContain('JSON SCHEMA OBRIGATÓRIO')
    expect(resolved.contractSchema).toEqual({ type: 'object' })
    expect(artifacts.materialize).toHaveBeenCalledWith(expect.objectContaining({ contractVersionId: 9 }))
  })

  it('retomada após clarificação usa a chave de retomada com referência compacta, histórico e confirmação da resposta', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[{
        prompt_id: 2, version_id: 49,
        texto: 'Continue **TITULOTAREFA**. Referência: **DESCRICAOTAREFA**. Histórico: **HISTORICOCLARIFICACAO**.\n\n**CONTRATOSAIDA**',
        contract_version_id: null, instrucoes: 'Somente JSON.', schema_json: null, exemplo_json: null,
      }]])
      .mockResolvedValueOnce([[
        { role: 'analyst', texto: '{"summary":"preciso confirmar","questions":["Prefere A ou B?"]}' },
        { role: 'user', texto: 'Prefiro A' },
      ]])
      // GF16: lookup do funcionalidade_id — tarefa sem funcionalidade.
      .mockResolvedValueOnce([[{ id: 5, funcionalidade_id: null }]])
      .mockResolvedValueOnce([{ insertId: 88 }])
      .mockResolvedValueOnce([{}])
    const pool = { query } as any
    const artifacts = { materialize: vi.fn() }
    const resolver = new ManagedAnalysisPromptResolver(pool, artifacts as any)
    const task: TaskSnapshot = {
      taskId: 'task-1', title: 'Tarefa', description: 'Descrição integral que não deve ser reenviada', taskType: 'desenvolvimento',
      agentId: 'agente', projectSlug: 'projeto', repoPath: '/repo', status: 'awaiting_clarification',
      paused: false, terminal: false, analysisStartedAt: null, subtaskCount: 0,
    }

    const resolved = await resolver.resolve(task, 'exec-resume-1', {
      descriptionReference: '(descrição já enviada nesta sessão — não reenviada)',
      confirmation: '[RETOMADA] Resposta do usuário: Prefiro A. Não repita perguntas já respondidas.',
      chunkCount: 0,
      descriptionLength: 52,
    })

    // Chave de retomada selecionada pelo status awaiting_clarification.
    expect(query.mock.calls[0][1]).toContain('analista.retomada_apos_clarificacao')
    // Continuação contextual: referência compacta no lugar da descrição integral,
    // histórico de clarificação e confirmação com a resposta do usuário.
    expect(resolved.text).toContain('(descrição já enviada nesta sessão — não reenviada)')
    expect(resolved.text).not.toContain('Descrição integral que não deve ser reenviada')
    expect(resolved.text).toContain('Mensagem do usuário: Prefiro A')
    expect(resolved.text).toContain('[RETOMADA] Resposta do usuário: Prefiro A. Não repita perguntas já respondidas.')
    // Auditoria append-only da execução de prompt.
    const insert = query.mock.calls.find(call => String(call[0]).includes('INSERT INTO prompts_execucoes'))
    expect(insert?.[1]).toContain('analista.retomada_apos_clarificacao')
    const update = query.mock.calls.find(call => String(call[0]).includes('UPDATE prompts_execucoes SET prompt_final'))
    expect(String(update?.[1][0])).toContain('[RETOMADA] Resposta do usuário: Prefiro A')
    expect(artifacts.materialize).not.toHaveBeenCalled()
  })

  // ---------------------------------------------------------------------------
  // GF16 — contexto da funcionalidade no prompt do analista
  // ---------------------------------------------------------------------------

  const FEATURE_ROW = {
    nome: 'Bloco de Cobrança',
    slug: 'cobranca-pix',
    descricao: 'Bloco que agrupa as tarefas de cobrança via Pix.',
    status: 'em_andamento',
    sync_state: 'conflict',
    last_synced_base_sha: 'a'.repeat(40),
    base_branch: 'base-desenvolvimento',
  }
  const SIBLING_ROWS = [
    {
      id: 21, external_id: 'task-p2-21', titulo: 'Irmã concluída', status: 'ready', paused_at: null,
      terminal_status: 'completed', subtask_total: 2, subtask_final: 2,
    },
    {
      id: 22, external_id: 'task-p2-22', titulo: 'Irmã em execução', status: 'running', paused_at: null,
      terminal_status: null, subtask_total: 4, subtask_final: 1,
    },
    {
      id: 23, external_id: 'task-p2-23', titulo: 'Irmã pausada', status: 'running', paused_at: '2026-12-01 10:00:00',
      terminal_status: null, subtask_total: 3, subtask_final: 3,
    },
  ]

  function featureTask(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
    return {
      taskId: 'task-p2-20', title: 'Tarefa do bloco', description: 'Descrição', taskType: 'desenvolvimento',
      agentId: 'agente', projectSlug: 'projeto', repoPath: '/repo', status: 'planned',
      paused: false, terminal: false, analysisStartedAt: null, subtaskCount: 0,
      ...overrides,
    } as TaskSnapshot
  }

  it('GF16: tarefa COM funcionalidade grava prompt_final citando descrição do bloco, irmãs com status e sync_state/sha (snapshot)', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[{
        prompt_id: 3, version_id: 50,
        texto: 'Analise **TITULOTAREFA**.\n**CONTRATOSAIDA**',
        contract_version_id: null, instrucoes: 'Somente JSON.', schema_json: null, exemplo_json: null,
      }]])
      .mockResolvedValueOnce([[]]) // chats
      .mockResolvedValueOnce([[{ id: 20, funcionalidade_id: 9 }]]) // lookup GF16
      .mockResolvedValueOnce([[FEATURE_ROW]]) // linha de funcionalidades
      .mockResolvedValueOnce([SIBLING_ROWS]) // irmãs
      .mockResolvedValueOnce([{ insertId: 99 }]) // INSERT prompts_execucoes
      .mockResolvedValueOnce([{}]) // UPDATE prompts_execucoes
    const pool = { query } as any
    const artifacts = { materialize: vi.fn() }
    const resolver = new ManagedAnalysisPromptResolver(pool, artifacts as any)

    const resolved = await resolver.resolve(featureTask(), 'exec-gf16-1')

    // 3 queries do fluxo atual + 3 da GF16 (lookup, feature, irmãs) + insert + update.
    expect(query).toHaveBeenCalledTimes(7)
    // Snapshot do prompt_final gravado no UPDATE.
    const update = query.mock.calls.find(call => String(call[0]).includes('UPDATE prompts_execucoes SET prompt_final'))
    const promptFinal = String(update?.[1][0])
    expect(promptFinal).toBe(resolved.text)
    expect(promptFinal).toMatchSnapshot()
    // Critérios de aceite explícitos no texto auditado.
    expect(promptFinal).toContain('## CONTEXTO DA FUNCIONALIDADE')
    expect(promptFinal).toContain('Bloco que agrupa as tarefas de cobrança via Pix.')
    expect(promptFinal).toContain('`task-p2-21` — Irmã concluída — status: completed')
    expect(promptFinal).toContain('`task-p2-22` — Irmã em execução — status: em andamento (1/4 subtarefas finalizadas)')
    expect(promptFinal).toContain('`task-p2-23` — Irmã pausada — status: pausada')
    expect(promptFinal).toContain(`sync_state: conflict · último commit da base integrado (last_synced_base_sha): ${'a'.repeat(40)}`)
    // Auditoria: featureContext no composicao_json.
    const composicao = JSON.parse(String(update?.[1][1]))
    expect(composicao.featureContext).toEqual({ funcionalidadeId: 9, syncState: 'conflict', sha: 'a'.repeat(40) })
    // A própria tarefa em análise não aparece como irmã (excluída no SQL).
    const sqls = query.mock.calls.map(call => String(call[0]))
    const siblingsSql = sqls.find(sql => sql.includes('t.funcionalidade_id = ? AND t.id <> ?'))
    expect(siblingsSql).toBeDefined()
    expect(promptFinal).not.toContain('task-p2-20')
  })

  it('GF16: retomada após clarificação insere o bloco antes da confirmação de contexto', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[{
        prompt_id: 4, version_id: 51,
        texto: 'Continue **TITULOTAREFA**.\n**CONTRATOSAIDA**',
        contract_version_id: null, instrucoes: 'Somente JSON.', schema_json: null, exemplo_json: null,
      }]])
      .mockResolvedValueOnce([[{ role: 'user', texto: 'Prefiro A' }]])
      .mockResolvedValueOnce([[{ id: 20, funcionalidade_id: 9 }]])
      .mockResolvedValueOnce([[FEATURE_ROW]])
      .mockResolvedValueOnce([[]]) // sem irmãs
      .mockResolvedValueOnce([{ insertId: 100 }])
      .mockResolvedValueOnce([{}])
    const pool = { query } as any
    const resolver = new ManagedAnalysisPromptResolver(pool, { materialize: vi.fn() } as any)

    const resolved = await resolver.resolve(featureTask({ status: 'awaiting_clarification' } as Partial<TaskSnapshot>), 'exec-gf16-2', {
      descriptionReference: '(descrição já enviada)',
      confirmation: '[RETOMADA] Resposta do usuário: Prefiro A.',
      chunkCount: 0,
      descriptionLength: 10,
    })

    expect(query.mock.calls[0][1]).toContain('analista.retomada_apos_clarificacao')
    const blockIndex = resolved.text.indexOf('## CONTEXTO DA FUNCIONALIDADE')
    const confirmationIndex = resolved.text.indexOf('[RETOMADA] Resposta do usuário: Prefiro A.')
    expect(blockIndex).toBeGreaterThan(-1)
    expect(confirmationIndex).toBeGreaterThan(blockIndex)
    expect(resolved.text).toContain('Nenhuma outra tarefa registrada no bloco.')
    const update = query.mock.calls.find(call => String(call[0]).includes('UPDATE prompts_execucoes SET prompt_final'))
    expect(JSON.parse(String(update?.[1][1])).featureContext).toEqual({ funcionalidadeId: 9, syncState: 'conflict', sha: 'a'.repeat(40) })
  })

  it('GF16: marcador **CONTEXTOFUNCIONALIDADE** no template posiciona o bloco no lugar do marcador', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[{
        prompt_id: 5, version_id: 52,
        texto: 'Cabeçalho.\n**CONTEXTOFUNCIONALIDADE**\nAnalise **TITULOTAREFA**.\n**CONTRATOSAIDA**',
        contract_version_id: null, instrucoes: 'Somente JSON.', schema_json: null, exemplo_json: null,
      }]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[{ id: 20, funcionalidade_id: 9 }]])
      .mockResolvedValueOnce([[FEATURE_ROW]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([{ insertId: 101 }])
      .mockResolvedValueOnce([{}])
    const pool = { query } as any
    const resolver = new ManagedAnalysisPromptResolver(pool, { materialize: vi.fn() } as any)

    const resolved = await resolver.resolve(featureTask(), 'exec-gf16-3')

    expect(resolved.text.indexOf('## CONTEXTO DA FUNCIONALIDADE')).toBeLessThan(resolved.text.indexOf('Analise Tarefa do bloco.'))
    expect(resolved.text.startsWith('Cabeçalho.\n## CONTEXTO DA FUNCIONALIDADE')).toBe(true)
  })

  it('GF16: tarefa SEM funcionalidade gera prompt_final byte-idêntico e não dispara queries de funcionalidade/irmãs', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[{
        prompt_id: 1, version_id: 48,
        texto: 'Analise **TITULOTAREFA**.\n**CONTRATOSAIDA**',
        contract_version_id: 9, instrucoes: 'Somente JSON.',
        schema_json: JSON.stringify({ type: 'object' }), exemplo_json: JSON.stringify({ ok: true }),
      }]])
      .mockResolvedValueOnce([[]]) // chats
      .mockResolvedValueOnce([[{ id: 5, funcionalidade_id: null }]]) // lookup GF16 → null: para aqui
      .mockResolvedValueOnce([{ insertId: 77 }])
      .mockResolvedValueOnce([{}])
    const pool = { query } as any
    const artifacts = { materialize: vi.fn(async () => ({ path: '/runtime/contract.json', version: 9, sha256: 'abc123' })) }
    const resolver = new ManagedAnalysisPromptResolver(pool, artifacts as any)

    const resolved = await resolver.resolve(featureTask({ taskId: 'task-1', title: 'Tarefa' } as Partial<TaskSnapshot>), 'execution-1')

    // Byte-idêntico ao comportamento atual (mesmo template/contrato do 1º teste).
    const expected = 'Analise Tarefa.\nCONTRATO JSON OBRIGATÓRIO DISPONÍVEL EM ARQUIVO:\nCaminho: /runtime/contract.json\nVersão: 9\nSHA-256: abc123\nLeia o arquivo integralmente antes de responder. O Motor validará a resposta usando exatamente o campo schema desse arquivo.'
    expect(resolved.text).toBe(expected)
    const update = query.mock.calls.find(call => String(call[0]).includes('UPDATE prompts_execucoes SET prompt_final'))
    expect(String(update?.[1][0])).toBe(expected)
    // Sem featureContext e sem nenhuma chave nova no composicao_json.
    const composicao = JSON.parse(String(update?.[1][1]))
    expect(composicao.featureContext).toBeUndefined()
    expect(Object.keys(composicao).sort()).toEqual(['contractArtifact', 'executionId', 'key', 'taskId'])
    // Contador da pool fake: só o lookup menciona funcionalidade; zero queries
    // em `funcionalidades` ou de irmãs.
    const sqls = query.mock.calls.map(call => String(call[0]))
    expect(query).toHaveBeenCalledTimes(5)
    expect(sqls.filter(sql => sql.includes('funcionalidade_id'))).toHaveLength(1)
    expect(sqls.some(sql => sql.includes('FROM funcionalidades'))).toBe(false)
    expect(sqls.some(sql => sql.includes('task_runtime_facts'))).toBe(false)
  })
})
