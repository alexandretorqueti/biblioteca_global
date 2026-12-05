// @vitest-environment node
/**
 * Spec de aceite — imutabilidade da auditoria na camada de API/SQL
 * (macro #11, tarefa "Aprovação com auditoria imutável e regeneração por
 * feedback" — subtarefa 2: testes backend; REQ-NF-006, REQ-F-016/017/019).
 *
 * Complementa `aprovacao.spec.ts` (que cobre os fluxos em memória) com a
 * evidência que os critérios desta subtarefa exigem e ainda não estavam no
 * folder de specs do gate:
 *
 * 1. UC-03 em camada SQL: 8 aprovações em 1 clique produzem EXATAMENTE 8
 *    INSERTs em `audit_log` (ator/entidade/entidade_id/payload por linha) e
 *    um único UPDATE atômico em `pecas`.
 * 2. CRUD genérico não muta a trilha: create/update(PUT-PATCH)/delete de
 *    `audit_log` via CrudService respondem 4xx (403) ANTES de abrir conexão
 *    com o banco do projeto — barreira do backend (espelho do veto de
 *    escopo registrado em `crud/escopo/marketingglobal.escopo.ts`).
 * 3. Recusa sem comentário → 400 de negócio e ZERO chamadas SQL (nenhuma
 *    peça rev+1, nenhum job, nenhum log). Recusa com comentário → rev_2 com
 *    o feedback injetado visível no INSERT da derivada (`peca_origem_id`,
 *    `metadados.correcao.comentario`), no job enfileirado (prompt/entrada)
 *    e em 1 INSERT de `peca_recusada`.
 * 4. Nenhum caminho de mutação em `audit_log` no código: scan estático de
 *    todos os fontes `.ts`/`.tsx` dos módulos do Marketing Global proibindo
 *    UPDATE/DELETE da tabela + superfície pública dos repositórios e do
 *    helper `audit-sql` (só INSERT) + prova em runtime: em nenhum cenário
 *    desta spec uma chamada SQL executada toca `audit_log` fora do INSERT.
 * 5. "quando" de cada entrada: coluna `em` com defaultNow no schema e na
 *    migration, e o INSERT canônico nunca a nomeia — todo registro nasce
 *    com timestamp do banco, sem caminho de sobrescrita.
 *
 * Padrão de harness: repositório em memória dos specs do orquestrador +
 * executor SQL falso (espelho do `ExecutorSql` do cofre) para a camada
 * MySQL; `montarSemDb` do padrão `marketingglobal-escopo.spec.ts` para o
 * CrudService (o factory lança se alguém tentar abrir conexão).
 */
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { ForbiddenException } from "@nestjs/common"
import type { ConfigService } from "@nestjs/config"
import { getTableName } from "drizzle-orm"
import { coletarTabelas } from "@biblioteca-global/schema-tools"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import * as schemaMarketingglobal from "../../../../../../projects/marketingglobal/schema"

import * as auditSqlModule from "../../../common/logs/audit-sql"
import {
  SQL_INSERIR_AUDIT_LOG,
  type EventoAuditoriaLog,
} from "../../../common/logs/audit-sql"
import { MemoriaFilaRepositorio } from "../../../common/fila"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../../orquestrador/adapters/registry"
import { EnfileiradorService } from "../../orquestrador/enfileirador.service"
import { ResolvedorFilasMemoria } from "../../orquestrador/fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../../orquestrador/jobs-orquestrador.repositorio"
import { CrudService } from "../../crud/crud.service"
import { MarketingglobalEscopo, SLUG_MARKETINGGLOBAL } from "../../crud/escopo/marketingglobal.escopo"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { SchemaRegistry } from "../../crud/schema-registry"
import { RealtimeService } from "../../realtime/realtime.service"
import {
  ACAO_PECA_APROVADA,
  ACAO_PECA_RECUSADA,
  RepositorioAprovacaoMemoria,
  RepositorioAprovacaoMySql,
  ESTADOS_GATE,
  type ResolvedorDeAprovacao,
} from "../aprovacao.repositorio"
import {
  AprovacaoService,
  ErroComentarioObrigatorio,
} from "../aprovacao.service"

// ── fixtures ────────────────────────────────────────────────────────────────

const ATOR = "Alexandre"
const FEEDBACK = "trocar a paleta para teal e aumentar contraste do título"

/** Linha `pecas` no formato cru do MySQL (colunas snake_case do schema.ts). */
function linhaBrutaPeca(
  id: number,
  sobre: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id,
    brief_id: 10,
    rev: 1,
    formato: "arte",
    status: "pronta",
    canal_id: 3,
    artefinal_url: `https://storage.exemplo/peca-${String(id)}/rev_1.png`,
    metadados: {
      prompt: "gato astronauta sobre lua teal",
      custo: { estimadoCentavos: 40, realCentavos: 38 },
    },
    auto_publish_allowed: 0,
    peca_origem_id: null,
    ...sobre,
  }
}

// ── espelho SQL (ExecutorSql fake, mesma superfície do cofre) ───────────────

interface ChamadaSql {
  sql: string
  params: unknown[]
}

class EspelhoSql {
  readonly chamadas: ChamadaSql[] = []
  readonly linhasPeca = new Map<number, Record<string, unknown>>()
  private proximoIdPeca = 5000

  constructor(seed: Record<string, unknown>[]) {
    for (const linha of seed) this.linhasPeca.set(Number(linha.id), linha)
  }

  /** Toda escrita de audit_log desta classe é INSERT; nada ementa trilha. */
  readonly insertsAudit: Array<EventoAuditoriaLog & { payloadJson: string }> = []
  readonly insertsComentario: Array<Record<string, unknown>> = []

  async execute(sql: string, params: readonly unknown[] = []): Promise<[unknown[], unknown]> {
    this.chamadas.push({ sql, params: [...params] })
    const texto = sql.replace(/\s+/g, " ").trim()

    if (/^SELECT/i.test(texto)) {
      if (/FROM pecas WHERE id IN/i.test(texto)) {
        const linhas = params
          .map((p) => this.linhasPeca.get(Number(p)))
          .filter((l): l is Record<string, unknown> => Boolean(l))
        return [linhas, {}]
      }
      const alvo = this.linhasPeca.get(Number(params[0]))
      return [alvo ? [alvo] : [], {}]
    }

    if (/^UPDATE pecas SET status = 'aprovada'/i.test(texto)) {
      const ids = params.slice(0, params.length - ESTADOS_GATE.length)
      let afetadas = 0
      for (const id of ids) {
        const linha = this.linhasPeca.get(Number(id))
        if (linha && ESTADOS_GATE.includes(String(linha.status) as never)) {
          linha.status = "aprovada"
          afetadas += 1
        }
      }
      return [{ affectedRows: afetadas }, {}]
    }

    if (/^UPDATE pecas SET status = 'cancelado'/i.test(texto)) {
      const linha = this.linhasPeca.get(Number(params[0]))
      const ok = Boolean(linha && ESTADOS_GATE.includes(String(linha.status) as never))
      if (linha && ok) linha.status = "cancelado"
      return [{ affectedRows: ok ? 1 : 0 }, {}]
    }

    if (/^UPDATE pecas SET status = 'falho'/i.test(texto)) {
      const linha = this.linhasPeca.get(Number(params[1]))
      const ok = Boolean(linha && linha.status === "fila")
      if (linha && ok) linha.status = "falho"
      return [{ affectedRows: ok ? 1 : 0 }, {}]
    }

    if (/^UPDATE pecas SET auto_publish_allowed/i.test(texto)) {
      const linha = this.linhasPeca.get(Number(params[1]))
      if (linha) linha.auto_publish_allowed = Number(params[0])
      return [{ affectedRows: linha ? 1 : 0 }, {}]
    }

    if (/^INSERT INTO audit_log/i.test(texto)) {
      const [ator, acao, entidade, entidadeId, payload] = params as [
        string,
        string,
        string,
        number,
        string,
      ]
      this.insertsAudit.push({ ator, acao, entidade, entidadeId, payloadJson: payload })
      return [{ insertId: this.insertsAudit.length }, {}]
    }

    if (/^INSERT INTO comentarios_peca/i.test(texto)) {
      const [pecaId, autor, textoComentario] = params as [number, string, string]
      this.insertsComentario.push({ pecaId, autor, texto: textoComentario })
      return [{ insertId: this.insertsComentario.length }, {}]
    }

    if (/^INSERT INTO pecas/i.test(texto)) {
      const [briefId, rev, formato, canalId, metadados, pecaOrigemId] = params as [
        number,
        number,
        string,
        number | null,
        string,
        number,
      ]
      const id = this.proximoIdPeca++
      this.linhasPeca.set(id, {
        id,
        brief_id: briefId,
        rev,
        formato,
        status: "fila",
        canal_id: canalId,
        artefinal_url: null,
        metadados: JSON.parse(metadados) as Record<string, unknown>,
        auto_publish_allowed: 0,
        peca_origem_id: pecaOrigemId,
      })
      return [{ insertId: id }, {}]
    }

    return [{ affectedRows: 0 }, {}]
  }

  /** Prova runtime da imutabilidade: nenhuma chamada SQL mutou a trilha. */
  semMutacaoDeAuditLog(): void {
    for (const chamada of this.chamadas) {
      expect(chamada.sql).not.toMatch(/UPDATE\s+`?audit_log`?/i)
      expect(chamada.sql).not.toMatch(/DELETE\s+FROM\s+`?audit_log`?/i)
      expect(chamada.sql).not.toMatch(/TRUNCATE\s+`?audit_log`?/i)
    }
  }

  chamadasQueEscrevemEm(tabela: string): ChamadaSql[] {
    const rx = new RegExp(`^(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+\`?${tabela}\`?`, "i")
    return this.chamadas.filter((c) => rx.test(c.sql.replace(/\s+/g, " ").trim()))
  }
}

// ── harness do gate em camada MySQL (espelho) ──────────────────────────────

interface CenarioSql {
  espelho: EspelhoSql
  service: AprovacaoService
  fila: MemoriaFilaRepositorio
  jobs: RepositorioJobsOrquestradorMemoria
}

async function cenarioSql(seed: Record<string, unknown>[]): Promise<CenarioSql> {
  const espelho = new EspelhoSql(seed)
  const repo = new RepositorioAprovacaoMySql(espelho)
  const resolvedor: ResolvedorDeAprovacao = {
    paraProjeto: async () => repo,
  }
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  await provedores.inserir({
    nome: "stub-img",
    tipo: "image",
    endpoint: "https://stub.exemplo/img",
    custoUnitarioCentavos: 12,
    unidadeCusto: "imagem",
  })
  await provedores.inserir({
    nome: "stub-llm",
    tipo: "llm",
    endpoint: "https://stub.exemplo/chat",
    custoUnitarioCentavos: 40,
    unidadeCusto: "chamada",
  })
  const cofre: ResolvedorDeCredenciais = {
    resolverPonteiro: async () => "stub-sem-cofre",
  }
  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre),
  )
  return {
    espelho,
    service: new AprovacaoService(resolvedor, enfileirador),
    fila,
    jobs,
  }
}

// ── harness do CRUD genérico (barreira de escrita em audit_log) ─────────────

const TABELAS = coletarTabelas(
  schemaMarketingglobal as unknown as Record<string, unknown>,
) as unknown as Record<string, MySqlTable>

/** Factory que explode se o CRUD tentar abrir conexão antes do veto. */
function crudSemDb(): CrudService {
  const registry: SchemaRegistry = {
    tabelasDoProjeto: (slug: string) => (slug === SLUG_MARKETINGGLOBAL ? TABELAS : undefined),
    projetosCarregados: () => [SLUG_MARKETINGGLOBAL],
  }
  const factory = {
    obter: async () => {
      throw new Error("SENTINELA: o CRUD abriu conexão — o veto veio tarde demais")
    },
  } as unknown as ProjectDbFactory
  const configService = { get: () => undefined } as unknown as ConfigService
  return new CrudService(registry, factory, configService, new RealtimeService(), [
    new MarketingglobalEscopo(),
  ])
}

function projetoMg(perfil: "admin" | "gerente" | "operador" | "visualizador"): ProjetoResumo {
  return { id: 8709, nome: "Marketing Global", slug: SLUG_MARKETINGGLOBAL, perfil }
}

function eh4xx(erro: unknown): boolean {
  const status = (erro as { getStatus?: () => number }).getStatus?.() ?? 0
  return status >= 400 && status < 500
}

// ============================================================================
// 1. UC-03 em camada SQL: 8 aprovações em 1 clique = exatamente 8 INSERTs
// ============================================================================

describe("UC-03 em camada SQL — 8 aprovações em 1 clique produzem 8 INSERTs de auditoria", () => {
  it("8 peças `pronta` → 1 SELECT de pré-validação, 1 UPDATE atômico, 8 INSERTs em audit_log, 0 mutações da trilha", async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8]
    const { espelho, service } = await cenarioSql(
      ids.map((id) => linhaBrutaPeca(id)),
    )

    const saida = await service.aprovarLote({ projetoId: 1, pecaIds: ids, ator: ATOR })
    expect(saida).toEqual({ aprovadas: 8, pecaIds: ids })

    // contagem exata de INSERTs de auditoria para 8 aprovações em 1 clique
    const inserts = espelho.chamadasQueEscrevemEm("audit_log")
    expect(inserts).toHaveLength(8)
    expect(espelho.insertsAudit).toHaveLength(8)

    // um único UPDATE atômico de estado (N peças, 1 escrita) e nada além dele
    const updatesPecas = espelho.chamadasQueEscrevemEm("pecas")
    expect(updatesPecas).toHaveLength(1)
    expect(updatesPecas[0]?.sql).toMatch(/status = 'aprovada'/)
    expect(espelho.chamadasQueEscrevemEm("comentarios_peca")).toHaveLength(0)

    // cada entrada carrega ator / entidade / entidade_id / payload (rev+custo)
    for (let i = 0; i < 8; i += 1) {
      const registro = espelho.insertsAudit[i]!
      expect(registro.ator).toBe(ATOR)
      expect(registro.acao).toBe(ACAO_PECA_APROVADA)
      expect(registro.entidade).toBe("pecas")
      expect(registro.entidadeId).toBe(ids[i])
      const payload = JSON.parse(registro.payloadJson) as Record<string, unknown>
      expect(payload).toMatchObject({
        rev: 1,
        formato: "arte",
        custo: { estimadoCentavos: 40, realCentavos: 38 },
      })
    }
    expect(new Set(espelho.insertsAudit.map((a) => a.entidadeId)).size).toBe(8)

    // estado final lido do "banco": 8 aprovada
    for (const id of ids) expect(espelho.linhasPeca.get(id)?.status).toBe("aprovada")

    // runtime: nenhuma chamada SQL desta spec mutou a trilha
    espelho.semMutacaoDeAuditLog()
  })

  it("lote com peça fora do gate → 409 de negócio e NENHUMA escrita SQL", async () => {
    const { espelho, service } = await cenarioSql([
      linhaBrutaPeca(1),
      linhaBrutaPeca(2, { status: "gerando" }),
    ])
    await expect(
      service.aprovarLote({ projetoId: 1, pecaIds: [1, 2], ator: ATOR }),
    ).rejects.toThrow(/lote recusado/)
    expect(espelho.chamadas.filter((c) => /^(INSERT|UPDATE|DELETE)/i.test(c.sql.trim()))).toHaveLength(0)
    expect(espelho.linhasPeca.get(1)?.status).toBe("pronta")
  })
})

// ============================================================================
// 2. CRUD genérico: PATCH/DELETE (e POST) em audit_log respondem 4xx
// ============================================================================

describe("CRUD genérico não muta audit_log — barreira 4xx antes do banco (REQ-NF-006)", () => {
  const perfis = ["admin", "gerente", "operador", "visualizador"] as const

  it("update (PUT/PATCH /:slug/audit_log/:id) → 403 para todos os perfis, sem abrir conexão", async () => {
    const service = crudSemDb()
    for (const perfil of perfis) {
      let erro: unknown = null
      try {
        await service.atualizar(projetoMg(perfil), "audit_log", 1, { acao: "x" })
      } catch (e) {
        erro = e
      }
      expect(erro, perfil).toBeInstanceOf(ForbiddenException)
      expect((erro as ForbiddenException).getStatus(), perfil).toBe(403)
      expect(eh4xx(erro), perfil).toBe(true)
    }
  })

  it("delete (DELETE /:slug/audit_log/:id) → 403 inclusive para admin, sem abrir conexão", async () => {
    const service = crudSemDb()
    for (const perfil of perfis) {
      await expect(service.remover(projetoMg(perfil), "audit_log", 1)).rejects.toBeInstanceOf(
        ForbiddenException,
      )
    }
  })

  it("create (POST /:slug/audit_log) → 403; mensagem nomeia a trilha somente leitura", async () => {
    const service = crudSemDb()
    await expect(
      service.criar(projetoMg("admin"), "audit_log", { acao: "login", entidade: "briefs" }),
    ).rejects.toThrow(/audit_log é somente leitura/)
  })

  it("o veto vem da extensão de escopo keyed por slug — leitura segue sem veto", () => {
    const extensao = new MarketingglobalEscopo()
    expect(extensao.slug).toBe(SLUG_MARKETINGGLOBAL)
    const tabela = getTableName(TABELAS["audit_log"]!)
    expect(tabela).toBe("audit_log")
    for (const operacao of ["create", "update", "delete"] as const) {
      expect(extensao.operacaoBloqueada("audit_log", operacao)).toMatch(/somente leitura/)
    }
    // não há verbete de bloqueio para leitura — a trilha é consultável
    expect(extensao.condicaoLeitura("audit_log", TABELAS["audit_log"]!, {
      organizacaoId: 0,
      colaboradorId: 0,
      perfil: "sessao",
    })).toBeUndefined()
  })
})

// ============================================================================
// 3. Recusa: sem comentário = zero SQL; com comentário = rev_2 com feedback
// ============================================================================

describe("recusa em camada SQL — comentário obrigatório e rev_2 instruída", () => {
  it("comentario vazio/ausente → ErroComentarioObrigatorio e ZERO chamadas SQL (nenhuma rev+1, nenhum job, nenhum log)", async () => {
    const { espelho, service, fila } = await cenarioSql([linhaBrutaPeca(42)])

    await expect(
      service.recusar({ projetoId: 1, pecaId: 42, comentario: "   ", ator: ATOR }),
    ).rejects.toBeInstanceOf(ErroComentarioObrigatorio)
    await expect(
      service.recusar({ projetoId: 1, pecaId: 42, comentario: "", ator: ATOR }),
    ).rejects.toBeInstanceOf(ErroComentarioObrigatorio)

    expect(espelho.chamadas).toHaveLength(0)
    expect(espelho.linhasPeca.size).toBe(1) // nenhuma peça rev+1 criada
    expect(await fila.listarPorBrief(10)).toHaveLength(0) // nenhum job
    expect(espelho.insertsAudit).toHaveLength(0)
  })

  it("comentario válido → INSERT da derivada rev_2 com feedback + peca_origem_id, job com o texto, 1 peca_recusada", async () => {
    const { espelho, service, fila, jobs } = await cenarioSql([linhaBrutaPeca(42)])

    const saida = await service.recusar({
      projetoId: 1,
      pecaId: 42,
      comentario: FEEDBACK,
      ator: ATOR,
    })

    // peça derivada rev_2 gravada por INSERT único com peca_origem_id → original
    const insertsPeca = espelho.chamadasQueEscrevemEm("pecas")
    const insertDerivada = insertsPeca.find((c) => /^INSERT INTO pecas/i.test(c.sql.trim()))
    expect(insertDerivada).toBeDefined()
    const params = insertDerivada!.params as [number, number, string, number | null, string, number]
    expect(params[1]).toBe(2) // rev da derivada = rev+1
    expect(params[5]).toBe(42) // vínculo peca_origem_id → original
    const metadados = JSON.parse(params[4]) as {
      correcao: { comentario: string; pecaOrigemId: number; revAnterior: number }
    }
    expect(metadados.correcao.comentario).toBe(FEEDBACK)
    expect(metadados.correcao.pecaOrigemId).toBe(42)
    expect(metadados.correcao.revAnterior).toBe(1)
    // auto_publish_allowed nasce false no INSERT (literal `false` na SQL do repo)
    expect(insertDerivada!.sql).toMatch(/'fila',\s*\?,\s*\?,\s*false/)
    expect(espelho.linhasPeca.get(saida.pecaDerivadaId)?.auto_publish_allowed).toBe(0)

    // comentário do revisor entrou em comentarios_peca (1 INSERT)
    const insertsComentario = espelho.chamadasQueEscrevemEm("comentarios_peca")
    expect(insertsComentario).toHaveLength(1)
    expect(espelho.insertsComentario[0]).toMatchObject({ pecaId: 42, texto: FEEDBACK })

    // original saiu do gate como `cancelado` (UPDATE condicional, rev 1 intacta)
    expect(espelho.linhasPeca.get(42)?.status).toBe("cancelado")
    expect(espelho.linhasPeca.get(42)?.rev).toBe(1)

    // job de regeneração enfileirado com o feedback injetado no prompt/entrada
    expect(saida.jobId).not.toBeNull()
    const job = await fila.obterJob(saida.jobId!)
    expect(job?.tipo).toBe("imagem")
    expect(job?.rev).toBe(2)
    const detalhe = jobs.ver(saida.jobId!)!
    expect(detalhe.detalhe.prompt).toContain(FEEDBACK)
    expect(detalhe.detalhe.prompt).toContain("gato astronauta") // prompt-base preservado
    expect(detalhe.detalhe.entrada).toMatchObject({
      pecaId: saida.pecaDerivadaId,
      rev: 2,
      correcao: { comentario: FEEDBACK, pecaOrigemId: 42 },
    })

    // auditoria: exatamente 1 INSERT `peca_recusada` da original (append-only)
    expect(espelho.insertsAudit).toHaveLength(1)
    expect(espelho.insertsAudit[0]).toMatchObject({
      ator: ATOR,
      acao: ACAO_PECA_RECUSADA,
      entidade: "pecas",
      entidadeId: 42,
    })
    expect(JSON.parse(espelho.insertsAudit[0]!.payloadJson)).toMatchObject({
      rev: 1,
      pecaDerivadaId: saida.pecaDerivadaId,
      novaRev: 2,
    })

    espelho.semMutacaoDeAuditLog()
  })

  it("alteração de auto-publish via gate → UPDATE da flag + 1 INSERT de auditoria (nunca UPDATE na trilha)", async () => {
    const { espelho, service } = await cenarioSql([linhaBrutaPeca(7)])
    const saida = await service.alterarAutoPublish({
      projetoId: 1,
      pecaId: 7,
      ativo: true,
      ator: "admin@global",
    })
    expect(saida.autoPublishAllowed).toBe(true)
    expect(espelho.linhasPeca.get(7)?.auto_publish_allowed).toBe(1)
    expect(espelho.insertsAudit).toHaveLength(1)
    expect(espelho.insertsAudit[0]!.acao).toBe("auto_publish_alterado")
    expect(espelho.chamadasQueEscrevemEm("audit_log")).toHaveLength(1)
    espelho.semMutacaoDeAuditLog()
  })
})

// ============================================================================
// 4. Ausência de caminho de mutação no código (scan estático + superfície)
// ============================================================================

const FONTES_MODULOS_MG = [
  "apps/api/src/modules/aprovacao",
  "apps/api/src/common/logs",
  "apps/api/src/modules/orquestrador",
  "apps/api/src/modules/crud/escopo",
  "projects/marketingglobal",
]

function listarFontesTs(dir: string, raiz = process.cwd()): string[] {
  const absoluto = resolve(raiz, dir)
  const out: string[] = []
  const pilha = [absoluto]
  while (pilha.length > 0) {
    const atual = pilha.pop()!
    for (const entrada of readdirSync(atual)) {
      const caminho = join(atual, entrada)
      const stat = statSync(caminho)
      if (stat.isDirectory()) {
        // specs podem conter as regexs proibidas como LITERAL de teste;
        // migrations/DDL não são fontes de módulos.
        if (entrada === "__tests__" || entrada === "migrations" || entrada === "node_modules") {
          continue
        }
        pilha.push(caminho)
      } else if (
        /\.(ts|tsx)$/.test(entrada) &&
        !/\.(spec|test)\.tsx?$/.test(entrada)
      ) {
        out.push(caminho)
      }
    }
  }
  return out
}

describe("nenhum módulo do Marketing Global contém UPDATE/DELETE em audit_log", () => {
  it("scan estático dos fontes .ts/.tsx: regex proíbe 'UPDATE audit_log' e 'DELETE FROM audit_log'", () => {
    const arquivos = FONTES_MODULOS_MG.flatMap((dir) => listarFontesTs(dir))
    // sanidade: o scan efetivamente varreu os módulos (não voltou vazio)
    expect(arquivos.length).toBeGreaterThanOrEqual(30)
    const obrigatorias = [
      "apps/api/src/modules/aprovacao/aprovacao.repositorio.ts",
      "apps/api/src/modules/aprovacao/aprovacao.service.ts",
      "apps/api/src/common/logs/audit-sql.ts",
      "apps/api/src/modules/crud/escopo/marketingglobal.escopo.ts",
      "apps/api/src/modules/orquestrador/guardrails-worker.ts",
      "projects/marketingglobal/schema.ts",
    ].map((rel) => resolve(process.cwd(), rel))
    for (const arquivo of obrigatorias) {
      expect(arquivos, arquivo).toContain(arquivo)
    }
    for (const arquivo of arquivos) {
      const fonte = readFileSync(arquivo, "utf8")
      expect(fonte, arquivo).not.toMatch(/UPDATE\s+`?audit_log`?/i)
      expect(fonte, arquivo).not.toMatch(/DELETE\s+FROM\s+`?audit_log`?/i)
    }
  })

  it("superfície dos repositórios de aprovação não expõe método de mutação da trilha", () => {
    for (const classe of [RepositorioAprovacaoMySql, RepositorioAprovacaoMemoria]) {
      const nomes = Object.getOwnPropertyNames(classe.prototype as unknown)
      expect(nomes).toContain("registrarAudit")
      for (const nome of nomes) {
        expect(nome, nome).not.toMatch(/(update|delete|remover|apagar|truncar|drop).*audit/i)
        expect(nome, nome).not.toMatch(/audit.*(update|delete)/i)
      }
    }
  })

  it("o módulo compartilhado de audit-sql só exporta INSERT", () => {
    for (const nome of Object.keys(auditSqlModule)) {
      expect(nome, nome).not.toMatch(/(upd|del|apag|remov|trunc|drop)/i)
    }
    expect(auditSqlModule).toHaveProperty("SQL_INSERIR_AUDIT_LOG")
    expect(auditSqlModule).toHaveProperty("inserirAuditLog")
  })
})

// ============================================================================
// 5. "quando" de cada entrada — timestamp é do banco, sem caminho de escrita
// ============================================================================

describe("audit_log.em (quando) nasce do banco em todo INSERT", () => {
  const schema = readFileSync(
    resolve(process.cwd(), "projects/marketingglobal/schema.ts"),
    "utf8",
  )
  const migration = readFileSync(
    resolve(
      process.cwd(),
      "projects/marketingglobal/migrations/0000_naive_ozymandias.sql",
    ),
    "utf8",
  )

  it("schema declara `em` timestamp NOT NULL defaultNow; DDL declara DEFAULT (now())", () => {
    expect(schema).toMatch(/em:\s*timestamp\("em"\)\.notNull\(\)\.defaultNow\(\)/)
    const bloco = migration.slice(migration.indexOf("CREATE TABLE `audit_log`"))
    expect(bloco.slice(0, 600)).toMatch(/`em` timestamp NOT NULL DEFAULT \(now\(\)\)/)
  })

  it("o INSERT canônico não nomeia a coluna `em` — toda linha ganha when do banco e não há como sobrescrevê-la pela trilha", async () => {
    expect(SQL_INSERIR_AUDIT_LOG).toMatch(/INSERT INTO audit_log/i)
    expect(SQL_INSERIR_AUDIT_LOG).not.toMatch(/\bem\b/)
    // chamada direta do helper: 1 linha com os 5 campos nomeados, nada de timestamp no client
    const espelho = new EspelhoSql([])
    await auditSqlModule.inserirAuditLog(espelho, {
      ator: ATOR,
      acao: "teste",
      entidade: "pecas",
      entidadeId: 1,
    })
    expect(espelho.insertsAudit).toHaveLength(1)
    expect(espelho.insertsAudit[0]!.payloadJson).toBe("{}") // payload nunca NULL
    expect(espelho.chamadas[0]!.params).toHaveLength(5)
  })
})
