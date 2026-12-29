# Política de Capacidade por Provider — motor-v3

- **Status:** vigente (código mergeado; este arquivo é a fonte canônica da política)
- **Última atualização:** 2026-12-28 — task-p2-1381 (§9 re-check obrigatório no fallback que cruza provider; §10 persistência do par efetivo da análise)
- **Linhagem:** `539b4e1b` (gate no claim + cadeia single-pass), `2554707b` (propagação reserved→runner, `orderChainFromReserved`), `2ef98d25` (gate no avanço sequencial), task-p2-1240 (gate na escalada — hooks `decideEscalationCapacity` / `parkSubtaskForProviderCapacityWait` / `EscalationCapacityHook`), task-p2-1381 (`recheckAnalystFallbackCapacity` + `persistEffectiveAnalysisPair`, §§9–10), precedentes de análise `task-p2-1239` e revisão `task-p2-1234/1235`.

> Obs.: os merges citados acima referenciavam este arquivo nas mensagens de commit, mas ele nunca havia sido commitado no monorepo. Este documento foi escrito a partir do código vigente (não de intenção de projeto): toda afirmação abaixo tem correspondência em função/arquivo reais do `motor-v3`.

> **Fronteira (task-p2-1272, 2026-12-11):** o dreno com fila de integração ([`docs/DRENO-FILA-INTEGRACAO.md`](../docs/DRENO-FILA-INTEGRACAO.md)) **não altera esta política de capacidade**. Os motivos de espera `'deploy_drain'`/`'deploy_swap'` continuam waits globais da §4.1, avaliados à margem da cadeia de provider: `selectProviderChainPair`, cotas por fase, reserva reserved→runner e retomada do §6 permanecem exatamente como descrito aqui. Qualquer menção a capacidade no doc de dreno é nota de fronteira, não mudança.

---

## 1. Invariante central

**Só entra em execução quem teve a cota contada, e quem conta é quem executa.**

A cota de um provider é avaliada, reservada e consumida dentro do MESMO domínio transacional, ANTES de qualquer sessão ser aberta. Não existe caminho que coloca subtarefa em `running` (claim, avanço sequencial, escalada de tentativas) sem passar por `selectProviderChainPair` quando há cadeia configurada. Violações dessa invariante são a assinatura da classe de incidente "contar por uma porta, usar por outra" (tabela na §8).

## 2. Superfície de dados

| Objeto | Papel na política |
|---|---|
| `project_model_selection` (`project_slug`, `tipo='DEV'`, `enabled`, `ordem`, `model`, `provider`) | cadeia do projeto: ordem relativa canônica e par modelo→provider |
| `motor_provider_limits` (`limite_execucao_total`, `limite_analises`, `limite_desenvolvimento`, `limite_revisoes`) | cota por provider; linha travada `FOR UPDATE` dentro da transação da decisão |
| `motor_configuracoes` (`motor.max_workers`, `motor.max_workers_per_project`) | tetos global e por projeto, avaliados ANTES da cadeia no claim |
| `motor_active_executions` | leases vivas por fase (`analysis`/`development`/`monitor`/`postdeploy_monitor`/`review`), com `model`/`provider` |
| `subtarefas.provider` | provider contado da execução DEV; entra na contagem `development_count` (status `running`/`delivered`/`verifying`) |
| `task_runtime_facts` + leases | contagem de análise (UNIÃO deduplicada por tarefa — task-p2-1239: a vaga conta desde a RESERVA, não desde `analysis_started_at`) |
| `motor_execution_wait_queue` + `task_runtime_facts` (`capacity_wait_*`) | espera de capacidade persistida (motivo, `capacity_wait_retry_at` p/ damping, `capacity_wait_alert_at` p/ alerta durável) |
| `motor_model_cooldown` | modelo em cooldown não é despachável (pares em cooldown saem da avaliação da cadeia) |

## 3. A cadeia: seleção single-pass (`src/execution/ProviderCapacity.ts`)

`selectProviderChainPair(connection, chain, phase)` percorre a cadeia **uma única vez, na `ordem` configurada, sem wrap-around**, e devolve um de quatro destinos:

1. **`selected {model, provider}`** — primeiro par habilitado, fora de cooldown, com provider derivável e com cota em `providerCapacityDecision`. Despachar com o par efetivo retornado.
2. **`provider_limit {provider, limitValue}`** — existem pares acionáveis, mas **todos** os provedores da cadeia estão saturados → espera recuperável `provider_limit` (persistida no primeiro provedor avaliado).
3. **`unresolved_provider {models}`** — há modelo habilitado fora de cooldown **sem provider derivável** e nenhum par acionável → **erro de configuração DURÁVEL**. Provider NULL nunca isenta o gate (regra de ouro): o dispatch é rejeitado com bloqueio explícito, nunca segue às cegas.
4. **`defer_chain`** — nada a decidir por provider (cadeia vazia ou toda em cooldown) → o chamador segue o fluxo existente (cooldown/terminal).

Detalhes:

- **Provider efetivo do par** (`derivePairProvider`): coluna `provider` da seleção; ausente → prefixo `org/model` (`providerFromModel`).
- **Cota do provider** (`providerCapacityDecision`): saturado se `total >= limite_execucao_total` ou `fase >= limite_da_fase` (análise+desenvolvimento+monitor+revisão somam no total; revisões contam no total — task-p2-1234). Sem linha em `motor_provider_limits` → sem teto (legado). O teto efetivo do provider é, na prática, **min(global, provider)**: os tetos global/projeto (`motor_configuracoes`) são verificados antes, e o teto do provider depois — vale o mais restritivo.
- **Sem par configurado (provider NULL legado, cadeia vazia)**: `defer_chain` preserva o comportamento histórico — a política NÃO introduce gate onde nunca houve cadeia.

## 4. Onde o gate vale (todos os caminhos que colocam subtarefa em `running`)

### 4.1 Claim (`TASK_READY_FOR_PROGRAMMING` → `reserveNextSubtask`, `src/execution/DevelopmentExecutionRepository.ts`)

Ordem exata dentro da transação: **global** (`motor.max_workers`) → **projeto** (`motor.max_workers_per_project`) → **cadeia** (`selectProviderChainPair` phase `'development'`). Sem cota global/projeto → wait `global_limit`/`project_limit`; cadeia toda saturada → wait `provider_limit`; `unresolved_provider` → `recordProviderConfigUnresolvedBlock` (`src/execution/ProviderConfigBlock.ts`) + evento JSON `provider_config_unresolved`, commit do bloqueio, sem dispatch. Com `selected`, o payload da mensagem carrega **`reservedModel`/`reservedProvider`** do par efetivo.

### 4.2 Avanço sequencial (`reserveNextSubtaskInTransaction`, chamado por `completeVerification` e `completeNoCodeExecution`)

O MESMO `selectProviderChainPair` reavalia a cadeia antes de despachar a sucessora (regressão 2026-12-07, subtarefa 1957: o avanço ignorava a cadeia e ocupava par sem cota). Sem cota → a próxima subtarefa **permanece `pending`** com wait/bloco durável persistido na MESMA transação e o retorno é **`'held'`** ("existe próxima, mas retida" — nunca terminal; evento `sequential_advance_capacity_held`). Com cota → payload propaga `reservedModel`/`reservedProvider` idêntico ao claim.

### 4.3 Escalada do runner (tentativas pós-falha) — §5 abaixo.

### 4.4 Fases irmãs (referência)

Análise usa `selectProviderChainPair` phase `'analysis'` (`src/coordinator/MySqlTaskCoordinatorRepository.ts`); revisão usa phase `'review'` com leases `motor_active_executions` `phase='review'` (`src/review/SubtaskReviewRunner.ts`, `src/execution/ReviewExecutionLease.ts` — lineage task-p2-1234/1235). A política de cadeia é única; o que muda é a fase da contagem.

### 4.5 Revisão do plano (funcionalidade revisao-de-plano-analista, task-p2-1398)

A sessão do **revisor de plano** tem fase PRÓPRIA: leases em `motor_active_executions.phase = 'plan_review'`
(`src/review/PlanReviewExecutionLease.ts`) e espera durável gravada como
task_runtime_facts.capacity_wait_phase = 'plan_review'. NÃO reaproveita nem `'monitor'`
(semântica de missão de bloqueio) nem `'review'` (revisão de subtarefa).

DECISÃO DE CONTAGEM (registrada em código no doc-block de ProviderCapacity.ts):
revisão de plano é revisão DO ANALISTA → contas no MESMO bucket das fases irmãs:
leases vivos phase IN ('review', 'plan_review') somam em review_count, regidos por
limite_revisoes E pelo limite_execucao_total compartilhado. Saturação gera capacity_wait
durável com phase 'plan_review' (ENUM ampliado pela migration 0152_capacity_wait_phase_plan_review.sql;
espera retomada level-triggered quando um lease expira — a varredura canônica
ActiveExecutionSweeper recolhe plan_review vencidos junto dos demais reviewers,
SELECT+DELETE+wake na mesma transação).


### 4.6 Testes de referência da fase plan_review (task-p2-1398 subtarefa 1)

- `motor-v3/test/review-capacity-gate-1979.test.ts` — lease vivo phase='plan_review' ocupa vaga em limite_revisoes e no limite_execucao_total; release devolve a vaga; SQL de review_count é IN ('review','plan_review').
- `motor-v3/test/orphan-capacity-review-wait-resume.test.ts` — varredura canônica: leases 'plan_review' vencidos são removidos por ActiveExecutionSweeper na MESMA transação do wake dos waiters (SELECT+DELETE+wake), padrão idêntico à regra 'review'.
- Migration `migrations/0152_capacity_wait_phase_plan_review.sql` + journal idx 153 ampliam o ENUM capacity_wait_phase com 'plan_review' (espera durável, espelho de 0125); rollback documentado no header.

## 5. Escalada do runner (tentativas pós-falha) — task-p2-1240

**Problema resolvido:** o loop de tentativas do `WorkerLauncher` (`src/worker-launcher/WorkerLauncher.ts`) pegava `candidates[attempts]` e abria sessão direto — após falha de um modelo, a cascata pulava para o próximo da cadeia **sem nenhuma consulta de cota**, estourando provider no limite (evidência: subtarefas 1957/1958 e a corrida do runner vista ao vivo em 08/12). A regra abaixo está implementada e é o comportamento vigente.

### 5.1 Injeção do hook (paridade posicional, sem regressão)

`SubtaskExecutionConsumer` constrói um `EscalationCapacityHook` e o injeta como **argumento final opcional** de `executeTask` apenas quando existe **semente de provider contado**: `COALESCE(payload.reservedProvider → subtarefas.provider)` e repositório capaz (`decideEscalationCapacity` + `getDevelopmentModelChainPairs`).

- **Sem semente** (mensagem antiga sem `reservedModel`/`reservedProvider`, legado sem cadeia): o hook **não é construído**, `executeTask` recebe exatamente os argumentos de sempre e o loop segue **byte a byte** o comportamento histórico.
- O hook carrega `countedProvider` (provider atualmente contado), `providerOf` (resolvedor do provider efetivo do candidato: coluna `provider` da cadeia via `getDevelopmentModelChainPairs` ?? prefixo `org/model`) e `decide` (a transação de decisão).

### 5.2 Gate pré-start no loop de tentativas

Antes de `attempts++` e de qualquer `createSession`, cada tentativa cujo **provider efetivo do candidato difere do contado** passa por `decideEscalationCapacity` — uma única transação MySQL que reconta a **sub-cadeia a partir do candidato** (`candidates.slice(attempts)`, preservando a ordem relativa do fixed start já aplicado por `orderChainFromReserved`) com o mesmo `selectProviderChainPair` do claim. Modelo fora da configuração (legado/removido no meio da execução) fica de fora da avaliação. Destinos:

| Destino | Comportamento do loop | Efeito no banco |
|---|---|---|
| **`selected`** | segue com o par retornado (o launcher pode inclusive usar `decision.model` se diferir do candidato) e **atualiza `escalationCountedProvider`** | na MESMA transação da contagem: `motor_active_executions` (`model`/`provider` da lease DEV) + `subtarefas.provider` gravados **antes do start da sessão** — zero janela entre contar e usar |
| **`provider_hold`** (todos os providers da sub-cadeia saturados) | **retorna imediatamente**: NÃO lança sessão, **NÃO consome tentativa** (o `attempts` corrente não é incrementado), NÃO passa por `recordModelFailure`, NÃO publica `SUBTASK_EXECUTION_FAILED`; sai com `result.providerHold = {reason:'provider_limit', provider, limitValue}` | nada na transação da decisão (rollback); o park é do consumidor (§5.3) |
| **`unresolved_hold`** (provider não derivável em execução) | same pattern de saída, com `result.providerHold = {reason:'unresolved_provider'}` | **na transação da decisão**: bloqueio durável `provider_config_unresolved` + `subtarefas` → `pending` com `provider=NULL` + DELETE da lease DEV + wake dos waiters; evento JSON `provider_config_unresolved`. Retomada conduzida pelo `TaskUnblockedConsumer` quando o operador resolver a configuração |
| **`defer_chain`** | segue o comportamento histórico com o candidato (pares em cooldown/fora da config) | nada (rollback) |

Auditoria: quando o provider **efetivo difere do reservado** (`selected` com outro provider), é publicado o evento estruturado **`provider_model_mismatch`** (reservado × efetivo; mesmo molde canônico de `src/analysis/ProviderModelMismatchAlert.ts` — console JSON, sem tabela nova).

O `heartbeatDevelopmentLease` (que antes reescrevia model/provider da lease DEPOIS que a sessão escalada já estava rodando — contagem a posteriori) passa a ser **apenas renovação de TTL** nesta trajetória: a troca de par já foi contada e gravada por `decideEscalationCapacity` antes do start.

### 5.3 Park `provider_limit` (consumidor)

`result.providerHold` é roteado por `handleProviderHold` (`SubtaskExecutionConsumer.ts`), ANTES de qualquer tratamento de falha:

- **`provider_limit`** → `parkSubtaskForProviderCapacityWait`: precedência exata do park de cooldown + liberação de lease com wake, numa só transação — `subtarefas` `running→pending` com `provider=NULL`, wait `provider_limit` persistido (`motor_execution_wait_queue` + `task_runtime_facts`), DELETE da lease DEV, `wakeCapacityWaiters` (a cota que ESTA execução devolve fica imediatamente visível aos esperantes) e realtime `subtask.status.changed`. **Nenhum FAILED é publicado.** Idempotente: subtarefa não-`running` ou sessão DEV ativa com vínculo real → `false`, nada muda. Sessões de attempts anteriores já encerrados pelo próprio loop são fechadas antes do park (o guard protege execução concorrente, não resíduo).
- **`unresolved_provider`** → bloqueio + pending + lease removida já persistidos na transação da decisão; o consumidor só fecha a sessão residual e audita (`reasonCode: 'provider_config_unresolved'`).

### 5.4 Retomada

A subtarefa parked volta como qualquer wait de capacidade: **edge-triggered** (`wakeCapacityWaiters` na liberação de vaga) **e level-triggered** (`OrphanCapacityQueueReconciler.resumeCapacityLimitWaits` — reavalia a cadeia inteira contra a capacidade atual em ciclo periódico, com damping ~2min via `capacity_wait_retry_at` e alerta durável único após ~30min via `capacity_wait_alert_at`). Na retomada, o claim re-derivado reaplica `orderChainFromReserved` e o ciclo recomeça — sem herdar decisões antigas.

### 5.5 O que NÃO mudou (preservado de propósito)

- Failover de erro/429/cooldown por `recordModelFailure` + `motor_model_cooldown` continua igual; o gate é **antes do start**, não substituição do loop.
- Mesma tentativa no MESMO provider do contado não consulta `decide` (nunca dobra a contagem).
- Sem cadeia configurada / provider NULL legado / mensagem sem `reservedModel`: fluxo histórico intacto.
- Avanço sequencial (`'held'`) e claim (§4.1/§4.2) seguem exatamente os merges de 07/12 — cobertos por regressão.

### 5.6 Testes de referência

- `motor-v3/test/escalation-capacity-repository.test.ts` — `decideEscalationCapacity` (selected/provider_hold/unresolved/defer) e `parkSubtaskForProviderCapacityWait`.
- `motor-v3/test/worker-launcher.test.ts` — loop com/sem hook; hold não consome tentativa nem publica falha.
- `motor-v3/test/subtask-execution-consumer.test.ts` — construção do hook (semente COALESCE), roteamento do `providerHold`.
- `motor-v3/test/provider-chain-escalation-gate.test.ts` — regressão MySQL real (task-p2-1240/ST2): (A) retenção + park com retomada persistida e nenhuma sessão do destino; (B) cota livre → lease+subtarefa atualizadas ANTES do start (evidência capturada dentro do `createSession`) + `provider_model_mismatch`; (C) legado sem hook e sem linha de limite → nada retido; (D) same-provider → `decide` nunca consultado, contagem não dobra.

## 6. Espera e starvation

Nenhuma espera por recurso compartilhado confia exclusivamente em evento: todo wait (`provider_limit`, `global_limit`, `project_limit`, `model_cooldown`, `review_capacity_wait`) tem retomada **level-triggered** pelo `OrphanCapacityQueueReconciler`, porque o dono do recurso pode morrer sem emitir o evento de liberação (incidente de 2026-12-04: worker morto 00:50 UTC → tarefas parked a noite toda com health OK).

## 7. Destravamento operacional

- Wait de capacidade preso: `POST /api/motor/task/:id/enqueue` (reavalia o reason e drena o portão) — **nunca SQL direto**.
- `provider_config_unresolved`: corrigir `project_model_selection.provider` (ou o prefixo `org/model` do modelo) e resolver o bloqueio; a retomada é conduzida pelo `TaskUnblockedConsumer`.

## 8. Recorrências da classe "contar por uma porta, usar por outra"

| # | Incidente | Assinatura | Diagnóstico rápido |
|---|---|---|---|
| 1 | **truncate 1902** (2026-12-07) | quem gravava `resultado` cortava por caracteres (`slice(60_000)`) numa coluna medida em **bytes** → `Data too long` em loop, sessão zumbi segurando capacidade DEV | motor "parado" + loop `Data too long` no log da API; `subtarefas running` sem linha em `motor_active_executions` |
| 2 | **wake 1070** (2026-11-27) | wake de capacidade herdava `correlationId` da tarefa-fonte → chave de outbox colidia com SER já publicado → tarefa órfã | "Dispatch adiado — pipeline não drenado" a cada 5min; `ER_DUP_ENTRY` em `motor_outbox_logical_key_unique` |
| 3 | **gate 1957** (2026-12-07) | gate de cadeia entrou só no CLAIM; o avanço SEQUENCIAL despachava no par 1 sem cota | subtarefa `running` com `subtarefas.provider` NULL logo após um `verified` irmão |
| 4 | **base 3678** (2026-12-08) | re-preparo de worktree devolvia `baseCommit = HEAD` (a própria entrega) e o gate de entrega commitada se autocancelava no retry | diff/merge já no worktree + bloqueio "não alterou o worktree" em re-execução; `workspace_base_commit == HEAD` da branch a1 |
| 5 | **unblock 1234/3677** (2026-12-07) | gate de entrega commitada validava só o caminho `baseline_fix` (`isDeliveredCommittedBase` exigia HEAD==base); a sessão DEV recuperada entregava e era barrada | subtarefa com merge entregue em sessão DEV recuperada bloqueada `worker_exhausted` em tentativas que só validaram (corrigido por `hasCommittedDelivery`, `f1f40045`/`18f55c98`) |
| 6 | **escalada 1240** (esta) | gate no claim e no sequencial, mas o loop de tentativas abria sessão no próximo da cadeia sem cota; heartbeat reescrevia a lease a posteriori | execução DEV que muda de provider no meio sem `subtarefas.provider`/lease atualizados **antes** do start; `provider_model_mismatch` sem wait correspondente |

**Regra de auditoria (transversal):** quando um gate/validação é adicionado a UM ponto de entrada, varrer na mesma tarefa os caminhos irmãos que produzem o MESMO efeito (claim, sequencial, escalada, park, requeue, retomada). A decisão precisa ser **persistida uma vez e compartilhada** por quem conta e por quem usa.

## 9. Fallback que cruza provider — re-check obrigatório antes da sessão (ANALYST) — task-p2-1381 subtarefa 1

O gate do claim reserva o par `{model, provider}` da cadeia ANALYST (`reservedModel`/`reservedProvider`). Quando esse modelo reservado falha (erro/429/cooldown), o `ConsoleAnalystRunner` cascateia para os candidatos remanescentes da ordem relativa (`orderChainFromReserved`). Um candidato cujo provider efetivo difere do reservado está disputando cota NOVA: abrir sessão direto violaria o limite do novo provider sem contagem prévia — a mesma classe "contar por uma porta, usar por outra" (§8), agora no caminho interno da análise.

### 9.1 Semântica vigente

- **Re-check transacional obrigatório:** com `capacityPool` configurado no runner (`src/start.ts`, wiring task-p2-1381), todo candidato de fallback que cruza provider passa por `recheckAnalystFallbackCapacity(connection, candidate)` (`src/shared/providerCapacityWait.ts`) ANTES de qualquer `createSession`. A decisão usa o MESMO `providerCapacityDecision` do claim/avanço/escalada — linha travada + UNIÃO de contagens, sem derivação paralela.
- **Destinos:**
  - `available` → abre sessão no candidato; a vaga já foi revalidada sob o provider REAL em execução.
  - `saturated` → NÃO cria sessão; propaga `AnalystProviderCapacityHeldError` (erro de CAPACIDADE, não falha do trabalho). O `TaskCoordinator` trata como requeue durável `'analysis_capacity_waiting'`: motivo persistido no chat da tarefa, tentativa não consumida, retomada level-triggered pelo reconciliador (§6).
  - Candidato SEM par reservado (`reservedProvider` ausente/vazio) ou sem provider derivável → segue o fluxo legado idêntico ao histórico (nenhum gate novo onde nunca houve reserva).
- **Sem `capacityPool`** (ex.: harnesses legados): comportamento histórico byte a byte — nenhum gate é construído.

### 9.2 Testes de referência

- `motor-v3/test/analyst-fallback-capacity.test.ts` — runner com capacityPool: saturado não cria sessão e propaga erro de capacidade; com cota abre e conclui; sem pool = legado intacto; helpers puros (`isCrossProviderFallback`, `recheckAnalystFallbackCapacity`).
- `motor-v3/test/incident-provider-limits-analysis-regression.test.ts` — regressão do cenário EXATO do incidente (task-p2-1381 subtarefa 4): provider único com teto 1 + duas tarefas claiming em sequência → apenas uma roda; a segunda fica em espera `provider_limit` na fase analysis (claimAnalysis), em `'held'` na fase development (avanço sequencial) e o lease nasce semeado sob o provider real desde a reserva.

## 10. Persistência do par efetivo da análise — task-p2-1381 subtarefa 2

O claim grava o par RESERVADO no fato (`provider`/`reserved_model`) e o lease nasce semeado com ele (§4.4). Mas um fallback legítimo pode TROCAR o provider depois da reserva (§9): sem persistência, o provider antigo segura um slot fantasma na contagem enquanto o provider REAL em execução fica sem contagem — limite violado por desvio entre "quem reservou" e "quem executa".

### 10.1 Semântica vigente

- **Gravação atômica:** ao criar a sessão de análise (`onSessionCreated`, wiring `src/start.ts`), o runner deriva o provider efetivo do modelo da sessão (`providerFromModel`) e chama `persistEffectiveAnalysisPair(executionId, provider, model)` (`MySqlTaskCoordinatorRepository`): UM único UPDATE condicional (`analysis_execution_id` = execução corrente E não terminal) regrava `task_runtime_facts.provider/reserved_model` e acompanha o lease `motor_active_executions` (phase `'analysis'`). O SELECT ... FOR UPDATE serializa leituras concorrentes e captura o par reservado anterior.
- **Sem corrida com o claim:** `claimAnalysis` só casa linhas com `analysis_started_at IS NULL`; os estados são mutuamente exclusivos com o filtro daqui.
- **Deduplicação preservada:** a UNIÃO conta por `tarefa_id` — a mesma tarefa conta 1 no provider EFETIVO, nunca 2; o provider antigo libera a vaga na troca.
- **Fail-open para o chamador:** falha de persistência é logada e NÃO bloqueia a sessão nem o alerta (padrão `auditAnalyst`).
- **Alerta reserva × efetivo:** `ProviderModelMismatchAlert` passa a receber `reservedProvider` capturado ANTES da persistência (parâmetro explícito tem prioridade sobre reler o fato — após gravar, a coluna já contém o par efetivo e uma releitura mascararia a divergência). Sem parâmetro, mantém o comportamento legado de ler o fato. Evento estruturado `provider_model_mismatch`, console JSON, fail-open.

### 10.2 Testes de referência

- `motor-v3/test/analysis-effective-pair-persistence-mysql.test.ts` — MySQL real: gravação do par efetivo no fato + lease, captura do par anterior, idempotência sob execução terminal.
- `motor-v3/test/analyst-provider-model-mismatch-alert.test.ts` — alerta compara reserva × par persistido quando `reservedProvider` é informado.
