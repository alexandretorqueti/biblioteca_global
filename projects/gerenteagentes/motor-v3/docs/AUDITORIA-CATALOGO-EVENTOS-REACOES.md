# AUDITORIA — Catálogo de Eventos e Reações (lógica em tabela vs. código hardcoded)

- **Data:** 13/12/2026 · **Autor:** Gerente de Agentes · **Status:** apenas leitura — **nenhum código alterado**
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

## 4. Higiene do catálogo (banco real, projeto 640)

**Eventos seedados mortos** (0 reações ativas **e** 0 referências no código): `E36_VERIFICATION_TERMINAL_FAILURE`, `E39_ANALYSIS_TERMINAL_FAILURE`, `E40_DEVELOPMENT_SESSION_LOST`, `E41_DEVELOPMENT_SESSION_LOOP`, `E42_DEVELOPMENT_PROTOCOL_EXHAUSTED`, `E43_DEVELOPMENT_ORPHAN_EXECUTION`, `E44_TEST_GATE_ORPHAN_JOB`, `E45_TEST_GATE_EXECUTION_FAILURE`, `E46_BASELINE_PREEXISTING_FAILURE`, `E47_TEST_RECOVERY_EXHAUSTED`, `E37_QUEUE_INVALID_MESSAGE`, `E38_QUEUE_UNEXPECTED_PROCESSING_STATE`. (Os eventos de estado E30–E35 com 0 reações são **ok** — observação pura.)

**Colisões de prefixo:** os números E36–E42 estão usados por **dois** códigos cada (ex.: `E36_DEPLOY_FAILED` governado × `E36_VERIFICATION_TERMINAL_FAILURE` morto) — os códigos roteados de fato são a família antiga (DEPLOY_FAILED, WORKER_EXHAUSTED, QUEUE_DLQ, BASELINE_RED, PROMOTION_CONFLICT, ANALYSIS_FAILED, INVALID_DELIVERY_WRONG_CHECKOUT); a família nova parece seed de planejamento nunca conectado. **Ação sugerida:** via `CatalogAdminService`/`motor_catalog_proposals`, ativar-and-conectar (D3/D5) ou `active=0` — nunca deixar os dois estados.

## 5. Ordem recomendada de refatoração (sem comportamento perdido)

1. **D8** (sink `motor_event_log`) — observabilidade primeiro: sem trilha em tabela, não dá para provar que as reações governadas batem com o legado.
2. **D3 + D2 + D1** — os três produzem bloqueios de tarefa/subtarefa hoje; seed + roteamento + fallback preservado (padrão 0117, flags default `'0'`).
3. **D4/D5** — deploy e análise: converter gravações diretas em primitivas nomeadas e reações.
4. **D6/D7** — alertas de chat e setup.
5. **Higiene** — desativar/conectar os 12 eventos mortos e resolver colisões de prefixo.

## 6. Metodologia e limites desta auditoria

- `grep` direcionado por símbolo (`handleFailure`, `routeGovernedFailure`, `INSERT INTO bloqueios`, `insertDeduplicatedChatMessage`, códigos de evento) + leitura das janelas citadas; catálogo real consultado via `motor_events/patterns/reactions/actions` no banco de produção (somente SELECT); documentação lida: GOVERNANCA-COMANDOS-E-OBSERVABILIDADE.md (inteiro), FUNCIONALIDADE… §8.1–§9, memória do workspace (regras 2026-12-04/07/12).
- **Nada foi alterado** — nenhum arquivo de código, migração, config ou dado. Este documento é o único artefato criado.
- Testes citados como evidência de conformidade (não executados nesta auditoria): `primitives-feature-gf13`, `feature-event-emitter`, `gf13-feature-event-wiring-e2e`, `feature-catalog-gf13`, `governed-failure-handler`, `rollout-policy`.

---

## 7. Correções aplicadas (2026-12-13, subtarefa 2153 / tarefa task-p2-1279)

Todas as correções sugeridas na auditoria foram implementadas na ordem recomendada
(§5), preservando o comportamento legado como fallback em todos os pontos. Flags
novas nascem desligadas (`'0'`) — zero mudança de comportamento até ligação em
`motor_configuracoes`.

### Artefatos

| Artefato | Conteúdo |
|---|---|
| `migrations/0129_auditoria_catalogo_eventos_reacoes.sql` | Seed aditivo/idempotente (formato 0117): 7 primitivas, 8 ações (A31–A38), 8 eventos novos (E62–E66, setup_gate_recovered/setup_blocked/setup_reconciled), padrões exact/code, reações ativas para E62–E66 + E36 + E39, desativação dos mortos sem conexão, 11 flags `governed_failure_*` default `'0'`. |
| `motor-v3/src/primitives/governance-block.ts` | 7 primitivas de bloqueio governado (espelhos transacionais dos legados): `block_task_entity`, `block_subtask_entity`, `deploy_block_task`, `deploy_block_batch`, `deploy_isolate_members`, `deploy_member_conflict_analysis`, `deploy_gate_failure_isolation`. Registradas no índice canônico (`primitives/index.ts`). |
| `motor-v3/src/bus/MySqlEventLogger.ts` | **D8** — sink append-only em `motor_event_log` (buffer + flush agrupado + never-throws), plugado no `EventLogger` em `start.ts`. |
| `motor-v3/src/setup/GovernedSetupRouter.ts` | **D6** — roteador best-effort dos eventos de setup (`setup_gate_recovered`/`setup_blocked`/`setup_reconciled`). |

### D1 — `provider_config_unresolved` (P1)

- Evento **E62_PROVIDER_CONFIG_UNRESOLVED** + pattern exact `PROVIDER_CONFIG_UNRESOLVED` + reação `A03_BLOCK` (flag `governed_failure_provider_config_unresolved`).
- Roteamento `handleFailure('provider_config_unresolved', …, { code: 'PROVIDER_CONFIG_UNRESOLVED' })` nos 4 pontos de detecção: `MySqlTaskCoordinatorRepository` (claim análise), `MySqlDevelopmentExecutionRepository` (reserveNextSubtask, decideEscalationCapacity, avanço sequencial). Handler injetado via construtor (4º argumento opcional) + wiring em `start.ts`.
- Fallback: sem handler/flag/ação de sucesso → `recordProviderConfigUnresolvedBlock` legado byte a byte. O park (pending + lease removido + wake) do caminho de escalada permanece em ambos os ramos.

### D2 — `development_budget_exhausted` (P1)

- Evento **E63_DEV_BUDGET_EXHAUSTED** + pattern exact `DEVELOPMENT_BUDGET_EXHAUSTED` + reações `A03_BLOCK` (1) e `chat_notify` (2) (flag `governed_failure_development_budget_exhausted`).
- `DevelopmentSessionRecoveryReconciler.requestBudgetResume` roteia antes do bloqueio honesto legado; `close()`/`record()` permanecem invariados. Handler via `config.governedFailureHandler` + wiring em `start.ts`.

### D3 — falha terminal de subtarefa/verificação (P1)

- **E36_VERIFICATION_TERMINAL_FAILURE** ganha reações ativas: 1→`A06_RETRY`, 2→`A03_BLOCK`, 3→`chat_notify` (flags `governed_failure_subtask_terminal_failure`/`governed_failure_verification_terminal_failure`) + `A32_BLOCK_SUBTASK_ENTITY` na ocorrência 1 (política block_subtask).
- `SubtaskTerminalFailureBlocker.handle` (3º argumento opcional + wiring em `start.ts`) tenta o caminho governado com code `VERIFICATION_TERMINAL_FAILURE` e points dedicados (`subtask_terminal_failure`/`verification_terminal_failure`); sem sucesso → `blockForTerminalFailure` legado.

### D4 — deploy: conflitos/isolamento/bloqueio de lote (P2)

- Eventos **E64_DEPLOY_MEMBER_CONFLICT**, **E65_DEPLOY_GATE_MEMBER_FAILED**, **E66_DEPLOY_BATCH_BLOCKED** + padrões + reações (A34/A35/A36/A33/A37) com flags dedicadas.
- `DeployConsumer` emite via `routeGovernedFailure` (já existente) após as gravações legadas: compose com conflitos (todos ou parciais), isolamento de gate e bloqueio de lote/conflito de merge. Gravações diretas permanecem como autoridade transacional; a emissão é best-effort pós-fluxo.

### D5 — terminalidade de análise (P2)

- **E39_ANALYSIS_TERMINAL_FAILURE** ganha reações ativas: 1→`A38_BLOCK_TASK_AFTER_ANALYSIS_FAILURE` (espelho de `MySqlAnalysisFailureBlocker`), 2→`chat_notify` (flag `governed_failure_analysis_terminal_failure`).
- `TaskCoordinator.handleGovernedFailure` emite o code catalogado `ANALYSIS_TERMINAL_FAILURE` (point `analysis_terminal_failure`) após o roteamento primário `ANALYSIS_FAILED` — conecta o evento morto ao caminho real sem alterar o desfecho primário.

### D6 — setup (P3)

- Eventos **setup_gate_recovered** (estado), **setup_blocked** (erro), **setup_reconciled** (estado) + reações `chat_notify`/`A03_BLOCK` com flags dedicadas.
- `GovernedSetupRouter` (best-effort, never-throws) pluggedo em: `SetupGateRecovery` (redispatch + alerta de janela), `SetupBlockedVisibility` (estagnação), `SetupCompletionConsumer`/`SetupCompletionSweeper` (reconciliação). Wiring em `start.ts` (consumer + sweeper) e `MySqlTaskCoordinatorRepository` (gate recovery). Alertas legados via `insertDeduplicatedChatMessage` permanecem a autoridade do chat.

### D7 — notificações de chat diretas (P3)

- Documentado como fallback legítimo nos 5 pontos (`DeployRepository:2593`, `ResumeTerminalGuard:201`, `VerificationRouting:298`, `DevelopmentExecutionRepository:2922`, `feature-sync-alert:151`): notas de contrato no código explicam que a ação de catálogo equivalente é `chat_notify` e quando cada ponto deve ser roteado por evento próprio. Nenhum comportamento alterado.

### D8 — observabilidade (P2)

- `MySqlEventLogger` (sink `LogSink`) grava append-only em `motor_event_log` com buffering/agrupamento (batch 50, flush 5s) e never-throws; plugado no `EventLogger` do `start.ts` junto do stdout. Fecha o ciclo "consultar as tabelas para saber o que aconteceu".

### Higiene do catálogo

- Conectados: **E36** (D3) e **E39** (D5) — reações ativas + emissão no código.
- Desativados (`active=0`, idempotente na 0129): E37_QUEUE_INVALID_MESSAGE, E38_QUEUE_UNEXPECTED_PROCESSING_STATE, E40_DEVELOPMENT_SESSION_LOST, E41_DEVELOPMENT_SESSION_LOOP, E42_DEVELOPMENT_PROTOCOL_EXHAUSTED, E43_DEVELOPMENT_ORPHAN_EXECUTION, E44_TEST_GATE_ORPHAN_JOB, E45_TEST_GATE_EXECUTION_FAILURE, E46_BASELINE_PREEXISTING_FAILURE, E47_TEST_RECOVERY_EXHAUSTED. Nunca mais "meio-registrados".
- Colisões de prefixo E36–E42: não renumerados (chaves de dados em `motor_occurrences`); família nova usa **E62–E69** (livre).

### Validação

- `npx tsc --noEmit` limpo.
- Suíte completa com MySQL real: **3206/3206 verdes** (308 arquivos originais + 3 novos: `primitives-governance-block.test.ts` 17 testes, `event-logger-sink-governed-setup.test.ts` 7 testes, `governed-failure-routing-points.test.ts` 5 testes).
- Journal drizzle: entrada `0129_auditoria_catalogo_eventos_reacoes` registrada (`migrations/meta/_journal.json`, idx 130).

### Pendências conhecidas (fora do escopo desta correção)

- Ligação das flags `governed_failure_*` em `motor_configuracoes` (decisão operacional do Alexandre — cada flag liga um ponto por vez, com rollback imediato via `valor='0'`).
- E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE e demais eventos da família 0075 sem conexão continuam ativos no catálogo (foram preservados; a higiene desta rodada cobriu apenas os 10 mortos listados na auditoria).
- Deploy do commit aguardando janela autorizada (regra do workspace: nunca deployar sem aval).
