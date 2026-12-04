/**
 * Fundação — fila resiliente de jobs (macro #11, subtarefa 2).
 *
 * Consumo previsto (orquestrador de geração, M1):
 * ```ts
 * const repo = new MySqlFilaRepositorio(poolDoProjeto); // tabela `jobs`
 * const worker = new FilaWorker(repo, async ({ job, registrarCusto }) => {
 *   await registrarCusto({ custoEstimadoCentavos: 40 });
 *   // ... adapters de provider (fora deste módulo) ...
 *   await registrarCusto({ custoRealCentavos: 37 });
 * }, { pollIntervalMs: 500 });
 * await worker.start();
 * // SIGTERM/SIGINT do processo:
 * await worker.stop();
 * ```
 */
export * from "./tipos";
export { FilaWorker, chaveIdempotenciaCusto } from "./fila-worker";
export type {
  FilaWorkerHandler,
  FilaWorkerHandlerArgs,
  FilaWorkerOptions,
  FilaWorkerEvento,
} from "./fila-worker";
export { MySqlFilaRepositorio } from "./fila-mysql";
export { MemoriaFilaRepositorio } from "./fila-memoria";
