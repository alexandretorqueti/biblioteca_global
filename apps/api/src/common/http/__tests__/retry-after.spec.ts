// @vitest-environment node
/**
 * Aceites da subtarefa 3 (macro "Fundação") — wrapper de saída do worker
 * (REQ-NF-005):
 *
 * 1. "mock do provider respondendo 429 com Retry-After=N → cliente realinha
 *    nova tentativa SOMENTE após N (tempo controlado em teste)".
 * 2. "respeita máx. de tentativas".
 * 3. "Retry-After ausente → backoff exponencial com teto, sem loop quente".
 * 4. HTTP-date no Retry-After é parseado; sinal de abort interrompe a espera
 *    sem nova tentativa; status ≠ 429 passa intacto.
 *
 * Relógio e sono 100% virtuais: nada aqui espera wall clock.
 */
import { describe, expect, it } from "vitest";
import {
  ProvedorRateLimitError,
  backoffExponencialMs,
  dormirAbortavel,
  fetchComRetryAfter,
  padroesRetryAfterDoEnv,
  parseRetryAfterMs,
} from "../retry-after";

/** Relógio virtual + fetch mock que drena uma fila de respostas. */
function cenario(args: {
  respostas: Array<number | Response>;
  agoraInicio?: number;
}) {
  let t = args.agoraInicio ?? 1_700_000_000_000;
  const chamadas: { msDaOrigem: number }[] = [];
  const esperas: number[] = [];
  let i = 0;
  const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    chamadas.push({ msDaOrigem: t });
    if (init?.signal?.aborted) {
      const erro = new Error("aborted");
      erro.name = "AbortError";
      throw erro;
    }
    const proxima = args.respostas[Math.min(i, args.respostas.length - 1)];
    i += 1;
    return proxima instanceof Response
      ? proxima
      : new Response(null, { status: proxima });
  }) as unknown as typeof fetch;
  const dormir = async (ms: number) => {
    esperas.push(ms);
    t += ms;
  };
  return {
    fetchImpl,
    dormir,
    agoraMs: () => t,
    chamadas,
    esperas,
  };
}

const resp429 = (headers?: Record<string, string>) =>
  new Response(null, { status: 429, headers });
const resp200 = () => new Response("{}", { status: 200 });

describe("parseRetryAfterMs", () => {
  const agora = 1_700_000_000_000;

  it("delta-segundos (inteiro e float) → ms", () => {
    expect(parseRetryAfterMs("3", agora)).toBe(3000);
    expect(parseRetryAfterMs(" 12 ", agora)).toBe(12000);
    expect(parseRetryAfterMs("0.5", agora)).toBe(500);
    expect(parseRetryAfterMs("0", agora)).toBe(0);
  });

  it("HTTP-date → delta até o instante (min 0)", () => {
    const alvo = Math.floor(agora / 1000) * 1000 + 8000; // alinhado ao segundo
    expect(parseRetryAfterMs(new Date(alvo).toUTCString(), agora)).toBe(
      alvo - agora,
    );
    // data no passado → 0 (tentar imediatamente, nunca negativo)
    expect(
      parseRetryAfterMs(new Date(agora - 60_000).toUTCString(), agora),
    ).toBe(0);
  });

  it("ausente/inválido/negativo → null", () => {
    expect(parseRetryAfterMs(null, agora)).toBeNull();
    expect(parseRetryAfterMs(undefined, agora)).toBeNull();
    expect(parseRetryAfterMs("", agora)).toBeNull();
    expect(parseRetryAfterMs("-2", agora)).toBeNull();
    expect(parseRetryAfterMs("banana", agora)).toBeNull();
  });
});

describe("backoffExponencialMs — teto, sem loop quente", () => {
  it("base*fator^n limitado pelo teto; sempre >= 1ms", () => {
    expect(backoffExponencialMs(0, 1000, 2, 30_000)).toBe(1000);
    expect(backoffExponencialMs(1, 1000, 2, 30_000)).toBe(2000);
    expect(backoffExponencialMs(2, 1000, 2, 30_000)).toBe(4000);
    expect(backoffExponencialMs(10, 1000, 2, 30_000)).toBe(30_000); // teto
    expect(backoffExponencialMs(5, 0.2, 2, 1000)).toBeGreaterThanOrEqual(1);
  });
});

describe("fetchComRetryAfter — 429 com Retry-After", () => {
  it("Retry-After=N (delta-segundos): nova tentativa SOMENTE após N ms", async () => {
    const c = cenario({ respostas: [resp429({ "Retry-After": "2" }), resp200()] });
    const inicio = c.agoraMs();
    const res = await fetchComRetryAfter("https://provedor.test/gen", {
      fetchImpl: c.fetchImpl,
      dormir: c.dormir,
      agoraMs: c.agoraMs,
      maxTentativas: 3,
    });
    expect(res.status).toBe(200);
    expect(c.chamadas.length).toBe(2);
    expect(c.esperas).toEqual([2000]);
    // A 2ª chamada saiu exatamente 2000ms depois da 1ª (tempo virtual).
    expect(c.chamadas[1]!.msDaOrigem - c.chamadas[0]!.msDaOrigem).toBe(2000);
    expect(c.agoraMs() - inicio).toBe(2000);
  });

  it("Retry-After em HTTP-date: espera o delta até o instante do header", async () => {
    const t0 = 1_700_000_000_000; // alinhado ao segundo
    const alvo = t0 + 4000;
    const c = cenario({
      respostas: [resp429({ "Retry-After": new Date(alvo).toUTCString() }), resp200()],
      agoraInicio: t0,
    });
    const res = await fetchComRetryAfter("https://x.test", {
      fetchImpl: c.fetchImpl,
      dormir: c.dormir,
      agoraMs: c.agoraMs,
    });
    expect(res.status).toBe(200);
    expect(c.esperas).toEqual([4000]);
    expect(c.chamadas[1]!.msDaOrigem).toBe(alvo);
  });

  it("Retry-After=0 obedece o provider: retry imediato, sem espera registrada", async () => {
    const c = cenario({ respostas: [resp429({ "Retry-After": "0" }), resp200()] });
    const res = await fetchComRetryAfter("https://x.test", {
      fetchImpl: c.fetchImpl,
      dormir: c.dormir,
      agoraMs: c.agoraMs,
    });
    expect(res.status).toBe(200);
    expect(c.chamadas.length).toBe(2);
    expect(c.esperas).toEqual([]);
  });

  it("respeita máx. de tentativas: exaure e lança ProvedorRateLimitError", async () => {
    const c = cenario({ respostas: [resp429({ "Retry-After": "1" })] });
    const erro = await fetchComRetryAfter("https://x.test", {
      fetchImpl: c.fetchImpl,
      dormir: c.dormir,
      agoraMs: c.agoraMs,
      maxTentativas: 2,
    }).catch((e) => e);
    expect(erro).toBeInstanceOf(ProvedorRateLimitError);
    expect((erro as ProvedorRateLimitError).tentativasTotais).toBe(3);
    expect((erro as ProvedorRateLimitError).ultimoRetryAfterMs).toBe(1000);
    // 1 primeira + 2 extras = 3 chamadas de rede, 2 esperas — nunca mais.
    expect(c.chamadas.length).toBe(3);
    expect(c.esperas).toEqual([1000, 1000]);
  });
});

describe("fetchComRetryAfter — sem Retry-After: exponencial com teto", () => {
  it("esperas crescem base*fator^n e param no teto; nunca 0 (sem busy-loop)", async () => {
    const c = cenario({ respostas: [resp429(), resp429(), resp429(), resp200()] });
    const res = await fetchComRetryAfter("https://x.test", {
      fetchImpl: c.fetchImpl,
      dormir: c.dormir,
      agoraMs: c.agoraMs,
      maxTentativas: 5,
      backoffBaseMs: 1000,
      backoffFator: 2,
      backoffTetoMs: 2500,
    });
    expect(res.status).toBe(200);
    expect(c.esperas).toEqual([1000, 2000, 2500]); // teto aplicado
    expect(c.esperas.every((e) => e >= 1)).toBe(true);
    expect(c.chamadas.length).toBe(4);
  });

  it("Retry-After inválido (lixo) cai no backoff, não em espera nula", async () => {
    const c = cenario({ respostas: [resp429({ "Retry-After": "banana" }), resp200()] });
    await fetchComRetryAfter("https://x.test", {
      fetchImpl: c.fetchImpl,
      dormir: c.dormir,
      agoraMs: c.agoraMs,
      backoffBaseMs: 1000,
    });
    expect(c.esperas).toEqual([1000]);
  });
});

describe("fetchComRetryAfter — transparência e abort", () => {
  it("status != 429 passa intacto, sem retry", async () => {
    for (const status of [200, 201, 400, 401, 404, 500, 503]) {
      const c = cenario({ respostas: [new Response("corpo", { status })] });
      const res = await fetchComRetryAfter("https://x.test", {
        fetchImpl: c.fetchImpl,
        dormir: c.dormir,
        agoraMs: c.agoraMs,
      });
      expect(res.status).toBe(status);
      expect(c.chamadas.length).toBe(1);
      expect(c.esperas).toEqual([]);
    }
  });

  it("AbortSignal aborta a espera no ato: nenhuma chamada extra", async () => {
    const control = new AbortController();
    let chamadas = 0;
    const fetchImpl = (async () => {
      chamadas += 1;
      return new Response(null, {
        status: 429,
        headers: { "Retry-After": "3600" },
      });
    }) as unknown as typeof fetch;

    const p = fetchComRetryAfter("https://x.test", {
      fetchImpl,
      signal: control.signal,
      maxTentativas: 5,
      // sono real e interrompível aqui: prova o contrato de abort.
    });
    // aguarda o fetch (1 chamada) e aborta durante o sono de 3600s.
    await new Promise((r) => setTimeout(r, 20));
    control.abort();
    const erro = await p.catch((e) => e);
    expect(chamadas).toBe(1);
    expect((erro as Error).name).toBe("AbortError");
  });

  it("signal já abortado não dispara fetch nenhum", async () => {
    const control = new AbortController();
    control.abort();
    let chamadas = 0;
    await expect(
      fetchComRetryAfter("https://x.test", {
        fetchImpl: (async () => {
          chamadas += 1;
          return resp200();
        }) as unknown as typeof fetch,
        signal: control.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(chamadas).toBe(0);
  });

  it("dormirAbortavel acorda imediatamente com signal pré-abortado", async () => {
    const control = new AbortController();
    control.abort();
    await expect(dormirAbortavel(60_000, control.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});

describe("padroesRetryAfterDoEnv", () => {
  it("default sem env", () => {
    expect(padroesRetryAfterDoEnv({})).toEqual({
      maxTentativas: 3,
      backoffBaseMs: 1000,
      backoffFator: 2,
      backoffTetoMs: 30_000,
    });
  });

  it("ler HTTP_RETRY_429_* e ignora valores inválidos", () => {
    expect(
      padroesRetryAfterDoEnv({
        HTTP_RETRY_429_MAX_TENTATIVAS: "5",
        HTTP_RETRY_429_BACKOFF_TETO_MS: "7000",
        HTTP_RETRY_429_BACKOFF_FATOR: "abc",
      }),
    ).toEqual({
      maxTentativas: 5,
      backoffBaseMs: 1000,
      backoffFator: 2,
      backoffTetoMs: 7000,
    });
  });
});
