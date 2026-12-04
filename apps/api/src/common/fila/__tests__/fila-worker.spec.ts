// @vitest-environment node
/**
 * Aceites da subtarefa 2 (macro "Fundação: fila persistente, storage S3 e
 * cofre cifrado") sobre o worker loop + políticas, usando o
 * `MemoriaFilaRepositorio` — mesmo port `FilaRepositorio` da implementação
 * MySQL (CAS síncrono equivale ao UPDATE condicional do banco). A semântica
 * SQL real (FOR UPDATE SKIP LOCKED, UNIQUE de idempotency_key, lease em
 * DATETIME) é coberta por `fila-mysql.spec.ts`, que roda quando há MySQL do
 * ambiente (padrão auto-skip do repositório).
 *
 * Critérios de aceite exercitados aqui:
 * 1. "worker morto" com job em 'gerando' → no start do novo worker o job é
 *    re-claimed (lease expirado) e conclui; nada se perde além do lease.
 * 2. Retomada após falha no meio da execução NÃO duplica custo
 *    (idempotency_key única; segunda escrita é no-op; chave divergente é
 *    rejeitada; float/negativo rejeitado).
 * 3. Falha transitória → no máx. 2 retries com `next_retry_at` respeitado,
 *    depois status 'falho'.
 * 4. Dois workers concorrentes nunca claimam o mesmo job (assert de
 *    exclusividade).
 * + shutdown gracioso devolve o claim sem perder job; 'cancelado' nunca é
 *    claimado; FalhaPermanente pula retry.
 */
import { describe, expect, it, vi } from "vitest";
import {
  FalhaPermanenteError,
  FalhaTransitoriaError,
  ConflitoIdempotenciaError,
  FilaWorker,
  MemoriaFilaRepositorio,
  chaveIdempotenciaCusto,
  type FilaWorkerHandlerArgs,
  type JobFila,
} from "../index";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Relógio injetável: worker e testes avançam o MESMO tempo sem depender de
 * wall clock para janelas de retry.
 */
function relógioControlavel(inicio = 1_700_000_000_000) {
  let t = inicio;
  return {
    agora: () => new Date(t),
    avançar: (ms: number) => {
      t += ms;
    },
    marcar: (ms: number) => {
      t = inicio + ms;
    },
  };
}

describe("FilaWorker — retomada após worker morto (critério 1)", () => {
  it("job em 'gerando' com lease expirado é re-claimed no start e conclui; custo não duplica", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "imagem", rev: 1 });

    // --- worker A claima e "morre" (SIGKILL simulado: nenhuma liberação) ---
    const travou = { libertar: () => {} };
    const handlerA = () =>
      new Promise<void>((_res, rej) => {
        travou.libertar = () => rej(new Error("kill"));
      });
    const relogio = relógioControlavel();
    const workerA = new FilaWorker(repo, handlerA, {
      workerId: "A",
      leaseDuracaoMs: 40,
      heartbeatIntervalMs: 100_000, // não renova durante o teste
      agora: relogio.agora,
      pollIntervalMs: 5,
    });
    const claimed = await workerA.tick();
    expect(claimed?.id).toBe(job.id);
    // worker A registrou custo ANTES de morrer (falha no meio da execução):
    const chaveA = chaveIdempotenciaCusto(claimed!);
    await repo.registrarCusto({
      jobId: job.id,
      idempotencyKey: chaveA,
      custoRealCentavos: 42,
    });
    // SIGKILL: execuções ficam pendentes, lease nunca liberado.
    relogio.avançar(50); // lease de 40ms expirou

    const meio = await repo.obterJob(job.id);
    expect(meio?.status).toBe("gerando"); // transitório, mas preso só pelo lease

    // --- worker B nasce sobre o mesmo storage: re-claim de órfão + finish ---
    const handlerB = vi.fn(async ({ registrarCusto }: FilaWorkerHandlerArgs) => {
      // retomada regrava o custo com a mesma chave → no-op obrigatório
      const r = await registrarCusto({ custoRealCentavos: 999 });
      expect(r).toBe("no-op");
    });
    const workerB = new FilaWorker(repo, handlerB, {
      workerId: "B",
      leaseDuracaoMs: 40,
      heartbeatIntervalMs: 100_000,
      agora: relogio.agora,
      pollIntervalMs: 5,
    });
    await workerB.start();
    await sleep(80);
    await workerB.stop();
    travou.libertar(); // derruba a promise do handler A (sem efeito na fila)

    const fim = await repo.obterJob(job.id);
    expect(fim?.status).toBe("pronto");
    expect(fim?.attempt).toBe(2); // execução 1 (A, morta) + execução 2 (B)
    expect(fim?.lockedBy).toBeNull();
    // Critério "não duplica custo": valor da execução 1 permanece intacto.
    expect(fim?.custoRealCentavos).toBe(42);
    expect(fim?.idempotencyKey).toBe(chaveA);
    expect(handlerB).toHaveBeenCalledTimes(1);
  });

  it("job saudável (lease renovado) NÃO é roubado pelo sweep de órfãos", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "tts", rev: 1 });
    const relogio = relógioControlavel();
    let manterAberto = true;
    const workerA = new FilaWorker(
      repo,
      ({ signal }) =>
        new Promise<void>((res, rej) => {
          const t = setInterval(() => {
            if (signal.aborted) {
              clearInterval(t);
              rej(new FalhaTransitoriaError("abortado"));
            } else if (!manterAberto) {
              clearInterval(t);
              res();
            }
          }, 2);
        }),
      {
        workerId: "A",
        leaseDuracaoMs: 1000,
        heartbeatIntervalMs: 20,
        agora: relogio.agora,
        pollIntervalMs: 5,
      },
    );
    await workerA.tick();
    // A avança o tempo fazendo heartbeat; B tenta sweep de órfãos:
    for (let i = 0; i < 5; i++) {
      relogio.avançar(100);
      await sleep(30); // deixa o heartbeat real rodar (usa Date real p/ timer)
      await workerA.tick(); // só para ceder loop
    }
    const optouOutro = await repo.claimProximo({ workerId: "C", agora: relogio.agora() });
    expect(optouOutro).toBeNull(); // ainda 'gerando' com lease vivo → não claimável
    const orfaos = await repo.reencaminharOrfaos({
      agora: relogio.agora(),
      leaseDuracaoMs: 1000,
    });
    expect(orfaos).toBe(0);
    manterAberto = false;
    await workerA.stop({ esperaMs: 2000 });
    expect((await repo.obterJob(job.id))?.status).toBe("pronto");
  });
});

describe("FilaWorker — retomada idempotente de custo (critério 2)", () => {
  it("segunda escrita com a mesma chave é no-op; custo fica escrito 1 vez", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "render", rev: 3 });
    const chave = `job:${job.id}:rev:3:custo`;
    await expect(
      repo.registrarCusto({ jobId: job.id, idempotencyKey: chave, custoEstimadoCentavos: 10, custoRealCentavos: 7 }),
    ).resolves.toBe("gravado");
    await expect(
      repo.registrarCusto({ jobId: job.id, idempotencyKey: chave, custoEstimadoCentavos: 10, custoRealCentavos: 7 }),
    ).resolves.toBe("no-op");
    const r = await repo.obterJob(job.id);
    expect(r?.custoEstimadoCentavos).toBe(10);
    expect(r?.custoRealCentavos).toBe(7);
    expect(r?.idempotencyKey).toBe(chave);
  });

  it("chave divergente após custo gravado é REJEITADA (ConflitoIdempotenciaError)", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "imagem", rev: 1 });
    await repo.registrarCusto({ jobId: job.id, idempotencyKey: "job:1:rev:1:custo", custoRealCentavos: 5 });
    await expect(
      repo.registrarCusto({ jobId: job.id, idempotencyKey: "job:1:rev:2:custo", custoRealCentavos: 50 }),
    ).rejects.toBeInstanceOf(ConflitoIdempotenciaError);
    const r = await repo.obterJob(job.id);
    expect(r?.custoRealCentavos).toBe(5); // intocado
  });

  it("float ou negativo em centavos é rejeitado (sem float, espelho do schema)", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "imagem", rev: 1 });
    await expect(
      repo.registrarCusto({ jobId: job.id, idempotencyKey: "k1", custoRealCentavos: 1.5 }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      repo.registrarCusto({ jobId: job.id, idempotencyKey: "k1", custoRealCentavos: -2 }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it("estimado no início + real no fim da mesma execução: ambas gravam, repetição é no-op", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "montagem", rev: 1 });
    const chave = chaveIdempotenciaCusto(job);
    await expect(
      repo.registrarCusto({ jobId: job.id, idempotencyKey: chave, custoEstimadoCentavos: 100 }),
    ).resolves.toBe("gravado");
    await expect(
      repo.registrarCusto({ jobId: job.id, idempotencyKey: chave, custoRealCentavos: 80 }),
    ).resolves.toBe("gravado");
    await expect(
      repo.registrarCusto({ jobId: job.id, idempotencyKey: chave, custoRealCentavos: 80 }),
    ).resolves.toBe("no-op");
    const r = await repo.obterJob(job.id);
    expect(r?.custoEstimadoCentavos).toBe(100);
    expect(r?.custoRealCentavos).toBe(80);
  });
});

describe("FilaWorker — retry máx. 2 com backoff (critério 3)", () => {
  it("falha transitória: 1 execução + 2 retries no máx., next_retry_at respeitado, fim 'falho'", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "imagem", rev: 1 });
    const relogio = relógioControlavel();
    const execuções: number[] = [];
    const worker = new FilaWorker(
      repo,
      async ({ job: j }) => {
        execuções.push(j.attempt);
        throw new FalhaTransitoriaError("provider 429");
      },
      {
        workerId: "A",
        agora: relogio.agora,
        pollIntervalMs: 100_000, // loop automático desligado; ticks manuais
        backoffBaseMs: 1000,
        backoffFator: 2,
        leaseDuracaoMs: 60_000,
        heartbeatIntervalMs: 100_000,
      },
    );

    // execução 1 falha → retry 1 marcado p/ agora+1000
    await worker.tick();
    await worker.aguardarExecuções();
    let r = await repo.obterJob(job.id);
    expect(r?.status).toBe("fila");
    expect(r?.nextRetryAt?.getTime()).toBe(relogio.agora().getTime() + 1000);
    // antes da janela: claim proibido
    expect(await repo.claimProximo({ workerId: "B", agora: relogio.agora() })).toBeNull();
    relogio.avançar(999);
    expect(await repo.claimProximo({ workerId: "B", agora: relogio.agora() })).toBeNull();

    // execução 2 falha → retry 2 com backoff 2000
    relogio.avançar(1);
    await worker.tick();
    await worker.aguardarExecuções();
    r = await repo.obterJob(job.id);
    expect(r?.nextRetryAt?.getTime()).toBe(relogio.agora().getTime() + 2000);

    // execução 3 falha → esgotou retries (2) → 'falho'
    relogio.avançar(2000);
    await worker.tick();
    await worker.aguardarExecuções();
    r = await repo.obterJob(job.id);
    expect(r?.status).toBe("falho");
    expect(r?.attempt).toBe(3); // 1 inicial + 2 retries — nunca 4
    expect(execuções).toEqual([1, 2, 3]);
    expect(r?.lockedBy).toBeNull();
    expect(r?.fim).not.toBeNull();
    // logs auditam os motivos
    expect(Array.isArray(r?.logs?.motivosFalha)).toBe(true);
    expect(r?.logs?.motivosFalha).toHaveLength(3);

    // falho é terminal: tick seguinte não muda nada
    await worker.tick();
    await worker.aguardarExecuções();
    expect((await repo.obterJob(job.id))?.status).toBe("falho");
  });

  it("sucesso num retry para a contagem (não recai em 'falho')", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "tts", rev: 1 });
    const relogio = relógioControlavel();
    let n = 0;
    const worker = new FilaWorker(
      repo,
      async () => {
        n += 1;
        if (n < 3) throw new FalhaTransitoriaError(`flaky ${n}`);
      },
      {
        workerId: "A",
        agora: relogio.agora,
        pollIntervalMs: 100_000,
        backoffBaseMs: 10,
        leaseDuracaoMs: 60_000,
        heartbeatIntervalMs: 100_000,
      },
    );
    await worker.tick(); // tentativa 1 → retry
    await worker.aguardarExecuções();
    relogio.avançar(100);
    await worker.tick(); // tentativa 2 → retry
    await worker.aguardarExecuções();
    relogio.avançar(100);
    await worker.tick(); // tentativa 3 → pronto
    await worker.aguardarExecuções();
    const r = await repo.obterJob(job.id);
    expect(r?.status).toBe("pronto");
    expect(r?.attempt).toBe(3);
  });

  it("FalhaPermanenteError vai direto a 'falho' (0 retries)", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "imagem", rev: 1 });
    const relogio = relógioControlavel();
    const execuções: number[] = [];
    const worker = new FilaWorker(
      repo,
      async () => {
        execuções.push(1);
        throw new FalhaPermanenteError("prompt viola regra faceless");
      },
      {
        workerId: "A",
        agora: relogio.agora,
        pollIntervalMs: 100_000,
        leaseDuracaoMs: 60_000,
        heartbeatIntervalMs: 100_000,
      },
    );
    await worker.tick();
    await worker.aguardarExecuções();
    expect(execuções).toHaveLength(1);
    const r = await repo.obterJob(job.id);
    expect(r?.status).toBe("falho");
    expect(r?.attempt).toBe(1);
  });
});

describe("FilaWorker — exclusividade de claim (critério 4)", () => {
  it("claims concorrentes nunca entregam o mesmo job a dois workers", async () => {
    const repo = new MemoriaFilaRepositorio();
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push((await repo.criarJob({ tipo: "imagem", rev: 1 })).id);
    const agora = new Date();

    // corrida: 12 tentativas simultâneas de claim p/ 6 jobs
    const promessas = Array.from({ length: 12 }, (_, i) =>
      repo.claimProximo({ workerId: `W${i % 2}`, agora }),
    );
    const claims = (await Promise.all(promessas)).filter(Boolean) as JobFila[];
    expect(claims).toHaveLength(6); // cada job exatamente uma vez
    const vistos = new Set(claims.map((c) => c.id));
    expect(vistos.size).toBe(6);
    for (const c of claims) expect(c.status).toBe("gerando");
  });

  it("dois workers rodando juntos particionam os jobs sem execução dupla", async () => {
    const repo = new MemoriaFilaRepositorio();
    for (let i = 0; i < 5; i++) await repo.criarJob({ tipo: "render", rev: 1 });

    const rodando = new Map<number, string>(); // jobId -> workerId em execução
    const execuçõesPorJob = new Map<number, number>();
    let sobreposição = 0;

    const factory = (id: string) =>
      new FilaWorker(
        repo,
        async ({ job, workerId }) => {
          if (rodando.has(job.id)) sobreposição += 1;
          rodando.set(job.id, workerId ?? id);
          execuçõesPorJob.set(job.id, (execuçõesPorJob.get(job.id) ?? 0) + 1);
          await sleep(10);
          rodando.delete(job.id);
        },
        { workerId: id, pollIntervalMs: 2, leaseDuracaoMs: 10_000, heartbeatIntervalMs: 100_000 },
      );

    const a = factory("A");
    const b = factory("B");
    await Promise.all([a.start(), b.start()]);
    await sleep(400);
    await Promise.all([a.stop(), b.stop()]);

    expect(sobreposição).toBe(0); // nenhum job executou 2x simultâneo
    const lista = repo.listar();
    expect(lista.every((j) => j.status === "pronto")).toBe(true);
    expect([...execuçõesPorJob.values()].reduce((s, n) => s + n, 0)).toBe(5);
  });

  it("'cancelado' é estado final da fila: nunca claimado", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "imagem", rev: 1 });
    expect(await repo.cancelarJob({ jobId: job.id })).toBe(true);
    expect(await repo.claimProximo({ workerId: "A", agora: new Date() })).toBeNull();
    const worker = new FilaWorker(repo, async () => {
      throw new Error("não deveria executar");
    }, { workerId: "A", pollIntervalMs: 5 });
    await worker.start();
    await sleep(40);
    await worker.stop();
    const r = await repo.obterJob(job.id);
    expect(r?.status).toBe("cancelado");
  });
});

describe("FilaWorker — shutdown gracioso", () => {
  it("stop() aborta execução, devolve o claim e o job volta sem se perder", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "montagem", rev: 2 });
    const worker = new FilaWorker(
      repo,
      ({ signal }) =>
        new Promise<void>((res, rej) => {
          const t = setInterval(() => {
            if (signal.aborted) {
              clearInterval(t);
              rej(new FalhaTransitoriaError("shutdown"));
            }
          }, 2);
        }),
      { workerId: "A", pollIntervalMs: 5, leaseDuracaoMs: 60_000, heartbeatIntervalMs: 100_000 },
    );
    await worker.start();
    await sleep(30); // claima e trava na execução
    const emGerando = await repo.obterJob(job.id);
    expect(emGerando?.status).toBe("gerando");

    await worker.stop({ esperaMs: 1000 });

    const devolvido = await repo.obterJob(job.id);
    expect(devolvido?.status).toBe("fila"); // job não se perdeu
    expect(devolvido?.lockedBy).toBeNull();
    expect(devolvido?.attempt).toBe(0); // devolução não queima tentativa

    // outro worker conclui normalmente
    const workerB = new FilaWorker(repo, async () => {}, {
      workerId: "B",
      pollIntervalMs: 5,
      leaseDuracaoMs: 60_000,
      heartbeatIntervalMs: 100_000,
    });
    await workerB.start();
    await sleep(40);
    await workerB.stop();
    expect((await repo.obterJob(job.id))?.status).toBe("pronto");
    expect((await repo.obterJob(job.id))?.attempt).toBe(1);
  });
});

describe("FilaWorker — contrato do handler", () => {
  it("handler recebe signal, chaveCusto estável e registrarCusto do próprio job", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "verificacao", rev: 4 });
    let recebido: { chave: string; id: number } | null = null;
    const worker = new FilaWorker(
      repo,
      async ({ job: j, chaveCusto, registrarCusto, signal }) => {
        expect(signal.aborted).toBe(false);
        expect(chaveCusto).toBe(`job:${j.id}:rev:4:custo`);
        const res = await registrarCusto({ custoEstimadoCentavos: 3 });
        expect(res).toBe("gravado");
        recebido = { chave: chaveCusto, id: j.id };
      },
      { workerId: "A", pollIntervalMs: 5, leaseDuracaoMs: 60_000, heartbeatIntervalMs: 100_000 },
    );
    await worker.start();
    await sleep(40);
    await worker.stop();
    expect(recebido).toEqual({ chave: `job:${job.id}:rev:4:custo`, id: job.id });
    const r = await repo.obterJob(job.id);
    expect(r?.custoEstimadoCentavos).toBe(3);
    expect(r?.status).toBe("pronto");
  });

  it("erro desconhecido do handler é tratado como transitório (fila nunca trava)", async () => {
    const repo = new MemoriaFilaRepositorio();
    await repo.criarJob({ tipo: "imagem", rev: 1 });
    const relogio = relógioControlavel();
    let chamadas = 0;
    const worker = new FilaWorker(
      repo,
      async () => {
        chamadas += 1;
        throw new Error("boom inesperado");
      },
      {
        workerId: "A",
        agora: relogio.agora,
        pollIntervalMs: 100_000,
        backoffBaseMs: 10,
        leaseDuracaoMs: 60_000,
        heartbeatIntervalMs: 100_000,
      },
    );
    await worker.tick();
    await worker.aguardarExecuções();
    expect((await repo.listar())[0]?.status).toBe("fila"); // re-enchfilado
    relogio.avançar(50);
    await worker.tick();
    await worker.aguardarExecuções();
    relogio.avançar(100);
    await worker.tick();
    await worker.aguardarExecuções();
    expect(chamadas).toBe(3);
    expect((await repo.listar())[0]?.status).toBe("falho");
  });
});
