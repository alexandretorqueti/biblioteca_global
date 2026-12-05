// @vitest-environment node
/**
 * Integração subtarefa 3 × fila (seq 2) — critérios de aceite:
 *
 * 1. Esperas de 429 acontecem DENTRO de uma execução de handler: não criam
 *    evento de retry da fila nem consomem `job.attempt` (attempt incrementa
 *    no claim, uma execução = um attempt).
 * 2. O wrapper nunca toca `registrarCusto`: o custo segue a chave estável
 *    `job+rev` (seq 2), então mesmo com retry de fila após esgotar as
 *    tentativas internas o custo NÃO é contabilizado duplicado na retomada.
 * 3. Esgotadas as tentativas internas, o erro propaga como falha
 *    transitória e a política da fila (maxAttempts/next_retry_at) decide.
 *
 * Tempo 100% virtual: worker, wrapper e provider compartilham o relógio.
 */
import { describe, expect, it } from "vitest";
import {
  FilaWorker,
  MemoriaFilaRepositorio,
  type FilaWorkerEvento,
} from "../../fila/index";
import { fetchComRetryAfter, ProvedorRateLimitError } from "../retry-after";

function ambiente(args: {
  // respostas do provider em ordem; a última se repete quando a fila acaba
  respostas: Array<{ status: number; retryAfter?: string }>;
}) {
  let t = 1_700_000_000_000;
  let chamadas = 0;
  const esperas: number[] = [];
  const fetchImpl = (async () => {
    const r = args.respostas[Math.min(chamadas, args.respostas.length - 1)]!;
    chamadas += 1;
    return new Response(
      JSON.stringify({ ok: r.status === 200 }),
      r.status === 429
        ? { status: 429, headers: r.retryAfter ? { "Retry-After": r.retryAfter } : undefined }
        : { status: r.status },
    );
  }) as unknown as typeof fetch;
  const dormir = async (ms: number) => {
    esperas.push(ms);
    t += ms;
  };
  return {
    fetchImpl,
    dormir,
    chamadas: () => chamadas,
    esperas,
    agora: () => new Date(t),
    agoraMs: () => t,
    avançar: (ms: number) => {
      t += ms;
    },
  };
}

describe("FilaWorker × fetchComRetryAfter", () => {
  it("429 absorvido dentro da execução: job conclui com attempt=1, custo gravado 1x, sem evento retry", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "imagem", rev: 1, maxAttempts: 0 });
    const amb = ambiente({
      respostas: [
        { status: 429, retryAfter: "2" },
        { status: 429, retryAfter: "3" },
        { status: 200 },
      ],
    });
    const eventos: FilaWorkerEvento[] = [];
    const resultadosCusto: string[] = [];

    const worker = new FilaWorker(
      repo,
      async ({ signal, registrarCusto }) => {
        const res = await fetchComRetryAfter("https://provedor.test/gerar", {
          fetchImpl: amb.fetchImpl,
          dormir: amb.dormir,
          agoraMs: amb.agoraMs,
          signal,
          maxTentativas: 4,
        });
        expect(res.status).toBe(200);
        resultadosCusto.push(
          await registrarCusto({ custoRealCentavos: 37 }),
        );
      },
      { agora: amb.agora, onEvento: (e) => eventos.push(e) },
    );

    await worker.tick();
    await worker.aguardarExecuções();

    const final = await repo.obterJob(job.id);
    // maxAttempts=0: se o wrapper NÃO absorvesse o 429, a primeira execução
    // já teria ido a 'falho'. Com absorção, conclui na execução 1.
    expect(final?.status).toBe("pronto");
    expect(final?.attempt).toBe(1); // esperas de 429 não queimaram attempts
    expect(final?.custoRealCentavos).toBe(37);
    expect(resultadosCusto).toEqual(["gravado"]);
    expect(amb.chamadas()).toBe(3); // 1 + 2 retries internos do wrapper
    expect(amb.esperas).toEqual([2000, 3000]); // exatamente o header, em ordem
    expect(eventos.map((e) => e.tipo)).toEqual(["claim", "concluido"]);
  });

  it("429 persistente: wrapper esgota → fila aplica retry próprio; custo não duplica na retomada", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "video", rev: 2, maxAttempts: 1 });
    // execuções 1..N: sempre 429 até a 4ª chamada de rede (execução 1 consome
    // 1+2 internas e falha; execução 2, disparada pela fila, pega 200)
    const amb = ambiente({
      respostas: [
        { status: 429, retryAfter: "1" },
        { status: 429, retryAfter: "1" },
        { status: 429, retryAfter: "1" },
        { status: 200 },
      ],
    });
    const eventos: FilaWorkerEvento[] = [];
    const resultadosCusto: string[] = [];
    let execucoes = 0;

    const worker = new FilaWorker(
      repo,
      async ({ signal, chaveCusto, registrarCusto }) => {
        execucoes += 1;
        // estimado no início de cada execução (retry interno OU retomada da
        // fila reenviam a MESMA chave → no-op, custo nunca duplica)
        resultadosCusto.push(
          await registrarCusto({ custoEstimadoCentavos: 40 }),
        );
        let falhaWrapper: unknown;
        try {
          const res = await fetchComRetryAfter("https://provedor.test/render", {
            fetchImpl: amb.fetchImpl,
            dormir: amb.dormir,
            agoraMs: amb.agoraMs,
            signal,
            maxTentativas: 2,
          });
          if (res.status !== 200) {
            throw new Error(`provider devolveu ${res.status}`);
          }
        } catch (erro) {
          if (erro instanceof ProvedorRateLimitError) {
            // propaga como transitória: a política da fila decide o retry do
            // JOB (attempt no claim), independente das tentativas internas.
            falhaWrapper = erro;
          } else {
            throw erro;
          }
        }
        if (falhaWrapper) throw falhaWrapper;
        resultadosCusto.push(await registrarCusto({ custoRealCentavos: 90 }));
        void chaveCusto;
      },
      {
        agora: amb.agora,
        backoffBaseMs: 5_000,
        onEvento: (e) => eventos.push(e),
      },
    );

    // execução 1: wrapper exaure → fila remarca retry (attempt fica 1)
    await worker.tick();
    await worker.aguardarExecuções();
    let after1 = await repo.obterJob(job.id);
    expect(after1?.status).toBe("fila");
    expect(after1?.attempt).toBe(1);
    expect(after1?.nextRetryAt).not.toBeNull();
    expect(amb.chamadas()).toBe(3); // só internas do wrapper, 1 execução
    // claim exige next_retry_at <= agora: avança o relógio virtual
    amb.avançar(10_000);

    // execução 2 (retry da fila): provider saudável → conclui
    await worker.tick();
    await worker.aguardarExecuções();

    const final = await repo.obterJob(job.id);
    expect(final?.status).toBe("pronto");
    expect(final?.attempt).toBe(2); // 1 por execução — não estourou
    expect(execucoes).toBe(2);
    // custos: exec1 estimado=gravado; exec2 estimado=no-op (mesma chave
    // job+rev), real=gravado. Nenhum valor duplicado:
    expect(resultadosCusto).toEqual(["gravado", "no-op", "gravado"]);
    expect(final?.custoEstimadoCentavos).toBe(40);
    expect(final?.custoRealCentavos).toBe(90);
    const tipos = eventos.map((e) => e.tipo);
    expect(tipos.filter((t) => t === "retry")).toHaveLength(1); // fila: 1 retry
    expect(tipos.filter((t) => t === "concluido")).toHaveLength(1);
  });

  it("esgotou maxAttempts da fila → 'falho' (wrapper não fura a política)", async () => {
    const repo = new MemoriaFilaRepositorio();
    const job = await repo.criarJob({ tipo: "tts", rev: 1, maxAttempts: 1 });
    const amb = ambiente({ respostas: [{ status: 429, retryAfter: "1" }] });
    const eventos: FilaWorkerEvento[] = [];
    const worker = new FilaWorker(
      repo,
      async ({ signal }) => {
        await fetchComRetryAfter("https://provedor.test/voz", {
          fetchImpl: amb.fetchImpl,
          dormir: amb.dormir,
          agoraMs: amb.agoraMs,
          signal,
          maxTentativas: 1,
        });
      },
      { agora: amb.agora, backoffBaseMs: 1_000, onEvento: (e) => eventos.push(e) },
    );

    await worker.tick();
    await worker.aguardarExecuções(); // execução 1 → retry da fila
    amb.avançar(5_000);
    await worker.tick();
    await worker.aguardarExecuções(); // execução 2 → esgotou maxAttempts

    const final = await repo.obterJob(job.id);
    expect(final?.status).toBe("falho");
    expect(final?.attempt).toBe(2); // 1 primeira + 1 retry = política da fila
    // 2 execuções × 2 chamadas internas = 4 de rede, sem estourar attempts
    expect(amb.chamadas()).toBe(4);
    expect(eventos.map((e) => e.tipo)).toEqual([
      "claim",
      "retry",
      "claim",
      "falho",
    ]);
  });
});
