import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { MigrationDryRunError, MigrationDryRunExecutor, MigrationWatermarkError } from '../src/migrations/MigrationDryRunExecutor.js'

const execFileAsync = promisify(execFile)

describe('MigrationDryRunExecutor', () => {
  let mockPool: Pool
  let querySpy: ReturnType<typeof vi.fn>
  let workspace: string
  const workspaces: string[] = []

  beforeEach(() => {
    querySpy = vi.fn()
    mockPool = {
      query: querySpy,
    } as unknown as Pool
  })

  afterEach(async () => {
    await Promise.all(workspaces.splice(0).map(ws => rm(ws, { recursive: true, force: true })))
  })

  async function createWorkspace(): Promise<string> {
    const ws = await mkdtemp(join(tmpdir(), 'motor-v3-dry-run-'))
    workspaces.push(ws)
    await git(ws, ['init', '-b', 'base-desenvolvimento'])
    await git(ws, ['config', 'user.email', 'motor@example.test'])
    await git(ws, ['config', 'user.name', 'Motor Test'])
    workspace = ws
    return ws
  }

  async function git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' })
    return stdout
  }

  describe('descoberta diferencial', () => {
    it('não executa quando não há migrations adicionadas', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await writeFile(join(ws, 'projects/alpha/migrations/0001_initial.sql'), 'CREATE TABLE `t1` (`id` INT);')
      await git(ws, ['add', '.'])
      await git(ws, ['commit', '-m', 'baseline'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const executor = new MigrationDryRunExecutor(mockPool, 123)
      await executor.execute(ws, baseCommit)

      expect(querySpy).not.toHaveBeenCalled()
    })

    it('descobre migrations SQL adicionadas desde o commit-base', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await writeFile(join(ws, 'projects/alpha/migrations/0001_initial.sql'), 'CREATE TABLE `t1` (`id` INT);')
      await git(ws, ['add', '.'])
      await git(ws, ['commit', '-m', 'baseline'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(join(ws, 'projects/alpha/migrations/0002_new.sql'), 'CREATE TABLE `t2` (`id` INT);')

      // Mock SHOW CREATE TABLE (tabela não existe ainda)
      querySpy.mockResolvedValueOnce([[]])
      // Mock execução do CREATE TABLE com nome reescrito
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      // Mock cleanup
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 123)
      await executor.execute(ws, baseCommit)

      // Verificar que o CREATE TABLE foi executado com nome reescrito
      const createCall = querySpy.mock.calls.find(call => 
        typeof call[0] === 'string' && call[0].includes('CREATE TABLE') && !call[0].includes('SHOW')
      )
      expect(createCall).toBeDefined()
      expect(createCall![0]).toContain('gate_scratch_123_t2')
    })

    it('ignora migrations não-SQL adicionadas', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['add', '.'])
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(join(ws, 'projects/alpha/migrations/README.md'), '# Migrations')

      const executor = new MigrationDryRunExecutor(mockPool, 123)
      await executor.execute(ws, baseCommit)

      expect(querySpy).not.toHaveBeenCalled()
    })
  })

  describe('reescrita de referências', () => {
    it('reescreve referências de tabela com backticks', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await writeFile(join(ws, 'projects/alpha/migrations/0001_initial.sql'), 'CREATE TABLE `users` (`id` INT);')
      await git(ws, ['add', '.'])
      await git(ws, ['commit', '-m', 'baseline'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(
        join(ws, 'projects/alpha/migrations/0002_insert.sql'),
        'INSERT INTO `users` (`id`) VALUES (1);'
      )

      // Mock SHOW CREATE TABLE (tabela existe)
      querySpy.mockResolvedValueOnce([[{ 'Create Table': 'CREATE TABLE `users` (`id` INT NOT NULL)' }]])
      // Mock CREATE TABLE scratch
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      // Mock execução do INSERT reescrito
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      // Mock cleanup
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 456)
      await executor.execute(ws, baseCommit)

      // Verificar que o INSERT foi reescrito para usar a tabela scratch
      const insertCall = querySpy.mock.calls[2] // [0]=SHOW, [1]=CREATE scratch, [2]=INSERT
      expect(insertCall).toBeDefined()
      expect(insertCall[0]).toContain('gate_scratch_456_users')
    })

    it('clona e reescreve CREATE INDEX ... ON (incidente tarefa 1063/b3538: dry-run executava o DDL na tabela REAL)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_indice.sql'),
        'CREATE INDEX `colaboradores_usuario_id_index` ON `colaboradores` (`usuario_id`);',
      )

      querySpy.mockResolvedValueOnce([[{ 'Create Table': 'CREATE TABLE `colaboradores` (`id` INT NOT NULL, `usuario_id` INT NULL)' }]]) // SHOW CREATE TABLE real
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE TABLE scratch (clone)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE INDEX reescrito
      querySpy.mockResolvedValue([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 1063)
      await executor.execute(ws, baseCommit)

      const indexCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && /^CREATE\s+INDEX/i.test(call[0])
      )
      expect(indexCall).toBeDefined()
      // O alvo do CREATE INDEX é a tabela scratch — nunca a real.
      expect(indexCall![0]).toContain('ON `gate_scratch_1063_colaboradores`')
      expect(indexCall![0]).not.toContain('ON `colaboradores`')
      // O nome do índice é preservado (contém o nome da tabela como substring).
      expect(indexCall![0]).toContain('`colaboradores_usuario_id_index`')
      expect(indexCall![0]).not.toContain('gate_scratch_1063_colaboradores_usuario_id_index')
      // O clone da estrutura real foi solicitado antes da execução.
      expect(querySpy.mock.calls[0][0]).toContain('SHOW CREATE TABLE')
    })

    it('clona e reescreve DROP INDEX ... ON para a tabela scratch', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_drop_indice.sql'),
        'DROP INDEX `tarefas_prazo_index` ON `tarefas`;',
      )

      querySpy.mockResolvedValueOnce([[{ 'Create Table': 'CREATE TABLE `tarefas` (`id` INT NOT NULL, KEY `tarefas_prazo_index` (`id`))' }]]) // SHOW CREATE TABLE real
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE TABLE scratch (clone)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // DROP INDEX reescrito
      querySpy.mockResolvedValue([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 1064)
      await executor.execute(ws, baseCommit)

      const dropCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && /^DROP\s+INDEX/i.test(call[0])
      )
      expect(dropCall).toBeDefined()
      expect(dropCall![0]).toContain('ON `gate_scratch_1064_tarefas`')
      expect(dropCall![0]).not.toContain('ON `tarefas`')
    })

    it('preserva CURRENT_TIMESTAMP em cláusulas ON UPDATE de CREATE TABLE', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_timestamps.sql'),
        [
          'CREATE TABLE `provider_limits` (',
          '  `id` INT NOT NULL,',
          '  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,',
          '  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP',
          ');',
        ].join('\n'),
      )

      querySpy.mockResolvedValueOnce([[]]) // SHOW CREATE TABLE: tabela nova
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE reescrito
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 995)
      await executor.execute(ws, baseCommit)

      const createCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('CREATE TABLE `gate_scratch_995_provider_limits`')
      )
      expect(createCall).toBeDefined()
      expect(createCall![0]).toContain('DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP')
      expect(createCall![0]).not.toContain('gate_scratch_995_CURRENT_TIMESTAMP')
    })

    it('não extrai nomes de tabela de comentários SQL (incidente task-p2-1056)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_comentario.sql'),
        [
          '-- Migration estritamente ADITIVA: CREATE TABLE + ALTER TABLE ADD COLUMN.',
          '-- Nenhum DROP de colunas existentes.',
          'CREATE TABLE `lacunas` (',
          '  `id` INT NOT NULL,',
          '  `geracao_id` INT NOT NULL',
          ');',
          '--> statement-breakpoint',
          '-- 2) geracoes: colunas de lease do worker.',
          'ALTER TABLE `geracoes`',
          '  ADD COLUMN `worker_id` varchar(200) NULL, # comentário inline',
          '  ADD COLUMN `feedback` text NULL;',
        ].join('\n'),
      )

      querySpy.mockResolvedValueOnce([[]]) // SHOW CREATE TABLE lacunas: não existe
      querySpy.mockResolvedValueOnce([[{ 'Create Table': 'CREATE TABLE `geracoes` (`id` INT NOT NULL)' }]]) // SHOW CREATE geracoes
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE geracoes scratch
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE lacunas reescrito
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // ALTER reescrito
      querySpy.mockResolvedValue([{} as ResultSetHeader]) // cleanup (DROPs)

      const executor = new MigrationDryRunExecutor(mockPool, 1056)
      await executor.execute(ws, baseCommit)

      const alterCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('ALTER TABLE `gate_scratch_1056_geracoes`')
      )
      expect(alterCall).toBeDefined()
      expect(alterCall![0]).toContain('ALTER TABLE `gate_scratch_1056_geracoes`')
      expect(alterCall![0]).toContain('ADD COLUMN `worker_id` varchar(200) NULL')
      expect(alterCall![0]).not.toContain('gate_scratch_1056_ADD')
      // Palavras de comentários não viram tabelas scratch
      for (const call of querySpy.mock.calls) {
        if (typeof call[0] === 'string') {
          expect(call[0]).not.toContain('gate_scratch_1056_COLUMN')
          expect(call[0]).not.toContain('gate_scratch_1056_DROP')
        }
      }
    })

    it('extrai e reescreve DROP TABLE para a tabela scratch (bloqueio 5328)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      // Cenário nicapetshop: 0001 cria `pet` e depois REMOVE `legacy_meta`
      // (tabela que só existia em banco de outro projeto — inexistente no
      // alvo). Sem extração de DROP TABLE o rewrite apontava para a scratch
      // nunca criada e o gate reprovava com errno 1051.
      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_drop.sql'),
        [
          'CREATE TABLE `pet` (`id` INT NOT NULL);',
          '--> statement-breakpoint',
          'DROP TABLE `legacy_meta`;',
        ].join('\n'),
      )

      // SHOW CREATE pet (não existe) + SHOW CREATE legacy_meta (não existe)
      querySpy.mockResolvedValueOnce([[]])
      querySpy.mockResolvedValueOnce([[]])
      // CREATE pet reescrito + DROP legacy_meta reescrito
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      // cleanup: DROP TABLE IF EXISTS das scratches
      querySpy.mockResolvedValue([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 1303)
      await executor.execute(ws, baseCommit)

      const dropCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && /^DROP\s+TABLE\s+`gate_scratch_1303_legacy_meta`/i.test(call[0]),
      )
      expect(dropCall).toBeDefined()
      // O DROP não pode tocar a tabela REAL do projeto.
      for (const call of querySpy.mock.calls) {
        if (typeof call[0] === 'string' && /^DROP\s+TABLE\s+`legacy_meta`/i.test(call[0])) {
          throw new Error('DROP TABLE executou sobre a tabela real')
        }
      }
    })

    it('DROP TABLE de tabela inexistente no banco alvo não reprova o gate (bloqueio 5328, errno 1051)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations/meta'), { recursive: true })

      // Caso real (nicapetshop, bloqueio 5328): a migration adicionada (0001)
      // contém `DROP TABLE \`nicapetshop_meta\`` e a tabela NÃO existe no
      // banco alvo (foi criada/removida dentro da cadeia em outro banco).
      // Antes da correção: a tabela não era extraída, o DROP executava na
      // tabela REAL (1051) ou, reescrito, na scratch nunca criada (1051) —
      // o gate reprovava SQL válido.
      // Commit baseline (mesmo padrão dos demais testes do arquivo): sem ele
      // `git diff base HEAD` não tem termo de comparação e a descoberta
      // diferencial não encontra nada.
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()
      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_drop.sql'),
        'DROP TABLE `meta`;',
      )
      await writeFile(
        join(ws, 'projects/alpha/migrations/meta/_journal.json'),
        JSON.stringify({
          version: '5',
          dialect: 'mysql',
          entries: [{ idx: 0, when: 1, tag: '0001_drop' }],
        }),
      )
      await git(ws, ['add', '.'])
      await git(ws, ['commit', '-m', 'added'])

      // 1) watermark: __drizzle_migrations inexistente (banco novo) → segue.
      querySpy.mockRejectedValueOnce(Object.assign(new Error('no table'), { errno: 1146 }))
      // 2) Diferencial: SHOW meta → não existe (clone tolera); DROP reescrito
      //    → 1051 (scratch não criada) → tolerado como DROP IF EXISTS.
      querySpy.mockResolvedValueOnce([[]])
      querySpy.mockRejectedValueOnce(Object.assign(new Error('Unknown table'), { errno: 1051 }))
      // 3) cleanup best-effort
      querySpy.mockResolvedValue([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 1304)
      await expect(executor.execute(ws, baseCommit)).resolves.toBeUndefined()

      // O DROP foi reescrito para a scratch — nunca tocou a tabela real.
      const dropCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && /^DROP\s+TABLE\s+`gate_scratch_1304_meta`/i.test(call[0]),
      )
      expect(dropCall).toBeDefined()
      for (const call of querySpy.mock.calls) {
        if (typeof call[0] === 'string' && /^DROP\s+TABLE\s+`meta`/i.test(call[0])) {
          throw new Error('DROP TABLE executou sobre a tabela real')
        }
      }
    })

    it('não reescreve a pseudo-tabela DUAL do padrão INSERT..SELECT..FROM DUAL (bloqueio 5420, tarefa 1390)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      // Caso real (migration 0151_analista_revisao_plano.sql, gate pre_deploy da
      // tarefa 1390): seed idempotente `INSERT ... SELECT ... FROM DUAL WHERE
      // NOT EXISTS` — padrão canônico da base (0065/0083). A extração capturava
      // `DUAL` como tabela, o clone tolerava o 1146 do SHOW CREATE (não existe
      // tabela real DUAL) e o rewrite reescrevia o statement para
      // `FROM gate_scratch_<job>_DUAL` — scratch nunca criada — que o MySQL real
      // reprovaria com errno 1146: gate reprovando SQL válido.
      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_seed_dual.sql'),
        [
          'INSERT INTO `prompts_agentes` (`chave`,`titulo`)',
          "SELECT 'x.revisao', 'titulo'",
          'FROM DUAL',
          "WHERE NOT EXISTS (SELECT 1 FROM `prompts_agentes` p WHERE p.`chave`='x.revisao');",
        ].join('\n'),
      )

      // SHOW CREATE prompts_agentes → existe (clone); CREATE scratch; statement;
      // cleanup.
      querySpy.mockResolvedValueOnce([[{ 'Create Table': 'CREATE TABLE `prompts_agentes` (`id` INT)' }]])
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      querySpy.mockResolvedValue([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 1390)
      await executor.execute(ws, baseCommit)

      // DUAL nunca é tratada como tabela do projeto: nem clone, nem scratch.
      for (const call of querySpy.mock.calls) {
        if (typeof call[0] === 'string' && /gate_scratch_1390_`?DUAL/i.test(call[0])) {
          throw new Error('DUAL foi reescrita/registrada como tabela scratch')
        }
        if (typeof call[0] === 'string' && /SHOW CREATE TABLE `?DUAL`?/i.test(call[0])) {
          throw new Error('SHOW CREATE TABLE executado sobre DUAL')
        }
      }
      // O statement executado preserva o literal `FROM DUAL` (a scratch reescrita
      // existe só para prompts_agentes).
      const insertCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && /^\s*INSERT INTO `gate_scratch_1390_prompts_agentes`/i.test(call[0]),
      )
      expect(insertCall).toBeDefined()
      expect(String(insertCall![0])).toMatch(/FROM DUAL/i)
    })
  })

  describe('execução ordenada', () => {
    it('executa múltiplos statements em ordem', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const multiStatementSql = [
        'CREATE TABLE `t1` (`id` INT);',
        '--> statement-breakpoint',
        'INSERT INTO `t1` (`id`) VALUES (1);',
        '--> statement-breakpoint',
        'INSERT INTO `t1` (`id`) VALUES (2);',
      ].join('\n')
      await writeFile(join(ws, 'projects/alpha/migrations/0001_multi.sql'), multiStatementSql)

      // Mock SHOW CREATE TABLE (tabela não existe)
      querySpy.mockResolvedValueOnce([[]])
      // Mock execução dos 3 statements (CREATE + 2 INSERTs)
      querySpy.mockResolvedValue([{} as ResultSetHeader])
      // Mock cleanup
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 789)
      await executor.execute(ws, baseCommit)

      // Verificar que os 3 statements foram executados (após SHOW CREATE TABLE)
      expect(querySpy).toHaveBeenCalledTimes(5) // 1 SHOW + 3 exec + 1 cleanup
    })
  })

  describe('split de statements com marcador inline (formato drizzle-kit)', () => {
    it('separa statements com `;--> statement-breakpoint` na mesma linha (regressão tarefas 1097/1098)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      // Formato real emitido pelo drizzle-kit (ex.: 0000_mysterious_phil_sheldon.sql
      // de gerenteagentes): o marcador após CREATE TABLE vem em linha exclusiva,
      // mas os seguintes ficam colados no `;` do statement anterior.
      const sql = [
        'CREATE TABLE `t2` (',
        '  `id` INT NOT NULL,',
        '  CONSTRAINT `t2_id` PRIMARY KEY(`id`)',
        ');',
        '--> statement-breakpoint',
        'ALTER TABLE `t2` ADD CONSTRAINT `t2_fk_a` FOREIGN KEY (`id`) REFERENCES `t1`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint',
        'ALTER TABLE `t2` ADD COLUMN `x` INT;--> statement-breakpoint',
        'ALTER TABLE `t2` ADD COLUMN `y` INT;',
      ].join('\n')
      await writeFile(join(ws, 'projects/alpha/migrations/0001_inline.sql'), sql)

      querySpy.mockResolvedValue([[]]) // SHOW CREATE TABLE: tabelas ainda não existem
      const executor = new MigrationDryRunExecutor(mockPool, 1097)
      await executor.execute(ws, baseCommit)

      const executed = querySpy.mock.calls
        .map(call => call[0])
        .filter((text): text is string => typeof text === 'string')
        .filter(text => /^(CREATE|ALTER|INSERT|UPDATE|DELETE)\b/i.test(text.trim()))
      // 1 CREATE + 3 ALTERs executados como statements individuais
      expect(executed).toHaveLength(4)
      for (const statement of executed) {
        expect(statement).not.toContain('statement-breakpoint')
      }
      expect(executed[1]).toContain('ADD CONSTRAINT')
      expect(executed[2]).toContain('ADD COLUMN `x`')
      expect(executed[3]).toContain('ADD COLUMN `y`')
    })
  })

  describe('referências qualificadas a schemas de sistema', () => {
    it('não extrai nem reescreve information_schema (regressão tarefa 1097)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      // Padrão real das procedures de migração (0003 de gerenteagentes):
      // consulta qualificada a information_schema dentro de stored procedure.
      const sql = [
        'CREATE TABLE `t2` (`id` INT);',
        '--> statement-breakpoint',
        "SELECT 1 FROM information_schema.table_constraints WHERE table_schema = DATABASE() AND table_name = 't2';",
      ].join('\n')
      await writeFile(join(ws, 'projects/alpha/migrations/0001_sysref.sql'), sql)

      querySpy.mockResolvedValue([[]]) // SHOW CREATE TABLE: tabela não existe
      const executor = new MigrationDryRunExecutor(mockPool, 999)
      await executor.execute(ws, baseCommit)

      const executed = querySpy.mock.calls
        .map(call => call[0])
        .filter((text): text is string => typeof text === 'string')
      // O schema de sistema permanece intacto (nunca vira scratch)
      expect(executed.some(text => text.includes('gate_scratch_999_information_schema'))).toBe(false)
      expect(executed.some(text => text.includes('FROM information_schema.table_constraints'))).toBe(true)
      // A tabela do projeto continua reescrita para scratch
      expect(executed.some(text => text.includes('CREATE TABLE `gate_scratch_999_t2`'))).toBe(true)
    })

    it('reescreve alvo de FOREIGN KEY REFERENCES para scratch (regressão tarefa 1097, migration 0009)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const sql = 'ALTER TABLE `t1` ADD CONSTRAINT `t1_fk` FOREIGN KEY (`t9_id`) REFERENCES `t9`(`id`) ON DELETE cascade;'
      await writeFile(join(ws, 'projects/alpha/migrations/0001_fk.sql'), sql)

      querySpy.mockResolvedValue([[]]) // SHOW CREATE TABLE: tabelas não existem
      const executor = new MigrationDryRunExecutor(mockPool, 999)
      await executor.execute(ws, baseCommit)

      const alterCall = querySpy.mock.calls
        .map(call => call[0])
        .filter((text): text is string => typeof text === 'string')
        .find(text => text.startsWith('ALTER TABLE'))
      expect(alterCall).toBeDefined()
      expect(alterCall).toContain('ALTER TABLE `gate_scratch_999_t1`')
      expect(alterCall).toContain('REFERENCES `gate_scratch_999_t9`')
      expect(alterCall).not.toMatch(/REFERENCES `t9`/)
    })

    it('reescreve argumento de CALL __bg_ensure_column para scratch (regressão tarefa 1097, migration 0013)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const sql = "CALL `__bg_ensure_column`('tarefas', 'execution_id', 'varchar(100)');"
      await writeFile(join(ws, 'projects/alpha/migrations/0001_call.sql'), sql)

      querySpy.mockResolvedValue([[]]) // SHOW CREATE TABLE: tabela não existe
      const executor = new MigrationDryRunExecutor(mockPool, 999)
      await executor.execute(ws, baseCommit)

      const callStatement = querySpy.mock.calls
        .map(call => call[0])
        .filter((text): text is string => typeof text === 'string')
        .find(text => text.startsWith('CALL'))
      expect(callStatement).toBeDefined()
      expect(callStatement).toContain("'gate_scratch_999_tarefas'")
      expect(callStatement).not.toContain("'tarefas'")
    })

    it('extrai e reescreve INSERT IGNORE INTO (regressão tarefa 1097, migration 0021)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const sql = "INSERT IGNORE INTO `prompts_mascaras` (`nome`) VALUES ('X');"
      await writeFile(join(ws, 'projects/alpha/migrations/0001_insert_ignore.sql'), sql)

      querySpy.mockResolvedValue([[]]) // SHOW CREATE TABLE: tabela não existe
      const executor = new MigrationDryRunExecutor(mockPool, 999)
      await executor.execute(ws, baseCommit)

      const insertCall = querySpy.mock.calls
        .map(call => call[0])
        .filter((text): text is string => typeof text === 'string')
        .find(text => text.startsWith('INSERT'))
      expect(insertCall).toBeDefined()
      expect(insertCall).toContain('INSERT IGNORE INTO `gate_scratch_999_prompts_mascaras`')
    })
  })

  describe('projectPoolResolver (incidente tarefa 1097: banco alvo pelo projeto da migration)', () => {
    it('executa no pool resolvido pelo projeto da migration e o encerra ao final', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()
      await writeFile(join(ws, 'projects/alpha/migrations/0001_initial.sql'), 'CREATE TABLE `t2` (`id` INT);')

      const altQuerySpy = vi.fn().mockResolvedValue([[]])
      const endSpy = vi.fn().mockResolvedValue(undefined)
      const altPool = { query: altQuerySpy, end: endSpy } as unknown as Pool

      const executor = new MigrationDryRunExecutor(mockPool, 777, async project => {
        expect(project).toBe('alpha')
        return { pool: altPool, owned: true }
      })
      await executor.execute(ws, baseCommit)

      // Todo o dry-run (clone/execute/cleanup) roda no pool do projeto da migration
      expect(querySpy).not.toHaveBeenCalled()
      const createCall = altQuerySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('CREATE TABLE') && !call[0].includes('SHOW')
      )
      expect(createCall).toBeDefined()
      expect(createCall![0]).toContain('gate_scratch_777_t2')
      // Pool dedicado (owned) é encerrado ao final do projeto
      expect(endSpy).toHaveBeenCalledTimes(1)
    })

    it('mantém o pool do construtor quando o resolver retorna null', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()
      await writeFile(join(ws, 'projects/alpha/migrations/0001_initial.sql'), 'CREATE TABLE `t2` (`id` INT);')

      querySpy.mockResolvedValue([[]])
      const executor = new MigrationDryRunExecutor(mockPool, 778, async () => null)
      await executor.execute(ws, baseCommit)

      const createCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('CREATE TABLE') && !call[0].includes('SHOW')
      )
      expect(createCall).toBeDefined()
      expect(createCall![0]).toContain('gate_scratch_778_t2')
    })
  })

  describe('erro SQL', () => {
    it('reporta erro com arquivo, linha, índice e mensagem MySQL', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const brokenSql = [
        'CREATE TABLE `t1` (`id` INT);',
        '--> statement-breakpoint',
        'INVALID SQL SYNTAX HERE;',
      ].join('\n')
      await writeFile(join(ws, 'projects/alpha/migrations/0001_broken.sql'), brokenSql)

      // Mock SHOW CREATE TABLE
      querySpy.mockResolvedValueOnce([[]])
      // Mock execução do primeiro statement (sucesso)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      // Mock execução do segundo statement (falha)
      const sqlError = Object.assign(
        new Error("You have an error in your SQL syntax"),
        { errno: 1064, sqlState: '42000' }
      )
      querySpy.mockRejectedValueOnce(sqlError)
      // Mock cleanup
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 999)
      await expect(executor.execute(ws, baseCommit)).rejects.toMatchObject({
        name: 'MigrationDryRunError',
        violations: [{
          project: 'alpha',
          migration: '0001_broken.sql',
          statementIndex: 2,
          mysqlMessage: 'You have an error in your SQL syntax',
          mysqlErrno: 1064,
          mysqlState: '42000',
        }],
      })
    })

    it('limpa tabelas scratch mesmo quando há erro', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      // SQL com referência a tabela para que cloneTableStructures registre scratch
      await writeFile(join(ws, 'projects/alpha/migrations/0001_fail.sql'), 'INSERT INTO `t1` (INVALID);')

      // Mock SHOW CREATE TABLE (tabela não existe)
      querySpy.mockResolvedValueOnce([[]])
      // Mock execução (falha)
      querySpy.mockRejectedValueOnce(new Error('SQL error'))
      // Mock cleanup (deve ser chamado)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 111)
      await expect(executor.execute(ws, baseCommit)).rejects.toThrow()

      // Verificar que o cleanup foi chamado
      const cleanupCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('DROP TABLE IF EXISTS')
      )
      expect(cleanupCall).toBeDefined()
    })
  })

  describe('cleanup', () => {
    it('remove todas as tabelas scratch após sucesso', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const twoTablesSql = [
        'CREATE TABLE `t1` (`id` INT);',
        '--> statement-breakpoint',
        'CREATE TABLE `t2` (`id` INT);',
      ].join('\n')
      await writeFile(join(ws, 'projects/alpha/migrations/0001_two.sql'), twoTablesSql)

      // Mock SHOW CREATE TABLE (ambas não existem)
      querySpy.mockResolvedValue([[]])
      // Mock CREATE TABLE scratch (ambas)
      querySpy.mockResolvedValue([{} as ResultSetHeader])
      // Mock execução dos statements
      querySpy.mockResolvedValue([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 222)
      await executor.execute(ws, baseCommit)

      // Verificar que o cleanup foi chamado para ambas as tabelas
      const cleanupCalls = querySpy.mock.calls.filter(call =>
        typeof call[0] === 'string' && call[0].includes('DROP TABLE IF EXISTS')
      )
      expect(cleanupCalls.length).toBe(2)
      // Ordem reversa de registro: FKs entre scratch fazem o DROP na ordem de
      // criação falhar (3730) e deixar resíduo que desliga o fallback de
      // cadeia completa (isFreshTargetDatabase conta tabelas).
      expect(cleanupCalls[0]![0]).toContain('gate_scratch_222_t2')
      expect(cleanupCalls[1]![0]).toContain('gate_scratch_222_t1')
    })
  })

  describe('clonagem de estrutura', () => {
    it('clona estrutura de tabela existente e remove AUTO_INCREMENT', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(join(ws, 'projects/alpha/migrations/0001_alter.sql'), 'ALTER TABLE `users` ADD COLUMN `name` VARCHAR(100);')

      // Mock SHOW CREATE TABLE (tabela existe com AUTO_INCREMENT)
      querySpy.mockResolvedValueOnce([[{
        'Create Table': 'CREATE TABLE `users` (`id` INT AUTO_INCREMENT, PRIMARY KEY (`id`)) AUTO_INCREMENT=100'
      }]])
      // Mock CREATE TABLE scratch
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      // Mock execução do ALTER
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      // Mock cleanup
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 333)
      await executor.execute(ws, baseCommit)

      // Verificar que o CREATE TABLE scratch removeu AUTO_INCREMENT
      const createCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('CREATE TABLE `gate_scratch_333_users`')
      )
      expect(createCall).toBeDefined()
      expect(createCall![0]).toContain('AUTO_INCREMENT=1')
      expect(createCall![0]).not.toContain('AUTO_INCREMENT=100')
    })
  })

  describe('clone de tabelas com FOREIGN KEY (incidente task-p2-989)', () => {
    const fkCreateStatement = [
      'CREATE TABLE `task_runtime_facts` (',
      '  `tarefa_id` bigint unsigned NOT NULL,',
      '  `terminal_status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,',
      '  PRIMARY KEY (`tarefa_id`),',
      '  KEY `task_runtime_facts_terminal_idx` (`terminal_status`),',
      '  CONSTRAINT `task_runtime_facts_tarefa_fk` FOREIGN KEY (`tarefa_id`) REFERENCES `tarefas` (`id`) ON DELETE CASCADE',
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
    ].join('\n')

    it('preserva FOREIGN KEYs no clone scratch com alias único (errno 1826 sem falso 1091)', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_alter_fk_table.sql'),
        'ALTER TABLE `task_runtime_facts` ADD COLUMN `integration_commit_sha` varchar(64) NULL;',
      )

      querySpy.mockResolvedValueOnce([[{ 'Create Table': fkCreateStatement }]])
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE scratch
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // ALTER reescrito
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 989)
      await executor.execute(ws, baseCommit)

      const createCall = querySpy.mock.calls[1]![0] as string
      expect(createCall).toContain('CREATE TABLE `gate_scratch_989_task_runtime_facts`')
      // A FK é PRESERVADA no clone, mas com alias por schema — o nome real
      // reaparecendo no CREATE seria errno 1826 (incidente task-p2-989).
      expect(createCall).toMatch(/CONSTRAINT `fk_g989_[0-9a-f]{10}` FOREIGN KEY \(`tarefa_id`\)/)
      expect(createCall).not.toContain('task_runtime_facts_tarefa_fk')
      expect(createCall).toContain('REFERENCES `tarefas` (`id`) ON DELETE CASCADE')
      expect(createCall).toContain('task_runtime_facts_terminal_idx') // índices permanecem
      // vírgula pendurada antes do fechamento não pode sobrar
      expect(createCall).not.toMatch(/,\s*\)\s*ENGINE/i)
    })

    it('reescreve DROP/ADD FOREIGN KEY da migration para o alias do clone (errno 1091)', async () => {
      // Incidente macro-gestao-de-tarefas-global-4 / bloqueio 3545: a FK
      // existia na tabela real mas havia sido removida do clone — o DROP
      // FOREIGN KEY válido da migration 0002 reprovaria com errno 1091.
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const fkName = 'tarefas_regra_recorrencia_id_regras_recorrencia_id_fk'
      await writeFile(
        join(ws, 'projects/alpha/migrations/0002_third_darkstar.sql'),
        [
          `ALTER TABLE \`tarefas\` DROP FOREIGN KEY \`${fkName}\`;`,
          '--> statement-breakpoint',
          `ALTER TABLE \`tarefas\` ADD CONSTRAINT \`${fkName}\` FOREIGN KEY (\`regra_recorrencia_id\`) REFERENCES \`regras_recorrencia\`(\`id\`) ON DELETE set null ON UPDATE no action;`,
        ].join('\n'),
      )

      const tarefasCreate = [
        'CREATE TABLE `tarefas` (',
        '  `id` bigint NOT NULL AUTO_INCREMENT,',
        '  `regra_recorrencia_id` bigint DEFAULT NULL,',
        '  PRIMARY KEY (`id`),',
        '  KEY `tarefas_regra_recorrencia_idx` (`regra_recorrencia_id`),',
        `  CONSTRAINT \`${fkName}\` FOREIGN KEY (\`regra_recorrencia_id\`) REFERENCES \`regras_recorrencia\` (\`id\`) ON DELETE SET NULL`,
        ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      ].join('\n')

      querySpy.mockResolvedValueOnce([[{ 'Create Table': tarefasCreate }]]) // SHOW tarefas
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE scratch tarefas
      querySpy.mockResolvedValueOnce([[] as RowDataPacket[]]) // SHOW regras_recorrencia (sem linhas)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // DROP FOREIGN KEY
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // ADD CONSTRAINT
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // cleanup regras
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // cleanup tarefas

      const executor = new MigrationDryRunExecutor(mockPool, 3545)
      await executor.execute(ws, baseCommit)

      const createCall = querySpy.mock.calls[1]![0] as string
      const aliasMatch = /CONSTRAINT `([^`]+)` FOREIGN KEY/.exec(createCall)
      expect(aliasMatch).not.toBeNull()
      const alias = aliasMatch![1]!
      expect(alias).toMatch(/^fk_g3545_[0-9a-f]{10}$/)

      const dropCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('DROP FOREIGN KEY')
      )![0] as string
      expect(dropCall).toContain('ALTER TABLE `gate_scratch_3545_tarefas`')
      expect(dropCall).toContain(`DROP FOREIGN KEY \`${alias}\``) // a FK renomeada existe na scratch
      expect(dropCall).not.toContain(fkName) // nome real colidiria com a tabela real (1826)

      const addCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('ADD CONSTRAINT')
      )![0] as string
      expect(addCall).toContain('ALTER TABLE `gate_scratch_3545_tarefas`')
      expect(addCall).toContain(`ADD CONSTRAINT \`${alias}\``) // mesmo alias do drop
      expect(addCall).toContain('REFERENCES `gate_scratch_3545_regras_recorrencia`')
      expect(addCall).toContain('ON DELETE set null')
    })

    it('propaga falha de clone que não seja tabela ausente, em vez de silenciar', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_alter_fk_table.sql'),
        'ALTER TABLE `task_runtime_facts` ADD COLUMN `x` varchar(64) NULL;',
      )

      querySpy.mockResolvedValueOnce([[{ 'Create Table': fkCreateStatement }]])
      const cloneError = Object.assign(
        new Error("Duplicate foreign key constraint name 'task_runtime_facts_tarefa_fk'"),
        { errno: 1826, sqlState: 'HY000' },
      )
      querySpy.mockRejectedValueOnce(cloneError) // CREATE scratch falha
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 989)
      await expect(executor.execute(ws, baseCommit)).rejects.toMatchObject({
        name: 'MigrationDryRunError',
        violations: [{ mysqlErrno: 1826 }],
      })
      // O ALTER não pode ser executado sem a scratch existir (evita errno 1146 enganoso)
      const alterCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('ADD COLUMN')
      )
      expect(alterCall).toBeUndefined()
    })

    it('tolera tabela ausente no SHOW CREATE (errno 1146) e segue o dry-run', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(
        join(ws, 'projects/alpha/migrations/0001_create_new.sql'),
        'CREATE TABLE `brand_new` (`id` INT);',
      )

      const missing = Object.assign(new Error("Table 'brand_new' doesn't exist"), { errno: 1146, sqlState: '42S02' })
      querySpy.mockRejectedValueOnce(missing) // SHOW CREATE TABLE rejeita
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE reescrito
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 989)
      await expect(executor.execute(ws, baseCommit)).resolves.toBeUndefined()
      const createCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('CREATE TABLE `gate_scratch_989_brand_new`')
      )
      expect(createCall).toBeDefined()
    })

    it('clona e reescreve tabelas referenciadas via JOIN em UPDATE', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations'), { recursive: true })
      await git(ws, ['commit', '-m', 'baseline', '--allow-empty'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      const backfill = [
        'ALTER TABLE `facts` ADD COLUMN `sha` varchar(64) NULL;',
        '--> statement-breakpoint',
        'UPDATE `facts` f',
        'INNER JOIN `requests` d ON d.tarefa_id = f.tarefa_id',
        'SET f.sha = d.commit',
        'WHERE f.sha IS NULL;',
      ].join('\n')
      await writeFile(join(ws, 'projects/alpha/migrations/0001_backfill.sql'), backfill)

      // Clone (1x por migration, tabelas na ordem do Set: facts, requests)
      querySpy.mockResolvedValueOnce([[{ 'Create Table': 'CREATE TABLE `facts` (`id` INT)' }]]) // SHOW facts
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE scratch facts
      querySpy.mockResolvedValueOnce([[{ 'Create Table': 'CREATE TABLE `requests` (`id` INT)' }]]) // SHOW requests
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE scratch requests
      // Execução dos statements (ALTER + UPDATE reescritos)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      // cleanup
      querySpy.mockResolvedValue([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 555)
      await executor.execute(ws, baseCommit)

      const updateCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('UPDATE')
      )
      expect(updateCall).toBeDefined()
      expect(updateCall![0]).toContain('gate_scratch_555_facts')
      expect(updateCall![0]).toContain('gate_scratch_555_requests')
      expect(updateCall![0]).not.toMatch(/`facts`|`requests`/)
    })
  })

  describe('validação de watermark do journal (incidente task-p2-989)', () => {
    async function createWorkspaceWithJournal(newWhen: number, opts?: { skipJournalEntry?: boolean }): Promise<{ ws: string; baseCommit: string }> {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations/meta'), { recursive: true })
      await writeFile(join(ws, 'projects/alpha/migrations/0001_initial.sql'), 'CREATE TABLE `t1` (`id` INT);')
      await writeFile(join(ws, 'projects/alpha/migrations/meta/_journal.json'), JSON.stringify({
        version: '5', dialect: 'mysql', entries: [
          { idx: 0, version: '5', when: 1000, tag: '0001_initial', breakpoints: true },
        ],
      }))
      await git(ws, ['add', '.'])
      await git(ws, ['commit', '-m', 'baseline'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(join(ws, 'projects/alpha/migrations/0002_new.sql'), 'CREATE TABLE `t2` (`id` INT);')
      const entries = [{ idx: 0, version: '5', when: 1000, tag: '0001_initial', breakpoints: true }]
      if (!opts?.skipJournalEntry) {
        entries.push({ idx: 1, version: '5', when: newWhen, tag: '0002_new', breakpoints: true })
      }
      await writeFile(join(ws, 'projects/alpha/migrations/meta/_journal.json'), JSON.stringify({
        version: '5', dialect: 'mysql', entries,
      }))
      return { ws, baseCommit }
    }

    it('reprova migration com when abaixo do watermark (skip silencioso do drizzle)', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(1500)
      querySpy.mockResolvedValueOnce([[{ watermark: 2000 }]]) // SELECT MAX(created_at)

      const executor = new MigrationDryRunExecutor(mockPool, 777)
      await expect(executor.execute(ws, baseCommit)).rejects.toThrow(MigrationWatermarkError)
      // Falhou antes de clonar/executar qualquer statement
      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(String(querySpy.mock.calls[0]![0])).toContain('__drizzle_migrations')
    })

    it('reprova when igual ao watermark (colisao entre folders compartilhando a tabela)', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(2000)
      querySpy.mockResolvedValueOnce([[{ watermark: '2000' }]])

      const executor = new MigrationDryRunExecutor(mockPool, 777)
      await expect(executor.execute(ws, baseCommit)).rejects.toThrow(/watermark=2000/)
    })

    it('nao reprova migration JA APLICADA no banco (hash em __drizzle_migrations) mesmo com when <= watermark (incidente tarefa 1106/b3529)', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(2000)
      const appliedHash = createHash('sha256').update('CREATE TABLE `t2` (`id` INT);', 'utf8').digest('hex')
      querySpy.mockResolvedValueOnce([[{ watermark: '2000', hash: appliedHash }]]) // SELECT created_at, hash
      querySpy.mockResolvedValue([{} as ResultSetHeader]) // qualquer query seguinte (nao esperada)

      const executor = new MigrationDryRunExecutor(mockPool, 778)
      await expect(executor.execute(ws, baseCommit)).resolves.toBeUndefined()

      // Migration aplicada fica FORA do dry-run: nenhum statement/clone em scratch
      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(querySpy.mock.calls.every(call => !String(call[0]).includes('gate_scratch_778'))).toBe(true)
    })

    it('mantem no dry-run a migration nao aplicada quando outra do mesmo projeto ja foi aplicada', async () => {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/alpha/migrations/meta'), { recursive: true })
      await writeFile(join(ws, 'projects/alpha/migrations/0001_initial.sql'), 'CREATE TABLE `t1` (`id` INT);')
      await writeFile(join(ws, 'projects/alpha/migrations/meta/_journal.json'), JSON.stringify({
        version: '5', dialect: 'mysql', entries: [
          { idx: 0, version: '5', when: 1000, tag: '0001_initial', breakpoints: true },
        ],
      }))
      await git(ws, ['add', '.'])
      await git(ws, ['commit', '-m', 'baseline'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      // Duas migrations adicionadas: 0002 já aplicada (hash no banco), 0003 nova.
      await writeFile(join(ws, 'projects/alpha/migrations/0002_applied.sql'), 'CREATE TABLE `t2` (`id` INT);')
      await writeFile(join(ws, 'projects/alpha/migrations/0003_new.sql'), 'CREATE TABLE `t3` (`id` INT);')
      await writeFile(join(ws, 'projects/alpha/migrations/meta/_journal.json'), JSON.stringify({
        version: '5', dialect: 'mysql', entries: [
          { idx: 0, version: '5', when: 1000, tag: '0001_initial', breakpoints: true },
          { idx: 1, version: '5', when: 2000, tag: '0002_applied', breakpoints: true },
          { idx: 2, version: '5', when: 3000, tag: '0003_new', breakpoints: true },
        ],
      }))
      const appliedHash = createHash('sha256').update('CREATE TABLE `t2` (`id` INT);', 'utf8').digest('hex')
      querySpy.mockResolvedValueOnce([[{ watermark: '2000', hash: appliedHash }]]) // SELECT created_at, hash
      querySpy.mockResolvedValueOnce([[]]) // SHOW CREATE TABLE t3 (nao existe)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE scratch t3
      querySpy.mockResolvedValue([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 781)
      await expect(executor.execute(ws, baseCommit)).resolves.toBeUndefined()

      const scratchCalls = querySpy.mock.calls
        .map(call => String(call[0]))
        .filter(sql => sql.includes('gate_scratch_781'))
      expect(scratchCalls.some(sql => sql.includes('gate_scratch_781_t3'))).toBe(true)
      expect(scratchCalls.every(sql => !sql.includes('gate_scratch_781_t2'))).toBe(true)
    })

    it('reprova when <= watermark quando o hash da migration NAO esta aplicado no banco', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(2000)
      querySpy.mockResolvedValueOnce([[{ watermark: 2000, hash: 'deadbeefdeadbeef' }]])

      const executor = new MigrationDryRunExecutor(mockPool, 779)
      await expect(executor.execute(ws, baseCommit)).rejects.toThrow(MigrationWatermarkError)
    })

    it('tabela __drizzle_migrations sem linhas (zero rows) nao bloqueia', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(1500)
      querySpy.mockResolvedValueOnce([[]]) // SELECT created_at, hash → zero linhas
      querySpy.mockResolvedValueOnce([[]]) // SHOW CREATE TABLE
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // CREATE reescrito
      querySpy.mockResolvedValue([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 780)
      await expect(executor.execute(ws, baseCommit)).resolves.toBeUndefined()
    })

    it('aceita when acima do watermark e segue com o dry-run', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(3000)
      querySpy.mockResolvedValueOnce([[{ watermark: 2000 }]]) // SELECT MAX(created_at)
      querySpy.mockResolvedValueOnce([[]]) // SHOW CREATE TABLE (tabela nao existe)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // execucao do CREATE reescrito
      querySpy.mockResolvedValue([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 777)
      await executor.execute(ws, baseCommit)

      const createCall = querySpy.mock.calls.find(call =>
        typeof call[0] === 'string' && call[0].includes('CREATE TABLE') && !call[0].includes('SHOW')
      )
      expect(createCall).toBeDefined()
      expect(createCall![0]).toContain('gate_scratch_777_t2')
    })

    it('ignora validacao quando __drizzle_migrations nao existe (banco novo)', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(1500)
      const missingTable = Object.assign(new Error("Table 'db.__drizzle_migrations' doesn't exist"), { errno: 1146 })
      querySpy.mockRejectedValueOnce(missingTable) // SELECT MAX → 1146
      querySpy.mockResolvedValueOnce([[]]) // SHOW CREATE TABLE (tabela nao existe)
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader]) // execucao do CREATE reescrito
      querySpy.mockResolvedValue([{} as ResultSetHeader]) // cleanup

      const executor = new MigrationDryRunExecutor(mockPool, 777)
      await expect(executor.execute(ws, baseCommit)).resolves.toBeUndefined()
    })

    it('nao consulta watermark quando a migration adicionada nao tem entrada no journal', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(1500, { skipJournalEntry: true })
      querySpy.mockResolvedValueOnce([[]]) // direto para SHOW CREATE TABLE
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      querySpy.mockResolvedValue([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 777)
      await executor.execute(ws, baseCommit)

      expect(querySpy.mock.calls.every(call => !String(call[0]).includes('__drizzle_migrations'))).toBe(true)
    })

    it('watermark NULL (tabela vazia) nao bloqueia', async () => {
      const { ws, baseCommit } = await createWorkspaceWithJournal(1500)
      querySpy.mockResolvedValueOnce([[{ watermark: null }]]) // tabela existe, vazia
      querySpy.mockResolvedValueOnce([[]])
      querySpy.mockResolvedValueOnce([{} as ResultSetHeader])
      querySpy.mockResolvedValue([{} as ResultSetHeader])

      const executor = new MigrationDryRunExecutor(mockPool, 777)
      await expect(executor.execute(ws, baseCommit)).resolves.toBeUndefined()
    })
  })

  describe('banco alvo vazio: fallback para cadeia completa (incidente 2026-10-23)', () => {
    /**
     * Cenário real: projeto gestao-de-tarefas-global com banco provisionado mas
     * NUNCA deployado (0 tabelas). A migration 0001 referencia `recorrencias`
     * (criada pela 0000, ainda não aplicada). O modo diferencial falha com 1146;
     * o executor deve simular a cadeia completa (0000 + 0001) em scratch.
     */
    async function createFreshProjectWorkspace(): Promise<{ ws: string; baseCommit: string }> {
      const ws = await createWorkspace()
      await mkdir(join(ws, 'projects/novo/migrations/meta'), { recursive: true })
      await writeFile(join(ws, 'projects/novo/migrations/0000_base.sql'), 'CREATE TABLE `recorrencias` (`id` INT);')
      await writeFile(join(ws, 'projects/novo/migrations/meta/_journal.json'), JSON.stringify({
        version: '7', dialect: 'mysql', entries: [
          { idx: 0, version: '5', when: 1000, tag: '0000_base', breakpoints: true },
        ],
      }))
      await git(ws, ['add', '.'])
      await git(ws, ['commit', '-m', 'baseline'])
      const baseCommit = (await git(ws, ['rev-parse', 'HEAD'])).trim()

      await writeFile(join(ws, 'projects/novo/migrations/0001_update.sql'), "UPDATE `recorrencias` SET `id` = `id`;")
      await writeFile(join(ws, 'projects/novo/migrations/meta/_journal.json'), JSON.stringify({
        version: '7', dialect: 'mysql', entries: [
          { idx: 0, version: '5', when: 1000, tag: '0000_base', breakpoints: true },
          { idx: 1, version: '5', when: 2000, tag: '0001_update', breakpoints: true },
        ],
      }))
      return { ws, baseCommit }
    }

    function mockFreshDatabase(totalTables: number): { updateCalls: () => number; createChainCalls: () => string[] } {
      let updateCalls = 0
      const createChainCalls: string[] = []
      querySpy.mockImplementation(async (sql: unknown) => {
        const q = String(sql)
        if (q.includes('information_schema.tables')) return [[{ total: totalTables }]]
        if (q.includes('__drizzle_migrations')) {
          const error = new Error("Table '__drizzle_migrations' doesn't exist") as Error & { errno: number }
          error.errno = 1146
          throw error
        }
        if (q.startsWith('SHOW CREATE TABLE')) {
          const error = new Error("Table 'recorrencias' doesn't exist") as Error & { errno: number }
          error.errno = 1146
          throw error
        }
        if (q.includes('UPDATE') && q.includes('gate_scratch_555_recorrencias')) {
          updateCalls += 1
          if (updateCalls === 1) {
            const error = new Error("Table 'x.gate_scratch_555_recorrencias' doesn't exist") as Error & { errno: number }
            error.errno = 1146
            throw error
          }
          return [{} as ResultSetHeader]
        }
        if (q.includes('CREATE TABLE') && q.includes('gate_scratch_555_recorrencias')) createChainCalls.push(q)
        return [{} as ResultSetHeader]
      })
      return { updateCalls: () => updateCalls, createChainCalls: () => createChainCalls }
    }

    it('banco vazio + falha 1146 → simula a cadeia completa em scratch e passa', async () => {
      const { ws, baseCommit } = await createFreshProjectWorkspace()
      const counters = mockFreshDatabase(0)

      const executor = new MigrationDryRunExecutor(mockPool, 555)
      await expect(executor.execute(ws, baseCommit)).resolves.toBeUndefined()

      // Cadeia completa: 0000 criou a scratch antes do UPDATE da 0001
      expect(counters.createChainCalls()).toHaveLength(1)
      expect(counters.updateCalls()).toBe(2) // 1ª falha (diferencial), 2ª passa (cadeia)
    })

    it('banco com tabelas + falha 1146 → mantém erro original (sem fallback)', async () => {
      const { ws, baseCommit } = await createFreshProjectWorkspace()
      const counters = mockFreshDatabase(7)

      const executor = new MigrationDryRunExecutor(mockPool, 555)
      await expect(executor.execute(ws, baseCommit)).rejects.toMatchObject({
        name: 'MigrationDryRunError',
        violations: [{ mysqlErrno: 1146 }],
      })
      expect(counters.createChainCalls()).toHaveLength(0)
      expect(counters.updateCalls()).toBe(1)
    })

    it('falha que não é 1146 → não dispara fallback', async () => {
      const { ws, baseCommit } = await createFreshProjectWorkspace()
      querySpy.mockImplementation(async (sql: unknown) => {
        const q = String(sql)
        if (q.includes('information_schema.tables')) return [[{ total: 0 }]]
        if (q.includes('__drizzle_migrations')) {
          const error = new Error('ausente') as Error & { errno: number }
          error.errno = 1146
          throw error
        }
        if (q.startsWith('SHOW CREATE TABLE')) {
          const error = new Error('ausente') as Error & { errno: number }
          error.errno = 1146
          throw error
        }
        if (q.includes('UPDATE')) {
          const error = new Error('You have an error in your SQL syntax') as Error & { errno: number }
          error.errno = 1064
          throw error
        }
        return [{} as ResultSetHeader]
      })

      const executor = new MigrationDryRunExecutor(mockPool, 555)
      await expect(executor.execute(ws, baseCommit)).rejects.toMatchObject({
        name: 'MigrationDryRunError',
        violations: [{ mysqlErrno: 1064 }],
      })
      // Nenhuma consulta de freshness (fallback nem avaliado)
      expect(querySpy.mock.calls.every(call => !String(call[0]).includes('information_schema.tables'))).toBe(true)
    })
  })
})
