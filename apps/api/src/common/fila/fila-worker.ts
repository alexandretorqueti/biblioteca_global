/**
 * Fila resiliente de jobs — worker loop (REQ-NF-003/REQ-NF-004).
 *
 * Responsabilidades (e única fonte de política de retry/backoff):
 * 1. Na inicialização: re-claim de órfãos (jobs 'gerando' com lease expirado
 *    — dono morto) ANTES de começar a pollar; jobs retomados conservam
 *    `attempt`, e a escrita de custo idempotente impede custo duplicado.
 * 2. Poll: claim atômico do próximo job executável e execução do handler com
 *    um `AbortSignal` (cancelável no shutdown gracioso).
 * 3. Heartbeat do lease durante a execução (job saudável não é tomado por
 *    outro worker enquanto roda; job morto é retomado após o lease vencer).
 * 4. Pós-execução: sucesso → 'pronto'; `FalhaPermanenteError` → 'falho';
 *    falha transitória → retry com backoff exponencial (base*2^n) enquanto
 *    `retriesUsados < maxAttempts` (default 2 retries automáticos); esgotou →
 *    'falho'. `next_retry_at` é respeitado pelo claim.
 * 5. Shutdown gracioso (`stop()`): para de pollar, aborta execuções, devolve
 *    os claims ('fila', attempt devolvido) — nenhum job se perde.
 * 6. Falha de provider NUNCA trava a fila: exceção do handler entra na
 *    política acima e o loop continua.
 *
 * A chave de custo (`job+rev`, ver `chaveIdempotenciaCusto`) é estável entre
 * execuções do mesmo job: na retomada pós-crash, `registrarCusto` responde
 * 'no-op' e o custo gravado uma vez permanece intacto.
 */
import {
  FalhaPermanenteError,
  type FilaRepositorio,
  type JobFila,
} from "./tipos";

export interface FilaWorkerHandlerArgs {
  job: JobFila;
  /** Cancelado no shutdown gracioso; handlers de I/O devem respeitá-lo. */
  signal: AbortSignal;
  /** Identidade do worker que executa (dono do lease). */
  workerId: string;
  /** Chave canônica de custo deste job (job+rev; estável entre execuções). */
  chaveCusto: string;
  /**
   * Escrita idempotente de custo (centavos inteiros). Retorna 'no-op' quando
   * nada há de novo para a chave — retomada após crash não duplica custo.
   */
  registrarCusto: (custos: {
    custoEstimadoCentavos?: number;
    custoRealCentavos?: number;
    /** Sobrescreve a chave canônica (ex.: rev específica de regeneração). */
    idempotencyKey?: string;
  }) => Promise<"gravado" | "no-op">;
}

export type FilaWorkerHandler = (args: FilaWorkerHandlerArgs) => Promise<void>;

export interface FilaWorkerOptions {
  /** Identidade do worker no lease. Default `fila-<pid>-<seq>`. */
  workerId?: string;
  /** Intervalo de poll. Default 250ms. */
  pollIntervalMs?: number;
  /** Validade do lease p/ sweep de órfãos. Default 60_000ms. */
  leaseDuracaoMs?: number;
  /** Intervalo do heartbeat (recomendado <= lease/3). Default lease/3. */
  heartbeatIntervalMs?: number;
  /** Backoff exponencial: atraso do retry n = base * fator^n. */
  backoffBaseMs?: number;
  backoffFator?: number;
  /** Relógio injetável (testes). Default () => new Date(). */
  agora?: () => Date;
  /** Observabilidade opcional. */
  onEvento?: (evento: FilaWorkerEvento) => void;
  /** Máx. de execuções simultâneas deste worker. Default 1. */
  concorrencia?: number;
}

export interface FilaWorkerEvento {
  tipo:
    | "claim"
    | "concluido"
    | "retry"
    | "falho"
    | "orfaos_reencaminhados"
    | "devolvido_shutdown"
    | "erro_devolucao";
  jobId?: number;
  workerId: string;
  detalhe?: string;
}

let sequenciaWorker = 0;

export class FilaWorker {
  readonly workerId: string;
  private readonly repo: FilaRepositorio;
  private readonly pollIntervalMs: number;
  private readonly leaseDuracaoMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffFator: number;
  private readonly agora: () => Date;
  private readonly concorrencia: number;
  private readonly onEvento?: (e: FilaWorkerEvento) => void;

  private rodando = false;
  private parando = true;
  private timerPoll: ReturnType<typeof setTimeout> | null = null;
  private filaAtiva: Promise<void> = Promise.resolve();
  private readonly execuções = new Map<
    number,
    {
      control: AbortController;
      heartbeat: ReturnType<typeof setInterval>;
      concluída: Promise<unknown>;
    }
  >();

  constructor(
    repo: FilaRepositorio,
    private readonly handler: FilaWorkerHandler,
    ops: FilaWorkerOptions,
  ) {
    this.repo = repo;
    this.workerId =
      ops.workerId ?? `fila-${process.pid}-${(sequenciaWorker += 1)}`;
    this.pollIntervalMs = ops.pollIntervalMs ?? 250;
    this.leaseDuracaoMs = ops.leaseDuracaoMs ?? 60_000;
    this.heartbeatIntervalMs =
      ops.heartbeatIntervalMs ?? Math.max(50, Math.floor(this.leaseDuracaoMs / 3));
    this.backoffBaseMs = ops.backoffBaseMs ?? 5_000;
    this.backoffFator = ops.backoffFator ?? 2;
    this.agora = ops.agora ?? (() => new Date());
    this.onEvento = ops.onEvento;
    this.concorrencia = Math.max(1, ops.concorrencia ?? 1);
  }

  /**
   * Inicialização: primeiro re-claim de órfãos (worker morto não pode deixar
   * job preso em 'gerando' além do lease), depois inicia o poll loop.
   */
  async start(): Promise<void> {
    if (this.rodando) return;
    this.rodando = true;
    this.parando = false;
    const recuperados = await this.repo.reencaminharOrfaos({
      agora: this.agora(),
      leaseDuracaoMs: this.leaseDuracaoMs,
    });
    if (recuperados > 0) {
      this.emitir({ tipo: "orfaos_reencaminhados", workerId: this.workerId, detalhe: String(recuperados) });
    }
    this.agendarPoll(0);
  }

  /**
   * Shutdown gracioso: para o poll, aborta execuções em curso, aguarda o
   * settled de cada handler e devolve os claims pendentes. Jobs voltam a
   * 'fila' sem perder attempt consumido pela execução abortada.
   */
  async stop(args?: { esperaMs?: number }): Promise<void> {
    this.parando = true;
    this.rodando = false;
    if (this.timerPoll) {
      clearTimeout(this.timerPoll);
      this.timerPoll = null;
    }
    await this.filaAtiva.catch(() => undefined);
    const esperaMs = args?.esperaMs ?? 5_000;
    const ativos = [...this.execuções.keys()];
    for (const id of ativos) {
      const exec = this.execuções.get(id);
      exec?.control.abort();
    }
    const aguarda = Promise.allSettled(
      ativos.map((id) => this.execuções.get(id)?.concluída ?? Promise.resolve()),
    );
    let temporizador: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((res) => {
      temporizador = setTimeout(res, esperaMs);
      temporizador.unref?.();
    });
    await Promise.race([aguarda, timeout]);
    if (temporizador) clearTimeout(temporizador);
    for (const id of ativos) {
      const exec = this.execuções.get(id);
      if (!exec) continue;
      clearInterval(exec.heartbeat);
      try {
        const devolvido = await this.repo.devolverClaim({
          jobId: id,
          workerId: this.workerId,
          agora: this.agora(),
        });
        if (devolvido) {
          this.emitir({ tipo: "devolvido_shutdown", jobId: id, workerId: this.workerId });
        }
      } catch (erro) {
        // Sem devolução, o job fica 'gerando' até o lease expirar — o sweep
        // de restart o retoma. A fila não trava.
        this.emitir({
          tipo: "erro_devolucao",
          jobId: id,
          workerId: this.workerId,
          detalhe: erro instanceof Error ? erro.message : String(erro),
        });
      }
      this.execuções.delete(id);
    }
  }

  /**
   * Aguarda o settled das execuções atualmente em curso (hook para testes e
   * para integração graciosa; não inicia nada novo).
   */
  async aguardarExecuções(): Promise<void> {
    await Promise.allSettled(
      [...this.execuções.values()].map((e) => e.concluída),
    );
  }

  /** Executa um tick do poll (claim + execução). Usado pelo loop e testável. */
  async tick(): Promise<JobFila | null> {
    if (this.execuções.size >= this.concorrencia) return null;
    const job = await this.repo.claimProximo({
      workerId: this.workerId,
      agora: this.agora(),
      evitarIds: [...this.execuções.keys()],
    });
    if (!job) return null;
    this.emitir({ tipo: "claim", jobId: job.id, workerId: this.workerId });
    const promessa = this.executar(job);
    this.filaAtiva = promessa.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  private agendarPoll(atrasoMs: number): void {
    if (this.parando) return;
    this.timerPoll = setTimeout(() => {
      const p = this.tick().finally(() => {
        if (!this.parando) this.agendarPoll(this.pollIntervalMs);
      });
      this.filaAtiva = p.then(
        () => undefined,
        () => undefined,
      );
    }, atrasoMs);
    this.timerPoll.unref?.();
  }

  private async executar(job: JobFila): Promise<void> {
    const control = new AbortController();
    const heartbeat = setInterval(() => {
      void this.repo.renovarLease({
        jobId: job.id,
        workerId: this.workerId,
        agora: this.agora(),
      });
    }, this.heartbeatIntervalMs);
    heartbeat.unref?.();

    const registro = {
      control,
      heartbeat,
      concluída: Promise.resolve(),
    } as {
      control: AbortController;
      heartbeat: ReturnType<typeof setInterval>;
      concluída: Promise<unknown>;
    };
    this.execuções.set(job.id, registro);

    const chaveBase = chaveIdempotenciaCusto(job);
    registro.concluída = (async () => {
      try {
        await this.handler({
          job,
          signal: control.signal,
          workerId: this.workerId,
          chaveCusto: chaveBase,
          registrarCusto: (custos) =>
            this.repo.registrarCusto({
              jobId: job.id,
              idempotencyKey: custos.idempotencyKey ?? chaveBase,
              custoEstimadoCentavos: custos.custoEstimadoCentavos,
              custoRealCentavos: custos.custoRealCentavos,
            }),
        });
        await this.finalizarSucesso(job);
      } catch (erro) {
        if (control.signal.aborted) {
          // Execução abortada pelo shutdown: devolve o claim sem queimar
          // tentativa (o attempt foi estourado no claim).
          const devolvido = await this.repo.devolverClaim({
            jobId: job.id,
            workerId: this.workerId,
            agora: this.agora(),
          });
          if (devolvido) {
            this.emitir({
              tipo: "devolvido_shutdown",
              jobId: job.id,
              workerId: this.workerId,
            });
          }
          return;
        }
        await this.tratarFalha(job, erro);
      } finally {
        clearInterval(heartbeat);
        this.execuções.delete(job.id);
      }
    })();
    await registro.concluída;
  }

  private async finalizarSucesso(job: JobFila): Promise<void> {
    const ok = await this.repo.concluirJob({
      jobId: job.id,
      workerId: this.workerId,
      agora: this.agora(),
    });
    if (ok) {
      this.emitir({ tipo: "concluido", jobId: job.id, workerId: this.workerId });
    }
  }

  /**
   * Política de retry. `job.attempt` é o nº da execução que acabou de falhar.
   * retriesUsados = attempt - 1. Enquanto `retriesUsados < maxAttempts`,
   * re-enqueue com backoff `base * fator^retriesUsados` (e `next_retry_at`);
   * senão, 'falho'. `FalhaPermanenteError` pula direto para 'falho'.
   */
  private async tratarFalha(job: JobFila, erro: unknown): Promise<void> {
    const motivo = erro instanceof Error ? erro.message : String(erro);
    const permanente = erro instanceof FalhaPermanenteError;
    const retriesUsados = Math.max((job.attempt ?? 1) - 1, 0);
    const maxAttempts = job.maxAttempts ?? 2;

    if (!permanente && retriesUsados < maxAttempts) {
      const atraso = Math.round(
        this.backoffBaseMs * this.backoffFator ** retriesUsados,
      );
      const remarcado = await this.repo.reagendarRetry({
        jobId: job.id,
        workerId: this.workerId,
        agora: this.agora(),
        atrasoMs: atraso,
        motivo,
      });
      if (remarcado) {
        this.emitir({
          tipo: "retry",
          jobId: job.id,
          workerId: this.workerId,
          detalhe: `retry ${retriesUsados + 1}/${maxAttempts} em ${atraso}ms: ${motivo}`,
        });
      }
      return;
    }

    const marcado = await this.repo.marcarFalho({
      jobId: job.id,
      workerId: this.workerId,
      agora: this.agora(),
      motivo,
    });
    if (marcado) {
      this.emitir({
        tipo: "falho",
        jobId: job.id,
        workerId: this.workerId,
        detalhe: motivo,
      });
    }
  }

  private emitir(e: FilaWorkerEvento): void {
    try {
      this.onEvento?.(e);
    } catch {
      /* observador nunca quebra a fila */
    }
  }

  /** True enquanto há execuções em curso. */
  get emExecucao(): number {
    return this.execuções.size;
  }
}

/**
 * Chave canônica de custo (spec: "idempotency_key (job+attempt/rev)"):
 * estável por job+rev — atravessa claims/retries, de modo que a retomada após
 * crash reenvia a MESMA chave e o repositório responde 'no-op' (custo nunca
 * duplica). Regeneração cria outro job/rev, e portanto outra chave.
 */
export function chaveIdempotenciaCusto(job: JobFila): string {
  return `job:${job.id}:rev:${job.rev ?? 1}:custo`;
}
