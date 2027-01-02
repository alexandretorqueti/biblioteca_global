/**
 * Janela temporal do relatório Média por Modelos (tarefa task-p2-1528).
 * Módulo PURO — zero imports NestJS/DB/rede, paridade com a disciplina de SQL
 * canônica como template string + montagem defensiva contra injeção via regex
 * estrita já usada em `calibracao-revisao-plano.ts`. O chamador executa a SQL
 * via `dbDoMotor()` e valida os filtros antes (`validarDataParam` + verificação
 * de inversão no service); as guardas daqui são redundantes de propósito.
 */

/** Janela resolvida para montagem da SQL (`de` antes de `ate`, ambos YYYY-MM-DD ou ausentes). */
export interface MediasModelosJanela {
  /** Dia inicial inclusivo (YYYY-MM-DD); ausente/null/vazio = sem borda inferior explícita. */
  readonly de?: string | null;
  /** Dia final inclusivo, cobrindo o dia inteiro até 23:59:59; ausente/null/vazio = sem borda superior explícita. */
  readonly ate?: string | null;
}

const DATA_ISO_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** Validação defensiva de data na borda da SQL — o chamador já validou via validarDataParam. */
function exigirDataIso(valor: string): void {
  if (!DATA_ISO_REGEX.test(valor)) throw new Error(`janela de datas inválida para SQL: '${valor}'`);
}

/** Monta a SQL canônica da seleção conforme os filtros de/ate presentes (ausentes preservam o comportamento retrocompatível de 2 meses). */
export function montarSqlJanelaMediasModelos(janela: MediasModelosJanela): string {
  // Normalização defensiva na borda da SQL: undefined/null/vazio → sem filtro.
  const valor = (bruto: unknown): string | null =>
    typeof bruto === 'string' && bruto.trim() !== '' ? bruto : null;
  const deBruto = valor(janela?.de);
  const ateBruto = valor(janela?.ate);
  const temDe = deBruto != null;
  const temAte = ateBruto != null;
  const condicoesTemporais: string[] = [];
  if (temDe) {
    exigirDataIso(deBruto as string);
    condicoesTemporais.push(`COALESCE(st.finalizada_em, s.closed_at) >= '${deBruto} 00:00:00'`);
  } else if (!temAte) {
    // Retrocompatibilidade: NENHUM parâmetro enviado mantém a janela atual de
    // 2 meses; com `ate` isolado só existe a borda superior explícita.
    condicoesTemporais.push('COALESCE(st.finalizada_em, s.closed_at) >= DATE_SUB(NOW(), INTERVAL 2 MONTH)');
  }
  if (temAte) {
    exigirDataIso(ateBruto as string);
    condicoesTemporais.push(`COALESCE(st.finalizada_em, s.closed_at) <= '${ateBruto} 23:59:59'`);
  }

  return `SELECT s.model AS modelo,
             s.subtarefa_id AS subtarefaId,
             s.opened_at AS sessaoAbertaEm,
             s.closed_at AS sessaoFechadaEm,
             COALESCE(st.duracao_segundos,
                      TIMESTAMPDIFF(SECOND, st.iniciada_em, st.finalizada_em)) AS duracaoSegundos,
             st.finalizada_em AS finalizadaEm
        FROM subtarefas st
        JOIN motor_agent_sessions s
          ON s.subtarefa_id = st.id AND s.purpose = 'development'
       WHERE st.status = 'verified'
         AND ${condicoesTemporais.join('\n         AND ')}
       ORDER BY s.subtarefa_id, s.closed_at DESC, s.id DESC`;
}
