// @vitest-environment node
/**
 * Testes funcionais do fluxo completo de autenticação da IA local — API real
 * (AppModule + pipeline `configureApp`) + MySQL real (tarefa "Token de acesso
 * para IA", subtarefa 4). Requer o MySQL do docker-compose no ar
 * (gated por MYSQL_HOST, mesmo padrão de `auth.functional.spec.ts`; rodar via
 * `vitest.functional-ia-token.config.mts`, já que `*.functional.spec.ts` é
 * excluído da suíte principal).
 *
 * Cobre os cenários (a)–(h) do critério de aceite:
 *  (a) env ausente → 403 estático (fail-closed)
 *  (b) token errado → 401 estático (indistinguível entre variantes)
 *  (c) token correto → sucesso (201 — mesma convenção de POST do módulo auth,
 *      ex.: /login) e o JWT emitido autentica em rota CRUD real
 *      (GET /api/documentacao/componentes) e em rota de plataforma
 *      (GET /api/projetos via projeto biblioteca-global)
 *  (d) projeto inativo/desconhecido → 404 estático indistinguível
 *  (e) slug fora de IA_PROJETOS_PERMITIDOS → 404 estático
 *  (f) idempotência do vínculo pivot (MySQL real, ON DUPLICATE KEY UPDATE)
 *  (g) ausência de vazamento do token em respostas/logs
 *  (h) token curto (<32 chars) → erro do EnvService (getter do boot), sem eco
 *
 * O valor do token é gerado aleatoriamente por execução: nunca é impresso,
 * fixado em asserção ou gravado em fixture visível. As variáveis
 * IA_LOCAL_TOKEN/IA_PROJETOS_PERMITIDOS são manipuladas apenas em
 * process.env (ConfigService lê process.env ao vivo); o `.env` da raiz não é
 * tocado e é restaurado no afterAll.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { INestApplication } from "@nestjs/common"
import { Test } from "@nestjs/testing"
import request from "supertest"
import argon2 from "argon2"
import { randomBytes } from "node:crypto"
import { and, eq } from "drizzle-orm"
import {
  projetos,
  projetosUsuarios,
  usuarios,
} from "../../../../../../database/schema"
import { AppModule } from "../../../app.module"
import { configureApp } from "../../../bootstrap"
import { CORE_DB, type CoreDb } from "../../../database/database.module"
import { EnvService } from "../../../config/env.service"
import {
  SCHEMA_REGISTRY,
  type SchemaRegistry,
} from "../../crud/schema-registry"
import { EmailService } from "../email.service"

/** Mensagens estáticas implementadas em AuthService.trocarIaToken (S3). */
const MENSAGEM_FEATURE_DESLIGADA =
  "Autenticação por token de IA indisponível neste ambiente"
const MENSAGEM_CREDENCIAL_INVALIDA = "Credencial de IA inválida"
const MENSAGEM_PROJETO_INDISPONIVEL =
  "Projeto indisponível para autenticação por token de IA"

const ROTA = "/api/auth/ia-token"
const USERNAME_IA = "ia-local"
const SLUG_CRUD = "documentacao" // projeto ativo com banco físico (projeto_2)
const SLUG_PLATAFORMA = "biblioteca-global" // escopo exigido pelo GlobalAdminGuard
const SLUG_INATIVO = "ia-token-projeto-inativo" // scratch do cenário (d)

/** Fake do EmailService — nenhum e-mail é enviado pelo fluxo da IA. */
class FakeEmailService {
  async sendVerificationEmail(): Promise<{ ok: true }> {
    return { ok: true }
  }
}

function serializarArg(valor: unknown): string {
  if (typeof valor === "string") return valor
  if (valor instanceof Error) return `${valor.message}\n${valor.stack ?? ""}`
  try {
    return JSON.stringify(valor)
  } catch {
    return String(valor)
  }
}

interface CorpoErro {
  code?: string
  message?: string
}

interface CorpoIaToken {
  accessToken?: string
  tokenType?: string
  expiraEm?: string
  projeto?: { id?: number; slug?: string; nome?: string }
}

const temMysql = Boolean(process.env.MYSQL_HOST)

/**
 * Defaults sintéticos p/ variáveis obrigatórias no boot do AppModule que podem
 * não estar no .env do ambiente de teste (mesma receita da task-p16-1269:
 * `process.env.X ??=` fictício). Nunca sobrescreve valor real — MYSQL_* e
 * JWT_SECRET continuam vindo do .env. Valores são descartáveis e sem relação
 * com segredos reais.
 */
const DEFAULTS_BOOT: Record<string, string> = {
  PSP_PROVIDER: "mercadopago",
  PSP_ACCESS_TOKEN: "psp-access-ficticio-de-teste",
  PSP_WEBHOOK_SECRET: "psp-webhook-ficticio-de-teste",
  FORJADOR_TOKEN: "forjador-ficticio-de-teste",
  STORAGE_S3_ACCESS_KEY_ID: "s3-key-ficticia-de-teste",
  STORAGE_S3_SECRET_ACCESS_KEY: "s3-secret-ficticio-de-teste",
  STORAGE_S3_ENDPOINT: "https://s3.teste.invalid",
  TENANT_INGEST_TOKEN: "tenant-ingest-ficticio-de-teste",
  VITRINE_INGEST_TIMEOUT_MS: "5000",
  VITRINE_INTEGRACOES_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  VITRINE_PERSONALIDADE_AGENT_ID: "00000000-0000-4000-8000-000000000000",
  VITRINE_PERSONALIDADE_BFF_UPSTREAM: "http://127.0.0.1:9/bff",
}
for (const [chave, valor] of Object.entries(DEFAULTS_BOOT)) {
  process.env[chave] ??= valor
}

describe.skipIf(!temMysql)("auth ia-token — funcional (API + MySQL)", () => {
  let app: INestApplication
  let db: CoreDb
  /** Token estático desta execução — 64 hexchars, nunca impresso. */
  let token = ""
  let iaLocalId = 0
  let projetoCrudId = 0
  let resourceCrud = ""
  /** Linhas de console capturadas para o teste de vazamento (g). */
  const linhasLog: string[] = []
  const spies: { restore: () => void }[] = []
  const envOriginal: Record<string, string | undefined> = {}
  /** Vínculo ia-local↔documentacao preexistente? (não apagar no afterAll). */
  let vinculoDocumentacaoPreexistia = false

  function definirEnv(chave: string, valor: string | null): void {
    if (valor === null) delete process.env[chave]
    else process.env[chave] = valor
  }

  function postIaToken(bearer: string | undefined, projetoSlug: string) {
    const req = request(app.getHttpServer()).post(ROTA).send({ projetoSlug })
    if (bearer !== undefined) req.set("Authorization", bearer)
    return req
  }

  async function contarVinculos(usuarioId: number, projetoId: number) {
    return db
      .select({ perfil: projetosUsuarios.perfil })
      .from(projetosUsuarios)
      .where(
        and(
          eq(projetosUsuarios.usuarioId, usuarioId),
          eq(projetosUsuarios.projetoId, projetoId),
        ),
      )
  }

  beforeAll(async () => {
    for (const chave of ["IA_LOCAL_TOKEN", "IA_PROJETOS_PERMITIDOS"]) {
      envOriginal[chave] = process.env[chave]
      definirEnv(chave, null) // baseline: feature desligada
    }

    token = randomBytes(32).toString("hex")

    const capturar = (metodo: "log" | "error" | "warn" | "debug") => {
      const original = console[metodo]
      console[metodo] = ((...args: unknown[]) => {
        linhasLog.push(args.map(serializarArg).join(" "))
      }) as typeof console[typeof metodo]
      spies.push({ restore: () => { console[metodo] = original } })
    }
    ;(["log", "error", "warn", "debug"] as const).forEach(capturar)

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EmailService)
      .useValue(new FakeEmailService())
      .compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
    db = app.get<CoreDb>(CORE_DB)

    // ── Pré-requisitos (idempotentes) ─────────────────────────────────────
    let ia = (
      await db
        .select({ id: usuarios.id })
        .from(usuarios)
        .where(eq(usuarios.username, USERNAME_IA))
    ).at(0)
    if (!ia) {
      // Mesmo padrão do seed (S2): senha aleatória irrecuperável.
      await db.insert(usuarios).values({
        username: USERNAME_IA,
        nome: "IA Local",
        passwordHash: await argon2.hash(randomBytes(32).toString("hex"), {
          type: argon2.argon2id,
        }),
        ativo: true,
      })
      ia = (
        await db
          .select({ id: usuarios.id })
          .from(usuarios)
          .where(eq(usuarios.username, USERNAME_IA))
      ).at(0)
    }
    if (!ia) throw new Error(`pré-requisito ausente: usuário '${USERNAME_IA}'`)
    iaLocalId = ia.id

    const projetoCrud = (
      await db
        .select({ id: projetos.id })
        .from(projetos)
        .where(eq(projetos.slug, SLUG_CRUD))
    ).at(0)
    if (!projetoCrud) throw new Error(`pré-requisito ausente: projeto ${SLUG_CRUD}`)
    projetoCrudId = projetoCrud.id

    vinculoDocumentacaoPreexistia = (
      await contarVinculos(iaLocalId, projetoCrudId)
    ).length > 0

    const registry = app.get<SchemaRegistry>(SCHEMA_REGISTRY)
    const tabelas = registry.tabelasDoProjeto(SLUG_CRUD)
    resourceCrud = tabelas && "componentes" in tabelas
      ? "componentes"
      : (tabelas ? Object.keys(tabelas)[0] : "") ?? ""

    // Projeto inativo descartável (cenário d) — limpa resíduo de execuções.
    await db.delete(projetos).where(eq(projetos.slug, SLUG_INATIVO))
    const configBase = (
      await db
        .select({ config: projetos.config })
        .from(projetos)
        .where(eq(projetos.slug, SLUG_CRUD))
    ).at(0)
    if (!configBase) throw new Error("pré-requisito ausente: config do projeto documentacao")
    await db.insert(projetos).values({
      nome: "IA Token — Projeto Inativo (teste)",
      slug: SLUG_INATIVO,
      ativo: false,
      config: configBase.config,
    })
  })

  afterAll(async () => {
    // Limpeza ANTES de fechar o app — `db` é o pool do CORE_DB.
    if (iaLocalId && projetoCrudId && !vinculoDocumentacaoPreexistia) {
      await db
        .delete(projetosUsuarios)
        .where(
          and(
            eq(projetosUsuarios.usuarioId, iaLocalId),
            eq(projetosUsuarios.projetoId, projetoCrudId),
          ),
        )
    }
    await db.delete(projetos).where(eq(projetos.slug, SLUG_INATIVO))
    await app?.close()
    for (const spy of spies) spy.restore()
    for (const [chave, valor] of Object.entries(envOriginal)) {
      definirEnv(chave, valor ?? null)
    }
  })

  // ── (a) env ausente → 403 estático, fail-closed ──────────────────────────
  it("(a) IA_LOCAL_TOKEN ausente → 403 estático mesmo com bearer válido", async () => {
    definirEnv("IA_LOCAL_TOKEN", null)
    const res = await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    expect(res.status).toBe(403)
    expect((res.body as CorpoErro).message).toBe(MENSAGEM_FEATURE_DESLIGADA)
  })

  // ── (b) token errado → 401 estático indistinguível ───────────────────────
  it("(b) token errado/ausente/malformado → 401 estático idêntico, sem eco", async () => {
    definirEnv("IA_LOCAL_TOKEN", token)
    const errado = randomBytes(32).toString("hex")
    const respostas = await Promise.all([
      postIaToken(`Bearer ${errado}`, SLUG_CRUD),
      postIaToken(undefined, SLUG_CRUD),
      postIaToken(`Token ${errado}`, SLUG_CRUD),
    ])
    for (const res of respostas) {
      expect(res.status).toBe(401)
      expect((res.body as CorpoErro).message).toBe(MENSAGEM_CREDENCIAL_INVALIDA)
      expect(res.text).not.toContain(errado)
    }
    // Indistinguíveis entre si (sem oráculo do motivo).
    expect((respostas[1]!.body as CorpoErro).message).toBe(
      (respostas[0]!.body as CorpoErro).message,
    )
    expect((respostas[2]!.body as CorpoErro).message).toBe(
      (respostas[0]!.body as CorpoErro).message,
    )
  })

  // ── (c) token correto → 200 + JWT autenticando em rota real ──────────────
  it("(c1) token correto → 201 com contrato IaTokenResponse e JWT de escopo", async () => {
    definirEnv("IA_LOCAL_TOKEN", token)
    definirEnv("IA_PROJETOS_PERMITIDOS", null)
    const res = await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    // 201 = convenção de POST com sucesso no módulo auth (Nest default; /login,
    // /select-project etc. seguem o mesmo padrão — ver auth.functional.spec).
    expect(res.status).toBe(201)
    const corpo = res.body as CorpoIaToken
    expect(corpo.tokenType).toBe("Bearer")
    expect(typeof corpo.accessToken).toBe("string")
    expect(new Date(corpo.expiraEm ?? 0).getTime()).toBeGreaterThan(Date.now())
    expect(corpo.projeto).toMatchObject({ id: projetoCrudId, slug: SLUG_CRUD })

    const payload = JSON.parse(
      Buffer.from((corpo.accessToken ?? "").split(".")[1]!, "base64url").toString("utf8"),
    ) as { sub?: number; projetoId?: number; perfil?: string }
    expect(payload).toMatchObject({ sub: iaLocalId, projetoId: projetoCrudId, perfil: "admin" })
  })

  it("(c2) JWT emitido autentica em rota CRUD real (listagem)", async () => {
    expect(resourceCrud, "schema do projeto disponível no registry").toBeTruthy()
    definirEnv("IA_LOCAL_TOKEN", token)
    const troca = await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    const accessToken = (troca.body as CorpoIaToken).accessToken!

    const negado = await request(app.getHttpServer())
      .get(`/api/${SLUG_CRUD}/${resourceCrud}`)
      .set("Authorization", `Bearer ${randomBytes(24).toString("hex")}`)
    expect(negado.status).toBe(401)

    const ok = await request(app.getHttpServer())
      .get(`/api/${SLUG_CRUD}/${resourceCrud}`)
      .set("Authorization", `Bearer ${accessToken}`)
    expect(ok.status).toBe(200)
    expect(typeof ok.body).toBe("object")
  })

  it("(c3) JWT emitido autentica em rota de plataforma (GET /api/projetos)", async () => {
    definirEnv("IA_LOCAL_TOKEN", token)
    const troca = await postIaToken(`Bearer ${token}`, SLUG_PLATAFORMA)
    expect(troca.status).toBe(201)
    const accessToken = (troca.body as CorpoIaToken).accessToken!

    const semToken = await request(app.getHttpServer()).get("/api/projetos")
    expect(semToken.status).toBe(401)

    const res = await request(app.getHttpServer())
      .get("/api/projetos")
      .set("Authorization", `Bearer ${accessToken}`)
    expect(res.status).toBe(200)
    const lista = JSON.stringify(res.body)
    expect(lista).toContain(SLUG_PLATAFORMA)
  })

  // ── (d) projeto inativo/desconhecido → 404 estático indistinguível ──────
  it("(d) projeto inativo e projeto desconhecido → 404 estático idêntico", async () => {
    definirEnv("IA_LOCAL_TOKEN", token)
    definirEnv("IA_PROJETOS_PERMITIDOS", null)
    const inativo = await postIaToken(`Bearer ${token}`, SLUG_INATIVO)
    const desconhecido = await postIaToken(
      `Bearer ${token}`,
      "slug-que-nao-existe-xyz",
    )
    expect(inativo.status).toBeGreaterThanOrEqual(400)
    expect(inativo.status).toBeLessThan(500)
    expect(desconhecido.status).toBe(inativo.status)
    expect((inativo.body as CorpoErro).message).toBe(MENSAGEM_PROJETO_INDISPONIVEL)
    expect((desconhecido.body as CorpoErro).message).toBe(MENSAGEM_PROJETO_INDISPONIVEL)
  })

  // ── (e) slug fora de IA_PROJETOS_PERMITIDOS → 404 estático ──────────────
  it("(e) allowlist ativa: slug fora dela → 4xx estático; dentro → sucesso", async () => {
    definirEnv("IA_LOCAL_TOKEN", token)
    definirEnv("IA_PROJETOS_PERMITIDOS", SLUG_PLATAFORMA)

    const fora = await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    expect(fora.status).toBeGreaterThanOrEqual(400)
    expect(fora.status).toBeLessThan(500)
    expect((fora.body as CorpoErro).message).toBe(MENSAGEM_PROJETO_INDISPONIVEL)

    const dentro = await postIaToken(`Bearer ${token}`, SLUG_PLATAFORMA)
    expect(dentro.status).toBe(201)

    // allowlist vazia volta a liberar todos os projetos ativos.
    definirEnv("IA_PROJETOS_PERMITIDOS", null)
    const liberado = await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    expect(liberado.status).toBe(201)
  })

  // ── (f) idempotência do vínculo pivot no MySQL real ─────────────────────
  it("(f) re-trocas não duplicam o pivot e mantêm perfil admin", async () => {
    definirEnv("IA_LOCAL_TOKEN", token)
    definirEnv("IA_PROJETOS_PERMITIDOS", null)
    await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    const trocas = await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    expect(trocas.status).toBe(201)

    const vinculos = await contarVinculos(iaLocalId, projetoCrudId)
    expect(vinculos).toHaveLength(1)
    expect(vinculos[0]?.perfil).toBe("admin")
  })

  // ── (g) ausência de vazamento do token em respostas/logs ────────────────
  it("(g) token não aparece em respostas HTTP nem em logs do processo", async () => {
    linhasLog.length = 0
    definirEnv("IA_LOCAL_TOKEN", token)
    definirEnv("IA_PROJETOS_PERMITIDOS", null)

    const errado = await postIaToken(`Bearer ${randomBytes(32).toString("hex")}`, SLUG_CRUD)
    const troca = await postIaToken(`Bearer ${token}`, SLUG_CRUD)
    const accessToken = (troca.body as CorpoIaToken).accessToken!
    const crud = await request(app.getHttpServer())
      .get(`/api/${SLUG_CRUD}/${resourceCrud}`)
      .set("Authorization", `Bearer ${accessToken}`)
    const inexistente = await postIaToken(`Bearer ${token}`, "nao-existe-abc")

    const corpos = [errado, troca, crud, inexistente]
    for (const res of corpos) {
      expect(res.text).not.toContain(token)
    }
    // O accessToken emitido não é o token estático (não devolve a credencial).
    expect(accessToken).not.toBe(token)

    const log = linhasLog.join("\n")
    expect(log).not.toContain(token)

    definirEnv("IA_LOCAL_TOKEN", null)
  })

  // ── (h) token curto → erro do EnvService, sem eco do valor ──────────────
  it("(h) IA_LOCAL_TOKEN com <32 caracteres → erro estático do EnvService", async () => {
    const fraco = `curto-${randomBytes(8).toString("hex")}` // < 32 chars
    definirEnv("IA_LOCAL_TOKEN", fraco)

    // O getter deve lançar no acesso (S1); o valor nunca é impresso.
    const capturarMensagem = (acessar: () => unknown): string => {
      try {
        acessar()
        return "SEM_ERRO"
      } catch (erro) {
        return erro instanceof Error ? erro.message : String(erro)
      }
    }
    const mensagem = capturarMensagem(() => app.get(EnvService).iaLocalToken)
    expect(mensagem).toContain("IA_LOCAL_TOKEN")
    expect(mensagem).not.toContain(fraco)

    // Fluxo HTTP também não pode ecoar o valor fraco.
    linhasLog.length = 0
    const res = await postIaToken(`Bearer ${fraco}`, SLUG_CRUD)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.text).not.toContain(fraco)
    expect(linhasLog.join("\n")).not.toContain(fraco)

    definirEnv("IA_LOCAL_TOKEN", null)
  })
})
