/**
 * Calibração da revisão (Tarefa task-p2-1237 — subtarefa 1).
 *
 * Responde: *"as penalidades e o limiar da revisão estão calibrados?"*.
 * A consulta agrega `motor_subtask_reviews` (rodadas, vereditos, penalidades
 * derivadas das colunas persistidas, confiança efetiva vs desfecho real e
 * fail-opens por warning) por funcionalidade do projeto.
 *
 * Segue o padrão de `api/calibracao-modelos.ts` (V8): módulo PURO — zero
 * imports NestJS/DB/rede — exportando a SQL canônica, os tipos e a
 * normalização para teste unitário com fixture. Doc canônica das queries:
 * `docs/CALIBRACAO-REVISAO-METRICAS.md` (o teste trava a paridade
 * SQL↔doc com o mesmo método de `calibracao-modelos.spec.ts`).
 *
 * Tenant-scoping: a leitura é feita pelo chamador via `dbDoMotor()` — o banco
 * já é escopado por projeto (`projeto_<id>`), então NÃO há filtro de projeto
 * na SQL; o agrupamento "por projeto" é implícito na conexão. O agrupamento
 * por funcionalidade vem de `tarefas.funcionalidade_id → funcionalidades.nome`
 * (LEFT JOIN; NULL cai no grupo `SEM_FUNCIONALIDADE`).
 *
 * Junção: `motor_subtask_reviews.subtarefa_id` é referência LÓGICA (sem FK —
 * decisão 2 da migration 0119); o caminho até a tarefa é
 * `subtarefas.id → subtarefas.tarefa_id → tarefas.id`.
 *
 * Nenhum dado novo é inventado: as penalidades são DERIVADAS das colunas
 * persistidas (`citations_invalid`, `criteria_total`/`criteria_answered`,
 * `effort_flag`) multiplicadas pela tabela `REVIEW_ROUND_PENALTIES` de
 * `motor-v3/src/review/resolveReviewRound.ts` — os valores ficam em
 * `REVIEW_PENALIDADES` abaixo e a paridade é travada por teste.
 */

/**
 * Espelho local de `REVIEW_ROUND_PENALTIES` (`motor-v3/src/review/
 * resolveReviewRound.ts`). O teste `calibracao-revisao.spec.ts` lê a fonte do
 * motor e trava a paridade — se o motor mudar a tabela, este módulo e a
 * doc precisam mudar junto (a SQL agrega OCORRÊNCIAS; os pontos são
 * multiplicação feita na normalização).
 */
export const REVIEW_PENALIDADES = {
  /** −30 por citação fantasma (cada item do JSON `citations_invalid`). */
  porCitacaoFantasma: 30,
  /** −10 por critério faltante (`criteria_total − criteria_answered`). */
  porCriterioFaltante: 10,
  /** −15, uma vez por opinião, quando `effort_flag = 1`. */
  esforcoImplausivel: 15,
} as const

/**
 * Warnings de fail-open contados na agregação (e). Os quatro primeiros são
 * persistidos hoje no JSON `warnings` da linha final de cada rodada
 * (`SubtaskReviewRunner`); `review_capacity_wait` é RESERVADO: a contagem
 * via `JSON_CONTAINS` já vale para quando a subtarefa irmã (task-p2-1234)
 * passar a registrá-lo — nenhuma coluna nova foi criada.
 */
export const REVIEW_AVISOS_CALIBRADOS = {
  secondOpinionUnavailable: 'second_opinion_unavailable',
  baixaConfiancaAmbas: 'baixa_confianca_ambas',
  singleModelChain: 'single_model_chain',
  justificativaAusente: 'justificativa_ausente',
  reviewCapacityWait: 'review_capacity_wait',
} as const

/** Grupo exibido quando a tarefa não está vinculada a uma funcionalidade (GF1). */
export const SEM_FUNCIONALIDADE = 'sem funcionalidade'

/**
 * Nota exibida junto ao contador de `reviewCapacityWait`: hoje é 0 porque o
 * motor ainda não persiste o warning; quando a task-p2-1234 registrar o
 * warning no JSON `warnings`, a mesma SQL passa a somá-lo sem mudança aqui.
 */
export const NOTA_REVIEW_CAPACITY_WAIT =
  'review_capacity_wait será somado automaticamente quando persistido no JSON warnings (task-p2-1234); hoje conta 0.'

/**
 * Query canônica (a)–(d)+(e) — agregado principal por funcionalidade.
 * Qualquer mudança aqui DEVE ser precedida de mudança em
 * `docs/CALIBRACAO-REVISAO-METRICAS.md` §2; o teste
 * `api/__tests__/calibracao-revisao.spec.ts` trava a paridade.
 *
 * Medidas: (a) rodadas por tarefa — `COUNT(DISTINCT subtarefa_id, round)`;
 * (b) aceite/reprovado/unavailable por `COALESCE(effective_verdict, verdict)`
 * (linha não-final não tem `effective_verdict` — cai no veredito da própria
 * opinião, exatamente como o escopo pede); (c) OCORRÊNCIAS das três
 * penalidades derivadas das colunas persistidas (os pontos são calculados na
 * normalização via `REVIEW_PENALIDADES`); (d) média de `confidence_effective`
 * global e por outcome `survived`/`regressed` (V7, ReviewOutcomeReconciler);
 * (e) contagem de fail-open `unavailable` e quebra por warning persistido
 * (incluindo o reservado `review_capacity_wait`).
 */
export const CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL = `SELECT COALESCE(f.nome, 'sem funcionalidade') AS funcionalidade,
       COUNT(*) AS opinioes,
       COUNT(DISTINCT r.subtarefa_id, r.round) AS rodadas,
       COUNT(DISTINCT s.tarefa_id) AS tarefas,
       COUNT(DISTINCT r.subtarefa_id) AS subtarefas,
       SUM(COALESCE(r.effective_verdict, r.verdict) = 'aprovado') AS aprovados,
       SUM(COALESCE(r.effective_verdict, r.verdict) = 'reprovado') AS reprovados,
       SUM(COALESCE(r.effective_verdict, r.verdict) = 'unavailable') AS indisponiveis,
       COALESCE(SUM(JSON_LENGTH(r.citations_invalid)), 0) AS citacoes_invalidas,
       COALESCE(SUM(GREATEST(COALESCE(r.criteria_total, 0) - COALESCE(r.criteria_answered, 0), 0)), 0) AS criterios_faltantes,
       COALESCE(SUM(r.effort_flag), 0) AS esforcos_implausiveis,
       AVG(r.confidence_effective) AS score_medio,
       AVG(CASE WHEN r.outcome = 'survived' THEN r.confidence_effective END) AS score_medio_survived,
       AVG(CASE WHEN r.outcome = 'regressed' THEN r.confidence_effective END) AS score_medio_regressed,
       COALESCE(SUM(r.outcome = 'survived'), 0) AS survived,
       COALESCE(SUM(r.outcome = 'regressed'), 0) AS regressed,
       COALESCE(SUM(r.outcome IS NULL), 0) AS outcome_pendentes,
       COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '"second_opinion_unavailable"'), 0)), 0) AS aviso_second_opinion_unavailable,
       COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '"baixa_confianca_ambas"'), 0)), 0) AS aviso_baixa_confianca_ambas,
       COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '"single_model_chain"'), 0)), 0) AS aviso_single_model_chain,
       COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '"justificativa_ausente"'), 0)), 0) AS aviso_justificativa_ausente,
       COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '"review_capacity_wait"'), 0)), 0) AS aviso_review_capacity_wait
  FROM motor_subtask_reviews r
  JOIN subtarefas s ON s.id = r.subtarefa_id
  JOIN tarefas t ON t.id = s.tarefa_id
  LEFT JOIN funcionalidades f ON f.id = t.funcionalidade_id
 GROUP BY funcionalidade
 ORDER BY funcionalidade;`

/**
 * Query canônica (a-distribuição) — histograma de rodadas POR TAREFA:
 * quantas tarefas tiveram exatamente `rodadas` rodadas de revisão
 * (rodada = par distinto `subtarefa_id, round`), agrupado por funcionalidade.
 * Paridade com `docs/CALIBRACAO-REVISAO-METRICAS.md` §3 travada por teste.
 */
export const CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL = `SELECT COALESCE(f.nome, 'sem funcionalidade') AS funcionalidade,
       d.rodadas AS rodadas,
       COUNT(*) AS tarefas
  FROM (SELECT t.id, t.funcionalidade_id,
               COUNT(DISTINCT r.subtarefa_id, r.round) AS rodadas
          FROM motor_subtask_reviews r
          JOIN subtarefas s ON s.id = r.subtarefa_id
          JOIN tarefas t ON t.id = s.tarefa_id
         GROUP BY t.id, t.funcionalidade_id) d
  LEFT JOIN funcionalidades f ON f.id = d.funcionalidade_id
 GROUP BY funcionalidade, d.rodadas
 ORDER BY funcionalidade, d.rodadas;`

/** Linha crua retornada pelo MySQL para `CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL`. */
export type CalibracaoRevisaoRow = {
  /** `COALESCE(f.nome, 'sem funcionalidade')`. */
  funcionalidade?: string | null
  /** COUNT(*) de opiniões persistidas no grupo. */
  opinioes?: number | string | null
  /** `COUNT(DISTINCT subtarefa_id, round)`. */
  rodadas?: number | string | null
  /** `COUNT(DISTINCT s.tarefa_id)`. */
  tarefas?: number | string | null
  /** `COUNT(DISTINCT r.subtarefa_id)`. */
  subtarefas?: number | string | null
  /** SUM(cond) — o driver pode devolver number, string ou NULL. */
  aprovados?: number | string | null
  reprovados?: number | string | null
  indisponiveis?: number | string | null
  /** Ocorrências (não pontos): itens somados de `citations_invalid`. */
  citacoes_invalidas?: number | string | null
  /** Ocorrências: `criteria_total − criteria_answered` (piso 0). */
  criterios_faltantes?: number | string | null
  /** Ocorrências: opiniões com `effort_flag = 1`. */
  esforcos_implausiveis?: number | string | null
  /** AVG(confidence_effective); NULL quando nenhuma opinião tem confiança efetiva. */
  score_medio?: number | string | null
  score_medio_survived?: number | string | null
  score_medio_regressed?: number | string | null
  survived?: number | string | null
  regressed?: number | string | null
  outcome_pendentes?: number | string | null
  aviso_second_opinion_unavailable?: number | string | null
  aviso_baixa_confianca_ambas?: number | string | null
  aviso_single_model_chain?: number | string | null
  aviso_justificativa_ausente?: number | string | null
  aviso_review_capacity_wait?: number | string | null
}

/** Linha crua retornada pelo MySQL para `CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL`. */
export type DistribuicaoRodadasRow = {
  funcionalidade?: string | null
  /** Contagem de rodadas da tarefa no histograma. */
  rodadas?: number | string | null
  /** Quantas tarefas tiveram exatamente `rodadas` rodadas. */
  tarefas?: number | string | null
}

/** Uma penalidade derivada: ocorrências persistidas × pontos da tabela V6. */
export type CalibracaoRevisaoPenalidade = {
  /** Nº de fatores observados (citações inválidas / critérios / flags). */
  ocorrencias: number
  /** Pontos por ocorrência (`REVIEW_PENALIDADES`). */
  pontosPorOcorrencia: number
  /** `ocorrencias × pontosPorOcorrencia` — rebaixamento total do grupo. */
  pontos: number
}

/** Item calibrado por funcionalidade para exibição no painel. */
export type CalibracaoRevisaoItem = {
  /** Nome da funcionalidade; `SEM_FUNCIONALIDADE` quando a tarefa não tem vínculo. */
  funcionalidade: string
  /** (a) Total de opiniões de revisão no grupo. */
  opinioes: number
  /** (a) Rodadas distintas (subtarefa × round). */
  rodadas: number
  /** Nº de tarefas revisadas no grupo. */
  tarefas: number
  /** Nº de subtarefas revisadas no grupo. */
  subtarefas: number
  /** (a) Média de rodadas por tarefa; null quando o grupo não tem tarefa. */
  mediaRodadasPorTarefa: number | null
  /** (a) Média de rodadas por subtarefa; null quando não há subtarefa. */
  mediaRodadasPorSubtarefa: number | null
  /** (b) Fração de opiniões com veredito efetivo 'aprovado' (0–1); null se sem base. */
  taxaAceite: number | null
  /** (b) Fração 'reprovado' (0–1). */
  taxaReprovacao: number | null
  /** (b) Fração 'unavailable' (0–1) — igual a `failOpen.unavailable / opinioes`. */
  taxaIndisponivel: number | null
  /** (b) Contagens brutas por veredito efetivo. */
  vereditos: { aprovados: number; reprovados: number; indisponiveis: number }
  /** (c) Distribuição das penalidades V6 (ocorrências e pontos). */
  penalidades: {
    citacoesFantasma: CalibracaoRevisaoPenalidade
    criteriosFaltantes: CalibracaoRevisaoPenalidade
    esforcoImplausivel: CalibracaoRevisaoPenalidade
    /** Soma dos pontos dos três fatores no grupo. */
    totalPontos: number
  }
  /** (d) Confiança efetiva média vs desfecho real (V7). NULLs preservados. */
  scores: {
    medio: number | null
    medioSurvived: number | null
    medioRegressed: number | null
    survived: number
    regressed: number
    outcomePendente: number
  }
  /** (e) Fail-opens: veredito 'unavailable' + quebra por warning persistido. */
  failOpen: {
    unavailable: number
    porAviso: {
      secondOpinionUnavailable: number
      baixaConfiancaAmbas: number
      singleModelChain: number
      justificativaAusente: number
      /** Reservado — 0 até a task-p2-1234 persistir o warning (ver `NOTA_REVIEW_CAPACITY_WAIT`). */
      reviewCapacityWait: number
    }
  }
}

/** Item do histograma de rodadas por tarefa. */
export type DistribuicaoRodadasItem = {
  /** Nome da funcionalidade; `SEM_FUNCIONALIDADE` quando sem vínculo. */
  funcionalidade: string
  /** Quantidade de rodadas da tarefa (inteiro ≥ 1). */
  rodadas: number
  /** Quantas tarefas tiveram exatamente `rodadas` rodadas. */
  tarefas: number
}

/** Converte valor do driver (number/string/null) em número finito ou null. */
function paraNumero(valor: unknown): number | null {
  if (valor === null || valor === undefined) return null
  const n = Number(valor)
  return Number.isFinite(n) ? n : null
}

/** Contagem do driver: number/string/null → inteiro (null/inválido → 0). */
function paraContagem(valor: unknown): number {
  return Math.max(0, Math.round(paraNumero(valor) ?? 0))
}

/** Razão segura numerador/denominador; null quando denominador ≤ 0. */
function paraTaxa(numerador: number, denominador: number): number | null {
  return denominador > 0 ? numerador / denominador : null
}

/** Monta uma penalidade derivada (ocorrências × pontos da tabela V6). */
function montarPenalidade(ocorrencias: number, pontosPorOcorrencia: number): CalibracaoRevisaoPenalidade {
  return {
    ocorrencias,
    pontosPorOcorrencia,
    pontos: ocorrencias * pontosPorOcorrencia,
  }
}

/**
 * Normaliza as linhas do agregado principal (`CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL`):
 *  - valores do driver (number|string|null) viram inteiros/taxas exatas,
 *    preservando NULL onde o SQL devolve NULL (ex.: `score_medio_survived`
 *    quando nenhuma opinião do grupo tem outcome 'survived');
 *  - `funcionalidade` NULL/vazio cai em `SEM_FUNCIONALIDADE`;
 *  - taxas e médias são razão entre contagens do próprio SQL (denominador 0 → null);
 *  - pontos de penalidade = ocorrências × `REVIEW_PENALIDADES`;
 *  - a ordem das linhas é preservada (o SQL ordena por funcionalidade).
 */
export function montarItensCalibracaoRevisao(
  rows: readonly CalibracaoRevisaoRow[],
): CalibracaoRevisaoItem[] {
  return rows.map((row) => {
    const opinioes = paraContagem(row.opinioes)
    const rodadas = paraContagem(row.rodadas)
    const tarefas = paraContagem(row.tarefas)
    const subtarefas = paraContagem(row.subtarefas)
    const aprovados = paraContagem(row.aprovados)
    const reprovados = paraContagem(row.reprovados)
    const indisponiveis = paraContagem(row.indisponiveis)
    const citacoesInvalidas = paraContagem(row.citacoes_invalidas)
    const criteriosFaltantes = paraContagem(row.criterios_faltantes)
    const esforcosImplausiveis = paraContagem(row.esforcos_implausiveis)

    const citacoesFantasma = montarPenalidade(citacoesInvalidas, REVIEW_PENALIDADES.porCitacaoFantasma)
    const faltantes = montarPenalidade(criteriosFaltantes, REVIEW_PENALIDADES.porCriterioFaltante)
    const esforco = montarPenalidade(esforcosImplausiveis, REVIEW_PENALIDADES.esforcoImplausivel)

    const nomeRaw = row.funcionalidade
    const funcionalidade =
      typeof nomeRaw === 'string' && nomeRaw.trim() !== '' ? nomeRaw : SEM_FUNCIONALIDADE

    return {
      funcionalidade,
      opinioes,
      rodadas,
      tarefas,
      subtarefas,
      mediaRodadasPorTarefa: paraTaxa(rodadas, tarefas),
      mediaRodadasPorSubtarefa: paraTaxa(rodadas, subtarefas),
      taxaAceite: paraTaxa(aprovados, opinioes),
      taxaReprovacao: paraTaxa(reprovados, opinioes),
      taxaIndisponivel: paraTaxa(indisponiveis, opinioes),
      vereditos: { aprovados, reprovados, indisponiveis },
      penalidades: {
        citacoesFantasma,
        criteriosFaltantes: faltantes,
        esforcoImplausivel: esforco,
        totalPontos: citacoesFantasma.pontos + faltantes.pontos + esforco.pontos,
      },
      scores: {
        medio: paraNumero(row.score_medio ?? null),
        medioSurvived: paraNumero(row.score_medio_survived ?? null),
        medioRegressed: paraNumero(row.score_medio_regressed ?? null),
        survived: paraContagem(row.survived),
        regressed: paraContagem(row.regressed),
        outcomePendente: paraContagem(row.outcome_pendentes),
      },
      failOpen: {
        unavailable: indisponiveis,
        porAviso: {
          secondOpinionUnavailable: paraContagem(row.aviso_second_opinion_unavailable),
          baixaConfiancaAmbas: paraContagem(row.aviso_baixa_confianca_ambas),
          singleModelChain: paraContagem(row.aviso_single_model_chain),
          justificativaAusente: paraContagem(row.aviso_justificativa_ausente),
          reviewCapacityWait: paraContagem(row.aviso_review_capacity_wait),
        },
      },
    }
  })
}

/**
 * Normaliza o histograma de rodadas por tarefa
 * (`CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL`). A ordem do SQL
 * (funcionalidade, rodadas) é preservada; valores NULL de rodadas/tarefas
 * não são esperados (COUNT nunca é NULL), mas viram 0 por robustez.
 */
export function montarDistribuicaoRodadasRevisao(
  rows: readonly DistribuicaoRodadasRow[],
): DistribuicaoRodadasItem[] {
  return rows.map((row) => {
    const nomeRaw = row.funcionalidade
    return {
      funcionalidade:
        typeof nomeRaw === 'string' && nomeRaw.trim() !== '' ? nomeRaw : SEM_FUNCIONALIDADE,
      rodadas: paraContagem(row.rodadas),
      tarefas: paraContagem(row.tarefas),
    }
  })
}
