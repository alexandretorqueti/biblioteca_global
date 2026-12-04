/**
 * Wrapper de saída para chamadas HTTP do worker (macro #11 "Fundação",
 * subtarefa 3 — REQ-NF-005 / NFR-04).
 *
 * Contrato (espelha o que o `RateLimitBaseGuard` emite e o que providers
 * como OpenAI/Google enviam):
 * - 429 com `Retry-After` → aguarda EXATAMENTE o tempo do header
 *   (delta-segundos ou HTTP-date), com relógio e sleep injetáveis.
 * - 429 sem `Retry-After` (ou header inválido) → backoff exponencial
 *   `base * fator^n` com TETO; nunca espera 0 (sem busy-loop).
 * - Máximo de tentativas EXTRAS após a primeira (`maxTentativas`); esgotou →
 *   `ProvedorRateLimitError` (falha transitória: o FilaWorker decide o retry
 *   do JOB pela política própria).
 * - `AbortSignal` é respeitado no fetch e no sono: shutdown gracioso do
 *   worker acorda o sleep e aborta sem nova tentativa.
 * - Qualquer status ≠ 429 passa intacto (decisão de adapter é do chamador).
 *
 * Integração com a fila (seq 2) — por que NÃO estoura attempt:
 * `jobs.attempt` é incrementado no CLAIM (uma execução de handler = 1
 * attempt). As tentativas deste wrapper acontecem DENTRO de uma execução:
 * esperas de 429 nunca re-enfileiram o job e nunca chamam registrarCusto —
 * o custo continua escrito uma única vez pela chave estável `job+rev`
 * (`chaveIdempotenciaCusto`), então retomada após crash não duplica custo.
 *
 * NÃO faz parte: adapters específicos de LLM/imagem/vídeo/TTS (fora da
 * subtarefa) — este é o utilitário base que eles usarão.
 */

/** Header ausente/inválido → null; válido → ms não-negativos a esperar. */
export function parseRetryAfterMs(
  valor: string | null | undefined,
  agoraMs: number,
): number | null {
  if (valor == null) return null;
  const bruto = String(valor).trim();
  if (!bruto) return null;
  // delta-segundos (int ou float; negativo é inválido)
  if (/^-?\d+(\.\d+)?$/.test(bruto)) {
    const segundos = Number(bruto);
    if (!Number.isFinite(segundos) || segundos < 0) return null;
    return Math.round(segundos * 1000);
  }
  // HTTP-date (IMF-fixdate; Date.parse aceita)
  const dataMs = Date.parse(bruto);
  if (Number.isNaN(dataMs)) return null;
  return Math.max(dataMs - agoraMs, 0);
}

/** Backoff exponencial com teto: tentativa 0 → base, 1 → base*fator, ... */
export function backoffExponencialMs(
  tentativa: number,
  baseMs: number,
  fator: number,
  tetoMs: number,
): number {
  const n = Math.max(tentativa, 0);
  const bruto = baseMs * fator ** n;
  return Math.min(Math.max(Math.round(bruto), 1), Math.max(tetoMs, 1));
}

/** Esgotadas as tentativas internas ainda em 429. Falha transitória. */
export class ProvedorRateLimitError extends Error {
  readonly status = 429;
  /** Tentativas de fetch efetuadas (primeira + retries internos). */
  readonly tentativasTotais: number;
  /** Último Retry-After parseado (ms), se havia header. */
  readonly ultimoRetryAfterMs: number | null;
  /** Última resposta 429 do provider (corpo ainda não consumido). */
  readonly resposta: Response | undefined;

  constructor(
    message: string,
    args: {
      tentativasTotais: number;
      ultimoRetryAfterMs: number | null;
      resposta?: Response;
      cause?: unknown;
    },
  ) {
    super(message, args.cause !== undefined ? { cause: args.cause } : undefined);
    this.name = "ProvedorRateLimitError";
    this.tentativasTotais = args.tentativasTotais;
    this.ultimoRetryAfterMs = args.ultimoRetryAfterMs;
    this.resposta = args.resposta;
  }
}

export function erroAborto(): Error & { name: "AbortError" } {
  const erro = new Error("Operação abortada durante espera de Retry-After");
  erro.name = "AbortError";
  return erro as Error & { name: "AbortError" };
}

/**
 * Sono interrompível: resolve após `ms`, rejeita com AbortError se o signal
 * abortar antes (sem timer pendente). Timer `unref` — nunca segura o loop.
 */
export function dormirAbortavel(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(erroAborto());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(erroAborto());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Defaults do wrapper lidos de env (documentados em .env.example). */
export interface PadroesRetryAfterEnv {
  maxTentativas: number;
  backoffBaseMs: number;
  backoffFator: number;
  backoffTetoMs: number;
}

export function padroesRetryAfterDoEnv(
  env: Record<string, string | undefined> = process.env,
): PadroesRetryAfterEnv {
  const num = (valor: string | undefined, padrao: number, min: number) => {
    const n = Number(valor);
    return Number.isFinite(n) && n >= min ? n : padrao;
  };
  return {
    maxTentativas: num(env.HTTP_RETRY_429_MAX_TENTATIVAS, 3, 0),
    backoffBaseMs: num(env.HTTP_RETRY_429_BACKOFF_BASE_MS, 1_000, 1),
    backoffFator: num(env.HTTP_RETRY_429_BACKOFF_FATOR, 2, 1),
    backoffTetoMs: num(env.HTTP_RETRY_429_BACKOFF_TETO_MS, 30_000, 1),
  };
}

export interface FetchComRetryAfterOps extends RequestInit {
  /** Implementação de fetch (testes injetam mock; default globalThis.fetch). */
  fetchImpl?: typeof fetch;
  /** Retry EXTRAS após a 1ª tentativa. Default: env ou 3. */
  maxTentativas?: number;
  backoffBaseMs?: number;
  backoffFator?: number;
  backoffTetoMs?: number;
  /** Relógio ms injetável (testes). Default Date.now. */
  agoraMs?: () => number;
  /** Sono injetável (testes controlam o tempo). Default dormirAbortavel. */
  dormir?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Observabilidade opcional de cada espera interna. */
  onRetry?: (info: {
    tentativa: number; // 1-based: qual retry interno está sendo esperado
    esperaMs: number;
    origem: "retry-after" | "backoff";
  }) => void;
}

/** Entrada do fetch nativo sem assumir lib DOM (`Parameters<typeof fetch>`). */
export type EntradaFetch = Parameters<typeof fetch>[0];

/**
 * `fetch` com política de 429/Retry-After. Retorna a resposta quando ela não
 * é mais um 429 (inclusive 429? não: 429 final vira `ProvedorRateLimitError`).
 */
export async function fetchComRetryAfter(
  input: EntradaFetch,
  ops: FetchComRetryAfterOps = {},
): Promise<Response> {
  const {
    fetchImpl,
    maxTentativas,
    backoffBaseMs,
    backoffFator,
    backoffTetoMs,
    agoraMs,
    dormir,
    onRetry,
    ...init
  } = ops;

  const fn = fetchImpl ?? globalThis.fetch;
  if (typeof fn !== "function") {
    throw new Error("fetchComRetryAfter: fetch indisponível neste ambiente");
  }
  const padrao = padroesRetryAfterDoEnv();
  const limiteExtras = Math.max(
    Math.round(maxTentativas ?? padrao.maxTentativas),
    0,
  );
  const baseMs = backoffBaseMs ?? padrao.backoffBaseMs;
  const fator = backoffFator ?? padrao.backoffFator;
  const tetoMs = backoffTetoMs ?? padrao.backoffTetoMs;
  const agora = agoraMs ?? (() => Date.now());
  const esperar = dormir ?? ((ms: number, signal?: AbortSignal) => dormirAbortavel(ms, signal));
  const signal = init.signal ?? undefined;

  let ultimoRetryAfterMs: number | null = null;
  let ultimaResposta: Response | undefined;

  for (let tentativa = 0; tentativa <= limiteExtras; tentativa += 1) {
    if (signal?.aborted) throw erroAborto();

    const resposta = await fn(input, init);
    if (resposta.status !== 429) return resposta;
    ultimaResposta = resposta;
    ultimoRetryAfterMs = parseRetryAfterMs(
      resposta.headers?.get?.("retry-after") ?? null,
      agora(),
    );

    if (tentativa === limiteExtras) break; // sem espera após a última

    const origem: "retry-after" | "backoff" =
      ultimoRetryAfterMs != null ? "retry-after" : "backoff";
    // Retry-After manda esperar exatamente N; ausente/inválido → exponencial
    // com teto (>= 1ms, nunca loop quente).
    const esperaMs =
      ultimoRetryAfterMs != null
        ? ultimoRetryAfterMs
        : backoffExponencialMs(tentativa, baseMs, fator, tetoMs);

    onRetry?.({ tentativa: tentativa + 1, esperaMs, origem });
    if (esperaMs > 0) await esperar(esperaMs, signal);
  }

  const totalTentativas = limiteExtras + 1;
  throw new ProvedorRateLimitError(
    `Provider respondeu 429 em ${totalTentativas} tentativas ` +
      `(Retry-After: ${
        ultimoRetryAfterMs == null ? "ausente" : `${ultimoRetryAfterMs}ms`
      })`,
    {
      tentativasTotais: totalTentativas,
      ultimoRetryAfterMs,
      resposta: ultimaResposta,
    },
  );
}
