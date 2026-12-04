/**
 * Contador de rate-limit BASE em memória, janela fixa por chave
 * (macro #11 "Fundação", subtarefa 3 — REQ-NF-005).
 *
 * Semântica:
 * - Janela fixa: a primeira requisição da chave abre a janela
 *   `[inicio, inicio + janelaMs)`; `Retry-After` é sempre ancorado no fim
 *   REAL da janela (requisições recusadas não prolongam o bloqueio — o
 *   contador não é incrementado depois do limite).
 * - Chave é opaca para o contador: o guard decide `ip:<ip>` ou `user:<id>`.
 * - Crescimento limitado: podas expiram janelas quando o mapa estoura
 *   (`limitePodas`), sem timer global — o estado vive só no processo.
 *
 * O contador é deliberadamente agnóstico de HTTP; a tradução para
 * 429/Retry-After acontece no guard (`rate-limit.guard.ts`).
 */

export interface DecisaoRateLimit {
  permitido: boolean;
  /**
   * Ms até o reset da janela. `0` quando `permitido`; `>= 1` quando recusado
   * (o guard converte para segundos inteiros no header `Retry-After`).
   */
  retryAfterMs: number;
  /** Requisições restantes na janela (nunca negativo). */
  restantes: number;
  limite: number;
}

/** Acima deste nº de chaves, cada decisão poda janelas expiradas. */
const LIMIAR_PODA = 10_000;

export class ContadorRateLimit {
  private readonly janelas = new Map<string, { inicioMs: number; count: number }>();

  /** Relógio injetável (ms) — testes controlam o tempo sem wall clock. */
  constructor(private readonly agoraMs: () => number = () => Date.now()) {}

  /**
   * Consome 1 unidade do orçamento de `chave` na janela corrente.
   * `limite <= 0` bloqueia tudo (recusa com Retry-After da janela).
   */
  consumir(chave: string, limite: number, janelaMs: number): DecisaoRateLimit {
    const agora = this.agoraMs();
    if (this.janelas.size > LIMIAR_PODA) this.podar(agora, janelaMs);

    const atual = this.janelas.get(chave);
    if (!atual || agora - atual.inicioMs >= janelaMs) {
      this.janelas.set(chave, { inicioMs: agora, count: 1 });
      return {
        permitido: true,
        retryAfterMs: 0,
        restantes: Math.max(limite - 1, 0),
        limite,
      };
    }
    if (atual.count >= limite) {
      // Recusada: não incrementa — o bloqueio vence quando a janela vence,
      // independentemente do volume de tentativas no meio do caminho.
      return {
        permitido: false,
        retryAfterMs: Math.max(atual.inicioMs + janelaMs - agora, 1),
        restantes: 0,
        limite,
      };
    }
    atual.count += 1;
    return {
      permitido: true,
      retryAfterMs: 0,
      restantes: Math.max(limite - atual.count, 0),
      limite,
    };
  }

  /** Remove janelas cujo fim já passou. Retorna quantas saíram. */
  podar(agoraMs?: number, janelaMs = 60_000): number {
    const agora = agoraMs ?? this.agoraMs();
    let removidas = 0;
    for (const [chave, janela] of this.janelas) {
      if (agora - janela.inicioMs >= janelaMs) {
        this.janelas.delete(chave);
        removidas += 1;
      }
    }
    return removidas;
  }

  /** Estado interno (asserts de teste / diagnósticos). */
  tamanho(): number {
    return this.janelas.size;
  }
}
