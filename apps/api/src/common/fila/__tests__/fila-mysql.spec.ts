// @vitest-environment node
/**
 * Fila resiliente — repositório MySQL REAL (tabela `jobs` do projeto
 * marketingglobal; REQ-NF-003/REQ-NF-004).
 *
 * Cobre a semântica que o `MemoriaFilaRepositorio` apenas espelha:
 * - claim com transação `SELECT ... FOR UPDATE SKIP LOCKED` entre DUAS
 *   conexões/pools distintas (exclusividade de verdade, não single-thread);
 * - claim commitado sobrevive à morte do dono (pool encerrado sem liberar —
 *   o estado exato de um SIGKILL no banco): o job 'gerando' órfão volta via
 *   sweep de lease expirado e é re-claimed por outro "processo";
 * - `jobs_idempotency_key_unico` (UNIQUE) rejeita a mesma chave em linhas
 *   distintas; regravação da mesma chave na mesma linha é no-op (custo nunca
 *   duplicado em retomada);
 * - `next_retry_at` é enforceado no SQL do claim (antes da janela, nada).
 *
 * Convenção do repositório (mesma de
 * `apps/api/src/modules/crud/__tests__/marketingglobal-escopo.spec.ts`): sem
 * MySQL vivo no ambiente a suíte inteira se auto-pula; o banco de trabalho é
 * EFÊMERO (`teste_fila_*`), criado e derrubado por esta spec — nada toca
 * `core` nem databases de projeto.
 *
 * Datas: mysql2 serializa `Date` no fuso local do processo (TZ=UTC no runner
 * do vitest) e a coluna DATETIME trunca frações de segundo — as folgas de
 * lease/backoff desta spec são ≥ 1,4s para tolerar o truncamento.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import mysql from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import {
  ConflitoIdempotenciaError,
  FilaWorker,
  MySqlFilaRepositorio,
} from "../index";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function valorEnv(chave: string): string | undefined {
  if (process.env[chave]) return process.env[chave];
  const caminho = resolve(process.cwd(), ".env");
  if (!existsSync(caminho)) return undefined;
  for (const linha of readFileSync(caminho, "utf8").split(/\r?\n/)) {
    const m = linha.match(/^([A-Za-z0-9_]+)=(.*)$/);
    if (m && m[1] === chave && m[2] !== undefined) return m[2].trim();
  }
  return undefined;
}

let mysqlHost = valorEnv("MYSQL_HOST") ?? "";
// guard dos scripts do repo: host.docker.internal só resolve em container
if (
  process.platform === "linux" &&
  !existsSync("/.dockerenv") &&
  mysqlHost === "host.docker.internal"
) {
  mysqlHost = "127.0.0.1";
}
const mysqlPort = Number(valorEnv("MYSQL_PORT") || 3308);
const mysqlRootSenha = valorEnv("MYSQL_ROOT_PASSWORD") ?? "";

describe("Fila — MySQL real (jobs do marketingglobal)", () => {
  const SCRATCH = `teste_fila_${process.pid}_${Date.now().toString(36)}`;
  const PASTA_MIGRATIONS = resolve(
    process.cwd(),
    "projects",
    "marketingglobal",
    "migrations",
  );

  let poolA: mysql.Pool | null = null;
  let poolB: mysql.Pool | null = null;
  let temMysql = false;

  beforeAll(async () => {
    // Sem env configurada ou sem banco vivo: skip DINÂMICO por teste (mesmo
    // comportamento auto-skip da spec de escopo, sem top-level await).
    if (!mysqlHost || !mysqlRootSenha) return;
    try {
      const sonda = await mysql.createConnection({
        host: mysqlHost,
        port: mysqlPort,
        user: "root",
        password: mysqlRootSenha,
        connectTimeout: 2500,
      });
      await sonda.end();
      temMysql = true;
    } catch {
      temMysql = false;
      return;
    }
    const servidor = await mysql.createConnection({
      host: mysqlHost,
      port: mysqlPort,
      user: "root",
      password: mysqlRootSenha,
    });
    try {
      await servidor.query(`CREATE DATABASE \`${SCRATCH}\``);
    } finally {
      await servidor.end();
    }
    const base = {
      host: mysqlHost,
      port: mysqlPort,
      user: "root",
      password: mysqlRootSenha,
      database: SCRATCH,
      connectionLimit: 4,
    } as const;
    poolA = mysql.createPool(base);
    poolB = mysql.createPool(base);
    await migrate(drizzle(poolA), { migrationsFolder: PASTA_MIGRATIONS });
    // Sob carga do gate completo (múltiplos workers + MySQL compartilhado),
    // CREATE DATABASE + migrate das migrations do marketingglobal pode
    // ultrapassar 120s — teto explícito de 240s seguia o padrão canônico das
    // specs com banco efêmero, mas não basta mais: medido em 2026-12-24 com o
    // motor rodando 3-4 gates no mesmo MySQL (load ~8-14), o migrate do
    // marketingglobal sozinho leva ~155s e o hook passou de 240s quando duas
    // specs migram no mesmo run (bloqueio 5369 + deploys 1983/1986).
    // Teto de 600s mantém 2-4x de folga sobre o pior caso observado.
  }, 600_000);

  afterAll(async () => {
    await poolA?.end().catch(() => undefined);
    await poolB?.end().catch(() => undefined);
    const servidor = await mysql
      .createConnection({
        host: mysqlHost,
        port: mysqlPort,
        user: "root",
        password: mysqlRootSenha,
      })
      .catch(() => null);
    if (servidor) {
      await servidor.query(`DROP DATABASE IF EXISTS \`${SCRATCH}\``).catch(() => undefined);
      await servidor.end().catch(() => undefined);
    }
    // Mesmo motivo do beforeAll: DROP sob concorrência não pode depender do
    // hookTimeout global de 60s.
  }, 600_000);

  async function limpar() {
    await poolA!.query("DELETE FROM jobs");
  }

  async function novoJob(pool: mysql.Pool, rev = 1): Promise<number> {
    const [r] = await pool.query<ResultSetHeader>(
      "INSERT INTO jobs (status, attempt, max_attempts, tipo, rev) VALUES ('fila', 0, 2, 'imagem', ?)",
      [rev],
    );
    return r.insertId;
  }

  it("migration 0001 materializa as colunas de fila + UNIQUE em idempotency_key", async (t) => {
    if (!temMysql) return t.skip();
    const [cols] = await poolA!.query<Array<RowDataPacket & { COLUMN_NAME: string }>>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'jobs'`,
      [SCRATCH],
    );
    const nomes = cols.map((c) => c.COLUMN_NAME);
    for (const esperado of [
      "locked_by",
      "locked_at",
      "next_retry_at",
      "max_attempts",
      "idempotency_key",
    ]) {
      expect(nomes, esperado).toContain(esperado);
    }
    const [idx] = await poolA!.query<Array<RowDataPacket & { INDEX_NAME: string; NON_UNIQUE: number }>>(
      `SELECT INDEX_NAME, NON_UNIQUE FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'jobs' AND COLUMN_NAME = 'idempotency_key'`,
      [SCRATCH],
    );
    expect(idx.length).toBe(1);
    expect(idx[0]!.NON_UNIQUE).toBe(0); // UNIQUE ativo
  });

  it("exclusividade: dois pools concorrentes nunca claimam o mesmo job (FOR UPDATE SKIP LOCKED)", async (t) => {
    if (!temMysql) return t.skip();
    await limpar();
    const ids: number[] = [];
    for (let i = 0; i < 8; i++) ids.push(await novoJob(poolA!));

    const repoA = new MySqlFilaRepositorio(poolA!);
    const repoB = new MySqlFilaRepositorio(poolB!);
    const agora = new Date();

    const promessas: Promise<unknown>[] = [];
    for (let i = 0; i < 6; i++) {
      promessas.push(repoA.claimProximo({ workerId: "A", agora }));
      promessas.push(repoB.claimProximo({ workerId: "B", agora }));
    }
    const claims = (await Promise.all(promessas)).filter(
      (c): c is NonNullable<Awaited<ReturnType<MySqlFilaRepositorio["claimProximo"]>>> => Boolean(c),
    );
    expect(claims).toHaveLength(8); // 8 jobs, 12 tentativas → cada job exatamente 1 vez
    const vistos = new Set(claims.map((c) => c.id));
    expect(vistos.size).toBe(8);
    for (const c of claims) {
      expect(c.status).toBe("gerando");
      expect(c.lockedBy).toBeTruthy(); // dono definido
    }
    // nada sobra claimável:
    expect(await repoA.claimProximo({ workerId: "C", agora })).toBeNull();
  });

  it("claim commitado sobrevive à morte do pool (estado pós-SIGKILL); sweep + re-claim conclui o job", async (t) => {
    if (!temMysql) return t.skip();
    await limpar();
    const id = await novoJob(poolA!);
    const repoA = new MySqlFilaRepositorio(poolA!);
    const claimed = await repoA.claimProximo({ workerId: "morto", agora: new Date() });
    expect(claimed?.id).toBe(id);
    // custo gravado ANTES da morte (falha no meio da execução):
    await poolA!.query(
      "UPDATE jobs SET custo_real_centavos = 42, idempotency_key = ? WHERE id = ?",
      [`job:${id}:rev:1:custo`, id],
    );

    // SIGKILL: pool do dono é encerrado sem liberar nada (a linha commitada
    // permanece 'gerando' com lease de dono morto).
    const poolMorto = mysql.createPool({
      host: mysqlHost,
      port: mysqlPort,
      user: "root",
      password: mysqlRootSenha,
      database: SCRATCH,
      connectionLimit: 2,
    });
    const repoMorto = new MySqlFilaRepositorio(poolMorto);
    const c2 = await repoMorto.claimProximo({ workerId: "B", agora: new Date() });
    expect(c2).toBeNull(); // único job está preso no lease do morto
    await poolMorto.end(); // morte real do "processo"

    // lease de 1000ms + folga de truncamento de DATETIME
    await sleep(1600);
    const repoVivo = new MySqlFilaRepositorio(poolB!);
    const workerNovo = new FilaWorker(repoVivo, async () => {}, {
      workerId: "restart",
      leaseDuracaoMs: 1000,
      pollIntervalMs: 20,
      heartbeatIntervalMs: 100_000,
    });
    await workerNovo.start(); // start = sweep de órfãos + poll
    await sleep(300);
    await workerNovo.stop();

    const [linhas] = await poolB!.query<Array<RowDataPacket & { status: string; attempt: number | null; locked_by: string | null; custo_real_centavos: number | null }>>(
      "SELECT status, attempt, locked_by, custo_real_centavos FROM jobs WHERE id = ?",
      [id],
    );
    const job = linhas[0]!;
    expect(job.status).toBe("pronto"); // re-claimed e concluído
    expect(Number(job.attempt)).toBe(2);
    expect(job.locked_by).toBeNull();
    expect(Number(job.custo_real_centavos)).toBe(42); // custo preservado, não reescrito
  }, 30_000);
  it("custo idempotente no banco: mesma chave no-op, divergente rejeitada, UNIQUE entre linhas", async (t) => {
    if (!temMysql) return t.skip();
    await limpar();
    const id1 = await novoJob(poolA!, 5);
    const id2 = await novoJob(poolA!, 5);
    const repo = new MySqlFilaRepositorio(poolA!);
    const chave = `job:${id1}:rev:5:custo`;

    await expect(
      repo.registrarCusto({ jobId: id1, idempotencyKey: chave, custoEstimadoCentavos: 10 }),
    ).resolves.toBe("gravado");
    await expect(
      repo.registrarCusto({
        jobId: id1,
        idempotencyKey: chave,
        custoEstimadoCentavos: 999,
        custoRealCentavos: 999,
      }),
    ).resolves.toBe("no-op");
    const meio = await repo.obterJob(id1);
    expect(meio?.custoEstimadoCentavos).toBe(10); // intocado pela retomada
    expect(meio?.custoRealCentavos).toBeNull();

    await expect(
      repo.registrarCusto({ jobId: id1, idempotencyKey: "outra:chave", custoRealCentavos: 1 }),
    ).rejects.toBeInstanceOf(ConflitoIdempotenciaError);
    // mesma chave em OUTRA linha → ER_DUP_ENTRY do UNIQUE vira rejeição:
    await expect(
      repo.registrarCusto({ jobId: id2, idempotencyKey: chave, custoRealCentavos: 1 }),
    ).rejects.toBeInstanceOf(ConflitoIdempotenciaError);
    // centavos são inteiros por contrato (float rejeitado antes do SQL):
    await expect(
      repo.registrarCusto({ jobId: id2, idempotencyKey: "k-float", custoRealCentavos: 1.5 }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it("next_retry_at é respeitado pelo SQL do claim (antes da janela nada; depois, sim)", async (t) => {
    if (!temMysql) return t.skip();
    await limpar();
    const id = await novoJob(poolA!);
    const repoA = new MySqlFilaRepositorio(poolA!);
    const repoB = new MySqlFilaRepositorio(poolB!);
    let claimed = await repoA.claimProximo({ workerId: "A", agora: new Date() });
    expect(claimed?.id).toBe(id);
    await repoA.reagendarRetry({
      jobId: id,
      workerId: "A",
      agora: new Date(),
      atrasoMs: 1200,
      motivo: "provider 429",
    });
    expect(await repoB.claimProximo({ workerId: "B", agora: new Date() })).toBeNull();
    await sleep(1500);
    claimed = await repoB.claimProximo({ workerId: "B", agora: new Date() });
    expect(claimed?.id).toBe(id);
    expect(claimed?.attempt).toBe(2);
    // logs auditam o motivo da falha anterior
    expect(claimed?.logs?.motivosFalha).toEqual(["provider 429"]);
  }, 30_000);

  it("transições condicionalas exigem dono/estado (concluir/reagendar/marcar falho)", async (t) => {
    if (!temMysql) return t.skip();
    await limpar();
    const id = await novoJob(poolA!);
    const repo = new MySqlFilaRepositorio(poolA!);
    // sem claim, nenhuma transição de 'gerando' funciona:
    expect(await repo.concluirJob({ jobId: id, workerId: "X", agora: new Date() })).toBe(false);
    expect(
      await repo.marcarFalho({ jobId: id, workerId: "X", agora: new Date(), motivo: "m" }),
    ).toBe(false);
    const claimed = await repo.claimProximo({ workerId: "Y", agora: new Date() });
    expect(claimed?.id).toBe(id);
    // outro worker não consegue concluir o que não é seu:
    expect(
      await repo.concluirJob({ jobId: id, workerId: "OUTRO", agora: new Date() }),
    ).toBe(false);
    expect(await repo.renovarLease({ jobId: id, workerId: "OUTRO", agora: new Date() })).toBe(false);
    expect(await repo.concluirJob({ jobId: id, workerId: "Y", agora: new Date() })).toBe(true);
    // pronto é terminal: claim não pega de novo
    expect(await repo.claimProximo({ workerId: "Z", agora: new Date() })).toBeNull();
    // cancelamento só de 'fila'
    const id2 = await novoJob(poolA!);
    expect(await repo.cancelarJob({ jobId: id2 })).toBe(true);
    expect(await repo.cancelarJob({ jobId: id2 })).toBe(false);
    expect(await repo.claimProximo({ workerId: "Z", agora: new Date() })).toBeNull();
  });
});
