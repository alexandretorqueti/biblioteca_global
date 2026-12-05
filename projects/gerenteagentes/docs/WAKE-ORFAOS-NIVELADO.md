# Wake Nivelado de Tarefas Órfãs (`OrphanWorkWakeReconciler`)

> Data: 2026-12-04 · Autor: Gerente de Agentes (tarefa `wake-nivelado-orfaos-com-trabalho`, subtarefa 2)
> Incidente motivador: tarefa 1185 (tarde de 2026-12-04) — e contexto do incidente da manhã (chain 1200/1201/1202 em `provider_limit`).

## O problema (gatilho)

Em 2026-12-04 o pipeline travou duas vezes com sintomas diferentes e a mesma
fragilidade estrutural:

1. **Manhã** — chain 1200/1201/1202 parkada em `provider_limit` com lease zumbi
   em `motor_active_executions`. Corrigida por retomada level-triggered na wait
   queue (`resumeCapacityLimitWaits`, merge `e466bf50`) + `ActiveExecutionSweeper`.
2. **Tarde** — tarefa 1185 com subtarefas 1794/1795 `pending`, **sem lease**,
   **sem linha na `motor_execution_wait_queue`**, `reason` NULL. Batch de deploy
   277 falhou `pipeline_not_drained`. A única saída foi `POST /api/motor/task/1185/enqueue`
   manual.

**Diagnóstico:** os caminhos de rejeição de claim parkem corretamente na fila
(`DevelopmentExecutionRepository.ts` → `enqueueCapacityWait('deploy_drain')`;
`MySqlTaskCoordinatorRepository.ts` → `recordCapacityWait`), e os reconciliadores
(`resumeDeployDrainWaits`, `resumeCapacityLimitWaits`, `cleanStaleCapacityQueue`)
varrem **somente** a `motor_execution_wait_queue`. Uma tarefa com trabalho
acionável que **não está na fila** (fila vazia, lease morto, comando perdido)
fica invisível a todos os reconciliadores e nunca é reavaliada sem mão humana.

## A rede de segurança

`motor-v3/src/execution/OrphanWorkWakeReconciler.ts` — varredura periódica
**level-triggered** no padrão do `OrphanCapacityQueueReconciler` /
`ActiveExecutionSweeper`:

- Roda **apenas no líder**: instanciado dentro de `startDurableServices`
  (`start.ts`), chamada exclusiva de `QueueLeadership.onAcquired`. Passada única
  no boot + timer `unref()`; `stop()` no shutdown; guarda `reconciling` impõe
  não-sobreposição de ciclos; falha de banco é logada sem derrubar o ciclo.
- Não usa lock próprio além da liderança; não requer migration (o estado de
  controle — damping e contagem de loop — vive em `tarefa_eventos`).

### Consulta de candidatas (uma única query, ≤50 por ciclo)

Candidata = tarefa que simultaneamente:

| Condição | Cláusula |
| --- | --- |
| não pausada | `t.paused_at IS NULL` |
| não terminada | `f.terminal_status IS NULL` (`LEFT JOIN task_runtime_facts`) |
| sem bloqueio aberto | `NOT EXISTS bloqueios b … b.resolved_at IS NULL` |
| invisível à fila | `NOT EXISTS motor_execution_wait_queue q … q.status='waiting'` |
| sem lease vivo | `NOT EXISTS motor_active_executions e … phase IN ('analysis','development') AND e.expires_at > NOW()` |
| trabalho acionável | `EXISTS subtarefa pending da geração atual` **OU** (`nenhuma subtarefa` E `nenhuma analyst_task_sessions ativa` E `analysis_started_at IS NULL` E `clarification_pending_at IS NULL`) |
| ociosa | `GREATEST(f.updated_at, MAX(subtarefas.updated_at)) < NOW() - INTERVAL idle MINUTE` |

`ORDER BY última atividade ASC` (mais antiga primeiro). Sem relógio de atividade
confiável (fato ausente ⇒ `GREATEST` NULL), a tarefa **não** entra — não se acorda
o que não se pode provar ocioso. A fase é derivada na query: `development`
(pending na geração atual) ou `analysis` (ramo sem subtarefas).

O ramo `analysis` exige ausência de sessão ativa de propósito: sessão de análise
existente é cobertura do `AnalysisClaimReconciler` /
`AnalysisSessionRecoveryReconciler` — não duplicar.

### Republicação

Para cada candidata (fora do damping):

1. Busca o `message_id` do comando mais recente da tarefa no `motor_outbox`
   (`TASK_READY_FOR_PROGRAMMING` / `TASK_RESUME_REQUESTED` / `TASK_ENQUEUED`) —
   vira apenas **`causationId`**.
2. Chama `TaskExecutionReconciler.reconcileTask(taskId, 'orphan_work_wake',
   { causationId })` — a **mesma função** do enqueue manual. Deduplicação de
   comando pendente já embutida (`hasUnfinishedCommand`); elegibilidade real
   (dependências, seq, sessões ativas) reavaliada lá dentro. Se retornar
   `enqueued:false`, nada é gravado (contador `ignoradas`).
3. **Correlação nunca é herdada** (regra do incidente 1070): sem
   `correlationId` explícito, `insertOutboxMessage` dá raiz própria à mensagem
   nova; `causationId` só aponta para a antiga.
4. **Nunca insere em `motor_execution_wait_queue`** — waiters fantasma quebram
   o gate de deploy drain (incidente da manhã).

### Envs

| Env | Default | Significado |
| --- | --- | --- |
| `MOTOR_ORPHAN_WORK_INTERVAL_MS` | 60000 | intervalo do ciclo |
| `MOTOR_ORPHAN_WORK_IDLE_MS` | 600000 | ociosidade mínima para candidatar (10 min) |
| `MOTOR_ORPHAN_WORK_DAMPING_MS` | 120000 | janela de damping por (tarefa, fase) (≥2 min) |

### Eventos duráveis (`tarefa_eventos`, origem `motor`)

- **`wake_orphan_reissued`** — um por repostagem bem-sucedida
  (`enqueued=true`), payload: `phase`, `motivo: 'fila_vazia_trabalho_acionavel'`,
  `ageMs`, `messageId` (da nova mensagem), `causationId` (da antiga),
  `commandType`. Também é o estado de controle do damping (consulta por
  `payload.$.phase` na janela).
- **`wake_orphan_reissue_loop`** — alerta único por dia/tarefa quando a contagem
  de `wake_orphan_reissued` do dia (`DATE(created_at)=CURDATE()`) atinge 3+
  (idempotente por `NOT EXISTS`; `console.warn`). Sinal de loop de rejeição:
  o wake está sendo publicado e re-parkado repetidamente — investigar capacidade/cooldown/gate.

### Telemetria

Um JSON por ciclo no padrão `active_execution_sweep`:

```json
{"event":"orphan_work_wake_cycle","candidatas":0,"repostadas":0,"ignoradas":0,"suprimidasDamping":0}
```

## Relação com os demais mecanismos

| Mecanismo | Cobre | Não cobre |
| --- | --- | --- |
| `OrphanCapacityQueueReconciler` | tarefas **na** wait queue (cooldown, limites, deploy_drain) + sessões órfãs | tarefa sem linha `waiting` (o caso 1185) |
| `ActiveExecutionSweeper` | leases vencidos (`expires_at` + janela de graça) | reavaliar a tarefa liberada |
| `AnalysisClaimReconciler` / `AnalysisSessionRecoveryReconciler` | sessão de análise **existente** órfã | tarefa sem sessão e sem subtarefa |
| `TaskExecutionReconciler.reconcileAll()` | passada única no boot | quedas após o boot |
| **`OrphanWorkWakeReconciler`** | **trabalho acionável sem fila, sem lease, sem comando — nivelado e contínuo** | tarefas pausadas/bloqueadas/terminadas (por desenho) |

## Relação com o POST /api/motor/task/:id/enqueue (manual)

O endpoint manual continua canônico para intervenção imediata (e é o que o
monitor usava como única saída). O reconciliador o torna desnecessário no
cenário órfão: ambos convergem para o **mesmo** `TaskExecutionReconciler.
reconcileTask`, com as mesmas garantias transacionais de deduplicação — ou
seja, wake automático e enqueue manual nunca produzem comandos duplicados.
Regra de intervenção: se uma tarefa precisa de `/enqueue` mais de uma vez ao
dia, o evento `wake_orphan_reissue_loop` dela indica loop de rejeição — o
problema não é mais "falta de wake", é a causa do re-park.
