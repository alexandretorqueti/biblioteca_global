# Dreno com fila de integração — política (task-p2-1272)

> **Status:** implementado (subtarefas 1-6), desligado por padrão
> (`motor.deploy.drain.integrationQueue = 0`). **Origem:** incidente de
> produção de 2026-12-10 — pedidos 600/601 retidos atrás das execuções DEV
> 2094 (llama-cpu-125b, horas de CPU) e 2102 (alibaba), com `canStart:false`
> em `GET /api/motor/deploy-diagnostics`. **Doc viva:** descreve o estado real
> do código, conferido em `motor-v3/src/deploy/` e `motor-v3/src/execution/`
> na merge desta tarefa. Contrato de observabilidade (shape da rota e eventos
> de chat): [`DRENO-FILA-INTEGRACAO-OBSERVABILIDADE.md`](DRENO-FILA-INTEGRACAO-OBSERVABILIDADE.md).

## 1. O problema

O gate de dreno, com `deploy_requests` pendentes, pausava o dispatch de NOVAS
execuções e esperava as execuções em andamento terminarem para compor o batch.
Execuções em modelos locais duram horas; tarefas pequenas concluídas ficavam
presas atrás de tarefas-monstro, e o deploy podia nunca sair (o dreno esperava
trabalho que ele mesmo impedia de avançar).

A diagnose (confirmada em código antes de codar): o dreno protegia **duas
coisas distintas acopladas**, e nenhuma das duas exige esperar tarefas inteiras.

## 2. As duas proteções desacopladas

| Proteção | O que protege | Janela real necessária | Mecanismo vigente |
|---|---|---|---|
| **(a) Serialização da integração na base** | `_journal.json` single-writer e a atomicidade do snapshot promovido — nenhum merge na base pode coincidir com compose/promote do batch (família de incidentes 3678/3680/3689-3692) | **minutos** (compose → promote → finalize), não horas | `motor_held_integrations` (fila) + leases de `motor_queue_leadership` (janela crítica do batch) |
| **(b) Virada blue-green** | workers vivos cortados pelo restart de API/motor | **só durante o swap** | recuperação já existente: `ActiveExecutionSweeper`, `AnalysisSessionRecoveryReconciler`, resumes level-triggered do `OrphanCapacityQueueReconciler` — o worker cortado retoma a sessão sem perder a entrega dos agentes |

Consequência: execuções DEV em voo **não seguram mais nem o lote nem os
claims**. O que segura é apenas a janela curta de swap (b), e a concorrência de
integração (a) virou fila persistida, não espera ativa.

## 3. Ciclo de vida do `held` (proteção a)

### 3.1 Fila

- Tabela `motor_held_integrations` (migration **0126**, puramente aditiva):
  `UNIQUE(tarefa_id)` — uma fila por tarefa; gravação `INSERT IGNORE`
  (reexecução do mesmo verified não duplica nem sobrescreve item já aplicado);
  `status enum('held','applied','failed')`; FK `tarefa_id → tarefas(id)` ON
  DELETE CASCADE.
- `motivo` (TEXT) é truncado por **bytes** via `truncateResultadoUtf8`
  (regra 2026-12-07 — coluna TEXT do MySQL mede-se em bytes, nunca `.length`).
- `base_commit_esperada` é **referencial** (o SHA validado pelo gate no momento
  do hold); o merge do reconciler é sempre sobre o tip atual de `branch_alvo`
  após sync com origin — nunca replay de base antiga (lição da família 3678:
  fato persistido, jamais re-derivado do head).

### 3.2 Persistência na MESMA transação do verified

Com a flag ativa e a janela de integração tomada por um batch, o verified **não
falha e nada é empurrado para a base**: a linha `held` é gravada na mesma
transação de aceitação do gate `pre_deploy`
(`DeployRepository.continueAfterPreDeployGate`), quando

- o `motor_deploy_lock` está tomado **ou** existe lease vivo
  `deploy-batch:*` (a janela de integração do batch é mais ampla que o lock de
  deploy — compose→finalize); e
- `task_runtime_facts.integration_commit_sha` é um SHA válido.

Rota espelho (idempotente, comutativa com a transação): o consumidor
(`DeployConsumer.tryIntegrateOnVerified` → `recordHeldIntegration`) grava a
linha pelo caminho fallback quando constata a janela tomada sem transação de
gate associada, e registra o evento de chat `TASK_INTEGRATION_HELD`; o gate,
que não tem acesso ao sink, é espelhado pós-commit via
`findHeldIntegrationForTask`. Falha de chat/fila nunca derruba o verified.

### 3.3 Reconciler (reaplicação level-triggered)

`HeldIntegrationQueueReconciler` (`src/deploy/`, ligado no boot em
`start.ts`; ciclo default **60s** — `MOTOR_HELD_INTEGRATION_RECONCILER_INTERVAL_MS`,
varredura de até **10 linhas** — `..._BATCH_SIZE`):

1. **Decide a janela** por ciclo (`windowState`, re-checada por linha):
   - `batch` — lock tomado por batch vivo (`pending`/`running`), ou lock novo
     dentro da graça de 120s: linhas seguem `held`;
   - `swap` — batch `running` com deploy remoto em curso (`remote_pid`): não
     integra durante a virada;
   - `stale_lock` — lock tomado cujo batch dono não existe ou já terminou:
     **nunca integra** (R7 — jamais deployar/integrar pela metade); alerta único
     durável com damping de 30min e o caminho legado assume (os ciclos de
     batches pendentes re-disparam os requests via `enqueuePendingDispatches`);
   - `unknown` — erro de leitura: adia (falha segura);
   - `free` — aplicar.
2. **Aplica sob o MESMO lease de integração** do caminho imediato
   (`withIntegrationLease` + `integrationResourceKey` do repositório da linha) —
   **jamais duas integrações concorrentes** (journal single-writer preservado).
   Uma tentativa por ciclo (`leaseWaitTimeoutMs=0`): lease ocupado = a linha
   fica `held`, sem fila de espera dentro do ciclo.
3. **Desfechos por linha** (UPDATE condicional `status='held'` — dois ciclos
   nunca aplicam/wakeiam a mesma linha duas vezes):
   - sucesso → `applied` + `markTaskIntegrated` + `TASK_INTEGRATED_TO_BASE` +
     **wake deduplicado** `DEPLOY_BATCH_DISPATCH_REQUESTED` (correlação
     determinística `held-integration-<id>`; pula se já há dispatch pendente);
   - conflito real de merge → `failed` + `TASK_INTEGRATION_CONFLICT` +
     `routeGovernedFailure('integration_conflict')` (bloqueio/chat pelo
     catálogo, como no caminho imediato);
   - falha operacional (git/lease/repo) → permanece `held` para o próximo ciclo.
4. As integrações aplicadas ficam visíveis ao próximo `claimBatch` pela
   contenção existente em `composeBatch` (patches já na base são pulados).

Level-triggered por construção (regra MEMORY 2026-12-04): o ciclo periódico
reavalia sozinho; nenhum held depende de evento de liberação do lock para ser
aplicado.

## 4. Janela de swap e pausa de claims (proteção b)

### 4.1 A janela

- **Lease de integração do batch**: o lote assume as chaves de integração de
  todos os membros (`integrationResourceKey` por layout/slug/repositório) com
  dono `deploy-batch:<batchId>` — tentativa best-effort no **compose** (não
  escreve na base; lease ocupado apenas atrasa a abertura da janela) e
  **portão duro antes de qualquer escrita na base**
  (`DeployConsumer.openCriticalIntegrationWindow`, passo 1.7 de
  `startPreparedBatch`): espera máx. 30s (`MOTOR_BATCH_WINDOW_ACQUIRE_WAIT_MS`),
  TTL 20min renovável (`MOTOR_BATCH_WINDOW_LEASE_TTL_MS`, renovado a cada
  transição). Insucesso ⇒ defer (`deferBatchForDrain` libera o adquirido na
  mesma transação; requests voltam a `pending` com retry/backoff) — nunca
  promove base parcial.
- **Lease global de swap**: `global:deploy-swap`
  (`DEPLOY_SWAP_LEASE_KEY`, `BatchIntegrationWindow.ts`), adquiridos juntos no
  portão duro e sobreviventes à liberação do lock de deploy — cobre
  **promote → `remote.start` → finalize → virada blue-green**. É a **única**
  janela que pausa claims novos.
- **Liberação sempre no caminho terminal** (padrão do incidente task-p2-898):
  os chokepoints `completeBatch`, `deferBatchForDrain`,
  `blockBatchForMergeConflict`, `isolateGateFailureMembers` e
  `reconcileOrphanPendingBatches` liberam por holder
  (`releaseBatchLeases`), e o catch de `startPreparedBatch` libera
  defensivamente. Liberações são pós-commit, melhor esforço — **o TTL é a
  última barreira**, nunca o contrário.

### 4.2 Claims durante requests pendentes

Com a flag ativa, o claim de NOVAS subtarefas (DEV em
`DevelopmentExecutionRepository.reserveNextSubtask` e análise em
`MySqlTaskCoordinatorRepository`) é segurado **apenas enquanto o lease de swap
está vivo** (`deploy-batch:*` em `global:deploy-swap`). Fora da janela, claims
seguem normalmente mesmo com `deploy_requests` pendentes — regressão direta do
cenário 600/601.

- Retenção usa motivo dedicado **`'deploy_swap'`** na mesma coluna
  `task_runtime_facts.capacity_wait_reason_code` (migration 0091; nenhum DDL
  novo; o enum TS é espelhado em todas as uniões do contrato) com evento
  canônico `DEPLOY_DRAIN_MODE {mode:'swap-window', action:'claim_held', …}` no
  chat da tarefa.
- **Retomada level-triggered**: `OrphanCapacityQueueReconciler.resumeDeployDrainWaits`
  reavalia por ciclo — swap-off → reemite wake deduplicado (`deploy_swap_released`
  / `deploy_swap_resumed`); retenção prolongada → alerta com damping
  (`deploy_swap_holding_claims`). Nunca só edge-event.
- Tarefas presas por `'deploy_swap'`/`'deploy_drain'` **não contam como
  bloqueio do dreno** (`pipelineDrainBlockers`) — ver §7, regras b3535/1181.
- Execuções DEV **já vivas continuam intocadas**: o motor não pausa nem mata
  workloads em voo para deployar. Se o restart cortar um worker, o
  `ActiveExecutionSweeper`/`AnalysisSessionRecoveryReconciler` e os resumes
  level-triggered retomam a sessão (coberto nos testes de ambiente da
  subtarefa 3/5).

### 4.3 Gates que PERMANECEM mesmo com a flag ligada

`pipelineDrainBlockers` continua exigindo, por risco real de snapshot
incoerente:

- `blocos_pendentes_correcao` — bloqueio em aberto COM monitor trabalhando é
  correção em voo sobre a mesma base; deployar ali publicaria metade de uma
  correção (missões duram minutos — serialização barata);
- `missoes_monitor_ativas` — o monitor é o single-writer do estado de
  falha/correção da casa; nunca se deploya competindo com ele.

`motor.deploy.require_pipeline_drained=false` (existente) continua desligando o
dreno de pipeline por inteiro.

## 5. Fallbacks e semântica de lock stale

Princípio único: **toda dúvida volta ao legado seguro; nunca deploy pela
metade (R7).**

| Situação | Decisão | Onde |
|---|---|---|
| Flag ausente / 0 / ilegível / erro de leitura | modo legado byte a byte (dreno por threshold espera execuções; sem fila, sem janela, sem queries extras) | `isDrainIntegrationQueueEnabled`, `isIntegrationQueueEnabled`, `parseIntegrationQueueFlag` |
| Lease/lock de janela ilegível | decidedor trata como **livre** (claim segue; promote protegido pelo caminho do batch, não pelo claim) | `isDeploySwapWindowActive`, gate do verified |
| Janela do batch com **holder morto/TTL expirado** (lock stale) | detecção (`batchWindowOwnerStatus`/`inspectLease`), alerta persistente com damping (`batch_window_stale_lock`), takeover do holder morto e **fallback legado de espera ativa** no mesmo lote (`window.staleFallback` → `waitForActiveExecutionsToComplete`) | `DeployConsumer.acquireWindowLease/openCriticalIntegrationWindow` |
| Reconciler vê lock stale | não integra nada; alerta único; caminho legado assume os requests | `HeldIntegrationQueueReconciler.windowState('stale_lock')` |
| Lease perdido na renovação durante o lote | alerta (`batch_window_lease_lost_on_renew`); nunca aborta deploy já em curso (a base foi promovida atômica) | `renewBatchWindowLeases` |
| Repositório sem wiring novo (contrato antigo/mocks) | `windowReleaseEnabled()` = falso ⇒ **zero queries** de lease nos chokepoints (parity posicional, lição GF13/2120) | `DeployRepository.windowReleaseEnabled` |

## 6. Observabilidade (`deploy-diagnostics`)

A rota única `GET /api/motor/deploy-diagnostics` passou a reportar `drainMode`
e o bloco `drain` completo (shape e fail-saves no doc de
[observabilidade](DRENO-FILA-INTEGRACAO-OBSERVABILIDADE.md)). Tabela
resumo — modos derivados **sempre de fato persistido** (as MESMAS tabelas/flags
que os gates escrevem; nada re-derivado de memória ou HEAD):

| `drainMode` | Condição (fonte) | Efeito |
|---|---|---|
| `swap-window` | lease `global:deploy-swap` vivo com dono `deploy-batch:*` (`motor_queue_leadership`) | única janela que retém claims; batch em swap tem prioridade |
| `integration-queue` | flag `motor.deploy.drain.integrationQueue` ativa **e** há pedidos pendentes | execuções longas NÃO seguram o lote; batch pelo snapshot atual; verifieds da janela viram `held` |
| `legacy-drain` | flag desligada e pedidos pendentes | comportamento histórico preservado (fallback) |
| `off` | nada acima | nada aguardando |

No chat da tarefa, o motivo da espera é registrado como `DEPLOY_DRAIN_MODE`
(`batch_deferred` / `claim_held`, reasonCodes `integration_window_busy`,
`pipeline_not_drained`, `block_promote_stale_base`, `deploy_swap`,
`deploy_drain`) — só motivos de dreno geram evento; esperas de capacidade
comuns seguem com os eventos próprios da política de capacidade.

## 7. Regras anticorrida herdadas (onde valem neste código)

| Regra (incidente) | Aplicação aqui |
|---|---|
| **b3535** (2026-11-23): tarefa segurada pelo próprio dreno jamais bloqueia o deploy que a liberaria — espera circular request 437 × tarefa 1107 | `pipelineDrainBlockers` exclui waiters `'deploy_drain'` **e** `'deploy_swap'` (`capacity_wait_reason_code NOT IN (…)`) |
| **Tarefa bloqueada** (2026-12-03, deadlock tarefa 1181 × batches 1167/1175/1184): pendência de decisão humana não é trabalho acionável do motor | subtarefas `pending` de tarefa com bloqueio em aberto não contam no dreno; coerente com a elegibilidade de `evaluateDeployDrain` |
| **Família 3678/3680/3689-3692** (journal single-writer; base = fato persistido) | nenhum merge na base coincide com o snapshot: batch e integradores disputam as MESMAS chaves de `motor_queue_leadership`; `base_commit_esperada` é referencial e o reconciler integra sobre o tip atual pós-sync, nunca replay |
| **task-p2-898** (liberação sempre no caminho terminal) | os 5 chokepoints terminais liberam os leases do holder + catch defensivo; TTL é a barreira residual |
| **MEMORY 2026-12-04** (espera por recurso comum precisa de retomada level-triggered) | reconciler de helds é periódico (não edge); `resumeDeployDrainWaits` reemite wake do swap a cada ciclo; alerta durável em retenção longa |
| **MEMORY 2026-12-07** (quem conta e quem usa compartilham a decisão persistida; truncate em bytes) | `deployClearance` resolve a flag UMA vez e propaga a `pipelineDrainBlockers(integrationQueue)`; o claim lê a flag da MESMA query de limites já bloqueada (zero queries novas no legado); `motivo` truncado por bytes |

## 8. O que NÃO mudou (fronteira explícita)

- **Capacidade de provider** — [`specs/politica-capacidade-provider.md`](../specs/politica-capacidade-provider.md)
  permanece a fonte canônica, intacta. `deploy_drain`/`deploy_swap` são waits
  globais à margem da cadeia de provider; nada do gate `selectProviderChainPair`
  ou da reserva reserved→runner foi alterado.
- **Blue-green em si** — `deploy.sh`, virada, materiais, drenagem do swap:
  iguais; mudou só o QUE o dreno espera.
- **Rotas de API** — nenhuma rota nova; `deploy-diagnostics` foi estendida de
  forma retrocompatível.
- **Comportamento legado com a flag desligada** — byte a byte (incl. "zero
  queries extras" para os contratos antigos; fallback seguro da subtarefa 4/5).

## 9. Testes que travam o contrato

- `test/deploy-held-integrations-queue.test.ts` — verified na janela → `held`
  na mesma transação, flag off = legado sem efeito, rotas comutativas,
  truncamento por bytes.
- `test/motor-held-integrations-migration-0126-mysql.test.ts` — DDL/idempotência
  da fila.
- `test/deploy-held-integration-reconciler.test.ts` — hold aplicado na primeira
  janela livre **sobre a base nova**, wake dedup, swap adia, stale_lock alerta
  e não integra, flag off = ciclo inerte.
- `test/deploy-clearance-snapshot-mode.test.ts`,
  `test/deploy-consumer-snapshot-wait.test.ts`,
  `test/deploy-snapshot-claim-mysql.test.ts` — cenário-alvo: DEVs longas vivas +
  pedido pendente ⇒ batch despachado sem espera; verifieds da janela viram
  held; legado preserva a espera ativa.
- `test/deploy-batch-critical-window.test.ts`, `-mysql.test.ts`,
  `-realgit.test.ts` — janela única demonstrada (jamais duas integrações
  concorrentes), portão duro pré-promote, takeover de holder morto, liberação
  por todos os chokepoints, GF13 (sem queries extras no contrato antigo).
- `test/claim-swap-window-1272.test.ts`, `-mysql.test.ts` — claims DEV/análise
  segurados só na janela de swap; retomada level-triggered; motivo
  `'deploy_swap'` no fato persistido.
- `test/deploy-diagnostics.test.ts`, `test/deploy-drain-mode-events.test.ts` —
  tabela `drainMode` e eventos de chat (§6).

## 10. Referências cruzadas

- Observabilidade (shape + eventos): [`DRENO-FILA-INTEGRACAO-OBSERVABILIDADE.md`](DRENO-FILA-INTEGRACAO-OBSERVABILIDADE.md)
- Integração imediata na base: [`INTEGRACAO-NA-VERIFICACAO.md`](INTEGRACAO-NA-VERIFICACAO.md)
- Locks/concorrência do motor: [`CONCORRENCIA-E-LOCKS-MOTOR.md`](CONCORRENCIA-E-LOCKS-MOTOR.md)
- Deploy por bloco (GF10, toggle): [`FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md`](FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md)
- Deploy agrupado/ociosidade: [`DEPLOY-AGRUPADO-MOTOR-OCIOSO.md`](DEPLOY-AGRUPADO-MOTOR-OCIOSO.md)
- Capacity provider (fora de escopo, fronteira): [`../specs/politica-capacidade-provider.md`](../specs/politica-capacidade-provider.md)
- Recuperação de sessões órfãs: [`../motor-v3/docs/RECONCILIADOR-SESSOES-ORFAS.md`](../motor-v3/docs/RECONCILIADOR-SESSOES-ORFAS.md)
