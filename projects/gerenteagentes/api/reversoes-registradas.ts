/**
 * Validação/normalização do payload de registro de reversão formalizada.
 * Task reversao-formalizada-tarefas-deployadas-1, subtarefa 2 (API). A tabela e as regras de persistência vêm da seq 1 (`reversoes_registradas`, migration 0144 + `motor-v3/src/review/ReversionsRepository.ts`). Este módulo só normaliza entrada HTTP para o repositório; quem traduz violação em erro HTTP é o service (BadRequestException). Erros explícitos — nunca truncar silenciosamente. Os valores são armazenados VERBATIM (sem trim/case-fold): a deduplicação por conteúdo compara exatamente as strings gravadas, mantendo escrita e leitura consistentes.
 */

export const MOTIVO_MAX_BYTES = 65_535; // coluna TEXT — mesma constante da seq 1
export const COMMIT_SHA_MAX_CHARS = 64; // varchar(64) da migration 0144
export const REGISTRADOR_MAX_CHARS = 255; // varchar(255) da migration 0144

const SHA_HEX_REGEX = /^[0-9a-fA-F]+$/;

export interface EntradaReversaoRegistrada {
  tarefaId?: unknown;
  subtarefaId?: unknown;
  motivo?: unknown;
  commitSha?: unknown;
}

/** Payload já validado e normalizado — pronto para persistência/idempotência. */
export interface ReversaoNormalizada {
  tarefaId: number;
  /** NULL = reversão da tarefa inteira; número = de uma subtarefa específica. */
  subtarefaId: number | null;
  motivo: string;
  commitSha: string | null;
}

function ehInteiroPositivo(valor: unknown): valor is number {
  return typeof valor === 'number' && Number.isInteger(valor) && valor > 0;
}

/** Valida a entrada do registro de reversão (espelhando `toColumns` da seq 1). */
export function validarEntradaReversao(entrada: EntradaReversaoRegistrada | undefined | null): ReversaoNormalizada {
  if (!ehInteiroPositivo(entrada?.tarefaId)) {
    throw new TypeError('reversão: tarefa_id deve ser inteiro positivo');
  }

  const subtarefaId = entrada.subtarefaId ?? null;
  if (subtarefaId !== null && !ehInteiroPositivo(subtarefaId)) {
    throw new TypeError('reversão: subtarefa_id deve ser inteiro positivo ou ausente/null');
  }

  const motivo = entrada.motivo;
  if (typeof motivo !== 'string' || motivo.trim() === '') {
    throw new TypeError('reversão: motivo é obrigatório e não pode ser vazio');
  }
  const bytesMotivo = Buffer.byteLength(motivo, 'utf8');
  if (bytesMotivo > MOTIVO_MAX_BYTES) {
    throw new RangeError(
      `reversão: motivo excede ${MOTIVO_MAX_BYTES} bytes da coluna TEXT (${bytesMotivo} bytes)`,
    );
  }

  // `entrada.commitSha` é `unknown`: o valor só é aceito como string após os checks (nunca atribuído direto à variável tipada).
  const shaBruto = entrada.commitSha;
  let commitSha: string | null = null;
  if (shaBruto !== undefined && shaBruto !== null) {
    if (typeof shaBruto !== 'string' || shaBruto.trim() === '') {
      throw new TypeError('reversão: commit_sha deve ser texto não-vazio ou ausente/null');
    }
    if (Array.from(shaBruto).length > COMMIT_SHA_MAX_CHARS) {
      throw new RangeError(`reversão: commit_sha excede ${COMMIT_SHA_MAX_CHARS} caracteres`);
    }
    // Critério específico desta subtarefa: sha validado como hexadecimal. A seq 1 só exigia texto ≤64; a API aplica o teto mais estrito sem alterar o repositório compartilhado.
    if (!SHA_HEX_REGEX.test(shaBruto)) {
      throw new TypeError('reversão: commit_sha deve ser hexadecimal ([0-9a-fA-F])');
    }
    commitSha = shaBruto;
  }

  return { tarefaId: entrada.tarefaId, subtarefaId, motivo, commitSha };
}
