#!/usr/bin/env node
/* eslint-disable no-undef, @typescript-eslint/no-require-imports */
// ^ O eslint.config.ts raiz não declara globals de node (config plano) e este
// script CJS roda direto no node. `no-undef`/`no-require-imports` já eram
// violados pelo arquivo original (dívida pré-existente de lint dos .js do
// projeto); o cabeçalho congela a dívida em zero em vez de aumentá-la.
/**
 * Aplica a migration 0004_legado_mirror.sql no banco REAL do projeto
 * `sistema-adm-global`, resolvido pelo cadastro canônico em `core.projetos.db_*`
 * (mesmas regras da ProjectDbFactory — apps/api/src/modules/crud/project-db.factory.ts,
 * tarefa cadastro-banco-projeto-canonical-1, 2026-12-22).
 *
 * Os hardcodes antigos de database ('projeto_' + id fixo) e os defaults de
 * host/porta morreram: aplicar em `projeto_<id>` quando existe cadastro externo
 * é exatamente o bug que quebrou a tela de prestadores (migration no lugar
 * errado + verificação falso-consistente).
 *
 * Uso:
 *   node apply-migration.js [--slug <projeto>]   # default: sistema-adm-global
 *
 * Variáveis de ambiente OBRIGATÓRIAS (sem default de ambiente):
 *   MYSQL_HOST, MYSQL_PORT, MYSQL_ROOT_PASSWORD  — acesso ao MySQL do core
 *                                                  (leitura do cadastro)
 *   MYSQL_DATABASE                               — nome do schema core (opcional, default 'core')
 *   DB_CREDENTIALS_ENCRYPTION_KEY                  — exigida quando há cadastro externo
 *                                                  (AES-256-GCM, hex-64 ou base64; mesmo
 *                                                  formato de apps/api/src/common/crypto/generic.ts)
 *
 * Resolução do alvo (regras do resolutor canônico):
 *   - Nenhum campo db_* cadastrado  → convenção gerenciada `projeto_<id>` no MySQL do env.
 *   - Cadastro completo (externo)   → host/porta/database/user do cadastro + senha decifrada.
 *   - Cadastro parcial / indescifrável → ERRO VISÍVEL (exit 1). Nunca fallback silencioso.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

const SLUG_PADRAO = 'sistema-adm-global';
const CAMPOS_CADASTRO = ['dbHost', 'dbPort', 'dbDatabase', 'dbUser', 'dbPasswordCriptografado'];

function preenchido(valor) {
  return valor !== null && valor !== undefined && String(valor).trim() !== '';
}

/**
 * Convenção gerenciada — ponto ÚNICO deste script que materializa `projeto_<id>`
 * (espelho de ProjectDbResolution.databasePorConvencao do motor). Chamada
 * SOMENTE na ramificação 'sem-cadastro' — com cadastro em core.projetos.db_*
 * a convenção é PROIBIDA (regra da ProjectDbFactory).
 */
function databasePorConvencao(projetoId) {
  return `projeto_${projetoId}`;
}

/**
 * Mesma cifra/formato de apps/api/src/common/crypto/generic.ts (AES-256-GCM,
 * `iv:tag:ciphertext` em base64). Mantida aqui porque este script roda
 * standalone (sem o build da API); qualquer mudança no formato canônico exige
 * mudança espelhada aqui — a classificação de cadastro vem de
 * core.projetos.db_* (fonte única).
 */
function decryptDbPassword(encrypted) {
  const keyEnvName = 'DB_CREDENTIALS_ENCRYPTION_KEY';
  const configured = process.env[keyEnvName];
  if (!configured) throw new Error(`Variável de ambiente ausente: ${keyEnvName}`);
  const key = /^[0-9a-f]{64}$/i.test(configured) ? Buffer.from(configured, 'hex') : Buffer.from(configured, 'base64');
  if (key.length !== 32) throw new Error(`${keyEnvName} deve representar exatamente 32 bytes`);
  const parts = String(encrypted).split(':');
  if (parts.length !== 3) throw new Error('Valor criptografado possui formato inválido');
  const iv = Buffer.from(parts[0] ?? '', 'base64');
  const authTag = Buffer.from(parts[1] ?? '', 'base64');
  const ciphertext = Buffer.from(parts[2] ?? '', 'base64');
  if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Valor criptografado possui formato inválido');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Classifica o cadastro `core.projetos.db_*` (regras da ProjectDbFactory):
 * 'sem-cadastro' | 'incompleto' (com camposAusentes) | 'externo' (com conexao).
 */
function classificarCadastro(row) {
  const config = {
    dbHost: row.db_host ?? null,
    dbPort: row.db_port ?? null,
    dbDatabase: row.db_database ?? null,
    dbUser: row.db_user ?? null,
    dbPasswordCriptografado: row.db_password_criptografado ?? null,
  };
  if (!CAMPOS_CADASTRO.some((campo) => preenchido(config[campo]))) {
    return { tipo: 'sem-cadastro' };
  }
  const camposAusentes = CAMPOS_CADASTRO.filter((campo) => !preenchido(config[campo]));
  if (camposAusentes.length > 0) return { tipo: 'incompleto', camposAusentes };
  return {
    tipo: 'externo',
    conexao: {
      host: String(config.dbHost),
      port: Number(config.dbPort),
      user: String(config.dbUser),
      password: decryptDbPassword(String(config.dbPasswordCriptografado)),
      database: String(config.dbDatabase),
    },
  };
}

function resolverSlug(argv) {
  const flagIndex = argv.indexOf('--slug');
  if (flagIndex >= 0 && argv[flagIndex + 1]) return argv[flagIndex + 1];
  return process.env.PROJETO_SLUG || SLUG_PADRAO;
}

async function applyMigration() {
  const host = process.env.MYSQL_HOST;
  const port = process.env.MYSQL_PORT;
  const password = process.env.MYSQL_ROOT_PASSWORD;
  const coreDatabase = process.env.MYSQL_DATABASE || 'core';
  const slug = resolverSlug(process.argv.slice(2));

  if (!host || !port || !password) {
    console.error('ERRO: MYSQL_HOST, MYSQL_PORT e MYSQL_ROOT_PASSWORD são obrigatórios (sem default de ambiente).');
    console.error('O banco alvo é resolvido do cadastro em core.projetos.db_* — não existe mais fallback de database.');
    process.exit(1);
  }

  const core = await mysql.createConnection({ host, port: Number(port), user: 'root', password, database: coreDatabase });
  let alvo;
  let projetoId;
  try {
    const [rows] = await core.query(
      `SELECT id, db_host, db_port, db_database, db_user, db_password_criptografado
         FROM projetos WHERE slug = ? AND ativo = 1 LIMIT 1`,
      [slug],
    );
    if (rows.length === 0) {
      console.error(`ERRO [projeto-nao-encontrado]: não há projeto ativo com slug '${slug}' em ${coreDatabase}.projetos.`);
      process.exit(1);
    }
    projetoId = Number(rows[0].id);
    if (!Number.isInteger(projetoId) || projetoId <= 0) {
      console.error(`ERRO [projeto-invalido]: id inválido (${rows[0].id}) para o slug '${slug}'.`);
      process.exit(1);
    }
    const classificacao = classificarCadastro(rows[0]);
    if (classificacao.tipo === 'incompleto') {
      console.error(
        `ERRO [cadastro-db-incompleto]: o cadastro de banco do projeto ${slug} (id ${projetoId}) em ` +
        `${coreDatabase}.projetos está incompleto — campos ausentes: ${classificacao.camposAusentes.join(', ')}. ` +
        'Preencha todos os campos ou remova o cadastro; a convenção projeto_<id> não se aplica quando há cadastro.',
      );
      process.exit(1);
    }
    if (classificacao.tipo === 'externo') {
      alvo = { ...classificacao.conexao };
      console.log(
        `Banco EXTERNO cadastrado em ${coreDatabase}.projetos (slug ${slug}, id ${projetoId}): ` +
        `${alvo.host}:${alvo.port}/${alvo.database} (usuário ${alvo.user}). ` +
        'A convenção projeto_<id> está PROIBIDA enquanto houver cadastro.',
      );
    } else {
      alvo = {
        host,
        port: Number(port),
        user: 'root',
        password,
        database: databasePorConvencao(projetoId),
      };
      console.log(
        `Sem cadastro de banco em ${coreDatabase}.projetos para '${slug}' (id ${projetoId}) — ` +
        `usando a convenção gerenciada ${alvo.database} no MySQL do env (${host}:${port}).`,
      );
    }
  } finally {
    await core.end();
  }

  console.log(`Conectando ao banco ${alvo.database} em ${alvo.host}:${alvo.port}...`);

  const connection = await mysql.createConnection({
    host: alvo.host,
    port: alvo.port,
    user: alvo.user,
    password: alvo.password,
    database: alvo.database,
    multipleStatements: true
  });

  try {
    // Verifica se a migration já foi aplicada
    const [rows] = await connection.query(
      'SELECT * FROM __drizzle_migrations WHERE name LIKE ?',
      ['0004%']
    );

    if (rows.length > 0) {
      console.log('Migration 0004 já foi aplicada. Pulando.');
      return;
    }

    // Lê o arquivo SQL
    const migrationPath = path.join(__dirname, 'migrations', '0004_legado_mirror.sql');
    const sql = fs.readFileSync(migrationPath, 'utf8');

    console.log('Aplicando migration 0004_legado_mirror.sql...');
    
    // Divide por statement-breakpoint e executa cada statement
    const statements = sql.split('--> statement-breakpoint').map(s => s.trim()).filter(s => s && !s.startsWith('--'));
    
    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i];
      try {
        await connection.query(stmt);
        console.log(`  Statement ${i + 1}/${statements.length} executado com sucesso`);
      } catch (err) {
        console.error(`  ERRO no statement ${i + 1}:`, err.message);
        console.error(`  SQL: ${stmt.substring(0, 100)}...`);
        throw err;
      }
    }

    // Registra a migration em __drizzle_migrations
    const now = Date.now();
    await connection.query(
      'INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES (?, ?, ?)',
      [`manual_apply_${now}`, now, '0004_legado_mirror.sql']
    );

    console.log('✓ Migration 0004 aplicada com sucesso!');
    console.log('✓ Registrada em __drizzle_migrations');

  } finally {
    await connection.end();
  }
}

applyMigration().catch(err => {
  console.error('ERRO:', err.message);
  process.exit(1);
});
