# Varredura — suposições "análise concluída ⇒ subtarefas existem" na janela draft→materialização

**Tarefa:** task-p2-1400 (revisao-de-plano-analista) · **Subtarefa:** 2488 (plano-review-3)
**Data:** 2026-12-29 · **Branch:** `motor-v3-work/subtask-plano-review-3-draft-materializacao-2488-a1`

Desde a subtarefa 2485, o branch de PLANO do `persistAnalysis` grava apenas o DRAFT
(`task_plan_reviews`) e **não** materializa subtarefas nem vira `ready` na mesma transação.
A materialização passou a pertencer a `materializeDraftForExecution` (2487), condicionada ao
parecer do revisor. Esta varredura cataloga **todo** ponto do código que toca
`analysis_execution_id`, o status derivado `ready`, ou contagens/existências de subtarefas
logo após a análise, com a decisão para cada um: **AJUSTADO** (mudou nesta subtarefa) ou
**INÓCUO** (não depende da nova janela).

## Critério da varredura

Um ponto é "sensível" se, ao analisar um plano, ele (1) assume subtarefas já inseridas,
(2) anuncia `ready`/`TASK_READY_FOR_PROGRAMMING` como consequência imediata da análise, ou
(3) abre/fecha recursos keyed por `analysis_execution_id` pressupondo o fim do ciclo de
subtarefas. Mensagens level-triggered que reavaliam o estado (claim sem pendência ⇒ no-op)
são inócuas por construção.

## Catálogo

### AJUSTADO nesta subtarefa (2488)

| # | Ponto | O que mudou |
|---|-------|------------|
| 1 | `coordinator/AnalysisSessionRecoveryReconciler.ts` → `complete()` ramo `plan` | **Antes:** chamava `persistAnalysis` e anunciava `publishTaskReady` (TASK_READY_FOR_PROGRAMMING) imediatamente — suposição quebrada pela janela draft: o evento podia ser publicado sem nenhuma subtarefa existir. **Agora:** chama `materializeDraftForExecution(taskId, executionId, null)` (SEM registration — recuperação nunca abre revisão de plano, escopo da subtarefa 5) e só anuncia ready quando o status é `materialized`/`already_materialized`. Draft sem parecer fica pendente (`no_verdict`) com evento `plan_materialization_pending_recovery`; a conclusão pertence ao caminho canônico (reentrega da mensagem com o mesmo executionId → TaskCoordinator, que pula a revisão se o parecer já foi gravado, ou nova análise). Falha de materialização é capturada (warn + evento) e nunca derruba o ciclo de recuperação. |
| 2 | `coordinator/TaskCoordinator.ts` → gancho do revisor de plano | **Antes:** replay/retentativa com o mesmo `analysis_execution_id` reaproveitava o draft (guarda 2485) mas chamava `planReviewer.run` de novo — segunda revisão para a mesma execução. **Agora:** lê `getPlanReviewDraftState(taskId, executionId)` (novo método opcional do repositório); se o draft já tem `veredito` persistido ou `materializadoEm`, **pula a revisão** (evento `plan_review_reused` + log estruturado) e deixa a materialização consumir o outcome persistido (`registration=null`). Draft sem parecer (crash antes/durante a primeira revisão) ainda é revisado — é a primeira revisão, não uma repetição. Repositórios sem o método (fakes legados) mantêm o comportamento pós-2487; falha de leitura é warn + comportamento antigo (a idempotência de linha UNIQUE + materializado_em vale independentemente). |
| 3 | `coordinator/MySqlTaskCoordinatorRepository.ts` → `getPlanReviewDraftState` (novo) | Leitura sem lock do ciclo de vida do draft (`veredito`/`materializado_em`/`consumido_em`) para a decisão do item 2. Documenta no código a semântica: `materializado_em` NOT NULL ⇒ no-op; draft consumido nunca é reaberto (contrato já implementado em `materializeDraftForExecution` e na migration 0153). |

### INÓCUO (verificado, sem mudança)

| # | Ponto | Por que não depende da nova janela |
|---|-------|-------------------------------------|
| 4 | `coordinator/MySqlTaskCoordinatorRepository.ts` → `persistAnalysis` (draft), `materializePlan`, `materializeDraftForExecution` | Núcleo da janela draft→materialização, já ajustado nas subtarefas 2485/2487: draft único por (tarefa, executionId) (guarda FOR UPDATE + UNIQUE `uk_task_plan_reviews_tarefa_execucao`), virada `ready` exclusiva da transação de materialização, rollback total em falha. Replay com mesmo executionId reaproveita o draft e é no-op após consumo. Coberto por `persist-analysis-plan-draft-mysql.test.ts`, `plan-review-materialization-condicionada-2487-mysql.test.ts` e `plan-review-retomada-2488-mysql.test.ts`. |
| 5 | `coordinator/AnalysisClaimReconciler.ts` | Libera claims de análise órfãos no boot (incidente 862). Opera sobre `task_runtime_facts.analysis_started_at`/`analysis_execution_id` — não lê nem pressupõe `subtarefas`. Sessões com lease ativo são excluídas (pertencem ao AnalysisSessionRecoveryReconciler). Inócuo. |
| 6 | `coordinator/TaskCancelConsumer.ts` | Cancelamento limpa o claim (`analysis_started_at = NULL, analysis_execution_id = NULL`) e encerra a tarefa; não assume subtarefas existentes (tarefa pode estar analyzing/planned). Draft pendente de tarefa cancelada fica órfão mas inofensivo (a materialização só roda para o executionId do ciclo vivo; UNIQUE por par impede colisão com nova análise). Inócuo. |
| 7 | `coordinator/ClarificationCheckpoints.ts` | Checkpoints keyed por `analysis_execution_id` no ramo questions. O branch plan do `persistAnalysis` já supersede checkpoints pendentes (`supersedePendingClarificationCheckpoints`) desde 2485. Inócuo. |
| 8 | `coordinator/SanitizeSessionService.ts` | Sanitização de sessões do Console lendo `analysis_execution_id` para vincular atividade; não consulta subtarefas. Inócuo. |
| 9 | `status/WorkerActivity.ts` | Join `analyst_task_sessions × motor_active_executions` por `analysis_execution_id` para exibição de atividade de workers. Não pressupõe subtarefas. Inócuo. |
| 10 | `status/DerivedTaskStatus.ts` | Regra `hasSubtasks ? 'ready' : 'planned'` + `analysis_started_at && zero subtarefas ⇒ 'analyzing'`. Na janela draft: com claim ativo ⇒ `analyzing`; após liberação do claim sem materialização ⇒ `planned`; após materialização ⇒ `ready`. Nenhum status novo foi inventado (decisão registrada em 2485 e revalidada aqui); UI/realtime só conhecem os status existentes. Inócuo (comportamento coerente por construção). |
| 11 | `execution/DevelopmentExecutionConsumer.ts` / `DevelopmentExecutionRepository.ts` | Consomem `TASK_READY_FOR_PROGRAMMING` → `reserveNextSubtask` com gate de capacidade. Sem subtarefas pending (janela draft ou recovery `no_verdict`), o claim é level-triggered e não encontra o que reservar — no-op, sem erro. O dispatch canônico não mudou (exigência do escopo). Inócuo. |
| 12 | `execution/TaskExecutionReconciler.ts` | Reenfileira `TASK_READY_FOR_PROGRAMMING`/`TASK_RESUME_REQUESTED` para tarefas presas; idempotente por `hasUnfinishedCommand`. Reavaliação level-triggered — subtarefas inexistentes não geram dano. Inócuo. |
| 13 | `execution/OrphanCapacityQueueReconciler.ts` | Limpa entradas órfãs da fila de capacidade contando subtarefas DEV ativas/running por tarefa. Durante a janela draft a tarefa não tem subtarefas — a entrada é tratada como sem trabalho pendente e limpa pelo ciclo normal; não há caminho que pressuponha "análise concluída ⇒ subtarefas existem" para decidir. Inócuo. |
| 14 | `execution/ProviderCapacity.ts` / `shared/providerCapacityWait.ts` | Contagem de cota por leases/par — não lê contagens de subtarefas pós-análise. Inócuo. |
| 15 | `monitor/TaskUnblockedConsumer.ts` | Desbloqueio de subtarefas/tarefa reabre programming ou republica `TASK_READY_FOR_PROGRAMMING`. Já possui o fallback documentado "sem subtaskId utilizável ⇒ evento durável sem subtarefa" (D4/D5, linhas ~243-360). Republicação sem subtarefas pending cai no item 11 (no-op). Inócuo. |
| 16 | `adjustment/TaskAdjustmentConsumer.ts` | Fluxo de AJUSTE (generation) tem caminho próprio: `persistAdjustmentSubtasks` faz INSERT direto das subtarefas da nova generation e não passa por `persistAnalysis`/`task_plan_reviews`. A revisão de plano não se aplica a ajustes (fora do escopo da funcionalidade 9). Inócuo — documentado para não confudir com a janela principal. |
| 17 | `start.ts` → wiring do recovery (`publishTaskReady`) | Enfileira `TASK_READY_FOR_PROGRAMMING { recovered: true }`. Como o único chamador do ramo plan é o `complete()` do reconciler (item 1, agora gateado), o evento só sai com subtarefas materializadas. Inócuo após o ajuste 1. |
| 18 | Evento de bus `ANALYSIS_COMPLETED` (TaskCoordinator) | `this.emit('ANALYSIS_COMPLETED', ...)` é fire-and-forget no MessageBus — **nenhum assinante** no código do motor (verificado por grep). O payload já carrega `planMaterializado`/`subtaskCountMaterializado` quando materializado (2487). Inócuo. |
| 19 | Projeção realtime (`realtime.append`, `subtask.created`, virada `ready`) | A virada `{ after: 'ready' }` só é emitida DENTRO da transação de materialização (2487) — nunca existe `ready` sem subtarefas. Eventos `subtask.created` nascem com a materialização. Inócuo. |
| 20 | Gates de deploy (`testing/PreDeployCli.ts`, `PostDeployVerifier`, `deploy_requests/batches`) | Operam sobre tarefas concluídas com subtarefas verified/integradas. A janela draft mantém a tarefa em `analyzing`/`planned` — jamais alcança deploy. Inócuo. |
| 21 | `db/schema.ts` / `db/bootstrap.ts` | DDL/colunas (`analysis_execution_id` em facts/sessões/checkpoints; `task_plan_reviews` na 0153/0154). Sem lógica de fluxo. Inócuo. |

## Comportamento de retomada consolidado (entregável 5a — documentado no código)

1. **Replay/retentativa com o mesmo `analysis_execution_id`** (mensagem reentregue, retry de
   tentativa): `persistAnalysis` reaproveita o draft (guarda `SELECT ... FOR UPDATE` + UNIQUE);
   o gancho do revisor pula a revisão quando o parecer já está gravado ou o draft já foi
   materializado; `materializeDraftForExecution` é no-op (`already_materialized`) após o
   consumo. Nunca há segunda revisão nem subtarefas duplicadas.
2. **Crash entre draft e materialização**: a retomada canônica (reentrega da mensagem) roda
   pelo TaskCoordinator com o mesmo executionId — draft reaproveitado, revisão executada se o
   parecer ainda não foi gravado (é a primeira revisão), materialização concluída no mesmo
   caminho. Se o crash ocorreu DEPOIS de gravar o parecer mas ANTES de concluir a
   materialização, a materialização reexecuta com `registration=null` e consome o veredito
   persistido na linha (contrato já documentado em `materializeDraftForExecution`, testado em
   `plan-review-retomada-2488-mysql.test.ts` caso (a)).
3. **Recuperação de sessão de análise** (AnalysisSessionRecoveryReconciler): nunca abre
   revisão de plano. Materializa reaproveitando o outcome persistido; sem parecer, registra
   `plan_materialization_pending_recovery` e aguarda o caminho canônico — não anuncia `ready`
   sem subtarefas.
4. **Draft consumido** (`materializado_em`/`consumido_em` setados): nunca é reaberto nem
   sobrescrito — todos os caminhos de replay são no-op sobre ele.

### Gap residual conhecido (documentado, fora do escopo desta subtarefa)

Um plano recuperado pela AnalysisSessionRecoveryReconciler cujo parecer NUNCA foi gravado
(crash entre a persistência do draft e o fim da primeira revisão, com a mensagem original já
consumida/ackada) fica em `planned` com draft `no_verdict` até uma nova ação canônica
(reanálise/ajuste). Não há re-drive automático de revisão a partir do recovery — por design
da subtarefa 5 ("o reconciliador de recuperação de análise não deve abrir nova revisão").
Candidato a hardening futuro: reconciliador level-triggered que re-dispare a revisão de plano
para drafts `no_verdict` com execução morta (não implementado aqui).

## Evidências de validação

- `motor-v3/test/plan-review-retomada-2488.test.ts` — coordinator (pula segunda revisão) e
  recovery reconciler (materializa sem revisão; ready só com subtarefas) — fakes.
- `motor-v3/test/plan-review-retomada-2488-mysql.test.ts` — MySQL real: retomada com parecer
  persistido, draft consumido não reabre, `getPlanReviewDraftState` por fase, replay não
  sobrescreve veredito.
- Suítes irmãs 2485/2487/2486 permanecem verdes (nenhum comportamento existente alterado).
- `src/review/SubtaskReviewRunner.ts` intocado (`git diff` confirmado na validação).
