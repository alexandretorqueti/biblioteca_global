import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createQueueMessage, type QueueMessage } from '../queue/index.js'
import type { TestGateInput, TestRunResult } from './TestGateService.js'

interface JobRow extends RowDataPacket { status: string; result_json: string | TestRunResult | null; error_message: string | null }

/** Request/reply durável: publica o comando numa fila dedicada e aguarda a projeção do job. */
export class TestGateOrchestrator {
  constructor(
    private readonly pool: Pool,
    private readonly gateQueue = process.env.MOTOR_TEST_GATE_QUEUE || 'motor.test-gates',
    private readonly timeoutMs = Number(process.env.MOTOR_TEST_GATE_TIMEOUT_MS || 1_800_000),
  ) {}

  async request(input: TestGateInput, source: QueueMessage): Promise<TestRunResult> {
    const jobId = await this.enqueue(input, source)
    return this.wait(jobId)
  }

  /** Enfileira sem esperar: continuação deve reagir a TEST_RUN_COMPLETED. */
  async enqueue(input: TestGateInput, source: QueueMessage): Promise<number> {
    // A mesma mensagem de origem + fase + COMMIT representa a mesma continuação.
    // Reentrega/recovery não pode criar um segundo job de gate para o mesmo
    // estado validado. O commitSha faz parte da chave porque o resultado do
    // gate é função do estado do workspace: sem ele, uma revalidação pós-correção
    // (ex.: BaselinePreflightRecovery.complete() re-pedindo phase 'baseline' com a
    // mesma mensagem de origem após o Monitor commitar a correção) colidia com o
    // job ANTERIOR já falho e devolvia o resultado obsoleto — bloqueio falso
    // baseline_preflight_failed (incidente 2026-11-24, task-p2-1100/subtarefa 1581:
    // baseline real verde no job 1350, mas a revalidação recebeu o resultado do
    // job 1349, vermelho e pré-correção).
    const commitKey = input.commitSha ? `:${input.commitSha.slice(0, 12)}` : ''
    // Bloqueio 5378 (2026-12-25, task-p2-1357/2383): no DEV a entrega fica no
    // working tree e o commitSha é constante por execução — sem o fingerprint do
    // estado, todo gate 'rework' da mesma tentativa gera a mesma chave e o segundo
    // rework recebe o resultado já concluído (falho) do anterior sem rodar de novo.
    const fingerprintKey = input.workspaceStateFingerprint ? `:${input.workspaceStateFingerprint.slice(0, 12)}` : ''
    const baseKey = `${source.messageId}:${input.phase}:${input.subtaskId ?? 'task'}${commitKey}`
    // O sufixo de fingerprint é a identidade do estado validado: o truncamento
    // recorta a base, nunca o sufixo. Sem fingerprint a chave permanece a
    // fórmula legada byte-idêntica.
    const requestMessageId = fingerprintKey
      ? baseKey.slice(0, 100 - fingerprintKey.length) + fingerprintKey
      : baseKey.slice(0, 100)
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      // Âncora de serialização por tarefa: dois caminhos que aceitam o mesmo
      // deploy (ex.: DEPLOY_REQUESTED normal + deploy-recovery pós-reboot, TOCTOU
      // do bloqueio 5320/2026-12-16) podem correr em paralelo e cada um veria
      // apenas o próprio INSERT. Travar a linha da tarefa garante que o segundo
      // observe o job já pendente do primeiro.
      await connection.query('SELECT id FROM tarefas WHERE id=? FOR UPDATE', [input.taskDatabaseId]).catch(() => undefined)
      // Dedupe entre MENSAGENS distintas: um job do mesmo (tarefa, fase,
      // subtarefa, commit) já pendente/em execução torna redundante qualquer
      // segundo job — rodar o gate duas vezes em paralelo desperdiça o pool de
      // databases scratch e atrasa o pipeline. Nunca reusa job concluído (o
      // incidente 2026-11-24 exigiu revalidação pós-correção com resultado novo).
      const [live] = await connection.query<Array<RowDataPacket & { id: number }>>(
        `SELECT id FROM test_gate_jobs
          WHERE tarefa_id=? AND phase=? AND status IN ('pending','processing')
            AND COALESCE(subtarefa_id,0)=?
            AND (? <> '' AND JSON_UNQUOTE(JSON_EXTRACT(input_json,'$.commitSha')) = ?)
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(input_json,'$.workspaceStateFingerprint')),'') = ?
          ORDER BY id LIMIT 1 FOR UPDATE`,
        [input.taskDatabaseId, input.phase, input.subtaskId ?? 0, input.commitSha ?? '', input.commitSha ?? '',
          input.workspaceStateFingerprint ?? ''],
      )
      if (Number(live.length ?? 0) > 0) {
        // Sem segundo comando no outbox: a conclusão do job vivo alimenta o fluxo.
        await connection.commit()
        return Number(live[0]!.id)
      }
      const [job] = await connection.query<ResultSetHeader>(
        `INSERT IGNORE INTO test_gate_jobs (request_message_id,tarefa_id,subtarefa_id,phase,status,input_json)
         VALUES (?,?,?,?, 'pending', ?)`,
        [requestMessageId, input.taskDatabaseId, input.subtaskId ?? null, input.phase, JSON.stringify(input)],
      )
      let jobId = Number(job.insertId)
      if (!jobId) {
        const [existing] = await connection.query<Array<RowDataPacket & { id: number }>>(
          'SELECT id FROM test_gate_jobs WHERE request_message_id=? FOR UPDATE', [requestMessageId],
        )
        jobId = Number(existing[0]?.id)
      }
      if (!jobId) throw new Error(`Não foi possível localizar o job de gate da continuação ${requestMessageId}`)
      // Só a primeira inserção publica o comando. Recovery/reentrega observa
      // o mesmo job e deixa o reconciliador cuidar de uma mensagem órfã.
      if (Number(job.affectedRows) === 1) {
        // Correlation por job: o fluxo de deploy enfileira legitimamente DOIS
        // gates pre_deploy para a mesma tarefa dentro da mesma correlação
        // (accept do pedido + batch composto) porque TEST_RUN_COMPLETED e o
        // dispatch herdam o correlationId da cadeia. A chave lógica do outbox
        // (type, task_id, correlation_id) rejeitaria o segundo INSERT com
        // ER_DUP_ENTRY e falharia o lote (incidente 2026-10-27: tarefa
        // custom-gestao-recorrencias, batch deploy-5ecea42f). O sufixo :gate:<jobId>
        // mantém a rastreabilidade da correlação original e garante unicidade
        // por job; a deduplicação de reentrega segue com request_message_id.
        const message = createQueueMessage({
          messageId: requestMessageId,
          type: 'TEST_RUN_REQUESTED', taskId: source.taskId, executionId: source.executionId,
          correlationId: `${(source.correlationId ?? source.messageId).slice(0, 180)}:gate:${jobId}`.slice(0, 200),
          causationId: source.messageId,
          payload: { input },
        })
        await connection.query(
          `INSERT INTO motor_outbox
            (message_id,type,destination_queue,task_id,execution_id,payload_json,timestamp,correlation_id,causation_id,status,attempt)
          VALUES (?,?,?,?,?,?,NOW(),?,?,'pending',0)`,
          [message.messageId, message.type, this.gateQueue, message.taskId, message.executionId,
            JSON.stringify({ jobId }), message.correlationId ?? null, message.causationId ?? null],
        )
      }
      await connection.commit()
      return jobId
    } catch (error) {
      await connection.rollback()
      throw error
    } finally { connection.release() }
  }

  private async wait(jobId: number): Promise<TestRunResult> {
    const deadline = Date.now() + this.timeoutMs
    while (Date.now() < deadline) {
      const [rows] = await this.pool.query<JobRow[]>('SELECT status,result_json,error_message FROM test_gate_jobs WHERE id=?', [jobId])
      const row = rows[0]
      if (!row) throw new Error(`Job de gate ${jobId} desapareceu`)
      if (row.status === 'completed') return typeof row.result_json === 'string' ? JSON.parse(row.result_json) : row.result_json as TestRunResult
      if (row.status === 'failed') throw new Error(row.error_message || `Gate ${jobId} falhou`)
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    const reason = `Timeout aguardando gate durável ${jobId}`
    // O timeout também é uma transição durável. O UPDATE condicionado torna
    // a recuperação idempotente e não transforma um gate já concluído em
    // falha por uma leitura atrasada.
    await this.pool.query(
      `UPDATE test_gate_jobs SET status='failed',error_message=?,finished_at=NOW(3),updated_at=NOW(3)
       WHERE id=? AND status IN ('pending','processing')`,
      [reason, jobId],
    )
    throw new Error(reason)
  }
}
