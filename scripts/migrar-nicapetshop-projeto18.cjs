#!/usr/bin/env node
/**
 * Migração auditada NicaPetShop — roteador do plano macro
 * (tarefa roteador-macro-executor-projeto-20261215, subtarefa 4; incidente
 * NicaPetShop 2026-12-16 02:04-02:38 UTC, geracoes_projeto #12).
 *
 * O materializador do plano macro alocou as 10 macros + a tarefa de setup do
 * projeto captado nicapetshop (projetos_captados id=18) no projeto
 * biblioteca-global (id=1). Este script move as 10 macros
 * (`macro-nicapetshop-1..10`) para o projeto 18 e grava `origem_projeto_id=18`
 * nas 11 tarefas (macros + `setup-nicapetshop`); o setup PERMANECE no projeto
 * executor 1 (regra monorepo — decisão registrada na tarefa).
 *
 * Padrão dos scripts existentes (importar-legado-gerenteagentes.cjs /
 * migrate-postgres-to-mysql.cjs): credenciais EXCLUSIVAMENTE de
 * `scripts/.env` (ou env vars MYSQL_* — ver scripts/.env.example). O plano
 * vem do helper TypeScript compartilhado com os testes
 * (`projects/gerenteagentes/motor-v3/src/shared/nicaPetShopMigration.ts`).
 *
 * Uso:
 *   node scripts/migrar-nicapetshop-projeto18.cjs --dry-run
 *   node scripts/migrar-nicapetshop-projeto18.cjs --apply
 *
 *   --dry-run  (default) nenhuma escrita; lista as candidatas e o que seria gravado.
 *   --apply    executa a migração em UMA transação (guardas + UPDATEs + eventos).
 *
 * Guardas (abortam ANTES de qualquer escrita):
 *   - tarefa-alvo com linha em `motor_active_executions`;
 *   - subtarefa `running` de qualquer tarefa-alvo.
 *
 * Idempotência: a segunda aplicação não altera nada (0 linhas) — o UPDATE das
 * macros filtra `projeto_id = executor` e o do setup exige origem divergente.
 * `tarefa_chats`/`projeto_chats` das tarefas movidas são APENAS reportados
 * (nunca reapontados por este script).
 *
 * Saída: relatório antes/depois com contagens por projeto e uma linha por
 * tarefa (external_id, projeto antes→depois, origem antes→depois, evento).
 * Nenhum segredo aparece no script nem na saída (credenciais só de env).
 */

'use strict'

const fs = require('node:fs')
const path = require('node:path')
const mysql = require('mysql2/promise')

// O helper compartilhado é TypeScript; carregado via tsx (resolvido a partir
// do workspace do projeto). Sem tsx, o script falha com mensagem clara.
const HELPER_TS = path.join(
  __dirname,
  '..',
  'projects',
  'gerenteagentes',
  'motor-v3',
  'src',
  'shared',
  'nicaPetShopMigration.ts',
)
if (!fs.existsSync(HELPER_TS)) {
  console.error('❌ Helper compartilhado não encontrado: ' + HELPER_TS)
  process.exit(1)
}

const ENV_PATH = path.join(__dirname, '.env')

function carregarEnv() {
  const texto = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : ''
  const get = (k) => {
    const m = texto.match(new RegExp('^' + k + '=(.*)$', 'm'))
    return m ? m[1].trim() : undefined
  }
  return {
    host: process.env.MYSQL_HOST || get('MYSQL_HOST') || 'host.docker.internal',
    port: Number(process.env.MYSQL_PORT || get('MYSQL_PORT') || 3308),
    user: process.env.MYSQL_USER || get('MYSQL_USER') || 'biblioteca',
    password:
      process.env.MYSQL_PASSWORD !== undefined
        ? process.env.MYSQL_PASSWORD
        : get('MYSQL_PASSWORD') || '',
    database: process.env.MYSQL_DATABASE || get('MYSQL_DATABASE') || 'projeto_gerenteagentes',
  }
}

async function carregarHelper() {
  // Tenta tsx do workspace; fallback: falha clara (o gate do Motor instala o
  // ambiente antes dos gates — nunca improviso apontando para a base).
  const tsxCandidates = [
    path.join(__dirname, '..', 'node_modules', '.bin', 'tsx'),
    path.join(__dirname, '..', 'projects', 'gerenteagentes', 'motor-v3', 'node_modules', '.bin', 'tsx'),
  ]
  const tsx = tsxCandidates.find((p) => fs.existsSync(p))
  if (!tsx) {
    console.error('❌ tsx não encontrado no workspace (node_modules/.bin/tsx).')
    console.error('   Rode `npm ci`/instalação de ambiente antes de usar este script.')
    process.exit(1)
  }
  const { pathToFileURL } = await import('node:url')
  // tsx é um binário CLI; o helper é importado como módulo ESM via loader.
  const { register } = await import('tsx/esm')
  void register
  const mod = await import(pathToFileURL(HELPER_TS).href)
  return mod
}

async function main() {
  const args = process.argv.slice(2)
  const modo = args.includes('--apply') ? 'apply' : 'dry-run'
  if (args.some((a) => a !== '--dry-run' && a !== '--apply')) {
    console.error('❌ Argumentos desconhecidos: ' + args.filter((a) => a !== '--dry-run' && a !== '--apply').join(', '))
    console.error('   Uso: node scripts/migrar-nicapetshop-projeto18.cjs --dry-run|--apply')
    process.exit(2)
  }

  const env = carregarEnv()
  console.log(`[nicapetshop-migracao] modo=${modo} host=${env.host}:${env.port} database=${env.database}`)
  console.log('[nicapetshop-migracao] plano: macros macro-nicapetshop-1..10 projeto 1 → 18; setup-nicapetshop permanece no projeto 1 (origem 18).')

  const helper = await carregarHelper()
  const pool = mysql.createPool({
    host: env.host,
    port: env.port,
    user: env.user,
    password: env.password,
    database: env.database,
    charset: 'utf8mb4',
    connectionLimit: 4,
  })

  try {
    const opts = {
      projetoExecutorId: 1,
      projetoExecutorSlug: 'biblioteca-global',
      projetoOrigemId: 18,
      projetoOrigemSlug: 'nicapetshop',
      geracaoId: 12,
      projetoOrigemSlugParaExternalId: 'nicapetshop',
    }
    const rel = await helper.runNicaPetShopMigration({ pool }, opts, modo === 'dry-run')

    if (rel.abortado) {
      console.error('\n' + rel.motivoAborto)
      process.exitCode = 3
      return
    }

    console.log('\n=== Relatório ' + (modo === 'dry-run' ? '(dry-run — nenhuma escrita)' : '(apply)') + ' ===')
    console.log('Candidatas a mover (macro 1→18): ' + (rel.candidatas.length ? rel.candidatas.join(', ') : '(nenhuma — já migradas)'))
    console.log('Gravação de origem (setup permanece no projeto 1): ' + (rel.gravacaoOrigem.length ? rel.gravacaoOrigem.join(', ') : '(nenhuma — origem já gravada)'))
    console.log('Contagens por projeto ANTES: ' + JSON.stringify(rel.contagensAntes))
    console.log('Contagens por projeto DEPOIS: ' + JSON.stringify(rel.contagensDepois))
    for (const a of rel.alteradas) {
      console.log(
        `  - ${a.externalId}: projeto ${a.projetoAntes} → ${a.projetoDepois}, origem ${String(a.origemAntes)} → ${a.origemDepois}`,
      )
    }
    console.log('Chats (apenas reportados, não reapontados):')
    for (const c of rel.chats) {
      console.log(`  - ${c.tarefaExternalId}: tarefa_chats=${c.tarefaChats}, projeto_chats=${c.projetoChats}`)
    }
    console.log('Total de linhas alteradas: ' + rel.totalAlterado)
    if (modo === 'dry-run') {
      console.log('\n[dry-run] Nada foi escrito. Para aplicar: --apply')
    } else {
      console.log('\n[apply] Migração aplicada com sucesso (transação única).')
    }
  } finally {
    await pool.end().catch(() => undefined)
  }
}

main().catch((error) => {
  console.error('❌ Falha na migração NicaPetShop:', error && error.message ? error.message : String(error))
  process.exit(1)
})
