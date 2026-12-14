/**
 * Fila resiliente de jobs — repositório em memória (mesmo port
 * `FilaRepositorio` da implementação MySQL).
 *
 * Propósito: executar o worker-loop e as políticas (retry/backoff, lease,
 * retomada idempotente, exclusividade de claim, shutdown gracioso) em testes
 * determinísticos SEM depender de MySQL vivo — o padrão do repositório para
 * suítes que precisam de banco real é auto-pular sem ambiente (ver
 * `apps/api/src/modules/crud/__tests__/marketingglobal-escopo.spec.ts`); a
 * semântica SQL equivalente é coberta pela suíte `fila-mysql.spec.ts` quando
 * há MySQL.
 *
 * Fidelidade ao contrato: toda transição é uma função SÍNCRONA única
 * (sem `await` entre ler e escrever a linha), portanto atomicidade de
 * claim/transição equivale ao UPDATE condicional do MySQL num servidor
 * single-threaded: CAS em memória ↔ UPDATE ... WHERE condicional.
 */
import {
  ConflitoIdempotenciaError,
  type FilaRepositorio,
  type JobFila,
  type NovoJob,
  type RegistrarCustoInput,
  type ResultadoCusto,
} from "./tipos";

function validarCentavos(campo: string, valor: number): void {
  if (!Number.isInteger(valor) || valor < 0) {
    throw new TypeError(
      `Fila: ${campo} deve ser inteiro >= 0 (centavos, sem float); recebido ${valor}`,
    );
  }
}

function clonar(job: JobFila): JobFila {
  return {
    ...job,
    nextRetryAt: job.nextRetryAt ? new Date(job.nextRetryAt) : null,
    lockedAt: job.lockedAt ? new Date(job.lockedAt) : null,
    inicio: job.inicio ? new Date(job.inicio) : null,
    fim: job.fim ? new Date(job.fim) : null,
    logs: job.logs ? ({ ...job.logs } as Record<string, unknown>) : null,
  };
}

export class MemoriaFilaRepositorio implements FilaRepositorio {
  private readonly jobs = new Map<number, JobFila>();
  /** brief_id por job (a projeção JobFila não carrega o brief — só a linha). */
  private readonly briefPorJob = new Map<number, number>();
  private proximoId = 1;

  /** Snapshot ordenado (inspeção de testes). */
  listar(): JobFila[] {
    return [...this.jobs.values()].sort((a, b) => a.id - b.id).map(clonar);
  }

  criarJob(input: NovoJob): Promise<JobFila> {
    if (input.status && input.status !== "fila") {
      throw new Error("Fila: enqueue só pode criar job em status 'fila'");
    }
    const job: JobFila = {
      id: this.proximoId++,
      tipo: input.tipo ?? null,
      status: "fila",
      attempt: 0,
      rev: input.rev ?? null,
      maxAttempts: input.maxAttempts ?? 2,
      nextRetryAt: null,
      lockedBy: null,
      lockedAt: null,
      idempotencyKey: null,
      custoEstimadoCentavos: null,
      custoRealCentavos: null,
      logs: null,
      inicio: null,
      fim: null,
    };
    this.jobs.set(job.id, job);
    if (input.briefId != null) this.briefPorJob.set(job.id, input.briefId);
    return Promise.resolve(clonar(job));
  }

  listarPorBrief(briefId: number): Promise<JobFila[]> {
    return Promise.resolve(
      [...this.jobs.values()]
        .filter((j) => this.briefPorJob.get(j.id) === briefId)
        .sort((a, b) => a.id - b.id)
        .map(clonar),
    );
  }

  obterJob(id: number): Promise<JobFila | null> {
    const job = this.jobs.get(id);
    return Promise.resolve(job ? clonar(job) : null);
  }

  claimProximo(args: {
    workerId: string;
    agora: Date;
    evitarIds?: number[];
  }): Promise<JobFila | null> {
    const evitar = new Set(args.evitarIds ?? []);
    const candidatos = [...this.jobs.values()]
      .filter(
        (job) =>
          job.status === "fila" &&
          job.lockedBy == null &&
          (job.nextRetryAt == null || job.nextRetryAt.getTime() <= args.agora.getTime()) &&
          !evitar.has(job.id),
      )
      .sort((a, b) => a.id - b.id);
    const alvo = candidatos[0];
    if (!alvo) return Promise.resolve(null);

    // CAS síncrono: nenhum await entre testar e tomar o job.
    if (alvo.status !== "fila" || alvo.lockedBy != null) {
      return Promise.resolve(null);
    }
    alvo.status = "gerando";
    alvo.lockedBy = args.workerId;
    alvo.lockedAt = new Date(args.agora);
    alvo.attempt = (alvo.attempt ?? 0) + 1;
    if (!alvo.inicio) alvo.inicio = new Date(args.agora);
    return Promise.resolve(clonar(alvo));
  }

  reencaminharOrfaos(args: {
    agora: Date;
    leaseDuracaoMs: number;
  }): Promise<number> {
    const limite = args.agora.getTime() - args.leaseDuracaoMs;
    let total = 0;
    for (const job of this.jobs.values()) {
      if (
        job.status === "gerando" &&
        (job.lockedAt == null || job.lockedAt.getTime() < limite)
      ) {
        job.status = "fila";
        job.lockedBy = null;
        job.lockedAt = null;
      total += 1;
      }
    }
    return Promise.resolve(total);
  }

  listarGerandoOrfaos(args: {
    agora: Date;
    leaseDuracaoMs: number;
  }): Promise<JobFila[]> {
    const limite = args.agora.getTime() - args.leaseDuracaoMs;
    return Promise.resolve(
      [...this.jobs.values()]
        .filter(
          (job) =>
            job.status === "gerando" &&
            (job.lockedAt == null || job.lockedAt.getTime() < limite),
        )
        .sort((a, b) => a.id - b.id)
        .map(clonar),
    );
  }

  marcarFalhoOrfao(args: {
    jobId: number;
    agora: Date;
    leaseDuracaoMs: number;
    motivo?: string;
  }): Promise<boolean> {
    const limite = args.agora.getTime() - args.leaseDuracaoMs;
    const job = this.jobs.get(args.jobId);
    // CAS síncrono espelhando o UPDATE condicional do MySQL: 'gerando' E lease
    // ainda vencido (sem guard de dono — o dono do órfão está morto).
    if (!job || job.status !== "gerando") return Promise.resolve(false);
    if (job.lockedAt != null && job.lockedAt.getTime() >= limite) {
      return Promise.resolve(false);
    }
    job.status = "falho";
    job.fim = new Date(args.agora);
    job.lockedBy = null;
    job.lockedAt = null;
    this.anotarMotivo(job, args.motivo ?? "órfão: worker morto com tentativas esgotadas");
    return Promise.resolve(true);
  }

  renovarLease(args: {
    jobId: number;
    workerId: string;
    agora: Date;
  }): Promise<boolean> {
    const job = this.jobs.get(args.jobId);
    if (!job || job.status !== "gerando" || job.lockedBy !== args.workerId) {
      return Promise.resolve(false);
    }
    job.lockedAt = new Date(args.agora);
    return Promise.resolve(true);
  }

  concluirJob(args: {
    jobId: number;
    workerId: string;
    agora: Date;
  }): Promise<boolean> {
    const job = this.jobs.get(args.jobId);
    if (!job || job.status !== "gerando" || job.lockedBy !== args.workerId) {
      return Promise.resolve(false);
    }
    job.status = "pronto";
    job.fim = new Date(args.agora);
    job.lockedBy = null;
    job.lockedAt = null;
    return Promise.resolve(true);
  }

  reagendarRetry(args: {
    jobId: number;
    workerId: string;
    agora: Date;
    atrasoMs: number;
    motivo?: string;
  }): Promise<boolean> {
    const job = this.jobs.get(args.jobId);
    if (!job || job.status !== "gerando" || job.lockedBy !== args.workerId) {
      return Promise.resolve(false);
    }
    job.status = "fila";
    job.nextRetryAt = new Date(args.agora.getTime() + Math.max(0, args.atrasoMs));
    job.lockedBy = null;
    job.lockedAt = null;
    this.anotarMotivo(job, args.motivo ?? "falha transitória");
    return Promise.resolve(true);
  }

  marcarFalho(args: {
    jobId: number;
    workerId: string;
    agora: Date;
    motivo?: string;
  }): Promise<boolean> {
    const job = this.jobs.get(args.jobId);
    if (!job || job.status !== "gerando" || job.lockedBy !== args.workerId) {
      return Promise.resolve(false);
    }
    job.status = "falho";
    job.fim = new Date(args.agora);
    job.lockedBy = null;
    job.lockedAt = null;
    this.anotarMotivo(job, args.motivo ?? "falha permanente");
    return Promise.resolve(true);
  }

  devolverClaim(args: {
    jobId: number;
    workerId: string;
    agora: Date;
  }): Promise<boolean> {
    void args.agora;
    const job = this.jobs.get(args.jobId);
    if (!job || job.status !== "gerando" || job.lockedBy !== args.workerId) {
      return Promise.resolve(false);
    }
    job.status = "fila";
    job.lockedBy = null;
    job.lockedAt = null;
    job.attempt = Math.max((job.attempt ?? 0) - 1, 0);
    return Promise.resolve(true);
  }

  async registrarCusto(args: RegistrarCustoInput): Promise<ResultadoCusto> {
    const estimado = args.custoEstimadoCentavos ?? null;
    const real = args.custoRealCentavos ?? null;
    if (estimado == null && real == null) {
      throw new Error("Fila: registrarCusto exige ao menos um custo em centavos");
    }
    if (estimado != null) validarCentavos("custo_estimado_centavos", estimado);
    if (real != null) validarCentavos("custo_real_centavos", real);

    const job = this.jobs.get(args.jobId);
    if (!job) {
      throw new ConflitoIdempotenciaError(
        `Fila: job ${args.jobId} não existe para registrar custo`,
      );
    }
    // chave pertence a OUTRA linha → rejeição (equivale ao ER_DUP_ENTRY do
    // UNIQUE `jobs_idempotency_key_unico`)
    for (const outro of this.jobs.values()) {
      if (
        outro.id !== job.id &&
        outro.idempotencyKey != null &&
        outro.idempotencyKey === args.idempotencyKey
      ) {
        throw new ConflitoIdempotenciaError(
          `Fila: idempotency_key ${args.idempotencyKey} já pertence a outro job`,
        );
      }
    }
    if (
      job.idempotencyKey != null &&
      job.idempotencyKey !== args.idempotencyKey
    ) {
      throw new ConflitoIdempotenciaError(
        `Fila: custo do job ${job.id} já registrado com chave divergente ` +
          `(gravada: ${String(job.idempotencyKey)}, tentada: ${args.idempotencyKey})`,
      );
    }
    if (job.idempotencyKey != null) {
      // Mesma chave já fixada (espelha o MySQL): replay que toca coluna já
      // gravada ⇒ no-op INTEGRAL; só preencher coluna ainda NULL ⇒ fase 2
      // da mesma execução (estimado no início + real no fim) ⇒ grava.
      const repeticao =
        (estimado != null && job.custoEstimadoCentavos != null) ||
        (real != null && job.custoRealCentavos != null);
      if (repeticao) return Promise.resolve("no-op");
      if (estimado != null) job.custoEstimadoCentavos = estimado;
      if (real != null) job.custoRealCentavos = real;
      return Promise.resolve("gravado");
    }
    // Linha sem chave: escreve apenas colunas pedidas ainda NULL e fixa a
    // chave uma única vez.
    if (estimado != null && job.custoEstimadoCentavos == null) {
      job.custoEstimadoCentavos = estimado;
    }
    if (real != null && job.custoRealCentavos == null) {
      job.custoRealCentavos = real;
    }
    job.idempotencyKey = args.idempotencyKey;
    return Promise.resolve("gravado");
  }

  cancelarJob(args: { jobId: number; agora?: Date }): Promise<boolean> {
    void args.agora;
    const job = this.jobs.get(args.jobId);
    if (!job || job.status !== "fila") return Promise.resolve(false);
    job.status = "cancelado";
    job.lockedBy = null;
    job.lockedAt = null;
    return Promise.resolve(true);
  }

  private anotarMotivo(job: JobFila, motivo: string): void {
    const logs = (job.logs ?? {}) as Record<string, unknown>;
    const anteriores = Array.isArray(logs.motivosFalha)
      ? (logs.motivosFalha as unknown[]).map(String)
      : [];
    logs.motivosFalha = [...anteriores, motivo];
    job.logs = logs;
  }
}
