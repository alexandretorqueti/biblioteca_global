/**
 * Bootstrap idempotente da stack STANDALONE do Marketing Global
 * (macro #11, tarefa "Endurecimento operacional", subtarefa 5).
 *
 * Objetivo: sair de um checkout limpo + volume vazio e deixar a stack
 * utilizável em um único `docker compose -f docker-compose.standalone.yml up -d`:
 *
 *   1. aplica as migrations do schema CORE (database/migrations);
 *   2. garante a linha `core.projetos` do slug `marketingglobal` com a config
 *      gerada (config.ts + schema.ts) — upsert por slug, preserva o id;
 *   3. garante o usuário admin (default `alexandre`) e o vínculo admin no
 *      projeto — senha NUNCA é sobrescrita depois da primeira criação;
 *   4. cria o database `projeto_<id>` (ou `db_database` customizado), concede
 *      acesso ao usuário da aplicação e aplica as migrations do projeto;
 *   5. grava `/data/standalone/ids.env` com o database resolvido, consumido
 *      pelos entrypoints da API e do serviço de backup.
 *
 * Diferença em relação a `database/seed.ts`: aqui SÓ o projeto marketingglobal
 * é provisionado. A stack standalone não deve depender das migrations/estado
 * de outros projetos do monorepo (ex.: gerenteagentes) para subir.
 *
 * Executado pelo serviço `bootstrap` (imagem da API, one-shot). Roda N vezes
 * sem duplicar nada. Nada sensível é logado: a senha do admin, quando gerada
 * aqui, vai para `/data/standalone/admin-password.txt` (0600).
 */
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import argon2 from "argon2"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/mysql2"
import { migrate } from "drizzle-orm/mysql2/migrator"
import mysql from "mysql2/promise"
import type { Connection } from "mysql2/promise"
import type { MySql2Database } from "drizzle-orm/mysql2"
import {
  coletarAnnotations,
  coletarTabelas,
  montarConfigInicial,
} from "@biblioteca-global/schema-tools"
import {
  geradorSistemaConfigSchema,
  type GeradorSistemaConfig,
} from "@biblioteca-global/shared"
import { loadEnv } from "../../../database/env"
import { projetos, projetosUsuarios, usuarios } from "../../../database/schema"

const SLUG = "marketingglobal"
const RAIZ_REPO = process.cwd()
const PADRAO_NOME_DATABASE = /^projeto_[0-9]+$/

interface ModuloConfig {
  config?: unknown
}

/** Instância drizzle sobre uma conexão única (não pool) — como no seed. */
type Db = MySql2Database<Record<string, never>> & { $client: Connection }

interface LinhaProjeto {
  id: number
  dbDatabase: string | null
}

function log(mensagem: string): void {
  console.log(`[standalone-bootstrap] ${mensagem}`)
}

function falhar(mensagem: string): never {
  console.error(`[standalone-bootstrap] ERRO: ${mensagem}`)
  process.exit(1)
}

/** Config inicial do projeto: base versionada + telas derivadas do schema. */
async function carregarConfigDoProjeto(): Promise<GeradorSistemaConfig> {
  const caminhoConfig = resolve(RAIZ_REPO, "projects", SLUG, "config.ts")
  const caminhoSchema = resolve(RAIZ_REPO, "projects", SLUG, "schema.ts")
  if (!existsSync(caminhoConfig) || !existsSync(caminhoSchema)) {
    falhar(`config.ts/schema.ts ausentes em projects/${SLUG}`)
  }

  const moduloConfig = (await import(
    pathToFileURL(caminhoConfig).href
  )) as ModuloConfig
  const moduloSchema = (await import(pathToFileURL(caminhoSchema).href)) as Record<
    string,
    unknown
  >

  const base = geradorSistemaConfigSchema.parse(moduloConfig.config)
  const tabelas = coletarTabelas(moduloSchema)
  const annotations = coletarAnnotations(moduloSchema)
  return geradorSistemaConfigSchema.parse(
    montarConfigInicial(base, tabelas, annotations),
  )
}

async function garantirProjeto(
  db: Db,
  config: GeradorSistemaConfig,
  nome: string,
): Promise<LinhaProjeto> {
  await db
    .insert(projetos)
    .values({ nome, slug: SLUG, ativo: true, config })
    .onDuplicateKeyUpdate({ set: { nome, ativo: true, config } })

  const linha = (
    await db
      .select({ id: projetos.id, dbDatabase: projetos.dbDatabase })
      .from(projetos)
      .where(eq(projetos.slug, SLUG))
  ).at(0)

  if (!linha) falhar("linha core.projetos do marketingglobal não encontrada após o upsert")
  return linha
}

async function garantirAdmin(
  db: Db,
  projetoId: number,
  estadoDir: string,
): Promise<void> {
  const username = process.env.STANDALONE_ADMIN_USERNAME?.trim() || "alexandre"
  const email =
    process.env.STANDALONE_ADMIN_EMAIL?.trim() ||
    "alexandre.globaltecnologia@gmail.com"

  const existente = (
    await db.select({ id: usuarios.id }).from(usuarios).where(eq(usuarios.username, username))
  ).at(0)

  let usuarioId: number
  if (existente) {
    usuarioId = existente.id
    log(`admin "${username}" já existe (id ${usuarioId}); senha preservada`)
  } else {
    let senha = process.env.STANDALONE_ADMIN_PASSWORD?.trim()
    if (!senha) {
      senha = randomBytes(18).toString("base64url")
      const arquivoSenha = resolve(estadoDir, "admin-password.txt")
      await writeFile(arquivoSenha, `${senha}\n`, { mode: 0o600 })
      await chmod(arquivoSenha, 0o600)
      log(
        `senha do admin não informada — gerada e gravada em ${arquivoSenha} (0600)`,
      )
    }

    await db.insert(usuarios).values({
      username,
      email,
      nome: "Alexandre",
      passwordHash: await argon2.hash(senha, { type: argon2.argon2id }),
      ativo: true,
    })

    const criado = (
      await db
        .select({ id: usuarios.id })
        .from(usuarios)
        .where(eq(usuarios.username, username))
    ).at(0)
    if (!criado) falhar(`usuário "${username}" não encontrado após a criação`)
    usuarioId = criado.id
    log(`admin "${username}" criado (id ${usuarioId})`)
  }

  await db
    .insert(projetosUsuarios)
    .values({ projetoId, usuarioId, perfil: "admin" })
    .onDuplicateKeyUpdate({ set: { perfil: "admin" } })
}

/** Cria o database do projeto + grants e aplica as migrations do drizzle. */
async function provisionarDatabaseProjeto(
  env: ReturnType<typeof loadEnv>,
  database: string,
): Promise<void> {
  if (!PADRAO_NOME_DATABASE.test(database)) {
    falhar(`nome de database inválido: ${database} (esperado projeto_<id>)`)
  }

  const usuario = env.MYSQL_USER.replace(/[`'\\]/g, "")
  const root = await mysql.createConnection({
    host: env.MYSQL_HOST,
    port: Number(env.MYSQL_PORT),
    user: "root",
    password: env.MYSQL_ROOT_PASSWORD,
    multipleStatements: false,
  })
  try {
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``)
    await root.query(`GRANT ALL PRIVILEGES ON \`${database}\`.* TO '${usuario}'@'%'`)
    await root.query("FLUSH PRIVILEGES")

    const pasta = resolve(RAIZ_REPO, "projects", SLUG, "migrations")
    if (!existsSync(resolve(pasta, "meta", "_journal.json"))) {
      log(`projeto sem migrations versionadas (${pasta}) — nada a aplicar`)
      return
    }

    const conexao = await mysql.createConnection({
      host: env.MYSQL_HOST,
      port: Number(env.MYSQL_PORT),
      user: "root",
      password: env.MYSQL_ROOT_PASSWORD,
      database,
    })
    try {
      await migrate(drizzle(conexao), { migrationsFolder: pasta })
      const [linhas] = await conexao.query(
        "SELECT COUNT(*) AS total FROM __drizzle_migrations",
      )
      const total = Number((linhas as Array<{ total: number }>).at(0)?.total ?? 0)
      log(`migrations do ${database} aplicadas (${total} no journal)`)
    } finally {
      await conexao.end()
    }
  } finally {
    await root.end()
  }
}

async function main(): Promise<void> {
  const env = loadEnv()
  const estadoDir = process.env.STANDALONE_STATE_DIR?.trim() || "/data/standalone"
  await mkdir(estadoDir, { recursive: true })

  // 1) core: migrations antes de qualquer upsert.
  const conexaoCore = await mysql.createConnection({
    host: env.MYSQL_HOST,
    port: Number(env.MYSQL_PORT),
    user: env.MYSQL_USER,
    password: env.MYSQL_PASSWORD,
    database: env.MYSQL_DATABASE,
  })
  const dbCore = drizzle(conexaoCore)
  let projeto: LinhaProjeto | undefined

  try {
    await migrate(dbCore, {
      migrationsFolder: resolve(RAIZ_REPO, "database", "migrations"),
    })
    log(`core migrado (database ${env.MYSQL_DATABASE})`)

    // 2) projeto marketingglobal (upsert por slug; id preservado).
    const config = await carregarConfigDoProjeto()
    projeto = await garantirProjeto(dbCore, config, "Marketing Global")
    log(`projeto ${SLUG} garantido (id ${projeto.id})`)

    // 3) admin + vínculo.
    await garantirAdmin(dbCore, projeto.id, estadoDir)
  } finally {
    await conexaoCore.end()
  }

  // 4) database do projeto + migrations.
  if (!projeto) falhar("projeto não provisionado — bootstrap interrompido")
  const database = projetoDatabase(projeto)
  await provisionarDatabaseProjeto(env, database)

  // 5) estado compartilhado com API/backup.
  const arquivoIds = resolve(estadoDir, "ids.env")
  await mkdir(dirname(arquivoIds), { recursive: true })
  await writeFile(
    arquivoIds,
    [
      "# Gerado pelo serviço bootstrap — NÃO editar à mão.",
      `MARKETINGGLOBAL_DATABASE=${database}`,
      `BACKUP_DB_NAME=${database}`,
      "",
    ].join("\n"),
    { mode: 0o644 },
  )
  log(`estado gravado em ${arquivoIds} (${database})`)
  log("bootstrap concluído")
}

function projetoDatabase(projeto: LinhaProjeto): string {
  const custom = projeto.dbDatabase?.trim()
  return custom && custom.length > 0 ? custom : `projeto_${projeto.id}`
}

main().catch((erro: unknown) => {
  console.error(
    `[standalone-bootstrap] FALHOU: ${erro instanceof Error ? erro.stack ?? erro.message : String(erro)}`,
  )
  process.exitCode = 1
})
