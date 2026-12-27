// @vitest-environment node
/**
 * Teste de seed — garante que:
 * - O usuário alexandre existe com e-mail alexandre.globaltecnologia@gmail.com
 * - O projeto piloto gerenteagentes foi provisionado
 * - O pivot projetos_usuarios tem perfil ADMIN para alexandre no gerenteagentes
 * - Rodar seed N vezes é idempotente (segunda chamada não quebra)
 */
import argon2 from "argon2"
import mysql from "mysql2/promise"
import { describe, it, expect, beforeAll, afterAll } from "vitest"
import { seed } from "../seed.js"
import { loadEnv } from "../env.js"

const hasMysql = Boolean(process.env.MYSQL_HOST)

let connection: mysql.Connection
let env: ReturnType<typeof loadEnv>

beforeAll(async () => {
  if (!hasMysql) return
  env = loadEnv()
  connection = await mysql.createConnection({
    host: env.MYSQL_HOST,
    port: Number(env.MYSQL_PORT),
    user: env.MYSQL_USER,
    password: env.MYSQL_PASSWORD,
    database: env.MYSQL_DATABASE,
  })
})

afterAll(async () => {
  if (connection) await connection.end()
})

describe.skipIf(!hasMysql)("seed — gerenteagentes piloto", () => {
  it("executa sem erro e é idempotente (rodada dupla)", async () => {
    // Roda duas vezes — a segunda deve ser inócua, não quebrar.
    await seed()
    await seed()
    expect(true).toBe(true)
  })

  it("cria usuário alexandre com e-mail correto", async () => {
    const [linhas] = await connection.query(
      "SELECT username, email FROM usuarios WHERE username = ?",
      ["alexandre"],
    )
    const rows = linhas as Array<{ username: string; email: string }>
    expect(rows.length).toBeGreaterThan(0)
    const alexandre = rows.find((r) => r.username === "alexandre")
    expect(alexandre).toBeDefined()
    expect(alexandre!.email).toBe("alexandre.globaltecnologia@gmail.com")
  })

  it("cria projeto gerenteagentes no seed", async () => {
    const [linhas] = await connection.query(
      "SELECT id, slug FROM projetos WHERE slug = ?",
      ["gerenteagentes"],
    )
    const rows = linhas as Array<{ id: number; slug: string }>
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.at(0)!.slug).toBe("gerenteagentes")
  })

  it("pivot ADMIN para alexandre no gerenteagentes", async () => {
    const [projetosLinhas] = await connection.query(
      "SELECT id FROM projetos WHERE slug = ?",
      ["gerenteagentes"],
    )
    const projRows = projetosLinhas as Array<{ id: number }>
    expect(projRows.length).toBeGreaterThan(0)
    expect(projRows.at(0)!.id).toBeTypeOf("number")

    const [alexandreLinhas] = await connection.query(
      "SELECT id FROM usuarios WHERE username = ?",
      ["alexandre"],
    )
    const alexRows = alexandreLinhas as Array<{ id: number }>
    expect(alexRows.length).toBeGreaterThan(0)
    expect(alexRows.at(0)!.id).toBeTypeOf("number")

    const [vinculos] = await connection.query(
      "SELECT perfil FROM projetos_usuarios WHERE usuario_id = ? AND projeto_id = ?",
      [alexRows.at(0)!.id, projRows.at(0)!.id],
    )
    const vincRows = vinculos as Array<{ perfil: string }>
    expect(vincRows.length).toBeGreaterThan(0)
    expect(vincRows.at(0)?.perfil).toBe("admin")
  })

  it("inclui gerenteagentes na lista de projetos do seed", async () => {
    const [linhas] = await connection.query(
      "SELECT slug FROM projetos WHERE slug IN (?, ?, ?) ORDER BY slug",
      ["biblioteca-global", "documentacao", "gerenteagentes"],
    )
    const rows = linhas as Array<{ slug: string }>
    expect(rows.length).toBe(3)
    const slugs = rows.map((r) => r.slug).sort()
    expect(slugs).toEqual(["biblioteca-global", "documentacao", "gerenteagentes"])
  })

  // ── Usuário virtual 'IA Local' (tarefa "Token de acesso para IA") ──────────

  it("cria usuário virtual ia-local com hash irrecuperável e sem segredo em claro", async () => {
    await seed() // garante que a conta já exista antes das asserções abaixo.
    const [linhas] = await connection.query(
      "SELECT id, username, nome, password_hash, ativo FROM usuarios WHERE username = ?",
      ["ia-local"],
    )
    const rows = linhas as Array<{
      id: number
      username: string
      nome: string
      password_hash: string | null
      ativo: boolean | number
    }>
    expect(rows.length).toBe(1) // identifier exclusivo — nunca duplicado.
    const iaLocal = rows[0]!
    expect(iaLocal.nome).toBe("IA Local")
    expect(Boolean(iaLocal.ativo)).toBe(true)
    expect(iaLocal.password_hash).toBeTruthy()
    expect(String(iaLocal.password_hash)).toMatch(/^\$argon2id\$/)
    // Nenhum valor conhecido faz argon2.verify passar contra esse hash.
    for (const tentativa of [
      "Bo4MfU29r0GPi1", // senha inicial descartável do alexandre
      "ia-local",
      "password",
      "IA_LOCAL_TOKEN",
    ]) {
      await expect(argon2.verify(iaLocal.password_hash!, tentativa)).resolves.toBe(false)
    }
  })

  it("pivot ADMIN para ia-local no projeto biblioteca-global", async () => {
    await seed()
    const [projRowsLinhas] = await connection.query(
      "SELECT id FROM projetos WHERE slug = ?",
      ["biblioteca-global"],
    )
    const projRows = projRowsLinhas as Array<{ id: number }>
    expect(projRows.length).toBeGreaterThan(0)

    const [usuarioRowsLinhas] = await connection.query(
      "SELECT id FROM usuarios WHERE username = ?",
      ["ia-local"],
    )
    const usuarioRows = usuarioRowsLinhas as Array<{ id: number }>
    expect(usuarioRows.length).toBe(1)

    const [vinculos] = await connection.query(
      "SELECT perfil FROM projetos_usuarios WHERE usuario_id = ? AND projeto_id = ?",
      [usuarioRows[0]!.id, projRows[0]!.id],
    )
    const vincRows = vinculos as Array<{ perfil: string }>
    expect(vincRows.length).toBe(1) // um único vínculo — sem duplicata.
    expect(vincRows[0]?.perfil).toBe("admin")
  })
})
