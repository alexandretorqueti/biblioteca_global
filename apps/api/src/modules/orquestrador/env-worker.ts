/**
 * Flag de environment da liga do worker — fonte ÚNICA compartilhada entre o
 * arranque de boot (`arranque.service.ts`, rede de segurança NFR-03) e o
 * liga-worker sob demanda no enqueue (`geracao.service.ts`).
 *
 * O arquivo existe para quebrar ciclo de import: `arranque.service` importa
 * `geracao.service` (para costurar pipelines no boot). Se a constante morasse
 * só no arranque e a fachada a importasse de volta, o carregamento parcial
 * do ciclo quebraria os `design:paramtypes` do Nest (o controller puxa
 * `geracao.service` antes do arranque). Aqui não há imports — seguro para
 * qualquer ordem de carregamento.
 */

/** Env canônica da liga; qualquer outro valor deixa a esteira desligada. */
export const ENV_ORQUESTRADOR_WORKER_ENABLED = "ORQUESTRADOR_WORKER_ENABLED"

/**
 * Gate exato: somente a string `"true"` liga. Ausente, vazio, `"TRUE"`,
 * `"1"` etc. → no-op (default OFF preserva o consumidor único blue/green —
 * decisão de deploy, não de runtime).
 */
export function ligaWorkerHabilitada(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[ENV_ORQUESTRADOR_WORKER_ENABLED] === "true"
}
