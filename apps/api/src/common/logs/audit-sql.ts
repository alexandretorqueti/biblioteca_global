/**
 * Helper canônico de INSERT em `audit_log` (extraído de
 * `modules/orquestrador/guardrails-worker.ts` — macro #11, subtarefa 6).
 *
 * `audit_log` é SOMENTE LEITURA (REQ-D-014/REQ-NF-006): este módulo expõe
 * APENAS a escrita de nova linha (INSERT). Não existe — e nunca deve existir
 * — UPDATE ou DELETE de trilha de auditoria aqui; correção de registro é
 * sempre uma NOVA linha. Os `insertable/editable: false` do config.ts e o
 * veto do escopo CRUD são a barreira para o CRUD genérico; para as telas
 * custom (aprovação, guard-rails) a barreira é este helper ser o único
 * caminho de escrita.
 */

/** Superfície SQL mínima (estrutural — `ExecutorSql` do cofre é compatível). */
export interface ExecutorAuditSql {
  execute(
    sql: string,
    params?: readonly unknown[],
  ): Promise<[unknown[], unknown]>
}

/** Linha de auditoria (mesma projeção usada por guardrails/orquestrador). */
export interface EventoAuditoriaLog {
  ator: string
  acao: string
  entidade: string
  entidadeId: number
  payload?: Record<string, unknown>
}

/** SQL único do INSERT — extraído literalmente de `guardrails-worker.ts`. */
export const SQL_INSERIR_AUDIT_LOG = `
  INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
  VALUES (?, ?, ?, ?, ?)`

/**
 * INSERT parametrizado de um evento de auditoria. `em` fica a cargo do
 * defaultNow da coluna (schema); `payload` sem valor vira `{}` — nunca NULL,
 * para o log permanecer consultável por JSON sem ramos especiais.
 */
export async function inserirAuditLog(
  executor: ExecutorAuditSql,
  evento: EventoAuditoriaLog,
): Promise<void> {
  await executor.execute(SQL_INSERIR_AUDIT_LOG, [
    evento.ator,
    evento.acao,
    evento.entidade,
    evento.entidadeId,
    JSON.stringify(evento.payload ?? {}),
  ])
}
