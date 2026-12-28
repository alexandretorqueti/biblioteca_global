// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { walkCorrectionChain } from '../src/monitor/PostDeployVerifier.js';

/**
 * Testes unitários da travessia da cadeia de correções
 * (tarefa revisão-da-incongruente, subtarefa 2).
 *
 * `walkCorrectionChain` é puro em relação ao banco (fetchOrigin injetado),
 * então estes testes cobrem os critérios de aceite sem MySQL:
 * - elo intermediário (cadeia A→B→C: veredito de C propaga para B e A);
 * - dado cíclico (visited set encerra a travessia);
 * - profundidade máxima configurada (teto de ancestrais retornados).
 */

/** Mapa origem→origem anterior simulando `tarefas.correcao_origem_tarefa_id`. */
function fakeFetchOrigin(chain: Record<number, number | null>) {
  return async (databaseTaskId: number): Promise<number | null> =>
    chain[databaseTaskId] ?? null;
}

describe('walkCorrectionChain — travessia da cadeia de correções', () => {
  it('elo intermediário: cadeia C→B→A com start em B retorna [B, A]', async () => {
    // C (id 3) tem origem B (id 2); B (id 2) tem origem A (id 1); A é raiz.
    // O veredito CONSISTENTE de C propaga para B e para A: a propagação é
    // iniciada com start = origem direta de C (= B) e deve retornar [B, A].
    const chain = { 3: 2, 2: 1, 1: null };
    const result = await walkCorrectionChain(2, 10, fakeFetchOrigin(chain));
    expect(result).toEqual([2, 1]);
  });

  it('cadeia completa: start na origem de C cobre todos os ancestrais até a raiz', async () => {
    const chain = { 4: 3, 3: 2, 2: 1, 1: null };
    const result = await walkCorrectionChain(3, 10, fakeFetchOrigin(chain));
    expect(result).toEqual([3, 2, 1]);
  });

  it('tarefa sem ancestrais: raiz retorna apenas ela mesma', async () => {
    const chain = { 1: null };
    const result = await walkCorrectionChain(1, 10, fakeFetchOrigin(chain));
    expect(result).toEqual([1]);
  });

  it('ciclo simples (A→B→A) termina sem laçar', async () => {
    // Dado corrompido/cíclico: origem de 2 é 1 e origem de 1 é 2.
    // A travessia visita [2, 1] e para ao reencontrar 2 (visited set).
    const chain = { 2: 1, 1: 2 };
    const result = await walkCorrectionChain(2, 10, fakeFetchOrigin(chain));
    expect(result).toEqual([2, 1]);
  });

  it('ciclo triangular (A→B→C→A) termina sem laçar', async () => {
    const chain = { 1: 3, 3: 2, 2: 1 };
    const result = await walkCorrectionChain(1, 10, fakeFetchOrigin(chain));
    expect(result).toEqual([1, 3, 2]);
  });

  it('elo apontando para si mesmo termina imediatamente', async () => {
    const chain = { 7: 7 };
    const result = await walkCorrectionChain(7, 10, fakeFetchOrigin(chain));
    expect(result).toEqual([7]);
  });

  it('ciclo após ancestrais legítimos: visita a cadeia real e para no ciclo', async () => {
    // 5→4→3→2→1→3: os três primeiros são ancestrais reais; o ciclo 3→2→1→3
    // não deve duplicar nem laçar.
    const chain = { 5: 4, 4: 3, 3: 2, 2: 1, 1: 3 };
    const result = await walkCorrectionChain(5, 10, fakeFetchOrigin(chain));
    expect(result).toEqual([5, 4, 3, 2, 1]);
  });

  it('respeita a profundidade máxima configurada (default 10)', async () => {
    // Cadeia longa 20→19→...→1; com maxDepth=3 retornam só 3 ancestrais.
    const chain: Record<number, number | null> = {};
    for (let i = 1; i <= 20; i++) chain[i] = i === 1 ? null : i - 1;
    const result = await walkCorrectionChain(20, 3, fakeFetchOrigin(chain));
    expect(result).toEqual([20, 19, 18]);
  });

  it('maxDepth maior que a cadeia retorna a cadeia completa', async () => {
    const chain = { 3: 2, 2: 1, 1: null };
    const result = await walkCorrectionChain(3, 100, fakeFetchOrigin(chain));
    expect(result).toEqual([3, 2, 1]);
  });

  it('maxDepth <= 0 não retorna ancestrais', async () => {
    const chain = { 3: 2, 2: 1, 1: null };
    const result = await walkCorrectionChain(3, 0, fakeFetchOrigin(chain));
    expect(result).toEqual([]);
  });

  it('elo órfão (origem aponta para id inexistente) encerra a travessia sem erro', async () => {
    // Dado órfão possível (a FK é lógica/SET NULL): origem de 2 é 99, mas 99
    // não tem linha ⇒ fetchOrigin(99) = null ⇒ a travessia para sem laçar.
    const chain = { 2: 99 };
    const result = await walkCorrectionChain(2, 10, fakeFetchOrigin(chain));
    expect(result).toEqual([2, 99]);
  });
});
