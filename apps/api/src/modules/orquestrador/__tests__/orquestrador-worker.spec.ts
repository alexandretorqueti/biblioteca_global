// @vitest-environment node
/**
 * OrquestradorWorker + EnfileiradorService — motor sobre `common/fila`
 * (macro #11, subtarefa 3). Critérios de aceite comprovados aqui:
 *
 * 1. Simulação de falha: adapter que SEMPRE lança erro transitório termina
 *    `falho` com attempt=3 (1 + 2 retries), `prompt_final` da última
 *    tentativa carrega a variação determinística, notificação emitida (spy)
 *    e os demais jobs da fila continuam sendo processados (fila não trava);
 * 2. Todo job criado em teste nasce com `custoEstimado != null` e termina
 *    com `custoReal != null` — no `falho`, o custo real da despesa
 *    incorrida quando o provedor cobra;
 * 3. Reexecução após crash NÃO duplica custo (job 'gerando' com lease
 *    expirado é retomado; a segunda escrita cai na mesma chave canônica);
 * 4. Dois workers simultâneos nunca executam o mesmo job (claim exclusivo
 *    sobre o mesmo `FilaRepositorio` — padrão fila-worker.spec, memória).
 *
 * Registry/credenciais/fila/jobs são os ports em memória dos specs da
 * subtarefa 1 — nenhum MySQL na suíte.
 */
import { describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  MemoriaFilaRepositorio,
  chaveIdempotenciaCusto,
  type JobFila,
} from "../../../common/fila"
import {
  ErroPermanente,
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
import {
  EnfileiradorService,
  type JobEnfileirado,
} from "../enfileirador.service"
import { ResolvedorFilasMemoria } from "../fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../jobs-orquestrador.repositorio"
import { NotificadorFalhaAdmin, type NotificacaoFalhaArgs } from "../notificador-falha"
import {
  OrquestradorWorker,
  type OrquestradorWorkerOpcoes,
} from "../orquestrador-worker"
import { MARCADOR_VARIACAO, variarPrompt } from "../variacao"

const PROJETO = 7
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Flush de microtarefas (notificação fire-and-forget) entre ticks. */
const assentar = () => sleep(2)

function relógioControlavel(inicio = 1_700_000_000_000) {
  let t = inicio
  return {
    agora: () => new Date(t),
    avançar: (ms: number) => {
      t += ms
    },
  }
}

// ============================================================================
// Stub de protocolo: comportamento keyed pelo NOME DA LINHA — o mesmo canal
// de config de um adapter real, sem tocar em fetch.
// ============================================================================

interface ComportamentoStub {
  gerar(
    entrada: { prompt: string },
    linha: LinhaProvedorModelo,
    chamada: number,
  ): GeracaoBruta | Promise<GeracaoBruta>
}

function protocoloStub(comportamentos: Record<string, ComportamentoStub>): ImplementacaoProtocolo {
  return {
    nome: "stub_orquestrador",
    detecta: (linha) => linha.nome in comportamentos,
    criar: (ctx) => async (entrada) => comportamentos[ctx.linha.nome]!.gerar(entrada, ctx.linha, 0),
  }
}

interface Cenario {
  fila: MemoriaFilaRepositorio
  jobs: RepositorioJobsOrquestradorMemoria
  provedores: RepositorioProvedoresModelosMemoria
  registry: ProvedorRegistry
  notificacoes: NotificacaoFalhaArgs[]
  enfileirador: EnfileiradorService
  criarWorker: (workerId?: string, ops?: Partial<OrquestradorWorkerOpcoes>) => OrquestradorWorker
  relogio: ReturnType<typeof relógioControlavel>
}

function cenario(comportamentos: Record<string, ComportamentoStub> = {}): Cenario {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)
  if (Object.keys(comportamentos).length > 0) {
    registry.registrarProtocolo(protocoloStub(comportamentos), true)
  }
  const notificacoes: NotificacaoFalhaArgs[] = []
  const notificador = new NotificadorFalhaAdmin({
    usuarioAdminId: null, // sem realtime → caminho audit_log (fallback do aceite)
    resolvedorJobs: new ResolvedorJobsMemoria(jobs),
  })
  // spy por cima do notificador real: prova emissão E fallback audit_log.
  notificador.notificarFalha = vi.fn(async (args: NotificacaoFalhaArgs) => {
    notificacoes.push(args)
    await jobs.registrarAudit({
      ator: "orquestrador",
      acao: "job.falho",
      entidade: "jobs",
      entidadeId: args.jobId,
      payload: { motivo: args.motivo },
    })
  })
  const relogio = relógioControlavel()
  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )
  const criarWorker = (
    workerId = "W1",
    ops: Partial<OrquestradorWorkerOpcoes> = {},
  ): OrquestradorWorker =>
    new OrquestradorWorker(
      { projetoId: PROJETO, fila, registry, jobs, notificador },
      {
        workerId,
        agora: relogio.agora,
        pollIntervalMs: 100_000, // loop automático desligado; ticks manuais
        backoffBaseMs: 1000,
        backoffFator: 2,
        leaseDuracaoMs: 60_000,
        heartbeatIntervalMs: 100_000,
        ...ops,
      },
    )
  return { fila, jobs, provedores, registry, notificacoes, enfileirador, criarWorker, relogio }
}

async function semearLinha(
  c: Cenario,
  nome: string,
  tipo: "image" | "llm" | "tts" | "video",
  unidade: string,
  custoUnitario: number,
): Promise<LinhaProvedorModelo> {
  return c.provedores.inserir({
    nome,
    tipo,
    endpoint: "https://stub.exemplo.com/gerar",
    custoUnitarioCentavos: custoUnitario,
    unidadeCusto: unidade,
  })
}

// ============================================================================
// Critério 1 — falha simulada: 2 retries com variação, falho + notificação,
// fila segue
// ============================================================================

describe("OrquestradorWorker — falha simulada (retry 2× com variação de prompt)", () => {
  it("job morre 'falho' com attempt=3, prompt_final variado, notificação; fila viva", async () => {
    const mapeados: string[] = []
    const c = cenario({
      "stub-falha": {
        gerar: (entrada) => {
          mapeados.push(entrada.prompt)
          const erro = new ErroTransitorio("provedor 429 (simulado)")
          // despesa incorrida antes da falha — o worker deve registrá-la
          ;(erro as unknown as { custoRealCentavos?: number }).custoRealCentavos = 7
          throw erro
        },
      },
      "stub-image": {
        gerar: () => ({ artefato: "png-base64" }),
      },
    })
    const viva = await semearLinha(c, "stub-image", "image", "imagem", 10)
    const morta = await semearLinha(c, "stub-falha", "image", "imagem", 10)

    const jobFalho = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(morta.id),
      modelo: "stub-falha",
      prompt: "banner semanal",
      rev: 1,
    })
    const vivos: JobEnfileirado[] = []
    for (const prompt of ["arte viva 1", "arte viva 2"]) {
      vivos.push(
        await c.enfileirador.enfileirarJob(PROJETO, {
          tipo: "imagem",
          provider: String(viva.id),
          modelo: "stub-image",
          prompt,
          rev: 1,
        }),
      )
    }
    expect(jobFalho.custoEstimadoCentavos).not.toBeNull()

    const worker = c.criarWorker()

    // execução 1 falha → retry 1 (nextRetryAt = agora+1000)
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()
    expect((await c.fila.obterJob(jobFalho.job.id))?.status).toBe("fila")

    // execução 2 falha → retry 2 (backoff 2000)
    c.relogio.avançar(1000)
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    // execução 3 falha → retries esgotados → 'falho'
    c.relogio.avançar(2000)
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()

    const fim = await c.fila.obterJob(jobFalho.job.id)
    expect(fim?.status).toBe("falho")
    expect(fim?.attempt).toBe(3) // 1 inicial + 2 retries — nunca 4
    expect(c.notificacoes).toHaveLength(1)
    expect(c.notificacoes[0]!.jobId).toBe(jobFalho.job.id)
    expect(c.notificacoes[0]!.motivo).toContain("429")
    // o fallback audit_log registrou o mesmo evento
    expect(c.jobs.listarAudit().some((e) => e.acao === "job.falho")).toBe(true)

    // variação determinística: 3 prompts enviados com o mesmo texto-base e
    // sufixo do attempt; prompt_final da última tentativa persistido
    expect(mapeados).toHaveLength(3)
    expect(mapeados[0]).toBe("banner semanal")
    expect(mapeados[1]).toContain(`${MARCADOR_VARIACAO} 2`)
    expect(mapeados[2]).toContain(`${MARCADOR_VARIACAO} 3`)
    expect(mapeados[2]!.startsWith("banner semanal")).toBe(true)
    expect(c.jobs.ver(jobFalho.job.id)?.promptFinal).toContain(`${MARCADOR_VARIACAO} 3`)
    // custo REAL da despesa incorrida no falho (7 centavos reportados)
    expect(fim?.custoRealCentavos).toBe(7)

    // a fila seguiu: os outros dois jobs são processados normalmente
    for (const v of vivos) {
      await worker.tick()
      await worker.aguardarExecuções()
      expect((await c.fila.obterJob(v.job.id))?.status).toBe("pronto")
      expect((await c.fila.obterJob(v.job.id))?.custoRealCentavos).not.toBeNull()
    }
  })

  it("variação é determinística e mantém a intenção (texto-base prefixo)", () => {
    const a = variarPrompt("prompt X", 2)
    const b = variarPrompt("prompt X", 2)
    expect(a).toBe(b)
    expect(a.startsWith("prompt X")).toBe(true)
    expect(variarPrompt("prompt X", 1)).toBe("prompt X")
  })

  it("config quebrada pós-enfileiramento (linha inativa) é permanente: falho direto, fila viva", async () => {
    const c = cenario({ "stub-image": { gerar: () => ({ artefato: "ok" }) } })
    await semearLinha(c, "stub-image", "image", "imagem", 10)
    const dormente = await c.provedores.inserir({
      nome: "stub-llm",
      tipo: "llm",
      endpoint: "https://stub.exemplo.com/v1",
      custoUnitarioCentavos: 1,
      unidadeCusto: "token",
      ativo: false,
    })
    // job criado DIRETO na fila (config mudou depois do enfileiramento —
    // o enfileirador legítimo nunca deixaria este job entrar sem estimativa)
    const criado = await c.fila.criarJob({
      tipo: "roteiro",
      provider: String(dormente.id),
      modelo: "stub-llm",
      prompt: "roteiro 60s",
      rev: 1,
    })
    await c.jobs.gravarEntrada(criado.id, null, {
      tipo: "roteiro",
      provider: String(dormente.id),
      modelo: "stub-llm",
      prompt: "roteiro 60s",
      rev: 1,
    })
    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()
    const fim = await c.fila.obterJob(criado.id)
    expect(fim?.status).toBe("falho")
    expect(fim?.attempt).toBe(1) // permanente: zero retries
    expect(c.notificacoes).toHaveLength(1)
    expect(c.notificacoes[0]!.motivo).toMatch(/inativa|não existe|ativo/)
  })
})

// ============================================================================
// Critério 2 — custo em 100% dos jobs (estimado antes, real depois)
// ============================================================================

describe("EnfileiradorService + worker — custo estimado antes, real depois", () => {
  it("UC-01 (brief→imagem): nasce com estimado != null, termina pronto com real != null", async () => {
    const vistos: string[] = []
    const c = cenario({
      "stub-image": {
        gerar: (entrada) => {
          vistos.push(entrada.prompt)
          return { artefato: "png" }
        },
      },
    })
    const linha = await semearLinha(c, "stub-image", "image", "imagem", 10)
    const { job, custoEstimadoCentavos } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(linha.id),
      modelo: "stub-image",
      prompt: "thumbnail",
      rev: 1,
      entrada: { quantidade: 2 },
    })
    expect(custoEstimadoCentavos).toBe(20) // 2 imagens × 10 centavos (estimar ANTES)
    const naFila = await c.fila.obterJob(job.id)
    expect(naFila?.custoEstimadoCentavos).toBe(20)
    expect(naFila?.idempotencyKey).toBe(chaveIdempotenciaCusto(naFila!))
    // parâmetros de geração ficaram em logs.entrada (o worker recupera)
    expect(c.jobs.ver(job.id)?.detalhe.entrada).toEqual({ quantidade: 2 })

    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    const fim = await c.fila.obterJob(job.id)
    expect(fim?.status).toBe("pronto")
    expect(fim?.custoRealCentavos).toBe(20)
    // attempt 1 → prompt original, sem variação, no adapter
    expect(vistos).toEqual(["thumbnail"])
  })

  it("adapter resolvido pelo NOME DO MODELO na linha (sem provider numérico) — zero hardcode", async () => {
    const c = cenario({
      "stub-voz": { gerar: () => ({ artefato: "mp3", duracaoSegundos: 12 }) },
    })
    await semearLinha(c, "stub-voz", "tts", "chamada", 3)
    const { job } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "tts",
      modelo: "stub-voz", // linha por tipo+nome, não por id
      prompt: "narracao pt-br",
      rev: 1,
    })
    const worker = c.criarWorker()
    await worker.tick()
    await worker.aguardarExecuções()
    const fim = await c.fila.obterJob(job.id)
    expect(fim?.status).toBe("pronto")
    expect(fim?.custoRealCentavos).toBe(3)
    // duração reportada pelo adapter é persistida na linha do job
    expect(c.jobs.ver(job.id)?.resultado.duracaoSegundos).toBe(12)
  })

  it("etapa sem adapter (montagem local) estima 0 — estimativa válida, não ausente", async () => {
    const c = cenario({})
    const { job, custoEstimadoCentavos } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "montagem", // etapa local — sem linha em provedores_modelos
      prompt: "junta clipes",
      rev: 1,
    })
    expect(custoEstimadoCentavos).toBe(0)
    expect((await c.fila.obterJob(job.id))?.custoEstimadoCentavos).toBe(0)
  })

  it("sem estimativa possível (adapter resolve falha) ⇒ job NUNCA entra na fila", async () => {
    const c = cenario({})
    const registrySemLinha = {
      adapterPorId: async () => {
        throw new ErroPermanente("modelo sem linha ativa (teste)")
      },
      adapterPorTipo: async () => {
        throw new ErroPermanente("nenhum modelo ativo do tipo image")
      },
    } as unknown as ProvedorRegistry
    const enfileirador = new EnfileiradorService(
      new ResolvedorFilasMemoria(c.fila),
      new ResolvedorJobsMemoria(c.jobs),
      registrySemLinha,
    )
    await expect(
      enfileirador.enfileirarJob(PROJETO, {
        tipo: "imagem",
        provider: "9",
        prompt: "p",
        rev: 1,
      }),
    ).rejects.toThrow(/sem linha ativa|nenhum modelo ativo/)
    expect(c.fila.listar()).toHaveLength(0) // a estimativa falhou ANTES do criarJob
  })

  it("falha após a criação do job ⇒ retira de circulação ('falho') em vez de enfileirar às cegas", async () => {
    const c = cenario({})
    await semearLinha(c, "stub-ok", "image", "imagem", 10)
    const filaMeia = {
      criarJob: (input: Parameters<MemoriaFilaRepositorio["criarJob"]>[0]) => c.fila.criarJob(input),
      obterJob: (id: number) => c.fila.obterJob(id),
      reencaminharOrfaos: (a: never) => c.fila.reencaminharOrfaos(a),
      listarGerandoOrfaos: (a: never) => c.fila.listarGerandoOrfaos(a),
      marcarFalhoOrfao: (a: never) => c.fila.marcarFalhoOrfao(a),
      claimProximo: (a: never) => c.fila.claimProximo(a),
      renovarLease: (a: never) => c.fila.renovarLease(a),
      concluirJob: (a: never) => c.fila.concluirJob(a),
      reagendarRetry: (a: never) => c.fila.reagendarRetry(a),
      marcarFalho: (a: never) => c.fila.marcarFalho(a),
      devolverClaim: (a: never) => c.fila.devolverClaim(a),
      listarPorBrief: (a: never) => c.fila.listarPorBrief(a),
      cancelarJob: (a: never) => c.fila.cancelarJob(a),
      registrarCusto: () => Promise.reject(new Error("custo estimado não coube")),
    }
    const enfileirador = new EnfileiradorService(
      new ResolvedorFilasMemoria(filaMeia),
      new ResolvedorJobsMemoria(c.jobs),
      c.registry,
    )
    await expect(
      enfileirador.enfileirarJob(PROJETO, {
        tipo: "imagem",
        provider: "1",
        prompt: "p",
        rev: 1,
      }),
    ).rejects.toThrow(/custo estimado/)
    expect(c.jobs.ver(1)?.falhoEnfileiramento).toContain("custo estimado")
  })
})

// ============================================================================
// Critério 3 — retomada pós-crash não duplica custo
// ============================================================================

describe("OrquestradorWorker — retomada após crash", () => {
  it("job 'gerando' com lease expirado: worker B retoma; custo real da execução A permanece", async () => {
    let chamadas = 0
    const c = cenario({
      "stub-image": {
        gerar: () => {
          chamadas += 1
          if (chamadas === 1) {
            // worker A "morre" no meio do provedor: promise que nunca resolve
            return new Promise<GeracaoBruta>(() => undefined)
          }
          return { artefato: "ok-B" }
        },
      },
    })
    const linha = await semearLinha(c, "stub-image", "image", "imagem", 10)
    const { job } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(linha.id),
      modelo: "stub-image",
      prompt: "peça pós-crash",
      rev: 1,
    })

    // --- worker A claima (status 'gerando') e o processo é SIGKILL: nada é
    // liberado; o handler fica pendente para sempre ---
    const workerA = c.criarWorker("A")
    const claimed = await workerA.tick()
    expect(claimed?.id).toBe(job.id)
    expect(claimed?.status).toBe("gerando")
    // A havia gravado o custo ANTES de morrer (mesma chave canônica que a
    // fase-2 do worker usaria):
    const chaveA = chaveIdempotenciaCusto(claimed!)
    await c.fila.registrarCusto({
      jobId: job.id,
      idempotencyKey: chaveA,
      custoRealCentavos: 42,
    })

    // lease de A expira (sem heartbeat, sem liberação)
    c.relogio.avançar(60_001)

    // --- worker B nasce sobre o mesmo storage: sweep de órfãos + retomada ---
    const workerB = c.criarWorker("B", { pollIntervalMs: 5 })
    await workerB.start()
    await sleep(80)
    await workerB.stop()

    expect(chamadas).toBe(2) // A entrou, B entrou depois do re-claim
    const fim = await c.fila.obterJob(job.id)
    expect(fim?.status).toBe("pronto")
    expect(fim?.attempt).toBe(2)
    // "não duplica custo": a regravação de B na mesma chave foi no-op — o
    // valor da execução 1 permanece e a chave nunca mudou.
    expect(fim?.custoRealCentavos).toBe(42)
    expect(fim?.idempotencyKey).toBe(chaveA)
  })
})

// ============================================================================
// Critério 4 — dois workers simultâneos nunca executam o mesmo job
// ============================================================================

describe("OrquestradorWorker — exclusividade de claim entre workers", () => {
  it("10 jobs, 2 workers em loop: cada job executado exatamente uma vez", async () => {
    const execucoesPorJob = new Map<number, number>()
    const c = cenario({})
    const linha = await semearLinha(c, "stub-image", "image", "imagem", 10)
    const ids: number[] = []
    for (let i = 0; i < 10; i += 1) {
      const { job } = await c.enfileirador.enfileirarJob(PROJETO, {
        tipo: "imagem",
        provider: String(linha.id),
        modelo: "stub-image",
        prompt: `lote ${i}`,
        rev: 1,
      })
      ids.push(job.id)
      execucoesPorJob.set(job.id, 0)
    }

    const contador = (w: OrquestradorWorker) =>
      w.registrarHandler("imagem", async (ctx) => {
        execucoesPorJob.set(ctx.job.id, (execucoesPorJob.get(ctx.job.id) ?? 0) + 1)
        await sleep(5) // solta o event loop: interleaving real entre workers
        return { custoRealCentavos: 10 }
      })

    const w1 = c.criarWorker("W1", { pollIntervalMs: 2, concorrencia: 2 })
    const w2 = c.criarWorker("W2", { pollIntervalMs: 2, concorrencia: 2 })
    contador(w1)
    contador(w2)
    await w1.start()
    await w2.start()
    await sleep(300)
    await w1.stop()
    await w2.stop()

    for (const id of ids) {
      expect(execucoesPorJob.get(id)).toBe(1) // nunca 2 — exclusividade
      const job = await c.fila.obterJob(id)
      expect(job?.status).toBe("pronto")
      expect(job?.custoRealCentavos).not.toBeNull()
    }
  })

  it("ticks em paralelo no mesmo job: só um claima, um só gera", async () => {
    const c = cenario({})
    const linha = await semearLinha(c, "stub-image", "image", "imagem", 10)
    const { job } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(linha.id),
      modelo: "stub-image",
      prompt: "disputa",
      rev: 1,
    })
    const w1 = c.criarWorker("W1")
    const w2 = c.criarWorker("W2")
    let geracoes = 0
    const espião = (w: OrquestradorWorker) =>
      w.registrarHandler("imagem", async () => {
        geracoes += 1
        await sleep(20)
        return { custoRealCentavos: 10 }
      })
    espião(w1)
    espião(w2)
    const [a, b] = await Promise.all([w1.tick(), w2.tick()])
    await w1.aguardarExecuções()
    await w2.aguardarExecuções()
    const claims = [a, b].filter(Boolean) as JobFila[]
    expect(claims).toHaveLength(1) // só um worker levou o job
    expect(claims[0]!.id).toBe(job.id)
    expect(geracoes).toBe(1)
  })
})

// ============================================================================
// Gates extras do escopo: handler custom (pipeline §FR-02.1) e notificador
// ============================================================================

describe("OrquestradorWorker — pontos de extensão", () => {
  it("handler custom recebe prompt variado no retry, adapter da linha e persiste resultado", async () => {
    const promptsVistos: string[] = []
    const c = cenario({ "stub-image": { gerar: () => ({ artefato: "ok" }) } })
    const linha = await semearLinha(c, "stub-image", "image", "imagem", 10)
    const { job } = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(linha.id),
      modelo: "stub-image",
      prompt: "render base",
      rev: 1,
    })
    const worker = c.criarWorker()
    let primeiraVez = true
    worker.registrarHandler("imagem", async (ctx) => {
      promptsVistos.push(ctx.promptVariado)
      expect(ctx.adapter?.provedorId).toBe(linha.id)
      if (primeiraVez) {
        primeiraVez = false
        throw new ErroTransitorio("headless caiu")
      }
      return { tokensUsados: 111, duracaoSegundos: 33, custoRealCentavos: 15 }
    })
    await worker.tick()
    await worker.aguardarExecuções()
    c.relogio.avançar(1000)
    await worker.tick()
    await worker.aguardarExecuções()
    expect(promptsVistos).toHaveLength(2)
    expect(promptsVistos[1]).toContain(`${MARCADOR_VARIACAO} 2`)
    const fim = await c.fila.obterJob(job.id)
    expect(fim?.status).toBe("pronto")
    expect(fim?.custoRealCentavos).toBe(15)
    expect(c.jobs.ver(job.id)?.resultado).toEqual({ tokensUsados: 111, duracaoSegundos: 33 })
  })

  it("notificador nulo não trava nada: falho é terminal e a fila conclui os outros", async () => {
    const c = cenario({
      "stub-quebra": {
        gerar: () => {
          throw new ErroPermanente("config ruim")
        },
      },
      "stub-ok": { gerar: () => ({ artefato: "ok" }) },
    })
    const quebra = await semearLinha(c, "stub-quebra", "image", "imagem", 1)
    const sadio = await semearLinha(c, "stub-ok", "image", "imagem", 1)
    const morto = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(quebra.id),
      prompt: "p",
      rev: 1,
    })
    const vivo = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: String(sadio.id),
      prompt: "q",
      rev: 1,
    })
    const worker = new OrquestradorWorker(
      { projetoId: PROJETO, fila: c.fila, registry: c.registry, jobs: c.jobs, notificador: null },
      { workerId: "W", agora: c.relogio.agora, pollIntervalMs: 100_000 },
    )
    await worker.tick()
    await worker.aguardarExecuções()
    await assentar()
    expect((await c.fila.obterJob(morto.job.id))?.status).toBe("falho")
    await worker.tick()
    await worker.aguardarExecuções()
    expect((await c.fila.obterJob(vivo.job.id))?.status).toBe("pronto")
  })

  it("sem hardcode de provider: nenhum nome de provider em código do módulo", () => {
    // mesma convenção das specs irmãs: cwd = raiz do repo (npm test)
    const proibido = /\b(openai|anthropic|gemini|grok|ollama|comfyui|sora|flux)\b/i
    const arquivos = [
      "orquestrador-worker.ts",
      "enfileirador.service.ts",
      "jobs-orquestrador.repositorio.ts",
      "variacao.ts",
    ]
    for (const relativo of arquivos) {
      const fonte = readFileSync(
        resolve(process.cwd(), "apps/api/src/modules/orquestrador", relativo),
        "utf8",
      )
      expect(proibido.test(fonte), `proibido em ${relativo}`).toBe(false)
    }
    const worker = readFileSync(
      resolve(process.cwd(), "apps/api/src/modules/orquestrador", "orquestrador-worker.ts"),
      "utf8",
    )
    expect(worker).toContain("resolverAdapterDaLinha")
  })
})
