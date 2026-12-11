import mysql from 'mysql2/promise'
import { writeFileSync } from 'node:fs'
const pass = process.env.MOTOR_MYSQL_PASSWORD || process.env.MYSQL_PASSWORD || ''
const conn = await mysql.createConnection({
  host: process.env.MOTOR_MYSQL_HOST, port: Number(process.env.MOTOR_MYSQL_PORT || 3308),
  user: process.env.MOTOR_MYSQL_USER, password: pass,
})
const tables = ['motor_agent_sessions', 'motor_message_processing_state', 'tarefa_contextos_execucao', 'test_runs', 'test_failures']
const out = []
for (const t of tables) {
  try {
    const [rows] = await conn.query(`SHOW CREATE TABLE \`projeto_640\`.\`${t}\``)
    out.push(`-- ${t}\n${rows[0]['Create Table']};\n`)
    console.log('OK', t)
  } catch (e) {
    console.log('MISS', t, String(e.message).slice(0, 80))
  }
}
if (out.length === tables.length) {
  writeFileSync('/tmp/motor1272/ddl-extra.sql', out.join('\n'))
  console.log('WROTE /tmp/motor1272/ddl-extra.sql')
}
await conn.end()
