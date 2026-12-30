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

