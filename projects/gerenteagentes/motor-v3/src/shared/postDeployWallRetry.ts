// Subtarefa 3 da tarefa hardening verificacao-pos-deploy ("parede física não é
// morte — esperar sessão ativa e evoluindo"): R3 — retry por parede física deve
// REAPROVEITAR a sessão existente quando a sonda constatar alive/done; sessão
// nova apenas com prova de morte (dead) ou indisponibilidade não-classificável
// (unknown), sempre com trilha auditada da evidência.

import { BUDGET_SIGNATURES } from './failureSignature.js'


/**
 * Assinatura de parede física aceita no `verdict_json` para o retry R3.
 *
 * Cobre as três paredes físicas de run (`context_compaction`, `output_limit`,
 * `run_timeout`) MAIS a exaustão nomeada pós-deploy ('postdeploy_wall_exhausted'),
 * persistida pelo PostDeployVerifier com marcador `{ wall: true, signature }`
 * (mesma forma dos retries técnicos dentro de maxRetries). A decisão usa
 * SEMPRE este conjunto — nunca qualquer veredito genérico do modelo.
 */
export const POSTDEPLOY_WALL_RETRY_SIGNATURES: ReadonlySet<string> = new Set<string>([
  ...BUDGET_SIGNATURES,
  'postdeploy_wall_exhausted',
])

/**
 * SQL puro (fragmento WHERE) — MESMA regra do predicado JS `parseWallVerdictSignature`,
 * expressa em banco para as varreduras filtrarem o limbo R5: `status='pending'` +
 * `verdict_json` JSON VÁLIDO cujo `$.signature` pertence ao conjunto de parede física.
 * `JSON_VALID` é obrigatório: `verdict_json` é LONGTEXT (pode carregar texto não-JSON)
 * e um JSON_EXTRACT cru sobre valor inválido ABORTA a varredura inteira (a mesma
 * tolerância do parser runtime, que devolve null sem JSON válido). Comparação
 * case-insensitive normalizada (LOWER(TRIM(...))), idêntica ao parser. A lista de
 * assinaturas é DERIVADA de `POSTDEPLOY_WALL_RETRY_SIGNATURES` — fonte única; se o
 * conjunto crescer, o SQL cresce junto (padrão da classe "quem conta e quem usa").
 */
export const WALL_LIMBO_PENDING_WHERE_SQL = `(pv.status = 'pending' AND pv.verdict_json IS NOT NULL AND JSON_VALID(pv.verdict_json) AND LOWER(TRIM(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(pv.verdict_json, '$.signature')), ''))) IN (${[
  ...POSTDEPLOY_WALL_RETRY_SIGNATURES,
].map(signature => `'${signature}'`).join(', ')}))`

/**
 * Extração SQL (sem bind) da assinatura de parede portada pelo `verdict_json` —
 * espelho de `parseWallVerdictSignature` (JSON inválido/sem signature ⇒ '' ,
 * nunca erro). As varreduras usam a coluna derivada para decidir a transição
 * terminal R5 no JS com o MESMO conjunto canônico.
 */
export const WALL_SIGNATURE_FROM_VERDICT_SQL = `(CASE WHEN pv.verdict_json IS NOT NULL AND JSON_VALID(pv.verdict_json) THEN LOWER(TRIM(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(pv.verdict_json, '$.signature')), ''))) ELSE '' END)`

/** true quando `signature` (forma canônica minúscula, ex.: saída de `WALL_SIGNATURE_FROM_VERDICT_SQL`) é de parede física. */
export function isWallPhysicalSignature(signature: string | null | undefined): boolean {
  return signature != null && signature !== '' && POSTDEPLOY_WALL_RETRY_SIGNATURES.has(signature)
}

export function parseWallVerdictSignature(verdictJson: unknown): string | null {
  if (typeof verdictJson !== 'string' || verdictJson.trim() === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(verdictJson) as unknown
  } catch {
    return null
  }
  if (parsed == null || typeof parsed !== 'object') return null
  const signature = (parsed as { signature?: unknown }).signature
  if (typeof signature !== 'string') return null
  const normalized = signature.trim().toLowerCase()
  if (!normalized) return null
  for (const wall of POSTDEPLOY_WALL_RETRY_SIGNATURES) {
    if (wall.toLowerCase() === normalized) return wall // forma canônica do conjunto.
  }
  return null
}
