// ST2 (tarefa catalogo-config-flags-revisao-1): auditoria LEITURA de motor_configuracoes.
// Uso: node scripts-probe/st2-audit-motor-configuracoes.mjs [--update] <sql-file|-> 
// Sem args: SELECT chave, valor, JSON_TYPE(valor), updated_at ORDER BY chave.
// Com --update e arquivo SQL/stdin '-': executa o script enviado (normalizacao).
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const mysql = require('mysql2/promise')

const envPath = '/data/workspace/docker/biblioteca-global/.env'
for (const line of readFileSync(envPath, 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim()
}

const pool = await mysql.createConnection({
  host: process.env.MYSQL_HOST,
  port: Number(process.env.MYSQL_PORT || 3308),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
})

try {
  await pool.query('SET NAMES utf8mb4')
  const [dbs] = await pool.query(
    "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME IN ('projeto_640','core')"
  )
  console.log('[db] schemas encontrados:', JSON.stringify(dbs.map((r) => r.SCHEMA_NAME)))

  for (const db of dbs.map((r) => r.SCHEMA_NAME)) {
    try {
      await pool.query(`USE \`${db}\``)
      const [rows] = await pool.query(
        'SELECT chave, CAST(valor AS CHAR) AS valor, JSON_TYPE(valor) AS tipo_json, updated_at FROM motor_configuracoes ORDER BY chave'
      )
      console.log(`\n=== ${db}: ${rows.length} linhas ===`)
      for (const r of rows) {
        console.log(`${r.chave}\t| json=${r.tipo_json}\t| valor=${r.valor}\t| updated=${String(r.updated_at ?? '')}`)
      }
    } catch (e) {
      console.log(`[skip ${db}]`, e.code || e.message)
    }
  }

  if (process.argv.includes('--update')) {
    const argIdx = process.argv.indexOf('--update') + 1
    const sqlArg = process.argv[argIdx] && !process.argv[argIdx].startsWith('--') ? process.argv[argIdx] : '-'
    let script = ''
    if (sqlArg === '-') script = readFileSync(0, 'utf8') // stdin
    else script = readFileSync(sqlArg, 'utf8')
    // mysql2/promise executa UMA declaração por query(): split em statements simples.
    const statements = script
      .split('\n')
      .filter((linha) => !linha.trimStart().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const stmt of statements) {
      if (/^\s*(SELECT|SHOW)/i.test(stmt)) continue // SELECT de verificação não é necessário aqui
      const [res] = await pool.query(stmt)
      console.log(`[update] ${stmt.slice(0, 60)}... affected=${res.affectedRows}`)
    }
    console.log('[update] todas as declarações executadas (autocommit; sem transação explícita).')
  } else {
    console.log('\n[modo leitura — nenhuma linha alterada. Use --update <arquivo|- para normalizar.]')
  }
} finally {
  await pool.end()
}
