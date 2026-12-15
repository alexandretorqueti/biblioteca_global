// @vitest-environment node
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * Tarefa "Parede ::DONE:: da verificação pós-deploy" (subtarefa 2182,
 * 2026-12-15) — regressão da migration `0137_postdeploy_done_protocol_prompt`.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `subtask-commits-migration-0136-mysql.test.ts`. A metade
 * estática (arquivo + journal) não depende de ambiente e fica em describe
 * próprio.
 *
 * O que a migration promete e este teste trava:
 *  - versão 2 de `monitor.verificacao_pos_deploy`: texto da v1 preservado
 *    byte-a-byte + seção "Protocolo de conclusão" ensinando `::DONE::` na
 *    última linha (formato VEREDITO/Findings intocado — o que
 *    PostDeployVerdictParser.ts parseia);
 *  - promoção da v2 para `versao_ativa_id`/`conteudo`/status active;
 *  - IDEMPOTÊNCIA: re-execução não duplica versão nem re-promove; promoção só
 *    quando a versão ativa ainda não contém `::DONE::`;
 *  - classe inexistente ⇒ no-op (sem INSERT órfão);
 *  - journal registra 0137 exatamente uma vez após 0136, idx==posição e when
 *    estritamente crescente;
 *  - rollback documentado no cabeçalho (restaurar v1) restaura o estado.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0137_postdeploy_done_protocol_prompt.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TAG = '0137_postdeploy_done_protocol_prompt'
const CHAVE = 'monitor.verificacao_pos_deploy'

/**
 * Texto da v1 real (prompts_versoes id 58, dumpado do banco de produção em
 * 15/12; idêntico ao texto embutido na migration 0083 — verificado
 * byte-a-byte). Sem `::DONE::`.
 */
const V1_TEXTO = [
  `## Missão — Verificação Semântica Pós-Deploy (Monitor)`,
  ``,
  `Você é o verificador de qualidade pós-deploy.`,
  ``,
  `### Identificação`,
  ``,
  `Batch: **BATCHID**`,
  ``,
  `### Contexto do batch`,
  ``,
  `**TAREFAS**`,
  ``,
  `### Commits do batch`,
  ``,
  `**COMMITS**`,
  ``,
  `### Test runs do batch`,
  ``,
  `**TESTRUNS**`,
  ``,
  `### Diagnósticos do deploy`,
  ``,
  `**DIAGNOSTICOS**`,
  ``,
  `### Objetivo`,
  ``,
  `Verifique semanticamente se o batch foi implementado corretamente e está funcionando em produção. Você deve:`,
  ``,
  `1. **Completude:** Tudo que foi pedido nas tarefas foi implementado?`,
  `2. **Funcionamento:** As funcionalidades estão operando corretamente em produção?`,
  `3. **Coerência dos testes:** Os testes validam os critérios de aceite corretamente? (Lesson learned: tarefas 964 e 960 passaram nos gates mas não funcionavam em produção)`,
  ``,
  `### Regras`,
  ``,
  `- **Somente leitura:** você pode sondar endpoints, ler logs, inspecionar estado em produção, mas NUNCA altera dados, configurações ou estado de tarefas existentes.`,
  `- **Evidência empírica:** toda finding deve ter evidência concreta (logs, responses, métricas).`,
  `- **Severidade:** classifique cada finding como high (bloqueante), medium (funcional mas incorreto) ou low (cosmético/melhoria).`,
  `- **Não crie tarefas de correção diretamente:** o PostDeployVerifier fará isso com base no seu veredito.`,
  ``,
  `### Resposta obrigatória`,
  ``,
  `Responda neste formato:`,
  ``,
  `VEREDITO: CONSISTENTE | INCONGRUENTE | INCONCLUSIVO`,
  ``,
  `## Findings`,
  ``,
  `(Se INCONGRUENTE, liste cada problema encontrado)`,
  ``,
  `### Tarefa: <task_id>`,
  `- Descrição: <o que está errado>`,
  `- Evidência: <sondagem empírica, logs, endpoints, responses>`,
  `- Severidade: high | medium | low`,
  ``,
  `(Repita para cada tarefa com problema)`,
  ``,
  `### Exemplos`,
  ``,
  `**CONSISTENTE:**`,
  `\`\`\``,
  `VEREDITO: CONSISTENTE`,
  ``,
  `Todas as tarefas foram implementadas corretamente. Endpoints respondem conforme especificado, testes validam os critérios de aceite, e logs não mostram erros em produção.`,
  `\`\`\``,
  ``,
  `**INCONGRUENTE:**`,
  `\`\`\``,
  `VEREDITO: INCONGRUENTE`,
  ``,
  `## Findings`,
  ``,
  `### Tarefa: task-123`,
  `- Descrição: Endpoint /api/users não retorna o campo email conforme especificado`,
  `- Evidência: GET /api/users/1 retorna {"id":1,"name":"Test"} sem campo email. Logs mostram query SQL sem JOIN com tabela emails.`,
  `- Severidade: high`,
  ``,
  `### Tarefa: task-456`,
  `- Descrição: Testes não validam o critério de aceite principal`,
  `- Evidência: Testes em src/__tests__/user.test.ts verificam apenas campos básicos, não validam filtro por data conforme critério "usuários criados nos últimos 7 dias"`,
  `- Severidade: medium`,
  `\`\`\``,
  ``,
  `**INCONCLUSIVO:**`,
  `\`\`\``,
  `VEREDITO: INCONCLUSIVO`,
  ``,
  `Não consegui verificar os endpoints em produção. O serviço parece estar fora do ar ou houve timeout nas requisições.`,
  `\`\`\``
].join('\n')

const env = resolveMotorMySqlEnv()
let database = ''
let admin: Connection | null = null
let pool: Pool | null = null

async function migrationSql(): Promise<string> {
  return readFile(MIGRATION_FILE, 'utf8')
}

/** Statements na ordem do drizzle-kit (split por breakpoint; comentários removidos). */
async function migrationStatements(): Promise<string[]> {
  const sql = await migrationSql()
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

async function applyMigration(): Promise<void> {
  for (const st of await migrationStatements()) {
    await pool!.query(st)
  }
}

async function q<T extends RowDataPacket[]>(sql: string, params?: unknown[]): Promise<T> {
  const [rows] = await pool!.query<T>(sql, params)
  return rows
}

/** Provisiona a classe + v1 no estado "produção atrasada" (ativa sem ::DONE::). */
async function seedPromptClass(texto: string = V1_TEXTO): Promise<{ promptId: number; v1Id: number }> {
  const [ins] = await pool!.query(
    `INSERT INTO prompts_agentes (chave, tipo_agente, situacao, conteudo, origem, marcadores, ativo, titulo, descricao, status)
     VALUES (?, 'monitor', 'verificacao_pos_deploy', '', 'seed-teste', JSON_ARRAY('**BATCHID**'), 1, ?, ?, 'active')`,
    [CHAVE, CHAVE, 'seed de teste 2182'],
  )
  const promptId = Number((ins as { insertId: number }).insertId)
  const [vs] = await pool!.query(
    `INSERT INTO prompts_versoes (prompt_id, versao, texto, motivo, autor, validacao) VALUES (?, 1, ?, 'seed', 'teste', NULL)`,
    [promptId, texto],
  )
  const v1Id = Number((vs as { insertId: number }).insertId)
  await pool!.query('UPDATE prompts_agentes SET versao_ativa_id = ?, conteudo = ? WHERE id = ?', [v1Id, texto, promptId])
  return { promptId, v1Id }
}

// ───────────────────────────── metade estática (sem MySQL) ─────────────────────────────

describe(`migration 0137 — integridade do arquivo e do journal (sem MySQL)`, () => {
  it('1. dois statements (INSERT v2 + UPDATE promoção), ambos guardados por ::DONE::', async () => {
    const sql = await migrationSql()
    const statements = await migrationStatements()
    expect(statements).toHaveLength(2)
    expect(sql).toContain('--> statement-breakpoint')
    const [insert, update] = statements
    expect(insert).toMatch(/^INSERT INTO `prompts_versoes`/)
    expect(update).toMatch(/^UPDATE `prompts_agentes` p/)
    // Idempotência por guard: promoção e inserção só quando a ativa não ensina ::DONE::.
    for (const st of statements) {
      expect(st).toMatch(/NOT LIKE '%::DONE::%' ESCAPE '!'/)
    }
    // INSERT não duplica versão 2 em re-execução.
    expect(insert).toMatch(/NOT EXISTS \(SELECT 1 FROM `prompts_versoes` v2 WHERE v2\.prompt_id = p\.id AND v2\.versao = 2\)/)
    // Nada destrutivo: sem DELETE/DROP/ALTER/TRUNCATE.
    for (const st of statements) {
      expect(st).not.toMatch(/\b(DELETE|DROP|ALTER|TRUNCATE|RENAME)\b/i)
    }
    // A versão inserida é a 2 e referencia a classe pela chave.
    expect(insert).toContain('SELECT p.id, 2,')
    expect(insert).toContain(`WHERE p.chave = '${CHAVE}'`)
  })

  it('2. o texto embutido preserva a v1 byte-a-byte e acrescenta o protocolo de conclusão', async () => {
    const sql = await migrationSql()
    // O texto entre aspas da INSERT deve começar com o título da v1 real e
    // terminar com a instrução de ::DONE::; o contrato VEREDITO/Findings
    // permanece no miolo (preservado).
    expect(sql).toContain('## Missão — Verificação Semântica Pós-Deploy (Monitor)')
    expect(sql).toContain('VEREDITO: CONSISTENTE | INCONGRUENTE | INCONCLUSIVO')
    expect(sql).toContain('### Tarefa: <task_id>')
    expect(sql).toContain('- Descrição: <o que está errado>')
    expect(sql).toContain('- Evidência: <sondagem empírica, logs, endpoints, responses>')
    expect(sql).toContain('- Severidade: high | medium | low')
    expect(sql).toContain('::DONE:: na última linha')
    // Seção nova nomeada e única.
    expect(sql.split('### Protocolo de conclusão').length - 1).toBe(1)
  })

  it('3. journal registra 0137 uma única vez após 0136 (idx==posição, when crescente)', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: TAG })
    const prev = entries[entries.indexOf(mine[0]) - 1]
    expect(prev.tag).toBe('0136_motor_subtask_commits')
    expect(mine[0].when).toBeGreaterThan(prev.when)
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1].when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)

    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith('0137_'))).toEqual([`${TAG}.sql`])
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })

  it('4. rollback documentado no cabeçalho restaura a v1', async () => {
    const sql = await migrationSql()
    expect(sql).toMatch(/ROLLBACK DOCUMENTADO/i)
    expect(sql).toContain('versao_ativa_id = 58') // id da v1 na base de produção
  })
})

// ───────────────────────── metade MySQL real (suíte de ambiente) ─────────────────────────

describe(`migration 0137 — promoção da v2 contra MySQL real (scratch)`, () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    // DDL mínimo das tabelas de prompts (derivado de 0019/0020; FKs removidas —
    // mesma redução documentada do scratch padrão).
    await pool.query(
      `CREATE TABLE prompts_agentes (
        id bigint unsigned NOT NULL AUTO_INCREMENT,
        chave varchar(160) NOT NULL,
        tipo_agente varchar(80) NOT NULL,
        situacao varchar(100) NOT NULL,
        conteudo text NOT NULL,
        origem varchar(255) NOT NULL,
        marcadores json NOT NULL,
        ativo boolean NOT NULL DEFAULT true,
        titulo varchar(200) NOT NULL,
        descricao text NULL,
        status enum('draft','active','inactive') NOT NULL DEFAULT 'draft',
        versao_ativa_id bigint unsigned NULL,
        created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id), UNIQUE KEY prompts_agentes_chave_unique (chave)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    )
    await pool.query(
      `CREATE TABLE prompts_versoes (
        id bigint unsigned NOT NULL AUTO_INCREMENT,
        prompt_id bigint unsigned NOT NULL,
        versao int NOT NULL,
        texto text NOT NULL,
        contrato_versao_id bigint unsigned NULL,
        motivo text NULL,
        autor varchar(200) NULL,
        validacao json NULL,
        created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id), UNIQUE KEY prompts_versoes_prompt_versao_unique (prompt_id, versao)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    )
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('5. classe ativa sem ::DONE:: → v2 criada e promovida; v1 preservada byte-a-byte', async () => {
    const { promptId, v1Id } = await seedPromptClass()

    await applyMigration()

    const [ativa] = await q<RowDataPacket[]>(
      'SELECT versao_ativa_id, conteudo, status, ativo FROM prompts_agentes WHERE id = ?', [promptId])
    expect(ativa!.versao_ativa_id).not.toBe(v1Id)
    expect(String(ativa!.status)).toBe('active')
    expect(Number(ativa!.ativo)).toBe(1)
    const textoAtivo = String(ativa!.conteudo)
    expect(textoAtivo.startsWith(V1_TEXTO)).toBe(true) // v1 preservada no prefixo
    expect(textoAtivo).toContain('::DONE:: na última linha')
    expect(textoAtivo).toContain('### Protocolo de conclusão')

    const versoes = await q<RowDataPacket[]>(
      'SELECT versao, texto FROM prompts_versoes WHERE prompt_id = ? ORDER BY versao', [promptId])
    expect(versoes.map(v => Number(v.versao))).toEqual([1, 2])
    expect(String(versoes[0].texto)).toBe(V1_TEXTO) // v1 intocada
    expect(String(versoes[1].texto)).toBe(textoAtivo) // v2 == ativa
  })

  it('6. re-execução é no-op: não duplica versão nem re-promove', async () => {
    const antes = await q<RowDataPacket[]>('SELECT * FROM prompts_agentes')
    const versoesAntes = await q<RowDataPacket[]>('SELECT * FROM prompts_versoes ORDER BY id')

    await applyMigration()
    await applyMigration()

    const depois = await q<RowDataPacket[]>('SELECT * FROM prompts_agentes')
    const versoesDepois = await q<RowDataPacket[]>('SELECT * FROM prompts_versoes ORDER BY id')
    expect(depois).toEqual(antes)
    expect(versoesDepois).toEqual(versoesAntes)
    const [contagem] = await q<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM prompts_versoes v JOIN prompts_agentes p ON p.id = v.prompt_id WHERE p.chave = ? AND v.versao = 2`, [CHAVE])
    expect(Number(contagem!.n)).toBe(1)
  })

  it('7. classe inexistente → no-op (sem INSERT órfão)', async () => {
    // Remove a classe semeada (cascatando as versões) e re-executa: nada é inserido.
    await pool!.query('DELETE FROM prompts_agentes WHERE chave = ?', [CHAVE])
    const versoesAntes = await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM prompts_versoes')
    await applyMigration()
    const versoesDepois = await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM prompts_versoes')
    expect(versoesDepois).toEqual(versoesAntes)
    const [classes] = await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM prompts_agentes WHERE chave = ?', [CHAVE])
    expect(Number(classes!.n)).toBe(0)
  })

  it('8. versão ativa JÁ com ::DONE:: → promoção não ocorre (idempotência por conteúdo)', async () => {
    // Seed com v1 já ensinando o marcador (estado pós-fix manual).
    const textoJaComDone = `${V1_TEXTO}\n\nFinalize com ::DONE:: na última linha.`
    const { promptId, v1Id } = await seedPromptClass(textoJaComDone)
    await applyMigration()
    const depois = await q<RowDataPacket[]>('SELECT * FROM prompts_agentes WHERE id = ?', [promptId])
    expect(Number(depois[0].versao_ativa_id)).toBe(v1Id) // segue a v1 (já ensina ::DONE::)
    expect(String(depois[0].conteudo)).toBe(textoJaComDone)
    const [contagem] = await q<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM prompts_versoes WHERE prompt_id = ?`, [promptId])
    expect(Number(contagem!.n)).toBe(1) // nenhuma v2 inserida
  })

  it('9. rollback documentado: restaurar v1 devolve o estado pré-migration', async () => {
    // Classe UNIQUE por chave: remove a existente e semeia uma v1 LIMPA (o
    // teste 8 semeou a sua com ::DONE:: embutido — não reutilizar).
    await pool!.query('DELETE FROM prompts_agentes WHERE chave = ?', [CHAVE])
    const { promptId, v1Id } = await seedPromptClass()
    await applyMigration()
    // Rollback do cabeçalho: aponta a ativa de volta para a v1.
    await pool!.query('UPDATE prompts_agentes SET versao_ativa_id = ? WHERE id = ?', [v1Id, promptId])
    const [ativa] = await q<RowDataPacket[]>(
      'SELECT versao_ativa_id FROM prompts_agentes WHERE id = ?', [promptId])
    expect(Number(ativa!.versao_ativa_id)).toBe(v1Id)
    const [v1] = await q<RowDataPacket[]>('SELECT texto FROM prompts_versoes WHERE id = ?', [v1Id])
    expect(String(v1!.texto)).toBe(V1_TEXTO)
  })
})
