# Revisão do Analista ao Final de Cada Subtarefa — Solução Detalhada

> Status: **DESENHO APROVADO, implementação pendente** (2026-12-01)
> Autor: Gerente de Agentes (programador-senior) com Alexandre
> Decisões confirmadas pelo Alexandre em 2026-11-30/2026-12-01 — ver §2.

## 1. Objetivo

Adicionar uma camada de proteção ao motor-v3: **ao final de toda subtarefa, o modelo
analista revisa o que o DEV fez e aprova ou reprova**. Na reprovação, o feedback volta
ao DEV **na mesma sessão** para corrigir **ou discutir** (justificativa técnica que
alimenta a rodada seguinte de revisão).

Princípio diretor (definido pelo Alexandre): a IA **declara**; o motor **verifica fatos
mecanicamente**. Nenhuma métrica de capacidade de modelo depende da opinião do modelo
sobre si mesmo — confiança declarada é sinal secundário; grounding de citações e
histórico de outcomes são os sinais primários.

## 2. Decisões já confirmadas

| # | Decisão | Fonte |
|---|---------|-------|
| D1 | Reprovação/bloqueio só acontece pela **mesma medida dos erros do motor**: orçamento de tentativas existente (3 tentativas por modelo da cadeia, timeout global ~85 min, `worker_exhausted` → governança). **Sem teto próprio de rodadas.** ⚠️ *Revisada — ver D1-rev.* | Alexandre, 30/11 |
| D1-rev | **Revisão de D1 (08/12/2026, tarefa task-p2-1236):** a reprovação de revisão ganha **teto próprio de rodadas, configurável** (`reviewMaxAttempts`; env `MOTOR_REVIEW_MAX_ATTEMPTS`, default 2; config explícita tem precedência) registrado rodada a rodada em `motor_subtask_review_attempts` (migration 0123). O re-work **estorna a tentativa do DEV** (reprovação não consome mais o orçamento de correção — risco que motivou a revisão: esgotamento silencioso, aula do incidente 1718), cada reprovação emite **re-brief corretivo na mesma sessão**, e o esgotamento termina em **bloqueio único durável `review_attempts_exhausted`** com o veredito pendente — distinto de `worker_exhausted`; nunca loop silencioso. | Alexandre, 08/12 (task-p2-1236) |
| D2 | Falha de infraestrutura da revisão (sem veredito após esgotar a cadeia) → **fail-open: avança, mas com registro claro** (tabela + evento + chat + operationLogger). | Alexandre, 30/11 |
| D3 | Revisar **toda** subtarefa, inclusive `external_operation`/sem código (revisa o relatório do DEV mesmo sem diff). Flag global `MOTOR_SUBTASK_REVIEW_ENABLED`. | Alexandre, 30/11 |
| D4 | Revisão usa a **mesma cadeia de modelos do analista** (`project_model_selection` tipo `ANALYST`, com cooldown e ordem). | Alexandre, 30/11 |
| D5 | Veredito inclui **confiança declarada (0–100%)** com régua semântica. | Alexandre, 01/12 |
| D6 | Política de confiança baixa = **opção C: segunda opinião** com o próximo modelo da cadeia; prevalece o veredito do modelo mais confiante; teto de 2 opiniões por rodada; limiar `MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE` (default 60). | Alexandre, 01/12 |
| D7 | Medições objetivas sem IA: **grounding check de citações**, cobertura de critérios, esforço×tamanho, e **calibração histórica por outcome** (v1 registra; política automática só depois com dados). | Alexandre, 01/12 |
| D8 | DEV pode declarar `PONTOS_DE_INCERTEZA` no protocolo `::DONE::`; motor injeta no prompt da revisão. **Nunca é gate** (incentivo do DEV é enviesado para aprovar o próprio trabalho). | Alexandre, 01/12 |
| D9 | Implementação fatiada em **tarefas pequenas e verificáveis**, cada verificação do motor separada, e modos de falha registrados como **evento→ação no catálogo de governança**. | Alexandre, 01/12 |

## 3. Arquitetura — onde entra

```
Fluxo atual por subtarefa (WorkerLauncher.executeTask):
  1. Sessão DEV → prompt → aguarda ::DONE::
  2. Verifica diff no worktree
  3. Gate diferencial (build+testes, fase post_dev/rework)
     └─ falhou → correctiveContext → DEV corrige na mesma sessão (consome tentativa)
  4. Sucesso → SUBTASK_EXECUTION_COMPLETED → verificação → integração git → verified

Fluxo novo (inserção entre 3 e 4):
  3.5 REVISÃO DO ANALISTA
      ├─ aprovado (confiança ≥ limiar) → passo 4
      ├─ aprovado (confiança < limiar) → 2ª opinião → desempate → passo 4 ou reprovado
      ├─ reprovado → correctiveContext = feedback+orientações → DEV corrige/discute
      │               (re-brief na MESMA sessão; tentativa do DEV estornada →
      │                roda sob o teto DEDICADO de revisão → D1-rev)
      └─ unavailable (cadeia esgotada/infra) → fail-open REGISTRADO → passo 4 (D2)
```

Ponto exato: `src/worker-launcher/WorkerLauncher.ts`, entre `buildPassed === true`
(linha ~389) e o `return { success: true, ... }` (linha ~417). É o único lugar onde a
sessão DEV ainda está viva para receber o feedback sem recriar contexto.

## 4. Verificações do motor — CADA UMA separada

Cada verificação é um módulo com contrato de entrada/saída próprio. As V1–V4 e V6 são
**funções puras** (zero I/O, zero rede, zero IA na verificação em si — a IA só produz o
texto que elas auditam). Todas com teste unitário dedicado.

---

### V1 — Parser do veredito estruturado (`review/verdictParser.ts`, pura)

**O que verifica:** se a resposta do analista contém o contrato completo e legível.

**Como:** parse tolerante (padrão `parseAnalystReply`) do contrato:

```
VEREDITO: aprovado | reprovado
CONFIANÇA: <0-100>%
RESUMO: <1 parágrafo>
MOTIVOS: <lista, se reprovado>
ORIENTACOES_PARA_O_DEV: <o que corrigir / o que analisar na justificativa>
PERGUNTA_POR_CRITERIO: (bloco V3)
JUSTIFICATIVA_DA_CONFIANCA: <obrigatório se confiança < 70>
```

Regras: aceita `CONFIANÇA|CONFIANCA|CONFIDENCE`, com/sem `%`; clamp 0–100; veredito
ausente/ambíguo → `unavailable` (**nunca** aprovação silenciosa); confiança ausente →
`null` (registra, não invalida o veredito).

**Saída:** `ParsedVerdict { verdict, confidence|null, summary, reasons[], guidance, criteria[], raw }`

**Modo de falha → evento de catálogo:** `review_verdict_unparseable` (ver §6).

---

### V2 — Grounding check das citações (`review/citationCheck.ts`, pura)

**O que verifica:** se as evidências `arquivo:linha — "trecho"` citadas pelo analista
**existem de fato no diff**. É a detecção mecânica de alucinação da revisão.

**Como:**
1. Entrada: `ParsedVerdict.criteria[]` (cada uma com `evidencia`) + diff da rodada
   (hunks por arquivo, já em memória no WorkerLauncher).
2. Normalização dos dois lados: colapsar whitespace, trim.
3. Para cada citação: o arquivo está no diff? O trecho normalizado aparece em algum
   hunk daquele arquivo? (Linha citada fora da janela do hunk = tolerado se o trecho
   bater; trecho que não bate em lugar nenhum = inválida.)
4. Subtarefa sem código (D3): citações são contra o **relatório do DEV** (o trecho deve
   aparecer no texto do relatório), não contra diff.

**Saída:** `{ citations_total, citations_valid, invalid[] }` — `invalid[]` com motivo
(`arquivo_fora_do_diff` | `trecho_nao_encontrado`).

**Métrica derivada:** taxa de citações válidas por modelo (alimenta V8).
**Política:** qualquer citação inválida → confiança efetiva cai abaixo do limiar →
dispara segunda opinião (V6) com as citações fantasmas listadas no prompt do 2º modelo.

---

### V3 — Cobertura de critérios (`review/structuralChecks.ts`, pura)

**O que verifica:** se o analista respondeu **todos** os critérios de aceite da subtarefa.

**Como:** contagem pura. Entrada: lista de critérios extraída da subtarefa (briefing) +
`ParsedVerdict.criteria[]`. Saída: `{ criteria_total, criteria_answered, missing[] }`.
Critério sem resposta = `nao_verificavel` forçado para aquele critério e entra em
`missing[]`.

**Política:** `missing[]` não vazio → registra no veredito efetivo como ressalva; se
`missing` ≥ 50% dos critérios → trata como revisão fraca → segunda opinião (V6).

---

### V4 — Esforço × tamanho (`review/structuralChecks.ts`, pura)

**O que verifica:** plausibilidade de que o analista **leu** o material (sinal bruto e
honesto de revisão superficial).

**Como:** entrada: duração da sessão de revisão (ms, do `motor_agent_sessions`:
`opened_at`→`closed_at`) + tamanho do material (linhas do diff, ou caracteres do
relatório no caso sem código). Regra determinística inicial (calibrável):
`tamanho / duração` acima de limiar fisicamente implausível (ex.: > 50 linhas de diff
por segundo sustentadas por mais de N linhas) → flag `esforco_implausivel`.

**Política:** flag → ressalva registrada + peso negativo na confiança efetiva (V6).
Sozinha **nunca** reprova nem bloqueia — é sinal de auditoria.

---

### V5 — Régua semântica da confiança declarada (prompt, não código)

**O que verifica:** nada — **define** o significado do número para reduzir chute:

- 90–100: diff pequeno e legível, critérios verificáveis no código, testes cobrem.
- 70–89: entendi, mas algum critério depende de comportamento não verificável no diff.
- 40–69: diff grande/complexo demais ou escopo ambíguo — veredito é palpite informado.
- <40: sem base para julgar.

Abaixo de 70 o contrato **exige** `JUSTIFICATIVA_DA_CONFIANCA`. O número declarado é
insumo da V6 e dado bruto da V8 (calibração mede se ele mente).

---

### V6 — Segunda opinião e desempate (`review/resolveReviewRound.ts`, pura)

**O que verifica/decide:** se o veredito da 1ª opinião vale, se precisa de 2ª opinião,
e qual veredito efetivo prevalece.

**Como (entrada: opiniões + checks V2/V3/V4 + limiar):**
1. **Confiança efetiva** = confiança declarada, rebaixada deterministicamente por:
   citação inválida (V2), critérios faltando (V3), esforço implausível (V4).
   (Rebaixamentos em tabela no código, ex.: −30 por citação fantasma, −10 por
   critério faltante, −15 por esforço implausível; piso 0.)
2. Efetiva ≥ limiar (default 60) → veredito da 1ª opinião vale; encerra.
3. Efetiva < limiar → pede 2ª opinião ao **próximo modelo enabled da cadeia ANALYST**
   (depois do emissor). Prompt da 2ª opinião inclui: material original + veredito/
   ressalvas da 1ª (inclusive citações fantasmas) + `PONTOS_DE_INCERTEZA` do DEV (D8).
4. **Desempate:** prevalece o veredito do modelo com maior confiança efetiva.
5. **Teto:** no máximo 2 opiniões por rodada. Se a 2ª também ficar abaixo do limiar →
   veredito efetivo = o da maior confiança, com ⚠️ `baixa_confianca_ambas` registrado
   e alertado no chat (fail-open de confiança: nunca bloqueia só por isso — D1 intacto).
6. Só 1 modelo na cadeia → sem 2ª opinião possível; degrada para ⚠️ registrado (comportamento B).
7. 2ª opinião indisponível (infra) → vale a 1ª, registrado como `second_opinion_unavailable`.

**Saída:** `{ effective_verdict, effective_confidence, opinions[], divergent: boolean, warnings[] }`

---

### V7 — Sinais de outcome pós-merge (`review/outcomeSignals.ts` + `ReviewOutcomeReconciler`)

**O que verifica:** se a aprovação **sobreviveu** aos fatos. Seis sinais, todos
determinísticos (join de banco / metadado git — zero IA). O sexto (`registered_reversal`,
subtarefa 2375 da tarefa `reversao-formalizada-tarefas-deployadas-1`) consome
`reversoes_registradas` como fonte determinística do fato formalizado na própria app:


| Sinal | Detecção mecânica |
|-------|-------------------|
| Regressão no gate | `test_gate_jobs` de subtarefa seguinte da mesma tarefa falhando em código não tocado por ela (fase `post_dev`, base já contém o merge) |
| Deploy falhou/rollback | Status do deploy azul-verde da tarefa + deploy de reversão em até X h |
| Revert no git | Scan do histórico da branch de integração por commits `Revert` tocando arquivos do `files_changed` salvo na revisão |
| Tarefa de retrabalho | Nova tarefa em N dias (default 7) cuja lista de arquivos alterados **intersecta** `files_changed` (interseção de conjuntos de paths) |
| Blocker posterior | Blocker criado na tarefa/subtarefa após `verified` |
| Reversão registrada | Linha em `reversoes_registradas` (migration 0144) casando a revisão: reversão da tarefa inteira (`subtarefa_id IS NULL`) ou da subtarefa exata; dispara reavaliação imediata ignorando o cutoff de maturidade (§8) |

**Como roda:** `ReviewOutcomeReconciler` no padrão dos reconciliadores existentes
(boot + a cada 5 min): seleciona revisões `effective_verdict='aprovado'` com
`merged_at` maduro (≥ 7 dias) e `outcome IS NULL`, avalia os sinais, grava
`outcome='survived'|'regressed'` + `outcome_evidence` (ids: gate job, deploy,
commit revert, tarefa de retrabalho, blocker, registro de reversão).
Além do ciclo periódico, uma reversão registrada em `reversoes_registradas`
dispara **reavaliação imediata** das revisões aprovadas vinculadas à tarefa/
subtarefa revertida via `ReviewOutcomeReconciler.reconcileRegisteredReversal`
(caminho chamado pelo wiring existente ou diretamente pelo service após o insert):
a seleção IGNORA o cutoff de maturidade para essas linhas e a escrita continua
exclusivamente por CAS (`WHERE id=? AND outcome IS NULL`) — linha já avaliada não
é reescrita nem re-emite evento. Ver §8 (data de corte da Calibração).

> **Nota de implementação (T10, 2026-12-07).** Entregue em
> `motor-v3/src/review/outcomeSignals.ts` (funções PURAS dos 5 sinais, zero I/O),
> `motor-v3/src/review/ReviewOutcomeReconciler.ts` (única peça com I/O: SQL direto +
> git) e registro no boot em `motor-v3/src/start.ts` (padrão GF9/GF17: passada única
> no boot + ciclo periódico, claim não-bloqueante
> `project:<slug>:review-outcome-reconciler` com TTL 30s e release em `finally`,
> guarda `inFlight`, `stop()` no shutdown gracioso). Knobs de config (env, defaults):
> `MOTOR_REVIEW_OUTCOME_RECONCILER_INTERVAL_MS=300000`,
> `MOTOR_REVIEW_OUTCOME_MATURITY_DAYS=7`,
> `MOTOR_REVIEW_OUTCOME_REWORK_WINDOW_DAYS=7`,
> `MOTOR_REVIEW_OUTCOME_ROLLBACK_WINDOW_HOURS=24`,
> `MOTOR_REVIEW_OUTCOME_BATCH_SIZE=20`. Gate: flag de governance
> `MOTOR_REVIEW_OUTCOMES_ENABLED` (resolvida por `createGovernanceFlagResolver`
> antes de qualquer SELECT/lease — ausente/off = no-op estruturado, deployável
> isolado sem mudança de comportamento, D9). **Materialização mecânica de
> `merged_at`:** os writers definitivos de `files_changed`/`merged_at` no ciclo de
> vida da revisão chegam com T6/T8; enquanto não existem, o reconciliador deriva
> `merged_at` mecanicamente (commit de entrega da subtarefa ancestral do tip da
> branch de integração via `git merge-base --is-ancestor`; timestamp do committer)
> e grava com CAS `WHERE id=? AND merged_at IS NULL` — nunca sobrescreve o valor
> que os writers de T6/T8 passarão a gravar. Escrita de outcome igualmente CAS
> (`WHERE id=? AND outcome IS NULL`) → idempotência por construção;
> `outcome_evidence` limitado a 400 bytes via `utf8Truncate` (regra 2026-12-07).
> **Aviso de maturação:** indicadores derivados de outcomes só devem ser usados como sinal conclusivo ~**7 dias** após o merge (`MOTOR_REVIEW_OUTCOME_MATURITY_DAYS=7`, default); antes disso a linha existe mas ainda não é evidência confiável para calibração — ver §6.1.
> Em `regressed`, emite `review_outcome_regressed` (T9, ação `calibration_record`)
> após o CAS vitorioso, best-effort. Migration 0119 (`idx_outcome_pending`) já
> existe — nenhuma alteração de schema. Testes: `review-outcome-signals.test.ts`
> (sinais) e `review-outcome-reconciler.test.ts` (reconciliador/idempotência).

---

### V8 — Calibração por modelo (SQL puro, agrega V2+V5+V7)

**O que verifica:** a capacidade **real** de cada modelo como revisor.

```sql
SELECT model,
       FLOOR(confidence/10)*10 AS faixa,
       COUNT(*) AS total,
       SUM(outcome='survived')/COUNT(*) AS taxa_sobrevivencia,
       SUM(citations_valid)/SUM(citations_total) AS taxa_citacoes_validas
  FROM motor_subtask_reviews
 WHERE outcome IS NOT NULL
 GROUP BY model, faixa ORDER BY model, faixa;
```

Responde: *"quando o modelo X disse 90%+, quantas vezes tinha razão?"*. v1: expõe no
Mapa de agentes/painel. Futuro (com dados): reordenar cadeia ANALYST por precisão
medida e/ou limiar de 2ª opinião por modelo — política automática nasce do histórico,
não de opinião.

---

## 5. Persistência

Migration `0112_motor_subtask_reviews.sql` (drizzle; sequência atual: 0111):

```sql
CREATE TABLE motor_subtask_reviews (
  id bigint unsigned AUTO_INCREMENT PRIMARY KEY,
  subtarefa_id bigint unsigned NOT NULL,
  execution_id varchar(100) NOT NULL,
  round int NOT NULL,                    -- rodada de revisão (loop corretivo)
  opinion_index tinyint NOT NULL,        -- 1 | 2 (segunda opinião)
  model varchar(200),
  session_key varchar(300),
  verdict varchar(20) NOT NULL,          -- aprovado | reprovado | unavailable
  confidence int NULL,                   -- declarada (0-100)
  confidence_effective int NULL,         -- após rebaixamentos V2/V3/V4
  summary text,
  reasons json,
  guidance text,
  dev_justification text,                -- discussão do DEV, quando houver
  criteria_total int, criteria_answered int,
  citations_total int, citations_valid int,
  citations_invalid json,
  effort_flag tinyint(1) NOT NULL DEFAULT 0,
  effective_verdict varchar(20) NULL,    -- veredito da rodada (só na opinião final)
  divergent tinyint(1) NOT NULL DEFAULT 0,
  warnings json,
  files_changed json,                    -- git diff --name-only (insumo V7)
  merged_at timestamp NULL,
  outcome varchar(20) NULL,              -- survived | regressed (V7)
  outcome_evidence varchar(400) NULL,
  created_at timestamp NOT NULL DEFAULT (now()),
  KEY idx_subtarefa_round (subtarefa_id, round),
  KEY idx_outcome_pending (effective_verdict, merged_at, outcome)
);
```

Sessão do revisor em `motor_agent_sessions` (schema 0026 já existente — sem alteração):
`agent_id` do analista do projeto (aparece no Mapa), `close_reason` ∈
`review_approved | review_rejected | review_unavailable`.

## 6. Catálogo de governança — eventos → ações (estrutura de tabela clássica)

Novos eventos/reações no catálogo (`motor_events`/`motor_patterns`/`motor_actions`/
`motor_reactions`), cada um com flag própria no padrão H1–H5 (`flagResolver`), permitindo
rollout gradual e rollback sem deploy:

| Evento (code) | Category | Gatilho (pattern/match) | Reações (occurrence → action) | Flag |
|---|---|---|---|---|
| `review_verdict_rejected` | review | code exact | 1 → `review_return_to_dev` (correctiveContext na mesma sessão; primitivas: `session_send`, `chat_notify`, `audit_log`) | `MOTOR_REVIEW_REJECTION_ENABLED` |
| `review_low_confidence` | review | code exact | 1 → `review_second_opinion` (próximo modelo da cadeia; primitivas: `session_create`, `audit_log`) · 2 → `chat_notify` | `MOTOR_REVIEW_SECOND_OPINION_ENABLED` |
| `review_citation_mismatch` | review | code exact | 1 → `review_second_opinion` · 2 → `audit_log` (citações fantasmas no prompt da 2ª opinião) | idem |
| `review_divergent_opinions` | review | code exact | 1 → `chat_notify_divergence` (mostra os dois lados) · 2 → `audit_log` | `MOTOR_REVIEW_ENABLED` |
| `review_chain_exhausted` | review | code exact | 1 → `review_fail_open` (primitivas: `audit_log`, `chat_notify`, `feed_event` — subtarefa segue, D2) | `MOTOR_REVIEW_ENABLED` |
| `review_outcome_regressed` | review | code exact | 1 → `calibration_record` (grava outcome; v1 sem ação corretiva automática) | `MOTOR_REVIEW_OUTCOMES_ENABLED` |

Ações novas seguem `CatalogAction` (primitivas + `onPartialFailure`); nenhuma é
terminal — bloqueio continua pertencendo exclusivamente ao caminho `worker_exhausted`
existente (D1), **exceto** (D1-rev, task-p2-1236) o esgotamento do teto dedicado de
rodadas de revisão, que encerra em bloqueio único durável `review_attempts_exhausted`
criado pelo `finishExecution` do repositório — não por ação do catálogo.

### 6.1 Operabilidade das flags pela tela de Configurações (tarefa catalogo-config-flags-revisao-1)

As quatro flags da tabela acima (`MOTOR_REVIEW_ENABLED`,
`MOTOR_REVIEW_OUTCOMES_ENABLED`, `MOTOR_REVIEW_SECOND_OPINION_ENABLED`,
`MOTOR_REVIEW_REJECTION_ENABLED`) estão registradas no catálogo canônico
(`projects/gerenteagentes/api/motor-configuracoes.catalog.ts`) e passaram a ser
operáveis pela aba CONFIGURAÇÕES da tela do gestor: grupo de itens boolean
(Switch para valor boolean), via `GET /gerenteagentes/configuracoes` /
`PUT /gerenteagentes/configuracoes` com perfil `admin`/`gerente`. O PUT aceita
boolean direto e substitui o UPDATE manual com `CAST('1' AS JSON)`; chaves fora
do catálogo continuam rejeitadas. Também operáveis pela mesma aba (registrados na
subtarefa 2 da mesma tarefa): `MOTOR_SUBTASK_REVIEW_ENABLED` (gate global da
execução revisora, D3) e as três flags H1–H5 ligadas em projeto_640 —
`governed_failure_analysis_terminal`, `governed_failure_analysis_model_fallback`,
`governed_failure_analysis_invalid_reply`. Nomes e semânticas dos itens são os do campo
`descricao` do catálogo (fonte única). Detalhe complementar da operação no painel:
PAINEL-CALIBRACAO-MODELOS.md §6.1.

- **Leitura sem cache ⇒ efeito imediato:** o resolver (`createGovernanceFlagResolver`) lê a tabela por decisão, sem restart nem redeploy.
- **Chaves que permanecem só no banco** (não expostas na tela), espelhando o comentário de fechamento de `motor-configuracoes.catalog.ts`: `deploy_additive_hotspots` + `deterministic_hotspot_merge` (par acoplado de deploy — lista estrutural editável via SQL/migration); `deploy_drain_threshold_minutes` (inteiro lido pelo drain policy/claim); `motor.geracao.modelos` (lista CSV de modelos, estrutura de dados não flag); demais pontos da família `governed_failure_*` (~19 chaves restantes: analysis_timeout, baseline_red, worker_exhausted, monitor_recovery_failed, deploy_*, promotion_conflict, queue_*, verification/subtask/analysis_terminal_failure, development_budget_exhausted, provider_config_unresolved, setup_*) mantidos fora para não inflar o bloco sem decisão da integração; `POSTDEPLOY_*` são exclusivamente env vars do processo (nenhuma linha em motor_configuracoes).

## 7. Decomposição em tarefas pequenas e verificáveis

Critérios do fatiamento (melhoria sobre a ideia original):
- **Funções puras primeiro**: cada verificação nasce como módulo sem I/O com suíte
  unitária própria — testável sem Console, sem banco, sem RabbitMQ (padrão que funcionou
  no `whatsapp-channel.ts`).
- **Cada tarefa é deployável isoladamente** atrás de flag (nada muda comportamento até a
  tarefa de wiring ligar o default).
- **Critério de aceite objetivo por tarefa**: testes verdes + comportamento determinístico
  demonstrável. Tarefa que não consegue descrever seu aceite em testes não é fatiável —
  essas viram a última tarefa, com o motor já revisando-as (meta: a camada de revisão
  audita as próprias tarefas que a constroem, a partir da T7).

| # | Tarefa | Escopo | Aceite objetivo |
|---|--------|--------|-----------------|
| T1 | Migration `motor_subtask_reviews` | Schema §5 via drizzle | Migration aplica/reverte em base local; `check` verde |
| T2 | Parser de veredito (V1) | `review/verdictParser.ts` + testes | Suíte cobre: formatos tolerantes, clamp, ausente→unavailable, confiança null |
| T3 | Grounding check (V2) | `review/citationCheck.ts` + testes | Citação válida/inválida/arquivo fora/normalização/sem-código (relatório) |
| T4 | Cobertura + esforço (V3, V4) | `review/structuralChecks.ts` + testes | Contagem de critérios; flag de esforço por tabela de limiares |
| T5 | Resolver de rodada (V6) | `review/resolveReviewRound.ts` + testes | Desempate, teto 2, 1 modelo só, 2ª indisponível, rebaixamentos |
| T6 ✅ | `SubtaskReviewRunner` | Sessão Console + cadeia ANALYST (mesma query do start.ts) + retry 3×/modelo + prompt builder (régua V5 + critérios + PONTOS_DE_INCERTEZA) | Testes com `consoleApi` stub: cadeia esgotada→unavailable; cooldown respeitado |
| T7 | Loop no `WorkerLauncher` | Parâmetro `runAnalystReview`, bloco entre gate e sucesso, texto "corrija ou justifique" no `CORREÇÃO OBRIGATÓRIA` | Teste do loop: reprovação→correctiveContext→nova tentativa; aprovação→sucesso; unavailable→fail-open |
| T8 | Wiring no `SubtaskExecutionConsumer` + auditoria | Callback (independente de `noCode`, D3), chat/feed/operationLogger, flags | Smoke: subtarefa com e sem código passa pela revisão; registros nos 3 destinos |
| T9 | Catálogo (eventos/reações §6) | Seed migration + flagResolver por ponto | Eventos classificam e disparam as ações esperadas em teste de integração do catálogo |
| T10 | Reconciliador de outcomes (V7) | `outcomeSignals.ts` (puras) + `ReviewOutcomeReconciler` | Testes por sinal (revert, interseção de retrabalho, deploy, blocker, gate); reconciliador idempotente |
| T11 | Calibração visível (V8) | Query agregada + exibição no Mapa de agentes/painel | Números batem com fixture conhecido; endpoint/tela documentados |
| T12 | `PONTOS_DE_INCERTEZA` no DEV (D8) | Prompt resolver DEV + injeção no prompt de revisão | Protocolo parseado e injetado; sem seção → comportamento atual |

Dependências: T1 ← (T6, T8, T10); T2–T5 ← T6/T7 (puras, paralelizáveis entre si);
T7 ← T8; T9 independente (pode entrar cedo); T10 ← T1; T11 ← T10; T12 ← T6.

Ordem sugerida: **T1 → T2/T3/T4 (paralelas, modelos locais ok — puras) → T5 → T6 → T9 →
T7 → T8 → T12 → T10 → T11**.

### Status de implementação (registro vivo)

- **T6 ✅ implementada (2026-12-07, tarefa 1211)** — módulo
  `motor-v3/src/review/SubtaskReviewRunner.ts`: sessão revisora no Console com a
  cadeia ANALYST do projeto (mesma query do `start.ts`, cooldown excluído e
  registrado no padrão `start.ts`), **orçamento de tentativas
  `MOTOR_REVIEW_ATTEMPTS_PER_MODEL` = 3 por modelo (D1)**, 2ª opinião gated por
  `MOTOR_REVIEW_SECOND_OPINION_ENABLED` (T5), registro da rodada em
  `motor_subtask_reviews` + `motor_agent_sessions` com close_reason
  `review_approved | review_rejected | review_unavailable` e eventos §6
  best-effort. Gate global exposto por `isSubtaskReviewEnabled(db)` em
  `src/review/reviewFlags.ts` (`MOTOR_SUBTASK_REVIEW_ENABLED`, padrão H1–H5 via
  `createGovernanceFlagResolver`: flag habilitada = `true`; ausência, valor
  ilegível ou erro de leitura = `false`, fail-safe). **Deploy isolado inerte:**
  nenhum call-site de produção fora de `src/review/` — o wiring liga o gate nas
  tarefas T7/T8. Integração das 4 rotas canônicas (aprovado direto, reprovado,
  unavailable por cadeia esgotada, aprovado após 2ª opinião divergente) em
  `test/review-runner-integration.test.ts`.

- **T8 ✅ implementada (2026-12-07, tarefa 1213)** — wiring da revisão no
  pipeline real, independente de `noCode` (D3):
  - **Ponto exato do wiring:** `SubtaskExecutionConsumer.handle()`
    (`motor-v3/src/execution/SubtaskExecutionConsumer.ts`), após a revalidação
    do lease DEV e antes de `worker.executeTask`: o gate global
    `isSubtaskReviewEnabled(this.db)` (`src/review/reviewFlags.ts`) é lido SEM
    cache; desligado → o callback nem é construído e o `executeTask` recebe
    exatamente os argumentos de sempre (paridade byte a byte). Ligado →
    `buildAnalystReviewCallback` monta `createReviewWiringCallback`
    (`src/review/reviewWiring.ts`) com o runner REAL
    (`buildSubtaskReviewRunner`, T6) e auditoria
    `{ log: operationLogger, recordEvent, humanNotifier }`; o callback é
    injetado como **10º argumento** de `executeTask` (T7). Com
    `completion_kind` legado `null`, o 9º argumento é passado como `null`
    explícito para o callback nunca deslocar de posição.
    `acceptanceCriteria` e `analystAgentId` do execution são injetados no
    config do wiring (precedência sobre o `PrimitiveContext`; analista ausente
    → default `'motor-review'`, nunca o agente DEV).
  - **D3 — toda subtarefa é revisada:** o `WorkerLauncher` (T7) chama o
    callback com `materialKind='diff'` no bloco gate→sucesso (git diff real do
    worktree via `collectGitDiffMaterial`) e com `materialKind='relatorio'`
    nas saídas antecipadas sem diff (`external_operation`/`no_code_change`/
    `::NO_CHANGES::`), revisando o relatório do DEV.
  - **Flags (rollback sem deploy, padrão H1–H5 via
    `createGovernanceFlagResolver`):** global
    `MOTOR_SUBTASK_REVIEW_ENABLED` (ausente/ilegível/erro de leitura =
    desligado, fail-safe); por ponto `MOTOR_REVIEW_REJECTION_ENABLED`
    (rejeição), `MOTOR_REVIEW_SECOND_OPINION_ENABLED` (2ª opinião, runner) e
    as flags dos eventos §6 (emissor T9).
  - **Semântica reprovado→unavailable:** com
    `MOTOR_REVIEW_REJECTION_ENABLED` desligada, o veredito REAL `reprovado`
    é persistido na tabela e nos 3 destinos, mas o launcher recebe
    `{ verdict: 'unavailable', error: 'MOTOR_REVIEW_REJECTION_ENABLED desativada',
    warnings: ['rejeicao_desativada'] }` — a subtarefa segue, não bloqueia
    (rollback da rejeição sem deploy).
  - **Auditoria por rodada nos 3 destinos (D2, melhor-esforço):**
    `motor_operation_log` (operationId PRÓPRIO da revisão, distinto do
    pipeline; `primitive_code='analyst_review'`,
    `message_type='review_audit'`, sequence = rodada), `tarefa_eventos`
    (evento `subtask_review_recorded`) e `tarefa_chats` (resumo legível
    deduplicado pelo marcador `[review-<subtaskId>-<round>]`). Falha de
    auditoria vira warning canônico (`audit_*_failed`) e NUNCA altera o
    veredito.
  - **Smoke de aceite:** `test/review-wiring-smoke-integration.test.ts`
    (consumer REAL + runner REAL + git diff real em worktree temporário +
    ports reais de auditoria sobre pool fake capturando SQL; worker-capture
    reproduz o contrato do launcher): subtarefa COM código, SEM código
    (relatório, D3), legado `null` com gate ligado, paridade flag-off
    (inclusive erro de leitura da flag) e reprovação com flag de rejeição
    desligada.
  - **Limitações documentadas (v1):** sessões recuperadas via
    `recoverCompletedTask` permanecem SEM revisão (o callback não é injetado
    no caminho de recuperação); legado `completion_kind null` só é revisado
    com o gate global ligado (com gate desligado, paridade total com o fluxo
    atual); `PONTOS_DE_INCERTEZA` não entram no prompt de revisão — dependem
    da T12.
- **D1-rev ✅ implementada (2026-12-08, tarefa task-p2-1236)** — política
  explícita de orçamento de tentativas de revisão (substitui o "sem teto
  próprio" original de D1; ver tabela §2):
  - **Shared:** `motor-v3/src/shared/reviewAttemptsBudget.ts` define a
    constante única `REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON =
    'review_attempts_exhausted'` (quem conta e quem consome compartilham a
    decisão — padrão das recorrências registradas em MEMORY) e
    `buildReviewRebriefLines` (ensina ao DEV o protocolo exigido pelo gate:
    `::DONE::`/`::NO_CHANGES::`, evidência, justificativa de fingerprint).
  - **Contador dedicado:** `WorkerLauncher` lê `reviewMaxAttempts` (config
    explícita > env `MOTOR_REVIEW_MAX_ATTEMPTS` > default 2; zero/ilegível cai
    no default). Cada reprovação **estorna a tentativa do while** (o re-work de
    revisão não consome o orçamento de correção do DEV), envia **re-brief
    corretivo à mesma sessão** e registra a rodada; atingido o teto, o run
    encerra em **falha única** cujo erro canônico começa pela constante e traz
    o **veredito pendente** (resumo, rodadas, teto, modelo) — nunca loop
    silencioso. Vale para as 4 saídas de revisão (diff e as 3 sem diff).
  - **Persistência:** migration `0123_review_attempts_budget` cria
    `motor_subtask_review_attempts` (uma linha por rodada: `subtarefa_id` lógico
    sem FK, `execution_id`, `round`, `model` nullable, `outcome
    'approved'|'rejected'|'unavailable'` varchar(20), `feedback`, `created_at`;
    PK + `idx_subtarefa`, sem UNIQUE — deduplicação é do consumidor; rollback =
    `DROP TABLE IF EXISTS`).
  - **Bloqueio durável distinto:** `DevelopmentExecutionRepository.finishExecution`
    reconhece o esgotamento pela constante (`review.blockReason` ou prefixo do
    erro) **antes** da regex genérica de `worker_exhausted` e persiste bloqueio
    único com `block_reason='review_attempts_exhausted'`, `block_excerpt` com o
    veredito pendente estruturado e `recommendedAction` própria;
    `blockerChatAlert` renderiza **título específico de revisão** na primeira
    linha do alerta ao operador. Os dois padrões são mutuamente exclusivos —
    nenhum motivo existente foi renomeado ou capturado.
  - **Inalterado:** D2 fail-open (`unavailable` não consome nada), paridade
    sem-callback, gates de flag (§6/T8), semântica de fingerprint.
  - **Testes:** `worker-launcher-review-attempts-budget.test.ts` (loop/estorno/
    re-brief), `worker-launcher-analyst-review.test.ts` (política configurável:
    env, precedência de config, fallback, re-brief por reprovação com
    maxAttempts=1), `review-attempts-exhausted-block.test.ts` (repository →
    bloqueio durável distinto), `review-attempts-exhausted-chat-alert.test.ts`
    (texto/ação/nao-regressão do alerta) e
    `review-attempts-budget-migration-0123-mysql.test.ts` (suíte de ambiente,
    MySQL real: schema, índices, boundaries e rollback).

- **Reversões registradas ✅ implementada (2026-12-25, tarefa
  `reversao-formalizada-tarefas-deployadas-1`, subtarefas 2373–2378)** —
  caminho formalizado para registrar o fato de reversão dentro da própria
  aplicação:
  - **Registro:** tabela `reversoes_registradas` (migration
    `0144_reversoes_registradas.sql`, aditiva/idempotente) persiste quem,
    quando, motivo e sha opcional; endpoint + validação em
    `api/reversoes-registrada.service.ts` /
    `api/reversoes-registradas.controller.ts` / `api/reversoes-registradas.ts`
    (contrato documentado em `CONTRATOS_API.md`) e UI mínima no Mapa de
    Agentes (`screens/OperationMapScreen.tsx`).
  - **Reavaliação imediata:** sinal V7 sexto `registered_reversal`
    (`motor-v3/src/review/outcomeSignals.ts` +
    `review/ReversionsRepository.ts`) consumido por
    `ReviewOutcomeReconciler.reconcileRegisteredReversal`, que ignora o cutoff
    de maturidade e escreve exclusivamente por CAS.
  - **Distinção obrigatória:** reversão registrada ≠ rollback técnico executado
    pela app — nenhuma rota desta entrega dispara deploy/rollback; o registro é
    apenas do fato e da reavaliação dos outcomes das revisões vinculadas.
  - **Data de corte para análise histórica da Calibração: 2026-12-25** — antes
    desse marco não existia caminho imediato de registro/reavaliação dentro da
    app; análises históricas de taxas de sobrevivência devem tratar a data como
    início da cobertura completa (ver §8).
  - **Testes:** suítes de ambiente MySQL
    `reversoes-registradas-migration-0144-mysql.test.ts` e
    `reversoes-registradas-smoke-reavaliacao-mysql.test.ts` (registro →
    reavaliação imediata), além dos unitários em `motor-v3/test/`
    (`review-outcome-signals.test.ts`, `review-outcome-reconciler.test.ts`) e
    `api/__tests__/reversoes-registrada*.spec.ts` +
    `screens/OperationMapScreen.reversao-registro.test.tsx`.

### Visualização dos resultados da revisão no detalhe da tarefa (task-p2-1379)

- **Endpoint novo ✅ implementado (subtarefa 2438)** — módulo puro
  `projects/gerenteagentes/api/subtask-verificacao.ts`: SQL canônica sobre
  `motor_subtask_reviews` para UMA subtarefa via junção lógica
  `(subtarefas.tarefa_id = :id) AND (subtarefas.seq = :seq)` (`subtarefa_id`
  é referência LÓGICA sem FK física — decisão 2 do cabeçalho da migration
  0119). Parâmetros via placeholders drizzle; zero linhas casando ⇒ array
  vazio (nunca erro), desejado tanto para "subtarefa nunca verificada" quanto
  para "task/subtarefa não existe". Ordenação estável round → opinion_index.
  Tenant-scoping implícito na conexão do projeto (`dbDoMotor()`).
- **Rota HTTP:** `GET /api/gerenteagentes/tarefas/:id/subtarefas/:seq/verificacao`
  retorna as rodadas/opiniões registradas pela revisão pós-subtarefa
  (`MOTOR_SUBTASK_REVIEW_ENABLED`). Espelhado no mock e2e de paridade
  (`apps/web/e2e/mapa-agentes-cockpit-mock-api.ts`, função
  `verificacaoSubtaskMock`) com o mesmo contrato snake_case/camelCase que a UI
  consome.
- **Botão ✅ implementado (subtarefa 2438):**
  `projects/gerenteagentes/screens/OperationMapScreen.tsx` renderiza, dentro
  do detalhe da tarefa (aba Execução), o botão **“Ver resultado da
  verificação”** por subtarefa — visível apenas quando a subtarefa está em
  status `completed|verified` E possui reviews persistidas
  (`reviewCount > 0` no payload de motor-detail). O clique abre um diálogo
  (`dialog-verificacao`) que carrega via `openVerification` as rodadas:
  veredito efetivo por rodada, chip de opiniões divergentes, modelo,
  confiança, resumo, razões e orientação (guidance) por opinião, além do
  outcome na rodada final. Estado vazio tratado sem erro
  (“Nenhuma verificação registrada para esta subtarefa”).
- **⚠️ Distinção obrigatória pós-subtarefa × pós-deploy:** este endpoint/botão
  exibem EXCLUSIVAMENTE a revisão do analista ao fim de cada subtarefa (T6–T8,
  §7 acima; tabela `motor_subtask_reviews`). NÃO confundir com a verificação
  PÓS-DEPLOY (monitor posdeploy / `verificacoes-pos-deploy`, prompt gerenciado
  `monitor.verificacao_pos_deploy`, docs POSTDEPLOY-*): ela avalia o deploy já
  publicado e tem rota/UI próprias. Nenhum dado de verificação pós-deploy entra
  neste módulo nem neste botão.
- **Testes:** suíte de telas em
  `projects/gerenteagentes/screens/__tests__/OperationMapScreen.test.tsx`
  (descrição “resultado da verificação da subtarefa”): presença condicional do
  botão, carregamento das rodadas no diálogo (veredito efetivo,
  divergência/confiança/modelo/resumo/razões/orientação/outcome) e estado
  vazio — fluxo ponta-a-ponta validado com mock.

## 8. Riscos e mitigação

| Risco | Mitigação |
|-------|-----------|
| Camada nova trava o motor | D2 fail-open + todas as ações não-terminais + flag global + flags por ponto (rollback sem deploy) |
| Custo/tempo extra por subtarefa | 2ª opinião só em caso fraco; revisão ~2–10 min; monitorar via `motor_subtask_reviews` |
| Confiança autoavaliada inflada (modelo local) | V2/V3/V4 rebaixam mecanicamente; V8 calibra e no futuro corrige limiares por modelo |
| Sobrevivência inflada por viés de seleção enquanto a reversão não for mecanismo da própria app (tarefa `reversao-formalizada-tarefas-deployadas-1`; registro vivo em §7 "Status de implementação" e V7; cross-referência nos docs correlatos de Calibração) | Registro formal de reversões em `reversoes_registradas` (migration 0144): endpoint + UI mínima registram o fato (quem/quando/motivo/sha); sinal 6 (`registered_reversal`, task subtarefa 2375/3) consome a tabela como fonte determinística e dispara **reavaliação imediata** dos outcomes das revisões aprovadas vinculadas à tarefa/subtarefa revertida — ignorando o cutoff de maturidade (`ReviewOutcomeReconciler.reconcileRegisteredReversal`), com escrita exclusivamente por CAS. Reversão registrada != rollback técnico executado pela app (fora do escopo inicial). **Data de corte para análise histórica da Calibração:** registros anteriores a 2026-12-25 não foram passados pelo caminho imediato; análises históricas devem tratar esse marco como início da cobertura completa.
| Grounding check falso-negativo (trecho reformatado) | Normalização tolerante + política só rebaixa confiança (nunca reprova sozinha) |
| Loop infinito DEV↔analista | D1-rev: teto dedicado de rodadas de revisão (`MOTOR_REVIEW_MAX_ATTEMPTS`, default 2) + timeout global; reprovação não consome tentativas de correção do DEV e esgotamento vira bloqueio durável legível (`review_attempts_exhausted`), nunca loop silencioso |

## 9. Fora de escopo da v1

- Política automática de reordenação da cadeia por calibração (V8 só registra/exibe).
- Selfconsistency (N amostras) — ferramenta futura do monitor, se os dados pedirem.
- Mudança no fluxo de análise/planejamento (revisão é só pós-DEV).
