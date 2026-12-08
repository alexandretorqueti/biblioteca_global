import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import {
  DEV_UNCERTAINTY_INSTRUCTION,
  DEV_UNCERTAINTY_PROMPT_MOTIVO,
} from '../src/shared/devUncertaintyInstruction.js'
import { parseDevUncertaintySection } from '../src/review/devUncertainty.js'

/**
 * D8/T12 (subtarefa 2) — O DEV deve ser ENSINADO a declarar a seção opcional
 * `PONTOS_DE_INCERTEZA` no protocolo `::DONE::`, em três pontos que precisam
 * ser literalmente o mesmo texto da constante compartilhada:
 *  1. fallback hardcoded (`SubtaskExecutionConsumer.buildHardcodedPrompt`);
 *  2. versão publicada administrável (migration `0121_dev_uncertainty_prompt.sql`,
 *     NOVA linha em prompts_versoes — nunca UPDATE in-place de texto, padrão 0077);
 *  3. gramática parseada por `src/review/devUncertainty.ts` (ST1).
 *
 * Regra de ouro (D8): a seção nunca é gate — o texto ensinado não pode prometer
 * efeito no veredito (aprovar/bloquear); é apenas insumo de auditoria.
 */

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

function briefingPara(completionKind: string | null): string {
  const consumer = new SubtaskExecutionConsumer(
    {} as never, {} as never, {} as never, {}, undefined,
  )
  const context = {
    taskId: 'task-1', subtaskId: 1, seq: 1, taskTitle: 't', taskDescription: 'd',
    title: 'sub', scope: 'escopo', deliverables: [], acceptanceCriteria: [],
    repoPath: '/data/workspace/projects/codigofonte/biblioteca-global',
    repoPathHost: '/home/alexandre/codigofonte/biblioteca-global',
    baseBranch: 'base-desenvolvimento', agentId: 'a', buildCommand: 'npm run build',
    testCommand: 'npm test', completionKind, generation: 1,
  }
  return (consumer as unknown as {
    buildHardcodedPrompt(c: unknown, w: string): { header: string }
  }).buildHardcodedPrompt(context, '/data/workspace/projects/agentes/gerenteagentes/worktrees/t/1/a1').header
}

const migrationSql = readFileSync(
  new URL('../../migrations/0121_dev_uncertainty_prompt.sql', import.meta.url),
  'utf8',
)
const journal = JSON.parse(
  readFileSync(new URL('../../migrations/meta/_journal.json', import.meta.url), 'utf8'),
) as { entries: Array<{ idx: number; when: number; tag: string }> }

describe('briefing DEV hardcoded ensina PONTOS_DE_INCERTEZA (D8/T12)', () => {
  it('todos os completion_kind recebem o bloco canônico exato da constante', () => {
    for (const kind of ['code_change', 'analysis', 'no_code_change', 'external_operation', null]) {
      expect(briefingPara(kind), `completion_kind=${String(kind)}`).toContain(DEV_UNCERTAINTY_INSTRUCTION)
    }
  })

  it('texto deixa explícito que a seção é opcional e nunca gate (sem promessa de efeito no veredito)', () => {
    expect(DEV_UNCERTAINTY_INSTRUCTION).toMatch(/^Seção opcional PONTOS_DE_INCERTEZA/)
    expect(DEV_UNCERTAINTY_INSTRUCTION).toContain('NUNCA é gate')
    expect(DEV_UNCERTAINTY_INSTRUCTION).toContain('não aprova nem bloqueia nada')
    expect(DEV_UNCERTAINTY_INSTRUCTION).toContain('não altera o veredito da revisão')
    expect(DEV_UNCERTAINTY_INSTRUCTION).toContain('insumo de auditoria')
    // Posição do bloco: imediatamente antes da última linha, que contém ::DONE::.
    expect(DEV_UNCERTAINTY_INSTRUCTION).toContain('antes da última linha (a linha que contém ::DONE::)')
  })

  it('constante é fonte única: o consumer não duplica o texto literal', () => {
    const consumerSrc = readFileSync(
      new URL('../src/execution/SubtaskExecutionConsumer.ts', import.meta.url),
      'utf8',
    )
    expect(consumerSrc).toContain("import { DEV_UNCERTAINTY_INSTRUCTION } from '../shared/devUncertaintyInstruction.js'")
    expect(consumerSrc).toContain('DEV_UNCERTAINTY_INSTRUCTION,')
    // O parágrafo canônico só existe na constante compartilhada, nunca reescrito no consumer.
    expect(consumerSrc).not.toContain('Seção opcional PONTOS_DE_INCERTEZA')
  })
})

describe('redação ensinada casa exatamente com a gramática de devUncertainty.ts (ST1)', () => {
  it('forma principal ensinada (cabeçalho sozinho + itens "- " e "* ") é parseada', () => {
    const resposta = [
      'Relatório: build ok, testes verdes.',
      '',
      'PONTOS_DE_INCERTEZA:',
      '- Não cobri o cenário de charset em colunas antigas',
      '* A migration pode precisar de renumber pelo gate',
      '',
      '::DONE::',
    ].join('\n')
    expect(parseDevUncertaintySection(resposta)).toEqual([
      'Não cobri o cenário de charset em colunas antigas',
      'A migration pode precisar de renumber pelo gate',
    ])
  })

  it('forma inline ensinada (cabeçalho + itens separados por ";") é parseada', () => {
    const resposta = 'Validação concluída.\nPONTOS_DE_INCERTEZA: item A; item B; item C\n::DONE::'
    expect(parseDevUncertaintySection(resposta)).toEqual(['item A', 'item B', 'item C'])
  })

  it('sem seção → nenhuma incerteza extraída (comportamento atual inalterado)', () => {
    expect(parseDevUncertaintySection('Trabalho validado e commitado.\n::DONE::')).toEqual([])
  })
})

describe('migration 0121 publica NOVA versão administrável (padrão 0077, nunca in-place)', () => {
  it('INSERT em prompts_versoes com CONCAT da versão ativa + bloco canônico idêntico à constante', () => {
    expect(migrationSql).toContain('INSERT INTO `prompts_versoes`')
    expect(migrationSql).toContain('COALESCE(MAX(v.versao), 0) + 1')
    expect(migrationSql).toContain('CONCAT(av.texto')
    // Igualdade literal do bloco ensinado (sem aspas simples no texto para SQL seguro).
    expect(migrationSql).toContain(DEV_UNCERTAINTY_INSTRUCTION)
    expect(DEV_UNCERTAINTY_INSTRUCTION).not.toContain("'")
    expect(migrationSql).toContain("p.chave = 'dev.primeira_rodada_tarefa'")
  })

  it('guarda idempotente NOT EXISTS pelo motivo fixo; reexecutar é no-op', () => {
    expect(migrationSql).toContain('NOT EXISTS')
    // O motivo aparece no INSERT (2x: valor + NOT EXISTS) e no UPDATE de promoção (1x).
    const motivoOccurrences = migrationSql
      .split(DEV_UNCERTAINTY_PROMPT_MOTIVO)
      .length - 1
    expect(motivoOccurrences).toBeGreaterThanOrEqual(3)
    expect(migrationSql).toContain('existing.motivo =')
  })

  it('nenhum UPDATE toca texto de versões antigas (não replica o in-place de 0097)', () => {
    expect(migrationSql).not.toMatch(/SET\s+v\.texto/i)
    // Promoção apenas aponta a versão ativa (versao_ativa_id/conteudo do prompt).
    expect(migrationSql).toMatch(/SET p\.versao_ativa_id = v\.id,\s*\n?\s*p\.conteudo = v\.texto/)
    expect(migrationSql).toContain('--> statement-breakpoint')
    // Sem statement SET NAMES (prepared statements do drizzle-kit) — acentos literais.
    expect(migrationSql).not.toMatch(/^\s*SET NAMES/im)
    expect(migrationSql).toContain('revisão')
  })

  it('journal registra idx 122 / tag 0121_dev_uncertainty_prompt com when > anterior', () => {
    // Resolve pela tag: novas migrations posteriores (ex.: 0122_analysis_reserved_model)
    // podem entrar depois na mesma base — o invariante é o registro correto da 0121,
    // não a posição no fim do array.
    const last = journal.entries[journal.entries.length - 1]
    const entry0121 = journal.entries.find((e) => e.tag === '0121_dev_uncertainty_prompt')
    expect(entry0121).toBeDefined()
    expect(entry0121!.idx).toBe(122)
    expect(entry0121!.when).toBeGreaterThan(1796646486356)
    // Ordem estrita preservada (lição do incidente 0119: drizzle só aplica when > último):
    // a 0121 vem sempre depois da entrada anterior no journal.
    const index0121 = journal.entries.indexOf(entry0121!)
    const prev = journal.entries[index0121 - 1]
    expect(entry0121!.when).toBeGreaterThan(prev.when)
    // Entradas posteriores à 0121 (se existirem) também respeitam ordem estrita de when.
    for (let i = index0121 + 1; i < journal.entries.length; i++) {
      expect(journal.entries[i].when).toBeGreaterThan(journal.entries[i - 1].when)
    }
    // Sanity: o último idx é >= 122 e as tags são distintas (sem colisão de idx).
    expect(last.idx).toBeGreaterThanOrEqual(122)
    const tags = journal.entries.map((e) => e.tag)
    expect(new Set(tags).size).toBe(tags.length)
  })
})
