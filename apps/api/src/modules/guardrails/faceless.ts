/**
 * Validador faceless PURO (macro #11, guard-rails, subtarefa 1 — REQ-F-009).
 *
 * Sem I/O, sem DI, sem Nest: recebe prompt + lista de termos e devolve o
 * veredito. A lista vem de `termos-bloqueados.ts` (lida do banco a cada
 * validação); `TERMOS_FACELESS_FALLBACK` é sempre mesclado — a política
 * faceless não pode ser desligada por ausência de config.
 *
 * Normalização PT-BR aplicada a prompt E termos, na ordem:
 *  1. caixa minúscula;
 *  2. remoção de diacríticos (NFD + filtro dos combining marks — „áàâãä",
 *     "ç" → "c" etc.);
 *  3. colapso de espaços múltiplos e trim.
 *
 * Correspondência por fronteira de palavra (`(?<!\w)` / `(?!\w)`), com
 * plural simples permitido no prompt: o termo casa seguido de nada, "s" ou
 * "es" (ex.: "fundador" pega "fundador", "fundadores", "fundadors").
 * Limitação documentada: plural de termos terminados em "-l" (→ "-is") e
 * em "-ão" não é gerado — manter esses no catálogo de /config se necessário.
 */
import type {
  CorrespondenciaFaceless,
  ResultadoValidacaoFaceless,
} from "./tipos"
import { TERMOS_FACELESS_FALLBACK } from "./tipos"

/** Normalização canônica PT-BR para comparação de termos. */
export function normalizarTextoPtBr(texto: string): string {
  return texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function escaparParaRegex(texto: string): string {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Regex de um termo já normalizado: fronteira de palavra nas duas pontas e
 * sufixo opcional de plural simples ("", "s" ou "es"). Sem flag `i` — o
 * comparando sempre é texto normalizado (minúsculas).
 */
export function regexTermoBloqueado(termoNormalizado: string): RegExp {
  const base = escaparParaRegex(termoNormalizado)
  return new RegExp(`(?<!\\w)${base}(?:es|s)?(?!\\w)`, "g")
}

/**
 * Lista efetiva de bloqueio: termos de /config (na forma original, que é a
 * forma registrada em `termosEncontrados`) + fallback documentado, dedupli-
 * cados pela forma normalizada com prioridade para o config. Entradas não
 * string ou em branco são descartadas.
 */
export function termosEfetivosBloqueados(
  termosConfig: readonly unknown[] | null | undefined,
): string[] {
  const efetivos: string[] = []
  const vistos = new Set<string>()
  for (const termo of [...(termosConfig ?? []), ...TERMOS_FACELESS_FALLBACK]) {
    if (typeof termo !== "string") continue
    const normalizado = normalizarTextoPtBr(termo)
    if (!normalizado || vistos.has(normalizado)) continue
    vistos.add(normalizado)
    efetivos.push(termo.trim())
  }
  return efetivos
}

/**
 * Veredito puro: o prompt viola a política faceless?
 *
 * @param prompt       texto a validar antes de tocar qualquer provider
 * @param termosConfig lista lida de `configuracoes.chave='termos_bloqueados'`
 *                     (null/ausente = só o fallback se aplica, e ele SEMPRE
 *                     se aplica)
 */
export function validarFaceless(
  prompt: string,
  termosConfig: readonly unknown[] | null | undefined,
): ResultadoValidacaoFaceless {
  const promptNormalizado = normalizarTextoPtBr(prompt ?? "")
  const termosEncontrados: string[] = []
  const correspondencias: CorrespondenciaFaceless[] = []

  for (const termo of termosEfetivosBloqueados(termosConfig)) {
    const regex = regexTermoBloqueado(normalizarTextoPtBr(termo))
    let casa: RegExpExecArray | null
    let encontrou = false
    while ((casa = regex.exec(promptNormalizado)) !== null) {
      encontrou = true
      correspondencias.push({ termo, trecho: casa[0] })
      // zero-length impossível (base do termo é não-vazia), avanço seguro:
      if (casa.index === regex.lastIndex) regex.lastIndex += 1
    }
    if (encontrou && !termosEncontrados.includes(termo)) {
      termosEncontrados.push(termo)
    }
  }

  return {
    bloqueado: termosEncontrados.length > 0,
    termosEncontrados,
    correspondencias,
  }
}
