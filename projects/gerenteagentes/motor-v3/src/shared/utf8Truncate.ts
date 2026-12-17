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

/**
 * Truncate de IDENTIFICADOR seguro para colunas VARCHAR do MySQL (limite em
 * BYTES, não em caracteres). Mesmo princípio do `truncateResultadoUtf8`
 * (incidente 2026-12-07): `slice(0, N)` conta UTF-16 code units e acentos/emoji
 * estouram o limite em bytes.
 *
 * Diferença crítica vs. `truncateResultadoUtf8`: em ids de idempotência
 * (chaves únicas de outbox como `motor_outbox.message_id` varchar(200)) a
 * cauda é a parte ÚNICA (timestamp + random) e o truncate NÃO pode cortá-la —
 * ids idênticos colidem na chave única e o `ON DUPLICATE KEY` descarta a
 * reemissão silenciosamente. Estratégia: preserva-se o INÍCIO (prefixo
 * semântico, ex. 'lane-full-') E a cauda (unicidade), cortando-se o MEIO —
 * nunca dividindo sequência UTF-8.
 *
 * Regra de uso: o chamador é responsável por compor o id com prefixo + corpo
 * + cauda única (ex. `lane-full-<base>-<timestamp>-<random>`); o truncate
 * garante que o resultado nunca exceda `maxBytes` preservando prefixo e cauda.
 */
export function truncateIdUtf8(
  value: string | null | undefined,
  maxBytes: number,
): string | null {
  if (value == null) return null;
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const buf = Buffer.from(value, 'utf8');
  // Orçamento mínimo para prefixo + cauda: se o valor inteiro couber, retorna
  // sem corte. Caso contrário, reserva ~60% para o início (prefixo) e ~40% para
  // a cauda (unicidade), cortando o meio — espelha `truncateResultadoUtf8`.
  const headBudget = Math.floor(maxBytes * 0.6);
  const tailBudget = maxBytes - headBudget;
  const head = cutBufferAtCharBoundary(buf, 0, headBudget, 'backward');
  const tail = cutBufferAtCharBoundary(buf, buf.length - tailBudget, buf.length, 'forward');
  return `${head}${tail}`;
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
