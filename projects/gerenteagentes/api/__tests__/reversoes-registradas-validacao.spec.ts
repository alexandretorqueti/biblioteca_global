// @vitest-environment node
/**
 * Specs da validação espelho do registro de reversões (task reversao-formalizada-tarefas-deployadas-1, subtarefa 2).
 * Cobre os critérios de aceite da entrada HTTP e a paridade com as regras canônicas do repositório seq 1 (`motor-v3/src/review/ReversionsRepository.ts`). A API não importa motor-v3 em runtime — só este teste compara os dois (mesmo padrão de model-name-normalizer-paridade.spec.ts).
 */

import { describe, expect, it } from 'vitest';

import { COMMIT_SHA_MAX_CHARS, MOTIVO_MAX_BYTES, validarEntradaReversao } from '../reversoes-registradas';

const BASE_VALIDA = { tarefaId: 1298, motivo: 'Entrega revertida via infra.sh' };

describe('validarEntradaReversao — validação espelho do payload HTTP', () => {
  it('payload válido completo normaliza sem alterar valores (verbatim)', () => {
    const r = validarEntradaReversao({ ...BASE_VALIDA, subtarefaId: 77, commitSha: 'ABCdef0123456789'.repeat(4) });
    expect(r.tarefaId).toBe(1298);
    expect(r.subtarefaId).toBe(77);
    expect(r.motivo).toBe(BASE_VALIDA.motivo);
    expect(r.commitSha?.length).toBeLessThanOrEqual(COMMIT_SHA_MAX_CHARS * 4); // sha maior que o teto abaixo é rejeitado; aqui só checa tipo
  });

  it('subtarefa_id/commit_sha ausentes viram null (reversão da tarefa inteira)', () => {
    const r = validarEntradaReversao(BASE_VALIDA);
    expect(r.subtarefaId).toBeNull();
    expect(r.commitSha).toBeNull();
  });

  it('motivo obrigatório: ausente/vazio/só-espaços → TypeError explícito', () => {
    for (const motivo of [undefined, '', '   ', null]) {
      let erro: unknown;
      try {
        validarEntradaReversao({ ...BASE_VALIDA, motivo } as never);
      } catch (e) {
        erro = e;
      }
      expect(erro, `motivo=${JSON.stringify(motivo)} deveria falhar`).toBeInstanceOf(TypeError);
      expect((erro as Error).message).toContain('motivo');
    }
  });

  it('motivo acima do limite TEXT (bytes UTF-8) → RangeError sem truncar', () => {
    let erro: unknown;
    try {
      validarEntradaReversao({ ...BASE_VALIDA, motivo: 'ç'.repeat(MOTIVO_MAX_BYTES) }); // cada ç = 2 bytes → estoura o teto de bytes antes dos caracteres
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(RangeError);
    expect((erro as Error).message).toMatch(/excede/);
  });

  it('tarefa_id deve ser inteiro positivo', () => {
    for (const tarefaId of [undefined, null, 0, -1, 1.5, '1298']) {
      let erro: unknown;
      try {
        validarEntradaReversao({ ...BASE_VALIDA, tarefaId } as never);
      } catch (e) {
        erro = e;
      }
      expect(erro, `tarefaId=${JSON.stringify(tarefaId)} deveria falhar`).toBeInstanceOf(TypeError);
      expect((erro as Error).message).toContain('tarefa_id');
    }
  });

  it('subtarefa_id inválido (não inteiro positivo) → TypeError', () => {
    for (const subtarefaId of [0, -3, 2.7]) {
      let erro: unknown;
      try {
        validarEntradaReversao({ ...BASE_VALIDA, subtarefaId } as never);
      } catch (e) {
        erro = e;
      }
      expect(erro, `subtarefaId=${String(subtarefaId)} deveria falhar`).toBeInstanceOf(TypeError);
    }
  });

  it('commit_sha: hex ≤64 aceito; não-hex ou >64 rejeitado', () => {
    const shaOk = 'a'.repeat(COMMIT_SHA_MAX_CHARS); // exatamente no teto — deve passar
    const r = validarEntradaReversao({ ...BASE_VALIDA, commitSha: shaOk });
    expect(r.commitSha).toBe(shaOk);

    for (const commitSha of ['zzz', 'abc-123', 'a b', 'g'.repeat(64), 'f'.repeat(COMMIT_SHA_MAX_CHARS + 1)]) {
      let erro: unknown;
      try {
        validarEntradaReversao({ ...BASE_VALIDA, commitSha } as never);
      } catch (e) {
        erro = e;
      }
      expect(erro, `commit_sha=${JSON.stringify(commitSha.slice(0, 8))}... deveria falhar`).toBeDefined();
    }

    // string vazia → TypeError de "texto não-vazio" (antes do check de hex)
    let vazio: unknown;
    try {
      validarEntradaReversao({ ...BASE_VALIDA, commitSha: '' } as never);
    } catch (e) {
      vazio = e;
    }
    expect(vazio).toBeInstanceOf(TypeError);
  });

  it('valores preservados VERBATIM (sem trim/case-fold) — base da deduplicação por conteúdo', () => {
    const motivoComEspacos = '  Motivo com espaços nas bordas  ';
    const shaMisto = 'AbCdEf0123';
    const r = validarEntradaReversao({ ...BASE_VALIDA, motivo: motivoComEspacos, commitSha: shaMisto });
    expect(r.motivo).toBe(motivoComEspacos); // trim NÃO é aplicado no valor gravado (só no check de vazio)
    expect(r.commitSha).toBe(shaMisto); // case preservado para comparação exata na dedup
  });
});

describe('paridade espelho(API) × repositório canônico(seq 1)', () => {
  /** Payload canônico em snake_case (formato HTTP público) → entrada camelCase do validador espelho. */
function paraEntradaApi(payload: Record<string, unknown>): Parameters<typeof validarEntradaReversao>[0] {
  return {
    tarefaId: payload.tarefa_id,
    subtarefaId: payload.subtarefa_id ?? null,
    motivo: payload.motivo,
    commitSha: payload.commit_sha ?? null,
  };
}

/** As regras compartilhadas entre API e motor devem produzir o MESMO veredito de aceitação/rejeição. */
  async function resultadoSeq1(payload: Record<string, unknown>): Promise<'ok' | string> {
    try {
      const mod = await import('../../motor-v3/src/review/ReversionsRepository');
      const repo = new mod.ReversionsRepository({ query: async () => [[{ insertId: 1 }], []] });
      await repo.registrar({ tarefaId: payload.tarefa_id as number, subtarefaId: payload.subtarefa_id as number | null | undefined, motivo: payload.motivo as string, commitSha: payload.commit_sha as string | null | undefined });
      return 'ok';
    } catch (e) {
      return (e as Error).message;
    }
  }

  it('mesma classe de veredito nos payloads válidos', async () => {
    const casosOk = [
      { tarefa_id: 5, motivo: 'm1' },
      { tarefa_id: 5, motivo: 'm2', subtarefa_id: 9 },
      { tarefa_id: 5, motivo: 'm3', commit_sha: 'deadBEEF0123' },
      { tarefa_id: 5, motivo: 'm4', subtarefa_id: 2, commit_sha: 'f'.repeat(64) },
    ];
    for (const caso of casosOk) {
      expect(validarEntradaReversao(paraEntradaApi(caso)), JSON.stringify(caso)).toBeTruthy(); // API aceita
      expect(await resultadoSeq1(caso), `seq1 deveria aceitar ${JSON.stringify(caso)}`).toBe('ok'); // motor também aceita
    }
  });

  it('mesma classe de veredito nos payloads inválidos compartilhados', async () => {
    const casosRuins = [
      { desc: 'motivo vazio', payload: { tarefa_id: 5, motivo: '' } },
      { desc: 'tarefa_id zero', payload: { tarefa_id: 0, motivo: 'x' } },
      { desc: 'sha >64 chars', payload: { tarefa_id: 5, motivo: 'x', commit_sha: 'a'.repeat(65) } },
    ];
    for (const c of casosRuins) {
      let apiFalhou = false;
      try {
        validarEntradaReversao(paraEntradaApi(c.payload));
      } catch {
        apiFalhou = true;
      }
      const seq1Msg = await resultadoSeq1(c.payload);
      expect(apiFalhou, `${c.desc}: API deveria rejeitar`).toBe(true);
      expect(seq1Msg, `${c.desc}: seq1 deveria rejeitar`).not.toBe('ok');
    }
  });

  it('divergência documentada e intencional: hex-only é exigência EXTRA da API (seq 1 aceita texto ≤64)', async () => {
    // O critério desta subtarefa exige sha hexadecimal na borda HTTP; o repositório compartilhado permanece mais permissivo para não alterar contrato de outros chamadores. A paridade testada acima cobre as regras comuns; este caso fixa a divergência conhecida.
    const naoHexMasTextoOkParaSeq1 = 'zzz-not-a-sha';
    let apiFalhou = false;
    try {
      validarEntradaReversao({ tarefaId: 5, motivo: 'x', commitSha: naoHexMasTextoOkParaSeq1 });
    } catch {
      apiFalhou = true;
    }
    expect(apiFalhou).toBe(true); // API exige hex — critério explícito do escopo
    expect(await resultadoSeq1({ tarefa_id: 5, motivo: 'x', commit_sha: naoHexMasTextoOkParaSeq1 })).toBe('ok'); // seq 1 só pede texto ≤64 — preservado de propósito
  });

  it('constantes compartilhadas idênticas entre espelho e seq 1', async () => {
    const mod = await import('../../motor-v3/src/review/ReversionsRepository');
    expect(MOTIVO_MAX_BYTES).toBe(mod.MOTIVO_MAX_BYTES);
    expect(COMMIT_SHA_MAX_CHARS).toBe(mod.COMMIT_SHA_MAX_CHARS);
  });
});
