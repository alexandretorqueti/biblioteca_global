// @vitest-environment node
/**
 * Gate pré-adapter do worker (macro #11, guard-rails, subtarefa 4 —
 * REQ-F-009 / REQ-F-010 / REQ-F-038).
 *
 * Superfície REAL: `OrquestradorWorker` executado com o gate
 * `criarGuardrailsPreAdapterWorker` de produção (t1 `LeitorTermosBloqueadosMySql`
 * + t2 `OrcamentoSemanalService` reais sobre executor fake — mesmo banco fake
 * do `ganchos.spec.ts`), fila/jobs/adapter em memória. Fakes só de
 * banco/provider (padrão `orquestrador-worker.spec.ts`).
 *
 * Critérios de aceite comprovados aqui:
 *  1. Job `roteiro` com termo bloqueado: adapter fake com ZERO chamadas,
 *     status final 'falho', logs do job citando 'faceless_termo' e linha de
 *     auditoria `pregeracao_bloqueado_faceless` (entidade `briefs`);
 *  2. Job `tts` com handler custom registrado: o gate roda ANTES do dispatch
 *     — handler nunca chamado (fallback do aceite também sobre o caminho
 *     custom); termo fora do /config (só fallback) também veta;
 *  3. Orçamento esgotado (100%) no momento da execução: job de vídeo bloqueado
 *     pré-adapter MESMO com `meta.guardrails.confirmarEstouro=true`;
 *  4. Estouro (prevido estoura, < 100%): sem flag → bloqueio auditado; com a
 *     flag na ENTRADA do job → passa (confirmação viaja no job, nunca em
 *     estado global) e nenhuma auditoria de bloqueio é escrita;
 *  5. Jobs COM meta de pipeline de arte/carrossel NÃO são re-validados no
 *     worker (zero auditoria duplicada), mesmo com termo no prompt;
 *  6. Default no-op do token preserva o comportamento anterior do worker
 *     (job com termo bloqueado chega ao adapter quando o gate não é injetado);
 *  7. Retry com variação (`variacao.ts`) re-passa pelo gate: a variação do
 *     attempt 2 contendo o termo é rejeitada (1 chamada de adapter só).
 */
import { describe, expect, it, vi } from "vitest"
import { MemoriaFilaRepositorio } from "../../../common/fila"
import {
  ErroTransitorio,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import { EnfileiradorService } from "../enfileirador.service"
import { ResolvedorFilasMemoria } from "../fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../jobs-orquestrador.repositorio"
import { OrquestradorWorker, type OrquestradorWorkerOpcoes } from "../orquestrador-worker"
import {
  BloqueioGuardrailWorkerError,
  GUARDRAILS_PRE_ADAPTER_NOOP,
  criarGuardrailsPreAdapterWorker,
  jobMarcadoPorPipelineGated,
  lerGuardrailsDoJob,
} from "../guardrails-worker"
import { MARCADOR_VARIACAO } from "../variacao"
import { OrcamentoSemanalService } from "../../guardrails/orcamento.service"
import { LeitorTermosBloqueadosMySql } from "../../guardrails/termos-bloqueados"
import type { ResolvedorTermosBloqueados } from "../../guardrails/tipos"
import {
  ACAO_AUDIT_BLOQUEIO_ESGOTADO,
  ACAO_AUDIT_BLOQUEIO_ESTOURO,
  ACAO_AUDIT_BLOQUEIO_FACELESS,
} from "../../guardrails/ganchos"
import type { ExecutorSql } from "../../cofre/cofre-repositorio"

const PROJETO = 11
const AGORA = new Date("2026-12-05T12:00:00Z") // sábado da 2026-W49 (2026-11-30 … 2026-12-06 UTC)
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const assentar = () => sleep(2)

function dataParam(valor: string): number {
  return Date.parse(valor.replace(" ", "T") + "Z")
}

function relógioControlavel(inicio = 1_700_000_000_000) {
  let t = inicio
  return {
    agora: () => new Date(t),
    avançar: (ms: number) => {
      t += ms
    },
  }
}

/** Entrada da linha do job com extras de pipeline/guard-rails (cast pontual). */
type EntradaDeJob = NonNullable<
  Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"]
>
const entrada = (v: Record<string, unknown>) => v as unknown as EntradaDeJob

interface AuditoriaFake {
  ator: string | null
  acao: string
  entidade: string | null
  entidade_id: number | null
  payload: Record<string, unknown>
}

interface BancoFakeOpts {
  termos?: string[] | null
  limiteCentavos?: number | null
  jobs?: { fim: string; custo: number }[]
  confirmacaoAdmin?: boolean | null
}

/**
 * Banco fake (mesmo contrato do `ganchos.spec.ts`): SQLs estáticos de
 * t1/t2 + INSERT do gate; SQL desconhecido ESTOURA. `auditorias` captura
 * apenas as linhas escritas pelo gate (o worker usa outro repo de audit).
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
  const jobs = opts.jobs ?? []

  const executor: ExecutorSql = {
    async execute(sql, params = []) {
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
            typeof p[4] === "string"
              ? (JSON.parse(p[4]) as Record<string, unknown>)
              : (p[4] as Record<string, unknown>),
        })
        return [[{ insertId: auditorias.length }], []]
      }
      throw new Error(`banco fake: SQL inesperado: ${sql}`)
    },
  }

  return { executor, auditorias, estado }
}

// ============================================================================
// Cenário: worker real + gate real (t1+t2 sobre banco fake) + adapter spy
// ============================================================================

interface OptsCenario extends BancoFakeOpts {
  /** false → worker SEM o gate injetado (caminho do default no-op). */
  gate?: boolean
}

function cenario(comportamentos: Record<string, (entrada: { prompt: string }) => GeracaoBruta | Promise<GeracaoBruta>> = {}, opts: OptsCenario = {}) {
  const banco = bancoFake(opts)
  const orcamento = new OrcamentoSemanalService({
    resolvedor: { paraProjeto: async () => banco.executor },
    realtime: null,
    agora: () => AGORA,
  })
  const resolvedorTermos: ResolvedorTermosBloqueados = {
    paraProjeto: async () => new LeitorTermosBloqueadosMySql(banco.executor),
  }
  const gate = criarGuardrailsPreAdapterWorker({
    resolvedorTermos,
    orcamento,
    resolvedorExecutor: { paraProjeto: async () => banco.executor },
  })

  const chamadasAdapter: string[] = []
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)
  const protocolo: ImplementacaoProtocolo = {
    nome: "stub_gate",
    detecta: (linha: LinhaProvedorModelo) => linha.nome in comportamentos,
    criar: (ctx) => async (e) => {
      chamadasAdapter.push(String((e as { prompt?: string }).prompt ?? ""))
      return comportamentos[ctx.linha.nome]!(e as { prompt: string })
    },
  }
  registry.registrarProtocolo(protocolo, true)

  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const relogio = relógioControlavel()
  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )
  const criarWorker = (ops: Partial<OrquestradorWorkerOpcoes> = {}) =>
    new OrquestradorWorker(
      {
        projetoId: PROJETO,
        fila,
        registry,
        jobs,
        guardrails: opts.gate === false ? undefined : gate,
      },
      { workerId: "W1", agora: relogio.agora, pollIntervalMs: 100_000, ...ops },
    )

  return { banco, fila, jobs, enfileirador, criarWorker, chamadasAdapter, relogio, provedores }
}

async function semearLinha(
  c: ReturnType<typeof cenario>,
  nome: string,
  tipo: "image" | "llm" | "tts" | "video",
  unidade: string,
  custoUnitarioCentavos: number,
): Promise<LinhaProvedorModelo> {
  return c.provedores.inserir({
    nome,
    tipo,
    endpoint: "https://stub.exemplo.com/gerar",
    custoUnitarioCentavos,
    unidadeCusto: unidade,
  })
}

const motivosDe = async (c: ReturnType<typeof cenario>, jobId: number): Promise<string> => {
  const fim = await c.fila.obterJob(jobId)
  const logs = (fim?.logs ?? {}) as Record<string, unknown>
  const motivos = Array.isArray(logs.motivosFalha) ? (logs.motivosFalha as unknown[]) : []
  return motivos.map(String).join(" | ")
}

const META_ARTE = {
  origem: "arte",
  pecaId: 3,
  briefId: 9,
  rev: 1,
  canalId: 1,
  campanhaId: null,
  especificacao: { largura: 1024, altura: 1024, formato: "png" },
  utm: { url: "https://lnk.exemplo.com/?utm_content=peca-3" },
}

const META_CARROSSEL = {
  origem: "carrossel",
  pecaId: 4,
  briefId: 10,
  rev: 1,
  canalId: 1,
  campanhaId: null,
  indiceTela: 0,
  totalTelas: 5,
  identidade: "identidade-abc",
  especificacao: { largura: 1080, altura: 1350, formato: "png" },
  utm: { url: "https://lnk.exemplo.com/?utm_content=peca-4" },
}

// ============================================================================
// 1 — roteiro com termo bloqueado: 0 chamadas de adapter, 'falho', logs + auditoria
// ============================================================================

describe("Gate pré-adapter — faceless sobre a cadeia de vídeo", () => {
  it("job 'roteiro' com termo de /config: adapter 0×, status 'falho', logs citam 'faceless_termo', auditoria escrita", async () => {
    const c = cenario(
      { "stub-roteiro": () => ({ artefato: "roteiro-texto" }) },
      { termos: ["montagem com rosto"], limiteCentavos: 100_000 },
    )
    const linha = await semearLinha(c, "stub-roteiro", "llm", "mil tokens", 5)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "roteiro",
      provider: String(linha.id),
      modelo: "stub-roteiro",
      prompt: "roteiro do vídeo: abertura com montagem com rosto do narrador",
      rev: 1,
    })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    const fim = await c.fila.obterJob(job.job.id)
    expect(fim?.status).toBe("falho")
    expect(c.chamadasAdapter).toHaveLength(0) // provider jamais tocado
    expect(await motivosDe(c, job.job.id)).toContain("faceless_termo")

    const audit = c.banco.auditorias.find((a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS)
    expect(audit).toBeDefined()
    expect(audit?.entidade).toBe("briefs")
    expect(audit?.payload.jobId).toBe(job.job.id)
    expect(audit?.payload.termosEncontrados).toContain("montagem com rosto")
    expect(audit?.payload.origem).toBe("worker_pre_adapter")
  })

  it("fallback sempre aplicado: termo fora do /config ('voz do Alexandre') veta mesmo com config vazia", async () => {
    const c = cenario(
      { "stub-roteiro": () => ({ artefato: "roteiro-texto" }) },
      { termos: [], limiteCentavos: 100_000 },
    )
    const linha = await semearLinha(c, "stub-roteiro", "llm", "mil tokens", 5)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "roteiro",
      provider: String(linha.id),
      modelo: "stub-roteiro",
      prompt: "narração usando a voz do Alexandre no intro",
      rev: 1,
    })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    expect((await c.fila.obterJob(job.job.id))?.status).toBe("falho")
    expect(c.chamadasAdapter).toHaveLength(0)
    expect(c.banco.auditorias.some((a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS)).toBe(true)
  })

  it("job 'tts' com handler custom: gate roda ANTES do dispatch — handler 0× e 'falho'", async () => {
    const c = cenario(
      { "stub-tts": () => ({ artefato: "audio.mp3" }) },
      { termos: ["narração clonada"], limiteCentavos: 100_000 },
    )
    const linha = await semearLinha(c, "stub-tts", "tts", "segundo", 2)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "tts",
      provider: String(linha.id),
      modelo: "stub-tts",
      prompt: "gerar tts com narração clonada do fundador",
      rev: 1,
    })

    const worker = c.criarWorker()
    const handler = vi.fn(async () => ({}))
    worker.registrarHandler("tts", handler)
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    expect(handler).not.toHaveBeenCalled()
    expect((await c.fila.obterJob(job.job.id))?.status).toBe("falho")
    expect(await motivosDe(c, job.job.id)).toContain("faceless_termo")
  })
})

// ============================================================================
// 2/3 — orçamento: esgotado (absoluto) e estouro com confirmação via meta
// ============================================================================

describe("Gate pré-adapter — orçamento semanal na execução", () => {
  it("100% do limite no momento da execução: bloqueio MESMO com meta.guardrails.confirmarEstouro=true", async () => {
    const c = cenario(
      { "stub-render": () => ({ artefato: "mp4" }) },
      {
        termos: [],
        limiteCentavos: 10_000,
        // gasto da semana 2026-W49: 10.000 centavos = 100% do limite
        jobs: [{ fim: "2026-12-03 10:00:00", custo: 10_000 }],
      },
    )
    const linha = await semearLinha(c, "stub-render", "video", "segundo", 50)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "render",
      provider: String(linha.id),
      modelo: "stub-render",
      prompt: "render da timeline do vídeo semanal",
      rev: 1,
      // A fachada grava a confirmação do Admin NA ENTRADA do job:
      entrada: entrada({ guardrails: { confirmarEstouro: true } }),
    })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    expect((await c.fila.obterJob(job.job.id))?.status).toBe("falho")
    expect(c.chamadasAdapter).toHaveLength(0)
    expect(await motivosDe(c, job.job.id)).toContain("orcamento_esgotado")
    const audit = c.banco.auditorias.find((a) => a.acao === ACAO_AUDIT_BLOQUEIO_ESGOTADO)
    expect(audit).toBeDefined()
    expect(audit?.payload.absoluto).toBe(true)
    expect(audit?.payload.gastoCentavos).toBe(10_000)
  })

  it("estouro previsto (gasto < 100%) SEM flag na entrada: bloqueio auditado 'orcamento_estouro'", async () => {
    const c = cenario(
      { "stub-verificacao": () => ({ artefato: "ok" }) },
      {
        termos: [],
        limiteCentavos: 10_000,
        jobs: [{ fim: "2026-12-03 10:00:00", custo: 6_000 }], // 60%
        confirmacaoAdmin: null, // semana SEM confirmação registrada
      },
    )
    const linha = await semearLinha(c, "stub-verificacao", "image", "imagem", 5_001)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "verificacao",
      provider: String(linha.id),
      modelo: "stub-verificacao",
      prompt: "verificação de frames finais",
      rev: 1,
    })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    expect((await c.fila.obterJob(job.job.id))?.status).toBe("falho")
    expect(c.chamadasAdapter).toHaveLength(0)
    expect(await motivosDe(c, job.job.id)).toContain("orcamento_estouro")
    expect(c.banco.auditorias.some((a) => a.acao === ACAO_AUDIT_BLOQUEIO_ESTOURO)).toBe(true)
  })

  it("estouro previsto COM meta.guardrails.confirmarEstouro=true na entrada: job passa e NENHUMA auditoria de bloqueio", async () => {
    const c = cenario(
      { "stub-verificacao": () => ({ artefato: "ok" }) },
      {
        termos: [],
        limiteCentavos: 10_000,
        jobs: [{ fim: "2026-12-03 10:00:00", custo: 6_000 }],
        confirmacaoAdmin: null, // só a flag do job pode liberar (nada global)
      },
    )
    const linha = await semearLinha(c, "stub-verificacao", "image", "imagem", 5_001)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "verificacao",
      provider: String(linha.id),
      modelo: "stub-verificacao",
      prompt: "verificação de frames finais",
      rev: 1,
      entrada: entrada({ pipeline: { guardrails: { confirmarEstouro: true } } }),
    })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    expect((await c.fila.obterJob(job.job.id))?.status).toBe("pronto")
    expect(c.chamadasAdapter).toHaveLength(1)
    expect(
      c.banco.auditorias.some(
        (a) => a.acao === ACAO_AUDIT_BLOQUEIO_ESTOURO || a.acao === ACAO_AUDIT_BLOQUEIO_ESGOTADO,
      ),
    ).toBe(false)
  })
})

// ============================================================================
// 4 — arte/carrossel não re-validados; default no-op; variação de retry
// ============================================================================

describe("Gate pré-adapter — discriminação e default", () => {
  it("job com meta do pipeline de ARTE: worker não re-valida (0 auditoria, adapter chamado mesmo com termo)", async () => {
    const c = cenario(
      { "stub-imagem": () => ({ artefato: "png" }) },
      { termos: ["b-roll com rosto"], limiteCentavos: 100_000 },
    )
    const linha = await semearLinha(c, "stub-imagem", "image", "imagem", 10)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(linha.id),
      modelo: "stub-imagem",
      // Em produção esse prompt teria sido vetado NO ENFILEIRAMENTO pelo
      // gancho de t3 (meta arte); aqui prova apenas que o worker não o
      // re-valida nem duplica auditoria.
      prompt: "b-roll com rosto estilizado",
      rev: 1,
      entrada: entrada({ pipeline: META_ARTE }),
    })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    expect(c.banco.auditorias).toHaveLength(0)
    expect(c.chamadasAdapter).toHaveLength(1)
    expect((await c.fila.obterJob(job.job.id))?.status).toBe("pronto")
  })

  it("job com meta do pipeline de CARROSSEL: idem — sem dupla validação", async () => {
    const c = cenario(
      { "stub-tela": () => ({ artefato: "png" }) },
      { termos: [], limiteCentavos: 100_000 },
    )
    const linha = await semearLinha(c, "stub-tela", "image", "imagem", 10)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(linha.id),
      modelo: "stub-tela",
      prompt: "tela 1 do carrossel",
      rev: 1,
      entrada: entrada({ pipeline: META_CARROSSEL }),
    })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    expect(c.banco.auditorias).toHaveLength(0)
    expect((await c.fila.obterJob(job.job.id))?.status).toBe("pronto")
  })

  it("default no-op do token: worker SEM gate injetado preserva comportamento (termo bloqueado chega ao adapter)", async () => {
    const c = cenario(
      { "stub-roteiro": () => ({ artefato: "roteiro-texto" }) },
      { termos: ["montagem com rosto"], limiteCentavos: 100_000, gate: false },
    )
    const linha = await semearLinha(c, "stub-roteiro", "llm", "mil tokens", 5)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "roteiro",
      provider: String(linha.id),
      modelo: "stub-roteiro",
      prompt: "roteiro com montagem com rosto",
      rev: 1,
    })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    expect(c.chamadasAdapter).toHaveLength(1) // specs existentes intactos
    expect((await c.fila.obterJob(job.job.id))?.status).toBe("pronto")
    expect(c.banco.auditorias).toHaveLength(0)
    await expect(GUARDRAILS_PRE_ADAPTER_NOOP.avaliar({
      projetoId: PROJETO,
      jobId: 1,
      jobTipo: "roteiro",
      attempt: 1,
      rev: 1,
      promptBase: "x",
      promptFinalTentativa: "x",
      entradaBase: {},
      custoEstimadoCentavos: 0,
    })).resolves.toBeUndefined()
  })

  it("retry com variação re-passa pelo gate: termo presente só na variação do attempt 2 → job 'falho' com 1 chamada de adapter", async () => {
    const c = cenario(
      {
        "stub-roteiro": () => {
          throw new ErroTransitorio("provedor 503 (simulado)")
        },
      },
      { termos: [MARCADOR_VARIACAO.replace("[", "")], limiteCentavos: 100_000 },
    )
    const linha = await semearLinha(c, "stub-roteiro", "llm", "mil tokens", 5)
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "roteiro",
      provider: String(linha.id),
      modelo: "stub-roteiro",
      prompt: "roteiro limpo da semana", // attempt 1 não contém o termo
      rev: 1,
    })

    const worker = c.criarWorker()
    await worker.tick() // attempt 1: gate passa, adapter falha (transitório) → retry
    await worker.aguardarExecuções()
    await assentar()
    expect((await c.fila.obterJob(job.job.id))?.status).toBe("fila")
    expect(c.chamadasAdapter).toHaveLength(1)

    c.relogio.avançar(5_000) // backoff base default do FilaWorker (5000ms)
    await worker.tick() // attempt 2: prompt_final variado contém o termo → veto
    await worker.aguardarExecuções()
    await assentar()

    const fim = await c.fila.obterJob(job.job.id)
    expect(fim?.status).toBe("falho")
    expect(fim?.attempt).toBe(2) // falha PERMANENTE: retry extra não é gasto
    expect(c.chamadasAdapter).toHaveLength(1) // provider do attempt 2 nunca chamado
    const motivos = await motivosDe(c, job.job.id)
    expect(motivos).toContain("faceless_termo")
    const audit = c.banco.auditorias.find((a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS)
    expect(audit?.payload.attempt).toBe(2)
  })
})

// ============================================================================
// Purezas do contrato (discriminador e leitura da flag)
// ============================================================================

describe("Gate pré-adapter — purezas do discriminador/meta", () => {
  it("lerGuardrailsDoJob: meta do pipeline > entrada direta > null; nunca deduz de estado global", () => {
    expect(lerGuardrailsDoJob(entrada({ pipeline: { guardrails: { confirmarEstouro: true } } }))).toEqual({ confirmarEstouro: true })
    expect(lerGuardrailsDoJob(entrada({ guardrails: { confirmarEstouro: "sim" } }))).toEqual({ confirmarEstouro: false })
    expect(lerGuardrailsDoJob(entrada({}))).toBeNull()
    expect(lerGuardrailsDoJob(null)).toBeNull()
  })

  it("jobMarcadoPorPipelineGated: arte/carrossel sim; vídeo/sem meta não", () => {
    expect(jobMarcadoPorPipelineGated(entrada({ pipeline: META_ARTE }))).toBe(true)
    expect(jobMarcadoPorPipelineGated(entrada({ pipeline: META_CARROSSEL }))).toBe(true)
    expect(jobMarcadoPorPipelineGated(entrada({ pipeline: { origem: "video" } }))).toBe(false)
    expect(jobMarcadoPorPipelineGated(entrada({ prompt: "x" }))).toBe(false)
  })

  it("BloqueioGuardrailWorkerError transporta motivo canônico e detalhes", async () => {
    const c = cenario({}, { termos: ["rosto realista"], limiteCentavos: 100_000 })
    const gate = criarGuardrailsPreAdapterWorker({
      resolvedorTermos: { paraProjeto: async () => new LeitorTermosBloqueadosMySql(c.banco.executor) },
      orcamento: new OrcamentoSemanalService({
        resolvedor: { paraProjeto: async () => c.banco.executor },
        realtime: null,
        agora: () => AGORA,
      }),
      resolvedorExecutor: { paraProjeto: async () => c.banco.executor },
    })
    await expect(
      gate.avaliar({
        projetoId: PROJETO,
        jobId: 77,
        jobTipo: "broll",
        attempt: 1,
        rev: 2,
        promptBase: "b-roll com rosto realista",
        promptFinalTentativa: "b-roll com rosto realista",
        entradaBase: {},
        custoEstimadoCentavos: 10,
      }),
    ).rejects.toBeInstanceOf(BloqueioGuardrailWorkerError)
  })
})
