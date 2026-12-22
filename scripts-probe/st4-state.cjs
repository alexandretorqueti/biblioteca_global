// Sonda somente-leitura: estado das verificações pós-deploy + DLQ + subtarefas 1335 (subtarefa 4)
const mysql = require('mysql2/promise')
require('dotenv').config({ path: '/data/workspace/projects/codigofonte/biblioteca-global/.env' })

async function main() {
  const c = await mysql.createConnection({
    host: process.env.MYSQL_HOST,
    port: Number(process.env.MYSQL_PORT || 3306),
    user: 'root',
    password: process.env.MYSQL_ROOT_PASSWORD,
    database: process.env.MOTOR_MYSQL_DATABASE || 'projeto_640',
  })
  const q = async (label, sql, params = []) => {
    const [rows] = await c.query(sql, params)
    console.log('### ' + label)
    console.log(JSON.stringify(rows, null, 0))
  }
  await q('verificacoes_pendentes', `
    SELECT pv.id, pv.batch_id, pv.status, pv.retry_count,
           (pv.verdict_json IS NULL) AS verdict_null,
           JSON_UNQUOTE(JSON_EXTRACT(pv.verdict_json,'$.status')) AS verdict_status,
           pv.monitor_session_key, pv.created_at, pv.updated_at,
           db.finished_at, TIMESTAMPDIFF(HOUR, db.finished_at, NOW()) AS hours_since_finish
      FROM motor_postdeploy_verifications pv
      LEFT JOIN deploy_batches db ON db.batch_id = pv.batch_id
     WHERE pv.id IN (550,552,485,488,494,555,559,563)
     ORDER BY pv.id`)
  await q('linhas_pending_running_janela_fora', `
    SELECT pv.id, pv.batch_id, pv.status, pv.retry_count, (pv.verdict_json IS NULL) AS verdict_null,
           pv.updated_at, db.finished_at, TIMESTAMPDIFF(HOUR, db.finished_at, NOW()) AS hours_since_finish
      FROM motor_postdeploy_verifications pv
      LEFT JOIN deploy_batches db ON db.batch_id = pv.batch_id
     WHERE pv.status IN ('pending','running')
     ORDER BY pv.id DESC
     LIMIT 30`)
  await q('dlq_archive_postdeploy_recente', `
    SELECT id, queue, family, message_type, message_id, decision, reason, death_count, requeue_count, created_at
      FROM motor_dlq_archive
     WHERE family = 'postdeploy'
     ORDER BY id DESC
     LIMIT 25`)
  await q('subtarefas_1335', `
    SELECT s.id, s.tarefa_id, s.ordem, s.titulo, s.status, s.completion_kind
      FROM subtarefas s
      JOIN tarefas t ON t.id = s.tarefa_id
     WHERE t.id = 1335 OR t.external_id LIKE '%1335%'
     ORDER BY s.ordem`)
  await q('outbox_postdeploy_recente', `
    SELECT id, type, destination_queue, status, LEFT(payload_json, 200) AS payload, created_at
      FROM motor_outbox
     WHERE destination_queue = 'motor.postdeploy'
     ORDER BY id DESC
     LIMIT 15`)
  await q('operations_log_postdeploy_hoje', `
    SELECT id, batch_id, phase, outcome, created_at, LEFT(details_json, 160) AS details
      FROM motor_operation_log
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL 6 HOUR) AND (batch_id IS NOT NULL OR phase LIKE 'postdeploy%')
     ORDER BY id DESC
     LIMIT 25`)
  await c.end()
}
main().catch(e => { console.error('ERR', e.message); process.exit(1) })
