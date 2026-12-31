// @vitest-environment node

/** Testes do PlanReviewPromptResolver — subtarefa 4 da tarefa plano-review-1-prompt-contrato (funcionalidade 9). */

import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'

import {
  PLAN_REVIEW_MARKERS,
  PLAN_REVIEW_PHASE,
  PLAN_REVIEW_PROMPT_KEY,
  PlanReviewPromptPoolLike,
  PlanReviewPromptResolver,
  planReviewSemValorPlaceholder,
} from '../src/review/index.js'

const TEXTO_BASE = [
  '# Revisor de plano',
  '',
  'Título: {tarefa_titulo}',
  'Descrição original:',
  '{tarefa_descricao}',
  'Contexto da funcionalidade:',
  '{contexto_funcionalidade}',
  'Plano proposto pelo analista (JSON):',
  '{plano_analista}',
].join('\n')

type ActiveRow = { prompt_id?: number | null; version_id?: number | null; texto?: string | null; contrato_versao_id?: number | null; schema_json?: unknown; instrucoes?: string | null; exemplo_json?: unknown }

function buildMarkers(overrides: Partial<{ tarefaTitulo?: string; tarefaDescricao?: string; contextoFuncionalidade?: string; planoAnalista?: unknown }> = {}) {
  return Object.assign({
    tarefaTitulo: 'Revisar plano de login',
    tarefaDescricao: 'Implementar fluxo de autenticação com token JWT.',
    contextoFuncionalidade: 'Autenticação global dos projetos.',
    planoAnalista: JSON.stringify({ subtarefas: [{ seq: 1, titulo: 'Criar endpoint /auth/login' }] }),
  }, overrides) as Record<string, unknown> & { tarefaTitulo?: string; tarefaDescricao?: string; contextoFuncionalidade?: string; planoAnalista?: unknown }
}

/** Pool fake no formato mysql2 ([rows] para SELECT, [ResultSetHeader] para INSERT/UPDATE). */
function fakePool(activeRow: ActiveRow | null) {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  let insertCount = 0
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const normalized = String(sql).replace(/\s+/g, ' ').trim()
      queries.push({ sql: normalized, params: params ?? [] })
      if (normalized.includes('FROM prompts_agentes p')) return [activeRow ? [activeRow] : [], []]
      if (normalized.startsWith('INSERT INTO prompts_execucoes')) { insertCount++; return [{ insertId: 99 }, []] }
      return [{ affectedRows: 1 }, []]
    }),
  } as unknown as Pool & PlanReviewPromptPoolLike
  return { pool, queries, getInsertCount: () => insertCount }
}

const ACTIVE_ROW: ActiveRow = { prompt_id: 77, version_id: 88, texto: TEXTO_BASE, contrato_versao_id: 5 }

describe('PlanReviewPromptResolver — resolução por chave', () => {
  it('resolve o prompt ativo pela chave analista.revisao_plano e substitui todos os marcadores', async () => {
    const { pool, queries } = fakePool(ACTIVE_ROW)
    const resolver = new PlanReviewPromptResolver(pool)

    const resolved = await resolver.resolve('tarefa-2473', buildMarkers())

    expect(resolved.text).toContain('# Revisor de plano')
    for (const marcador of PLAN_REVIEW_MARKERS) expect(resolved.text).not.toContain(`{${marcador}}`)
    expect(resolved.text).toContain('Título: Revisar plano de login')
    expect(resolved.text).toContain('Implementar fluxo de autenticação com token JWT.')
    expect(resolved.promptId).toBe(77)
    expect(resolved.versionId).toBe(88)
    expect(resolved.executionRowId).toBe(99)

    const select = queries.find(q => q.sql.includes('FROM prompts_agentes p'))!
    expect(select.params[0]).toBe(PLAN_REVIEW_PROMPT_KEY)
    expect(select.sql).toContain("p.status = 'active'") // só versão ativa; nunca fallback hardcoded
  })

  it('lança prompt_configuration_missing quando não há prompt ativo (sem fallback hardcoded)', async () => {
    const { pool, getInsertCount } = fakePool(null)
    const resolver = new PlanReviewPromptResolver(pool)

    await expect(resolver.resolve('tarefa-2473', buildMarkers())).rejects.toThrow(/^prompt_configuration_missing:/)
    await expect(resolver.resolve('tarefa-2473', buildMarkers())).rejects.toThrow(PLAN_REVIEW_PROMPT_KEY)
    expect(getInsertCount()).toBe(0) // falha antes de auditar/insserir anything
  })

  it('rejeita também linha ativa com texto vazio ou ausente', async () => {
    for (const row of [{ ...ACTIVE_ROW, texto: '' }, { ...ACTIVE_ROW, texto: null }] as ActiveRow[]) {
      const { pool } = fakePool(row)
      const resolver = new PlanReviewPromptResolver(pool)
      await expect(resolver.resolve('tarefa-2473', buildMarkers())).rejects.toThrow(/^prompt_configuration_missing:/)
    }
  })

  it('propaga contractSchema/contractInstructions/contractExample da versão ativa quando o contrato está vinculado', async () => {
    const schemaJson = JSON.stringify({ type: 'object' })
    const exemploJson = JSON.stringify({ resumo_alteracoes: 'plano correto' })
    const { pool } = fakePool({ ...ACTIVE_ROW, schema_json: schemaJson, instrucoes: 'Devolver o plano completo revisado.', exemplo_json: exemploJson })
    const resolved = await new PlanReviewPromptResolver(pool).resolve('tarefa-2473', buildMarkers())
    expect(resolved.contractSchema).toEqual({ type: 'object' })
    expect(resolved.contractInstructions).toBe('Devolver o plano completo revisado.')
    expect(resolved.contractExample).toEqual({ resumo_alteracoes: 'plano correto' })
  })

  it('sem contrato vinculado, contractInstructions/contractExample ficam ausentes (não inventa valores)', async () => {
    const { pool } = fakePool({ ...ACTIVE_ROW, contrato_versao_id: null, schema_json: null, instrucoes: null, exemplo_json: null })
    const resolved = await new PlanReviewPromptResolver(pool).resolve('tarefa-2473', buildMarkers())
    expect(resolved).not.toHaveProperty('contractInstructions')
    expect(resolved).not.toHaveProperty('contractExample')
  })
})

describe('PlanReviewPromptResolver — marcadores tolerantes', () => {
  it.each([['tarefaTitulo'], ['tarefaDescricao'], ['contextoFuncionalidade']] as const)(
    'usa placeholder explícito %s quando o valor falta', async (_campo) => {
      const markers = buildMarkers() as Record<string, unknown> & Partial<Record<typeof _campo, string>>
      delete markers[_campo]
      const { pool } = fakePool(ACTIVE_ROW)

      const resolved = await new PlanReviewPromptResolver(pool).resolve('tarefa-2473', markers as never)

      const campoParaMarcador = { tarefaTitulo: 'tarefa_titulo', tarefaDescricao: 'tarefa_descricao', contextoFuncionalidade: 'contexto_funcionalidade' } as const
      const marcadorDoCampo = campoParaMarcador[_campo]
      expect(resolved.text).toContain(planReviewSemValorPlaceholder(marcadorDoCampo)) // placeholder explícito no lugar do valor ausente
      for (const marcador of PLAN_REVIEW_MARKERS) {
        if (marcador === marcadorDoCampo) continue
        expect(resolved.text).not.toContain(planReviewSemValorPlaceholder(marcador)) // demais marcadores seguem preenchidos — sem placeholders indevidos
      }
    },
  )

  it('planoAnalista ausente vira placeholder; objeto bruto é serializado com JSON.stringify', async () => {
    const semPlano = buildMarkers({ planoAnalista: undefined }) as Record<string, unknown> & { planoAnalista?: unknown }
    delete semPlano.planoAnalista
    const { pool: pool1 } = fakePool(ACTIVE_ROW)
    const r1 = await new PlanReviewPromptResolver(pool1).resolve('tarefa-2473', semPlano as never)
    expect(r1.text).toContain(planReviewSemValorPlaceholder('plano_analista'))

    const comObjeto = buildMarkers({ planoAnalista: { subtarefas: [{ seq: 2 }] } })
    const { pool: pool2 } = fakePool(ACTIVE_ROW)
    const r2 = await new PlanReviewPromptResolver(pool2).resolve('tarefa-2473', comObjeto)
    expect(r2.text).toContain(JSON.stringify({ subtarefas: [{ seq: 2 }] }))
  })

  it('valor em branco conta como ausente (placeholder explícito)', async () => {
    const { pool } = fakePool(ACTIVE_ROW)
    const resolved = await new PlanReviewPromptResolver(pool).resolve('tarefa-2473', buildMarkers({ tarefaTitulo: '   ' }))
    expect(resolved.text).toContain('[SEM_VALOR:tarefa_titulo]')
  })
})

describe('PlanReviewPromptResolver — auditoria em prompts_execucoes', () => {
  it('insere exatamente uma linha de auditoria com chave, tarefa_id e fallback_usado=0 e atualiza prompt_final/composicao_json', async () => {
    const { pool, queries, getInsertCount } = fakePool(ACTIVE_ROW)

    await new PlanReviewPromptResolver(pool).resolve('tarefa-999', buildMarkers())

    expect(getInsertCount()).toBe(1) // exatamente UMA linha por resolução; sem retry duplicado
    const insert = queries.find(q => q.sql.startsWith('INSERT INTO prompts_execucoes'))!
    expect(insert.params[0]).toBe(77) // prompt_id
    expect(insert.params[1]).toBe(88) // versao_id
    expect(insert.params[2]).toBe(5) // contrato_versao_id
    expect(insert.params[3]).toBe(PLAN_REVIEW_PROMPT_KEY) // chave auditada
    expect(insert.params[4]).toBe('tarefa-999') // tarefa_id (parâmetro da chamada resolve)
    expect(insert.sql).toContain('fallback_usado') && expect(insert.sql).toContain(', 0, NOW()') // literal: nunca usa fallback hardcoded

    const update = queries.find(q => q.sql.startsWith('UPDATE prompts_execucoes'))!
    expect(update.params[0]).toContain('# Revisor de plano') // prompt_final = texto renderizado final
    const composicao = JSON.parse(String(update.params[1])) as Record<string, unknown>
    expect(composicao.key).toBe(PLAN_REVIEW_PROMPT_KEY)
    expect(composicao.phase).toBe(PLAN_REVIEW_PHASE) // 'plan_review' — fase identificável na auditoria
    expect(composicao.contratoVersaoId).toBe(5)
    expect(update.params[2]).toBe(99) // casa com insertId do INSERT fake → UPDATE mira a linha recém-criada
  })

  it('não registra contrato_versao_id quando a versão não tem contrato vinculado', async () => {
    const { pool, queries } = fakePool({ ...ACTIVE_ROW, contrato_versao_id: null })

    await new PlanReviewPromptResolver(pool).resolve('tarefa-2473', buildMarkers())

    const insert = queries.find(q => q.sql.startsWith('INSERT INTO prompts_execucoes'))!
    expect(insert.params[2]).toBeNull() // contrato_versao_id NULL é permitido (LEFT JOIN), sem inventar id
    const update = queries.find(q => q.sql.startsWith('UPDATE prompts_execucoes'))!
    const composicao = JSON.parse(String(update.params[1])) as Record<string, unknown>
    expect(composicao).not.toHaveProperty('contratoVersaoId') // composição limpa quando não há contrato
  })
})

describe('PlanReviewPromptResolver — export via index do módulo', () => {
  it('o barrel src/review/index.ts expõe o resolver e os símbolos canônicos da funcionalidade 9', async () => {
    const modulo = await import('../src/review/index.js')

    expect(typeof modulo.PlanReviewPromptResolver).toBe('function')
    expect(modulo.PLAN_REVIEW_PROMPT_KEY).toBe('analista.revisao_plano')
    expect(modulo.PLAN_REVIEW_PHASE).toBe('plan_review')
    expect([...modulo.PLAN_REVIEW_MARKERS]).toEqual(['tarefa_titulo', 'tarefa_descricao', 'plano_analista', 'contexto_funcionalidade'])
    expect(typeof modulo.planReviewSemValorPlaceholder).toBe('function')
    expect(typeof modulo.validatePlanReviewResponse).toBe('function') // validador complementar re-exportado (subtarefa anterior)
  })

  it('não existe fallback hardcoded: nenhuma string de prompt embutida no módulo do resolver', async () => {
    const fs = await import('node:fs/promises')
    const fonte = await fs.readFile(new URL('../src/review/PlanReviewPromptResolver.ts', import.meta.url), 'utf8')

    // Espelho dos resolvers existentes: sem BUNDLED_PROMPT_DEFAULTS nem texto literal de prompt no código executável.
    const codigoSemComentarios = fonte.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(codigoSemComentarios).not.toMatch(/BUNDLED|DEFAULT_PROMPT|FALLBACK_TEXTO/i)
    expect(fonte).toContain('prompt_configuration_missing') // ausência é erro honesto, não substituição silenciosa
  })
})
