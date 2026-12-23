// ST2 tarefa catalogo-config-flags-revisao-1: verifica que GET /gerenteagentes/configuracoes reportaria valor REAL booleano.
import { readFileSync } from 'node:fs'
import mysql from 'mysql2/promise'
import { MOTOR_CONFIGURACOES, configuracaoPorChave } from '../projects/gerenteagentes/api/motor-configuracoes.catalog'

for (const line of readFileSync('/data/workspace/docker/biblioteca-global/.env', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim()
}

const pool = await mysql.createConnection({ host: process.env.MYSQL_HOST, port: +(process.env.MYSQL_PORT || 3308), user: process.env.MYSQL_USER, password: process.env.MYSQL_PASSWORD })
await pool.query('USE projeto_640')
const [rows] = await pool.query<Array<{ chave: string; valor: unknown }>>('SELECT chave, valor FROM motor_configuracoes')
const persisted = new Map(rows.map((r) => [r.chave, r.valor]))

let ok = true
for (const definition of MOTOR_CONFIGURACOES) {
  if (!definition.chave.startsWith('MOTOR_REVIEW_') && !definition.chave.startsWith('governed_failure_analysis')) continue
  const value = persisted.get(definition.chave)
  // Replicação exata de listarConfiguracoesMotor(): definition.validar(value) ? value : valorPadrao
  const resolvido = definition.validar(value) ? value : definition.valorPadrao
  console.log(`${definition.chave}: persistido=${JSON.stringify(value)} → GET reportaria ${JSON.stringify(resolvido)} (${typeof resolvido})`)
  if (['MOTOR_REVIEW_ENABLED', 'MOTOR_REVIEW_OUTCOMES_ENABLED'].includes(definition.chave)) {
    if (resolvido !== true || typeof resolvido !== 'boolean') { ok = false; console.error(`FALHA em ${definition.chave}`) }
  } else if (['MOTOR_REVIEW_SECOND_OPINION_ENABLED', 'MOTOR_REVIEW_REJECTION_ENABLED'].includes(definition.chave)) {
    if (resolvido !== false || typeof resolvido !== 'boolean') { ok = false; console.error(`FALHA em ${definition.chave}`) }
  } else if (value === undefined && resolvido !== definition.valorPadrao) {
    ok = false; console.error(`chave ausente deveria cair no default: ${definition.chave}`)
  }
}

// Garantias estruturais do escopo ST2.
const chavesCatalogadas = MOTOR_CONFIGURACOES.map((c) => c.chave)
for (const chave of ['governed_failure_analysis_terminal','governed_failure_analysis_model_fallback','governed_failure_analysis_invalid_reply']) {
  const def = configuracaoPorChave(chave)!
  if (!def) throw new Error(`faltando definição ${chave}`)
  if (!chavesCatalogadas.includes(def.chave)) throw new Error('inconsistência de catálogo')
}
await pool.end()
console.log(ok ? 'RESOLUCAO_GET_OK' : 'RESOLUCAO_GET_FALHOU')
process.exit(ok ? 0 : 1)
