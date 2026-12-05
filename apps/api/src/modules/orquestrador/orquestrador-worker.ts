/**
 * OrquestradorWorker — execução de jobs sobre a fila existente
 * (macro #11, subtarefa 3 — REQ-F-006/007/008/011/012, FR-02.2/FR-02.3).
 *
 * Consumo do `common/fila` (FilaWorker, claim atômico, lease,
 * chaveIdempotenciaCusto) com handlers por `jobs.tipo`
 * (roteiro|imagem|tts|render|montagem|verificacao). Por execução de job:
 *
 * 1. o claim da fila já marcou `gerando` (+`inicio`, attempt+1, lease);
 * 2. resolve o adapter via `ProvedorRegistry` + a linha do job
 *    (`provider` = id da linha em `provedores_modelos`, senão `modelo` por
 *    tipo — nada de fornecedor hardcoded);
 * 3. grava `prompt_final` COM a variação determinística da tentativa
 *    (`variarPrompt`) antes de chamar o provedor;
 * 4. executa `gerar` e persiste `tokens_usados`/`duracao_segundos`
 *    (`rev`/`fim` pertencem à linha/fila);
 * 5. grava `custo_real` via escrita idempotente da fila (MESMA chave
 *    canônica do estimado → retomada pós-crash é no-op, custo nunca duplica);
 * 6. sucesso → `pronto` (conclusão pela fila).
 *
 * Falha transitória: o FilaWorker aplica até `maxAttempts` (default 2)
 * retries automáticos com backoff via `nextRetryAt`; cada nova tentativa
 * reexecuta o handler com attempt incrementado — é daí que a VARIAÇÃO DE
 * PROMPT entra (attempt 2/3 geram prompt_final variado). Esgotados os
 * retries ⇒ `falho` + notificação ao Admin (`NotificadorFalha`; fallback
 * `audit_log`). O handler nunca trava a fila: erros viram
 * `FalhaTransitoriaError`/`FalhaPermanenteError` (classificação do contrato
 * de adapter) e o loop segue para o próximo job.
 *
 * Etapas locais do pipeline (render/montagem/verificacao sem adapter) são
 * plugáveis via `registrarHandler(tipo, fn)` — é assim que a subtarefa de
 * pipelines (§FR-02.1) injeta ffmpeg/headless/cheque sem tocar aqui.
 *
 * Gate pré-adapter (macro #11, guard-rails — subtarefa 4): antes de
 * QUALQUER dispatch (handler custom ou adapter), jobs sem meta do pipeline
 * de arte/carrossel passam por `GuardrailsPreAdapterWorker` (token
 * `ORQUESTRADOR_GUARDRAILS`, default no-op). Bloqueio faceless/orçamento →
 * `FalhaPermanenteError` com o motivo nos logs (padrão de erro da fila:
 * job vai a 'falho', retry não é gasto, a fila não trava). Arte/carrossel
 * já foram validados pelos ganchos do pipeline no enfileiramento e não são
 * re-validados aqui.
 */
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from "@nestjs/common"
import {
  FalhaPermanenteError,
  FalhaTransitoriaError,
  FilaWorker,
  type FilaWorkerEvento,
  type FilaWorkerHandlerArgs,
  type FilaWorkerOptions,
  type FilaRepositorio,
  type JobFila,
} from "../../common/fila"
import {
  ehTipoAdapter,
  classificarErro,
  type AdapterGeracao,
  type EntradaGeracao,
  type TipoAdapter,
} from "./adapters/contratos"
import { ProvedorRegistry } from "./adapters/registry"
import {
  ORQUESTRADOR_FILA_RESOLVEDOR,
  type ResolvedorDeFilas,
} from "./fila-resolvedor"
import {
  ORQUESTRADOR_JOBS_RESOLVEDOR,
  type DetalheJobOrquestrador,
  type RepositorioJobsOrquestrador,
  type ResolvedorDeJobsOrquestrador,
} from "./jobs-orquestrador.repositorio"
import {
  ORQUESTRADOR_NOTIFICADOR,
  type NotificadorFalha,
} from "./notificador-falha"
import {
  BloqueioGuardrailWorkerError,
  GUARDRAILS_PRE_ADAPTER_NOOP,
  ORQUESTRADOR_GUARDRAILS,
  type GuardrailsPreAdapterWorker,
} from "./guardrails-worker"
import { variarPrompt } from "./variacao"

// ============================================================================
// Mapeamento jobs.tipo → tipo de adapter
// ============================================================================

/**
 * `jobs.tipo` (enum do schema) → tipo de adapter em `provedores_modelos`.
 * `montagem` é etapa local (ffmpeg) por padrão — sem adapter; um `provider`
 * numérico na linha do job permite chamá-la via adapter mesmo assim, e
 * `registrarHandler` cobre o caminho custom. `verificacao` idem (subtarefa 7):
 * gate §7/§11 mede o MP4/arte localmente via RenderExecutor — custo zero,
 * sem LLM; `provider` numérico continua permitindo override via adapter.
 */
export const TIPO_ADAPTER_POR_TIPO_JOB: Readonly<Record<string, TipoAdapter | null>> = {
  roteiro: "llm",
  imagem: "image",
  tts: "tts",
  render: "video",
  verificacao: null,
  montagem: null,
}

/** `provider` numérico = id da linha `provedores_modelos` (null caso contrário). */
export function extrairProviderId(provider: string | null | undefined): number | null {
  const bruto = typeof provider === "string" ? provider.trim() : ""
  if (!/^\d+$/.test(bruto)) return null
  const n = Number(bruto)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/**
 * Resolve o adapter a partir da LINHA DO JOB (sem hardcode de fornecedor):
 * - `provider` numérico → linha exata de `provedores_modelos`;
 * - senão, tipo de adapter mapeado de `jobs.tipo` + `modelo` (nome) —
 *   primeira linha ativa que atende (ordem por id).
 * Null = etapa sem adapter (ex.: montagem local sem provider).
 */
export async function resolverAdapterDaLinha(
  registry: ProvedorRegistry,
  projetoId: number,
  linha: Pick<DetalheJobOrquestrador, "tipo" | "provider" | "modelo">,
): Promise<AdapterGeracao | null> {
  const providerId = extrairProviderId(linha.provider)
  if (providerId != null) return registry.adapterPorId(projetoId, providerId)
  const mapeado = linha.tipo ? TIPO_ADAPTER_POR_TIPO_JOB[linha.tipo] : undefined
  const alvo = mapeado ?? null
  if (!ehTipoAdapter(alvo)) return null
  return registry.adapterPorTipo(projetoId, alvo, linha.modelo?.trim() || undefined)
}

// ============================================================================
// Contrato de handler por tipo
// ============================================================================

export interface ResultadoHandlerJob {
  /** Custo real em centavos; ausente → fallback do estimado (nunca vazio). */
  custoRealCentavos?: number | null
  tokensUsados?: number | null
  duracaoSegundos?: number | null
  /** Sobrescreve o prompt_final persistido (ex.: o que o provedor reportou). */
  promptFinal?: string | null
}

export type RegistrarCustoFn = FilaWorkerHandlerArgs["registrarCusto"]

/** Contexto entregue a handlers custom (pipeline §FR-02.1 plugável). */
export interface ContextoExecucaoJob {
  projetoId: number
  /** Projeção da fila (status/attempt/rev/custos já atualizados pelo claim). */
  job: JobFila
  /** Execução em curso (1 = primeira; 2/3 = retries com variação). */
  attempt: number
  detalhe: DetalheJobOrquestrador | null
  /** Prompt original da linha. */
  promptBase: string
  /** Prompt com variação determinística do attempt (gravado como final). */
  promptVariado:
    | string
  /** Parâmetros de geração salvos pelo EnfileiradorService (`logs.entrada`). */
  entradaBase: Record<string, unknown>
  signal: AbortSignal
  workerId: string
  chaveCusto: string
  registrarCusto: RegistrarCustoFn
  /** Adapter resolvido da linha do job (null em etapa puramente local). */
  adapter: AdapterGeracao | null
}

export type HandlerJob = (
  ctx: ContextoExecucaoJob,
) => Promise<ResultadoHandlerJob | void> | ResultadoHandlerJob | void

export interface OrquestradorWorkerDeps {
  projetoId: number
  fila: FilaRepositorio
  registry: ProvedorRegistry
  jobs: RepositorioJobsOrquestrador
  notificador?: NotificadorFalha | null
  /** Gate pré-adapter (guard-rails); ausente → no-op (specs preservadas). */
  guardrails?: GuardrailsPreAdapterWorker | null
}

export type OrquestradorWorkerOpcoes = Omit<FilaWorkerOptions, "onEvento"> & {
  onEvento?: (evento: FilaWorkerEvento) => void
}

// ============================================================================
// Worker
// ============================================================================

function centavosValidos(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null
}

function mensagemErro(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

export class OrquestradorWorker {
  private readonly logger = new Logger(OrquestradorWorker.name)
  private readonly handlers = new Map<string, HandlerJob>()
  /**
   * Hooks de pós-sucesso por tipo (encadeamento de pipeline, ex.: render→tts).
   * Rodam DEPOIS de o job concluir com custo registrado; erro do hook NUNCA
   * reverte o job (o trabalho dele foi feito) — é logado para o observador.
   */
  private readonly aposSucesso = new Map<
    string,
    Array<(ctx: ContextoExecucaoJob, resultado: ResultadoHandlerJob) => Promise<void>>
  >()
  /** Guard-rails pré-adapter (subtarefa 4); no-op quando o deps não traz. */
  private readonly guardrails: GuardrailsPreAdapterWorker
  private readonly filaWorker: FilaWorker

  constructor(
    private readonly deps: OrquestradorWorkerDeps,
    opcoes: OrquestradorWorkerOpcoes = {},
  ) {
    this.guardrails = deps.guardrails ?? GUARDRAILS_PRE_ADAPTER_NOOP
    const { onEvento, ...filaOps } = opcoes
    this.filaWorker = new FilaWorker(
      deps.fila,
      (args) => this.executar(args),
      {
        workerId: `orquestrador-${deps.projetoId}`,
        ...filaOps,
        onEvento: (evento) => this.aoEvento(evento, onEvento),
      },
    )
  }

  get workerId(): string {
    return this.filaWorker.workerId
  }

  /** Registra/substitui o handler de um `jobs.tipo` (ex.: render/montagem). */
  registrarHandler(tipo: string, handler: HandlerJob): this {
    this.handlers.set(tipo, handler)
    return this
  }

  /** Handlers de tipos SEM handler custom caem no caminho de adapter. */
  handlerRegistrado(tipo: string): boolean {
    return this.handlers.has(tipo)
  }

  /**
   * Registra um callback pós-sucesso para jobs de `tipo` (encadeamento
   * entre etapas — subtarefa 6: quando o `render` conclui, o hook do
   * pipeline tts enfileira um job `tts` por frase). Aditivo: não altera
   * o caminho de handler/adapter existente.
   */
  registrarAposSucesso(
    tipo: string,
    fn: (ctx: ContextoExecucaoJob, resultado: ResultadoHandlerJob) => Promise<void>,
  ): this {
    const lista = this.aposSucesso.get(tipo) ?? []
    lista.push(fn)
    this.aposSucesso.set(tipo, lista)
    return this
  }

  async start(): Promise<void> {
    await this.filaWorker.start()
  }

  async stop(args?: { esperaMs?: number }): Promise<void> {
    await this.filaWorker.stop(args)
  }

  /** Um tick do poll (claim + execução) — base dos testes determinísticos. */
  async tick(): Promise<JobFila | null> {
    return this.filaWorker.tick()
  }

  async aguardarExecuções(): Promise<void> {
    await this.filaWorker.aguardarExecuções()
  }

  get emExecucao(): number {
    return this.filaWorker.emExecucao
  }

  // ── execução do job ─────────────────────────────────────────────────────

  private async executar(args: FilaWorkerHandlerArgs): Promise<void> {
    const { job } = args
    const attempt = Math.max(job.attempt ?? 1, 1)
    const detalhe = await this.deps.jobs.obterDetalhe(job.id).catch((erro) => {
      this.logger.warn(`detalhe do job ${job.id} ilegível: ${mensagemErro(erro)}`)
      return null
    })
    const promptBase = detalhe?.prompt ?? ""
    const promptVariado = variarPrompt(promptBase, attempt)
    // Erros do registry (linha inativa/sem modelo) entram na língua da fila:
    // a mesma classificação do adapter decide retry vs. falho; a fila não trava.
    let adapter: AdapterGeracao | null
    try {
      adapter = await resolverAdapterDaLinha(this.deps.registry, this.deps.projetoId, {
        tipo: job.tipo ?? detalhe?.tipo ?? null,
        provider: detalhe?.provider ?? null,
        modelo: detalhe?.modelo ?? null,
      })
    } catch (erro) {
      throw classificarErro(erro) === "transitorio"
        ? new FalhaTransitoriaError(mensagemErro(erro), { cause: erro })
        : new FalhaPermanenteError(mensagemErro(erro), { cause: erro })
    }

    const ctx: ContextoExecucaoJob = {
      projetoId: this.deps.projetoId,
      job,
      attempt,
      detalhe,
      promptBase,
      promptVariado,
      entradaBase: detalhe?.entrada ?? {},
      signal: args.signal,
      workerId: args.workerId,
      chaveCusto: args.chaveCusto,
      registrarCusto: args.registrarCusto,
      adapter,
    }

    // `prompt_final` da tentativa corrente ANTES de chamar qualquer provedor
    // (crash no meio deixa rastro do que foi enviado).
    await this.deps.jobs.gravarPromptFinal(job.id, promptVariado)

    // Gate pré-adapter (guard-rails, subtarefa 4): fecha o vão da cadeia de
    // vídeo — roteiro/imagem (B-roll)/tts/render/verificacao chegam aqui sem
    // os ganchos de arte/carrossel. Faceless sobre o prompt/prompt_final da
    // tentativa (a variação do retry re-passa pelo gate) + orçamento pelo
    // `meta.guardrails` do job. Bloqueio = falha PERMANENTE: o job vai a
    // 'falho' com o motivo nos logs, o provider não é tocado, a fila segue.
    try {
      await this.guardrails.avaliar({
        projetoId: this.deps.projetoId,
        jobId: job.id,
        jobTipo: job.tipo ?? detalhe?.tipo ?? null,
        attempt,
        rev: job.rev ?? detalhe?.rev ?? null,
        promptBase,
        promptFinalTentativa: promptVariado,
        entradaBase: ctx.entradaBase,
        custoEstimadoCentavos: job.custoEstimadoCentavos,
      })
    } catch (erro) {
      if (erro instanceof BloqueioGuardrailWorkerError) {
        throw new FalhaPermanenteError(erro.message, { cause: erro })
      }
      throw erro
    }

    const custom = this.handlers.get(job.tipo ?? "")
    const resultado: ResultadoHandlerJob = custom
      ? ((await custom(ctx)) ?? {})
      : await this.executarViaAdapter(ctx)

    if (typeof resultado.promptFinal === "string" && resultado.promptFinal.trim()) {
      await this.deps.jobs.gravarPromptFinal(job.id, resultado.promptFinal)
    }
    await this.deps.jobs.gravarResultado(job.id, {
      tokensUsados: resultado.tokensUsados,
      duracaoSegundos: resultado.duracaoSegundos,
    })

    // Custo REAL em 100% dos jobs concluídos: adapter reportou → usa;
    // senão, fallback do estimado (nunca deixa o job pronto sem custo).
    const real =
      centavosValidos(resultado.custoRealCentavos) ??
      centavosValidos(job.custoEstimadoCentavos) ??
      0
    await args.registrarCusto({ custoRealCentavos: real })

    // Encadeamento de pipeline (ex.: render→tts): só em sucesso, custo já
    // registrado. Falha do hook não derruba o job — fica no log.
    for (const fn of this.aposSucesso.get(job.tipo ?? "") ?? []) {
      try {
        await fn(ctx, resultado)
      } catch (erro) {
        this.logger.warn(
          `hook pós-sucesso do tipo "${job.tipo ?? "?"}" falhou no job ${job.id}: ` +
            mensagemErro(erro),
        )
      }
    }
  }

  /** Caminho padrão: adapter resolve → gerar → resultado (com retry variado). */
  private async executarViaAdapter(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const { job } = ctx
    if (!ctx.adapter) {
      throw new FalhaPermanenteError(
        `nenhum adapter/executor para o tipo "${job.tipo ?? "?"}" do job ${job.id} ` +
          `(linha sem provider/modelo ativo em provedores_modelos)`,
      )
    }
    const entrada: EntradaGeracao = { ...ctx.entradaBase, prompt: ctx.promptVariado }
    try {
      const r = await ctx.adapter.gerar(entrada)
      return {
        custoRealCentavos: r.custoReal,
        tokensUsados: r.tokensUsados,
        duracaoSegundos: r.duracaoSegundos,
        promptFinal: typeof r.promptFinal === "string" && r.promptFinal.trim() ? r.promptFinal : ctx.promptVariado,
      }
    } catch (erro) {
      // Despesa incorrida: provedores que cobram antes de falhar reportam o
      // valor no erro — registramos (idempotente) para o custo real não se
      // perder quando o job morrer em 'falho'.
      const cobrado = centavosValidos(
        (erro as { custoRealCentavos?: unknown } | null)?.custoRealCentavos,
      )
      if (cobrado != null) {
        try {
          await ctx.registrarCusto({ custoRealCentavos: cobrado })
        } catch (erroCusto) {
          this.logger.warn(
            `custo de falha não registrado no job ${job.id}: ${mensagemErro(erroCusto)}`,
          )
        }
      }
      // Adapter fala a língua do contrato (transitorio|permanente); a fila
      // fala a sua (FalhaTransitoria|FalhaPermanente). Ponte explícita:
      throw classificarErro(erro) === "transitorio"
        ? new FalhaTransitoriaError(mensagemErro(erro), { cause: erro })
        : new FalhaPermanenteError(mensagemErro(erro), { cause: erro })
    }
  }

  // ── eventos da fila ─────────────────────────────────────────────────────

  private aoEvento(evento: FilaWorkerEvento, repassar?: (e: FilaWorkerEvento) => void): void {
    try {
      repassar?.(evento)
    } catch {
      /* observador nunca quebra a fila */
    }
    if (evento.tipo !== "falho" || evento.jobId == null) return
    // Notificação ao Admin é fire-and-forget: falhar notificação jamais
    // atrasa ou interrompe o poll.
    void this.notificarFalho(evento).catch((erro) => {
      this.logger.warn(`notificação de falha (job ${evento.jobId}) erro: ${mensagemErro(erro)}`)
    })
  }

  private async notificarFalho(evento: FilaWorkerEvento): Promise<void> {
    const notificador = this.deps.notificador
    if (!notificador || evento.jobId == null) return
    const job = await this.deps.fila.obterJob(evento.jobId).catch(() => null)
    await notificador.notificarFalha({
      projetoId: this.deps.projetoId,
      jobId: evento.jobId,
      tipo: job?.tipo ?? null,
      rev: job?.rev ?? null,
      attempt: job?.attempt ?? 0,
      motivo: evento.detalhe ?? "falha desconhecida",
      workerId: evento.workerId,
    })
  }
}

// ============================================================================
// Serviço Nest — fábrica/registro de workers por projeto
// ============================================================================

@Injectable()
export class OrquestradorWorkerService implements OnModuleDestroy {
  private readonly logger = new Logger(OrquestradorWorkerService.name)
  private readonly workers = new Map<number, OrquestradorWorker>()

  constructor(
    @Inject(ORQUESTRADOR_FILA_RESOLVEDOR) private readonly filas: ResolvedorDeFilas,
    @Inject(ORQUESTRADOR_JOBS_RESOLVEDOR) private readonly jobs: ResolvedorDeJobsOrquestrador,
    @Inject(ORQUESTRADOR_NOTIFICADOR) private readonly notificador: NotificadorFalha,
    @Inject(ProvedorRegistry) private readonly registry: ProvedorRegistry,
    // Token novo (subtarefa 4): @Optional + default no-op preserva os specs
    // existentes que montam o serviço sem o grafo de guard-rails.
    @Optional()
    @Inject(ORQUESTRADOR_GUARDRAILS)
    private readonly guardrails: GuardrailsPreAdapterWorker | null = null,
  ) {}

  /**
   * Worker do projeto (criado sob demanda e reutilizado). Ele NÃO inicia
   * sozinho: quem decide quando a esteira roda é o bootstrap/deploy — aqui
   * o operador chama `start()`.
   */
  async paraProjeto(projetoId: number, opcoes?: OrquestradorWorkerOpcoes): Promise<OrquestradorWorker> {
    const existente = this.workers.get(projetoId)
    if (existente) return existente
    const criado = new OrquestradorWorker(
      {
        projetoId,
        fila: await this.filas.paraProjeto(projetoId),
        registry: this.registry,
        jobs: await this.jobs.paraProjeto(projetoId),
        notificador: this.notificador,
        guardrails: this.guardrails ?? GUARDRAILS_PRE_ADAPTER_NOOP,
      },
      opcoes,
    )
    this.workers.set(projetoId, criado)
    return criado
  }

  async parar(projetoId: number): Promise<void> {
    const w = this.workers.get(projetoId)
    if (!w) return
    await w.stop()
    this.workers.delete(projetoId)
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([...this.workers.values()].map((w) => w.stop()))
    if (this.workers.size > 0) {
      this.logger.log(`workers do orquestrador parados (${this.workers.size})`)
    }
    this.workers.clear()
  }
}
