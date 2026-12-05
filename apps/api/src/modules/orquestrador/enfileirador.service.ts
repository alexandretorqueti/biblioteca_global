/**
 * EnfileiradorService — entrada de jobs na esteira (macro #11, subtarefa 3).
 *
 * Regra central (critério de aceite): **job sem estimativa não entra na
 * fila.** Antes de enfileirar, o serviço resolve o adapter pela linha do job
 * (mesma função do worker — `resolverAdapterDaLinha`, zero hardcode) e grava
 * `custo_estimado_centavos` via `estimarCusto` do adapter, usando a CHAVE
 * CANÔNICA da fila (`chaveIdempotenciaCusto` = job+rev). É a mesma chave que
 * o worker reenvia ao gravar o custo real: a fila trata a segunda escrita
 * como fase-2 da mesma execução e retomada pós-crash como no-op — custo
 * nunca duplica.
 *
 * Fluxo: estimar (falhou aqui ⇒ nada foi criado) → `criarJob` (fila) →
 * `gravarEntrada` (logs.entrada/contexto) → `registrarCusto(estimado)`.
 * Qualquer passo após a criação falhar ⇒ o job é marcado `falho` direto
 * (melhor do que deixar na fila um job sem custo estimado) e o erro sobe.
 */
import { Inject, Injectable } from "@nestjs/common"
import { chaveIdempotenciaCusto, type FilaRepositorio, type JobFila, type NovoJob } from "../../common/fila"
import type { EntradaGeracao } from "./adapters/contratos"
import { ProvedorRegistry } from "./adapters/registry"
import {
  ORQUESTRADOR_FILA_RESOLVEDOR,
  type ResolvedorDeFilas,
} from "./fila-resolvedor"
import {
  ORQUESTRADOR_JOBS_RESOLVEDOR,
  type ResolvedorDeJobsOrquestrador,
} from "./jobs-orquestrador.repositorio"
import { resolverAdapterDaLinha } from "./orquestrador-worker"

/** Payload de enfileiramento: a linha de `jobs` + parâmetros do adapter. */
export interface NovoJobOrquestrado extends NovoJob {
  /**
   * Extras do protocolo (quantidade, duração, size, voice…) p/ estimar e
   * executar — `prompt` da linha vence quando não preenchido aqui.
   */
  entrada?: (Omit<EntradaGeracao, "prompt"> & { prompt?: string }) | null
}

export interface JobEnfileirado {
  job: JobFila
  custoEstimadoCentavos: number
}

@Injectable()
export class EnfileiradorService {
  constructor(
    @Inject(ORQUESTRADOR_FILA_RESOLVEDOR) private readonly filas: ResolvedorDeFilas,
    @Inject(ORQUESTRADOR_JOBS_RESOLVEDOR) private readonly jobsResolvidor: ResolvedorDeJobsOrquestrador,
    @Inject(ProvedorRegistry) private readonly registry: ProvedorRegistry,
  ) {}

  /**
   * Custo estimado ANTES de enfileirar. Etapa sem adapter (ex.: montagem
   * local sem provider) estima 0 — estimativa válida, diferente de ausente.
   */
  async custoEstimadoParaJob(
    projetoId: number,
    input: NovoJobOrquestrado,
  ): Promise<number> {
    const adapter = await resolverAdapterDaLinha(this.registry, projetoId, {
      tipo: input.tipo ?? null,
      provider: input.provider ?? null,
      modelo: input.modelo ?? null,
    })
    if (!adapter) return 0
    const entrada = this.entradaParaEstima(input)
    const estimado = adapter.estimarCusto(entrada)
    if (typeof estimado !== "number" || !Number.isInteger(estimado) || estimado < 0) {
      throw new Error(
        `estimativa de custo inválida para o job (${String(estimado)}); nada foi enfileirado`,
      )
    }
    return estimado
  }

  /** Cria o job na fila com custo estimado gravado (ou falha limpa). */
  async enfileirarJob(
    projetoId: number,
    input: NovoJobOrquestrado,
  ): Promise<JobEnfileirado> {
    if (input.status && input.status !== "fila") {
      throw new Error("Enfileirador: só é possível enfileirar job em status 'fila'")
    }
    // 1) Estima ANTES de criar: sem estimativa o job não entra na fila.
    const custoEstimadoCentavos = await this.custoEstimadoParaJob(projetoId, input)

    const fila: FilaRepositorio = await this.filas.paraProjeto(projetoId)
    const jobs = await this.jobsResolvidor.paraProjeto(projetoId)

    let criado: JobFila | null = null
    try {
      // 2) Cria a linha (status 'fila', attempt 0, max_attempts default 2).
      criado = await fila.criarJob({
        tipo: input.tipo ?? null,
        briefId: input.briefId ?? null,
        modelo: input.modelo ?? null,
        provider: input.provider ?? null,
        prompt: input.prompt ?? null,
        rev: input.rev ?? null,
        maxAttempts: input.maxAttempts ?? null,
      })
      // 3) Parâmetros de geração em `logs.entrada` (o worker os recupera na
      //    execução; contexto alimenta o repositório em memória dos specs).
      await jobs.gravarEntrada(
        criado.id,
        input.entrada ? { ...input.entrada } : null,
        {
          tipo: criado.tipo,
          provider: input.provider ?? null,
          modelo: input.modelo ?? null,
          prompt: input.prompt ?? null,
          rev: criado.rev,
        },
      )
      // 4) Estimativa na MESMA chave canônica usada pelo worker (job+rev).
      await fila.registrarCusto({
        jobId: criado.id,
        idempotencyKey: chaveIdempotenciaCusto(criado),
        custoEstimadoCentavos,
      })
    } catch (erro) {
      if (criado) {
        // Job criado sem custo estimado violaria a invariante da fila —
        // retira de circulação e propaga.
        const motivo = erro instanceof Error ? erro.message : String(erro)
        await jobs.marcarFalhoEnfileiramento(criado.id, motivo).catch(() => undefined)
      }
      throw erro
    }

    const relido = (await fila.obterJob(criado!.id)) ?? criado!
    return { job: relido, custoEstimadoCentavos }
  }

  /** Entrada vista pelo adapter: prompt da linha vence, extras vêm de `entrada`. */
  private entradaParaEstima(input: NovoJobOrquestrado): EntradaGeracao {
    const extras = input.entrada ?? {}
    const prompt =
      typeof extras.prompt === "string" && extras.prompt.trim()
        ? extras.prompt
        : input.prompt ?? ""
    return { ...extras, prompt } as EntradaGeracao
  }
}
