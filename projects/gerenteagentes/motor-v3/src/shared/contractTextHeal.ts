/**
 * Reparo de keywords/valores de contrato rasgados por quebras de linha.
 *
 * Contexto (2026-12-15): o OpenClaw Console montava o texto de uma mensagem
 * juntando blocos de streaming com `join("\n")` (`normalizers.ts::contentText`).
 * Como o Gateway grava a resposta final em múltiplos fragmentos contíguos da
 * MESMA stream, o join inseria quebras que nunca existiram no texto original e
 * rasgava tokens de contrato (ex.: `"VER"` + `"EDITO: CONSISTENTE"` →
 * `"VER\nEDITO: CONSISTENTE"`). O PostDeployVerdictParser exigia VEREDITO
 * contíguo, não casava e classifiquei o veredito como INCONCLUSIVO — reenvio
 * duplicado da missão da verificação e alerta falso `postdeploy_inconclusivo`
 * no chat da tarefa. A raiz foi corrigida no Console (join com ""); este
 * módulo é a camada de defesa do Motor: reconstrói tokens de contrato rasgados
 * por newline ANTES dos parsers, cobrindo dados já persistidos (raw corrompido
 * em `motor_postdeploy_verifications.verdict_json`) e caminhos irmãos.
 *
 * Regras de segurança:
 * - Só reescreve quando há ao menos UMA quebra de linha ENTRE as letras do
 *   token (texto contíguo jamais é tocado).
 * - Exige fronteira de letra antes/depois (`(?<![A-Za-z])` / `(?![A-Za-z])`),
 *   então prosa normal não colide com os tokens.
 * - A substituição preserva o token canônico em caixa alta (os parsers já
 *   comparam de forma case-insensitive / normalizada).
 */

/** Headers de contrato (token seguido de `:`) usados pelos parsers de veredito. */
const HEAL_KEYWORDS = ['VEREDITO', 'STATUS', 'ORIGEM'] as const

/** Valores de domínio que também podem ser rasgados no meio da palavra. */
const HEAL_VALUES = [
  'CONSISTENTE',
  'INCONGRUENTE',
  'INCONCLUSIVO',
  'PARCIALMENTE_RESOLVIDO',
  'NAO_RESOLVIDO',
  'RESOLVIDO',
  'APROVADO',
  'REPROVADO',
  // Valores de ORIGEM no contrato do Monitor-Resolvedor:
  'TESTES_DEV',
  'MOTOR',
  'EXTERNO',
  'DEV',
] as const

/**
 * Fonte regex que casa o token com quebras de linha (e espaços ao redor) em
 * QUALQUER junção de caracteres. A substituição final só ocorre quando o
 * trecho casado contém de fato pelo menos uma quebra de linha — texto limpo é
 * devolvido byte a byte.
 */
const TORN_JOINER = '[ \\t]*(?:\\r?\\n[ \\t]*)?'

function tornSource(token: string): string {
  return token.split('').join(TORN_JOINER)
}

/**
 * Reconstrói keywords e valores de contrato que foram rasgados por quebras de
 * linha dentro da palavra. Idempotente e barato para texto sem newline.
 */
export function healSplitContractKeywords(text: string): string {
  if (!text || !text.includes('\n')) return text
  let out = text
  for (const token of HEAL_KEYWORDS) {
    out = out.replace(
      new RegExp(`(?<![A-Za-z])(?:${tornSource(token)})(?![A-Za-z])`, 'gi'),
      (match) => (match.includes('\n') ? token : match),
    )
  }
  for (const token of HEAL_VALUES) {
    out = out.replace(
      new RegExp(`(?<![A-Za-z])(?:${tornSource(token)})(?![A-Za-z])`, 'gi'),
      (match) => (match.includes('\n') ? token : match),
    )
  }
  return out
}
