/**
 * Rate-limit base da infra — fila de entrada (guard 429/Retry-After) e
 * utilitário de saída (wrapper fetch com Retry-After/backoff) vivem juntos
 * sob `common/` porque formam um único contrato: "429 com Retry-After em
 * segundos" é o que este guard EMITE e o que `common/http` CONSUME ao
 * respeitar o header de um provider.
 *
 * (macro #11 "Fundação: fila persistente, storage S3 e cofre cifrado",
 * subtarefa 3; REQ-NF-005.)
 */
export { ContadorRateLimit } from "./contador-rate-limit";
export type { DecisaoRateLimit } from "./contador-rate-limit";
export {
  RateLimitBaseGuard,
  caminhoTemPrefixo,
  chaveRateLimitDaReq,
  ipDaReq,
} from "./rate-limit.guard";
export { RateLimitModule } from "./rate-limit.module";
