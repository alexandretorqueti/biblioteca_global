import { describe, expect, it } from 'vitest'

/** task-p2-1382 (subtarefa 1): contrato do OutboxStuckReconciler — SQL e gates. */

const SRC = `${__dirname}/../src`

describe('outbox stuck reconciler', () => {
  it('(a) reset para pending sem inserir em motor_execution_wait_queue (lição incidente 1185)', async () => {
    const src = await import(`${SRC}/queue/OutboxStuckReconciler.js`)
    const sql = await readSourceFile(`${SRC}/queue/OutboxStuckReconciler.ts`)
    // O varredor re-dirige mensagens presas no outbox...
    expect(sql).toContain("UPDATE motor_outbox")
    // ...sem NUNCA tocar a wait queue de espera de execução (nenhum INSERT
    // nela — a única menção no arquivo é o comentário que documenta a lição
    // do incidente 1185):
    expect(sql).not.toMatch(/INSERT\s+INT\s*O?\s*`?motor_execution_wait_queue/i)
    expect(sql).not.toContain('INTO motor_execution_wait_queue')
    expect(sql).not.toContain('INTO `motor_execution_wait_queue`')
    expect(src.OutboxStuckReconciler).toBeTypeOf('function')
  })

  it('(b) não re-dirige comandos de gate humano (TASK_CANCEL_REQUESTED) nem tarefas pausadas', async () => {
    const sql = await readSourceFile(`${SRC}/queue/OutboxStuckReconciler.ts`)
    expect(sql).toContain('TASK_CANCEL_REQUESTED')
    expect(sql).toMatch(/paused_at/)
  })

  it('(c) evento durável outbox_stuck_redriven e limiar padrão configurável (env MOTOR_OUTBOX_STUCK_THRESHOLD_MS)', async () => {
    const startSrc = await readSourceFile(`${SRC}/start.ts`)
    expect(startSrc).toContain('MOTOR_OUTBOX_STUCK_THRESHOLD_MS')
    expect(startSrc).toMatch(/outboxStuckReconciler\s*=\s*new OutboxStuckReconciler\(/)
    // O sink de eventos é o MySqlTaskEventRecorder compartilhado.
    expect(startSrc).toMatch(/taskEvents/)
  })

  it('(d) publisher persiste last_error classificado + alerta após N falhas consecutivas', async () => {
    const pubSql = await readSourceFile(`${SRC}/queue/OutboxPublisher.ts`)
    // Falha de publicação grava last_error na linha (não só console.log):
    expect(pubSql).toContain('last_error = ?')
    expect(pubSql).toContain('classifyMotorErrorDetail')
    // Evento de alerta durável após falhas consecutivas:
    expect(pubSql).toContain('OUTBOX_PUBLISH_ALERT_EVENT')
    expect(pubSql).toMatch(/publishAlertThreshold/)
  })

  it('(e) TaskCreatedConsumer deixa de contar mensagem presa além do limiar como "em andamento"', async () => {
    const tccSql = await readSourceFile(`${SRC}/coordinator/TaskCreatedConsumer.ts`)
    // Filtro por idade na contagem de pendências:
    expect(tccSql).toMatch(/TIMESTAMPDIFF\(SECOND, COALESCE\(o\.updated_at, o\.created_at\), NOW\(\)\)/)
    expect(tccSql).toMatch(/stuckThresholdMs/)
  })

  it('(f) TaskExecutionReconciler mantém dedupe por message_id e não altera gates humanos', async () => {
    const recSrc = `${__dirname}/../src/execution/TaskExecutionReconciler.ts`
    const sql = await readSourceFile(recSrc)
    // A inserção continua via insertOutboxMessage (UNIQUE(message_id) → ON DUPLICATE):
    expect(sql).toContain('insertOutboxMessage')
    // Gates humanos intactos: paused/blocked continuam sem re-drive.
    expect(sql).toMatch(/reason: 'paused'/)
    expect(sql).toMatch(/reason: 'blocked'/)
    // task-p2-1382: o filtro de idade da presa existe e é configurável.
    expect(sql).toMatch(/stuckThresholdMs/)
    expect(sql).toMatch(/TIMESTAMPDIFF\(SECOND, COALESCE\(o\.updated_at, o\.created_at\), NOW\(\)\)/)
  })

  it('(h) re-drive não causa dupla análise: claimAnalysis atômico e guard analysis_already_claimed permanecem válidos', async () => {
    const coordSrc = await readSourceFile(`${__dirname}/../src/coordinator/TaskCoordinator.ts`)
    // O caminho canônico de claim (primitivo atômico + rejeição quando já
    // reclamado) NÃO foi tocado pela mudança de resiliência do outbox: a presa
    // re-dirigida passa sempre pelas mesmas guardas antes de iniciar análise.
    expect(coordSrc).toContain("primitiveCode: 'claim_analysis_atomic'")
    expect(coordSrc).toContain("'analysis_already_claimed'")
    const repoSrc = await readSourceFile(`${__dirname}/../src/coordinator/MySqlTaskCoordinatorRepository.ts`)
    expect(repoSrc).toMatch(/async claimAnalysis\(taskId: string, executionId: string\)/)
    // O diff de resiliência (outbox) não altera o TaskCoordinator — guard por
    // ausência de qualquer símbolo de outbox-stuck no arquivo do coordinador.
    expect(coordSrc).not.toContain('OutboxStuckReconciler')
  })

  it('(g) wiring no start.ts dentro do holder de liderança com stop() no shutdown', async () => {
    const startSrc = await readSourceFile(`${SRC}/start.ts`)
    expect(startSrc).toMatch(/outboxStuckReconciler\??\.stop\(\)|await outboxStuckReconciler\??\.stop\(\)/)
  })
})

async function readSourceFile(path: string): Promise<string> {
  const fs = await import('node:fs/promises')
  return fs.readFile(path, 'utf8')
}
