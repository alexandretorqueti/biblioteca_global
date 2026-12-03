/**
 * Config do drizzle-kit do projeto marketingglobal.
 *
 * Caminhos RELATIVOS ao CWD (raiz do repo, onde os scripts npm rodam):
 * o drizzle-kit 0.31.x faz join(cwd, out/schema) e quebra com caminho
 * absoluto — mesma lição aplicada em database/drizzle.config.ts,
 * projects/gerenteagentes/drizzle.config.ts,
 * projects/vitrine-ia-loja-de-atendentes-virtuais/drizzle.config.ts e
 * projects/voz-na-isa/drizzle.config.ts.
 *
 * dbCredentials vêm do ambiente no momento do migrate
 * (MYSQL_HOST/MYSQL_PORT/MYSQL_USER/MYSQL_PASSWORD ou override via .env da
 * raiz com database=projeto_8709 — id do projeto provisionado, resolvido pelo
 * provisionador; nunca senha em texto no arquivo versionado).
 *
 * Migrations são INCREMENTAIS: o banco projeto_8709 já existe; aplicar apenas
 * as pendentes (scripts db:generate:marketingglobal / db:migrate:marketingglobal
 * na raiz). Nunca resetar/dropar.
 */
import { defineConfig } from "drizzle-kit"

const marketingGlobalDatabase =
  process.env.MARKETINGGLOBAL_DATABASE ?? "projeto_8709"

export default defineConfig({
  dialect: "mysql",
  schema: "projects/marketingglobal/schema.ts",
  out: "projects/marketingglobal/migrations",
  dbCredentials: {
    host: process.env.MYSQL_HOST || "localhost",
    port: Number(process.env.MYSQL_PORT) || 3308,
    user: process.env.MYSQL_USER || "biblioteca",
    password: process.env.MYSQL_PASSWORD || "",
    database: marketingGlobalDatabase,
  },
})
