/**
 * Utilitários HTTP de saída do worker (macro #11, subtarefa 3).
 *
 * Uso no handler da fila (seq 2):
 * ```ts
 * const res = await fetchComRetryAfter("https://provider/gen", {
 *   method: "POST",
 *   body: JSON.stringify(payload),
 *   signal,            // AbortSignal do FilaWorker — shutdown acorda o sleep
 *   maxTentativas: 3,  // retries INTERNOS: não consomem job.attempt
 * });
 * ```
 */
export * from "./retry-after";
