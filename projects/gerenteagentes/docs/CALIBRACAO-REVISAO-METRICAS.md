# Painel de Calibração da Revisão — métricas agregadas (task-p2-1237)

> Doc canônica das queries do módulo puro `api/calibracao-revisao.ts`
> (padrão de `docs/PAINEL-CALIBRACAO-MODELOS.md` para a V8). O teste
> `api/__tests__/calibracao-revisao.spec.ts` trava a paridade SQL↔doc:
> qualquer mudança na SQL do módulo exige mudança aqui no mesmo commit.
>
> **Cross-reference (2026-12-25, tarefa `reversao-formalizada-tarefas-deployadas-1`):**
as métricas derivadas de `outcome` (`survived`/`regressed`) passam a receber,
a partir de **2026-12-25**, o sinal V7 `registered_reversal` — reversões
registradas na própria app (`reversoes_registradas`, migration 0144) disparam
reavaliação imediata dos outcomes das revisões vinculadas. Análise histórica:
tratar 2026-12-25 como data de corte da cobertura completa. Detalhe em §8 e §7
(registro vivo) de `REVISAO-ANALISTA-SUBTAREFAS.md`; nada neste documento foi
reescrevido.

## 1. Fonte e escopo

- Fato: a revisão de subtarefas usa penalidades fixas (−30 citação fantasma,
  −10 critério faltante, −15 esforço implausível; limiar 60) definidas em
  `motor-v3/src/review/resolveReviewRound.ts` (`REVIEW_ROUND_PENALTIES`,
  `REVIEW_ROUND_DEFAULT_THRESHOLD`). Sem painel, o limiar vira superstição.
- Fonte dos dados: `motor_subtask_reviews` (migration 0119). A referência
  `subtarefa_id` é **lógica** (sem FK — decisão 2 da migration); o caminho até
  a tarefa/funcionalidade é `subtarefas.id → subtarefas.tarefa_id →
  tarefas.funcionalidade_id → funcionalidades`.
- Tenant-scoping: o consumidor (endpoint do `gerenteagentes.service`) lê via
  `dbDoMotor()` — banco já escopado por projeto. **Não há filtro de projeto na
  SQL**; o agregado "por projeto" é implícito na conexão. Agrupamento por
  funcionalidade usa `COALESCE(f.nome, 'sem funcionalidade')` (tarefa sem
  vínculo GF1 cai no grupo `sem funcionalidade`).
- Sem SQL manual e sem coluna nova: tudo é derivado de colunas já persistidas.

## 2. Query canônica — agregado por funcionalidade (módulo: `CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL`)

Medidas:

- **(a) rodadas por tarefa** — rodada = par distinto `(subtarefa_id, round)`;
  o agregado expõe `opinioes`, `rodadas`, `tarefas`, `subtarefas`; a média de
  rodadas por tarefa/subtarefa é razão calculada na normalização
  (`montarItensCalibracaoRevisao`), com denominador 0 → null.
- **(b) taxa aceite/reprovado** — por `COALESCE(effective_verdict, verdict)`:
  a linha final da rodada carrega `effective_verdict`; opiniões não-finais
  (1ª quando houve 2ª opinião) caem no `verdict` da própria opinião.
  Taxas = contagem / `opinioes`.
- **(c) distribuição de penalidades por tipo** — ocorrências derivadas das
  colunas persistidas: `JSON_LENGTH(citations_invalid)` (× −30),
  `GREATEST(criteria_total − criteria_answered, 0)` (× −10),
  `effort_flag` (× −15, uma vez por opinião — o runner só grava a flag quando o
  rebaixamento foi aplicado). Os pontos são multiplicação na normalização,
  usando `REVIEW_PENALIDADES` (espelho travado por teste contra a fonte do motor).
- **(d) score médio vs desfecho real** — `AVG(confidence_effective)` global e
  por `outcome` (`survived`/`regressed`, gravados pelo
  `ReviewOutcomeReconciler`/V7); `AVG(CASE…)` devolve NULL quando o grupo não
  tem o outcome → preservado como null na UI.
- **(e) fail-open `unavailable`** — contagem do veredito efetivo `unavailable`
  + quebra por warning persistido no JSON `warnings` (só a linha final carrega
  warnings — sem dupla contagem): `second_opinion_unavailable`,
  `baixa_confianca_ambas`, `single_model_chain`, `justificativa_ausente`
  (runner). **Reservado:** `review_capacity_wait` (task-p2-1234) — a mesma
  `JSON_CONTAINS` passa a somá-lo automaticamente quando o warning for
  persistido; enquanto não existe, conta 0 (nota exibida na UI via
  `NOTA_REVIEW_CAPACITY_WAIT`). Nenhuma coluna nova foi criada.

```sql
SELECT COALESCE(f.nome, 'sem funcionalidade') AS funcionalidade,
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
 ORDER BY funcionalidade;
```

## 3. Query canônica — distribuição de rodadas por tarefa (módulo: `CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL`)

Histograma: para cada funcionalidade, quantas tarefas tiveram exatamente
`rodadas` rodadas de revisão. A contagem interna é por tarefa
(`COUNT(DISTINCT r.subtarefa_id, r.round)`); o agrupamento externo colapsa o
histograma por `(funcionalidade, rodadas)`.

```sql
SELECT COALESCE(f.nome, 'sem funcionalidade') AS funcionalidade,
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
 ORDER BY funcionalidade, d.rodadas;
```

## 4. Consumo

- **Endpoint (subtarefa 2):** `gerenteagentes.service` executa as duas
  constantes via `db.execute(sql.raw(...))` (mesmo padrão de
  `CALIBRACAO_V8_SQL` em `obterCalibracaoModelos`) e devolve
  `montarItensCalibracaoRevisao(rows)` + `montarDistribuicaoRodadasRevisao(rows)`
  com `geradoEm`.
- **UI (subtarefa 3):** seção discreta no Mapa de agentes
  (`OperationMapScreen`) usando componentes da biblioteca global; exibir
  `NOTA_REVIEW_CAPACITY_WAIT` junto ao contador de capacity wait.
- Decisão de ajuste (limiar/penalidades) deve ler os números **juntos**:
  p.ex. `scoreMedioSurvived` vs `scoreMedioRegressed` (se regressou com
  efetiva alta, a tabela não está punindo o fator certo) e a proporção
  `taxaReprovacao` × `penalidades.*.pontos` (qual fator derruba vereditos).
