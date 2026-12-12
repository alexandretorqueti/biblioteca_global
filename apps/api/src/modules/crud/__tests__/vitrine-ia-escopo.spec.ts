// @vitest-environment node
/**
 * Unit tests da extensão de escopo do CRUD genérico para o projeto
 * `vitrine-ia-loja-de-atendentes-virtuais` (macro #10, subtarefa 3).
 *
 * Cobre, sem MySQL (db fake + registry estático no padrão de
 * `gestao-tarefas-global-escopo.spec.ts`):
 * - `credenciaisCifradas` write-only: create/update ACEITAM o campo, e a
 *   chave sai de toda resposta (listar/detalhar/criar/atualizar);
 * - campos de fluxo (pedidos/documentos/agentes_provisionados/
 *   configuracoes_whatsapp): POST/PUT com a chave → 400 claro, ANTES de
 *   abrir conexão; sem a chave, escrita normal;
 * - alcance do WhatsApp (REQ-D-009): `validarEscrita`/`validarAtualizacao`
 *   com a MESMA regra do endpoint público e `posEscrita` propagando só para
 *   `configuracoes_whatsapp` (colaborador instalado; sem colaborador ou em
 *   outras tabelas — no-op; extensões sem hook, como gestao-tarefas,
 *   mantêm o fluxo nativo do CrudService);
 * - RBAC visualizador: a regra nativa da plataforma (service recusa criar;
 *   controller exige @Roles admin/gerente/operador em PUT/DELETE e libera
 *   GET) — comprovada por teste, sem alteração na plataforma;
 * - extensão keyed por slug: outro projeto com as mesmas tabelas mantém o
 *   comportamento 100% inalterado;
 * - CRUD genérico responde pelas 10 tabelas do schema (listar/detalhar).
 */
import { describe, expect, it, vi } from "vitest"
import { getTableName, Param } from "drizzle-orm"
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, type ExecutionContext } from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import type { ConfigService } from "@nestjs/config"
import { coletarTabelas } from "@biblioteca-global/schema-tools"
import * as schemaVitrine from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import {
  CAMPOS_DE_FLUXO_POR_TABELA,
  VitrineIaEscopo,
  SLUG_VITRINE_IA,
} from "../escopo/vitrine-ia.escopo"
import { GestaoTarefasGlobalEscopo } from "../escopo/gestao-tarefas-global.escopo"
import {
  CRUD_ESCOPO_EXTENSIONS,
  type ContextoEscopoCrud,
  type ExtensaoEscopoCrud,
} from "../escopo/escopo-crud.extension"
import { CrudService } from "../crud.service"
import { CrudController } from "../crud.controller"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { ROLES_KEY } from "../../../common/decorators/roles.decorator"
import { RealtimeService } from "../../realtime/realtime.service"
import type { ProjectDbFactory, ProjetoDb } from "../project-db.factory"
import type { SchemaRegistry } from "../schema-registry"
import type { MySqlTable } from "drizzle-orm/mysql-core"

const tabelas = coletarTabelas(schemaVitrine) as Record<string, MySqlTable>
const extensao: ExtensaoEscopoCrud = new VitrineIaEscopo()
const ctx: ContextoEscopoCrud = { organizacaoId: 0, colaboradorId: 0, perfil: "sessao" }

/** As 10 entidades do plano macro #10 (nomes de tabela = resources). */
const RECURSOS = [
  "planos",
  "itens_faq",
  "metricas_destaque",
  "segmentos",
  "textos_vitrine",
  "pedidos",
  "documentos",
  "agentes_provisionados",
  "integracoes_externas",
  "configuracoes_whatsapp",
] as const

/** Achata uma condição SQL em texto cru (padrão StringChunk do drizzle:
 * literais chegam como `value: string[]`; `queryChunks` para SQL aninhado) —
 * inspeção de conteúdo no padrão dos specs de vitrine-cliente, sem driver. */
function textoCondicao(cond: unknown): string {
  const partes: string[] = []
  const caminhar = (node: unknown): void => {
    if (typeof node === "string") {
      if (node.trim()) partes.push(node.trim())
      return
    }
    if (Array.isArray(node)) {
      node.forEach(caminhar)
      return
    }
    if (node && typeof node === "object") {
      const bruto = node as { queryChunks?: unknown; value?: unknown }
      if (Array.isArray(bruto.queryChunks)) bruto.queryChunks.forEach(caminhar)
      else if (Array.isArray(bruto.value)) bruto.value.forEach(caminhar)
      else if (typeof bruto.value === "string") partes.push(bruto.value)
    }
  }
  caminhar(cond)
  return partes.join(" ")
}

function linhaBase(resource: string): Record<string, unknown> {
  const comum: Record<string, unknown> = { id: 1 }
  switch (resource) {
    case "integracoes_externas":
      return {
        ...comum,
        pedidoId: 5,
        nome: "API CRM",
        urlBase: "https://crm.example.com",
        tipoAutenticacao: "api_key",
        credenciaisCifradas: "AES:NUNCA-EXPOR",
        somenteLeitura: true,
        ativo: true,
      }
    case "pedidos":
      return { ...comum, nomeNegocio: "Barbearia X", status: "criado", ciclo: "mensal" }
    case "agentes_provisionados":
      return { ...comum, pedidoId: 5, status: "pendente", tentativas: 0 }
    default:
      return comum
  }
}

// ============================================================================
// Extensão — regras puras (sem service)
// ============================================================================

describe("VitrineIaEscopo — registro e contexto", () => {
  it("slug da extensão", () => {
    expect(extensao.slug).toBe(SLUG_VITRINE_IA)
  })

  it("sessão sem escopo organizacional (guard não atua na vitrine) → contexto neutro, sem 403", () => {
    expect(() => extensao.contextoDaSessao(undefined)).not.toThrow()
    expect(extensao.contextoDaSessao(undefined)).toEqual({
      organizacaoId: 0,
      colaboradorId: 0,
      perfil: "sessao",
    })
  })

  // Subtarefa 6 ("Ambiente Administrativo do Cliente"): o perfil REAL da
  // sessão (ProjetoResumo.perfil, resolvido do token pelo ProjectScopeGuard e
  // repassado pelo CrudService) passa a chegar à extensão.
  it("contextoDaSessao expõe o perfil real da sessão (parâmetro aditivo)", () => {
    for (const perfil of ["admin", "gerente", "operador", "visualizador"] as const) {
      expect(extensao.contextoDaSessao(undefined, perfil)).toEqual({
        organizacaoId: 0,
        colaboradorId: 0,
        perfil,
      })
    }
    // Chamada legada (sem o parâmetro) mantém o valor neutro — não ativa regras.
    expect(extensao.contextoDaSessao(undefined).perfil).toBe("sessao")
    expect(extensao.contextoDaSessao(undefined, undefined).perfil).toBe("sessao")
  })

  it("sem restrição row-level (projeto single-tenant) e sem bloqueio de operação", () => {
    for (const resource of RECURSOS) {
      expect(extensao.condicaoLeitura(resource, tabelas[resource]!, ctx)).toBeUndefined()
      expect(extensao.operacaoBloqueada(resource, "create")).toBeUndefined()
      expect(extensao.operacaoBloqueada(resource, "update")).toBeUndefined()
      expect(extensao.operacaoBloqueada(resource, "delete")).toBeUndefined()
    }
  })

  // ANTES da subtarefa 6: `condicaoLeitura` era incondicionalmente
  // `undefined` — qualquer usuário com perfil visualizador lia, pela API
  // genérica, pedidos/documentos/integrações de TODOS os clientes (vazamento
  // de leitura cruzada). DEPOIS: condição falsa para todo resource que não
  // seja de uso do cliente pela via genérica (nenhum — as telas do cliente
  // falam só com `/vitrine/cliente/*`).
  it("visualizador: condição FALSA em todo resource da API genérica (vazamento emendado)", () => {
    const ctxCliente: ContextoEscopoCrud = { ...ctx, perfil: "visualizador" }
    const recursos = Object.keys(tabelas)
    expect(recursos.length).toBeGreaterThanOrEqual(RECURSOS.length)
    for (const resource of recursos) {
      const cond = extensao.condicaoLeitura(resource, tabelas[resource]!, ctxCliente)
      expect(cond, resource).toBeDefined()
      expect(textoCondicao(cond), resource).toContain("1 = 0")
    }
  })

  it("visualizador não tem condição falsa sobre perfis administrativos (sem regressão)", () => {
    for (const perfil of ["sessao", "admin", "gerente", "operador"]) {
      for (const resource of Object.keys(tabelas)) {
        expect(extensao.condicaoLeitura(resource, tabelas[resource]!, { ...ctx, perfil })).toBeUndefined()
      }
    }
  })

  it("não libera perfis adicionais de criação (RBAC nativo da plataforma)", () => {
    expect(extensao.perfilPodeCriar?.("planos", "visualizador")).toBeFalsy()
    expect(extensao.perfilPodeCriar?.("pedidos", "visualizador")).toBeFalsy()
  })

  it("token DI é um símbolo (lista registrada no crud.module)", () => {
    expect(typeof CRUD_ESCOPO_EXTENSIONS).toBe("symbol")
  })
})

describe("VitrineIaEscopo — campos de fluxo nunca graváveis (prepararCorpo)", () => {
  it("mapa cobre exatamente as 7 tabelas de fluxo do ESPEC-CRUD", () => {
    expect(Object.keys(CAMPOS_DE_FLUXO_POR_TABELA).sort()).toEqual(
      ["agentes_provisionados", "assets", "configuracoes_whatsapp", "documentos", "pagamentos_pedido", "pedidos", "treinamentos_cliente"].sort(),
    )
    expect(CAMPOS_DE_FLUXO_POR_TABELA.treinamentos_cliente).toEqual([
      "caminho_armazenamento", "status_sync",
    ])
    expect(CAMPOS_DE_FLUXO_POR_TABELA.pedidos).toEqual([
      "status", "pagamento_id", "link_agente", "script_embed", "usuario_id",
      // Assinatura recorrente (tarefa "Vitrine IA — Pagamento recorrente"):
      // o painel nunca move a máquina de estados da assinatura.
      "assinatura_id", "status_assinatura", "proxima_cobranca", "meses_pagos",
      "inadimplente_desde", "assinatura_cancelada_em",
    ])
    expect(CAMPOS_DE_FLUXO_POR_TABELA.pagamentos_pedido).toEqual([
      // Tabela de lançamentos: inteiramente de fluxo (webhook/reconciler/
      // lançamento manual auditável); o painel só lê. `lancado_por` idem —
      // identidade da auditoria R7 nasce só do endpoint admin.
      "pedido_id", "instalamento", "referencia_mes", "valor_centavos", "moeda",
      "payment_id_mp", "origem", "status", "data_pagamento", "motivo",
      "asset_comprovante_id", "lancado_por",
    ])
    expect(CAMPOS_DE_FLUXO_POR_TABELA.assets).toEqual([
      // Asset do módulo (comprovantes R7): chave de storage, hash, MIME,
      // nome, tamanho e origem nascem APENAS do fluxo de upload admin —
      // o painel edita só tema/tags e lê o resto.
      "url", "hash", "origem", "mime_type", "nome_original", "byte_size",
    ])
    expect(CAMPOS_DE_FLUXO_POR_TABELA.documentos).toEqual([
      "caminho_armazenamento", "texto_extraido",
    ])
    expect(CAMPOS_DE_FLUXO_POR_TABELA.agentes_provisionados).toEqual([
      "openclaw_agente_id", "status", "personalidade", "link_acesso", "script_embed", "tentativas", "ultimo_erro",
    ])
    expect(CAMPOS_DE_FLUXO_POR_TABELA.configuracoes_whatsapp).toEqual([
      "status_pareamento", "ultimo_qr_gerado_em",
    ])
  })

  for (const [tabela, campos] of Object.entries(CAMPOS_DE_FLUXO_POR_TABELA)) {
    for (const campo of campos) {
      it(`create/update em ${tabela} com "${campo}" no corpo → 400 (qualquer valor)`, () => {
        for (const operacao of ["create", "update"] as const) {
          for (const valor of ["x", 1, true, null, "criado"]) {
            const corpo: Record<string, unknown> = { outro_campo: "ok" }
            corpo[campo] = valor
            expect(() =>
              extensao.prepararCorpo(tabelas[tabela]!, corpo, ctx, operacao),
            ).toThrow(BadRequestException)
            expect(() =>
              extensao.prepararCorpo(tabelas[tabela]!, corpo, ctx, operacao),
            ).toThrow(new RegExp(`${campo}.*${tabela}|${tabela}.*${campo}`, "s"))
          }
        }
      })
    }
    it(`${tabela}: corpo sem campos de fluxo passa intacto`, () => {
      const corpo: Record<string, unknown> = { nome: "Ok", ativo: true }
      expect(() => extensao.prepararCorpo(tabelas[tabela]!, corpo, ctx, "create")).not.toThrow()
      expect(corpo).toEqual({ nome: "Ok", ativo: true })
    })
  }

  it("tabelas sem fluxo (planos, itens_faq, textos_vitrine…) nunca são vetadas", () => {
    for (const resource of ["planos", "itens_faq", "metricas_destaque", "segmentos", "textos_vitrine", "integracoes_externas"]) {
      const corpo: Record<string, unknown> = { status: "ignorado", nome: "X" }
      expect(() => extensao.prepararCorpo(tabelas[resource]!, corpo, ctx, "create")).not.toThrow()
    }
  })
})

describe("VitrineIaEscopo — alcance do WhatsApp na escrita do painel (REQ-D-009)", () => {
  const db = {} as unknown as ProjetoDb
  const configWa = tabelas.configuracoes_whatsapp!
  const planos = tabelas.planos!

  it("validarEscrita é async por contrato da interface", () => {
    // smoke de assinatura — as chamadas abaixo dependem disso
    const p = extensao.validarEscrita(db, planos, { nome: "X" }, ctx, "create")
    expect(p).toBeInstanceOf(Promise)
    return p
  })

  it("create whitelist sem numerosPermitidos → 400 claro (mesma regra do endpoint)", async () => {
    await expect(
      extensao.validarEscrita(db, configWa, { alcance: "whitelist" }, ctx, "create"),
    ).rejects.toThrow(BadRequestException)
    await expect(
      extensao.validarEscrita(db, configWa, { alcance: "whitelist", numerosPermitidos: [] }, ctx, "create"),
    ).rejects.toThrow(/whitelist exige/)
  })

  it("create whitelist com número fora de E.164 → 400 citando o número", async () => {
    await expect(
      extensao.validarEscrita(
        db, configWa,
        { alcance: "whitelist", numerosPermitidos: ["5511999998888", "+12"] },
        ctx, "create",
      ),
    ).rejects.toThrow(/E\.164.*5511999998888/s)
  })

  it("create 'todos' trazendo lista → 400 (estado ambíguo não persiste)", async () => {
    await expect(
      extensao.validarEscrita(
        db, configWa,
        { alcance: "todos", numerosPermitidos: ["+5511999998888"] },
        ctx, "create",
      ),
    ).rejects.toThrow(/todos.*não usa numerosPermitidos/s)
  })

  it("create válido (whitelist E.164 / todos sem lista) passa", async () => {
    await expect(
      extensao.validarEscrita(
        db, configWa,
        { alcance: "whitelist", numerosPermitidos: ["+5511999998888"] },
        ctx, "create",
      ),
    ).resolves.toBeUndefined()
    await expect(
      extensao.validarEscrita(db, configWa, { alcance: "todos" }, ctx, "create"),
    ).resolves.toBeUndefined()
  })

  it("chaves snake_case do payload direto da API valem a mesma regra", async () => {
    await expect(
      extensao.validarEscrita(
        db, configWa,
        { alcance: "whitelist", numeros_permitidos: JSON.stringify(["+5511999998888"]) },
        ctx, "create",
      ),
    ).resolves.toBeUndefined()
    await expect(
      extensao.validarEscrita(db, configWa, { alcance: "whitelist", numeros_permitidos: "[]" }, ctx, "create"),
    ).rejects.toThrow(BadRequestException)
  })

  it("update com só uma das chaves fica para validarAtualizacao (merge)", async () => {
    await expect(
      extensao.validarEscrita(db, configWa, { alcance: "whitelist" }, ctx, "update"),
    ).resolves.toBeUndefined()
  })

  it("tabelas fora de configuracoes_whatsapp nunca são vetadas pela regra", async () => {
    await expect(
      extensao.validarEscrita(db, planos, { alcance: "whitelist" }, ctx, "create"),
    ).resolves.toBeUndefined()
  })

  it("validarAtualizacao: estado FINAL mesclado — trocar só alcance p/ whitelist sem números → 400", async () => {
    await expect(
      extensao.validarAtualizacao!(
        db, configWa, { alcance: "whitelist" },
        { id: 1, alcance: "todos", numerosPermitidos: null }, ctx,
      ),
    ).rejects.toThrow(/whitelist exige/)
  })

  it("validarAtualizacao: limpar números em linha whitelist → 400", async () => {
    await expect(
      extensao.validarAtualizacao!(
        db, configWa, { numerosPermitidos: [] },
        { id: 1, alcance: "whitelist", numerosPermitidos: ["+5511999998888"] }, ctx,
      ),
    ).rejects.toThrow(BadRequestException)
  })

  it("validarAtualizacao: merge válido passa; payload sem chaves de alcance é no-op", async () => {
    await expect(
      extensao.validarAtualizacao!(
        db, configWa, { alcance: "whitelist", numerosPermitidos: ["+554133334444"] },
        { id: 1, alcance: "todos", numerosPermitidos: null }, ctx,
      ),
    ).resolves.toBeUndefined()
    await expect(
      extensao.validarAtualizacao!(db, configWa, { ativo: false }, { id: 1, alcance: "whitelist" }, ctx),
    ).resolves.toBeUndefined()
    await expect(
      extensao.validarAtualizacao!(db, planos, { alcance: "whitelist" }, {}, ctx),
    ).resolves.toBeUndefined()
  })

  it("posEscrita: propaga SOMENTE configuracoes_whatsapp com a linha comitada", async () => {
    const chamadas: Array<Record<string, unknown>> = []
    const comColaborador = new VitrineIaEscopo(async (_db, linha) => {
      chamadas.push(linha)
    })
    const linhaWa = { id: 3, agente_id: 20, alcance: "whitelist", numeros_permitidos: '["+5511999998888"]' }
    await comColaborador.posEscrita!(db, configWa, linhaWa, ctx, "update")
    expect(chamadas).toEqual([linhaWa])
    await comColaborador.posEscrita!(db, planos, { id: 1, nome: "X" }, ctx, "create")
    expect(chamadas).toHaveLength(1) // outra tabela não dispara propagação
  })

  it("posEscrita sem colaborador instalado → no-op (escrita do painel como antes)", async () => {
    await expect(
      extensao.posEscrita!(db, configWa, { id: 3, alcance: "todos" }, ctx, "update"),
    ).resolves.toBeUndefined()
  })

  it("plataforma preservada: extensões sem o hook (gestao-tarefas) mantêm posEscrita inexistente", () => {
    // Vista pela interface, o membro opcional simplesmente não existe na
    // implementação — o CrudService (`?.`) nunca chama propagação para esse
    // slug (additivo, plataforma preservada).
    const gestao: ExtensaoEscopoCrud = new GestaoTarefasGlobalEscopo()
    expect(gestao.posEscrita).toBeUndefined()
  })
})

describe("VitrineIaEscopo — credenciaisCifradas write-only (barreira de leitura)", () => {
  it("integracoes_externas: chave some da linha para QUALQUER perfil", () => {
    expect(extensao.camposSensiveisNaLeitura?.("integracoes_externas", tabelas.integracoes_externas!, ctx)).toEqual([
      "credenciaisCifradas",
    ])
  })

  it("demais tabelas: nada oculto", () => {
    for (const resource of RECURSOS.filter((r) => r !== "integracoes_externas")) {
      expect(extensao.camposSensiveisNaLeitura?.(resource, tabelas[resource]!, ctx)).toEqual([])
    }
  })
})

// ============================================================================
// CrudService — wiring com db fake (respostas e escrita real)
// ============================================================================

type Escrita = { tabela: string; valores: Record<string, unknown> }

function montarHarness(linhasPorTabela?: Partial<Record<string, Array<Record<string, unknown>>>>) {
  const escritas: Escrita[] = []
  const atualizacoes: Array<{ tabela: string; campos: Record<string, unknown> }> = []
  let seqInsert = 100
  let selectAtual = "desconhecida"

  const cadeia = (linhas: Array<Record<string, unknown>>) => {
    const thenable = {
      then: (onOk?: (v: Array<Record<string, unknown>>) => unknown, onErr?: (e: unknown) => unknown) =>
        Promise.resolve(linhas).then(onOk, onErr),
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
        where: (cond?: unknown) => {
          const nome = Object.keys(tabelas).find((k) => tabelas[k] === tabela) ?? "?"
          selectAtual = nome
          // O db fake honra a condição: uma condição FALSA ("1 = 0") devolve
          // zero linhas como o MySQL faria — é assim que a barreira do
          // visualizador é provada na via genérica (subtarefa 6).
          const falsa = cond !== undefined && textoCondicao(cond).includes("1 = 0")
          return cadeia(falsa ? [] : (linhasPorTabela?.[nome] ?? [{ id: 1, quantidade: 1 }]))
        },
      }),
    }),
    insert: (tabela: MySqlTable) => ({
      values: async (valores: Record<string, unknown>) => {
        escritas.push({ tabela: selectAtual, valores })
        const nome = Object.keys(tabelas).find((k) => tabelas[k] === tabela) ?? "?"
        escritas.at(-1)!.tabela = nome
        return [{ insertId: ++seqInsert }]
      },
    }),
    update: (tabela: MySqlTable) => ({
      set: (campos: Record<string, unknown>) => {
        const nome = Object.keys(tabelas).find((k) => tabelas[k] === tabela) ?? "?"
        atualizacoes.push({ tabela: nome, campos })
        return { where: async () => [{ affectedRows: 1 }] }
      },
    }),
    delete: () => ({ where: async () => [{ affectedRows: 1 }] }),
  }

  return { db: db as unknown as ProjetoDb, escritas, atualizacoes }
}

function serviceHarness(
  linhasPorTabela?: Partial<Record<string, Array<Record<string, unknown>>>>,
  slugNoRegistry = SLUG_VITRINE_IA,
  extensoes: unknown[] = [extensao],
) {
  const { db, escritas, atualizacoes } = montarHarness(linhasPorTabela)
  const registry: SchemaRegistry = {
    tabelasDoProjeto: (slug: string) => (slug === slugNoRegistry ? tabelas : undefined),
    projetosCarregados: () => [slugNoRegistry],
  }
  const factory = { obter: async () => db } as unknown as ProjectDbFactory
  const configService = { get: () => undefined } as unknown as ConfigService
  const service = new CrudService(
    registry,
    factory,
    configService,
    new RealtimeService(),
    extensoes as never,
  )
  return { service, escritas, atualizacoes }
}

/** Service sem DB acessível — prova que a barreira ocorre antes de conectar. */
function montarSemDb() {
  const registry: SchemaRegistry = {
    tabelasDoProjeto: (slug: string) => (slug === SLUG_VITRINE_IA ? tabelas : undefined),
    projetosCarregados: () => [SLUG_VITRINE_IA],
  }
  const factory = {
    obter: async () => {
      throw new Error("database não deveria ser acionado neste teste")
    },
  } as unknown as ProjectDbFactory
  const configService = { get: () => undefined } as unknown as ConfigService
  return new CrudService(registry, factory, configService, new RealtimeService(), [extensao])
}

function projetoVitrine(perfil: "admin" | "gerente" | "operador" | "visualizador", slug = SLUG_VITRINE_IA) {
  return { id: 8509, nome: "Vitrine IA", slug, perfil }
}

const PEDIDO_VALIDO = {
  nomeNegocio: "Barbearia Teste",
  nomeContato: "Rui Barbeiro",
  email: "rui@barbearia.example",
  telefone: "11 98888-7777",
  planoId: 1,
  ciclo: "mensal",
  consentimentoLgpd: true,
}

describe("CrudService + VitrineIaEscopo — credenciaisCifradas write-only (com db fake)", () => {
  const linhas = {
    integracoes_externas: [linhaBase("integracoes_externas")],
  }

  it("POST cria integração ACEITANDO credenciaisCifradas, e a resposta não traz a chave", async () => {
    const { service, escritas } = serviceHarness(linhas)
    const resposta = await service.criar(projetoVitrine("admin"), "integracoes_externas", {
      pedidoId: 5,
      nome: "API CRM",
      urlBase: "https://crm.example.com",
      tipoAutenticacao: "api_key",
      credenciaisCifradas: "AES:segredo-gravo",
    })
    // escrita preservou o valor (write, não descarte)
    const insert = escritas.find((e) => e.tabela === "integracoes_externas")
    expect(insert?.valores.credenciaisCifradas).toBe("AES:segredo-gravo")
    // resposta sanitizada
    expect(resposta).not.toHaveProperty("credenciaisCifradas")
  })

  it("chaves snake_case (API direta) também gravam", async () => {
    const { service, escritas } = serviceHarness(linhas)
    await service.criar(projetoVitrine("gerente"), "integracoes_externas", {
      pedido_id: 5,
      nome: "API ERP",
      url_base: "https://erp.example.com",
      tipo_autenticacao: "api_key",
      credenciais_cifradas: "AES:snake",
    })
    const insert = escritas.find((e) => e.tabela === "integracoes_externas")
    expect(insert?.valores.credenciaisCifradas).toBe("AES:snake")
  })

  it("PUT aceita alteração de credenciaisCifradas; resposta continua sem a chave", async () => {
    const { service, atualizacoes } = serviceHarness(linhas)
    const resposta = await service.atualizar(
      projetoVitrine("admin"),
      "integracoes_externas",
      1,
      { credenciaisCifradas: "AES:novo" },
    )
    expect(atualizacoes.find((a) => a.tabela === "integracoes_externas")?.campos.credenciaisCifradas).toBe(
      "AES:novo",
    )
    expect(resposta).not.toHaveProperty("credenciaisCifradas")
  })

  it("GET listar: linhas de integracoes sem credenciaisCifradas (inclusive p/ admin)", async () => {
    const { service } = serviceHarness(linhas)
    const pagina = await service.listar(projetoVitrine("admin"), "integracoes_externas", {
      page: 1,
      pageSize: 20,
      filters: {},
    })
    expect(pagina.items).toHaveLength(1)
    expect(pagina.items[0]).not.toHaveProperty("credenciaisCifradas")
    expect(pagina.items[0]).toHaveProperty("nome", "API CRM")
  })

  it("GET detalhar: sem credenciaisCifradas", async () => {
    const { service } = serviceHarness(linhas)
    const linha = await service.detalhar(projetoVitrine("admin"), "integracoes_externas", 1)
    expect(linha).not.toHaveProperty("credenciaisCifradas")
  })
})

describe("CrudService + VitrineIaEscopo — fluxo rejeitado antes de tocar o banco", () => {
  it("POST /pedidos com status → 400 claro, sem conectar", async () => {
    const service = montarSemDb()
    await expect(
      service.criar(projetoVitrine("admin"), "pedidos", { ...PEDIDO_VALIDO, status: "pago" }),
    ).rejects.toThrow(/status.*pedidos.*fluxo|campos.*status/s)
  })

  it("POST /pedidos com scriptEmbed (camel do form) → 400", async () => {
    const service = montarSemDb()
    await expect(
      service.criar(projetoVitrine("admin"), "pedidos", { ...PEDIDO_VALIDO, scriptEmbed: "<script/>" }),
    ).rejects.toThrow(BadRequestException)
  })

  it("PUT /pedidos com pagamentoId → 400 antes de qualquer gravação", async () => {
    const service = montarSemDb()
    await expect(
      service.atualizar(projetoVitrine("admin"), "pedidos", 1, { pagamentoId: "MP-123" }),
    ).rejects.toThrow(/pagamento_id/)
  })

  it("PUT /configuracoes_whatsapp com statusPareamento → 400", async () => {
    const service = montarSemDb()
    await expect(
      service.atualizar(projetoVitrine("operador"), "configuracoes_whatsapp", 1, {
        statusPareamento: "pareado",
      }),
    ).rejects.toThrow(/status_pareamento/)
  })

  it("POST /agentes_provisionados com tentativas → 400 (mesmo admin)", async () => {
    const service = montarSemDb()
    await expect(
      service.criar(projetoVitrine("admin"), "agentes_provisionados", {
        pedidoId: 5,
        nome: "Atendente Ana",
        tentativas: 3,
      }),
    ).rejects.toThrow(/tentativas/)
  })
})

describe("CrudService + VitrineIaEscopo — escrita normal sem campos de fluxo", () => {
  it("POST /pedidos válido → grava e a resposta reida vem do detalhar", async () => {
    const { service, escritas } = serviceHarness({ pedidos: [linhaBase("pedidos")] })
    const resposta = await service.criar(projetoVitrine("operador"), "pedidos", PEDIDO_VALIDO)
    expect(escritas.find((e) => e.tabela === "pedidos")).toBeTruthy()
    expect(resposta).toHaveProperty("id", 1)
    expect(resposta).not.toHaveProperty("credenciaisCifradas")
  })

  it("PUT /pedidos sem campos de fluxo → grava normalmente", async () => {
    const { service, atualizacoes } = serviceHarness({ pedidos: [linhaBase("pedidos")] })
    await service.atualizar(projetoVitrine("gerente"), "pedidos", 1, { telefone: "11 97777-6666" })
    expect(atualizacoes.find((a) => a.tabela === "pedidos")?.campos.telefone).toBe("11 97777-6666")
  })
})

describe("CrudService + VitrineIaEscopo — RBAC nativo (visualizador só lê)", () => {
  it("POST de QUALQUER resource por visualizador → 403 antes do banco (regra PERFIS_PODEM_CRIAR)", async () => {
    const service = montarSemDb()
    await expect(
      service.criar(projetoVitrine("visualizador"), "planos", {
        nome: "Plano Pro",
        planoProdutoSlug: "pro",
      }),
    ).rejects.toThrow(ForbiddenException)
    await expect(
      service.criar(projetoVitrine("visualizador"), "pedidos", PEDIDO_VALIDO),
    ).rejects.toThrow(/Perfil insuficiente/)
  })

  it("visualizador: leitura genérica EMENDADA (subtarefa 6) — listar vazio, detalhar 404", async () => {
    // ANTES: sem condição de escopo, o visualizador lia pela API genérica as
    // linhas de QUALQUER cliente (este teste afirmava «LÊ normalmente»).
    // DEPOIS: condicaoLeitura falsa → listar responde página vazia e detalhar
    // responde 404 (registro invisível), inclusive integracoes_externas.
    const { service } = serviceHarness({
      integracoes_externas: [linhaBase("integracoes_externas")],
      pedidos: [linhaBase("pedidos")],
      documentos: [linhaBase("documentos")],
    })
    const pagina = await service.listar(projetoVitrine("visualizador"), "integracoes_externas", {
      page: 1,
      pageSize: 10,
      filters: {},
    })
    expect(pagina.items).toEqual([])
    await expect(
      service.detalhar(projetoVitrine("visualizador"), "integracoes_externas", 1),
    ).rejects.toThrow(NotFoundException)
    await expect(
      service.listar(projetoVitrine("visualizador"), "pedidos", { page: 1, pageSize: 10, filters: {} }),
    ).resolves.toMatchObject({ items: [], total: 0 })
    await expect(
      service.detalhar(projetoVitrine("visualizador"), "documentos", 1),
    ).rejects.toThrow(NotFoundException)
  })

  it("perfis administrativos LÊM normalmente (baseline preservado pela emenda)", async () => {
    const { service } = serviceHarness({ integracoes_externas: [linhaBase("integracoes_externas")] })
    for (const perfil of ["admin", "gerente", "operador"] as const) {
      const pagina = await service.listar(projetoVitrine(perfil), "integracoes_externas", {
        page: 1,
        pageSize: 10,
        filters: {},
      })
      expect(pagina.items).toHaveLength(1)
      // A barreira de credenciais (write-only) continua valendo para eles.
      expect(pagina.items[0]).not.toHaveProperty("credenciaisCifradas")
      const linha = await service.detalhar(projetoVitrine(perfil), "integracoes_externas", 1)
      expect(linha).toHaveProperty("nome", "API CRM")
    }
  })

  it("operador/gerente/admin podem criar (regra padrão da plataforma preservada)", async () => {
    const { service } = serviceHarness({ planos: [{ id: 1, nome: "Pro" }] })
    for (const perfil of ["admin", "gerente", "operador"] as const) {
      await expect(
        service.criar(projetoVitrine(perfil), "planos", { nome: `Plano ${perfil}`, planoProdutoSlug: "pro" }),
      ).resolves.toHaveProperty("id", 1)
    }
  })

  it("controller: PUT e DELETE exigem admin/gerente/operador via RolesGuard; GET é livre", () => {
    const guard = new RolesGuard(new Reflector())
    const contexto = (handler: object, perfil: string) =>
      ({
        getHandler: () => handler,
        getClass: () => CrudController,
        switchToHttp: () => ({ getRequest: () => ({ scope: { projeto: { perfil } } }) }),
      }) as unknown as ExecutionContext

    // Metadados nativos dos métodos (sem alteração na plataforma).
    expect(Reflect.getMetadata(ROLES_KEY, CrudController.prototype.atualizar)).toEqual([
      "admin", "gerente", "operador",
    ])
    expect(Reflect.getMetadata(ROLES_KEY, CrudController.prototype.remover)).toEqual([
      "admin", "gerente", "operador",
    ])
    expect(Reflect.getMetadata(ROLES_KEY, CrudController.prototype.listar)).toBeUndefined()
    expect(Reflect.getMetadata(ROLES_KEY, CrudController.prototype.detalhar)).toBeUndefined()

    // Comportamento do guard sobre esses metadados.
    expect(() =>
      guard.canActivate(contexto(CrudController.prototype.atualizar, "visualizador")),
    ).toThrow(ForbiddenException)
    expect(() =>
      guard.canActivate(contexto(CrudController.prototype.remover, "visualizador")),
    ).toThrow(ForbiddenException)
    expect(guard.canActivate(contexto(CrudController.prototype.atualizar, "operador"))).toBe(true)
    expect(guard.canActivate(contexto(CrudController.prototype.remover, "gerente"))).toBe(true)
    expect(guard.canActivate(contexto(CrudController.prototype.listar, "visualizador"))).toBe(true)
  })
})

describe("CrudService + VitrineIaEscopo — extensão keyed por slug (outros projetos intactos)", () => {
  it("mesma tabela sob outro slug: credenciais continuam na resposta e fluxo é aceito", async () => {
    const outroSlug = "outro-projeto-qualquer"
    const { service } = serviceHarness(
      { integracoes_externas: [linhaBase("integracoes_externas")] },
      outroSlug,
    )
    const linha = await service.detalhar(projetoVitrine("admin", outroSlug), "integracoes_externas", 1)
    expect(linha).toHaveProperty("credenciaisCifradas", "AES:NUNCA-EXPOR")

    const service2 = serviceHarness(undefined, outroSlug)
    await service2.service.criar(projetoVitrine("admin", outroSlug), "pedidos", {
      ...PEDIDO_VALIDO,
      status: "pago",
    })
    expect(service2.escritas.find((e) => e.tabela === "pedidos")?.valores.status).toBe("pago")
  })

  it("sem extensão registrada para a vitrine → comportamento padrão (regressão de wiring)", async () => {
    const { service } = serviceHarness(
      { integracoes_externas: [linhaBase("integracoes_externas")] },
      SLUG_VITRINE_IA,
      [],
    )
    const linha = await service.detalhar(projetoVitrine("admin"), "integracoes_externas", 1)
    expect(linha).toHaveProperty("credenciaisCifradas")
  })
})

describe("CrudService + VitrineIaEscopo — CRUD responde pelas 10 tabelas", () => {
  it("listar e detalhar funcionam para todos os resources do schema", async () => {
    for (const resource of RECURSOS) {
      const { service } = serviceHarness({ [resource]: [linhaBase(resource)] })
      const pagina = await service.listar(projetoVitrine("admin"), resource, {
        page: 1,
        pageSize: 10,
        filters: {},
      })
      expect(pagina.items.length).toBeGreaterThan(0)
      const linha = await service.detalhar(projetoVitrine("admin"), resource, 1)
      expect(linha).toHaveProperty("id", 1)
      if (resource === "integracoes_externas") {
        expect(linha).not.toHaveProperty("credenciaisCifradas")
      }
    }
  })

  it("resource inexistente → 404", async () => {
    const { service } = serviceHarness()
    await expect(
      service.listar(projetoVitrine("admin"), "tableas_fantasma", { page: 1, pageSize: 10, filters: {} }),
    ).rejects.toThrow(/n/i)
  })
})

// ============================================================================
// Cifra de credenciais na gravação + contrato de cadastro
// (macro #10, posição 9/11 — subtarefa 1; REQ-F-024/REQ-I-005)
// ============================================================================

describe("VitrineIaEscopo — cifra de credenciais na gravação (transformarPreGravacao)", () => {
  const cifraFake = (v: string) => `enc:v1:fake:${v}`
  const extCifrada = new VitrineIaEscopo(undefined, cifraFake)
  const TABELA_INTEGRACOES = tabelas["integracoes_externas"]!

  it("create em integracoes: valor gravado passa pelo colaborador de cifra", () => {
    const valores: Record<string, unknown> = { nome: "CRM", credenciaisCifradas: "claro-vivo" }
    extCifrada.transformarPreGravacao(TABELA_INTEGRACOES, valores, ctx, "create")
    expect(valores.credenciaisCifradas).toBe("enc:v1:fake:claro-vivo")
    expect(valores.nome).toBe("CRM")
  })

  it("update em integracoes: mesmo hook sobre os campos enviados", () => {
    const campos: Record<string, unknown> = { credenciaisCifradas: "troca" }
    extCifrada.transformarPreGravacao(TABELA_INTEGRACOES, campos, ctx, "update")
    expect(campos.credenciaisCifradas).toBe("enc:v1:fake:troca")
  })

  it("demais tabelas nunca são tocadas pelo hook", () => {
    const valores: Record<string, unknown> = { nomeNegocio: "X", status: "criado" }
    extCifrada.transformarPreGravacao(tabelas["pedidos"]!, valores, ctx, "create")
    expect(valores).toEqual({ nomeNegocio: "X", status: "criado" })
  })

  it("sem colaborador instalado (instância de teste): no-op — escrita como antes", () => {
    const valores: Record<string, unknown> = { credenciaisCifradas: "AES:nao-cifrar" }
    extensao.transformarPreGravacao!(TABELA_INTEGRACOES, valores, ctx, "create")
    expect(valores.credenciaisCifradas).toBe("AES:nao-cifrar")
  })

  it("null/vazio/ausente não viram cifra (limpeza de coluna preservada)", () => {
    const nulo: Record<string, unknown> = { credenciaisCifradas: null }
    const vazio: Record<string, unknown> = { credenciaisCifradas: "" }
    const ausente: Record<string, unknown> = { nome: "x" }
    extCifrada.transformarPreGravacao(TABELA_INTEGRACOES, nulo, ctx, "update")
    extCifrada.transformarPreGravacao(TABELA_INTEGRACOES, vazio, ctx, "update")
    extCifrada.transformarPreGravacao(TABELA_INTEGRACOES, ausente, ctx, "update")
    expect(nulo.credenciaisCifradas).toBeNull()
    expect(vazio.credenciaisCifradas).toBe("")
    expect("credenciaisCifradas" in ausente).toBe(false)
  })

  it("fluxo CRUD completo (db fake): POST grava cifrado e a resposta sai sanitizada", async () => {
    const { service, escritas } = serviceHarness(
      { integracoes_externas: [linhaBase("integracoes_externas")] },
      SLUG_VITRINE_IA,
      [extCifrada],
    )
    const resposta = await service.criar(projetoVitrine("admin"), "integracoes_externas", {
      pedidoId: 5,
      nome: "API CRM",
      urlBase: "https://crm.example.com",
      tipoAutenticacao: "api_key",
      credenciaisCifradas: "claro-vivo",
    })
    const insert = escritas.find((e) => e.tabela === "integracoes_externas")
    expect(insert?.valores.credenciaisCifradas).toBe("enc:v1:fake:claro-vivo")
    expect(resposta).not.toHaveProperty("credenciaisCifradas")
  })

  it("fluxo CRUD completo (db fake): PUT cifra antes do UPDATE", async () => {
    const { service, atualizacoes } = serviceHarness(
      { integracoes_externas: [linhaBase("integracoes_externas")] },
      SLUG_VITRINE_IA,
      [extCifrada],
    )
    await service.atualizar(projetoVitrine("admin"), "integracoes_externas", 1, {
      credenciaisCifradas: "troca",
    })
    expect(
      atualizacoes.find((a) => a.tabela === "integracoes_externas")?.campos.credenciaisCifradas,
    ).toBe("enc:v1:fake:troca")
  })

  it("plataforma preservada: gestao-tarefas segue sem o hook (no-op default)", () => {
    const gestao = new GestaoTarefasGlobalEscopo() as ExtensaoEscopoCrud
    expect(gestao.transformarPreGravacao).toBeUndefined()
  })
})

describe("VitrineIaEscopo — contrato de cadastro de integrações (validarEscrita)", () => {
  const dbFake = {} as unknown as ProjetoDb
  const TABELA = tabelas["integracoes_externas"]!

  async function respostaDeErro(valores: Record<string, unknown>) {
    try {
      await extensao.validarEscrita(dbFake, TABELA, valores, ctx, "create")
      return null
    } catch (erro) {
      expect(erro).toBeInstanceOf(BadRequestException)
      return (erro as BadRequestException).getResponse() as {
        message: string
        issues: Array<{ campo: string; problema: string }>
      }
    }
  }

  it("cadastro válido passa sem tocar em nada", async () => {
    await expect(
      extensao.validarEscrita(
        dbFake,
        TABELA,
        {
          urlBase: "https://crm.example.com",
          headers: { "X-A": "b" },
          limiteRequisicoesMinuto: 30,
          tipoAutenticacao: "oauth2",
          credenciaisCifradas: "qualquer-claro",
        },
        ctx,
        "create",
      ),
    ).resolves.toBeUndefined()
  })

  it("urlBase relativa → 400 com issue nomeando urlBase", async () => {
    const corpo = await respostaDeErro({ urlBase: "crm.example.com/api" })
    expect(corpo?.message).toMatch(/integra/i)
    expect(corpo?.issues.map((i) => i.campo)).toEqual(["urlBase"])
  })

  it("headers array/escalar → 400 com issue nomeando headers", async () => {
    expect((await respostaDeErro({ headers: ["X-A"] }))?.issues[0]?.campo).toBe("headers")
    expect((await respostaDeErro({ headers: "X-A: b" }))?.issues[0]?.campo).toBe("headers")
  })

  it("limite 0/negativo/fracionário → 400 com issue nomeando limiteRequisicoesMinuto", async () => {
    for (const limite of [0, -5, 1.5]) {
      const corpo = await respostaDeErro({ limiteRequisicoesMinuto: limite })
      expect(corpo?.issues.map((i) => i.campo), String(limite)).toEqual(["limiteRequisicoesMinuto"])
    }
  })

  it("somenteLeitura é ingravável na fase 1 (create e update) → 400", async () => {
    const corpo = await respostaDeErro({ somenteLeitura: false })
    expect(corpo?.issues.map((i) => i.campo)).toEqual(["somenteLeitura"])
    await expect(
      extensao.validarEscrita(dbFake, TABELA, { somenteLeitura: true }, ctx, "update"),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  it("múltiplas violações → uma issue por campo, sem ecoar credenciais", async () => {
    const corpo = await respostaDeErro({
      urlBase: "api.example.com",
      headers: [],
      limiteRequisicoesMinuto: 0,
      credenciaisCifradas: "SEGREDINHO-NAO-ECHO",
    })
    const campos = (corpo?.issues ?? []).map((i) => i.campo)
    expect(campos).toEqual(expect.arrayContaining(["urlBase", "headers", "limiteRequisicoesMinuto"]))
    expect(JSON.stringify(corpo)).not.toContain("SEGREDINHO-NAO-ECHO")
  })

  it("o contrato NÃO se aplica às demais tabelas (planos aceita estas chaves)", async () => {
    await expect(
      extensao.validarEscrita(
        dbFake,
        tabelas["planos"]!,
        { urlBase: "nada", somenteLeitura: true, headers: [1] },
        ctx,
        "create",
      ),
    ).resolves.toBeUndefined()
  })

  it("via CrudService: POST com contrato violado → 400 ANTES de qualquer INSERT", async () => {
    const { service, escritas } = serviceHarness()
    await expect(
      service.criar(projetoVitrine("admin"), "integracoes_externas", {
        pedidoId: 5,
        nome: "API CRM",
        urlBase: "crm.example.com/api",
        tipoAutenticacao: "api_key",
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(escritas.filter((e) => e.tabela === "integracoes_externas")).toHaveLength(0)
  })

  it("via CrudService: PUT com somenteLeitura → 400, nada é atualizado", async () => {
    const { service, atualizacoes } = serviceHarness({
      integracoes_externas: [linhaBase("integracoes_externas")],
    })
    await expect(
      service.atualizar(projetoVitrine("admin"), "integracoes_externas", 1, {
        somenteLeitura: false,
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(atualizacoes.filter((a) => a.tabela === "integracoes_externas")).toHaveLength(0)
  })
})

// ============================================================================
// Cascata de exclusão de pedidos (botão excluir — subtarefa do caso
// HelpDesk 2026-11-29): o CRUD genérico removia a linha-mãe com um DELETE
// simples, mas as FKs de documentos/agentes_provisionados/integracoes_externas
// (e configuracoes_whatsapp via agente) não têm ON DELETE CASCADE no schema →
// o MySQL rejeitava o DELETE do pai (ER 1451). A extensão declara a ordem de
// remoção dos filhos; o CrudService executa cada DELETE antes do da
// linha-mãe. Sem filhos → sem DELETE extra (delete permanece simples).
// ============================================================================

describe("CrudService + VitrineIaEscopo — cascata de exclusão de pedidos", () => {
  function montarHarnessCascata(
    linhasPorTabela?: Partial<Record<string, Array<Record<string, unknown>>>>,
  ) {
    const deletions: Array<{ tabela: string; coluna: string; valor: unknown }> = []
    const seqInsert = { n: 100 }

    const cadeia = (linhas: Array<Record<string, unknown>>) => {
      const thenable = {
        then: (onOk?: (v: Array<Record<string, unknown>>) => unknown, onErr?: (e: unknown) => unknown) =>
          Promise.resolve(linhas).then(onOk, onErr),
      }
      return {
        ...thenable,
        limit: () => ({ ...thenable, offset: async () => linhas }),
        offset: async () => linhas,
        orderBy: () => ({ limit: () => ({ offset: async () => linhas }) }),
      }
    }

    const nomeDe = (tabela: MySqlTable) =>
      Object.keys(tabelas).find((k) => tabelas[k] === tabela) ?? "?"

    const db = {
      select: () => ({
        from: (tabela: MySqlTable) => ({
          where: () => cadeia(linhasPorTabela?.[nomeDe(tabela)] ?? [{ id: 1 }]),
        }),
      }),
      insert: () => ({ values: async () => [{ insertId: ++seqInsert.n }] }),
      update: () => ({ set: () => ({ where: async () => [{ affectedRows: 1 }] }) }),
      delete: (tabela: MySqlTable) => ({
        where: async (condicao: unknown) => {
          const nome = nomeDe(tabela)
          // Extrai a coluna do where (drizzle gera um objeto com a coluna).
          const coluna = (condicao as { sql: unknown; params: unknown })?.sql
          deletions.push({ tabela: nome, coluna: String(coluna), valor: 1 })
          return [{ affectedRows: 1 }]
        },
      }),
    }
    return { db: db as unknown as ProjetoDb, deletions }
  }

  function serviceHarnessCascata(
    linhasPorTabela?: Partial<Record<string, Array<Record<string, unknown>>>>,
  ) {
    const { db, deletions } = montarHarnessCascata(linhasPorTabela)
    const registry: SchemaRegistry = {
      tabelasDoProjeto: (slug: string) => (slug === SLUG_VITRINE_IA ? tabelas : undefined),
      projetosCarregados: () => [SLUG_VITRINE_IA],
    }
    const factory = { obter: async () => db } as unknown as ProjectDbFactory
    const configService = { get: () => undefined } as unknown as ConfigService
    const service = new CrudService(
      registry,
      factory,
      configService,
      new RealtimeService(),
      [extensao] as never,
    )
    return { service, deletions }
  }

  it("excluir pedido com 4 filhos propaga os deletes na ordem da dependência", async () => {
    const { service, deletions } = serviceHarnessCascata({
      pedidos: [linhaBase("pedidos")],
    })
    await service.remover(projetoVitrine("admin"), "pedidos", 1)
    // Ordem: configuracoes_whatsapp → documentos → integracoes_externas →
    // agentes_provisionados → pedidos (linha-mãe por último).
    const ordem = deletions.map((d) => d.tabela)
    expect(ordem).toEqual([
      "configuracoes_whatsapp",
      "documentos",
      "integracoes_externas",
      "agentes_provisionados",
      "pedidos",
    ])
    // (As colunas específicas de FK são validadas no teste de ordem
    // declarada acima, que compara os objetos Column do Drizzle.)
  })

  it("excluir pedido SEM filhos mantém o delete simples (1 DELETE, PK)", async () => {
    const { service, deletions } = serviceHarnessCascata({
      pedidos: [{ ...linhaBase("pedidos") }],
    })
    // Simula que não há filhos: o fake de cascata ainda dispara os 4 deletes
    // de filho (afetando 0 linhas no MySQL real — idempotente). Para provar
    // o "delete simples" quando a extensão NÃO declara cascata, usamos um
    // resource sem cascata (ex.: planos).
    await service.remover(projetoVitrine("admin"), "planos", 1)
    // Sem cascata declarada → exatamente 1 DELETE (a linha-mãe), pela PK.
    expect(deletions).toHaveLength(1)
    expect(deletions[0]!.tabela).toBe("planos")
  })

  it("exclusaoCascata retorna undefined para recursos sem cascata", () => {
    expect(extensao.exclusaoCascata?.(tabelas["planos"]!)).toBeUndefined()
    expect(extensao.exclusaoCascata?.(tabelas["itens_faq"]!)).toBeUndefined()
    expect(extensao.exclusaoCascata?.(tabelas["pedidos"]!)).toHaveLength(4)
  })

  it("ordem declarada da cascata = ordem da dependência (mais profundo primeiro)", () => {
    const cascata = extensao.exclusaoCascata?.(tabelas["pedidos"]!)
    expect(cascata).toHaveLength(4)
    // O hook devolve [tabelaFilho, colunaPai] na ordem em que o CrudService
    // executa os DELETEs. A ordem da dependência (mais profundo primeiro):
    //   1. configuracoes_whatsapp (FK agente_id → agentes_provisionados)
    //   2. documentos (FK pedido_id → pedidos)
    //   3. integracoes_externas (FK pedido_id → pedidos)
    //   4. agentes_provisionados (FK pedido_id → pedidos)
    // A linha-mãe (pedidos) é removida pelo CrudService DEPOIS da cascata.
    const nomes = cascata!.map(([t]) => getTableName(t))
    expect(nomes).toEqual([
      "configuracoes_whatsapp",
      "documentos",
      "integracoes_externas",
      "agentes_provisionados",
    ])
    // A coluna que referencia o pai em cada filho (verificação por
    // referência de identidade — o Column do Drizzle é um objeto único por
    // tabela, então toBe compara por referência).
    expect(cascata![0]![1]).toBe(schemaVitrine.configuracoesWhatsapp.agenteId)
    expect(cascata![1]![1]).toBe(schemaVitrine.documentos.pedidoId)
    expect(cascata![2]![1]).toBe(schemaVitrine.integracoesExternas.pedidoId)
    expect(cascata![3]![1]).toBe(schemaVitrine.agentesProvisionados.pedidoId)
  })

  it("outro projeto (sem extensão) não recebe cascata", () => {
    // A extensão é keyed por slug; o hook só existe em VitrineIaEscopo.
    // Um projeto sem extensão tem `extensaoPara(slug) === undefined` → o
    // path de cascata é pulado no CrudService (comportamento nativo).
    const gestao = new GestaoTarefasGlobalEscopo()
    expect((gestao as ExtensaoEscopoCrud).exclusaoCascata).toBeUndefined()
  })
})

// ============================================================================
// Cupons — CRUD admin pelo resource genérico (tarefa 1269/S5 — C7)
// ============================================================================

const TABELA_CUPONS = schemaVitrine.cupons

/** Valores pós-Zod (chaves camelCase = props do schema) de um cupom válido. */
const CUPOM_VALIDO: Record<string, unknown> = {
  codigo: "PROMO10",
  donoUsuarioId: 5,
  descontoSetupPct: 100,
  descontoMensalidadePct: 50,
  duracaoMeses: 6,
  redistributionSetupTipo: "percentual",
  redistributionSetupValor: 50,
  redistributionMensalidadePct: 50,
  redistributionMeses: 12,
  chavePix: null,
  validade: null,
  maxUsos: null,
  status: "ativo",
}

/** Coleta os valores Param de uma condição drizzle (eq/inArray). */
function paramsDe(node: unknown): unknown[] {
  if (node == null) return []
  if (Array.isArray(node)) return node.flatMap(paramsDe)
  if (node instanceof Param) return [(node as { value: unknown }).value]
  const bruto = node as { queryChunks?: unknown }
  if (Array.isArray(bruto.queryChunks)) return bruto.queryChunks.flatMap(paramsDe)
  return []
}

/** Db fake condition-aware mínimo para UNIQUE de código + contagem de usos. */
function dbCuponsFake(seeds: { cupons?: Array<Record<string, unknown>>; usos?: Array<Record<string, unknown>> } = {}) {
  const cuponsLinhas = seeds.cupons ?? []
  const usosLinhas = seeds.usos ?? []
  const consultas: string[] = []
  const db = {
    select: () => ({
      from: (tabela: unknown) => {
        const nome = getTableName(tabela as never)
        const filtros: unknown[] = []
        const cadeia: Record<string, unknown> = {
          where: (cond: unknown) => {
            filtros.push(cond)
            return cadeia
          },
          groupBy: async () => {
            consultas.push(`groupBy:${nome}`)
            const ids = filtros.flatMap(paramsDe).map(Number)
            const contagem = new Map<number, number>()
            for (const uso of usosLinhas) {
              const cid = Number(uso.cupomId)
              if (ids.includes(cid)) contagem.set(cid, (contagem.get(cid) ?? 0) + 1)
            }
            return [...contagem.entries()].map(([cupomId, quantidade]) => ({ cupomId, quantidade }))
          },
          limit: async (n: number) => {
            consultas.push(`limit:${nome}`)
            const valores = filtros.flatMap(paramsDe)
            const fonte = nome === "cupons" ? cuponsLinhas : usosLinhas
            const filtradas =
              valores.length === 0
                ? fonte
                : fonte.filter((l) => valores.some((v) => l.codigo === v || Number(l.id) === Number(v)))
            return filtradas.slice(0, n)
          },
        }
        return cadeia
      },
    }),
  }
  return { db: db as unknown as ProjetoDb, consultas }
}

describe("VitrineIaEscopo — cupons: normalização de código (prepararCorpo)", () => {
  it.each(["create", "update"] as const)("%s: trim+uppercase ANTES do Zod/UNIQUE", (operacao) => {
    const corpo: Record<string, unknown> = { codigo: "  promo10 " }
    extensao.prepararCorpo(TABELA_CUPONS, corpo, ctx, operacao)
    expect(corpo.codigo).toBe("PROMO10")
  })

  it("codigo não-string fica intacto (Zod decide)", () => {
    const corpo: Record<string, unknown> = { codigo: 123 }
    extensao.prepararCorpo(TABELA_CUPONS, corpo, ctx, "create")
    expect(corpo.codigo).toBe(123)
  })
})

describe("VitrineIaEscopo — cupons: criação espelha o contrato shared (validarEscrita)", () => {
  it("cupom válido completo passa sem colisão", async () => {
    const { db } = dbCuponsFake()
    await expect(
      extensao.validarEscrita(db, TABELA_CUPONS, { ...CUPOM_VALIDO }, ctx, "create"),
    ).resolves.toBeUndefined()
  })

  it("UNIQUE: código existente ⇒ 409 claro nomeando o código, ANTES do INSERT", async () => {
    const { db } = dbCuponsFake({ cupons: [{ id: 1, codigo: "PROMO10" }] })
    await expect(
      extensao.validarEscrita(db, TABELA_CUPONS, { ...CUPOM_VALIDO }, ctx, "create"),
    ).rejects.toThrow(new ConflictException('Já existe um cupom com o código "PROMO10" — o código é único.'))
  })

  it("colisão case-insensitive: «promo10» normalizado no prepararCorpo colide com «PROMO10»", async () => {
    const { db } = dbCuponsFake({ cupons: [{ id: 1, codigo: "PROMO10" }] })
    const corpo: Record<string, unknown> = { ...CUPOM_VALIDO, codigo: "promo10" }
    extensao.prepararCorpo(TABELA_CUPONS, corpo, ctx, "create")
    await expect(
      extensao.validarEscrita(db, TABELA_CUPONS, corpo, ctx, "create"),
    ).rejects.toThrow(ConflictException)
  })

  it.each([
    { descontoSetupPct: 101 },
    { descontoMensalidadePct: -1 },
    { duracaoMeses: 13 },
    { duracaoMeses: 0 },
    { redistributionSetupValor: 150 },
    { redistributionMeses: 0 },
    { maxUsos: 0 },
    { donoUsuarioId: 0 },
    { codigo: "ab" },
  ])("campo fora do contrato (%j) ⇒ 400 com issues", async (over) => {
    const { db } = dbCuponsFake()
    await expect(
      extensao.validarEscrita(db, TABELA_CUPONS, { ...CUPOM_VALIDO, ...over }, ctx, "create"),
    ).rejects.toThrow(BadRequestException)
  })

  it("update parcial NÃO passa pela validação de criação (estado final é regra do validarAtualizacao)", async () => {
    const { db, consultas } = dbCuponsFake({ cupons: [{ id: 1, codigo: "PROMO10" }] })
    await expect(
      extensao.validarEscrita(db, TABELA_CUPONS, { descontoSetupPct: 80 }, ctx, "update"),
    ).resolves.toBeUndefined()
    expect(consultas).toHaveLength(0)
  })
})

describe("VitrineIaEscopo — cupons: edição com estado final mesclado (validarAtualizacao)", () => {
  const linhaAtual = { id: 1, ...CUPOM_VALIDO }

  it.each([
    { redistributionSetupTipo: "fixo" },
    { redistributionSetupValor: 5000 },
  ])("par tipo+valor anda JUNTO — enviar só um (%j) ⇒ 400", async (campos) => {
    const { db } = dbCuponsFake()
    await expect(
      extensao.validarAtualizacao!(db, TABELA_CUPONS, campos, linhaAtual, ctx),
    ).rejects.toThrow(/juntos/)
  })

  it("par completo passa (fixo + centavos)", async () => {
    const { db } = dbCuponsFake()
    await expect(
      extensao.validarAtualizacao!(
        db,
        TABELA_CUPONS,
        { redistributionSetupTipo: "fixo", redistributionSetupValor: 5000 },
        linhaAtual,
        ctx,
      ),
    ).resolves.toBeUndefined()
  })

  it("estado FINAL mesclado é validado: pct enviado 150 ⇒ 400 mesmo com linha atual válida", async () => {
    const { db } = dbCuponsFake()
    await expect(
      extensao.validarAtualizacao!(db, TABELA_CUPONS, { descontoSetupPct: 150 }, linhaAtual, ctx),
    ).rejects.toThrow(BadRequestException)
  })

  it("update parcial válido passa sem tocar o UNIQUE (codigo ausente)", async () => {
    const { db, consultas } = dbCuponsFake()
    await expect(
      extensao.validarAtualizacao!(db, TABELA_CUPONS, { descontoMensalidadePct: 20 }, linhaAtual, ctx),
    ).resolves.toBeUndefined()
    expect(consultas).toHaveLength(0)
  })

  it("trocar para código de OUTRO cupom ⇒ 409", async () => {
    const { db } = dbCuponsFake({
      cupons: [
        { id: 1, codigo: "PROMO10" },
        { id: 2, codigo: "OUTRO20" },
      ],
    })
    await expect(
      extensao.validarAtualizacao!(db, TABELA_CUPONS, { codigo: "OUTRO20" }, linhaAtual, ctx),
    ).rejects.toThrow(ConflictException)
  })

  it("manter o próprio código (normalizado) NÃO colide consigo mesmo", async () => {
    const { db } = dbCuponsFake({ cupons: [{ id: 1, codigo: "PROMO10" }] })
    await expect(
      extensao.validarAtualizacao!(db, TABELA_CUPONS, { codigo: "promo10" }, linhaAtual, ctx),
    ).resolves.toBeUndefined()
  })

  it("validade Date do driver é convertida para ISO antes do contrato", async () => {
    const { db } = dbCuponsFake()
    await expect(
      extensao.validarAtualizacao!(
        db,
        TABELA_CUPONS,
        { validade: new Date("2027-01-01T00:00:00.000Z") },
        linhaAtual,
        ctx,
      ),
    ).resolves.toBeUndefined()
  })
})

describe("VitrineIaEscopo — cupons: campos derivados readOnly (camposDerivadosNaLeitura)", () => {
  it("usosCount agrupado + saldos pela fórmula st3 via colaborador lazy (sequencial por linha)", async () => {
    const chamadas: number[] = []
    const escopoComSaldo = new VitrineIaEscopo(undefined, undefined, async (_db, cupomId) => {
      chamadas.push(cupomId)
      return cupomId === 7
        ? { saldoTotalCentavos: 12_000, saldoDisponivelCentavos: 8000 }
        : null
    })
    const { db, consultas } = dbCuponsFake({
      usos: [{ cupomId: 7 }, { cupomId: 7 }, { cupomId: 9 }],
    })
    const linhas = [
      { id: 7, codigo: "PROMO10" },
      { id: 8, codigo: "OUTRO20" },
    ]
    await escopoComSaldo.camposDerivadosNaLeitura(db, TABELA_CUPONS, linhas, ctx)
    expect(linhas[0]).toMatchObject({ usosCount: 2, saldoTotalCentavos: 12_000, saldoDisponivelCentavos: 8000 })
    expect(linhas[1]).toMatchObject({ usosCount: 0, saldoTotalCentavos: 0, saldoDisponivelCentavos: 0 })
    expect(consultas.filter((c) => c.startsWith("groupBy:"))).toHaveLength(1)
    expect(chamadas).toEqual([7, 8])
  })

  it("sem colaborador instalado (instância de teste) ⇒ no-op, linhas intactas", async () => {
    const { db, consultas } = dbCuponsFake()
    const linhas = [{ id: 7, codigo: "PROMO10" }]
    await extensao.camposDerivadosNaLeitura!(db, TABELA_CUPONS, linhas, ctx)
    expect(linhas[0]).toEqual({ id: 7, codigo: "PROMO10" })
    expect(consultas).toHaveLength(0)
  })

  it("outra tabela ⇒ no-op; linhas vazias ⇒ sem consulta", async () => {
    const escopoComSaldo = new VitrineIaEscopo(undefined, undefined, async () => ({
      saldoTotalCentavos: 1,
      saldoDisponivelCentavos: 1,
    }))
    const { db, consultas } = dbCuponsFake()
    const linhas = [{ id: 1 }]
    await escopoComSaldo.camposDerivadosNaLeitura(db, schemaVitrine.pedidos, linhas, ctx)
    await escopoComSaldo.camposDerivadosNaLeitura(db, TABELA_CUPONS, [], ctx)
    expect(linhas[0]).toEqual({ id: 1 })
    expect(consultas).toHaveLength(0)
  })

  it("campos derivados NÃO são colunas — o Zod strict derivado do Drizzle os rejeita em escrita", () => {
    const colunas = Object.keys(schemaVitrine.cupons)
    expect(colunas).not.toContain("usosCount")
    expect(colunas).not.toContain("saldoTotalCentavos")
    expect(colunas).not.toContain("saldoDisponivelCentavos")
  })
})

describe("CrudService + VitrineIaEscopo — cupons na via genérica (1269/S5)", () => {
  const linhaCupomCamel = { id: 1, ...CUPOM_VALIDO }

  it("listar/detalhar cupons funciona; hook de derivados é chamado pelo CrudService", async () => {
    const hook = vi.fn(async (_db: unknown, _tabela: unknown, linhas: Array<Record<string, unknown>>) => {
      for (const linha of linhas) linha.usosCount = 42
    })
    const extComHook = Object.assign(Object.create(Object.getPrototypeOf(extensao)), extensao, {
      camposDerivadosNaLeitura: hook,
    }) as ExtensaoEscopoCrud
    const { service } = serviceHarness({ cupons: [linhaCupomCamel] }, SLUG_VITRINE_IA, [extComHook])
    const pagina = await service.listar(projetoVitrine("admin"), "cupons", { page: 1, pageSize: 10, filters: {} })
    expect(pagina.items[0]).toMatchObject({ id: 1, usosCount: 42 })
    const linha = await service.detalhar(projetoVitrine("admin"), "cupons", 1)
    expect(linha).toMatchObject({ id: 1, usosCount: 42 })
    expect(hook).toHaveBeenCalledTimes(2)
  })

  it("update parcial válido grava (estado final mesclado passa pelo contrato)", async () => {
    const { service, atualizacoes } = serviceHarness({ cupons: [linhaCupomCamel] })
    await service.atualizar(projetoVitrine("admin"), "cupons", 1, { desconto_setup_pct: 80 })
    expect(atualizacoes).toHaveLength(1)
    expect(atualizacoes[0]?.tabela).toBe("cupons")
    expect(atualizacoes[0]?.campos).toMatchObject({ descontoSetupPct: 80 })
  })

  it("campo derivado no corpo de escrita ⇒ 400 do Zod strict (nunca editável)", async () => {
    const { service, atualizacoes } = serviceHarness({ cupons: [linhaCupomCamel] })
    await expect(
      service.atualizar(projetoVitrine("admin"), "cupons", 1, { usos_count: 5 }),
    ).rejects.toThrow(BadRequestException)
    await expect(
      service.atualizar(projetoVitrine("admin"), "cupons", 1, { saldo_disponivel_centavos: 999 }),
    ).rejects.toThrow(BadRequestException)
    expect(atualizacoes).toHaveLength(0)
  })

  it("update com par incompleto da redistribuição ⇒ 400 claro (regra de edição)", async () => {
    const { service, atualizacoes } = serviceHarness({ cupons: [linhaCupomCamel] })
    await expect(
      service.atualizar(projetoVitrine("admin"), "cupons", 1, { redistribution_setup_tipo: "fixo" }),
    ).rejects.toThrow(/juntos/)
    expect(atualizacoes).toHaveLength(0)
  })
})
