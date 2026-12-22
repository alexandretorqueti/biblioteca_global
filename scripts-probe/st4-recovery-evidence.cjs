// Sonda somente-leitura: EVIDÊNCIA de recuperação da DLQ + alcance dos predicados
// novos sobre as linhas reais (subtarefa 4, cadastro-banco-projeto-canonical-1).
// Não escreve em lugar algum: só SELECTs + rabbitmqctl list_queues via ssh.
const mysql = require('mysql2/promise')
require('dotenv').config({ path: '/data/workspace/projects/codigofonte/biblioteca-global/.env' })

const STALE_MIN = 20 // timeoutMs default 900s → ceil(900/60000*60)... = ceil(15)+5 (staleRunningMinutes)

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

  // 1) Cada forma de linha promovida manualmente × cada predicate (avaliação live).
  await q('alcance_predicates', `
    SELECT pv.id, pv.batch_id, pv.status, pv.retry_count,
           (pv.verdict_json IS NULL) AS verdict_null,
           TIMESTAMPDIFF(MINUTE, pv.updated_at, NOW()) AS stale_min,
           TIMESTAMPDIFF(HOUR, db.finished_at, NOW()) AS hours_since_finish,
           (db.status='succeeded' AND db.finished_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)) AS in_janela_48h,
           ( pv.retry_count > 0 AND (pv.status='pending' OR (pv.status='running' AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))) ) AS casa_classica,
           ( pv.status IN ('pending','running') AND pv.verdict_json IS NULL AND pv.retry_count = 0
             AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
             AND NOT EXISTS (SELECT 1 FROM motor_active_executions mae
                              WHERE mae.phase='postdeploy_monitor' AND mae.expires_at > NOW()
                                AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id)+12) = CONCAT('postdeploy-', pv.batch_id, '-')) ) AS casa_orfao,
           ( pv.status='pending' AND pv.verdict_json IS NOT NULL AND pv.retry_count = 0
             AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
             AND NOT EXISTS (SELECT 1 FROM motor_active_executions mae
                              WHERE mae.phase='postdeploy_monitor' AND mae.expires_at > NOW()
                                AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id)+12) = CONCAT('postdeploy-', pv.batch_id, '-')) ) AS casa_promocao_manual,
           (SELECT COALESCE(NULLIF(t.external_id,''), CAST(t.id AS CHAR)) FROM deploy_requests dr
              JOIN tarefas t ON t.id = dr.tarefa_id WHERE dr.batch_id = pv.batch_id ORDER BY dr.id LIMIT 1) AS scan_task_id
      FROM motor_postdeploy_verifications pv
      LEFT JOIN deploy_batches db ON db.batch_id = pv.batch_id
     WHERE pv.id IN (485,488,494,552,555,559,563)
     ORDER BY pv.id`, [STALE_MIN, STALE_MIN, STALE_MIN])

  // 2) Arquivo da DLQ pós-deploy (digital invalid-message) + o que o reconciler faria.
  await q('dlq_archive_postdeploy_recente', `
    SELECT id, queue, family, message_type, message_id, task_id, decision, reason,
           death_count, requeue_count,
           JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.payload.batchId')) AS payload_batch_id,
           created_at
      FROM motor_dlq_archive
     WHERE family = 'postdeploy'
     ORDER BY id DESC LIMIT 12`)

  // 3) Verificações ainda pending/running que as mensagens presas representam
  //    (classificação do DlqReconciler com o REPARO: recoverable + repairTaskId).
  await q('dlq_mensagens_classificadas', `
    SELECT a.id AS archive_id,
           JSON_UNQUOTE(JSON_EXTRACT(a.payload_json,'$.taskId')) AS msg_task_id,
           JSON_UNQUOTE(JSON_EXTRACT(a.payload_json,'$.payload.batchId')) AS batch_id,
           pv.status AS verificacao_status,
           CASE WHEN pv.status IN ('pending','running') THEN 'recoverable_com_reparo_taskId'
                WHEN pv.status IS NULL THEN 'stale_arquivada'
                ELSE CONCAT('stale_terminal_', pv.status) END AS decisao_reconciler_novo,
           CASE WHEN pv.status IN ('pending','running')
                THEN JSON_UNQUOTE(JSON_EXTRACT(a.payload_json,'$.payload.batchId'))
                ELSE NULL END AS task_id_reparado
      FROM motor_dlq_archive a
      LEFT JOIN motor_postdeploy_verifications pv
        ON pv.batch_id = JSON_UNQUOTE(JSON_EXTRACT(a.payload_json,'$.payload.batchId'))
     WHERE a.family = 'postdeploy' AND a.payload_json LIKE '%invalid-message%'
     ORDER BY a.id DESC LIMIT 12`)

  await c.end()
  console.log('### FIM (somente-leitura; nenhuma escrita executada)')
}

main().catch(e => { console.error('ERRO sondagem', e.message); process.exit(1) })
