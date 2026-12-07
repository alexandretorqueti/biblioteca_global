/**
 * Teste de contrato do backfill histórico de nomes de modelo em
 * `motor_agent_sessions` (tarefa task-p2-1888, subtarefa 4).
 *
 * Valida a migration 0118 contra a FONTE ÚNICA do mapeamento
 * (`src/shared/modelNameNormalizer.ts`): todo alias canonicamente
 * mapeável (alias != canônico) precisa aparecer no UPDATE correspondente,
 * e nenhum alias fora do mapeamento pode ser incluído. Também valida
 * idempotência estrutural (UPDATE com guarda `model <> canônico`; auditoria
 * INSERT...SELECT com NOT EXISTS ANTES do UPDATE — captura o valor original)
 * e o registro no journal do projeto.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { normalizeModelName } from '../src/shared/modelNameNormalizer.js'

const MIGRATION_PATH = fileURLToPath(new URL('../../migrations/0118_motor_agent_sessions_model_backfill.sql', import.meta.url))
const JOURNAL_PATH = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const sql = readFileSync(MIGRATION_PATH, 'utf8')

/**
 * Reimplementação local da regra de seleção do ALIAS_GROUPS/PROVIDER_PREFIXES
 * do normalizador: para cada string, o canônico é `normalizeModelName(s)`;
 * o par (alias, canônico) é "mapeável" quando alias !== canônico. A lista de
 * strings de entrada é o levantamento SELECT DISTINCT model observado em
 * produção (2026-12-06) + variantes defensivas do grupo qwen3.8-flash-next
 * (mesmo modelo físico, 125b-a6b em llama.cpp).
 */
const PROD_DISTINCT_MODELS_2026_12_06 = [
  // Levantamento completo (37 modelos distintos, 1271 sessões).
  'qwen3.8-flash',
  'gpt-5.6-luna',
  'openai/gpt-5.6-luna',
  'alibaba/qwen3.7-plus',
  'qwen3.8-max',
  'qwen3.8-27b-awq',
  'gpt-5.6-terra',
  'qwen3.7-max',
  'qwen3.8:27b-mtp-q8_0',
  'qwen3.7-plus',
  'qwen3.8-flash-next:125b-a6b-q8_0',
  'r1-70b-fixed',
  'deepseek-r1:70b',
  '125b-turno',
  'Qwen3-Coder-Next:q4_K_M',
  'qwen3.8-flash-next@q4_k_xl',
  'deepseek/deepseek-v4-flash',
  'qwen3.8-flash-next:125b-a6b-q4_K_M',
  'qwen3.8:27b',
  'qwen3.8-27b-turbo-fable-cold-fusion-735-882-heretic-uncensored-neo-coder-max-mtp',
  'qwen3.8-flash-next@q8_0',
  'qwen3.8-omni-flash',
  'gpt-5.6-sol',
  'ollama/qwen3.5:27b',
  'ollama/qwen3.5:122b',
  'qwen4-35b-a3b',
  'ollama/qwen2.5-coder:32b',
  'qwen4-max',
  'ornith-1.5:397b',
  '27b-fixed',
  'ollama/qwen3-coder-next:latest',
  'qwen3.8-flash-next-q8',
  'gpt-6-luna',
  'ornith-397b-turno',
  'ollama/qwen3.8:27b-bf16',
  'unknown',
  'webai/gemini',
  // Variantes defensivas do grupo qwen3.8-flash-next (não observadas no
  // levantamento, cobertas pelo grupo de alias do normalizador).
  'qwen3.8-flash-next:125b-a6b',
  'qwen3.8-flash-next-q4_k_m',
  'qwen3.8-flash-next-q4_k_xl',
]

interface MappedPair { alias: string; canonical: string }

function mappedPairs(): MappedPair[] {
  const pairs: MappedPair[] = []
  for (const raw of PROD_DISTINCT_MODELS_2026_12_06) {
    const canonical = normalizeModelName(raw)
    if (canonical !== raw) pairs.push({ alias: raw, canonical })
  }
  return pairs
}

function groupedByCanonical(pairs: MappedPair[]): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  for (const { alias, canonical } of pairs) {
    const list = groups.get(canonical) ?? []
    list.push(alias)
    groups.set(canonical, list)
  }
  return groups
}

describe('migration 0118 — mapeamento explícito alias→canônico (fonte única: normalizador)', () => {
  it('todo alias mapeável do levantamento de produção está coberto por um UPDATE', () => {
    const groups = groupedByCanonical(mappedPairs())
    expect(groups.size).toBeGreaterThan(0) // sanity: o levantamento tem aliases mapeáveis
    for (const [canonical, aliases] of groups) {
      const updateStart = sql.indexOf(`SET \`model\` = '${canonical}'`)
      expect(updateStart, `UPDATE para canônico ${canonical} ausente`).toBeGreaterThan(-1)
      const updateBlock = sql.slice(updateStart, sql.indexOf(';', updateStart))
      for (const alias of aliases) {
        expect(updateBlock, `alias ${alias} ausente do UPDATE de ${canonical}`).toContain(`'${alias}'`)
      }
    }
  })

  it('nenhum alias fora do mapeamento canônico é incluído nos UPDATEs', () => {
    const allowed = new Set(mappedPairs().map(pair => pair.alias))
    // Strings entre aspas nos blocos UPDATE (excluindo CREATE TABLE e INSERT).
    const updateStatements = sql
      .split('--> statement-breakpoint')
      .filter(block => /^\s*UPDATE\s+`motor_agent_sessions`/im.test(block))
    expect(updateStatements.length).toBeGreaterThan(0)
    for (const statement of updateStatements) {
      const quoted = statement.match(/'[^']*'/g) ?? []
      for (const token of quoted) {
        const value = token.slice(1, -1)
        // O valor canônico do SET é aceito; os demais precisam ser aliases mapeados.
        if (value.startsWith('SET') || /^[a-z0-9./:_@-]+$/.test(value) === false) continue
        const isSetTarget = statement.includes(`SET \`model\` = '${value}'`)
        if (isSetTarget) continue
        expect(allowed, `token '${value}' não é alias mapeado`).toContain(value)
      }
    }
  })

  it('mapeamento cobre todos os grupos observados no levantamento (sanity de cobertura)', () => {
    const pairs = mappedPairs()
    // Grupos esperados a partir do levantamento 2026-12-06:
    const expectedCanonicals = [
      'qwen3.8-flash-next',
      'openai/gpt-5.6-luna',
      'openai/gpt-5.6-sol',
      'openai/gpt-5.6-terra',
      'openai/gpt-6-luna',
      'alibaba/qwen3.8-flash',
      'alibaba/qwen3.8-max',
      'alibaba/qwen3.7-max',
      'alibaba/qwen3.7-plus',
      'alibaba/qwen4-max',
    ]
    const groups = groupedByCanonical(pairs)
    for (const canonical of expectedCanonicals) {
      expect(groups.has(canonical), `grupo canônico ${canonical} esperado no mapeamento`).toBe(true)
    }
    // Nenhum canônico inesperado (evita drift silencioso do normalizador).
    for (const canonical of groups.keys()) {
      expect(expectedCanonicals).toContain(canonical)
    }
  })
})

describe('migration 0118 — idempotência e reversibilidade', () => {
  it('cada UPDATE tem guarda de idempotência (segunda execução é no-op)', () => {
    const updateStatements = sql
      .split('--> statement-breakpoint')
      .filter(block => /^\s*UPDATE\s+`motor_agent_sessions`/im.test(block))
    expect(updateStatements.length).toBeGreaterThan(0)
    for (const statement of updateStatements) {
      const canonical = statement.match(/SET `model` = '([^']+)'/)?.[1]
      expect(canonical, 'UPDATE sem SET model canônico').toBeTruthy()
      // Guarda de idempotência: ou `AND model <> <canônico>` explícito,
      // ou o WHERE é igualdade com um alias != canônico (a igualdade já
      // exclui o canônico — segunda execução não altera nada).
      const hasExplicitGuard = statement.includes(`AND \`model\` <> '${canonical}'`)
      const equalityWhere = statement.match(/WHERE `model` = '([^']+)'/)?.[1]
      const equalityGuard = equalityWhere !== undefined && equalityWhere !== canonical
      expect(hasExplicitGuard || equalityGuard, `UPDATE de ${canonical} sem guarda de idempotência`).toBe(true)
    }
  })

  it('auditoria (INSERT...SELECT) vem ANTES do UPDATE correspondente e usa NOT EXISTS', () => {
    // Para cada par (alias→canônico) mapeado, o INSERT que captura o original
    // precisa listar o alias e anteceder o UPDATE que o reescreve.
    const pairs = mappedPairs()
    const blocks = sql.split('--> statement-breakpoint')
    for (const { alias, canonical } of pairs) {
      const insertIndex = blocks.findIndex(block =>
        /^\s*INSERT INTO `motor_agent_sessions_model_backfill_audit`/im.test(block) && block.includes(`'${alias}'`),
      )
      const updateIndex = blocks.findIndex(block =>
        /^\s*UPDATE `motor_agent_sessions`/im.test(block) && block.includes(`'${alias}'`),
      )
      expect(insertIndex, `INSERT de auditoria para alias ${alias} ausente`).toBeGreaterThan(-1)
      expect(updateIndex, `UPDATE para alias ${alias} ausente`).toBeGreaterThan(-1)
      expect(insertIndex, `auditoria de ${alias} deve anteceder o UPDATE`).toBeLessThan(updateIndex)
      expect(blocks[insertIndex]).toContain('NOT EXISTS')
    }
  })

  it('tabela de auditoria é additive com UNIQUE(session_id) e índice por model_novo', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS `motor_agent_sessions_model_backfill_audit`')
    expect(sql).toContain('`model_original` varchar(200) NOT NULL')
    expect(sql).toContain('`model_novo` varchar(200) NOT NULL')
    expect(sql).toContain('UNIQUE(`session_id`)')
    expect(sql).toContain('`model_novo`')
  })

  it('não altera nenhuma outra coluna/tabela (escopo: motor_agent_sessions + audit)', () => {
    const forbidden = [
      /ALTER TABLE `subtarefas`/i,
      /ALTER TABLE `tarefas`/i,
      /ALTER TABLE `motor_agent_sessions`/i,
      /DELETE FROM/i,
      /DROP TABLE/i,
      /DROP COLUMN/i,
    ]
    for (const pattern of forbidden) {
      expect(sql).not.toMatch(pattern)
    }
    // Únicas tabelas referenciadas em DDL/DML:
    const referenced = new Set<string>()
    for (const match of sql.matchAll(/(?:CREATE TABLE IF NOT EXISTS|UPDATE|INSERT INTO|FROM|JOIN)\s+`(\w+)`/gi)) {
      referenced.add(match[1]!)
    }
    expect([...referenced].sort()).toEqual([
      'motor_agent_sessions',
      'motor_agent_sessions_model_backfill_audit',
    ])
  })

  it('script de reversão documentado usa model_original da auditoria', () => {
    // O doc de operação precisa citar o JOIN de reversão (reversibilidade).
    const doc = readFileSync(
      fileURLToPath(new URL('../../docs/BACKFILL-NOMES-MODELO-MOTOR-AGENT-SESSIONS.md', import.meta.url)),
      'utf8',
    )
    expect(doc).toContain('model_original')
    expect(doc).toContain('motor_agent_sessions_model_backfill_audit')
  })
})

describe('migration 0118 — registro no journal do projeto', () => {
  it('entrada no meta/_journal.json com tag, when monotônico e idx sequencial', () => {
    const journal = JSON.parse(readFileSync(JOURNAL_PATH, 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string }>
    }
    const position = journal.entries.findIndex(e => e.tag === '0118_motor_agent_sessions_model_backfill')
    expect(position, 'entrada 0118 ausente do journal').toBeGreaterThanOrEqual(0)
    const entry = journal.entries[position]!
    // idx sequencial na PRÓPRIA posição (migrations posteriores são legítimas;
    // 0118 não precisa ser a última — teste atualizado na 0119, 2026-12-07).
    expect(entry.idx).toBe(position)
    const previous = journal.entries[position - 1]!
    expect(entry.when).toBeGreaterThan(previous.when)
  })
})
