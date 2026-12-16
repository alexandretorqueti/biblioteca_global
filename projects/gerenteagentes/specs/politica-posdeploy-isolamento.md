# Isolamento do Pós-Deploy — fila, cota, lane, cadeia e timeout (motor-v3)

- **Status:** vigente (implementado na tarefa `monitor-posdeploy-leitura-20261215`; este arquivo é a fonte canônica da política de isolamento da auditoria pós-deploy)
- **Última atualização:** 2026-12-16 — subtarefa 6 (regressão + documentação viva)
- **Linhagem:** `742b51ee` (subtarefa 2202 — fundação: migration 0139 + schema + contrato shared), `e93b986f` (subtarefa 2 — fila dedicada `motor.postdeploy`), `fc2ceb5f` (subtarefa 2204/3 — pós-deploy fora da cota, lane própria, reemissão delayed durável), `12daee8f` (subtarefa 3 — testes de capacidade/dreno MySQL real), `752338bf` (subtarefa 4 — cadeia POSTDEPLOY + timeout por projeto + parede física), `1f057651` (subtarefa 5 — API de config + tela de seleção).
- **Decisão do Alexandre:** 2026-12-15 21:08 (fila própria, fora dos limites de modelo, nunca trava deploy) e 21:13 (cadeia de modelos própria `POSTDEPLOY`, com modelo local pesado exclusivo da auditoria).

---

## 1. Invariante central

**A auditoria pós-deploy (`PostDeployVerifier`, leases `phase='postdeploy_monitor'`) é read-only e isolada: nunca compartilha a fila principal, nunca consome cota de provider do pipeline e nunca trava deploy.**

O **Monitor clássico escritor** (`motor.monitor`, `phase='monitor'`, triagem/correção de bloqueios) continua exatamente como sempre foi: conta na capacidade, bloqueia dreno/deploy e trata bloqueios. As duas coisas que o nome "monitor" junta não devem mais ser confundidas em nenhum contador, fila ou gate:

| Dimensão | Monitor clássico (escritor) | Auditoria pós-deploy (read-only) |
|---|---|---|
| Fila | `motor.monitor` (inchangeiável) | **`motor.postdeploy`** (dedicada, subtarefa 2) |
| Cota de provider | conta em `monitor_count` + `limite_execucao_total` | **não conta** (subtarefa 3) |
| Concorrência | limites do pipeline | **lane própria** `MOTOR_POSTDEPLOY_MAX_CONCURRENT` (default 1) |
| Dreno/deploy | **bloqueia** (legítimo — `missoes_monitor_ativas`) | **nunca bloqueia** (provado por teste de dreno) |
| Cadeia de modelos | `project_model_selection tipo='MONITOR'` | **tipo='POSTDEPLOY'**, fallback `MONITOR` (subtarefa 4) |
| Timeout | regras do monitor | **por projeto** (`projeto_motor_config.postdeploy_timeout_ms`), teto por env |

## 2. Superfície de dados

| Objeto | Papel |
|---|---|
| fila `motor.postdeploy` (+ `.retry`, `.dlq` derivadas do nome) | transporte exclusivo do gatilho `DEPLOY_BATCH_SUCCEEDED`, retries e retomada level-triggered da auditoria |
| `motor_outbox.destination_queue` | roteamento durável; linhas `motor.postdeploy` publicadas pelo `postDeployOutbox` (mesmo padrão do `monitorOutbox`) |
| `motor_active_executions.phase='postdeploy_monitor'` | lease da auditoria; fonte da contagem da lane; **fora** de `monitor_count` e do dreno |
| `project_model_selection.tipo` (ENUM 0139: `DEV/ANALYST/MONITOR/POSTDEPLOY`) | cadeia própria da auditoria, **por projeto**; opcional |
| `projeto_motor_config.postdeploy_timeout_ms` (0139, NULL = default) | timeout por projeto da auditoria |
| `motor_postdeploy_verifications` | claim idempotente por `batch_id` + `retry_count`; fonte da classificação DLQ da família `postdeploy` |
| `global_model_selection` | **permanece com exatamente 3 tipos**; a propagação global nunca toca linhas POSTDEPLOY |

## 3. Fila dedicada `motor.postdeploy` (subtarefa 2)

- **Roteamento do gatilho:** `DeployRepository.completeBatch` publica `DEPLOY_BATCH_SUCCEEDED` com **destino explícito** na fila dedicada (`insertOutboxMessage(..., resolvePostDeployQueueName())`). `DEPLOY_BATCH_FAILED`, `TASK_DEPLOYED`, `TASK_DEPLOY_BLOCKED`, `TASK_BLOCKED`, `TASK_RESUME_REQUESTED` permanecem no roteamento padrão (`motor.commands`/`motor.monitor`). O roteamento padrão (`insertOutbox` privado) também foi blindado: se algum caminho irmão um dia rotear `DEPLOY_BATCH_SUCCEEDED` por ali, o destino dedicado é preservado.
- **Consumidor próprio:** `postDeployQueueConsumer` (`QueueConsumer` sobre `RabbitMqTransport` dedicado) despacha a mensagem direto ao `PostDeployVerifier.handle`. O dispatch do consumidor principal (`motor.commands`) **não chama mais o verifier** — a auditoria saiu do caminho crítico dos comandos. As tarefas corretivas (`TASK_CREATED`/`TASK_RESUME_REQUESTED`) continuam em `motor.commands` (caminho do pipeline, inalterado).
- **Outbox próprio:** `postDeployOutbox` (`OutboxPublisher`) filtra `destination_queue='motor.postdeploy'`; start/stop junto do bloco durável (mesma janela de liderança/leases; boot scan e retomada de retries fire-and-forget cobrem o gap do swap de fila).
- **Retry/DLQ:** `retryQueue = <fila>.retry`, `deadLetterQueue = <fila>.dlq`; DLQ da fila nova entra nos probes de profundidade e no `DlqReconciler` com a **família `'postdeploy'`** — classificação pela verificação do batch (`motor_postdeploy_verifications`): `pending`/`running` ⇒ recuperável (claim idempotente protege contra duplicidade); terminal ou ausente ⇒ obsoleta.
- **Prefetch:** `MOTOR_POSTDEPLOY_PREFETCH` é aceito (default 1), mas o normalizador do transporte impõe o piso `MIN_RABBITMQ_PREFETCH` (4) — o mesmo das demais filas. O isolamento vem de transporte/consumer/outbox próprios, não de prefetch.

**Testes nomeados:** `test/deploy-batch-outbox-routing.test.ts` (sucesso→`motor.postdeploy`; falha→`motor.commands`), `test/postdeploy-verifier-wiring.test.ts` (wiring estático + funcional; `isolamento: lotação de motor.commands não atrasa o consumo da auditoria (e vice-versa)`), `test/dlq-reconciler.test.ts` (`postdeploy: verificação pendente/running é recuperável; terminal/ausente é arquivada`).

## 4. Pós-deploy fora da cota de provider (subtarefa 3)

- `providerCapacityDecision` (`src/execution/ProviderCapacity.ts`): `monitor_count` conta **apenas `phase='monitor'`**. Antes contava `IN ('monitor','postdeploy_monitor')` — a auditoria de até 15 min consumia slot do provider e podia esfomear DEV/ANALISE (crítico em vllm limite 1/2).
- `PostDeployVerifier.registerMonitorExecution`: o gate `providerHasCapacity(connection, provider, 'monitor')` foi **removido** — a auditoria não consulta nem consome `motor_provider_limits`.
- O Monitor clássico permanece contado (mesma query, `phase='monitor'`) e o dreno continua contando apenas `phase='monitor'` (`missoes_monitor_ativas`, `DeployRepository`) — `postdeploy_monitor` **não entra** em nenhum contador de bloqueio de deploy.

**Testes nomeados:** `test/postdeploy-capacity-claim-mysql.test.ts` (limite total=1 + lease postdeploy vivo → claim DEV/analysis **dispõe**; lease monitor escritor vivo → **bloqueado**, preservado), `test/postdeploy-lane-capacity-mysql.test.ts`, `test/postdeploy-lane-capacity-isolation.test.ts` (evidência estática a/b/c).

## 5. Lane própria — `MOTOR_POSTDEPLOY_MAX_CONCURRENT`

- Guarda única de concorrência da auditoria: `COUNT(*) motor_active_executions WHERE phase='postdeploy_monitor' AND expires_at > NOW() < maxConcurrent` (default **1**). Avaliada em três pontos: **antes do claim**, **na corrida pós-claim** e **dentro da transação de registro** (o INSERT ainda não ocorreu, então a própria execução não se conta).
- Lane cheia → a mensagem **não é reivindicada**; o `handle` **reemite a mesma mensagem para `motor.postdeploy` com timestamp FUTURO** (`+MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS`, default 30s) via outbox — o `OutboxPublisher` só publica linhas com `timestamp <= NOW()`, então não há polling extra nem mensagem visível antes da hora (fallback direto por transporte só para adaptadores sem outbox, com `setTimeout.unref`).
- A reemissão é identificável: `messageId/executionId/correlationId = lane-full-<original>-<ts>-<rnd>` (correlation novo porque a chave única type+task_id+correlation_id da migration 0094 descartaria a reemissão no `ON DUPLICATE KEY`), `causationId = messageId` original, gravada com a opção `respectMessageTimestamp` do `insertOutboxMessage`.
- Corrida após o claim → `undoPendingClaim` (DELETE da linha `pending`) desfaz o claim **atomicamente** — nenhum pending permanente; o bootScan (`pv.id IS NULL`) torna o batch reivindicável de novo.
- Eventos: `postdeploy_lane_full` (sink de eventos da tarefa, com `delayMs` e flag `race`), `decision/skipped` com `reasonCode` no operation log.

**Teste nomeado:** `postdeploy-lane-capacity-mysql.test.ts` — `(b) lane própria: segunda auditoria adiada e executada após a primeira` e `corrida da lane: claim feito e lane cheia no register → claim desfeito + reemissão delayed`.

## 6. Cadeia POSTDEPLOY com fallback MONITOR (subtarefa 4/5)

- Migration **0139** amplia o ENUM de `project_model_selection.tipo` para `('DEV','ANALYST','MONITOR','POSTDEPLOY')` (aditivo ao fim).
- `monitorProvider`/`monitorModels` do verifier consultam primeiro a cadeia **POSTDEPLOY** habilitada (`enabled=1 ORDER BY ordem`); **sem nenhuma linha POSTDEPLOY** habilitada → **fallback retrocompatível para MONITOR** (projetos existentes não mudam de comportamento). Linhas POSTDEPLOY com `enabled=0` não contam para impedir o fallback.
- O **Monitor clássico escritor** (`MonitorResolutionConsumer`) segue lendo `tipo='MONITOR'` — intocado.
- `global_model_selection` e a propagação `saveGlobalModelSelection` permanecem com os 3 tipos originais; o contrato da API **rejeita** POSTDEPLOY na configuração global, e os DELETE/INSERT da propagação são filtrados por tipo (nunca apagam linhas POSTDEPLOY de projeto).
- **Tela Seleção de modelos** (`ModelSelectionScreen`): nova aba **"Pós-deploy (auditoria)"** com o mesmo editor de ordem/enabled/provider das demais cadeias, campo de **timeout por projeto** (minutos; vazio = default) e a nota da diretriz:

> **Diretriz do Alexandre (2026-12-15):** a cadeia Pós-deploy aceita **provedores EXCLUSIVOS da auditoria** (ex.: `vllm-4090`, `llama-cpu-125b` — hoje fora de DEV/ANALYST/MONITOR), para que o modelo local pesado **nunca dispute hardware com o pipeline**. Sem linhas POSTDEPLOY salvas, a auditoria usa a cadeia Monitor (fallback retrocompatível).

**Testes nomeados:** `postdeploy-verifier-subtask4.test.ts` (cadeia própria, fallback, enabled=0, provider próprio, escritor segue MONITOR), `packages/shared/src/__tests__/model-selection.test.ts` (POSTDEPLOY aceito; REVIEW/postdeploy rejeitados), `api/__tests__/gerenteagentes.service.global-model-selection-propagation.spec.ts` (propagação nunca toca POSTDEPLOY; global com POSTDEPLOY → 400), `screens/__tests__/ModelSelectionScreen.test.tsx`.

## 7. Timeout por projeto — configurável e com parede física (subtarefa 4)

Ordem de resolução do timeout **efetivo** (`resolveEffectiveTimeoutMs`):

```
timeoutEfetivo = min( projeto_motor_config.postdeploy_timeout_ms          (migration 0139, via projetos_captados.slug)
                      ?? env MOTOR_POSTDEPLOY_TIMEOUT_MS (default 900_000),
                      teto env MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS (default 3_600_000) )
```

- O `WorkerLauncher` do pós-deploy é construído com o **teto** (não com os 900s fixos) em `timeoutMs`/`globalTimeoutMs`; o **deadline por projeto** chega ao launcher pelo parâmetro `deadlineAt` já existente de `executeTask` (limitado a `min(globalTimeoutMs, orçamento)`). Sem isso, um projeto configurado acima de 900s seria cortado pelo teto fixo do launcher.
- **Lease coerente:** `expires_at` do lease nasce `timeoutEfetivo + 5min` de margem; o heartbeat de 30s do attempt **renova** `heartbeat_at/expires_at` — com timeout > 20min o `ActiveExecutionSweeper` não varre auditoria viva.
- **API/UI:** `GET/PUT /api/gerenteagentes/postdeploy-config/:projectKey` (`{timeoutMs: number|null}`; `null` restaura o default do Motor; piso 60s; teto = env de ceiling; mesmos papéis de model-selection por projeto: admin/gerente/operador).
- **Falha por timeout é PAREDE FÍSICA, nunca veredito** (`failureSignature` c6e66bd7 estendido com o padrão "timeout global do worker atingido"): quando o worker devolve `success=false` com assinatura de orçamento (`compaction`/`output_limit`/`run_timeout`), o verifier **não** parseia nem persiste veredito — registra `postdeploy_physical_wall` (+ `_rescheduled`), alerta humano fail-open (`blockReason='postdeploy_physical_wall'`) e segue retry técnico dentro de `maxRetries` pela fila dedicada; esgotados, status técnico `failed` com evidência da parede. `INCONCLUSIVO`-com-raw-vazio mantém o alerta existente (`postdeploy_inconclusive_no_raw`).

**Testes nomeados:** `postdeploy-verifier-subtask4.test.ts` — `(deadlineAt ≈ agora+T, T > 900s)`, `sem coluna → timeoutMs efetivo`, `default 900s`, `coluna ausente não derruba`, `clamp min(timeoutMs, teto)`, `erro de timeout do launcher → run_timeout ... sem veredito`.

## 8. Envariantes de dreno (nunca trava deploy)

- `pipelineDrainBlockers`/`missoes_monitor_ativas` contam apenas `phase='monitor'` — auditoria em voo (fila nova, lease ativo) **não impede que o lote seja composto/promovido**.
- Monitores escritores permanecem bloqueadores legítimos; `blocos_pendentes_correcao` segue intocado (bloqueio aberto + monitor trabalhando continua bloqueando).

**Teste nomeado:** `postdeploy-dreno-batch-mysql.test.ts` (3 casos: auditoria em voo → lote composto/promovido; escritor vivo → bloqueia; bloco de correção → intocado).

## 9. Environment vars da lane pós-deploy

| Env | Default | Papel |
|---|---|---|
| `MOTOR_POSTDEPLOY_QUEUE` | `motor.postdeploy` | nome da fila dedicada (retry/DLQ derivados: `<fila>.retry`, `<fila>.dlq`) |
| `MOTOR_POSTDEPLOY_PREFETCH` | 1 (piso real 4 pelo normalizador) | prefetch do transporte dedicado |
| `MOTOR_POSTDEPLOY_MAX_CONCURRENT` | 1 | limite da lane própria (nunca compartilha cota do pipeline) |
| `MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS` | 30000 | delay da reemissão adiada quando a lane está cheia |
| `MOTOR_POSTDEPLOY_TIMEOUT_MS` | 900000 | timeout default da auditoria (sem coluna por projeto) |
| `MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS` | 3600000 | teto do timeout (clamp do efetivo e `globalTimeoutMs` do launcher); também é o teto validado pela API de config |

Já existentes e mantidas: `MOTOR_POSTDEPLOY_MAX_ATTEMPTS`, `MOTOR_POSTDEPLOY_MAX_CORRECTIONS`, flag `motor.postdeploy_verification.active`.

## 10. Migration 0139 (`0139_postdeploy_lane.sql`)

- (a) `ALTER TABLE project_model_selection MODIFY tipo ENUM('DEV','ANALYST','MONITOR','POSTDEPLOY') NOT NULL` — aditivo ao fim; dados preservados; re-execução é no-op estrutural.
- (b) `projeto_motor_config.postdeploy_timeout_ms BIGINT NULL` — idempotente via `information_schema` (helper `__bg_ensure_column_0139`, padrão da 0013); NULL = default do Motor.
- Journal: `idx 140`, `tag 0139_postdeploy_lane`, após a 0138, `when` crescente.
- **Rollback documentado no cabeçalho** (não executado): DROP COLUMN + enum shrink — o shrink do ENUM só é possível após remover as linhas POSTDEPLOY existentes.
- O DDL de scratch dos testes (`POSTDEPLOY_VERIFIER_TEST_DDL`) espelha (a)/(b) com `ALTER` direto (pré-0139 fiel + pós-estado), preservando a tabela `motor_provider_limits` apenas por compatibilidade estrutural — a auditoria não a consulta mais.

## 11. O que este isolamento NÃO muda (fronteira)

- Comportamento do **Monitor clássico** (triagem/correção, bloqueio de deploy, cota) além do que a própria política exige (sair do IN do monitor_count não altera o `phase='monitor'`).
- **Protocolo de veredito e parsers** da base `a07690fa` (incl. `contractTextHeal`): intocados — a auditoria continua parseando veredito só quando o worker terminou sem parede física.
- **Criação de tarefas corretivas / anti-loop** do pós-deploy: caminho e limites inalterados (continuam em `motor.commands`).
- Capacidade das demais lanes (DEV/ANALYSIS/REVIEW/MONITOR) e configuração do OpenClaw.

## 12. Diagnóstico rápido (runbook)

- **Auditoria "sumiu" do batch:** verificar `motor_outbox.destination_queue='motor.postdeploy'` (gatilho), profundidade de `motor.postdeploy`/`.retry`/`.dlq` e `motor_postdeploy_verifications.status`.
- **Auditoria presa em reemissão:** `postdeploy_lane_full` no event sink com `delayMs`; conferir `MOTOR_POSTDEPLOY_MAX_CONCURRENT` e leases `postdeploy_monitor` vencendo (`expires_at`).
- **Projeto com timeout maior que o esperado não respeitado:** conferir `postdeploy_timeout_ms` da coluna (join por slug) e o teto `MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS` (clamp).
- **Veredito estranho após timeout:** deve haver `postdeploy_physical_wall` com `signature=run_timeout` — se houver veredito parseado junto, é regressão da §7.
- **Auditoria usando o modelo errado:** confirmar linhas POSTDEPLOY `enabled=1` (senão é fallback MONITOR por design) e que a cadeia global não tenta definir POSTDEPLOY (rejeitado pela API).
