// @vitest-environment node
/**
 * EnfileiradorService × `provedores_modelos.custo_unitario_centavos`
 * (macro #11, subtarefa 2 — REQ-F-002).
 *
 * Critérios de aceite comprovados aqui:
 * 1. Todo job enfileirado nasce com `custoEstimadoCentavos` = custoUnitario
 *    do modelo RESOLVIDO × unidades estimadas da etapa (llm token, image
 *    imagem, video/tts segundo; `unidadesEstimadas` explícito vence);
 * 2. Alterar o custoUnitario da linha (X → Y) muda a estimativa do PRÓXIMO
 *    job sem restart/redeploy — a leitura é fresca a cada enfileiramento
 *    (zero cache de config em módulo); jobs antigos preservam a estimativa
 *    do momento em que entraram na fila;
 * 3. Todas as etapas com modelo resolvido (roteiro/imagem/video/tts) saem
 *    com custoEstimado preenchido; etapa local sem adapter estima 0
 *    (estimativa válida, diferente de ausente);
 * 4. Regressão UC-09: o custo estimado gravado no enfileiramento é o número
 *    que o gate pré-adapter (orçamento) recebe; custo real segue coerente
 *    com o mesmo custoUnitario (fallback do estimado sem reporte; recálculo
 *    por unidade reportada — `quantidadeReal` — quando o provedor reporta).
 *
 * Sem MySQL na suíte: o repositório de provedores é um port em memória com
 * `setCusto()` — simula o UPDATE do painel `/config` no MESMO registry e
 * enfileirador vivos (nenhum reinício de módulo).
 */
import { describe, expect, it, vi } from "vitest"
import { MemoriaFilaRepositorio } from "../../../common/fila"
import type {
  GeracaoBruta,
  ImplementacaoProtocolo,
  LinhaProvedorModelo,
} from "../adapters/contratos"
import {
  ProvedorRegistry,
  type NovaLinhaProvedorModelo,
  type RepositorioProvedoresModelos,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import { EnfileiradorService } from "../enfileirador.service"
import { ResolvedorFilasMemoria } from "../fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../jobs-orquestrador.repositorio"
import {
  OrquestradorWorker,
  type OrquestradorWorkerOpcoes,
} from "../orquestrador-worker"
import type {
  GuardrailsPreAdapterArgs,
  GuardrailsPreAdapterWorker,
} from "../guardrails-worker"

const PROJETO = 11

// ============================================================================
// Port de provedores com UPDATE de custo (o que a suíte não tem no Memória
// padrão é exatamente a mutação "编辑 `/config` sem redeploy" do aceite)
// ============================================================================

class RepoProvedoresMutable implements RepositorioProvedoresModelos {
  private readonly linhas = new Map<number, LinhaProvedorModelo>()
  private proximoId = 1

  async buscarPorId(id: number): Promise<LinhaProvedorModelo | undefined> {
    const linha = this.linhas.get(id)
    return linha ? { ...linha } : undefined
  }

  async listarAtivos(): Promise<LinhaProvedorModelo[]> {
    return Array.from(this.linhas.values())
      .filter((l) => l.ativo)
      .sort((a, b) => a.id - b.id)
      .map((l) => ({ ...l }))
  }

  async inserir(input: NovaLinhaProvedorModelo): Promise<LinhaProvedorModelo> {
    const linha: LinhaProvedorModelo = {
      id: this.proximoId++,
      nome: input.nome,
      tipo: input.tipo,
      endpoint: input.endpoint ?? "https://stub.exemplo.com/gerar",
      ativo: input.ativo !== false,
      custoUnitarioCentavos: input.custoUnitarioCentavos ?? 0,
      unidadeCusto: input.unidadeCusto ?? "chamada",
      chaveRef: input.chaveRef ?? null,
    }
    this.linhas.set(linha.id, linha)
    return { ...linha }
  }

  /** Simula o UPDATE de `custo_unitario_centavos` vindo do `/config`. */
  setCusto(id: number, valor: number): void {
    const linha = this.linhas.get(id)
    if (!linha) throw new Error(`linha ${id} inexistente (teste)`)
    this.linhas.set(id, { ...linha, custoUnitarioCentavos: valor })
  }
}

// ============================================================================
// Harness: fila/jobs/registry/enfileirador em memória (padrão dos specs t3)
// ============================================================================

function protocoloStub(
  comportamentos: Record<string, (linha: LinhaProvedorModelo) => GeracaoBruta | Promise<GeracaoBruta>>,
): ImplementacaoProtocolo {
  return {
    nome: "stub_custo_unitario",
    detecta: (linha) => linha.nome in comportamentos,
    criar: (ctx) => async () => comportamentos[ctx.linha.nome]!(ctx.linha),
  }
}

interface Cenario {
  fila: MemoriaFilaRepositorio
  jobs: RepositorioJobsOrquestradorMemoria
  provedores: RepoProvedoresMutable
  registry: ProvedorRegistry
  enfileirador: EnfileiradorService
  gateChamadas: GuardrailsPreAdapterArgs[]
  criarWorker: (ops?: Partial<OrquestradorWorkerOpcoes>) => OrquestradorWorker
}

function cenario(
  comportamentos: Record<string, (linha: LinhaProvedorModelo) => GeracaoBruta | Promise<GeracaoBruta>> = {},
): Cenario {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepoProvedoresMutable()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)
  // stub SEMPRE antes do fallback genérico (mesma ordem do spec do worker) e
  // o Memória padrão continua disponível para linhas sem comportamento.
  registry.registrarProtocolo(protocoloStub(comportamentos), true)
  const gateChamadas: GuardrailsPreAdapterArgs[] = []
  const gate: GuardrailsPreAdapterWorker = {
    avaliar: vi.fn(async (args: GuardrailsPreAdapterArgs) => {
      gateChamadas.push({ ...args })
    }),
  }
  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )
  const criarWorker = (ops: Partial<OrquestradorWorkerOpcoes> = {}): OrquestradorWorker =>
    new OrquestradorWorker(
      { projetoId: PROJETO, fila, registry, jobs, guardrails: gate },
      {
        workerId: "W-CUSTO",
        pollIntervalMs: 100_000, // loop automático desligado; ticks manuais
        backoffBaseMs: 1000,
        backoffFator: 2,
        leaseDuracaoMs: 60_000,
        heartbeatIntervalMs: 100_000,
        ...ops,
      },
    )
  return { fila, jobs, provedores, registry, enfileirador, gateChamadas, criarWorker }
}

// ============================================================================
// 1 — custoUnitario × unidades da etapa ⇒ custoEstimado do job
// ============================================================================

describe("custoUnitario do modelo resolvido alimenta custoEstimado (por unidade da etapa)", () => {
  it("roteiro (token), imagem (imagem), video via render (segundo) e tts (segundo) estimam proporcionais", async () => {
    const c = cenario()
    const llm = await c.provedores.inserir({
      nome: "m-roteiro", tipo: "llm", unidadeCusto: "token", custoUnitarioCentavos: 2,
    })
    const image = await c.provedores.inserir({
      nome: "m-arte", tipo: "image", unidadeCusto: "imagem", custoUnitarioCentavos: 10,
    })
    const video = await c.provedores.inserir({
      nome: "m-video", tipo: "video", unidadeCusto: "segundo", custoUnitarioCentavos: 30,
    })
    const tts = await c.provedores.inserir({
      nome: "m-voz", tipo: "tts", unidadeCusto: "segundo", custoUnitarioCentavos: 5,
    })

    // roteiro — provider numérico (linha exata resolvida por precedência no pipeline)
    const roteiro = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "roteiro",
      provider: String(llm.id),
      modelo: llm.nome,
      prompt: "roteiro 30s sobre automação de atendimento",
      rev: 1,
      entrada: { tokensEstimados: 500 },
    })
    expect(roteiro.custoEstimadoCentavos).toBe(1000) // 2 centavos/token × 500
    expect((await c.fila.obterJob(roteiro.job.id))?.custoEstimadoCentavos).toBe(1000)

    // imagem — unidades = quantidade pedida
    const imagem = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(image.id),
      modelo: image.nome,
      prompt: "thumbnail 1280x720",
      rev: 1,
      entrada: { quantidade: 3 },
    })
    expect(imagem.custoEstimadoCentavos).toBe(30) // 10 centavos/imagem × 3

    // video — etapa `render` sem provider numérico: resolução por tipo+nome
    const videoJob = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "render",
      modelo: video.nome,
      prompt: "render peca teste: 4 slides",
      rev: 1,
      entrada: { duracaoSegundos: 45 },
    })
    expect(videoJob.custoEstimadoCentavos).toBe(1350) // 30 centavos/seg × 45
    expect((await c.fila.obterJob(videoJob.job.id))?.custoEstimadoCentavos).toBe(1350)

    // tts — unidade derivada da duração estimada do roteiro
    const ttsJob = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "tts",
      modelo: tts.nome,
      prompt: "narracao pt-br do roteiro aprovado",
      rev: 1,
      entrada: { duracaoSegundos: 30 },
    })
    expect(ttsJob.custoEstimadoCentavos).toBe(150) // 5 centavos/seg × 30
    expect((await c.fila.obterJob(ttsJob.job.id))?.custoEstimadoCentavos).toBe(150)
  })

  it("`unidadesEstimadas` explícito vence a derivação da unidade (pré-cálculo do pipeline)", async () => {
    const c = cenario()
    const image = await c.provedores.inserir({
      nome: "m-arte", tipo: "image", unidadeCusto: "imagem", custoUnitarioCentavos: 10,
    })
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(image.id),
      prompt: "telas do carrossel",
      rev: 1,
      entrada: { quantidade: 3, unidadesEstimadas: 7 },
    })
    expect(job.custoEstimadoCentavos).toBe(70) // 10 × 7 (explícito), não 10 × 3
  })

  it("etapa sem modelo resolvido (montagem/verificação locais) estima 0 — válida, não ausente", async () => {
    const c = cenario()
    const montagem = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "montagem",
      prompt: "junta clipes no ffmpeg",
      rev: 1,
    })
    expect(montagem.custoEstimadoCentavos).toBe(0)
    expect((await c.fila.obterJob(montagem.job.id))?.custoEstimadoCentavos).toBe(0)

    const verificacao = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "verificacao",
      provider: null,
      modelo: null,
      prompt: "verificação §7/§11",
      rev: 1,
      entrada: { quantidade: 1 },
    })
    expect(verificacao.custoEstimadoCentavos).toBe(0)
  })

  it("custoEstimadoParaJob (pré-checagem das pipelines) iguala o valor gravado no enfileiramento", async () => {
    const c = cenario()
    const image = await c.provedores.inserir({
      nome: "m-arte", tipo: "image", unidadeCusto: "imagem", custoUnitarioCentavos: 40,
    })
    const input = {
      tipo: "imagem",
      provider: String(image.id),
      prompt: "arte de teste",
      rev: 1,
      entrada: { quantidade: 3 },
    } as const
    const pre = await c.enfileirador.custoEstimadoParaJob(PROJETO, input)
    const job = await c.enfileirador.enfileirarJob(PROJETO, input)
    expect(pre).toBe(120)
    expect(job.custoEstimadoCentavos).toBe(pre)
  })
})

// ============================================================================
// 2 — sem cache: UPDATE do custoUnitario vale no próximo enfileiramento
// ============================================================================

describe("custoUnitario alterado no /config vale sem restart/redeploy (leitura fresca)", () => {
  it("X → Y → Z: cada enfileiramento usa o custo vigente da linha; jobs antigos preservam o seu", async () => {
    const c = cenario()
    const image = await c.provedores.inserir({
      nome: "m-arte", tipo: "image", unidadeCusto: "imagem", custoUnitarioCentavos: 10,
    })
    const payload = {
      tipo: "imagem" as const,
      provider: String(image.id),
      modelo: image.nome,
      prompt: "banner semanal",
      rev: 1,
      entrada: { quantidade: 2 },
    }

    // X = 10 → 20
    const jobX = await c.enfileirador.enfileirarJob(PROJETO, payload)
    expect(jobX.custoEstimadoCentavos).toBe(20)

    // /config grava Y = 45 no MESMO registry/enfileirador (zero cache):
    c.provedores.setCusto(image.id, 45)
    const jobY = await c.enfileirador.enfileirarJob(PROJETO, payload)
    expect(jobY.custoEstimadoCentavos).toBe(90) // 45 × 2
    expect((await c.fila.obterJob(jobY.job.id))?.custoEstimadoCentavos).toBe(90)

    // e mais uma mudança, para provar que não é coincidência de uma leitura:
    c.provedores.setCusto(image.id, 1)
    const jobZ = await c.enfileirador.enfileirarJob(PROJETO, payload)
    expect(jobZ.custoEstimadoCentavos).toBe(2) // 1 × 2

    // A estimativa é snapshot do momento do enfileiramento: X continua 20.
    expect((await c.fila.obterJob(jobX.job.id))?.custoEstimadoCentavos).toBe(20)
  })

  it("resolução por tipo+nome (sem provider numérico) também reflete o custo novo", async () => {
    const c = cenario()
    const tts = await c.provedores.inserir({
      nome: "m-voz", tipo: "tts", unidadeCusto: "segundo", custoUnitarioCentavos: 5,
    })
    const payload = {
      tipo: "tts",
      modelo: "m-voz",
      prompt: "narracao pt-br",
      rev: 1,
      entrada: { duracaoSegundos: 12 },
    }
    const antes = await c.enfileirador.enfileirarJob(PROJETO, payload)
    expect(antes.custoEstimadoCentavos).toBe(60) // 5 × 12
    c.provedores.setCusto(tts.id, 7)
    const depois = await c.enfileirador.enfileirarJob(PROJETO, payload)
    expect(depois.custoEstimadoCentavos).toBe(84) // 7 × 12, sem reiniciar nada
  })
})

// ============================================================================
// 3 — regressão UC-09: estimado do enfileiramento compõe o gate de orçamento
// ============================================================================

describe("guard-rail de orçamento (UC-09) consome o custoEstimado do enfileiramento", () => {
  it("gate pré-adapter recebe previstoCentavos = custoUnitario × unidades da linha do job", async () => {
    const c = cenario({
      "m-arte": () => ({ artefato: "png-base64" }),
    })
    const image = await c.provedores.inserir({
      nome: "m-arte", tipo: "image", unidadeCusto: "imagem", custoUnitarioCentavos: 40,
    })
    const { job } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(image.id),
      modelo: image.nome,
      prompt: "arte do aceite",
      rev: 1,
      entrada: { quantidade: 3 },
    })
    expect(job.custoEstimadoCentavos).toBe(120) // snapshot: 40 × 3

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()

    // O gate do orçamento recebe o valor gravado no enfileiramento (é o
    // `previstoCentavos` de `avaliarGeracao` — ver guardrails-worker.ts).
    const chamada = c.gateChamadas.find((a) => a.jobId === job.id)
    expect(chamada).toBeDefined()
    expect(chamada?.custoEstimadoCentavos).toBe(120)

    // Sem reporte de unidade no provedor, o custo real cai no estimado —
    // mesma fórmula (custoUnitario × quantidade), nunca vazio.
    const fim = await c.fila.obterJob(job.id)
    expect(fim?.status).toBe("pronto")
    expect(fim?.custoRealCentavos).toBe(120)
  })

  it("procedor reportando unidade (tokensUsados) recalcula o real com o MESMO custoUnitario", async () => {
    const c = cenario({
      "m-roteiro": () => ({ artefato: "json do roteiro", tokensUsados: 250 }),
    })
    const llm = await c.provedores.inserir({
      nome: "m-roteiro", tipo: "llm", unidadeCusto: "token", custoUnitarioCentavos: 2,
    })
    const { job } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "roteiro",
      provider: String(llm.id),
      modelo: llm.nome,
      prompt: "roteiro 60s",
      rev: 1,
      entrada: { tokensEstimados: 500 },
    })
    expect(job.custoEstimadoCentavos).toBe(1000) // 2 × 500 (estimado na fila)

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()

    const fim = await c.fila.obterJob(job.id)
    expect(fim?.status).toBe("pronto")
    // real = custoUnitario × quantidadeReal (250 tokens reportados) = 500 —
    // coerência estimado×real pela mesma linha de custo do registry.
    expect(fim?.custoRealCentavos).toBe(500)
  })
})
