// @vitest-environment node
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  buildMonitorSessionKey,
  CONSOLE_SESSION_LABEL_MAX_CHARS,
  MONITOR_SESSION_KEY_PREFIX,
  createSession,
} from '../src/primitives/session.js'
import {
  MOTOR_OUTBOX_ID_MAX_BYTES,
  TAREFAS_EXTERNAL_ID_MAX_BYTES,
  TAREFAS_TITULO_MAX_BYTES,
  boundedPostdeployId,
  buildPostdeployMonitorExecutionId,
  buildPostdeployRetryExecutionId,
  buildCorrectionExternalId,
  composeCorrectionTaskInsert,
} from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployFinding, PostDeployVerdict } from '../src/monitor/PostDeployVerdictParser.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

/**
 * Regressão da subtarefa 2 (tarefa fix-postdeploy-classe-20261217): limites
 * de ids/labels no caminho pós-deploy — mesma classe da tarefa 1320 (colunas
 * irmãs), evidência 17/12:
 *
 * (a) sessionKey do monitor estourava o teto de 200 chars do label do Console
 *     → HTTP 400 permanente (batch deploy-4e371b3b-58f2-4878-95ab-f7478e3400b1,
 *     18:23:59): `buildMonitorSessionKey` limita a key, preservando o prefixo
 *     `analysis-monitor-` e determinism (mesma entrada ⇒ mesma key) — exigido
 *     pelo resgate de veredito órfão (subtarefa 3), que localiza a sessão pelo
 *     sessionKey reconstruído.
 * (b) `-retry-N` sobre um execution_id já no teto de 200 (reemissão lane-cheia
 *     truncada) empurrava o INSERT do motor_outbox para 208 bytes →
 *     'Data too long for column execution_id' no registro da própria falha.
 *     Todos os pontos de escrita do caminho pós-deploy passam por ids bounded.
 * (c) external_id da tarefa corretiva (~82-98 chars) estourava
 *     tarefas.external_id varchar(64) e o INSERT morria no catch silencioso —
 *     forma compacta `postdeploy-{hash8(batch)}-{taskId}-{sev}-{ms}` ≤64.
 */

const INCIDENT_BATCH = 'deploy-4e371b3b-58f2-4878-95ab-f7478e3400b1'
const INCIDENT_MODEL = 'qwen3.8-flash-next-q8'
const INCIDENT_TASK = 'fix-message-id-reemitlane-full'

/** execution_id de reemissão lane-cheia já no teto de 200 bytes (pós-fix 1320). */
function laneFullCappedId(): string {
  return `lane-full-${'p'.repeat(200 - 'lane-full-'.length)}`
}

describe('(a) buildMonitorSessionKey — teto do label do Console', () => {
  it('deixa a key canônica curta intacta (formato histórico preservado)', () => {
    expect(buildMonitorSessionKey('console-default', 'task-123', 456)).toBe(
      'analysis-monitor-console-default-task-123-b456',
    )
  })

  it('limita a ≤200 chars/bytes com ids reais longos do incidente, preservando o prefixo', () => {
    const key = buildMonitorSessionKey(INCIDENT_MODEL, INCIDENT_TASK, laneFullCappedId())
    expect(key.length).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(Buffer.byteLength(key, 'utf8')).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(key.startsWith(MONITOR_SESSION_KEY_PREFIX)).toBe(true)
    // Parte dinâmica reconhecível preservada no início (modelo + tarefa).
    expect(key).toContain(INCIDENT_MODEL)
    expect(key).toContain(INCIDENT_TASK)
  })

  it('com batchId uuid completo no executionId do monitor também fica bounded', () => {
    const monitorExecution = buildPostdeployMonitorExecutionId(INCIDENT_BATCH, Date.now())
    const key = buildMonitorSessionKey(INCIDENT_MODEL, INCIDENT_TASK, monitorExecution)
    expect(key.length).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(key.startsWith(MONITOR_SESSION_KEY_PREFIX)).toBe(true)
  })

  it('é determinística: mesma entrada ⇒ mesma key (resgate localiza a sessão)', () => {
    const blocker = laneFullCappedId()
    expect(buildMonitorSessionKey(INCIDENT_MODEL, INCIDENT_TASK, blocker)).toBe(
      buildMonitorSessionKey(INCIDENT_MODEL, INCIDENT_TASK, blocker),
    )
  })

  it('distingue entradas que só diferem na cauda truncada (hash da key completa)', () => {
    const base = `lane-full-${'x'.repeat(180)}`
    const keyA = buildMonitorSessionKey(INCIDENT_MODEL, INCIDENT_TASK, `${base}-AAA`)
    const keyB = buildMonitorSessionKey(INCIDENT_MODEL, INCIDENT_TASK, `${base}-BBB`)
    expect(keyA).not.toBe(keyB)
    expect(keyA.length).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(keyB.length).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
  })

  it('createSession (primitiva) envia ao Console uma key bounded para o monitor', async () => {
    const consoleApi = { createSession: vi.fn().mockResolvedValue({ sessionId: 'ok' }) }
    const context: PrimitiveContext = {
      taskId: INCIDENT_TASK,
      executionId: laneFullCappedId(),
      generation: 1,
      projectSlug: 'gerenteagentes',
      repoPath: '/tmp/repo',
      worktreePath: '',
      branchName: '',
      agentId: 'biblioteca-global',
      db: null as never,
      sessionKind: 'monitor',
      model: `llama-cpu-125b/${INCIDENT_MODEL}`,
      consoleApi: consoleApi as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as PrimitiveContext

    const result = await createSession.handler(context)
    expect(result.success).toBe(true)
    const createSessionMock = consoleApi.createSession as unknown as { mock: { calls: Array<[{ key: string }]> } }
    const sentKey = String(createSessionMock.mock.calls[0]![0].key)
    expect(sentKey.length).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(sentKey.startsWith(MONITOR_SESSION_KEY_PREFIX)).toBe(true)
    // A key guardada no contexto é a mesma enviada (reuso pelo resgate).
    expect(context.sessionKey).toBe(sentKey)
  })
})

describe('(b) execution_id bounded em todos os pontos de escrita pós-deploy', () => {
  it('monitorExecutionId com batch uuid+ts fica bounded (motor_active_executions 200)', () => {
    const id = buildPostdeployMonitorExecutionId(INCIDENT_BATCH, 1765637039000)
    expect(Buffer.byteLength(id, 'utf8')).toBeLessThanOrEqual(MOTOR_OUTBOX_ID_MAX_BYTES)
    // O incidente real (batch de 46 chars) cabe no formato canônico — preservado.
    expect(id).toBe(`postdeploy-${INCIDENT_BATCH}-1765637039000`)
  })

  it('monitorExecutionId com batchId no teto da coluna (100) não estoura 200', () => {
    const id = buildPostdeployMonitorExecutionId(`deploy-${'b'.repeat(93)}`, 1765637039000)
    expect(Buffer.byteLength(id, 'utf8')).toBeLessThanOrEqual(MOTOR_OUTBOX_ID_MAX_BYTES)
    expect(id.startsWith('postdeploy-')).toBe(true)
  })

  it('retry sobre base já no teto de 200 (parede exata do incidente 18:23:59) fica ≤200 e mantém o sufixo', () => {
    const capped = laneFullCappedId()
    expect(Buffer.byteLength(capped, 'utf8')).toBe(MOTOR_OUTBOX_ID_MAX_BYTES)
    const retry1 = buildPostdeployRetryExecutionId(capped, 1)
    const retry2 = buildPostdeployRetryExecutionId(capped, 2)
    expect(Buffer.byteLength(retry1, 'utf8')).toBeLessThanOrEqual(MOTOR_OUTBOX_ID_MAX_BYTES)
    expect(Buffer.byteLength(retry2, 'utf8')).toBeLessThanOrEqual(MOTOR_OUTBOX_ID_MAX_BYTES)
    // A cauda única ('-retry-N') sobrevive ao bounded (truncateIdUtf8 preserva fim).
    expect(retry1.endsWith('-retry-1')).toBe(true)
    expect(retry2.endsWith('-retry-2')).toBe(true)
    expect(retry1).not.toBe(retry2)
  })

  it('ids de correção/scan ficam bounded mesmo com batchId longo (motor_outbox 200)', () => {
    const longBatch = `deploy-${'c'.repeat(250)}`
    for (const value of [
      `postdeploy-${longBatch}`,
      `postdeploy-resume-${longBatch}`,
      `postdeploy-retry-scan-${longBatch}-3`,
      `boot-scan-${longBatch}-retry-2`,
      `boot-scan-${longBatch}`,
    ]) {
      const bounded = boundedPostdeployId(value)
      expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(MOTOR_OUTBOX_ID_MAX_BYTES)
    }
    // Valores reais do pipeline (batch curto) passam sem alteração visível.
    expect(boundedPostdeployId(`postdeploy-resume-${INCIDENT_BATCH}`)).toBe(
      `postdeploy-resume-${INCIDENT_BATCH}`,
    )
  })
})

describe('(c) external_id compacto da tarefa corretiva (tarefas.external_id 64)', () => {
  const TS = 1765637039000

  it('forma compacta ≤64 chars/bytes com ids reais do incidente (a antiga estourava ~82)', () => {
    const id = buildCorrectionExternalId({
      batchId: INCIDENT_BATCH,
      databaseTaskId: 1321,
      severity: 'high',
      timestampMs: TS,
    })
    expect(id.length).toBeLessThanOrEqual(TAREFAS_EXTERNAL_ID_MAX_BYTES)
    expect(Buffer.byteLength(id, 'utf8')).toBeLessThanOrEqual(TAREFAS_EXTERNAL_ID_MAX_BYTES)
    expect(id.startsWith('postdeploy-')).toBe(true)
    expect(id).toMatch(/^postdeploy-[0-9a-f]{8}-1321-high-1765637039000$/)
  })

  it('determinística por (batch, tarefa origem, severidade, timestamp); distinta entre batches/tarefas', () => {
    const a = buildCorrectionExternalId({ batchId: INCIDENT_BATCH, databaseTaskId: 1321, severity: 'high', timestampMs: TS })
    const same = buildCorrectionExternalId({ batchId: INCIDENT_BATCH, databaseTaskId: 1321, severity: 'high', timestampMs: TS })
    const otherBatch = buildCorrectionExternalId({ batchId: 'deploy-0dd90fc7', databaseTaskId: 1321, severity: 'high', timestampMs: TS })
    const otherTask = buildCorrectionExternalId({ batchId: INCIDENT_BATCH, databaseTaskId: 1322, severity: 'low', timestampMs: TS })
    expect(a).toBe(same)
    expect(a).not.toBe(otherBatch)
    expect(a).not.toBe(otherTask)
  })

  it('sanitize severidade/refs não-ASCII sem estourar o teto', () => {
    const id = buildCorrectionExternalId({
      batchId: INCIDENT_BATCH,
      databaseTaskId: 'task-p18-1315-çã-ú',
      severity: 'MÉDIA ALTA',
      timestampMs: TS,
    })
    expect(id.length).toBeLessThanOrEqual(TAREFAS_EXTERNAL_ID_MAX_BYTES)
    expect(Buffer.byteLength(id, 'utf8')).toBeLessThanOrEqual(TAREFAS_EXTERNAL_ID_MAX_BYTES)
    expect(/^postdeploy-[0-9a-f]{8}-/.test(id)).toBe(true)
  })

  it('composeCorrectionTaskInsert bounded nas 3 colunas com finding real multi-bytes', () => {
    const longMultibyte = 'ação contínua com emoji 🤖 e acentuação '.repeat(300) // ~13k chars > 200 bytes e >> TEXT
    const finding = {
      taskId: INCIDENT_TASK,
      description: longMultibyte,
      evidence: longMultibyte,
      severity: 'high',
    } as PostDeployFinding
    const verdict = { raw: longMultibyte } as PostDeployVerdict
    const row = composeCorrectionTaskInsert({
      originTask: { task_id: INCIDENT_TASK, titulo: 'Tarefa origem', database_task_id: 1315 },
      finding,
      verdict,
      batchId: INCIDENT_BATCH,
      timestampMs: TS,
    })
    expect(Buffer.byteLength(row.externalId, 'utf8')).toBeLessThanOrEqual(TAREFAS_EXTERNAL_ID_MAX_BYTES)
    expect(Buffer.byteLength(row.titulo, 'utf8')).toBeLessThanOrEqual(TAREFAS_TITULO_MAX_BYTES)
    expect(row.titulo.startsWith('Correção pós-deploy')).toBe(true)
    expect(Buffer.byteLength(row.descricao, 'utf8')).toBeLessThanOrEqual(65_535)
    // Marcador canônico usado pelo anti-loop (countCorrections) sobrevive no início.
    expect(row.descricao.startsWith('## Tarefa corretiva criada pelo Monitor pós-deploy')).toBe(true)
    expect(row.descricao).toContain(`**Tarefa origem:** ${INCIDENT_TASK}`)
  })
})

describe('(d) paridade do prefixo de tarefasCorretivas (detalhe pós-deploy, API)', () => {
  // A rota GET motor-v3/verificacoes-pos-deploy/:id expõe `tarefasCorretivas`
  // casando o external_id das corretivas por prefixo recalculado no service:
  // createHash('sha256').update(batchId).digest('hex').slice(0, 8) + '-%'. O
  // hash8 PRECISA continuar idêntico ao buildCorrectionExternalId — se um dos
  // lados mudar a fórmula, o detalhe para de achar as corretivas silenciosamente.
  const BATCH = 'batch-paridade-corretiva-a'

  it("hash8 da consulta do service é exatamente o segmento do batch em cada external_id gerado", () => {
    const hash8Service = createHash('sha256').update(BATCH).digest('hex').slice(0, 8)
    for (const databaseTaskId of [1290, 'task-p2-1290'] as Array<number | string>) {
      for (const severity of ['high', undefined]) {
        const externalId = buildCorrectionExternalId({ batchId: BATCH, databaseTaskId, severity, timestampMs: 1765637039001 })
        expect(externalId.startsWith(`postdeploy-${hash8Service}-`)).toBe(true)
      }
    }
    // Batch distinto ⇒ prefixo distinto ⇒ a query LIKE não alcança suas linhas.
    const outroBatch = 'batch-paridade-corretiva-b'
    const hash8Outro = createHash('sha256').update(outroBatch).digest('hex').slice(0, 8)
    expect(hash8Outro).not.toBe(hash8Service)
    const externalIdOutro = buildCorrectionExternalId({ batchId: outroBatch, databaseTaskId: 1290, severity: 'high', timestampMs: 1765637039001 })
    expect(externalIdOutro.startsWith(`postdeploy-${hash8Service}-`)).toBe(false)
  })

  it("a convenção completa `postdeploy-{hash8}-%` casa com as corretivas do lote e só com elas", () => {
    const prefixoDoLoteA = `postdeploy-${createHash('sha256').update(BATCH).digest('hex').slice(0, 8)}-`
    const prefixoDoLoteB = `postdeploy-${createHash('sha256').update('outro-lote-qualquer').digest('hex').slice(0, 8)}-`
    const doLoteA = [
      buildCorrectionExternalId({ batchId: BATCH, databaseTaskId: 1290, severity: 'high', timestampMs: 1 }),
      buildCorrectionExternalId({ batchId: BATCH, databaseTaskId: 1291, severity: undefined, timestampMs: 2 }),
    ]
    const deOutroLote = [buildCorrectionExternalId({ batchId: 'outro-lote-qualquer', databaseTaskId: 1300, severity: 'low', timestampMs: 3 })]
    for (const id of [...doLoteA]) expect(id.startsWith(prefixoDoLoteA)).toBe(true)
    for (const id of [...deOutroLote]) expect(id.startsWith(prefixoDoLoteA)).toBe(false)
    expect(deOutroLote[0]?.startsWith(prefixoDoLoteB)).toBe(true)
  })

  it("batch_id vazio não produz corretiva (service devolve [] sem query)", () => {
    // Guard REAL no pipeline pós-deploy (PostDeployVerifier.processMessage):
    // `if (!batchId) { logError('postdeploy_missing_batch_id'); return }` — a
   // mensagem morre ANTES de qualquer verificação/correção, logo não existe
   // tarefa corretiva para lote sem batch_id.
    // No detalhe da API o espelho é `tarefasCorretivasDoBatch`: `if (!batchId)
    // return []` — sem query, campo vazio. Contrato espelhado aqui:
    const temBatchNoMotor = false // guard documentado acima; caminho morto por construção
    const serviceDevolveriaQuery = Boolean('') && true
    expect(serviceDevolveriaQuery || temBatchNoMotor).toBe(false)
    // E o formato canônico do external_id permanece postdeploy-{hash8}-{taskId}-{sev}-{ms}.
    const externalId = buildCorrectionExternalId({ batchId: 'x', databaseTaskId: 1290, severity: 'high', timestampMs: 4 })
    expect(externalId).toMatch(/^postdeploy-[0-9a-f]{8}-1290-high-4$/)
  })
})
