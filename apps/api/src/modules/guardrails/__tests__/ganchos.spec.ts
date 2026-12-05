// @vitest-environment node
/**
 * Spec de integração dos ganchos pré-geração (macro #11, guard-rails,
 * subtarefa 3 — REQ-F-009 / REQ-F-010 / REQ-F-038).
 *
 * Superfície REAL: `PipelineArte.iniciar` executa os ganchos de `ganchos.ts`
 * com t1 (`LeitorTermosBloqueadosMySql` real sobre executor fake) e t2
 * (`OrcamentoSemanalService` real) — fakes só de banco/adapter/provider
 * (padrão `pipelines-arte.spec.ts` + `orcamento.service.spec.ts`).
 *
 * Cobre os critérios de aceite:
 *  - prompt com termo de `configuracoes.termos_bloqueados` → ErroPreGeracaoArte
 *    com ZERO chamadas ao adapter/provider e zero writes de jobs/pecas;
 *  - bloqueio faceless auditado (`pregeracao_bloqueado_faceless`, entidade
 *    `briefs`, termos no payload — assert na fake store);
 *  - editar termos entre duas solicitações muda o veredito na segunda, sem
 *    redeploy do processo;
 *  - UC-09: alerta a R$ 160 (80% de R$ 200) e estouro exigindo confirmação;
 *    100% bloqueia sem saída; gasto_atual confere com a soma dos jobs;
 *  - o custo estimado do ctx é o único número do gate (nenhuma query a
 *    `provedores_modelos` pelo gancho).
 */
import { describe, expect, it } from "vitest"
import { MemoriaFilaRepositorio } from "../../../common/fila"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../../orquestrador/adapters/registry"
import type {
  GeracaoBruta,
  ImplementacaoProtocolo,
  LinhaProvedorModelo,
} from "../../orquestrador/adapters/contratos"
import { EnfileiradorService } from "../../orquestrador/enfileirador.service"
import { ResolvedorFilasMemoria } from "../../orquestrador/fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../../orquestrador/jobs-orquestrador.repositorio"
import {
  ErroPreGeracaoArte,
  PipelineArte,
  resolvedorArteComMemoria,
  type GravadorArtefato,
} from "../../orquestrador/pipelines/arte"
import {
  RepositorioPipelineArteMemoria,
  type BriefArte,
} from "../../orquestrador/pipelines/arte.repositorio"
import type { ExecutorSql } from "../../cofre/cofre-repositorio"
import { OrcamentoSemanalService } from "../orcamento.service"
import { LeitorTermosBloqueadosMySql } from "../termos-bloqueados"
import type { ResolvedorTermosBloqueados } from "../tipos"
import {
  ACAO_AUDIT_BLOQUEIO_ESGOTADO,
  ACAO_AUDIT_BLOQUEIO_ESTOURO,
  ACAO_AUDIT_BLOQUEIO_FACELESS,
  ErroPreGeracaoGuardrail,
  criarGanchosPreGeracao,
  mascararTrecho,
} from "../ganchos"
import {
  ACAO_AUDIT_ALERTA_80,
  ACAO_AUDIT_CONFIRMACAO_ESTOURO,
} from "../orcamento"

const PROJETO = 42
const AGORA = new Date("2026-12-05T12:00:00Z") // sábado da 2026-W49 (2026-11-30 … 2026-12-06 UTC)

function dataParam(valor: string): number {
  return Date.parse(valor.replace(" ", "T") + "Z")
}

interface AuditoriaFake {
  ator: string | null
  acao: string
  entidade: string | null
  entidade_id: number | null
  payload: Record<string, unknown>
}

interface BancoFakeOpts {
  /** valor json de `configuracoes.termos_bloqueados` (null = registro ausente). */
  termos?: string[] | null
  limiteCentavos?: number | null
  jobs?: { fim: string; custo: number }[]
  confirmacaoAdmin?: boolean | null
}

/**
 * Banco fake do projeto: responde o SQL estático de t1/t2 e dos ganchos,
 * registra cada query executada e expõe `audit_log`/estado mutado para as
 * asserções. SQL desconhecido ESTOURA — prova de que o gancho não inventa
 * consultas (ex.: `provedores_modelos`).
 */
function bancoFake(opts: BancoFakeOpts) {
  const estado = {
    termos: opts.termos === undefined ? null : (opts.termos as string[] | null),
    limiteCentavos: opts.limiteCentavos ?? null,
    confirmacaoAdmin: opts.confirmacaoAdmin ?? null,
    gastoAtual: null as number | null,
    alertas: null as unknown,
  }
  const auditorias: AuditoriaFake[] = []
  const queries: string[] = []
  const jobs = opts.jobs ?? []

  const executor: ExecutorSql = {
    async execute(sql, params = []) {
      queries.push(sql)
      const p = params as unknown[]

      if (sql.includes("FROM configuracoes")) {
        const chave = String(p[0])
        if (chave === "termos_bloqueados") {
          if (estado.termos === null) return [[], []]
          return [[{ valor: JSON.stringify(estado.termos) }], []]
        }
        return [[], []]
      }
      if (sql.includes("FROM jobs") && sql.includes("BETWEEN")) {
        const [inicio, fim] = [dataParam(String(p[0])), dataParam(String(p[1]))]
        const soma = jobs
          .filter((j) => {
            const t = dataParam(j.fim)
            return t >= inicio && t <= fim
          })
          .reduce((ac, j) => ac + j.custo, 0)
        return [[{ gasto_centavos: soma }], []]
      }
      if (sql.includes("SELECT confirmacao_admin FROM orcamentos")) {
        if (estado.limiteCentavos === null) return [[], []]
        return [[{ confirmacao_admin: estado.confirmacaoAdmin }], []]
      }
      if (sql.includes("FROM orcamentos") && sql.includes("semana_iso = ?")) {
        if (estado.limiteCentavos === null) return [[], []]
        return [
          [
            {
              id: 7,
              limite_centavos: estado.limiteCentavos,
              gasto_atual_centavos: estado.gastoAtual,
              alertas: estado.alertas,
              confirmacao_admin: estado.confirmacaoAdmin,
            },
          ],
          [],
        ]
      }
      if (sql.includes("UPDATE orcamentos SET gasto_atual_centavos")) {
        estado.gastoAtual = Number(p[0])
        return [[], []]
      }
      if (sql.includes("UPDATE orcamentos SET alertas")) {
        estado.alertas = p[0]
        return [[], []]
      }
      if (sql.includes("UPDATE orcamentos SET confirmacao_admin")) {
        estado.confirmacaoAdmin = true
        return [[], []]
      }
      if (sql.includes("SELECT id FROM audit_log")) {
        const [acao, semanaIso] = [String(p[0]), String(p[1])]
        const achada = auditorias.find(
          (a) => a.acao === acao && a.payload.semanaIso === semanaIso,
        )
        return [achada ? [{ id: 1 }] : [], []]
      }
      if (sql.includes("INSERT INTO audit_log")) {
        auditorias.push({
          ator: p[0] === null ? null : String(p[0]),
          acao: String(p[1]),
          entidade: p[2] === null ? null : String(p[2]),
          entidade_id: p[3] === null ? null : Number(p[3]),
          payload:
            typeof p[4] === "string" ? (JSON.parse(p[4]) as Record<string, unknown>) : (p[4] as Record<string, unknown>),
        })
        return [[{ insertId: auditorias.length }], []]
      }
      throw new Error(`banco fake: SQL inesperado: ${sql}`)
    },
  }

  return {
    executor,
    auditorias,
    queries,
    estado,
    definirTermos(termos: string[] | null) {
      estado.termos = termos
    },
  }
}

// ============================================================================
// Cenário: PipelineArte real + ganchos reais (t1+t2 sobre banco fake)
// ============================================================================

function cenarioGuardrail(opts: BancoFakeOpts & { custoImagemCentavos?: number }) {
  const banco = bancoFake(opts)

  const orcamento = new OrcamentoSemanalService({
    resolvedor: { paraProjeto: async () => banco.executor },
    realtime: null,
    agora: () => AGORA,
  })
  const resolvedorTermos: ResolvedorTermosBloqueados = {
    paraProjeto: async () => new LeitorTermosBloqueadosMySql(banco.executor),
  }
  const ganchos = criarGanchosPreGeracao({
    resolvedorTermos,
    orcamento,
    resolvedorExecutor: { paraProjeto: async () => banco.executor },
  })

  // Provider fake com ESPIÃO: a função de execução do protocolo nunca pode
  // ser chamada no caminho bloqueado (job nem chega à fila).
  let chamadasProvider = 0
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)
  const protocolo: ImplementacaoProtocolo = {
    nome: "stub_guard",
    detecta: (linha: LinhaProvedorModelo) => linha.nome === "stub-guard",
    criar: () => async (): Promise<GeracaoBruta> => {
      chamadasProvider += 1
      throw new Error("provider NÃO pode ser chamado antes do gate passar")
    },
  }
  registry.registrarProtocolo(protocolo, true)

  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )
  const arte = new RepositorioPipelineArteMemoria({
    canais: [{ id: 1, tipo: "youtube", nome: "Global Tips" }],
    campanhas: [{ id: 1, nome: "Atendente Virtual", utmCampaign: "atendente-virtual" }],
    briefs: [
      brief(1, "3 erros ao atender leads"),
      brief(2, "Como qualificar leads no WhatsApp"),
    ],
    configuracoes: {},
  })
  const storageNop: GravadorArtefato = {
    gravarAsset: async () => {
      throw new Error("storage não pode ser tocado na pré-geração")
    },
  }
  const pipeline = new PipelineArte({
    arte: resolvedorArteComMemoria(arte),
    enfileirador,
    registry,
    storage: storageNop,
    ganchos,
  })

  const semear = () =>
    provedores.inserir({
      nome: "stub-guard",
      tipo: "image",
      endpoint: "https://stub.exemplo.com/img",
      custoUnitarioCentavos: opts.custoImagemCentavos ?? 9000,
      unidadeCusto: "imagem",
    })

  return {
    banco,
    fila,
    jobs,
    arte,
    pipeline,
    provedores,
    semear,
    espiaoProvider: () => chamadasProvider,
  }
}

function brief(id: number, titulo: string): BriefArte {
  return {
    id,
    titulo,
    tema: "atendente virtual whatsapp",
    objetivo: "atrair",
    formato: "arte",
    status: "aprovado_geracao",
    campanhaId: 1,
    canalId: 1,
    observacoes: "thumbnail 16:9, silhueta sem rosto",
    modeloOverrides: null,
  }
}

/** Gasto da semana 2026-W49 dentro da janela (UTC). */
const GASTO_160 = [{ fim: "2026-12-01 10:00:00", custo: 16000 }]
const GASTO_200 = [{ fim: "2026-12-01 10:00:00", custo: 20000 }]

// ============================================================================
// 1. Faceless — bloqueio antes do provider, sem writes, auditado
// ============================================================================

describe("Gancho pré-geração — faceless (REQ-F-009/REQ-F-038)", () => {
  it("prompt com termo de /config → ErroPreGeracaoArte, zero provider, zero writes de jobs/pecas", async () => {
    const c = cenarioGuardrail({ termos: ["logo da marca"] })
    await c.semear()

    const erro = await c.pipeline
      .iniciar({ projetoId: PROJETO, briefId: 1, prompt: "arte com o LOGO DA MARCA em destaque" })
      .catch((e) => e)

    expect(erro).toBeInstanceOf(ErroPreGeracaoArte)
    expect(erro).toBeInstanceOf(ErroPreGeracaoGuardrail)
    expect((erro as ErroPreGeracaoGuardrail).motivo).toBe("faceless")
    expect(String(erro.message)).toMatch(/faceless/)
    // nada foi gerado nem enfileirado:
    expect(c.espiaoProvider()).toBe(0)
    expect(c.arte.pecas.size).toBe(0)
    expect(c.fila.listar()).toHaveLength(0)
    expect(c.jobs).toBeTruthy()
  })

  it("bloqueio auditado: INSERT pregeracao_bloqueado_faceless em entidade 'briefs' com termos no payload", async () => {
    const c = cenarioGuardrail({ termos: ["voice over"] })
    await c.semear()

    await expect(
      c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1, prompt: "peça com Voice Over masculino" }),
    ).rejects.toBeInstanceOf(ErroPreGeracaoArte)

    const trilhas = c.banco.auditorias.filter((a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS)
    expect(trilhas).toHaveLength(1)
    const trilha = trilhas[0]!
    expect(trilha.entidade).toBe("briefs")
    expect(trilha.entidade_id).toBe(1)
    expect(trilha.ator).toBe("guardrails:pregeracao")
    expect(trilha.payload.briefId).toBe(1)
    expect(trilha.payload.rev).toBe(1)
    expect(trilha.payload.termosEncontrados).toEqual(["voice over"])
    // máscara do trecho: presente, sem o trecho cru, comprimento preservado
    const mascaras = trilha.payload.trechosMasqueados as string[]
    expect(mascaras.length).toBeGreaterThan(0)
    expect(mascaras[0]).toContain("*")
    expect(mascaras[0]).not.toContain("voice over")
    expect(mascaras[0]).toHaveLength("voice over".length)
  })

  it("fallback do código vale sem registro em /config (termo ausente na config não desarma a política)", async () => {
    const c = cenarioGuardrail({ termos: null })
    await c.semear()

    await expect(
      c.pipeline.iniciar({
        projetoId: PROJETO,
        briefId: 1,
        prompt: "close no rosto do fundador falando",
      }),
    ).rejects.toBeInstanceOf(ErroPreGeracaoArte)
    expect(c.arte.pecas.size).toBe(0)
  })

  it("editar termos em /config entre duas solicitações muda o veredito na segunda, sem redeploy", async () => {
    const c = cenarioGuardrail({ termos: [] })
    await c.semear()

    // 1ª solicitação: prompt limpo para o catálogo vazio → passa (peça + job).
    const inicio = await c.pipeline.iniciar({
      projetoId: PROJETO,
      briefId: 1,
      prompt: "silhueta de atendente ao lado de bolhas de conversa",
    })
    expect(inicio.pecaId).toBeGreaterThan(0)
    expect(c.fila.listar()).toHaveLength(1)

    // Admin adiciona o termo em /config (mesma tabela, MESMO processo).
    c.banco.definirTermos(["bolhas de conversa"])

    // 2ª solicitação cai no veto — o pipeline é o mesmo, sem reinício.
    const erro = await c.pipeline
      .iniciar({
        projetoId: PROJETO,
        briefId: 2,
        prompt: "silhueta de atendente ao lado de bolhas de conversa",
      })
      .catch((e) => e)
    expect(erro).toBeInstanceOf(ErroPreGeracaoArte)
    expect((erro as ErroPreGeracaoGuardrail).motivo).toBe("faceless")
    expect(c.arte.pecas.size).toBe(1) // a 2ª peça nunca nasceu
    expect(c.fila.listar()).toHaveLength(1)
    expect(
      c.banco.auditorias.filter((a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS),
    ).toHaveLength(1)
  })
})

// ============================================================================
// 2. Orçamento semanal — UC-09 na superfície do pipeline
// ============================================================================

describe("Gancho pré-geração — orçamento semanal (REQ-F-010 / UC-09)", () => {
  it("gasto R$ 160 de R$ 200 + previsto R$ 90 → alerta 80% + estouro bloqueado com detalhamento do modal", async () => {
    const c = cenarioGuardrail({
      termos: [],
      limiteCentavos: 20000,
      jobs: GASTO_160,
      custoImagemCentavos: 9000,
    })
    await c.semear()

    const erro = await c.pipeline
      .iniciar({ projetoId: PROJETO, briefId: 1, prompt: "sete passos para não perder lead" })
      .catch((e) => e)

    expect(erro).toBeInstanceOf(ErroPreGeracaoArte)
    expect(erro).toBeInstanceOf(ErroPreGeracaoGuardrail)
    expect((erro as ErroPreGeracaoGuardrail).motivo).toBe("orcamento_estouro")

    // detalhamento para o modal UC-09 (números, não só texto)
    const detalhes = (erro as ErroPreGeracaoGuardrail).detalhes
    expect(detalhes).toMatchObject({
      gastoCentavos: 16000,
      limiteCentavos: 20000,
      previstoCentavos: 9000,
      percentual: 80,
      semanaIso: "2026-W49",
      absoluto: false,
    })
    expect(String(erro.message)).toContain("R$ 160,00")
    expect(String(erro.message)).toContain("R$ 200,00")

    // conferência: gasto_atual da linha bate com a soma de custo_real dos jobs
    expect(c.banco.estado.gastoAtual).toBe(16000)

    // auditorias: alerta 80% (efeito permitido do t2) + bloqueio do gancho
    expect(c.banco.auditorias.some((a) => a.acao === ACAO_AUDIT_ALERTA_80)).toBe(true)
    const bloqueios = c.banco.auditorias.filter((a) => a.acao === ACAO_AUDIT_BLOQUEIO_ESTOURO)
    expect(bloqueios).toHaveLength(1)
    expect(bloqueios[0]!.payload).toMatchObject({
      briefId: 1,
      rev: 1,
      gastoCentavos: 16000,
      limiteCentavos: 20000,
      previstoCentavos: 9000,
      percentual: 80,
      absoluto: false,
    })

    // nada foi gerado
    expect(c.espiaoProvider()).toBe(0)
    expect(c.arte.pecas.size).toBe(0)
    expect(c.fila.listar()).toHaveLength(0)
  })

  it("estouro com confirmação do Admin registrada na semana passa, sem reauditar confirmação", async () => {
    const c = cenarioGuardrail({
      termos: [],
      limiteCentavos: 20000,
      jobs: GASTO_160,
      confirmacaoAdmin: true,
      custoImagemCentavos: 9000,
    })
    await c.semear()

    const inicio = await c.pipeline.iniciar({
      projetoId: PROJETO,
      briefId: 1,
      prompt: "sete passos para não perder lead",
    })
    expect(inicio.pecaId).toBeGreaterThan(0)
    expect(c.fila.listar()).toHaveLength(1)
    expect(c.banco.auditorias.some((a) => a.acao === ACAO_AUDIT_BLOQUEIO_ESTOURO)).toBe(false)
    // o gancho NUNCA confirma em nome do Admin: nenhuma trilha nova de
    // confirmação foi escrita por ele.
    expect(
      c.banco.auditorias.some((a) => a.acao === ACAO_AUDIT_CONFIRMACAO_ESTOURO),
    ).toBe(false)
  })

  it("gasto ≥ 100% do limite → bloqueio absoluto SEM SAÍDA (confirmação da semana não dribla)", async () => {
    const c = cenarioGuardrail({
      termos: [],
      limiteCentavos: 20000,
      jobs: GASTO_200,
      confirmacaoAdmin: true,
      custoImagemCentavos: 1,
    })
    await c.semear()

    const erro = await c.pipeline
      .iniciar({ projetoId: PROJETO, briefId: 1, prompt: "cta simples para a demo" })
      .catch((e) => e)

    expect(erro).toBeInstanceOf(ErroPreGeracaoGuardrail)
    expect((erro as ErroPreGeracaoGuardrail).motivo).toBe("orcamento_esgotado")
    expect((erro as ErroPreGeracaoGuardrail).detalhes).toMatchObject({ absoluto: true })
    const bloqueios = c.banco.auditorias.filter((a) => a.acao === ACAO_AUDIT_BLOQUEIO_ESGOTADO)
    expect(bloqueios).toHaveLength(1)
    expect(bloqueios[0]!.payload.absoluto).toBe(true)
    expect(c.arte.pecas.size).toBe(0)
    expect(c.fila.listar()).toHaveLength(0)
  })

  it("dentro do limite → sem bloqueio e sem auditoria de orçamento", async () => {
    const c = cenarioGuardrail({
      termos: [],
      limiteCentavos: 20000,
      jobs: [{ fim: "2026-12-01 10:00:00", custo: 5000 }],
      custoImagemCentavos: 9000,
    })
    await c.semear()

    const inicio = await c.pipeline.iniciar({
      projetoId: PROJETO,
      briefId: 1,
      prompt: "roteiro visual de atendimento ágil",
    })
    expect(inicio.custoEstimadoCentavos).toBe(9000) // o número do ctx é o do gate
    expect(c.banco.auditorias.filter((a) => a.acao.startsWith("orcamento_"))).toHaveLength(0)
    expect(c.fila.listar()).toHaveLength(1)
  })

  it("o gate usa SOMENTE o custo estimado do ctx: nenhuma query a provedores_modelos pelo gancho", async () => {
    const c = cenarioGuardrail({
      termos: [],
      limiteCentavos: 20000,
      jobs: GASTO_160,
      custoImagemCentavos: 9000,
    })
    await c.semear()
    await expect(
      c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1, prompt: "fluxo de atendimento em 3 passos" }),
    ).rejects.toBeInstanceOf(ErroPreGeracaoArte)

    expect(c.banco.queries.some((q) => q.includes("provedores_modelos"))).toBe(false)
  })

  it("faceless vem antes do orçamento: prompt vetado não gera efeito colateral de orçamento", async () => {
    const c = cenarioGuardrail({
      termos: ["símbolo proibido"],
      limiteCentavos: 20000,
      jobs: GASTO_160,
      custoImagemCentavos: 9000,
    })
    await c.semear()

    await expect(
      c.pipeline.iniciar({
        projetoId: PROJETO,
        briefId: 1,
        prompt: "peça com o símbolo proibido no centro",
      }),
    ).rejects.toBeInstanceOf(ErroPreGeracaoArte)

    expect(c.banco.auditorias.some((a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS)).toBe(true)
    // avaliarGeracao nunca rodou → nenhum efeito de orçamento (nem alerta, nem sync):
    expect(c.banco.auditorias.some((a) => a.acao.startsWith("orcamento_"))).toBe(false)
    expect(c.banco.estado.gastoAtual).toBeNull()
  })
})

// ============================================================================
// 3. Utilidades puras do contrato
// ============================================================================

describe("ganchos — utilitários", () => {
  it("mascararTrecho preserva comprimento e esconde o miolo", () => {
    expect(mascararTrecho("voz")).toBe("v*z")
    expect(mascararTrecho("ab")).toBe("**")
    expect(mascararTrecho("a")).toBe("*")
    expect(mascararTrecho("")).toBe("")
    expect(mascararTrecho("voz do alexandre")).toBe("v** ** ********e")
  })

  it("ErroPreGeracaoGuardrail é ErroPreGeracaoArte (contrato dos pipelines preservado)", () => {
    const erro = new ErroPreGeracaoGuardrail("x", "faceless", {
      motivo: "faceless",
      briefId: 1,
      rev: 1,
      termosEncontrados: ["t"],
      trechosMasqueados: ["*"],
    })
    expect(erro).toBeInstanceOf(ErroPreGeracaoArte)
    expect(erro.name).toBe("ErroPreGeracaoGuardrail")
  })
})
