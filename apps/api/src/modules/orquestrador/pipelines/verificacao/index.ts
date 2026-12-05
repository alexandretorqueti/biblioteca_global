/**
 * Barrel do módulo `verificacao/` (subtarefa 7 — gate §7/§11 de `pronta`).
 */
export * from "./contratos"
export * from "./medicoes"
export * from "./itens"
export {
  STATUS_IMUTAVEIS,
  podeMarcarPronta,
  marcarProntaValidada,
  type GuardaProntaDeps,
  type GuardaProntaOpcoes,
  type GateProntaResultado,
} from "./guarda"
export {
  PipelineVerificacao,
  comandosVerificacao,
  type PipelineVerificacaoDeps,
} from "./pipeline-verificacao"
