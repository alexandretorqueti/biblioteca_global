/**
 * Fila resiliente de jobs — repositório MySQL (tabela `jobs` do projeto
 * marketingglobal; REQ-NF-003/REQ-NF-004).
 *
 * Decisões de implementação:
 * - Claim com `SELECT ... FOR UPDATE SKIP LOCKED` em transação: dois workers
 *   concorrentes nunca leem a mesma linha candidata, e o UPDATE de claim é
 *   ainda condicionado a `status='fila' AND locked_by IS NULL` (dupla
 *   proteção — o `affectedRows` decide quem levou o job).
 * - Toda transição de estado é um UPDATE condicional único que exige o dono
 *   (`locked_by = workerId`) e o estado esperado; `affectedRows = 0` ⇒ alguém
 *   (ou o sweep) agiu antes, e a operação é reportada como falha (false).
 * - Custo: `UPDATE ... WHERE custo_* IS NULL` + UNIQUE em `idempotency_key`
 *   garantem escrita única; chave já fixada na linha: replay (toca coluna
 *   já gravada) é no-op INTEGRAL; preencher coluna ainda NULL grava (fase 2
 *   estimado→real); colisão de chave entre linhas (ER_DUP_ENTRY)
 *   vira `ConflitoIdempotenciaError`.
 * - Datas: o worker passa `agora` como parâmetro; o storage converte para
 *   DATETIME na SAME timezone da conexão (mysql2 serializa Date local), então
 *   comparacoes `next_retry_at <= ?` / lease são consistentes.
 *
 * O construtor aceita um POOL (`mysql2/promise`) do database do projeto —
 * quem decide qual database usar (no apps/api, `ProjectDbFactory`; nos
 * testes, um pool scratch). Este módulo NÃO abre conexão próprio.
 */
import type {
  Pool as MySqlPool,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import {
  ConflitoIdempotenciaError,
  ESTADOS_JOB_FILA,
  type FilaRepositorio,
  type JobFila,
  type NovoJob,
  type RegistrarCustoInput,
  type ResultadoCusto,
} from "./tipos";

type Cliente = MySqlPool;

/** `jobs` é a tabela canônica da fila; nome parametrizável p/ reuso futuro. */
const NOME_TABELA_PADRAO = "jobs";

/** Colunas lidas em toda releitura de job (obterJob e pós-claim). */
const COLUNAS_JOB = `id, tipo, status, attempt, rev, max_attempts, next_retry_at,
              locked_by, locked_at, idempotency_key, custo_estimado_centavos,
              custo_real_centavos, logs, inicio, fim`;

interface LinhaJob extends RowDataPacket {
  id: number;
  tipo: string | null;
  status: string;
  attempt: number | null;
  rev: number | null;
  max_attempts: number | null;
  next_retry_at: Date | string | null;
  locked_by: string | null;
  locked_at: Date | string | null;
  idempotency_key: string | null;
  custo_estimado_centavos: number | null;
  custo_real_centavos: number | null;
  logs: unknown;
  inicio: Date | string | null;
  fim: Date | string | null;
}

function comoData(valor: Date | string | null): Date | null {
  if (valor == null) return null;
  return valor instanceof Date ? valor : new Date(valor);
}

/**
 * DATETIME(0) no MySQL ARREDONDA frações de segundo (±500ms) na gravação,
 * enquanto o JS trabalha em ms. Truncar na escrita torna as comparações de
 * lease (`locked_at`) e backoff (`next_retry_at`) determinísticas: o valor
 * armazenado nunca fica no futuro em relação ao instante real calculado.
 */
function truncarMs(data: Date): Date {
  return new Date(Math.floor(data.getTime() / 1000) * 1000);
}

function ehEstadoFila(valor: unknown): valor is JobFila["status"] {
  return (
    typeof valor === "string" &&
    (ESTADOS_JOB_FILA as readonly string[]).includes(valor)
  );
}

function mapearJob(linha: LinhaJob): JobFila {
  if (!ehEstadoFila(linha.status)) {
    throw new Error(`jobs.status desconhecido na fila: ${String(linha.status)}`);
  }
  const logs =
    linha.logs == null
      ? null
      : typeof linha.logs === "object"
        ? (linha.logs as Record<string, unknown>)
        : { bruto: String(linha.logs) };
  return {
    id: Number(linha.id),
    tipo: linha.tipo,
    status: linha.status,
    attempt: linha.attempt ?? 0,
    rev: linha.rev,
    maxAttempts: linha.max_attempts ?? 2,
    nextRetryAt: comoData(linha.next_retry_at),
    lockedBy: linha.locked_by,
    lockedAt: comoData(linha.locked_at),
    idempotencyKey: linha.idempotency_key,
    custoEstimadoCentavos: linha.custo_estimado_centavos,
    custoRealCentavos: linha.custo_real_centavos,
    logs,
    inicio: comoData(linha.inicio),
    fim: comoData(linha.fim),
  };
}

function validarCentavos(campo: string, valor: number): void {
  if (!Number.isInteger(valor) || valor < 0) {
    throw new TypeError(
      `Fila: ${campo} deve ser inteiro >= 0 (centavos, sem float); recebido ${valor}`,
    );
  }
}

export class MySqlFilaRepositorio implements FilaRepositorio {
  private readonly tabela: string;

  constructor(
    private readonly cliente: Cliente,
    tabela: string = NOME_TABELA_PADRAO,
  ) {
    this.tabela = tabela || NOME_TABELA_PADRAO;
  }

  private async consultar<T extends RowDataPacket>(
    textoSql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const [linhas] = await this.cliente.query<T[]>(textoSql, params);
    return linhas;
  }

  async criarJob(input: NovoJob): Promise<JobFila> {
    if (input.status && input.status !== "fila") {
      throw new Error("Fila: enqueue só pode criar job em status 'fila'");
    }
    const [resultado] = await this.cliente.query<ResultSetHeader>(
      `INSERT INTO \`${this.tabela}\`
         (status, attempt, max_attempts, tipo, brief_id, modelo, provider, prompt, rev)
       VALUES ('fila', 0, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.maxAttempts ?? 2,
        input.tipo ?? null,
        input.briefId ?? null,
        input.modelo ?? null,
        input.provider ?? null,
        input.prompt ?? null,
        input.rev ?? null,
      ],
    );
    const criado = await this.obterJob(resultado.insertId);
    if (!criado) throw new Error("Fila: job criado não foi relido");
    return criado;
  }

  async obterJob(id: number): Promise<JobFila | null> {
    const linhas = await this.consultar<LinhaJob>(
      `SELECT ${COLUNAS_JOB}
         FROM \`${this.tabela}\` WHERE id = ? LIMIT 1`,
      [id],
    );
    return linhas[0] ? mapearJob(linhas[0]) : null;
  }

  async listarPorBrief(briefId: number): Promise<JobFila[]> {
    const linhas = await this.consultar<LinhaJob>(
      `SELECT ${COLUNAS_JOB}
         FROM \`${this.tabela}\` WHERE brief_id = ? ORDER BY id ASC`,
      [briefId],
    );
    return linhas.map(mapearJob);
  }

  /**
   * Claim atômico: transação com SELECT candidato FOR UPDATE SKIP LOCKED +
   * UPDATE condicionado. Se outra transação já lockou/levou o candidato,
   * SKIP LOCKED pula; o UPDATE ainda exige `status='fila'` e
   * `locked_by IS NULL` (e o dono do lock é o próprio workerId).
   */
  async claimProximo(args: {
    workerId: string;
    agora: Date;
    evitarIds?: number[];
  }): Promise<JobFila | null> {
    const evitar = (args.evitarIds ?? []).filter(
      (n) => Number.isInteger(n) && n > 0,
    );
    const conexao = await this.cliente.getConnection();
    try {
      await conexao.query("BEGIN");
      const skip = evitar.length
        ? `AND id NOT IN (${evitar.map(() => "?").join(",")}) `
        : "";
      const [candidatos] = await conexao.query<LinhaJob[]>(
        `SELECT id FROM \`${this.tabela}\`
          WHERE status = 'fila'
            AND locked_by IS NULL
            AND (next_retry_at IS NULL OR next_retry_at <= ?)
            ${skip}
          ORDER BY id
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
        [args.agora, ...evitar],
      );
      const candidato = candidatos[0];
      if (!candidato) {
        await conexao.query("ROLLBACK");
        return null;
      }
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE \`${this.tabela}\`
            SET status = 'gerando',
                locked_by = ?,
                locked_at = ?,
                attempt = COALESCE(attempt, 0) + 1,
                inicio = COALESCE(inicio, ?)
          WHERE id = ? AND status = 'fila' AND locked_by IS NULL`,
        [
          args.workerId,
          truncarMs(args.agora),
          truncarMs(args.agora),
          candidato.id,
        ],
      );
      if (upd.affectedRows !== 1) {
        await conexao.query("ROLLBACK");
        return null;
      }
      await conexao.query("COMMIT");
      // Releitura NA MESMA conexão: chamar this.obterJob() aqui pediria uma
      // segunda conexão do pool enquanto esta ainda está presa no finally —
      // com N claims concorrentes e connectionLimit <= N isso esgota o pool
      // (cada claim segurando 1 conexão e esperando outra) e trava tudo.
      const [relidas] = await conexao.query<LinhaJob[]>(
        `SELECT ${COLUNAS_JOB}
           FROM \`${this.tabela}\` WHERE id = ? LIMIT 1`,
        [candidato.id],
      );
      const job = relidas[0] ? mapearJob(relidas[0]) : null;
      return job && job.lockedBy === args.workerId ? job : null;
    } catch (erro) {
      try {
        await conexao.query("ROLLBACK");
      } catch {
        /* conexão já caída — o claim não aconteceu */
      }
      throw erro;
    } finally {
      conexao.release();
    }
  }

  async reencaminharOrfaos(args: {
    agora: Date;
    leaseDuracaoMs: number;
  }): Promise<number> {
    const limite = new Date(args.agora.getTime() - args.leaseDuracaoMs);
    const [upd] = await this.cliente.query<ResultSetHeader>(
      `UPDATE \`${this.tabela}\`
          SET status = 'fila', locked_by = NULL, locked_at = NULL
        WHERE status = 'gerando'
          AND (locked_at IS NULL OR locked_at < ?)`,
      [limite],
    );
    return upd.affectedRows;
  }

  /**
   * Listagem do sweeper (mesmo predicado de lease de `reencaminharOrfaos`,
   * sem escrita): o chamador decide por job (attempt ≤ max volta à fila;
   * attempt > max vai a 'falho' via `marcarFalhoOrfao`).
   */
  async listarGerandoOrfaos(args: {
    agora: Date;
    leaseDuracaoMs: number;
  }): Promise<JobFila[]> {
    const limite = new Date(args.agora.getTime() - args.leaseDuracaoMs);
    const [linhas] = await this.cliente.query<LinhaJob[]>(
      `SELECT ${COLUNAS_JOB}
         FROM \`${this.tabela}\`
        WHERE status = 'gerando'
          AND (locked_at IS NULL OR locked_at < ?)
        ORDER BY id`,
      [limite],
    );
    return (linhas as LinhaJob[]).map(mapearJob);
  }

  /**
   * Sweeper de órfãos: gerando→falho sem guard de `locked_by` (o dono está
   * morto). Mantém o guard de lease no UPDATE — se um heartbeat vivo renovar
   * o lease entre a listagem e a escrita, `affectedRows = 0` e o job saudável
   * nunca é tomado. Anexa `motivo` a `logs.motivosFalha` (mesmo padrão de
   * `marcarFalho`).
   */
  async marcarFalhoOrfao(args: {
    jobId: number;
    agora: Date;
    leaseDuracaoMs: number;
    motivo?: string;
  }): Promise<boolean> {
    const limite = new Date(args.agora.getTime() - args.leaseDuracaoMs);
    const [upd] = await this.cliente.query<ResultSetHeader>(
      `UPDATE \`${this.tabela}\`
          SET status = 'falho', fim = ?, locked_by = NULL, locked_at = NULL,
              logs = JSON_SET(COALESCE(logs, JSON_OBJECT()),
                              '$.motivosFalha',
                              JSON_ARRAY_APPEND(
                                COALESCE(JSON_EXTRACT(logs, '$.motivosFalha'), JSON_ARRAY()),
                                '$', ?))
        WHERE id = ? AND status = 'gerando'
          AND (locked_at IS NULL OR locked_at < ?)`,
      [
        args.agora,
        args.motivo ?? "órfão: worker morto com tentativas esgotadas",
        args.jobId,
        limite,
      ],
    );
    return upd.affectedRows === 1;
  }

  async renovarLease(args: {
    jobId: number;
    workerId: string;
    agora: Date;
  }): Promise<boolean> {
    const [upd] = await this.cliente.query<ResultSetHeader>(
      `UPDATE \`${this.tabela}\` SET locked_at = ?
        WHERE id = ? AND status = 'gerando' AND locked_by = ?`,
      [truncarMs(args.agora), args.jobId, args.workerId],
    );
    return upd.affectedRows === 1;
  }

  async concluirJob(args: {
    jobId: number;
    workerId: string;
    agora: Date;
  }): Promise<boolean> {
    const [upd] = await this.cliente.query<ResultSetHeader>(
      `UPDATE \`${this.tabela}\`
          SET status = 'pronto', fim = ?, locked_by = NULL, locked_at = NULL
        WHERE id = ? AND status = 'gerando' AND locked_by = ?`,
      [args.agora, args.jobId, args.workerId],
    );
    return upd.affectedRows === 1;
  }

  async reagendarRetry(args: {
    jobId: number;
    workerId: string;
    agora: Date;
    atrasoMs: number;
    motivo?: string;
  }): Promise<boolean> {
    const para = truncarMs(
      new Date(args.agora.getTime() + Math.max(0, args.atrasoMs)),
    );
    const [upd] = await this.cliente.query<ResultSetHeader>(
      `UPDATE \`${this.tabela}\`
          SET status = 'fila', next_retry_at = ?, locked_by = NULL,
              locked_at = NULL,
              logs = JSON_SET(COALESCE(logs, JSON_OBJECT()),
                              '$.motivosFalha',
                              JSON_ARRAY_APPEND(
                                COALESCE(JSON_EXTRACT(logs, '$.motivosFalha'), JSON_ARRAY()),
                                '$', ?))
        WHERE id = ? AND status = 'gerando' AND locked_by = ?`,
      [para, args.motivo ?? "falha transitória", args.jobId, args.workerId],
    );
    return upd.affectedRows === 1;
  }

  async marcarFalho(args: {
    jobId: number;
    workerId: string;
    agora: Date;
    motivo?: string;
  }): Promise<boolean> {
    const [upd] = await this.cliente.query<ResultSetHeader>(
      `UPDATE \`${this.tabela}\`
          SET status = 'falho', fim = ?, locked_by = NULL, locked_at = NULL,
              logs = JSON_SET(COALESCE(logs, JSON_OBJECT()),
                              '$.motivosFalha',
                              JSON_ARRAY_APPEND(
                                COALESCE(JSON_EXTRACT(logs, '$.motivosFalha'), JSON_ARRAY()),
                                '$', ?))
        WHERE id = ? AND status = 'gerando' AND locked_by = ?`,
      [args.agora, args.motivo ?? "falha permanente", args.jobId, args.workerId],
    );
    return upd.affectedRows === 1;
  }

  async devolverClaim(args: {
    jobId: number;
    workerId: string;
    agora: Date;
  }): Promise<boolean> {
    // `agora` não altera coluna alguma; assina a mesma interface dos demais
    // métodos para leitura uniforme do worker.
    void args.agora;
    const [upd] = await this.cliente.query<ResultSetHeader>(
      `UPDATE \`${this.tabela}\`
          SET status = 'fila', locked_by = NULL, locked_at = NULL,
              attempt = GREATEST(COALESCE(attempt, 0) - 1, 0)
        WHERE id = ? AND status = 'gerando' AND locked_by = ?`,
      [args.jobId, args.workerId],
    );
    return upd.affectedRows === 1;
  }

  async registrarCusto(args: RegistrarCustoInput): Promise<ResultadoCusto> {
    return this.escreverCusto(args);
  }

  /**
   * Escrita idempotente de custo em transação com `SELECT ... FOR UPDATE`:
   * - chave divergente com custo já rotulado → `ConflitoIdempotenciaError`
   *   (rejeição — retomada NUNCA regrava custo de outra execução);
   * - MESMA chave já fixada na linha: chamada que toca coluna JÁ gravada é
   *   replay de retomada → 'no-op' integral (nada novo é escrito); chamada
   *   que só preenche colunas ainda NULL grava (fase 2: estimado no início,
   *   real no fim da mesma execução) → 'gravado';
   * - linha sem chave: colunas pedidas ainda NULL são escritas uma única
   *   vez e a chave é fixada → 'gravado';
   * - colisão da mesma chave em outra linha (ER_DUP_ENTRY do UNIQUE) →
   *   rejeição.
   * Retorna 'no-op' apenas quando não havia nada novo a gravar.
   */
  private async escreverCusto(args: RegistrarCustoInput): Promise<ResultadoCusto> {
    const estimado = args.custoEstimadoCentavos ?? null;
    const real = args.custoRealCentavos ?? null;
    if (estimado == null && real == null) {
      throw new Error("Fila: registrarCusto exige ao menos um custo em centavos");
    }
    if (estimado != null) validarCentavos("custo_estimado_centavos", estimado);
    if (real != null) validarCentavos("custo_real_centavos", real);

    const conexao = await this.cliente.getConnection();
    try {
      await conexao.query("BEGIN");
      const [linhas] = await conexao.query<LinhaJob[]>(
        `SELECT id, idempotency_key, custo_estimado_centavos, custo_real_centavos
           FROM \`${this.tabela}\` WHERE id = ? FOR UPDATE`,
        [args.jobId],
      );
      const linha = linhas[0];
      if (!linha) {
        await conexao.query("ROLLBACK");
        throw new ConflitoIdempotenciaError(
          `Fila: job ${args.jobId} não existe para registrar custo`,
        );
      }
      if (linha.idempotency_key != null && linha.idempotency_key !== args.idempotencyKey) {
        await conexao.query("ROLLBACK");
        throw new ConflitoIdempotenciaError(
          `Fila: custo do job ${args.jobId} já registrado com chave divergente ` +
            `(gravada: ${String(linha.idempotency_key)}, tentada: ${args.idempotencyKey})`,
        );
      }
      if (linha.idempotency_key != null) {
        // Mesma chave já fixada na linha:
        // - toca coluna JÁ gravada ⇒ replay de retomada ⇒ no-op INTEGRAL
        //   (custo nunca duplicado/alterado por reexecução);
        // - só preenche colunas ainda NULL ⇒ fase 2 da mesma execução
        //   (estimado no início + real no fim) ⇒ grava.
        const repeticao =
          (estimado != null && linha.custo_estimado_centavos != null) ||
          (real != null && linha.custo_real_centavos != null);
        if (repeticao) {
          await conexao.query("ROLLBACK");
          return "no-op";
        }
        const setsFalta: string[] = [];
        const paramsFalta: unknown[] = [];
        if (estimado != null) {
          setsFalta.push("custo_estimado_centavos = ?");
          paramsFalta.push(estimado);
        }
        if (real != null) {
          setsFalta.push("custo_real_centavos = ?");
          paramsFalta.push(real);
        }
        await conexao.query(
          `UPDATE \`${this.tabela}\` SET ${setsFalta.join(", ")} WHERE id = ?`,
          [...paramsFalta, args.jobId],
        );
        await conexao.query("COMMIT");
        return "gravado";
      }
      const sets: string[] = [];
      const params: unknown[] = [];
      if (estimado != null && linha.custo_estimado_centavos == null) {
        sets.push("custo_estimado_centavos = ?");
        params.push(estimado);
      }
      if (real != null && linha.custo_real_centavos == null) {
        sets.push("custo_real_centavos = ?");
        params.push(real);
      }
      if (linha.idempotency_key == null) {
        sets.push("idempotency_key = ?");
        params.push(args.idempotencyKey);
      }
      if (sets.length === 0) {
        await conexao.query("COMMIT");
        return "no-op";
      }
      try {
        await conexao.query(
          `UPDATE \`${this.tabela}\` SET ${sets.join(", ")} WHERE id = ?`,
          [...params, args.jobId],
        );
      } catch (erro) {
        await conexao.query("ROLLBACK");
        if ((erro as { code?: string }).code === "ER_DUP_ENTRY") {
          throw new ConflitoIdempotenciaError(
            `Fila: idempotency_key ${args.idempotencyKey} já pertence a outro job`,
          );
        }
        throw erro;
      }
      await conexao.query("COMMIT");
      return "gravado";
    } catch (erro) {
      if (erro instanceof ConflitoIdempotenciaError) throw erro;
      try {
        await conexao.query("ROLLBACK");
      } catch {
        /* conexão já caída */
      }
      throw erro;
    } finally {
      conexao.release();
    }
  }

  async cancelarJob(args: { jobId: number; agora?: Date }): Promise<boolean> {
    void args.agora;
    const [upd] = await this.cliente.query<ResultSetHeader>(
      `UPDATE \`${this.tabela}\`
          SET status = 'cancelado', locked_by = NULL, locked_at = NULL
        WHERE id = ? AND status = 'fila'`,
      [args.jobId],
    );
    return upd.affectedRows === 1;
  }
}
