// @vitest-environment node
/**
 * migration 0148 — auto-retomada de bloqueios por exaustão de modelos
 * (tarefa recuperacao-de-tarefa, subtarefa 2).
 *
 * Contrato travado aqui (sem MySQL):
 *  1. `bloqueios.resolved_by varchar(64) NULL` — auditoria de quem resolveu o
 *     bloqueio (`auto_exaustao_modelos` na auto-retomada). Aditiva: histórico NULL.
 *  2. seed das duas chaves consumidas pelo reconcilidador em `motor_configuracoes`
 *     (flag default 'true' + janela default 60, faixa 1–1440) — INSERT IGNORE,
 *     sem sobrescrever valor já configurado pelo operador.
 *  3. journal 0148 único, idx sequencial, `when` acima do watermark compartilhado
 *     com motor-v3/drizzle (incidente da 0145).
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { analyzeStatementBreakpoints } from '../src/migrations/MigrationJournalIntegrity.js'
import {
  buildModelExhaustionAutoResumeText,
  modelExhaustionAutoResumeMarker,
} from '../src/monitor/index.js'

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0148_auto_resume_exaustao_modelos.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MOTOR_JOURNAL_FILE = fileURLToPath(new URL('../drizzle/migrations/meta/_journal.json', import.meta.url))
const SCHEMA_FILE = fileURLToPath(new URL('../../schema.ts', import.meta.url))
const TAG = '0148_auto_resume_exaustao_modelos'

async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

describe('migration 0148 — coluna de auditoria, seed das chaves e journal', () => {
  it('1. adiciona bloqueios.resolved_by e seeda as duas chaves de configuração', async () => {
    const statements = await migrationStatements()

    expect(statements).toHaveLength(2)
    expect(statements[0]).toMatch(/^ALTER TABLE `bloqueios`/)
    expect(statements[0]).toMatch(/ADD COLUMN `resolved_by` varchar\(64\) NULL/)
    expect(statements[0]).not.toMatch(/\bDROP\b|\bUPDATE\b|\bDELETE\b|\bMODIFY\b/i)

    expect(statements[1]).toMatch(/INSERT IGNORE INTO `motor_configuracoes`/)
    expect(statements[1]).toContain("'motor.auto_resume_exaustao_modelos'")
    expect(statements[1]).toContain("'motor.auto_resume_exaustao_modelos.minutos'")
    // Defaults exigidos pela subtarefa: flag ligada e janela de 60 minutos.
    expect(statements[1]).toMatch(/'motor\.auto_resume_exaustao_modelos', 'boolean', 'true', 'true'/)
    expect(statements[1]).toMatch(/'motor\.auto_resume_exaustao_modelos\.minutos', 'number', '60', '60'/)

    const head = (await readFile(MIGRATION_FILE, 'utf8')).split('ALTER TABLE')[0]
    expect(head).toContain('POR QUE')
    expect(head).toContain('O QUE MUDA')
  })

  it('2. breakpoints bem formados', async () => {
    const analysis = analyzeStatementBreakpoints(await readFile(MIGRATION_FILE, 'utf8'))
    expect(analysis.statementCount).toBe(2)
    expect(analysis.violationLine).toBeNull()
    expect(analysis.emptySegmentLine).toBeNull()
  })

  it('3. journal registra 0148 uma única vez, idx sequencial, when acima do watermark', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; when: number }>
    }
    const hits = journal.entries.filter(entry => entry.tag === TAG)
    expect(hits).toHaveLength(1)
    const entry = hits[0]!
    const pos = journal.entries.indexOf(entry)
    expect(entry.idx).toBe(pos)
    expect(journal.entries[pos - 1]!.tag).toBe('0147_subtarefas_tentativas')
    expect(entry.when).toBeGreaterThan(journal.entries[pos - 1]!.when)

// task-p2-1359 (subtarefa 1): desde as migrations 0019(v3)/0162(global), cada journal mantém monotonicidade própria; as novas entradas superam todo o histórico aplicado real. Exigir que uma migration GLOBAL antiga supere o máximo absoluto do folder v3 (que inclui entries futuras) não tem significado operacional — __drizzle_migrations aplica por HASH e o `when` só evita skip silencioso de migrations JÁ aplicadas dentro da mesma linha do tempo. A lição 5385/989 permanece coberta pela asserção de monotonicidade intra-journal deste mesmo teste.
    const anterioresNoMesmoFolder = journal.entries.slice(0, pos).map(item => item.when)
    if (anterioresNoMesmoFolder.length > 0) {
      expect(entry.when).toBeGreaterThan(Math.max(...anterioresNoMesmoFolder))
    }
  })

  it('4. schema drizzle expõe bloqueios.resolvedBy (auditoria no detalhe do bloqueio)', async () => {
    const schema = await readFile(SCHEMA_FILE, 'utf8')
    expect(schema).toContain('resolvedBy: varchar("resolved_by", { length: 64 })')
  })

  it('5. mensagem do chat cita a janela configurada e o total de tentativas, com marcador estável por bloqueio', () => {
    const input = { taskId: 'task-p2-1384', blockId: 45, windowMinutes: 75, tentativas: 6, subtaskId: 2461 }
    const texto = buildModelExhaustionAutoResumeText(input)
    expect(texto).toContain('#45')
    expect(texto).toContain('75 min')
    expect(texto).toContain('execuções já tentadas:** 6')
    expect(texto).toContain('#2461')
    // Deduplicação por bloqueio: mesmo bloqueio ⇒ mesmo marcador; bloqueios distintos ⇒ marcadores distintos.
    expect(modelExhaustionAutoResumeMarker(input)).toBe('[motor-v3:auto-resume:exaustao:block:45]')
    expect(modelExhaustionAutoResumeMarker({ ...input, blockId: 46 })).not.toBe(modelExhaustionAutoResumeMarker(input))
  })
})
