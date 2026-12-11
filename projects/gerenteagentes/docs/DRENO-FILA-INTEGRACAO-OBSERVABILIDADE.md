# Dreno com fila de integração — contrato de observabilidade (task-p2-1272 / subtarefa 6)

> Doc viva. Referência do comportamento implementado em
> `motor-v3/src/deploy/DeployDiagnostics.ts` (diagnóstico) e nos pontos de
> emissão de eventos de chat (`DeployConsumer`, `DevelopmentExecutionConsumer`,
> `TaskCoordinator`). Contexto da política de dreno: tarefa "Dreno com fila de
> integração: deploy não espera execuções longas" (subtarefas 1-5).

## 1. Por que este contrato existe

Em 2026-12-10 os pedidos 600/601 ficaram retidos atrás das execuções DEV 2094
(llama-cpu-125b) e 2102 (alibaba) com `canStart:false` no
`GET /api/motor/deploy-diagnostics`, sem resposta legível sobre **o que** o
motor estava esperando. Com a fila de integração (subtarefas 1-5), o motivo da
espera passou a ter modos distintos — e cada modo precisa de (a) leitura no
diagnóstico e (b) rastro no chat da tarefa.

## 2. `GET /api/motor/deploy-diagnostics` (rota única, sem rotas novas)

Shape estendido (retrocompatível: `canStart`, `pendingRequests`, `reasons`
continuam existindo com o mesmo papel de portão de dispatch):

```jsonc
{
  "canStart": true,               // batch elegível para compor/dispatchar
  "pendingRequests": 2,
  "reasons": ["…"],               // bloqueios + notas informativas (legível)
  "drainMode": "integration-queue",  // ver tabela abaixo
  "heldIntegrations": 2,          // motor_held_integrations status='held'
  "drain": {
    "mode": "…",                  // igual a drainMode
    "integrationQueueFlag": true, // motor_configuracoes[motor.deploy.drain.integrationQueue]
    "pipelineDrainRequired": true,// motor_configuracoes[motor.deploy.require_pipeline_drained]
    "swapWindow": { "active": false, "holder": null, "batchId": null,
                    "ageSeconds": null, "remainingSeconds": null },
    "legacyDrain": { "active": false, "thresholdMinutes": 10,
                     "oldestPendingAgeMinutes": null, "oldestRequestId": null,
                     "readable": true },
    "deployLock":  { "readable": true, "locked": false, "lockedBy": null, "ageSeconds": null },
    "heldIntegrations": { "count": 2, "oldestAgeSeconds": 180 },
    "pending": { "total": 2, "blockedByOpenBlock": 0, "eligible": 2 },
    "waitingQueue": 0, "pendingDev": 0, "monitorActiveMissions": 0, "blocksUnderCorrection": 0,
    "reasons": ["…"]              // "porquê" detalhado por modo
  }
}
```

### Modos (`drainMode`) — derivados SEMPRE de fato persistido

| Modo | Condição (fonte) | Efeito no dispatch |
|---|---|---|
| `swap-window` | lease `DEPLOY_SWAP_LEASE_KEY` vivo com dono `deploy-batch:<id>` (`motor_queue_leadership`) | janela crítica do lote: claims DEV/analysis retidos; batch em swap tem prioridade |
| `integration-queue` | flag `motor.deploy.drain.integrationQueue` ligada **e** há `deploy_requests` pendentes | execuções longas NÃO seguram o lote; o batch compõe pelo snapshot atual da base; integrações concorrentes viram `held` |
| `legacy-drain` | flag desligada e pedidos pendentes | comportamento antigo preservado (fallback seguro da subtarefa 4/5) |
| `off` | nada acima | nada aguardando |

Regras derivadas daqui valem para todo o sistema (padrão da casa —
"quem conta e quem usa compartilham a decisão persistida"): o diagnóstico lê
as MESMAS tabelas/flags que os gates de claim e do batch escrevem; nada é
re-derivado do head ou de estado em memória do processo.

### Fail-safe

Toda leitura adicionada é envelopada em try/catch com default conservador e
nota legível em `drain.reasons` (`… ilegível …`). Uma falha de diagnóstico
jamais derruba a rota nem maqua bloqueio: swap ilegível = inativo (mesma
semântica do gate de claim), lock ilegível = livre, snapshot ilegível = zero.

### `canStart` no modo novo

Bloqueiam: deploy já em andamento, gate de testes vermelho, bloqueio do
monitor em correção, missão do monitor ativa, janela de swap ativa e —
exclusivamente no `legacy-drain` — o motivo legado "tarefas ativas".
No `integration-queue`, tarefas com execuções longas viram **nota informativa**
("execuções DEV em voo não seguram o lote no modo fila de integração: …"),
nunca bloqueio. Este é o cenário-alvo 600/601 coberto em
`test/deploy-diagnostics.test.ts`.

## 3. Eventos de chat da tarefa (nomes canônicos)

Payload sempre via `TaskEventSink.record(taskId, evento, 'motor', payload)`
(tabela `tarefa_eventos`), melhor-esforço: falha de chat nunca trava motor.

### `DEPLOY_DRAIN_MODE` (constante exportada `DEPLOY_DRAIN_MODE_EVENT`)

`action` distingue o momento:

| Emissor | Quando | Payload |
|---|---|---|
| `DeployConsumer` — `openCriticalIntegrationWindow` | lease de integração/swap ocupado por outro lote | `{mode:'swap-window', action:'batch_deferred', reasonCode:'integration_window_busy', leaseKey, batchId, note}` |
| `DeployConsumer` — `startPreparedBatch` | pipeline ainda com bloqueios de dreno | `{mode: vigente (integration-queue|legacy-drain), action:'batch_deferred', reasonCode:'pipeline_not_drained', batchId, blockers[]}` |
| `DeployConsumer` — `promoteBlockMerge` | base mudou antes do promote do bloco | `{mode:'swap-window', action:'batch_deferred', reasonCode:'block_promote_stale_base', …}` |
| `DevelopmentExecutionConsumer` | claim DEV retido pelo portão (`reserveNextSubtask` → `capacity_waiting` com reason de dreno) | `{mode:'swap-window'|'legacy-drain', action:'claim_held', reasonCode:'deploy_swap'|'deploy_drain', phase:'development'}` |
| `TaskCoordinator` | claim de análise retido (`capacity_waiting`); motivo lido de `task_runtime_facts.capacity_wait_reason_code` **após o commit** (fato persistido, nunca re-derivado) | `{mode:'swap-window'|'legacy-drain', action:'claim_held', reasonCode, phase:'analysis'}` |

Só motivos de dreno (`deploy_swap`/`deploy_drain`) geram o evento; esperas de
capacidade comuns (`provider_limit`, `project_limit`) seguem com os eventos
existentes da política de capacidade.

### `TASK_INTEGRATION_HELD` (nome já existente — estendido)

- Caminho original (`recordHeldIntegration`): verified durante lock de
  integração tomado pelo batch.
- Novo espelho: hold gravado na MESMA transação do gate pre_deploy
  (`continueAfterPreDeployGate`, subtarefa 1) — o consumer lê
  `motor_held_integrations` pós-commit
  (`findHeldIntegrationForTask`) e registra
  `{commit, reason:'integration_lock_held_by_batch_pre_deploy_gate', note?}`.
  Sem linha/sem leitura = silêncio.

## 4. Anti-spam

Os eventos `DEPLOY_DRAIN_MODE` de claim acompanham a cadência dos retries do
próprio gate (backoff de requeue/resume), tal como `capacity_waiting` já fazia
na análise; `batch_deferred` é por ciclo de despacho (1 por defer, não por
request). Retenção prolongada continua alertada por
`capacity_limit_wait_alert` (reconciler).

## 5. Testes que travam o contrato

- `test/deploy-diagnostics.test.ts` — cenário-alvo (DEVs longas + pendente ⇒
  `canStart:true`, `integration-queue`), swap-window com dono/idade,
  legacy-drain preservado, pedidos retidos por bloqueio, fail-safe de tabelas
  ilegíveis, gate vermelho, nome canônico do evento.
- `test/deploy-drain-mode-events.test.ts` — emissões `DEPLOY_DRAIN_MODE`
  (defer por pipeline e por janela ocupada; rótulo com flag desligada),
  espelho `TASK_INTEGRATION_HELD` do gate, claim DEV retido
  (`deploy_swap`/`deploy_drain`), não-ruído para outros motivos e
  retrocompatibilidade do construtor sem sink.
