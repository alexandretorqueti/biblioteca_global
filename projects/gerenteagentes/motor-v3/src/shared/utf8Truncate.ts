/**
 * Truncate de texto seguro para colunas TEXT do MySQL (limite de 65535 BYTES,
 * não de caracteres). `String.prototype.slice(n)` conta UTF-16 code units e
 * acentuação/emoji/box-drawing estouram o limite em bytes — foi assim que a
 * recuperação de sessão DEV (subtarefas 1902 / tarefa 1206) entrou em loop
 * "Data too long for column 'resultado'" em 2026-12-07.
 *
 * Estratégia: preserva o INÍCIO e o FIM do conteúdo (marcadores de conclusão
 * como ::DONE:: / ::NO_CHANGES:: vivem na última linha) e corta o meio,
 * nunca dividindo surrogate pairs ou sequências UTF-8.
 */
export const RESULTADO_MAX_BYTES = 60_000;
const TRUNCATION_NOTICE = '\n\n[…trecho central omitido: resposta excede o limite da coluna; início e fim preservados…]\n\n';

/** Retorna o valor com no máximo `maxBytes` bytes UTF-8, preservando início e fim. */
export function truncateResultadoUtf8(
  value: string | null | undefined,
  maxBytes: number = RESULTADO_MAX_BYTES,
): string | null {
  if (value == null) return null;
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;

  const buf = Buffer.from(value, 'utf8');
  const noticeBytes = Buffer.byteLength(TRUNCATION_NOTICE, 'utf8');
  const budget = Math.max(0, maxBytes - noticeBytes);
  if (budget <= 0) {
    // Orçamento menor que a nota: corte duro no início, sem partir caractere.
    return cutBufferAtCharBoundary(buf, 0, maxBytes, 'backward');
  }
  // Reserva ao menos ~40% do orçamento para o fim (marcadores de conclusão).
  const headBudget = Math.floor(budget * 0.6);
  const tailBudget = budget - headBudget;

  const head = cutBufferAtCharBoundary(buf, 0, headBudget, 'backward');
  const tail = cutBufferAtCharBoundary(buf, buf.length - tailBudget, buf.length, 'forward');
  return `${head}${TRUNCATION_NOTICE}${tail}`;
}

/** Ajusta um corte de Buffer para não partir uma sequência UTF-8 no meio. */
function cutBufferAtCharBoundary(buf: Buffer, from: number, to: number, side: 'backward' | 'forward'): string {
  let start = Math.max(0, from);
  let end = Math.min(buf.length, to);
  const isContinuation = (i: number): boolean => i >= 0 && i < buf.length && (buf.readUInt8(i) & 0xc0) === 0x80;
  if (side === 'backward') {
    // Recua enquanto `end` cair em continuation byte (0b10xxxxxx) de sequência UTF-8.
    while (end > start && isContinuation(end)) end -= 1;
    return buf.subarray(start, end).toString('utf8');
  }
  while (end > start && isContinuation(start)) start += 1;
  return buf.subarray(start, end).toString('utf8');
}
