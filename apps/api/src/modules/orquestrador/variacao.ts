/**
 * Estratégia de variação de prompt do retry (macro #11, subtarefa 3 —
 * FR-02.3: "retry automático (máx. 2) COM variação de prompt").
 *
 * Regras:
 * - attempt 1 → prompt original (nenhuma variação);
 * - attempt N>1 → sufixo determinístico `[refazer N · variação <digest>]`,
 *   com digest estável de (prompt + N): a mesma entrada sempre produz a
 *   mesma variação (reprodutibilidade de rev), e o sufixo é um marcador de
 *   retrabalho — NÃO altera a intenção do prompt (o texto-base permanece
 *   integral como prefixo).
 */

/** Prefixo reconhecível do marcador de variação (testes/auditoria). */
export const MARCADOR_VARIACAO = "[refazer"

/** FNV-1a 32-bit — determinístico, sem dependência criptográfica. */
function digest(valor: string): string {
  let h = 0x811c6dc5
  for (let i = 0; i < valor.length; i += 1) {
    h ^= valor.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

/**
 * Aplica a variação determinística da tentativa `attempt` ao prompt.
 * Nunca deforma a intenção: o texto-base continua prefixo integral.
 */
export function variarPrompt(prompt: string, attempt: number): string {
  const base = typeof prompt === "string" ? prompt : ""
  const n = Number.isFinite(attempt) ? Math.floor(attempt) : 1
  if (n <= 1 || !base.trim()) return base
  return `${base}\n\n${MARCADOR_VARIACAO} ${n} · variação ${digest(`${base}::${n}`)}]`
}

/** True quando o prompt carrega o marcador de variação de retry. */
export function contemVariacao(prompt: string): boolean {
  return typeof prompt === "string" && prompt.includes(`${MARCADOR_VARIACAO} `)
}
