/**
 * Logs com redação — superfície pública do módulo (macro #11, subtarefa 4).
 */
export {
  MARCA_REDACTED,
  RedactingLogger,
  limparSegredosRegistrados,
  redagirTexto,
  redagirValor,
  registrarSegredoConhecido,
} from "./redacao"

// INSERT canônico de `audit_log` (macro #11, subtarefa 6 — extraído de
// `modules/orquestrador/guardrails-worker.ts`; audit_log é append-only).
export {
  SQL_INSERIR_AUDIT_LOG,
  inserirAuditLog,
  type EventoAuditoriaLog,
  type ExecutorAuditSql,
} from "./audit-sql"
