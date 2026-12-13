# AUDITORIA — Catálogo de Eventos e Reações (lógica em tabela vs. código hardcoded)

- **Data:** 13/12/2026 · **Autor:** Gerente de Agentes · **Status:** higiene do §4 **executada** (subtarefa 2149, migration 0129 — ver §7); D1–D8 seguem com as irmãs da task-p2-1279
- **Escopo:** `motor-v3/src/**` × catálogo real no banco de produção (`motor_events`, `motor_patterns`, `motor_reactions`, `motor_actions`, `motor_primitives`) × documentação canônica.

## 1. O padrão de referência (como o sistema deve funcionar)

**Fontes canônicas:**
- `docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md` §8.3 (catálogo de eventos/reações — GF13) e §8.1/§8.2 (GF14/GF15).
- `motor-v3/docs/GOVERNANCA-COMANDOS-E-OBSERVABILIDADE.md` (comandos governados — `motor_commands`/`motor_command_policies`/`motor_operation_log`).
- `migrations/0117_gf13_catalogo_eventos_feature.sql` — **formato canônico de seed** (INSERT...SELECT WHERE NOT EXISTS, sem DDL, flags via INSERT IGNORE default `'0'`).

**Fluxo desejado de uma falha/consequência:**

```
detectou erro → handleFailure(point, contexto, { code, message, actionResult })
  → EventClassifier casa `code` contra motor_patterns (exact/contains/regex)
  → resolve evento em motor_events + reações ativas em motor_reactions (occurrence 1→2→3…)
  → cada reação aponta uma motor_actions → composta por motor_primitives (executáveis em src/primitives/*)
  → Effects: bloquear, criar tarefa, revogar autorização, notificar chat — definidos NA TABELA
  → trilha: motor_operation_log + motor_occurrences (+ motor_event_log planejado)
  → gate por flag em motor_configuracoes via flagResolver/condition_json
Sem flag ligada ou sem evento no catálogo → fallback = caminho antigo hardcoded (design de transição).
```

**Componentes do motor do padrão:** `src/governance/GovernedFailureHandler.ts` (104 linhas), `src/classifier/EventClassifier.ts`, `src/catalog/CatalogLoader.ts`/`CatalogAdminService.ts`, `src/executor/ActionExecutor`, `src/governance/RuleEvaluator.ts`, `src/features/feature-event-emitter.ts` (`emitFeatureEvent`, ordem estrita 1→2→3, nunca lança), `src/features/feature-fix-exhausted.ts`, primitivas em `src/primitives/{db,control,feature,git,model,queue,review,session}.ts`.

## 2. Onde o padrão JÁ é seguido (baseline positiva)

| Ponto (`handleFailure`) | Local | Evento catálogo |
|---|---|---|
| `worker_exhausted` / `INVALID_DELIVERY_WRONG_CHECKOUT` | `worker-launcher/WorkerLauncher.ts:1430` | E37_WORKER_EXHAUSTED (2 reações: A06_RETRY→A03_BLOCK), E42_INVALID_DELIVERY_WRONG_CHECKOUT (1) |
| `analysis_terminal` (code `ANALYSIS_FAILED`) | `coordinator/TaskCoordinator.ts:705` | E41_ANALYSIS_FAILED (2) |
| `baseline_red`, `gate_result` | `execution/SubtaskExecutionConsumer.ts:1224/1292` | E39_BASELINE_RED (2) / E40_PROMOTION_CONFLICT via patterns |
| `deploy_failed`, `promotion_conflict`, `deploy_dispatch_failed`, `deploy_pre_gate_failed`, `integration_conflict` | `deploy/DeployConsumer.ts:303/325/362/618/700/1040` (routeGovernedFailure) | E36_DEPLOY_FAILED (2), E40_PROMOTION_CONFLICT (2) |
| `queue_invalid_message`, `queue_max_attempts`, `queue_unexpected_state`, `queue_*_exhausted` (code `QUEUE_DLQ`) | `queue/QueueConsumer.ts:57/78/113/148/186` | E38_QUEUE_DLQ (2) |
| `monitor_recovery_failed` | `testing/TestRecoveryConsumer.ts:193` | (reactions via patterns) |
| GF13/GF14 features | `features/feature-event-emitter.ts`, `feature-fix-exhausted.ts` → `feature_sync_conflict`, `feature_deploy_failed_code/infra`, `feature_fix_exhausted` | 10 reações seedadas na 0117 ✓ |

## 3. Desvios encontrados (código × tabela)

### D1 — `provider_config_unresolved`: bloqueio + alerta 100% hardcoded, **sem evento no catálogo** — P1

`src/execution/ProviderConfigBlock.ts:49-62` (chamado por `coordinator/MySqlTaskCoordinatorRepository.ts:352`, `execution/DevelopmentExecutionRepository.ts:464/789/2314`):

```ts
const [inserted] = await connection.query<ResultSetHeader>(
  `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
   SELECT ?, NULL, ?, ?, ?, NOW()
    WHERE NOT EXISTS (...)`, ...)
if (inserted.affectedRows === 0) return false
// e na sequência: UPDATE tarefas SET status='blocked', alerta de chat, TASK_BLOCKED…
```

**Problema:** a consequência (bloquear tarefa + alertar humano) vive no SQL do módulo; não há evento `provider_config_unresolved` em `motor_events` (13 referências no código, 0 no catálogo). Mudar política (ex.: alertar sem bloquear) exige deploy.

**Como deveria ser — seed (formato 0117):**

```sql
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E48_PROVIDER_CONFIG_UNRESOLVED', 'Modelo na cadeia sem provider derivável', 'infra', 'projeto', 66, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E48_PROVIDER_CONFIG_UNRESOLVED');
INSERT INTO `motor_patterns` (`event_id`, `pattern`, `match_type`, `match_target`, `active`)
SELECT e.id, 'PROVIDER_CONFIG_UNRESOLVED', 'exact', 'code', 1 FROM `motor_events` e
WHERE e.code = 'E48_PROVIDER_CONFIG_UNRESOLVED'
  AND NOT EXISTS (SELECT 1 FROM `motor_patterns` p WHERE p.event_id = e.id);
-- reações: 1 → A03_BLOCK (primitiva blockTask) · 2 → chat_notify (policy 'human_alert')
```

**E no ponto de detecção:**

```ts
const result = await this.governedFailureHandler?.handleFailure(
  'provider_config_unresolved',
  { taskId, subtaskId: null, executionId, generation, metadata: { phase, models } },
  { code: 'PROVIDER_CONFIG_UNRESOLVED', message: `Modelo sem provider derivável: ${models.join(', ')}` },
)
if (!result?.governed) {
  await recordProviderConfigUnresolvedBlock(connection, this.realtime, params) // fallback legítimo
}
```

### D2 — `development_budget_exhausted`: bloqueio honesto por parede de orçamento sem evento — P1

`src/execution/DevelopmentSessionRecoveryReconciler.ts:400-401`:

```ts
await this.close(row, 'failed', 'development_budget_exhausted')
await this.record(taskId, 'development_budget_exhausted', { ... })
```

**Problema:** decisão de política da classe "parede de orçamento" (MEMORY 2026-12-12) definida no código; não existe evento/re action (nem `E42_DEVELOPMENT_PROTOCOL_EXHAUSTED`, que está seedado **morto**, é emitido). Mesma solução da D1: seed `E49_DEV_BUDGET_EXHAUSTED` (pattern exact/code `DEVELOPMENT_BUDGET_EXHAUSTED`; reações 1→`A03_BLOCK`, 2→`chat_notify`) e `handleFailure('development_budget_exhausted', …, { code: 'DEVELOPMENT_BUDGET_EXHAUSTED', … })` com fallback preservado.

### D3 — `SubtaskTerminalFailureBlocker` roteado por **tabela de handlers por mensagem**, não pelo catálogo — P1

`src/start.ts:868-877` + `src/execution/SubtaskTerminalFailureBlocker.ts:105-127`:

```ts
const terminalFailureRouter = new TerminalFailureRouter({
  [SUBTASK_EXECUTION_REQUESTED]: subtaskTerminalBlocker.handle,
  [SUBTASK_VERIFICATION_REQUESTED]: subtaskTerminalBlocker.handle,
})
// dentro do blocker:
`INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
 SELECT s.tarefa_id, s.id, ?, ?, ?, NOW() ...` // + UPDATE subtarefas SET status='blocked'
```

**Problema:** este é o caminho que produziu os bloqueios `subtask_terminal_failure` (ex.: #5303). A escolha da consequência (bloquear × re-tentar × promover modelo) está na classe, não nas reações. O catálogo tem `E36_VERIFICATION_TERMINAL_FAILURE` **seedado com 0 reações e 0 referências no código**.

**Como deveria ser:** o router (ou o consumer que o invoca) chamar `handleFailure('subtask_terminal_failure'/'verification_terminal_failure', ctx, { code: 'VERIFICATION_TERMINAL_FAILURE', … })`; seed dá a `E36_VERIFICATION_TERMINAL_FAILURE` as reações `1→A06_RETRY, 2→A03_BLOCK, 3→chat_notify` (espelhando E37_WORKER_EXHAUSTED); `subtaskTerminalBlocker.handle` vira o **fallback** registrado no handler.

### D4 — `DeployRepository`: 6 dos 7 caminhos de bloqueio/isolamento de lote gravam `bloqueios` direto, sem emissão de evento — P2

`src/deploy/DeployRepository.ts`: `blockTask` (:764), `blockBatchForMergeConflict` (:852), `isolateConflictingMembers` (:954), `recordMemberConflictAnalysis` (:1051), `isolateGateFailureMembers` (:1234), `completeBatch` (:2189). Só `failBlockBatchAtomically` (:2454) espelha a semântica da primitiva `feature_block`, e o `blockFailure.blockReason` do `completeBatch` já dispara `emitFeatureEvent` (GF13 ✓).

**Problema:** isolamento de membros conflitantes e bloqueio de batch por gate são **consequências de erro** sem código de evento próprio (`deploy_member_conflict`, `deploy_gate_isolation`, `deploy_batch_blocked`) — a política de "quem isolo, quem bloqueio, quem noto" não é ajustável em tabela.

**Como deveria ser:** manter as gravações como primitivas reutilizáveis (ex.: `deployIsolateMembers`, `deployBlockBatch` registradas em `motor_primitives`), e nos pontos de falha emitir via `routeGovernedFailure`/`emitFeatureEvent` com os códigos novos; as chamadas diretas atuais passam a executar só quando `governed=false` (fallback) ou flag desligada — exatamente o modelo GF12→GF13.

### D5 — `AnalysisFailureBlocker`: fallback ativo, mas o evento catalogado equivalente está morto — P2

`src/coordinator/AnalysisFailureBlocker.ts:92/194` (injetado em `start.ts:515` como `analysisFailure` — papel de **fallback**, design OK) convive com `E39_ANALYSIS_TERMINAL_FAILURE` seedado com **0 reações e 0 emissões**. O caminho governado usa só `ANALYSIS_FAILED` (E41, 2 reações).

**Como deveria ser:** decidir em catálogo — ou dar reações a E39 (`1→A03_BLOCK, 2→chat_notify`) e emitir o code na terminalidade de análise, ou **desativar** o evento morto (`active=0` via `CatalogAdminService`). Não deixar "meio-registrado": é o que cria a falsa sensação de política governada.

### D6 — Módulo `setup/`: alertas e visibilidade de bloqueio hardcoded, sem eventos de categoria setup — P3

`src/setup/SetupGateRecovery.ts:364/421`, `src/setup/SetupBlockedVisibility.ts:388`, `src/setup/SetupCompletionConsumer.ts:356` — inserções diretas de alerta via `insertDeduplicatedChatMessage(...)` como consequência final.

**Como deveria ser:** seed de eventos `setup_gate_recovered`/`setup_blocked`/`setup_reconciled` (category 'estado', quando só observação; 'erro' quando há bloqueio) com reação `chat_notify` (a primitiva já existe — `FEATURE_PRIMITIVES.chatNotify`); os pontos atuais viram fallback.

### D7 — Notificações de chat como consequência final fora do catálogo — P3

`src/deploy/DeployRepository.ts:2593`, `src/coordinator/ResumeTerminalGuard.ts:201`, `src/coordinator/VerificationRouting.ts:298`, `src/execution/DevelopmentExecutionRepository.ts:2816`, `src/features/feature-sync-alert.ts:151` (este último é o "alerta-only" legado da GF8, **por design** até a flag da GF13 ligar).

**Problema menor:** o efeito "notificar humano" existe como ação de catálogo (`chat_notify`), mas esses pontos chamam a função direto. Aceitável como fallback; deve ser roteado por evento quando os códigos dos D3/D4/D6 existirem — para não ter **duas** implementações do mesmo alerta divergindo.

### D8 — Observabilidade: `EventLogger` sem sink de banco; `motor_event_log` nunca gravado — P2

`src/bus/EventLogger.ts:8-9` declara: *stdout + "(futuro) tabela motor_event_log via DrizzleDb"*; `motor_event_log` existe no schema (`src/db/schema.ts:137`) e no bootstrap, mas **nenhum INSERT** no código inteiro. A trilha de eventos fica em memória/stdout; apenas `motor_operation_log`/`motor_occurrences` persistem (dos componentes governados).

**Como deveria ser:** um sink `MySqlEventLogger implements LogSink` com append-only em `motor_event_log` (taskId/eventCode/occurrence/payload/created_at) injetado em `start.ts`; sem isso, "consultar as tabelas para saber o que aconteceu" não fecha o ciclo de observabilidade do catálogo.

## 4. Higiene do catálogo (banco real, projeto 640) — ✅ EXECUTADA (subtarefa 2149, migration 0129 — ver §7)

**Eventos seedados mortos** (0 reações ativas **e** 0 referências no código): `E36_VERIFICATION_TERMINAL_FAILURE`, `E39_ANALYSIS_TERMINAL_FAILURE`, `E40_DEVELOPMENT_SESSION_LOST`, `E41_DEVELOPMENT_SESSION_LOOP`, `E42_DEVELOPMENT_PROTOCOL_EXHAUSTED`, `E43_DEVELOPMENT_ORPHAN_EXECUTION`, `E44_TEST_GATE_ORPHAN_JOB`, `E45_TEST_GATE_EXECUTION_FAILURE`, `E46_BASELINE_PREEXISTING_FAILURE`, `E47_TEST_RECOVERY_EXHAUSTED`, `E37_QUEUE_INVALID_MESSAGE`, `E38_QUEUE_UNEXPECTED_PROCESSING_STATE`. (Os eventos de estado E30–E35 com 0 reações são **ok** — observação pura.)

**Colisões de prefixo:** os números E36–E42 estão usados por **dois** códigos cada (ex.: `E36_DEPLOY_FAILED` governado × `E36_VERIFICATION_TERMINAL_FAILURE` morto) — os códigos roteados de fato são a família antiga (DEPLOY_FAILED, WORKER_EXHAUSTED, QUEUE_DLQ, BASELINE_RED, PROMOTION_CONFLICT, ANALYSIS_FAILED, INVALID_DELIVERY_WRONG_CHECKOUT); a família nova parece seed de planejamento nunca conectado. **Ação sugerida:** via `CatalogAdminService`/`motor_catalog_proposals`, ativar-and-conectar (D3/D5) ou `active=0` — nunca deixar os dois estados.

## 5. Ordem recomendada de refatoração (sem comportamento perdido)

1. **D8** (sink `motor_event_log`) — observabilidade primeiro: sem trilha em tabela, não dá para provar que as reações governadas batem com o legado.
2. **D3 + D2 + D1** — os três produzem bloqueios de tarefa/subtarefa hoje; seed + roteamento + fallback preservado (padrão 0117, flags default `'0'`).
3. **D4/D5** — deploy e análise: converter gravações diretas em primitivas nomeadas e reações.
4. **D6/D7** — alertas de chat e setup.
5. **Higiene** — desativar/conectar os 12 eventos mortos e resolver colisões de prefixo. → **feita em 13/12/2026 pela subtarefa 2149 (migration 0129): eram 19, não 12 — detalhes no §7.**

## 6. Metodologia e limites desta auditoria

- `grep` direcionado por símbolo (`handleFailure`, `routeGovernedFailure`, `INSERT INTO bloqueios`, `insertDeduplicatedChatMessage`, códigos de evento) + leitura das janelas citadas; catálogo real consultado via `motor_events/patterns/reactions/actions` no banco de produção (somente SELECT); documentação lida: GOVERNANCA-COMANDOS-E-OBSERVABILIDADE.md (inteiro), FUNCIONALIDADE… §8.1–§9, memória do workspace (regras 2026-12-04/07/12).
- **Nada foi alterado** — nenhum arquivo de código, migração, config ou dado. Este documento é o único artefato criado.
- Testes citados como evidência de conformidade (não executados nesta auditoria): `primitives-feature-gf13`, `feature-event-emitter`, `gf13-feature-event-wiring-e2e`, `feature-catalog-gf13`, `governed-failure-handler`, `rollout-policy`.

## 7. Registro de execução — higiene do catálogo (subtarefa 2149, 13/12/2026)

> Este §7 é escrito pela própria subtarefa de higiene; §1–§6 permanecem o registro de auditoria original (read-only na data em que foi feita).

- **Migration `0129_motor_catalogo_higiene_eventos_mortos`** (journal idx 130) desativa (`active=0`, soft-disable, zero DELETE) **19** eventos da família de planejamento semeada pela 0075 em 28/09/2026 — a contagem da §4 (12) ficou aquém: E48_OUTBOX_PUBLISH_FAILURE, E51_WORKSPACE_ENVIRONMENT_FAILURE, E52_GIT_INTEGRATION_FAILURE, E54_ANALYSIS_SESSION_ORPHAN, E55_WORKER_TIMEOUT, E56_INVALID_SUBTASK_COMMAND e E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE (reação A24 semeada inativa pela própria 0075) são da mesma classe e foram incluídos.
- **Preservados ativos**: E49_DEPLOY_INVARIANT_FAILURE, E50_DEPLOY_REMOTE_FAILURE e E53_DEPLOY_LOCK_BUSY — cadeia 0106 com reações ATIVAS, falta só o ponto de emissão (trabalho de D4a/subtarefa 2150); famílias governada (ids 58–64), November (E58–E61), feature_*/review_* e E01–E35 intocadas.
- **Colisão de prefixo E36–E42 resolvida no espaço ativo**: a partir de 0129 cada prefixo tem um único dono (a família roteada de fato). As linhas desativadas ficam como túmulos auditáveis com marcador no `name` (`[higiene 13/12/2026: planejamento 0075 nunca conectado]`).
- **Regra de numeração para as irmãs (D1–D7)**: eventos novos nascem a partir de **E62** (E48–E61 já ocupados em produção — nota de handoff da subtarefa 2148), com seed **atômica** no formato 0117 (evento + pattern + ação + reações ativas + emissão no código na mesma entrega). É proibido deixar evento ativo com 0 reações efetivas — "meio-registrado" é exatamente o que esta higiene eliminou.
- **Mecanismo**: migration determinística (e não proposta via `motor_catalog_proposals`), porque o catálogo é seedado por migrations e a mudança precisa ser replicável/deployável com o código; o CatalogAdminService segue sendo o caminho para ajustes ad-hoc em produção.
- **Evidência**: `motor-v3/test/catalog-hygiene-migration-0129-mysql.test.ts` — metade estática (statements puramente UPDATE com guards de idempotência; 19 códigos nos 3 UPDATEs; nenhum código vivo em statement; rollback documentado; journal íntegro) + metade MySQL real contra scratch: dano prévio provado (classifier alcançava a família morta e poluía `motor_occurrences` de evento sem ação), aplicação limpa, desativação exata, vivos intocados (reações inativas A23/A24/A25 permanecem inativas; reações ativas permanecem ativas), `CatalogLoader` real ignora túmulos, pós-higiene zero nova poluição e cadeia governada viva (E49→A06_RETRY) continua classificando, dupla reexecução é no-op e o rollback restaura o estado prévio.
- **Aplicação em produção**: pelo pipeline padrão de deploy do motor (drizzle migrator via journal) — esta subtarefa não toca o banco de produção.

## 8. Registro de execução — D3 + D5 + D4a (subtarefa 2150, 13/12/2026)

> Escopo desta subtarefa na ordem da §5: **D3, D5 e D4a**. D8 (sink `motor_event_log`) já vive na base; higiene (0129) foi a §7. D1/D2 (provider_config_unresolved, development_budget_exhausted) e D6/D7 seguem pendentes — candidatar como próximas tarefas.

### Migration `0130_motor_catalogo_terminal_e_deploy` (journal idx 131)

- Seed **aditiva e idempotente** no formato 0117 (só `INSERT…SELECT WHERE NOT EXISTS` / `INSERT IGNORE`, zero DDL, rollback `DELETE` documentado no cabeçalho).
- **Eventos novos** (regra da §7: a partir de E62): `E62_VERIFICATION_TERMINAL_FAILURE` (p500), `E63_SUBTASK_TERMINAL_FAILURE` (p501), `E64_ANALYSIS_TERMINAL_FAILURE` (p502), `E65_DEPLOY_MEMBER_CONFLICT` (p20), `E66_DEPLOY_GATE_ISOLATION` (p21), `E67_DEPLOY_BATCH_BLOCKED` (p22). Padrões `exact/code` com os códigos canônicos emitidos pelo código (`VERIFICATION_TERMINAL_FAILURE`, `SUBTASK_TERMINAL_FAILURE`, `ANALYSIS_TERMINAL_FAILURE`, `deploy_member_conflict`, `deploy_gate_isolation`, `deploy_batch_blocked`).
- **Por que 20/21/22**: os padrões `contains/message` da família deploy (E58 '_journal.json'=24, E59 'deploy_failed'=25, E60 '503'=61) seriam testados ANTES de qualquer prioridade ≥24, e o `reason`/detalhe de um lote carrega texto arbitrário (hash/uuid pode conter '503'). O `exact/code` do D4a precisa vencer determinísticamente → faixa livre 20–22. D3/D5 ficam na esteira da família roteada (após E41=460), como os pontos já governados.
- **Reações**: E62 espelha E37_WORKER_EXHAUSTED (1→A06_RETRY, 2→A03_BLOCK, 3→chat_notify); E63/E64 preservam a semântica atual de bloqueio imediato (1→A03_BLOCK, 2→chat_notify). **Nenhum evento ativo com 0 reações** (regra anti-'meio-registrado' da §7).
- **Ações/primitivas novas**: `A_DEPLOY_ISOLATE_GATE_MEMBERS` / `A_DEPLOY_BLOCK_BATCH_CONFLICT` / `A_DEPLOY_BLOCK_TASK_BATCH` (`is_terminal=1`, `on_partial_failure='continue'`) compostas pelas primitivas nomeadas `deploy_block_task`, `deploy_block_batch`, `deploy_isolate_gate_members` (domain `db` — o enum da coluna não tem 'deploy').
- **Flags** (`INSERT IGNORE`, default `'0'`): `governed_failure_{verification,subtask,analysis}_terminal_failure` + `governed_failure_deploy_{member_conflict,gate_isolation,batch_blocked,invariant_failure,remote_failure,lock_busy}`. Ausência/desligada = caminho legado exato.

### Código

- **D3** — `src/queue/GovernedTerminalFailureBridge.ts` (`createGovernedTerminalFailureHandler`): o `TerminalFailureRouter` do start.ts agora recebe a ponte nos dois tipos de mensagem; ela emite `handleFailure('verification_terminal_failure'|'subtask_terminal_failure', …)` e mantém `SubtaskTerminalFailureBlocker` como **fallback registrado**. Skip do legado SOMENTE com `governed && action.success && isTerminal` (precedente `TaskCoordinator.handleGovernedFailure`); erro no roteamento = warn + blocker roda (a fila nunca perde o bloqueio).
- **D5** — mesma ponte (`createGovernedAnalysisRecoveryBlocker`): o `recoveryFailureBlocker` do `AnalysisSessionRecoveryReconciler` (sumidouro de terminalidade de análise sem roteamento — `analysis_recovery_failed`) emite `ANALYSIS_TERMINAL_FAILURE` (E64) e mantém o `MySqlAnalysisFailureBlocker` como fallback. E39 permanece túmulo da 0129 (opção 'desativar' da D5); a terminalidade principal de análise segue E41 no TaskCoordinator — sem duplicação de política.
- **D4a** — `src/deploy/DeployRepository.ts`: novo dep opcional `governedFailure` + helper privado `routeDeployFailure` (mesma semântica de skip). `blockBatchForMergeConflict` (E65) e `isolateGateFailureMembers` (E66) roteiam ANTES da transação e aceitam o guard `governedRouted` — a primitiva reentra pelo caminho de escrita sem reemitir (sem loop, escrita única). O ponto de bloqueio do `completeBatch` (E67) roteia **pós-commit como trilha**: o INSERT `deploy_failed` por tarefa é atômico à transação do lote (adiá-lo para a primitiva quebraria batch/requests/outbox); a primitiva `deploy_block_task` dedupa por `hasActiveBloqueio` (COUNT de bloqueio ativo tarefa+motivo — o INSERT legado não tem NOT EXISTS), então occ-1 nunca duplica e occ-2 (chat_notify) vira política de tabela. `continueAfterPreDeployGate` (E49) emite no ramo de invariante (gate ausente para o commit de integração) após o commit e antes do `blockTask` legado — trilha pura, throw/bloqueio intocados.
- **D4a** — `src/deploy/DeployConsumer.ts`: E53 emitido no ramo de lock ocupado (antes do throw que o legado usa para retry) e E50 em volta dos `remote.start*` num try/catch que roteia e **rethrow** (o catch legado de liberação de lock segue byte a byte).
- **D4a** — `src/primitives/deploy.ts` + start.ts: `registerDeployPrimitives` com holder late-bound (`deployRepositoryForPrimitives`), registrado junto das primitivas da boot; `validateCatalogPrimitives` não vê divergência e runtime sem fila devolve `success:false` (trilha, nunca exceção).
- **Pontos** — `src/governance/RolloutPolicy.ts`: os 9 pontos novos entram em `GOVERNED_FAILURE_POINTS` (flag key canônica `governed_failure_<ponto>`).

### Paridade e riscos aceitos

- Flag desligada/handler ausente: **zero** diferença observável — nenhuma emissão extra, mesmas queries, mesma ordem.
- Flag ligada sem evento padrão que case (classification undefined): proposta registrada pelo handler, ação não executada, legado decide — paridade preservada.
- Riscos residuais documentados: (1) mensagem D3/D5 pode conter texto que casa com `contains` de prioridade menor (ex. 'Unknown column' → E36 p410 < 500) — exposição idêntica à dos pontos roteados existentes (E37 p420), aceita; (2) o ramo "gate vermelho" de `continueAfterPreDeployGate` NÃO roteia E49 de propósito — esse ramo já é roteado pelo ponto `deploy_pre_gate_failed` da 0106; ligar os dois duplicaria ocorrências para a mesma falha.

### Testes

- `motor-v3/test/catalogo-terminal-deploy-2150.test.ts` (17 casos): paridade sem handler/flag off; ponto/código corretos por tipo de mensagem (E62×E63); skip só em terminal-success; retry mantém fallback; exceção no roteamento nunca perde bloqueio; D5 idem para `analysis_recovery_failed`; primitivas com dedupe, `governedRouted` e metadata incompleto; `DeployRepository` real (pool stub) — terminal pula gravação (zero queries), legado grava, reentrada não reemite, isolamento devolve resultado sem escrita duplicada.
- Suíte completa com MySQL/Rabbit reais: **311 arquivos / 3212 testes passed** (13/12/2026), incluindo as regressões que aplicam o journal de migrations contra scratch — migration 0130 validada em MySQL real.

### Aplicação em produção

- Migration 0130 entra pelo pipeline padrão (drizzle via journal) no próximo deploy; flags permanecem `'0'` — rollout ponto a ponto é decisão operacional posterior (ligar via `motor_configuracoes`, sem redeploy), começando pelos pontos de observação e só depois D3/D4a.
