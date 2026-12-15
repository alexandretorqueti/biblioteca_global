/** Erros de banco mapeados para HTTP. */

export function ehErroDuplicado(erro: unknown): boolean {
  const info = erro as { code?: string; cause?: { code?: string } }
  return (
    info.code === "ER_DUP_ENTRY" || info.cause?.code === "ER_DUP_ENTRY"
  )
}

/** Database do projeto ainda não provisionado. */
export function ehErroDatabaseAusente(erro: unknown): boolean {
  const info = erro as { code?: string; cause?: { code?: string } }
  return (
    info.code === "ER_BAD_DB_ERROR" ||
    info.cause?.code === "ER_BAD_DB_ERROR"
  )
}

/**
 * Schema/database do projeto não provisionado — inclui banco ausente
 * (ER_BAD_DB_ERROR 1049) e tabela ausente no banco do projeto
 * (ER_NO_SUCH_TABLE 1146, ex.: `projeto_X.jobs` antes da migration do
 * provisionamento). Cobre `code` e `cause.code` (mysql2 aninha o driver
 * error em `cause`). Distinto de `ehErroDatabaseAusente` de propósito:
 * os consumers HTTP mapeiam só database ausente para 404.
 */
export function ehErroSchemaAusente(erro: unknown): boolean {
  if (erro == null || typeof erro !== "object") return false
  const info = erro as { code?: string; cause?: { code?: string } }
  const codes = new Set(
    [info.code, info.cause?.code].filter((c): c is string => typeof c === "string"),
  )
  return codes.has("ER_BAD_DB_ERROR") || codes.has("ER_NO_SUCH_TABLE")
}
