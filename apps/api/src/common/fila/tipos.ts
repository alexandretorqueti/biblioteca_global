/**
 * Fila resiliente de jobs — contratos (macro #11 "Fundação: fila persistente,
 * storage S3 e cofre cifrado", subtarefa 2; REQ-NF-003/REQ-NF-004).
 *
 * Espelha a máquina de estados do documento mestre para `jobs`:
 *   fila → gerando → pronto | falho | cancelado
 *
 * Invariantes (implementadas nos repositórios sob este contrato):
 * - Claim ATÔMICO: dois workers nunca obtêm o mesmo job (exclusividade).
 * - Lease: `lockedBy`/`lockedAt` identificam dono e validade do claim; jobs
 *   'gerando' sem dono vivo (lease expirado) são retomados na inicialização.
 * - Retry: máx. `maxAttempts` tentativas AUTOMÁTICAS EXTRAS após a primeira
 *   execução (política do projeto: default 2), com backoff via `nextRetryAt`.
 * - Idempotência: custo escrito UMA única vez por job (centavos inteiros,
 *   sem float); regravação com a mesma `idempotencyKey` é no-op, chave
 *   divergente é rejeitada. Retomada após crash NÃO duplica custo.
 * - Falha nunca trava a fila; shutdown gracioso devolve o claim sem perder job.
 *
 * NÃO faz parte deste módulo: adapters de provider, pipeline de vídeo,
 * regras de aprovação.
 */

/** Estados de fila do job (enum `jobs.status` no schema do projeto). */
export const ESTADOS_JOB_FILA = [
  "fila",
  "gerando",
  "pronto",
  "falho",
  "cancelado",
] as const;

export type EstadoJobFila = (typeof ESTADOS_JOB_FILA)[number];

/** Projeção da linha de `jobs` que a fila manipula (colunas da tabela). */
export interface JobFila {
  id: number;
  /** Tipo do job (roteiro|imagem|tts|render|montagem|verificacao) — opaco p/ fila. */
  tipo: string | null;
  status: EstadoJobFila;
  /** Nº de execuções já INICIADAS (incrementa no claim; 0 = nunca executou). */
  attempt: number;
  /** Revisão da peça associada (parte da chave de idempotência). */
  rev: number | null;
  /** Máx. de retries automáticos EXTRAS (coluna `max_attempts`, default 2). */
  maxAttempts: number;
  /** Janela de retry: só pode ser claimado quando `nextRetryAt <= agora`. */
  nextRetryAt: Date | null;
  /** Lease: worker detentor do job (NULL quando livre). */
  lockedBy: string | null;
  /** Momento do último claim/heartbeat do lease. */
  lockedAt: Date | null;
  /** Chave da gravação de custo já efetivada (NULL = custo nunca registrado). */
  idempotencyKey: string | null;
  /** Custo estimado em CENTAVOS (inteiro — float é rejeitado). */
  custoEstimadoCentavos: number | null;
  /** Custo real em CENTAVOS (inteiro — float é rejeitado). */
  custoRealCentavos: number | null;
  /** Log de execução (JSON livre da `jobs.logs`; fila anexa eventos de falha). */
  logs: Record<string, unknown> | null;
  inicio: Date | null;
  fim: Date | null;
}

/** Payload de enqueue (criação de job na fila). */
export interface NovoJob {
  tipo?: string | null;
  briefId?: number | null;
  modelo?: string | null;
  provider?: string | null;
  prompt?: string | null;
  rev?: number | null;
  /** Default 2 (política do projeto). */
  maxAttempts?: number | null;
  /** Default 'fila'. Somente 'fila' é aceito no enqueue. */
  status?: EstadoJobFila;
}

/** Resultado de uma escrita idempotente de custo. */
export type ResultadoCusto = "gravado" | "no-op";

/** Parâmetros da escrita idempotente de custo (somente centavos inteiros). */
export interface RegistrarCustoInput {
  jobId: number;
  /**
   * Chave de idempotência do custo do job (job+rev — ver a nota de
   * "job+attempt/rev" da spec: é estável entre execuções para a retomada ser
   * no-op). regravação com a
   * MESMA chave é no-op; chave DIVERGENTE depois de um custo gravado é
   * rejeitada (`ConflitoIdempotenciaError`).
   */
  idempotencyKey: string;
  custoEstimadoCentavos?: number | null;
  custoRealCentavos?: number | null;
}

/** Erro de política aplicado à fila quando a escrita de custo é rejeitada. */
export class ConflitoIdempotenciaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflitoIdempotenciaError";
  }
}

/**
 * Classificação de falha do handler. Falha TRANSITÓRIA volta para a fila com
 * backoff (até esgotar `maxAttempts` retries); falha PERMANENTE vai direto a
 * 'falho' sem retry.
 */
export class FalhaTransitoriaError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FalhaTransitoriaError";
  }
}

export class FalhaPermanenteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FalhaPermanenteError";
  }
}

/**
 * Port de persistência da fila. Toda operação que muda dono/estado é
 * condicional e ATÔMICA (no MySQL: transação com SELECT ... FOR UPDATE SKIP
 * LOCKED + UPDATE condicionado a `locked_by`; ver implementação).
 *
 * Datas: o worker injeta `agora` explicitamente em todas as chamadas que
 * escrevem/leem lease, para o storage usar UMA única fonte de tempo (a do
 * processo que executa a transação) e para permitir relógio controlado em
 * teste.
 */
export interface FilaRepositorio {
  /** Insere job com status 'fila'. Retorna o job criado. */
  criarJob(input: NovoJob): Promise<JobFila>;
  obterJob(id: number): Promise<JobFila | null>;

  /**
   * Jobs de um brief em ordem crescente de id — leitura da fachada de
   * geração (status consolidado jobs+peça+custo, macro #11 subtarefa 8).
   */
  listarPorBrief(briefId: number): Promise<JobFila[]>;

  /**
   * Claim atômico do próximo job executável:
   * `status='fila'` AND (`nextRetryAt` NULL ou <= `agora`).
   * Efeitos: status→'gerando', lockedBy/lockedAt definidos, attempt+1,
   * `inicio` na primeira execução. Retorna null se nada claimável.
   */
  claimProximo(args: {
    workerId: string;
    agora: Date;
    /** Ids em uso por este worker — podem ser pulados (batch). */
    evitarIds?: number[];
  }): Promise<JobFila | null>;

  /**
   * Re-claim de órfãos: jobs 'gerando' cujo lease venceu
   * (`lockedAt < agora - leaseDuracaoMs`, ou lockedAt NULL) voltam a 'fila'
   * sem perder `attempt`. Retorna quantos voltaram.
   */
  reencaminharOrfaos(args: { agora: Date; leaseDuracaoMs: number }): Promise<number>;

  /**
   * Varredura do sweeper (task 12-14): lista jobs 'gerando' com lease vencido
   * (`lockedAt < agora - leaseDuracaoMs`, ou lockedAt NULL) SEM alterá-los —
   * o chamador decide por job (attempt ≤ max → `reencaminharOrfaos`;
   * attempt > max → `marcarFalhoOrfao`). Heartbeat ativo mantém `lockedAt`
   * fresco, então job saudável nunca aparece aqui.
   */
  listarGerandoOrfaos(args: { agora: Date; leaseDuracaoMs: number }): Promise<JobFila[]>;

  /**
   * Sweeper de órfãos: gerando→'falho' SEM guard de `locked_by` (o dono
   * morreu — `marcarFalho` exige o dono e sempre retornaria false aqui).
   * Condicionado a `status='gerando'` E lease ainda vencido no instante do
   * UPDATE: se um heartbeat renovar o lease entre a listagem e a escrita, a
   * transição não acontece (retorna false — job saudável nunca é tomado).
   * `motivo` é anexado a `logs.motivosFalha` (auditoria, como `marcarFalho`).
   */
  marcarFalhoOrfao(args: {
    jobId: number;
    agora: Date;
    leaseDuracaoMs: number;
    motivo?: string;
  }): Promise<boolean>;

  /** Heartbeat do lease (só dono atual renova). */
  renovarLease(args: { jobId: number; workerId: string; agora: Date }): Promise<boolean>;

  /** gerando→pronto, libera lease, marca `fim`. Só o dono conclui. */
  concluirJob(args: { jobId: number; workerId: string; agora: Date }): Promise<boolean>;

  /**
   * gerando→fila para retry, libera lease, define `nextRetryAt = agora + atrasoMs`.
   * `motivo` é anexado a `logs.motivosFalha` (auditoria). Só o dono reagenda.
   */
  reagendarRetry(args: {
    jobId: number;
    workerId: string;
    agora: Date;
    atrasoMs: number;
    motivo?: string;
  }): Promise<boolean>;

  /** gerando→falho (retries esgotados ou falha permanente), libera lease, `fim`. */
  marcarFalho(args: {
    jobId: number;
    workerId: string;
    agora: Date;
    motivo?: string;
  }): Promise<boolean>;

  /**
   * Devolução graciosa do claim (shutdown): 'gerando' do worker volta a
   * 'fila' com attempt-1 (a execução devolvida não consome budget de retry).
   */
  devolverClaim(args: { jobId: number; workerId: string; agora: Date }): Promise<boolean>;

  /**
   * Escrita idempotente de custo (centavos inteiros, sem float):
   * - custo nunca gravado → grava e fixa `idempotencyKey` → 'gravado';
   * - mesma chave reenviada → no-op → 'no-op' (retomada NÃO duplica custo);
   * - chave divergente com custo já gravado → `ConflitoIdempotenciaError`;
   * - valor não-inteiro ou negativo → `TypeError` (float proibido).
   */
  registrarCusto(args: RegistrarCustoInput): Promise<ResultadoCusto>;

  /** Cancelamento: 'fila' → 'cancelado' (job já claimado não é cancelado aqui). */
  cancelarJob(args: { jobId: number; agora?: Date }): Promise<boolean>;
}
