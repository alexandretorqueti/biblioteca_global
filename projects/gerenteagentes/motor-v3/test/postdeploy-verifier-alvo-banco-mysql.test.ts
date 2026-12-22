// @vitest-environment node
// ---------------------------------------------------------------------------
// Subtarefa 6 (tarefa cadastro-banco-projeto-canonical-1) — integração do
// PostDeployVerifier com MySQL REAL e banco externo SIMULADO.
//
// Incidente (verificação 550, 2026-12-22): o monitor confirmou `prestadores`
// em `projeto_6241` (convenção local) e atestou CONSISTENTE enquanto o CRUD
// consulta o externo `bdportalemp` cadastrado em `core.projetos.db_*`. Este
// arquivo prova os critérios de aceite:
// - efeitos só no lugar errado ⇒ veredito NUNCA CONSISTENTE (rebaixado,
//   evento `postdeploy_consistente_bloqueado_alvo`, retry agendado);
// - efeitos no lugar certo ⇒ CONSISTENTE legítimo sobrevive;
// - o prompt recebe o alvo resolvido (host/database do cadastro);
// - nenhuma credencial (senha do cadastro / senha de conexão) é persistida em
//   verdict_json/eventos mesmo quando o modelo a escreve na resposta;
// - cadastro incompleto ⇒ CONSISTENTE bloqueado com motivo visível.
//
// Mesma família de harness de postdeploy-verifier-retry-resume-mysql.test.ts
// (scratch MySQL; falha alto sem MySQL — sem skip silencioso).
// ---------------------------------------------------------------------------
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'
import { PostDeployVerifier, POSTDEPLOY_VERIFIER_TEST_DDL } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptMarkers, ResolvedPostDeployPrompt } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/** id de plataforma grande e incomum: o schema-convenção projeto_<id> nunca
 * colide com projetos reais no MySQL de desenvolvimento. */
const PLATAFORMA_ID = 990641
/** Senha FICTÍCIA plantada no cadastro — se aparecer em qualquer lugar
 * persistido, o teste falha (é exatamente isso que o backstop garante). */
const SENHA_CIFRADA_FAKE = 'iv96:tag128:ZWl0ZXJhdGlvbmVyZG93blRoaXNJc0ZhNGtl'
const SENHA_RESPOSTA_FAKE = 'Sup3rS3nhaDeTeste!'
/** Senha fictícia em forma de string de conexão (userinfo) — o backstop deve
 * mascarar o userinfo inteiro. */
const USUARIO_FAKE = 'usuario'
const SENHA_URL_FAKE = 'urlFict9cia-T3ste'

function createMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: '',
    executionId: `exec-${batchId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
  }
}

describe('PostDeployVerifier — alvo efetivo de banco do runtime (subtarefa 6, MySQL real)', () => {
  let env: MotorMySqlEnv
  let scratch: { database: string; admin: import('mysql2/promise').Connection } | null = null
  let pool: Pool
  let extDatabase = ''
  let convDatabase = ''
  const savedEnv: Record<string, string | undefined> = {}

  beforeAll(async () => {
    env = resolveMotorMySqlEnv()
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    await applyScratchSchema(pool)
    for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
      for (const statement of ddl.split(';').map(s => s.trim()).filter(Boolean)) {
        await pool.query(statement)
      }
    }

    // O banco externo é SIMULADO pelo cadastro (o verificador não abre conexão
    // com o destino — resolve e exige prova no NOME resolvido; destino físico
    // irreal é inclusive mais fiel ao incidente: o externo real fica fora do
    // alcance do motor em dev). Nada de CREATE DATABASE aqui: o usuário do
    // MySQL de desenvolvimento só tem grant nos nomes scratch pré-concedidos.
    extDatabase = `bd_ext_sim${PLATAFORMA_ID}`
    convDatabase = `projeto_${PLATAFORMA_ID}`

    // O verificador resolve o cadastro em `${MOTOR_CORE_DATABASE}.projetos` —
    // no scratch, o próprio database scratch faz o papel do core.
    savedEnv.MOTOR_CORE_DATABASE = process.env.MOTOR_CORE_DATABASE
    savedEnv.MOTOR_MYSQL_HOST = process.env.MOTOR_MYSQL_HOST
    savedEnv.MOTOR_MYSQL_PORT = process.env.MOTOR_MYSQL_PORT
    process.env.MOTOR_CORE_DATABASE = scratch.database
    process.env.MOTOR_MYSQL_HOST = env.host
    process.env.MOTOR_MYSQL_PORT = String(env.port)

    await pool.query(
      `CREATE TABLE projetos (
         id bigint unsigned NOT NULL PRIMARY KEY,
         nome varchar(255) NULL,
         db_host varchar(255) NULL,
         db_port int NULL,
         db_database varchar(255) NULL,
         db_user varchar(255) NULL,
         db_password_criptografado text NULL
       )`,
    )
    await pool.query(
      `INSERT INTO projetos (id, nome, db_host, db_port, db_database, db_user, db_password_criptografado)
       VALUES (?, 'Sistema simulado', ?, ?, ?, ?, ?)`,
      [PLATAFORMA_ID, env.host, env.port, extDatabase, env.user, SENHA_CIFRADA_FAKE],
    )

    // Cadeia de seed do loadBatchTasks (BATCH_TASKS_SQL).
    await pool.query(
      `INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1, 'Marketing Global', 'marketing-global')`,
    )
    await pool.query(
      `INSERT INTO projetos_captados (id, nome, slug, agente_id, plataforma_projeto_id)
       VALUES (1, 'Projeto Teste', 'test-project', 1, ?)`,
      [PLATAFORMA_ID],
    )
    await pool.query(
      `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
       VALUES (1, '/tmp/repo', 'main', 'npm run build', 'npm test')`,
    )
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id)
       VALUES (1, 1, 'Tarefa origem', 'Descrição', 'task-001')`,
    )
    await pool.query(
      `INSERT INTO project_model_selection (project_slug, tipo, ordem, provider, model, enabled)
       VALUES ('test-project', 'MONITOR', 1, 'vllm', 'test-model', true)`,
    )
  })

  afterAll(async () => {
    process.env.MOTOR_CORE_DATABASE = savedEnv.MOTOR_CORE_DATABASE
    process.env.MOTOR_MYSQL_HOST = savedEnv.MOTOR_MYSQL_HOST
    process.env.MOTOR_MYSQL_PORT = savedEnv.MOTOR_MYSQL_PORT
    if (scratch) {
      await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
    }
    if (pool) await pool.end().catch(() => undefined)
  })

  let seedGeneration = 0

  async function seedBatch(batchId: string): Promise<void> {
    seedGeneration += 1
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
      [batchId, seedGeneration],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL 2 HOUR))`,
      [batchId],
    )
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{ id: number; status: string; verdict_json: string | null; retry_count: number }>>(
      'SELECT id, status, verdict_json, retry_count FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  function buildVerifier(opts: {
    workerResponse: string
    events: { record: ReturnType<typeof vi.fn> }
    promptsSpy?: (markers: PostDeployPromptMarkers) => void
  }): PostDeployVerifier {
    const worker = {
      executeTask: async () => ({
        success: true,
        response: opts.workerResponse,
        attempts: 1,
        model: 'test-model',
        error: null,
      } satisfies WorkerResult),
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = {
      resolve: async (batchId: string, markers: PostDeployPromptMarkers): Promise<ResolvedPostDeployPrompt> => {
        opts.promptsSpy?.(markers)
        return { text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }
      },
    } as unknown as PostDeployVerifierLikePrompts
    const events = { record: opts.events.record } as unknown as TaskEventSink
    const notifier = { notify: async () => undefined } as unknown as MonitorHumanNotifier
    return new PostDeployVerifier(pool, worker, prompts, events, notifier)
  }

  type PostDeployVerifierLikePrompts = ConstructorParameters<typeof PostDeployVerifier>[2]

  async function eventCalls(events: { record: ReturnType<typeof vi.fn> }, evento: string) {
    return (events.record as ReturnType<typeof vi.fn>).mock.calls
      .filter((call: unknown[]) => call[1] === evento)
  }

  it('(a) efeitos só no lugar errado (convenção projeto_<id>) ⇒ veredito NUNCA CONSISTENTE', async () => {
    await seedBatch('sub6-wrong-place')
    // Resposta do monitor como no incidente 550: conferiu o lugar errado
    // (schema-convenção); o externo resolvido pelo cadastro não é citado.
    const response = [
      'Inspecionei a produção após o deploy.',
      '',
      'VEREDITO: CONSISTENTE',
      '',
      '## Findings',
      '',
      `A migration 0005_prestadores foi aplicada: a tabela \`prestadores\` existe em ${convDatabase} e o registry carregou.`,
      '::DONE::',
    ].join('\n')

    const events = { record: vi.fn(async () => undefined) }
    let alvosVisto = ''
    const verifier = buildVerifier({
      workerResponse: response,
      events,
      promptsSpy: markers => { alvosVisto = markers.alvos ?? '' },
    })

    await verifier.handle(createMessage('sub6-wrong-place'))

    // O prompt nomeou o destino correto (externo simulado), nunca a convenção.
    expect(alvosVisto).toContain(extDatabase)
    expect(alvosVisto).toContain('EXTERNO')
    expect(alvosVisto).not.toContain(SENHA_CIFRADA_FAKE)

    const row = await getVerification('sub6-wrong-place')
    expect(row).not.toBeNull()
    expect(row!.status).not.toBe('consistent')
    expect(row!.status).toBe('pending') // INCONCLUSIVO rebaixado → retry agendado
    const verdict = JSON.parse(row!.verdict_json!)
    expect(verdict.status).toBe('INCONCLUSIVO')
    expect(verdict.bloqueioAlvo.reasonCode).toBe('postdeploy_consistente_sem_prova_no_alvo')

    const bloqueios = await eventCalls(events, 'postdeploy_consistente_bloqueado_alvo')
    expect(bloqueios).toHaveLength(1)
    // record(scope, evento, origem, payload) → payload na 4ª posicao do mock call
    const payload = bloqueios[0]![3] as { motivos: string[]; alvos: Array<{ tipo: string }> }
    expect(payload.alvos[0]!.tipo).toBe('externo')
    expect(payload.motivos.join(' ')).toContain(extDatabase)
    // Nada de credencial no evento.
    expect(JSON.stringify(payload)).not.toContain(SENHA_CIFRADA_FAKE)
  })

  it('(b) efeitos no lugar certo (externo resolvido pelo cadastro) ⇒ CONSISTENTE legítimo', async () => {
    await seedBatch('sub6-right-place')
    // Cenário espelhado: o efeito existe e o monitor o confere NO destino
    // resolvido pelo cadastro (o externo simulado).
    const response = [
      'Auditei o alvo efetivo do projeto.',
      '',
      'VEREDITO: CONSISTENTE',
      '',
      '## Findings',
      '',
      `Tabela \`prestadores\` confirmada em \`${extDatabase}\`@${env.host}:${env.port} (alvo EXTERNO do cadastro); migration aplicada, colunas corretas.`,
      '::DONE::',
    ].join('\n')

    const events = { record: vi.fn(async () => undefined) }
    const verifier = buildVerifier({ workerResponse: response, events })
    await verifier.handle(createMessage('sub6-right-place'))

    const row = await getVerification('sub6-right-place')
    expect(row).not.toBeNull()
    expect(row!.status).toBe('consistent')
    const verdict = JSON.parse(row!.verdict_json!)
    expect(verdict.status).toBe('CONSISTENTE')
    expect(verdict.bloqueioAlvo).toBeUndefined()
    expect(await eventCalls(events, 'postdeploy_consistente')).toHaveLength(1)
    expect(await eventCalls(events, 'postdeploy_consistente_bloqueado_alvo')).toHaveLength(0)
  })

  it('(c) credencial na resposta do modelo nunca chega persistida (verdict_json/eventos)', async () => {
    await seedBatch('sub6-credential')
    const response = [
      'VEREDITO: INCONGRUENTE',
      '',
      '## Findings',
      '',
      '### Tarefa: task-001',
      `- Descrição: conexão falhou com password: "${SENHA_RESPOSTA_FAKE}" no host externo.`,
      `- Evidência: mysql://${USUARIO_FAKE}:${SENHA_URL_FAKE}@${env.host}:${env.port}/${extDatabase} → ER_ACCESS_DENIED_ERROR`,
      '- Severidade: high',
      '::DONE::',
    ].join('\n')

    const events = { record: vi.fn(async () => undefined) }
    const verifier = buildVerifier({ workerResponse: response, events })
    await verifier.handle(createMessage('sub6-credential'))

    const row = await getVerification('sub6-credential')
    expect(row).not.toBeNull()
    expect(row!.verdict_json).not.toContain(SENHA_RESPOSTA_FAKE)
    expect(row!.verdict_json).not.toContain(SENHA_URL_FAKE)
    expect(row!.verdict_json).toContain('***@')
    expect(JSON.stringify((events.record as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(SENHA_RESPOSTA_FAKE)
    expect(JSON.stringify((events.record as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(SENHA_URL_FAKE)
  })

  it('(d) cadastro incompleto ⇒ CONSISTENTE bloqueado com motivo visível (nunca fallback)', async () => {
    await seedBatch('sub6-incomplete')
    await pool.query('UPDATE projetos SET db_user = NULL, db_password_criptografado = NULL WHERE id = ?', [PLATAFORMA_ID])

    const response = [
      'VEREDITO: CONSISTENTE',
      '',
      `Tabela confirmada em ${extDatabase}.`,
      '::DONE::',
    ].join('\n')

    const events = { record: vi.fn(async () => undefined) }
    const verifier = buildVerifier({ workerResponse: response, events })
    await verifier.handle(createMessage('sub6-incomplete'))

    const row = await getVerification('sub6-incomplete')
    expect(row).not.toBeNull()
    expect(row!.status).not.toBe('consistent')
    const verdict = JSON.parse(row!.verdict_json!)
    expect(verdict.status).toBe('INCONCLUSIVO')
    expect(verdict.bloqueioAlvo.reasonCode).toBe('postdeploy_alvo_banco_incompleto')
    expect(await eventCalls(events, 'postdeploy_consistente_bloqueado_alvo')).toHaveLength(1)

    // Restaura o cadastro completo para não vazar estado para outros testes.
    await pool.query(
      'UPDATE projetos SET db_user = ?, db_password_criptografado = ? WHERE id = ?',
      [env.user, SENHA_CIFRADA_FAKE, PLATAFORMA_ID],
    )
  })

  it('(e) sem mapeamento plataforma_projeto_id ⇒ alvo nao-resolvido visível no prompt (legado preservado)', async () => {
    await seedBatch('sub6-unmapped')
    await pool.query('UPDATE projetos_captados SET plataforma_projeto_id = NULL WHERE id = 1')
    try {
      const response = [
        'VEREDITO: CONSISTENTE',
        '',
        `Efeitos conferidos em ${convDatabase}.`,
        '::DONE::',
      ].join('\n')
      const events = { record: vi.fn(async () => undefined) }
      let alvosVisto: string | undefined
      const verifier = buildVerifier({
        workerResponse: response,
        events,
        promptsSpy: markers => { alvosVisto = markers.alvos },
      })
      await verifier.handle(createMessage('sub6-unmapped'))

      expect(alvosVisto ?? '').toContain('alvo não resolvido')
      // Comportamento legado: sem alvo externo, o gate não impõe citação.
      const row = await getVerification('sub6-unmapped')
      expect(row!.status).toBe('consistent')
    } finally {
      await pool.query('UPDATE projetos_captados SET plataforma_projeto_id = ? WHERE id = 1', [PLATAFORMA_ID])
    }
  })
})
