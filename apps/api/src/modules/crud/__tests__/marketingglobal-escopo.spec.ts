// @vitest-environment node
/**
 * Specs do projeto `marketingglobal` (macro #11, subtarefa 5 — 1739).
 *
 * Padrão `vitrine-ia-escopo.spec.ts` / `gestao-tarefas-global-escopo.spec.ts`.
 * Cobre os critérios de aceite da tarefa "Modelo de dados, spec CRUD e
 * provisionamento" na parte de especificação:
 *
 * - `DynamicSchemaRegistry` descobre as 16 tabelas de marketingglobal via
 *   boot real (autodescoberta de `projects/<slug>/schema.ts`), mais a tabela
 *   de infraestrutura `cofre` (macro "Fundação: fila persistente, storage S3
 *   e cofre cifrado", subtarefa 1 — fora do escopo CRUD da ESPEC-CRUD);
 * - enums do banco batem 1:1 com a lista da ESPEC-CRUD (schema + DDL da
 *   migration gerada);
 * - uniques ativos (assets.hash, orcamentos.semana_iso,
 *   agentes_config.agente_id, configuracoes.chave, publicacoes.short_code):
 *   declaração no schema, `CONSTRAINT ... UNIQUE` no DDL e — com MySQL do
 *   ambiente — tentativa REAL de duplicar falha (ER_DUP_ENTRY) em database
 *   efêmero criado/apagado pela própria spec, sem tocar em `projeto_8709`;
 * - money em centavos: colunas inteiras `*_centavos` (int unsigned), nenhum
 *   float/double/decimal no schema, config declara money/BRL/pt-BR;
 * - `audit_log` somente leitura: a extensão de escopo veta create/update/
 *   delete para qualquer perfil ANTES de tocar o banco (403), a config não
 *   expõe formulário nem "novo"; leitura segue livre;
 * - `jobs`/`pecas`/`assets`: escrita exclusiva do orquestrador (pipeline de
 *   arte, macro #11 subtarefa 4) — CRUD genérico 403 em create/update/delete
 *   para qualquer perfil, leitura livre;
 * - credenciais de `contas` (Contas e canais, st4): CRUD genérico NÃO escreve
 *   `credencial_ref`/`status_credencial`/`verificado_em` em nenhum verbo
 *   (400 claro "gerenciado pelo fluxo /contas", antes do banco e do Zod),
 *   DELETE de conta com canais vinculados é recusado (409, integridade do
 *   vínculo) e `canais.contaId` só aceita conta do MESMO tipo (create e
 *   update, estado final mesclado);
 * - `api_keys` (API para agentes, pos. 12/14, st1 — UC-10/REQ-NF-007): veto
 *   COMPLETO no CRUD genérico (nem leitura) — superfície única `/api/apikeys`,
 *   `token_hash` (SHA-256) e `chave_ref` (ponteiro do cofre) nunca transitam
 *   por `:slug/:resource`;
 * - nenhuma tabela `users` no projeto (auth única da plataforma, PoC §8).
 *
 * Fontes: `projects/marketingglobal/docs/ESPEC-CRUD.md` (entidades §11) e o
 * JSON canônico do apêndice. A suíte roda com `.env` da raiz quando há
 * MySQL; sem MySQL vivo as seções que exigem DDL executado se auto-pulam
 * (o resto da spec é estático e sempre roda).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { getTableColumns, getTableName } from "drizzle-orm"
import { ForbiddenException, BadRequestException, ConflictException } from "@nestjs/common"
import type { ConfigService } from "@nestjs/config"
import type { ResultSetHeader } from "mysql2/promise"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { migrate } from "drizzle-orm/mysql2/migrator"
import { coletarTabelas } from "@biblioteca-global/schema-tools"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import * as schemaMarketingglobal from "../../../../../../projects/marketingglobal/schema"
import { config as configMarketingglobal } from "../../../../../../projects/marketingglobal/config"
import {
  MarketingglobalEscopo,
  SLUG_MARKETINGGLOBAL,
} from "../escopo/marketingglobal.escopo"
import { CrudService } from "../crud.service"
import { DynamicSchemaRegistry } from "../schema-registry"
import { RealtimeService } from "../../realtime/realtime.service"
import type { ProjectDbFactory, ProjetoDb } from "../project-db.factory"
import type { SchemaRegistry } from "../schema-registry"

const extensao = new MarketingglobalEscopo()
const tabelas = coletarTabelas(
  schemaMarketingglobal as unknown as Record<string, unknown>,
)

// ============================================================================
// Listas canônicas da ESPEC-CRUD (fonte: projects/marketingglobal/docs/
// ESPEC-CRUD.md — entidades §11 e apêndice JSON; chaves = `tabela.coluna_sql`)
// ============================================================================

const TABELAS_ESPEC = [
  "agentes_config",
  "api_keys",
  "assets",
  "audit_log",
  "briefs",
  "campanhas",
  "canais",
  "comentarios_peca",
  "configuracoes",
  "contas",
  "jobs",
  "orcamentos",
  "pecas",
  "provedores_modelos",
  "publicacoes",
  "series",
]

/**
 * Tabelas de infraestrutura fora do escopo CRUD da ESPEC-CRUD, adicionadas
 * pela macro "Fundação: fila persistente, storage S3 e cofre cifrado"
 * (subtarefa 1): `cofre` guarda ciphertext server-side (aes-256-gcm) —
 * REQ-NF-005/REQ-I-006/REQ-F-027; nunca plaintext, sem tela no config.ts.
 */
const TABELAS_INFRA = ["cofre"]

/** Universo esperado no schema/registry/banco: ESPEC-CRUD + infraestrutura. */
const TABELAS_TODAS = [...TABELAS_ESPEC, ...TABELAS_INFRA].sort()

const ENUMS_ESPEC: Record<string, readonly string[]> = {
  "briefs.objetivo": ["atrair", "vender", "provar", "educar"],
  "briefs.formato": ["arte", "video_30s", "video_60s", "short", "carrossel"],
  "briefs.status": ["rascunho", "aprovado_geracao", "em_producao", "concluido", "cancelado"],
  "series.status": ["rascunho", "gerada", "concluida"],
  "jobs.tipo": ["roteiro", "imagem", "tts", "render", "montagem", "verificacao"],
  "jobs.status": ["fila", "gerando", "pronto", "falho", "cancelado"],
  "pecas.formato": ["arte", "video_30s", "video_60s", "short", "carrossel"],
  "pecas.status": [
    "fila",
    "gerando",
    "pronta",
    "em_revisao",
    "aprovada",
    "agendada",
    "publicando",
    "publicada",
    "analisando",
    "falho",
    "falha_publish",
    "cancelado",
  ],
  "assets.tipo": ["imagem", "video", "audio", "roteiro", "slide_html", "outro"],
  "assets.origem": ["job", "upload"],
  "canais.tipo": ["youtube", "instagram", "tiktok", "linkedin"],
  "contas.canal_tipo": ["youtube", "instagram", "tiktok", "linkedin"],
  "contas.status_credencial": ["desconectada", "conectada", "expirada", "erro"],
  "publicacoes.status": [
    "agendada",
    "publicando",
    "publicada",
    "falha_publish",
    "manual_pendente",
    "cancelada",
  ],
  "provedores_modelos.tipo": ["llm", "image", "video", "tts"],
}

const UNIKES_ESPEC: Record<string, ReadonlyArray<{ nome: string; coluna: string }>> = {
  assets: [{ nome: "assets_hash_unico", coluna: "hash" }],
  publicacoes: [{ nome: "publicacoes_short_code_unico", coluna: "short_code" }],
  orcamentos: [{ nome: "orcamentos_semana_iso_unica", coluna: "semana_iso" }],
  agentes_config: [{ nome: "agentes_config_agente_id_unico", coluna: "agente_id" }],
  configuracoes: [{ nome: "configuracoes_chave_unica", coluna: "chave" }],
  // 16ª entidade (lacuna UC-10/REQ-NF-007): o lookup de autenticação é pelo
  // SHA-256 do token — duplicar hash seria duas keys com o mesmo segredo.
  api_keys: [{ nome: "api_keys_token_hash_unico", coluna: "token_hash" }],
}

/**
 * Uniques de infraestrutura (macro "Fundação", subtarefa 1): idempotência da
 * fila resiliente (REQ-NF-003/004) e chave do segredo no cofre (REQ-NF-005).
 */
const UNIKES_INFRA: Record<string, ReadonlyArray<{ nome: string; coluna: string }>> = {
  jobs: [{ nome: "jobs_idempotency_key_unico", coluna: "idempotency_key" }],
  cofre: [{ nome: "cofre_chave_unica", coluna: "chave" }],
}

const UNIKES_TODAS: Record<string, ReadonlyArray<{ nome: string; coluna: string }>> = {
  ...UNIKES_ESPEC,
  ...UNIKES_INFRA,
}

const CENTAVOS_ESPEC: Record<string, readonly string[]> = {
  jobs: ["custo_estimado_centavos", "custo_real_centavos"],
  orcamentos: ["limite_centavos", "gasto_atual_centavos"],
  provedores_modelos: ["custo_unitario_centavos"],
}

// ============================================================================
// Introspecção drizzle (versão do pacote: extras vivem no builder do
// extraConfig; colunas expõem name/columnType/dataType/enumValues)
// ============================================================================

interface ColunaMeta {
  name: string
  columnType: string
  dataType: string
  enumValues?: readonly string[]
  getSQLType(): string
}

function colunasDe(tabela: MySqlTable): ColunaMeta[] {
  return Object.values(getTableColumns(tabela)) as unknown as ColunaMeta[]
}

function enumsDoSchema(): Record<string, readonly string[]> {
  const saida: Record<string, readonly string[]> = {}
  for (const [nomeTabela, tabela] of Object.entries(tabelas)) {
    for (const coluna of colunasDe(tabela)) {
      if (coluna.enumValues) saida[`${nomeTabela}.${coluna.name}`] = coluna.enumValues
    }
  }
  return saida
}

function uniquesDoSchema(): Record<string, Array<{ nome: string; colunas: string[] }>> {
  const saida: Record<string, Array<{ nome: string; colunas: string[] }>> = {}
  for (const [nomeTabela, tabela] of Object.entries(tabelas)) {
    const builder = (
      tabela as unknown as Record<symbol, unknown>
    )[Symbol.for("drizzle:ExtraConfigBuilder")]
    if (typeof builder !== "function") continue
    const bruto = (builder as (t: MySqlTable) => unknown[] | unknown)(tabela)
    const itens = Array.isArray(bruto) ? bruto : [bruto]
    for (const item of itens) {
      // drizzle 0.45: `unique(nome).on(col)` → UniqueConstraintBuilder {name, columns}
      const it = item as {
        name?: string
        columns?: Array<{ name?: string }>
        config?: { name?: string; columns?: Array<{ name?: string }> }
      }
      const nome = it.name ?? it.config?.name ?? ""
      const cols = (it.columns ?? it.config?.columns ?? []).map((c) => String(c?.name ?? ""))
      if (cols.length === 0) continue
      ;(saida[nomeTabela] ??= []).push({ nome, colunas: cols })
    }
  }
  return saida
}

/** Migration 0000 gerada (subtarefa 3) — mesma fonte que o provisionamento aplica. */
function sqlDaMigration(): string {
  const pasta = resolve(process.cwd(), "projects", SLUG_MARKETINGGLOBAL, "migrations")
  const journal = JSON.parse(
    readFileSync(join(pasta, "meta", "_journal.json"), "utf8"),
  ) as { entries: Array<{ tag: string }> }
  expect(journal.entries.length).toBeGreaterThan(0)
  return journal.entries
    .map((e) => readFileSync(join(pasta, `${e.tag}.sql`), "utf8"))
    .join("\n")
}

// ============================================================================
// A. DynamicSchemaRegistry — autodescoberta das 16 tabelas
// ============================================================================

describe("marketingglobal — DynamicSchemaRegistry descobre o projeto", () => {
  const registry = new DynamicSchemaRegistry()

  beforeAll(async () => {
    await registry.onModuleInit()
  })

  it("boot carrega o slug marketingglobal", () => {
    expect(registry.projetosCarregados()).toContain(SLUG_MARKETINGGLOBAL)
  })

  it("registra exatamente as 16 tabelas da ESPEC-CRUD + a infra `cofre` (nem mais, nem menos)", () => {
    const doRegistry = registry.tabelasDoProjeto(SLUG_MARKETINGGLOBAL)
    expect(doRegistry).toBeDefined()
    expect(Object.keys(doRegistry!).sort()).toEqual(TABELAS_TODAS)
    // o import estático das specs e o import dinâmico do registry concordam
    expect(Object.keys(tabelas).sort()).toEqual(TABELAS_TODAS)
    for (const nome of TABELAS_TODAS) {
      expect(getTableName(doRegistry![nome]!)).toBe(nome)
    }
  })

  it("nenhuma tabela `users` no projeto (auth única da plataforma, PoC §8)", () => {
    for (const nome of Object.keys(tabelas)) {
      expect(["users", "usuarios", "utilizadores"]).not.toContain(nome)
    }
    expect(tabelas["users" as keyof typeof tabelas]).toBeUndefined()
    expect(tabelas["usuarios" as keyof typeof tabelas]).toBeUndefined()
    // a config do projeto também não declara tela de users — a tela sistêmica
    // é injetada pela plataforma no seed, não pertence ao projeto
    for (const item of configMarketingglobal.groups.flatMap((g) => g.items)) {
      const screen = item.screen as { kind?: string; resource?: string } | undefined
      if (screen?.kind === "cadastro") {
        expect(["users", "usuarios"]).not.toContain(screen.resource!)
      }
    }
  })
})

// ============================================================================
// B. Enums — 1:1 com a ESPEC-CRUD (schema e DDL)
// ============================================================================

describe("marketingglobal — enums 1:1 com a ESPEC-CRUD", () => {
  it("conjunto de enums do schema é exatamente o da spec (mesmas chaves e valores, na ordem)", () => {
    expect(enumsDoSchema()).toEqual(ENUMS_ESPEC)
  })

  it("DDL da migration replica cada enum com os valores exatos", () => {
    const sql = sqlDaMigration()
    for (const [chave, valores] of Object.entries(ENUMS_ESPEC)) {
      const [, coluna] = chave.split(".")
      const ddl = `enum(${valores.map((v) => `'${v}'`).join(",")})`
      expect(sql, `enum ${chave}`).toContain(`\`${coluna}\` ${ddl}`)
    }
    // nenhum enum extra no DDL além dos 15 da spec — re-declarações do MESMO
    // enum via `ALTER TABLE ... MODIFY` (migration 0007: briefs.status NOT NULL
    // DEFAULT 'rascunho' — FR-01.4) não contam como coluna nova
    const declaracoes = (sql.match(/\benum\(/g) ?? []).length
    const reDeclaracoes =
      (sql.match(/ALTER TABLE[^;]*MODIFY[^;]*\benum\(/g) ?? []).length
    expect(declaracoes - reDeclaracoes).toBe(Object.keys(ENUMS_ESPEC).length)
  })
})

// ============================================================================
// C. Uniques ativos — declaração, DDL e (com MySQL) duplicação falha
// ============================================================================

describe("marketingglobal — uniques ativos da ESPEC-CRUD", () => {
  it("schema declara exatamente os 6 uniques da ESPEC-CRUD + os 2 de infra, cada um na coluna certa", () => {
    const brutos = uniquesDoSchema()
    const esperado: Record<string, Array<{ nome: string; colunas: string[] }>> = {}
    for (const [tabela, lista] of Object.entries(UNIKES_TODAS)) {
      esperado[tabela] = lista.map((u) => ({ nome: u.nome, colunas: [u.coluna] }))
    }
    expect(brutos).toEqual(esperado)
  })

  it("colunas únicas são varchar (índice único em TEXT violaria MySQL 1170)", () => {
    for (const [nomeTabela, lista] of Object.entries(UNIKES_ESPEC)) {
      for (const u of lista) {
        const coluna = colunasDe(tabelas[nomeTabela]!).find((c) => c.name === u.coluna)
        expect(coluna, `${nomeTabela}.${u.coluna}`).toBeDefined()
        expect(coluna!.columnType).toBe("MySqlVarChar")
      }
    }
  })

  it("DDL das migrations cria exatamente as 8 CONSTRAINT ... UNIQUE nomeadas (6 ESPEC-CRUD + 2 infra)", () => {
    const sql = sqlDaMigration()
    for (const lista of Object.values(UNIKES_TODAS)) {
      for (const u of lista) {
        expect(sql, u.nome).toContain(`CONSTRAINT \`${u.nome}\` UNIQUE(\`${u.coluna}\`)`)
      }
    }
    expect(sql.match(/\bUNIQUE\(/g)).toHaveLength(8)
  })
})

// ----------------------------------------------------------------------------
// MySQL real (opcional — exige .env da raiz com MYSQL_ROOT_PASSWORD). A
// tentativa de duplicar é executada em database EFÊMERO (`teste_mg_*`), com as
// migrations do próprio projeto aplicadas; nada toca `projeto_8709` nem a
// core. Banco fora do ar → seção inteira se auto-pula.
// ----------------------------------------------------------------------------

function valorEnv(chave: string): string | undefined {
  if (process.env[chave]) return process.env[chave]
  const caminho = resolve(process.cwd(), ".env")
  if (!existsSync(caminho)) return undefined
  for (const linha of readFileSync(caminho, "utf8").split(/\r?\n/)) {
    const m = linha.match(/^([A-Za-z0-9_]+)=(.*)$/)
    if (m && m[1] === chave) return m[2].trim()
  }
  return undefined
}

let mysqlHost = valorEnv("MYSQL_HOST") ?? ""
// `host.docker.internal` só resolve dentro de containers (mesmo guard de
// scripts/run-vitest.mjs)
if (process.platform === "linux" && !existsSync("/.dockerenv") && mysqlHost === "host.docker.internal") {
  mysqlHost = "127.0.0.1"
}
const mysqlPort = Number(valorEnv("MYSQL_PORT") || 3308)
const mysqlRootSenha = valorEnv("MYSQL_ROOT_PASSWORD") ?? ""

let mysqlVivo = false
if (mysqlHost && mysqlRootSenha) {
  try {
    const sonda = await mysql.createConnection({
      host: mysqlHost,
      port: mysqlPort,
      user: "root",
      password: mysqlRootSenha,
      connectTimeout: 2500,
    })
    await sonda.end()
    mysqlVivo = true
  } catch {
    mysqlVivo = false
  }
}

const temMysql = Boolean(mysqlHost && mysqlRootSenha) && mysqlVivo

describe.skipIf(!temMysql)("marketingglobal — duplicar violação UNIQUE falha no MySQL real", () => {
  const SCRATCH = `teste_mg_espec_${process.pid}_${Date.now().toString(36)}`
  const PASTA_MIGRATIONS = resolve(
    process.cwd(),
    "projects",
    SLUG_MARKETINGGLOBAL,
    "migrations",
  )
  let con: mysql.Connection | null = null

  async function tenta(sql: string, params: unknown[] = []): Promise<string | null> {
    try {
      await con!.execute(sql, params)
      return null
    } catch (erro) {
      return (erro as { code?: string }).code ?? "desconhecido"
    }
  }

  async function insere(sql: string, params: unknown[] = []): Promise<number> {
    const [resultado] = await con!.execute<{ insertId: number }>(sql, params)
    return resultado.insertId
  }

  beforeAll(async () => {
    const servidor = await mysql.createConnection({
      host: mysqlHost,
      port: mysqlPort,
      user: "root",
      password: mysqlRootSenha,
    })
    try {
      await servidor.query(`CREATE DATABASE \`${SCRATCH}\``)
    } finally {
      await servidor.end()
    }
    con = await mysql.createConnection({
      host: mysqlHost,
      port: mysqlPort,
      user: "root",
      password: mysqlRootSenha,
      database: SCRATCH,
      multipleStatements: false,
    })
    await migrate(drizzle(con), { migrationsFolder: PASTA_MIGRATIONS })
    // Cadeia de FK exigida por publicacoes (peca + canal existem e são notNull)
    await insere(
      "INSERT INTO campanhas (nome, utm_campaign) VALUES (?, ?)",
      ["Campanha spec", "spec-utm"],
    )
    const briefId = await insere(
      "INSERT INTO briefs (titulo, tema, objetivo, formato) VALUES (?, ?, ?, ?)",
      ["Brief spec", "Tema spec", "atrair", "arte"],
    )
    await insere(
      "INSERT INTO pecas (brief_id, formato, status) VALUES (?, ?, ?)",
      [briefId, "arte", "fila"],
    )
    await insere("INSERT INTO canais (tipo, nome) VALUES (?, ?)", ["youtube", "Canal spec"])
    // Sob carga do gate completo (múltiplos workers + MySQL compartilhado),
    // CREATE DATABASE + migrate + seeds pode ultrapassar o hookTimeout global
    // de 60s — teto explícito maior segue o padrão canônico de specs com banco
    // efêmero. Medido em 2026-12-24 com o motor rodando 3-4 gates em paralelo
    // no mesmo MySQL (load ~8-14): o migrate do marketingglobal sozinho leva
    // ~155s e, com 2 migrations concorrentes no mesmo run, passou de 240s
    // (bloqueio 5369 + deploy 1983/1986: Hook timed out in 240000ms).
    // Teto de 600s mantém 2-4x de folga sobre o pior caso observado.
  }, 600_000)

  afterAll(async () => {
    if (con) {
      await con.end().catch(() => undefined)
      con = null
    }
    const servidor = await mysql
      .createConnection({
        host: mysqlHost,
        port: mysqlPort,
        user: "root",
        password: mysqlRootSenha,
      })
      .catch(() => null)
    if (servidor) {
      await servidor.query(`DROP DATABASE IF EXISTS \`${SCRATCH}\``).catch(() => undefined)
      await servidor.end()
    }
    // Mesmo motivo do beforeAll: DROP sob concorrência não pode depender do
    // hookTimeout global de 60s.
  }, 600_000)

  it("16 tabelas da ESPEC-CRUD + `cofre` materializadas no banco efêmero", async () => {
    const [linhas] = await con!.query<ResultSetHeader & Array<{ t: string }>>(
      "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?",
      [SCRATCH],
    )
    const nomes = (linhas as unknown as Array<{ t: string }>)
      .map((l) => l.t)
      .filter((t) => t !== "__drizzle_migrations")
      .sort()
    expect(nomes).toEqual(TABELAS_TODAS)
  })

  it("assets.hash duplicado → ER_DUP_ENTRY; valores distintos e NULL seguem livres", async () => {
    expect(await tenta("INSERT INTO assets (url, hash) VALUES (?, ?)", ["u1", "hash-dedup"])).toBeNull()
    expect(await tenta("INSERT INTO assets (url, hash) VALUES (?, ?)", ["u2", "hash-dedup"])).toBe(
      "ER_DUP_ENTRY",
    )
    expect(await tenta("INSERT INTO assets (url, hash) VALUES (?, ?)", ["u3", "hash-outro"])).toBeNull()
    // NULL não colide (dedup só se aplica a hash presente)
    expect(await tenta("INSERT INTO assets (url, hash) VALUES (?, ?)", ["u4", null])).toBeNull()
    expect(await tenta("INSERT INTO assets (url, hash) VALUES (?, ?)", ["u5", null])).toBeNull()
  })

  it("orcamentos.semana_iso duplicada → ER_DUP_ENTRY", async () => {
    expect(
      await tenta("INSERT INTO orcamentos (semana_iso, limite_centavos) VALUES (?, ?)", [
        "2026-W49",
        100_000,
      ]),
    ).toBeNull()
    expect(
      await tenta("INSERT INTO orcamentos (semana_iso, limite_centavos) VALUES (?, ?)", [
        "2026-W49",
        200_000,
      ]),
    ).toBe("ER_DUP_ENTRY")
    expect(
      await tenta("INSERT INTO orcamentos (semana_iso, limite_centavos) VALUES (?, ?)", [
        "2026-W50",
        50_000,
      ]),
    ).toBeNull()
  })

  it("agentes_config.agente_id duplicado → ER_DUP_ENTRY", async () => {
    expect(
      await tenta("INSERT INTO agentes_config (nome, agente_id) VALUES (?, ?)", [
        "Agente ISA",
        "isa-chat",
      ]),
    ).toBeNull()
    expect(
      await tenta("INSERT INTO agentes_config (nome, agente_id) VALUES (?, ?)", [
        "Outro com mesmo id",
        "isa-chat",
      ]),
    ).toBe("ER_DUP_ENTRY")
  })

  it("configuracoes.chave duplicada → ER_DUP_ENTRY", async () => {
    expect(
      await tenta("INSERT INTO configuracoes (chave, descricao) VALUES (?, ?)", [
        "brandkit",
        "Brand Kit",
      ]),
    ).toBeNull()
    expect(
      await tenta("INSERT INTO configuracoes (chave, descricao) VALUES (?, ?)", [
        "brandkit",
        "duplicada",
      ]),
    ).toBe("ER_DUP_ENTRY")
  })

  it("publicacoes.short_code duplicado → ER_DUP_ENTRY (com FKs válidas)", async () => {
    const [linhasPeca] = await con!.query(
      "SELECT id FROM pecas ORDER BY id LIMIT 1",
    )
    const [linhasCanal] = await con!.query(
      "SELECT id FROM canais ORDER BY id LIMIT 1",
    )
    const pecaId = (linhasPeca as Array<{ id: number | string }>)[0]!.id
    const canalId = (linhasCanal as Array<{ id: number | string }>)[0]!.id
    expect(
      await tenta(
        "INSERT INTO publicacoes (peca_id, canal_id, short_code) VALUES (?, ?, ?)",
        [pecaId, canalId, "SC-ESPEC"],
      ),
    ).toBeNull()
    expect(
      await tenta(
        "INSERT INTO publicacoes (peca_id, canal_id, short_code) VALUES (?, ?, ?)",
        [pecaId, canalId, "SC-ESPEC"],
      ),
    ).toBe("ER_DUP_ENTRY")
    expect(
      await tenta(
        "INSERT INTO publicacoes (peca_id, canal_id, short_code) VALUES (?, ?, ?)",
        [pecaId, canalId, "SC-OUTRO"],
      ),
    ).toBeNull()
  })
})

// ============================================================================
// D. Money BRL em centavos (nunca float)
// ============================================================================

describe("marketingglobal — money BRL em centavos", () => {
  it("as 5 colunas de dinheiro são inteiras *_centavos (int unsigned)", () => {
    const encontradas: Record<string, string[]> = {}
    for (const [nomeTabela, tabela] of Object.entries(tabelas)) {
      for (const coluna of colunasDe(tabela)) {
        if (coluna.name.endsWith("_centavos")) {
          ;(encontradas[nomeTabela] ??= []).push(coluna.name)
          expect(coluna.columnType, `${nomeTabela}.${coluna.name}`).toBe("MySqlInt")
        }
      }
    }
    expect(encontradas).toEqual(CENTAVOS_ESPEC)
    for (const [nomeTabela, cols] of Object.entries(CENTAVOS_ESPEC)) {
      for (const col of cols) {
        const coluna = colunasDe(tabelas[nomeTabela]!).find((c) => c.name === col)!
        expect(coluna.getSQLType(), col).toBe("int unsigned")
      }
    }
  })

  it("nenhuma coluna float/double/decimal no schema (dinheiro jamais em ponto flutuante)", () => {
    for (const [nomeTabela, tabela] of Object.entries(tabelas)) {
      for (const coluna of colunasDe(tabela)) {
        expect(
          ["MySqlDecimal", "MySqlFloat", "MySqlDouble", "decimal", "float", "double"],
          `${nomeTabela}.${coluna.name}`,
        ).not.toContain(coluna.columnType)
        expect(["decimal", "float", "double"], `${nomeTabela}.${coluna.name}`).not.toContain(
          coluna.dataType,
        )
      }
    }
  })

  it("DDL declara as 5 colunas de custo como int unsigned", () => {
    const sql = sqlDaMigration()
    for (const cols of Object.values(CENTAVOS_ESPEC)) {
      for (const col of cols) {
        expect(sql, col).toContain(`\`${col}\` int unsigned`)
      }
    }
  })

  it("config expõe os campos de dinheiro como money/BRL/pt-BR", () => {
    const telas = configMarketingglobal.groups
      .flatMap((g) => g.items)
      .map((i) => i.screen as { kind?: string; resource?: string; fields?: Array<Record<string, unknown>> })
    for (const [recurso, cols] of Object.entries(CENTAVOS_ESPEC)) {
      const tela = telas.find((t) => t.kind === "cadastro" && t.resource === recurso)
      expect(tela, `tela de ${recurso}`).toBeDefined()
      for (const col of cols) {
        const propCamel = col.replace(/_centavos$/, "Centavos").replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
        const campo = tela!.fields?.find((f) => f.name === propCamel)
        expect(campo, `${recurso}.${propCamel}`).toBeDefined()
        expect(campo!.type).toBe("money")
        expect(campo!.currency).toBe("BRL")
        expect(campo!.currencyLocale).toBe("pt-BR")
      }
    }
  })
})

// ============================================================================
// E. audit_log somente leitura (backend + config)
// ============================================================================

interface Escrita {
  tabela: string
  valores: Record<string, unknown>
}

function montarHarness(linhasPorTabela?: Partial<Record<string, Array<Record<string, unknown>>>>) {
  const escritas: Escrita[] = []
  const atualizacoes: Array<{ tabela: string; campos: Record<string, unknown> }> = []
  const remocoes: string[] = []
  let seqInsert = 100
  // Mapa vivo de linhas (stub inicial + linhas materializadas por insert) —
  // `criar` faz detalhar pós-insert para montar a resposta; sem materializar,
  // POST em tabela com stub vazio daria 404 falso.
  const linhasMap: Record<string, Array<Record<string, unknown>>> = {}
  for (const [nome, linhas] of Object.entries(linhasPorTabela ?? {})) {
    if (Array.isArray(linhas)) linhasMap[nome] = linhas
  }

  const cadeia = (linhas: Array<Record<string, unknown>>) => {
    const thenable = {
      then: (
        onOk?: (v: Array<Record<string, unknown>>) => unknown,
        onErr?: (e: unknown) => unknown,
      ) => Promise.resolve(linhas).then(onOk, onErr),
    }
    return {
      ...thenable,
      limit: () => ({
        ...thenable,
        offset: async () => linhas,
      }),
      offset: async () => linhas,
      orderBy: () => ({ limit: () => ({ offset: async () => linhas }) }),
    }
  }

  const db = {
    select: () => ({
      from: (tabela: MySqlTable) => ({
        where: () => {
          const nome = Object.keys(tabelas).find((k) => tabelas[k] === tabela) ?? "?"
          return cadeia(linhasMap[nome] ?? [{ id: 1 }])
        },
      }),
    }),
    insert: (tabela: MySqlTable) => ({
      values: async (valores: Record<string, unknown>) => {
        const nome = Object.keys(tabelas).find((k) => tabelas[k] === tabela) ?? "?"
        escritas.push({ tabela: nome, valores })
        const id = ++seqInsert
        const linhas = (linhasMap[nome] ??= [])
        linhas.push({ id, ...valores })
        return [{ insertId: id }]
      },
    }),
    update: (tabela: MySqlTable) => ({
      set: (campos: Record<string, unknown>) => {
        const nome = Object.keys(tabelas).find((k) => tabelas[k] === tabela) ?? "?"
        atualizacoes.push({ tabela: nome, campos })
        return { where: async () => [{ affectedRows: 1 }] }
      },
    }),
    delete: (tabela: MySqlTable) => ({
      where: async () => {
        const nome = Object.keys(tabelas).find((k) => tabelas[k] === tabela) ?? "?"
        remocoes.push(nome)
        return [{ affectedRows: 1 }]
      },
    }),
  }

  return { db: db as unknown as ProjetoDb, escritas, atualizacoes, remocoes }
}

function serviceHarness(
  linhasPorTabela?: Partial<Record<string, Array<Record<string, unknown>>>>,
) {
  const { db, escritas, atualizacoes, remocoes } = montarHarness(linhasPorTabela)
  const registry: SchemaRegistry = {
    tabelasDoProjeto: (slug: string) => (slug === SLUG_MARKETINGGLOBAL ? tabelas : undefined),
    projetosCarregados: () => [SLUG_MARKETINGGLOBAL],
  }
  const factory = { obter: async () => db } as unknown as ProjectDbFactory
  const configService = { get: () => undefined } as unknown as ConfigService
  const service = new CrudService(
    registry,
    factory,
    configService,
    new RealtimeService(),
    [extensao],
  )
  return { service, escritas, atualizacoes, remocoes }
}

/** Service sem DB acessível — prova que a barreira ocorre antes de conectar. */
function montarSemDb() {
  const registry: SchemaRegistry = {
    tabelasDoProjeto: (slug: string) => (slug === SLUG_MARKETINGGLOBAL ? tabelas : undefined),
    projetosCarregados: () => [SLUG_MARKETINGGLOBAL],
  }
  const factory = {
    obter: async () => {
      throw new Error("database não deveria ser acionado neste teste")
    },
  } as unknown as ProjectDbFactory
  const configService = { get: () => undefined } as unknown as ConfigService
  return new CrudService(registry, factory, configService, new RealtimeService(), [extensao])
}

function projetoMg(perfil: "admin" | "gerente" | "operador" | "visualizador") {
  return { id: 8709, nome: "Marketing Global", slug: SLUG_MARKETINGGLOBAL, perfil }
}

describe("marketingglobal — audit_log somente leitura (extensão de escopo)", () => {
  it("slug e token de registro", () => {
    expect(extensao.slug).toBe(SLUG_MARKETINGGLOBAL)
  })

  it("vetou audit_log, cofre, api_keys e a escrita de jobs/pecas/assets; demais resources livres", () => {
    const orquestrador = new Set(["jobs", "pecas", "assets"])
    for (const resource of TABELAS_ESPEC) {
      for (const operacao of ["create", "update", "delete"] as const) {
        const bloqueio = extensao.operacaoBloqueada(resource, operacao)
        if (resource === "audit_log") {
          expect(bloqueio, `${resource}/${operacao}`).toMatch(/somente leitura/)
          expect(bloqueio, `${resource}/${operacao}`).toMatch(/audit_log/)
        } else if (resource === "api_keys") {
          // API para agentes (pos. 12/14, st1 — UC-10/REQ-NF-007): veto
          // COMPLETO (nem leitura) — a superfície única é /api/apikeys; hash e
          // ponteiro do cofre não transitam pelo CRUD genérico.
          expect(bloqueio, `${resource}/${operacao}`).toMatch(/módulo dedicado \/api\/apikeys/)
        } else if (orquestrador.has(resource)) {
          // Pipeline §FR-02.1 (subtarefa 4): escrita exclusiva do orquestrador.
          expect(bloqueio, `${resource}/${operacao}`).toMatch(/escrita exclusiva do orquestrador/)
          expect(bloqueio, `${resource}/${operacao}`).toMatch(new RegExp(resource))
        } else {
          expect(bloqueio, `${resource}/${operacao}`).toBeUndefined()
        }
      }
    }
    for (const operacao of ["create", "update", "delete"] as const) {
      expect(extensao.operacaoBloqueada("cofre", operacao)).toMatch(/módulo dedicado do cofre/)
    }
  })

  it("leitura livre (inclusive do próprio audit_log) e contexto neutro", () => {
    const ctx = extensao.contextoDaSessao(undefined)
    expect(ctx).toEqual({ organizacaoId: 0, colaboradorId: 0, perfil: "sessao" })
    for (const resource of TABELAS_ESPEC) {
      expect(extensao.condicaoLeitura(resource, tabelas[resource]!, ctx)).toBeUndefined()
    }
  })
})

describe("CrudService + MarketingglobalEscopo — escrita em audit_log veta antes do banco", () => {
  for (const perfil of ["admin", "gerente", "operador", "visualizador"] as const) {
    it(`POST /audit_log → 403 (perfil ${perfil}), sem abrir conexão`, async () => {
      const service = montarSemDb()
      await expect(
        service.criar(projetoMg(perfil), "audit_log", { acao: "login", entidade: "briefs" }),
      ).rejects.toThrow(ForbiddenException)
    })
  }

  it("PUT /audit_log → 403 antes de qualquer gravação", async () => {
    const service = montarSemDb()
    await expect(service.atualizar(projetoMg("admin"), "audit_log", 1, { acao: "x" })).rejects.toThrow(
      ForbiddenException,
    )
  })

  it("DELETE /audit_log → 403 (sem DELETE nem para admin)", async () => {
    const service = montarSemDb()
    await expect(service.remover(projetoMg("admin"), "audit_log", 1)).rejects.toThrow(
      ForbiddenException,
    )
  })

  it("mensagem do bloqueio nomeia a trilha de auditoria", async () => {
    const service = montarSemDb()
    await expect(
      service.criar(projetoMg("admin"), "audit_log", { acao: "login" }),
    ).rejects.toThrow(/audit_log é somente leitura/)
  })

  it("GET /audit_log (listar/detalhar) continua funcionando", async () => {
    const { service } = serviceHarness({ audit_log: [{ id: 7, ator: "alexandre", acao: "login" }] })
    const pagina = await service.listar(projetoMg("admin"), "audit_log", {
      page: 1,
      pageSize: 10,
      filters: {},
    })
    expect(pagina.items.length).toBeGreaterThan(0)
    const linha = await service.detalhar(projetoMg("admin"), "audit_log", 7)
    expect(linha).toHaveProperty("id", 7)
  })
})

describe("CrudService + MarketingglobalEscopo — escrita direta em jobs/pecas/assets bloqueada (pipeline §FR-02.1)", () => {
  for (const resource of ["jobs", "pecas", "assets"] as const) {
    for (const perfil of ["admin", "gerente", "operador", "visualizador"] as const) {
      it(`POST /${resource} → 403 (perfil ${perfil}), sem abrir conexão`, async () => {
        const service = montarSemDb()
        await expect(
          service.criar(projetoMg(perfil), resource, { status: "pronta" }),
        ).rejects.toThrow(ForbiddenException)
      })
    }

    it(`PUT e DELETE /${resource} → 403 para todos os perfis, com mensagem do orquestrador`, async () => {
      const service = montarSemDb()
      await expect(service.atualizar(projetoMg("admin"), resource, 1, { status: "publicada" })).rejects.toThrow(
        /escrita exclusiva do orquestrador/,
      )
      await expect(service.remover(projetoMg("admin"), resource, 1)).rejects.toThrow(
        ForbiddenException,
      )
    })

    it(`GET /${resource} (listar/detalhar) continua livre para o painel`, async () => {
      const { service } = serviceHarness({
        [resource]: [{ id: 3, status: "pronta" }],
      })
      const pagina = await service.listar(projetoMg("visualizador"), resource, {
        page: 1,
        pageSize: 10,
        filters: {},
      })
      expect(pagina.items.length).toBeGreaterThan(0)
      const linha = await service.detalhar(projetoMg("visualizador"), resource, 3)
      expect(linha).toHaveProperty("id", 3)
    })
  }
})

describe("CrudService + MarketingglobalEscopo — demais resources graváveis (regressão)", () => {
  it("POST /campanhas válido grava e o DELETE de campanha segue simples", async () => {
    const { service, escritas } = serviceHarness({ campanhas: [{ id: 1, nome: "C", utm_campaign: "u" }] })
    const resposta = await service.criar(projetoMg("admin"), "campanhas", {
      nome: "Campanha nova",
      utmCampaign: "cn-2026",
    })
    expect(escritas.find((e) => e.tabela === "campanhas")).toBeTruthy()
    expect(resposta).toHaveProperty("id", 1)
    await service.remover(projetoMg("admin"), "campanhas", 1)
  })

  it("PUT /briefs com campos normais grava; admin pode escrever (regra nativa)", async () => {
    const { service, atualizacoes } = serviceHarness({
      briefs: [{ id: 2, titulo: "T", tema: "Q", objetivo: "atrair", formato: "arte" }],
    })
    await service.atualizar(projetoMg("admin"), "briefs", 2, { titulo: "Título novo" })
    expect(atualizacoes.find((a) => a.tabela === "briefs")?.campos.titulo).toBe("Título novo")
  })
})

describe("CrudService + MarketingglobalEscopo — credenciais de conta: escrita só pelo fluxo /contas (st4)", () => {
  // Os três campos de credencial são INESCRITÁVEIS pelo CRUD genérico em
  // qualquer verbo/rota (a única superfície é /api/contas — seq 1–3). Os
  // bodies abaixo usam tanto a forma camel (contrato do formulário, que o
  // CrudService normaliza) quanto a snake (API direta) para fechar as duas
  // entradas possíveis.
  const CAMPOS = ["credencialRef", "statusCredencial", "verificadoEm"] as const

  for (const perfil of ["admin", "gerente", "operador"] as const) {
    for (const campo of CAMPOS) {
      it(`POST /contas com ${campo} → 400 "gerenciado pelo fluxo /contas" (perfil ${perfil}), sem abrir conexão`, async () => {
        const service = montarSemDb()
        await expect(
          service.criar(projetoMg(perfil), "contas", {
            canalTipo: "youtube",
            label: "Conta nova",
            [campo]: campo === "verificadoEm" ? "2026-12-05 12:00:00" : "qualquer",
          }),
        ).rejects.toThrow(BadRequestException)
        await expect(
          service.criar(projetoMg(perfil), "contas", {
            canalTipo: "youtube",
            label: "Conta nova",
            [campo]: "x",
          }),
        ).rejects.toThrow(/gerenciado pelo fluxo \/contas/)
      })
    }
  }

  for (const campo of CAMPOS) {
    it(`PUT /contas/:id com ${campo} → 400 antes de qualquer gravação`, async () => {
      const service = montarSemDb()
      await expect(
        service.atualizar(projetoMg("admin"), "contas", 1, { [campo]: "injetado" }),
      ).rejects.toThrow(/gerenciado pelo fluxo \/contas/)
    })
  }

  it("body em snake_case (API direta) é barrado igual", async () => {
    const service = montarSemDb()
    await expect(
      service.atualizar(projetoMg("admin"), "contas", 1, { status_credencial: "conectada" }),
    ).rejects.toThrow(/gerenciado pelo fluxo \/contas/)
    await expect(
      service.criar(projetoMg("admin"), "contas", {
        canal_tipo: "youtube",
        label: "C",
        credencial_ref: "cofre:1",
      }),
    ).rejects.toThrow(/gerenciado pelo fluxo \/contas/)
  })

  it("colunas reais do schema são as vetadas (fonte única, sem hard-code)", () => {
    // O bloqueio nomeia as colunas do schema (não propriedades inventadas).
    expect(schemaMarketingglobal.contas.credencialRef.name).toBe("credencial_ref")
    expect(schemaMarketingglobal.contas.statusCredencial.name).toBe("status_credencial")
    expect(schemaMarketingglobal.contas.verificadoEm.name).toBe("verificado_em")
  })

  it("contas sem campos de credencial: create/update seguem normais (regressão)", async () => {
    const { service, escritas, atualizacoes } = serviceHarness({
      contas: [{ id: 1, canalTipo: "youtube", label: "Conta", statusCredencial: "conectada" }],
    })
    await service.criar(projetoMg("admin"), "contas", {
      canalTipo: "instagram",
      label: "Conta nova",
      scopes: "read-only",
    })
    expect(escritas.some((e) => e.tabela === "contas")).toBe(true)
    await service.atualizar(projetoMg("admin"), "contas", 1, { label: "Renomeada" })
    expect(atualizacoes.find((a) => a.tabela === "contas")?.campos.label).toBe("Renomeada")
  })
})

describe("CrudService + MarketingglobalEscopo — DELETE de conta com canais vinculados (integridade do vínculo, st4)", () => {
  it("conta com canal vinculado → 409 com motivo, nenhuma remoção executada", async () => {
    const { service, remocoes } = serviceHarness({
      contas: [{ id: 1, canalTipo: "youtube", label: "Conta Global" }],
      canais: [{ id: 5, tipo: "youtube", nome: "Canal", contaId: 1 }],
    })
    await expect(service.remover(projetoMg("admin"), "contas", 1)).rejects.toThrow(
      ConflictException,
    )
    await expect(service.remover(projetoMg("admin"), "contas", 1)).rejects.toThrow(
      /tem canais vinculados/,
    )
    expect(remocoes).toHaveLength(0)
  })

  it("conta sem canais vinculados → DELETE segue normal (regressão)", async () => {
    const { service, remocoes } = serviceHarness({
      contas: [{ id: 1, canalTipo: "youtube", label: "Órfã de canais" }],
      canais: [],
    })
    await service.remover(projetoMg("admin"), "contas", 1)
    expect(remocoes).toContain("contas")
  })

  it("a barreira é só de conta: DELETE de canal com conta continua permitido", async () => {
    const { service, remocoes } = serviceHarness({
      contas: [{ id: 1, canalTipo: "youtube", label: "Conta" }],
      canais: [{ id: 5, tipo: "youtube", nome: "Canal", contaId: 1 }],
    })
    await service.remover(projetoMg("admin"), "canais", 5)
    expect(remocoes).toContain("canais")
  })

  it("operacaoBloqueada NÃO veta conta em si (CRUD de label/scopes continua vivo)", () => {
    for (const operacao of ["create", "update", "delete"] as const) {
      expect(extensao.operacaoBloqueada("contas", operacao)).toBeUndefined()
      expect(extensao.operacaoBloqueada("canais", operacao)).toBeUndefined()
    }
  })
})

describe("CrudService + MarketingglobalEscopo — vínculo canal↔conta exige mesmo tipo (st4)", () => {
  it("POST /canais com conta de OUTRO tipo → 400 (youtube≠instagram)", async () => {
    const { service, escritas } = serviceHarness({
      contas: [{ id: 1, canalTipo: "instagram", label: "IG da Global" }],
      canais: [{ id: 5, tipo: "youtube", nome: "C", contaId: 1 }],
    })
    await expect(
      service.criar(projetoMg("admin"), "canais", {
        tipo: "youtube",
        nome: "Canal errado",
        contaId: 1,
      }),
    ).rejects.toThrow(/MESMO tipo/)
    expect(escritas.some((e) => e.tabela === "canais")).toBe(false)
  })

  it("POST /canais com conta do MESMO tipo → grava", async () => {
    const { service, escritas } = serviceHarness({
      contas: [{ id: 1, canalTipo: "youtube", label: "YT da Global" }],
      canais: [],
    })
    await service.criar(projetoMg("admin"), "canais", {
      tipo: "youtube",
      nome: "Canal certo",
      contaId: 1,
    })
    expect(escritas.find((e) => e.tabela === "canais")?.valores.contaId).toBe(1)
  })

  it("POST /canais sem conta (vínculo opcional) → grava sem consultar contas", async () => {
    const { service, escritas } = serviceHarness({ contas: [], canais: [] })
    await service.criar(projetoMg("admin"), "canais", { tipo: "tiktok", nome: "Solto" })
    expect(escritas.some((e) => e.tabela === "canais")).toBe(true)
  })

  it("POST /canais com conta inexistente → 400 (vínculo aponta nada)", async () => {
    const { service, escritas } = serviceHarness({ contas: [], canais: [] })
    await expect(
      service.criar(projetoMg("admin"), "canais", {
        tipo: "youtube",
        nome: "Fantasma",
        contaId: 99,
      }),
    ).rejects.toThrow(/não existe/)
    expect(escritas.some((e) => e.tabela === "canais")).toBe(false)
  })

  it("PUT /canais trocando conta para OUTRO tipo → 400 (mesmo quando só contaId muda)", async () => {
    const { service, atualizacoes } = serviceHarness({
      canais: [{ id: 5, tipo: "youtube", nome: "Canal YT", contaId: 1 }],
      contas: [{ id: 2, canalTipo: "linkedin", label: "LI da Global" }],
    })
    await expect(
      service.atualizar(projetoMg("admin"), "canais", 5, { contaId: 2 }),
    ).rejects.toThrow(/MESMO tipo/)
    expect(atualizacoes.some((a) => a.tabela === "canais")).toBe(false)
  })

  it("PUT /canais trocando TIPO com conta vinculada de outro tipo → 400 (estado final mesclado)", async () => {
    const { service } = serviceHarness({
      canais: [{ id: 5, tipo: "youtube", nome: "Canal YT", contaId: 1 }],
      contas: [{ id: 1, canalTipo: "youtube", label: "YT" }],
    })
    // canal youtube + conta 1 (youtube); pedir tipo=instagram → o estado
    // final (instagram × conta youtube) viola a regra, mesmo sem tocar contaId.
    await expect(
      service.atualizar(projetoMg("admin"), "canais", 5, { tipo: "instagram" }),
    ).rejects.toThrow(/MESMO tipo/)
  })

  it("PUT /canais mantendo o vínculo coerente → grava; desvincular (contaId null) é livre", async () => {
    const { service, atualizacoes } = serviceHarness({
      canais: [{ id: 5, tipo: "youtube", nome: "Canal YT", contaId: 1 }],
      contas: [{ id: 1, canalTipo: "youtube", label: "YT" }],
    })
    await service.atualizar(projetoMg("admin"), "canais", 5, { contaId: 1, nome: "Renomeado" })
    expect(atualizacoes.find((a) => a.tabela === "canais")?.campos.nome).toBe("Renomeado")
    await service.atualizar(projetoMg("admin"), "canais", 5, { contaId: null })
    const doCanal = atualizacoes.filter((a) => a.tabela === "canais")
    expect(doCanal).toHaveLength(2)
    expect(doCanal[1]?.campos.contaId).toBeNull()
  })

  it("PUT /canais que não toca vínculo/tipo não é revalidado (não corrompe regra em dados antigos)", async () => {
    const { service, atualizacoes } = serviceHarness({
      // Linha histórica com vínculo incoerente (anterior à regra): janelaPadrao
      // não toca contaId nem tipo — deve gravar.
      canais: [{ id: 5, tipo: "youtube", nome: "Legado", contaId: 7 }],
      contas: [],
    })
    await service.atualizar(projetoMg("admin"), "canais", 5, { janelaPadrao: "19:00" })
    expect(atualizacoes.find((a) => a.tabela === "canais")?.campos.janelaPadrao).toBe("19:00")
  })

  it("regra não vazou para outras tabelas: PUT /briefs com campos normais segue igual", async () => {
    const { service, atualizacoes } = serviceHarness({
      briefs: [{ id: 2, titulo: "T", tema: "Q", objetivo: "atrair", formato: "arte" }],
    })
    await service.atualizar(projetoMg("admin"), "briefs", 2, { titulo: "X" })
    expect(atualizacoes.find((a) => a.tabela === "briefs")?.campos.titulo).toBe("X")
  })
})

// ============================================================================
// Macro #11, subtarefa 1 — superfície segura de chaves de provedor:
// - `cofre` é injável pelo CRUD genérico também na LEITURA (403 antes do
//   banco em listar/detalhar — a barreira deixou de ser só de escrita);
// - `provedores_modelos.chave_ref` só aceita ponteiro canônico do cofre
//   (`provedor/<id>/chave`), null ou ausência — plaintext é recusado com
//   400 que não ecoa o valor;
// - leitura de provedores devolve apenas o ponteiro (spec "key gravada
//   nunca retorna em leitura" no lado CRUD).
// ============================================================================

describe("CrudService + MarketingglobalEscopo — cofre: CRUD genérico não lê nem escreve (st1)", () => {
  for (const operacao of ["create", "update", "delete", "read"] as const) {
    it(`operacaoBloqueada("cofre", "${operacao}") → motivo de bloqueio total`, () => {
      expect(extensao.operacaoBloqueada("cofre", operacao)).toMatch(/módulo dedicado do cofre/)
    })
  }

  it("leitura de audit_log e dos resources do orquestrador segue livre (barreira é só de escrita)", () => {
    for (const resource of ["audit_log", "jobs", "pecas", "assets"]) {
      expect(extensao.operacaoBloqueada(resource, "read")).toBeUndefined()
    }
  })

  for (const perfil of ["admin", "gerente", "operador", "visualizador"] as const) {
    it(`GET /cofre (listar) → 403 (perfil ${perfil}), sem abrir conexão`, async () => {
      const service = montarSemDb()
      await expect(
        service.listar(projetoMg(perfil), "cofre", { filters: {} }),
      ).rejects.toThrow(ForbiddenException)
      await expect(
        service.listar(projetoMg(perfil), "cofre", { filters: {} }),
      ).rejects.toThrow(/módulo dedicado do cofre/)
    })
  }

  it("GET /cofre/:id (detalhar) → 403 antes do banco — cifra nunca sai por rota CRUD", async () => {
    const service = montarSemDb()
    await expect(service.detalhar(projetoMg("admin"), "cofre", 1)).rejects.toThrow(
      /módulo dedicado do cofre/,
    )
  })

  it("leitura de provedores_modelos por CRUD genérico: só o ponteiro chaveRef, sem plaintext nem cifra", async () => {
    const { service } = serviceHarness({
      provedores_modelos: [
        {
          id: 7,
          nome: "OpenAI gpt-4o",
          tipo: "llm",
          ativo: true,
          custoUnitarioCentavos: 5,
          unidadeCusto: "token",
          chaveRef: "provedor/7/chave",
        },
      ],
    })
    const page = await service.listar(projetoMg("admin"), "provedores_modelos", {
      filters: {},
    })
    const bruto = JSON.stringify(page.items)
    expect(bruto).toContain("provedor/7/chave")
    expect(bruto).not.toContain("valorEncrypted")
    expect(bruto).not.toMatch(/[A-Za-z0-9+/]{16,}={0,2}:[A-Za-z0-9+/]{16,}={0,2}:/)
    const linha = await service.detalhar(projetoMg("admin"), "provedores_modelos", 7)
    expect(linha.chaveRef).toBe("provedor/7/chave")
  })
})

describe("CrudService + MarketingglobalEscopo — provedores_modelos.chave_ref só aceita ponteiro do cofre (st1)", () => {
  const PLAINTEXT = "sk-ant-…-key"
  const CANONICA = "provedor/7/chave"

  it("coluna real do schema é a protegida (fonte única, sem hard-code)", () => {
    expect(schemaMarketingglobal.provedoresModelos.chaveRef.name).toBe("chave_ref")
  })

  for (const perfil of ["admin", "gerente", "operador"] as const) {
    it(`POST com chaveRef em plaintext → 400 (perfil ${perfil}) antes do banco, sem eco do valor`, async () => {
      const service = montarSemDb()
      await expect(
        service.criar(projetoMg(perfil), "provedores_modelos", {
          nome: "OpenAI",
          tipo: "llm",
          chaveRef: PLAINTEXT,
        }),
      ).rejects.toThrow(/ponteiro do cofre/)
    })
  }

  it("a mensagem de erro não ecoa o segredo tentado", async () => {
    const service = montarSemDb()
    try {
      await service.criar(projetoMg("admin"), "provedores_modelos", {
        nome: "OpenAI",
        tipo: "llm",
        chaveRef: PLAINTEXT,
      })
      throw new Error("esperava lançar")
    } catch (erro) {
      expect(erro).toBeInstanceOf(BadRequestException)
      expect(JSON.stringify((erro as BadRequestException).getResponse())).not.toContain(
        PLAINTEXT,
      )
    }
  })

  it("body em snake_case (chave_ref) é barrado igual", async () => {
    const service = montarSemDb()
    await expect(
      service.criar(projetoMg("admin"), "provedores_modelos", {
        nome: "OpenAI",
        tipo: "llm",
        chave_ref: PLAINTEXT,
      }),
    ).rejects.toThrow(/ponteiro do cofre/)
  })

  it("PUT com chaveRef em plaintext → 400 antes de qualquer gravação (camel e snake)", async () => {
    const service = montarSemDb()
    await expect(
      service.atualizar(projetoMg("admin"), "provedores_modelos", 7, { chaveRef: PLAINTEXT }),
    ).rejects.toThrow(/ponteiro do cofre/)
    await expect(
      service.atualizar(projetoMg("admin"), "provedores_modelos", 7, { chave_ref: PLAINTEXT }),
    ).rejects.toThrow(/ponteiro do cofre/)
  })

  it("formas que não são ponteiro canônico são recusadas (plaintext disfarçado)", async () => {
    const service = montarSemDb()
    for (const valor of ["cofre:7", "provedor/0/chave", "provedor/abc/chave", "PROVEDOR/7/chave", "", 42]) {
      await expect(
        service.criar(projetoMg("admin"), "provedores_modelos", {
          nome: "X",
          tipo: "llm",
          chaveRef: valor as never,
        }),
      ).rejects.toThrow(BadRequestException)
    }
  })

  it("ponteiro canônico, null e ausência seguem normais (regressão)", async () => {
    const { service, escritas, atualizacoes } = serviceHarness({
      provedores_modelos: [{ id: 7, nome: "OpenAI", tipo: "llm", chaveRef: CANONICA }],
    })
    await service.criar(projetoMg("admin"), "provedores_modelos", {
      nome: "FLUX",
      tipo: "image",
      chaveRef: CANONICA,
    })
    expect(
      escritas.some((e) => e.tabela === "provedores_modelos" && e.valores.chaveRef === CANONICA),
    ).toBe(true)
    await service.criar(projetoMg("admin"), "provedores_modelos", { nome: "Ollama", tipo: "llm" })
    await service.criar(projetoMg("admin"), "provedores_modelos", {
      nome: "Local TTS",
      tipo: "tts",
      chaveRef: null,
    })
    await service.atualizar(projetoMg("admin"), "provedores_modelos", 7, {
      chaveRef: "provedor/8/chave",
    })
    expect(
      atualizacoes.find((a) => a.tabela === "provedores_modelos")?.campos.chaveRef,
    ).toBe("provedor/8/chave")
    await service.atualizar(projetoMg("admin"), "provedores_modelos", 7, { chaveRef: null })
  })
})

describe("marketingglobal — config espelha o somente-leitura de audit_log", () => {
  const telas = configMarketingglobal.groups
    .flatMap((g) => g.items)
    .map((i) => i.screen as { kind?: string; resource?: string; fields?: Array<Record<string, unknown>>; overrides?: Record<string, unknown> })

  it("tela de Auditoria existe, é cadastro do resource audit_log", () => {
    const tela = telas.find((t) => t.resource === "audit_log")
    expect(tela?.kind).toBe("cadastro")
  })

  it("nenhum campo de audit_log é insertable/editable e não há botão 'novo'", () => {
    const tela = telas.find((t) => t.resource === "audit_log")!
    const campos = ["ator", "acao", "entidade", "entidadeId", "payload", "em"]
    for (const nome of campos) {
      const campo = tela.fields?.find((f) => f.name === nome)
      expect(campo, nome).toBeDefined()
      expect(campo!.insertable, `${nome}.insertable`).toBe(false)
      expect(campo!.editable, `${nome}.editable`).toBe(false)
    }
    expect(tela.overrides?.newLabel).toBeUndefined()
  })

  it("todos os resources declarados na config são tabelas do schema (whitelist do CRUD)", () => {
    const recursos = telas
      .filter((t) => t.kind === "cadastro")
      .map((t) => t.resource!)
    expect(recursos.length).toBeGreaterThan(0)
    for (const r of recursos) {
      expect(tabelas[r as keyof typeof tabelas], r).toBeDefined()
    }
  })
})

// ============================================================================
// brief nasce `rascunho` — causa raiz do erro 'estado atual "" não existe na
// cadeia do brief (FR-01.4)': o CRUD genérico aceitava create de briefs sem a
// chave `status`, a coluna nullable gravava NULL e a transição lida do banco
// chegava vazia em validarTransicaoBrief. Correção em três camadas: schema
// (.default/.notNull), migration 0007 (backfill + MODIFY) e prepararCorpo.
// ============================================================================

describe("MarketingglobalEscopo — briefs nasce 'rascunho' no CRUD genérico (FR-01.4)", () => {
  const ctx = { organizacaoId: 0, colaboradorId: 0, perfil: "sessao" }

  it("prepararCorpo injeta status='rascunho' no create de briefs sem a chave", () => {
    const corpo: Record<string, unknown> = {
      titulo: "Solicitação nova",
      tema: "Atendimento com IA",
      objetivo: "atrair",
      formato: "arte",
    }
    extensao.prepararCorpo(schemaMarketingglobal.briefs, corpo, ctx, "create")
    expect(corpo.status).toBe("rascunho")
  })

  it("prepararCorpo trata NULL explícito como ausente e preserva status enviado", () => {
    const nulo: Record<string, unknown> = { titulo: "T", status: null }
    extensao.prepararCorpo(schemaMarketingglobal.briefs, nulo, ctx, "create")
    expect(nulo.status).toBe("rascunho")
    const explicito: Record<string, unknown> = { status: "cancelado" }
    extensao.prepararCorpo(schemaMarketingglobal.briefs, explicito, ctx, "create")
    expect(explicito.status).toBe("cancelado")
  })

  it("prepararCorpo não toca outras tabelas nem updates (transição é via /api/fluxo)", () => {
    const campanha: Record<string, unknown> = { nome: "C", utm_campaign: "u" }
    extensao.prepararCorpo(schemaMarketingglobal.campanhas, campanha, ctx, "create")
    expect("status" in campanha).toBe(false)
    const update: Record<string, unknown> = { titulo: "T2" }
    extensao.prepararCorpo(schemaMarketingglobal.briefs, update, ctx, "update")
    expect("status" in update).toBe(false)
  })

  it("schema declara briefs.status NOT NULL com default 'rascunho'", () => {
    const coluna = getTableColumns(schemaMarketingglobal.briefs).status
    expect(coluna.hasDefault).toBe(true)
    expect(coluna.notNull).toBe(true)
    expect(coluna.default).toBe("rascunho")
  })

  it("migration 0007 faz backfill dos NULL e o MODIFY NOT NULL DEFAULT na cadeia", () => {
    const sql = readFileSync(
      resolve(
        process.cwd(),
        "projects",
        SLUG_MARKETINGGLOBAL,
        "migrations",
        "0007_known_grandmaster.sql",
      ),
      "utf8",
    )
    expect(sql).toContain(
      "UPDATE `briefs` SET `status` = 'rascunho' WHERE `status` IS NULL",
    )
    expect(sql).toContain(
      "MODIFY COLUMN `status` enum('rascunho','aprovado_geracao','em_producao','concluido','cancelado') NOT NULL DEFAULT 'rascunho'",
    )
    // backfill precisa vir ANTES do MODIFY NOT NULL (strict mode rejeita NULL)
    expect(sql.indexOf("UPDATE")).toBeLessThan(sql.indexOf("ALTER TABLE"))
  })

  it("POST /briefs sem chave status no body cria linha com status='rascunho' (fake pool)", async () => {
    const { service, escritas } = serviceHarness({ briefs: [] })
    const resposta = await service.criar(projetoMg("admin"), "briefs", {
      titulo: "Solicitação da tela",
      tema: "Atendimento com IA",
      objetivo: "atrair",
      formato: "arte",
    })
    const inserida = escritas.find((e) => e.tabela === "briefs")
    expect(inserida?.valores.status).toBe("rascunho")
    expect(resposta).toHaveProperty("status", "rascunho")
  })

  it("POST /briefs com status explícito válido continua respeitando o body", async () => {
    const { service, escritas } = serviceHarness({ briefs: [] })
    await service.criar(projetoMg("admin"), "briefs", {
      titulo: "Brief herdado",
      tema: "Migração",
      objetivo: "educar",
      formato: "video_30s",
      status: "aprovado_geracao",
    })
    const inserida = escritas.find((e) => e.tabela === "briefs")
    expect(inserida?.valores.status).toBe("aprovado_geracao")
  })
})
