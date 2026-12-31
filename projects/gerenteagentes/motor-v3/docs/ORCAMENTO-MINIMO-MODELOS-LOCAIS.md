# Orçamento mínimo de missão em modelos locais (R2 — subtarefa 2515)

> Tarefa: **Hardening verificacao pos-deploy: parede fisica nao e morte** (subtarefa 5 / R2).
> Data: 2026-12-30. Escopo: varrer e alinhar **todos** os cortes que podem derrubar uma
> missão (DEV e pós-deploy) antes de 3h em modelos locais.

## Regra

Para missões em **modelos locais** — `llama-cpu-125b/qwen3.8-flash-next-q8`,
`llama-gpu-qwen4`, `llama-cpu-qwen4` e afins, classificados pelo **provider derivado
da cadeia `project_model_selection`** (coluna `provider` do par, ou prefixo `org/modelo`):

- **Piso de 3h (10_800_000 ms)** no deadline da missão, DEV **e** pós-deploy, por default.
- Precedência: valor configurado (env/coluna) **menor** que o piso ⇒ **piso aplicado com
  warn auditado** (log operacional). Valor **maior** ⇒ preservado integralmente.
- Modelos **pagos** preservam integralmente os cortes históricos (sem piso, sem warn).
- Cortes inferiores a 3h só são legítimos quando a **sonda provar sessão parada**
  (heartbeat/progresso — mecânica de liveness/extensão da subtarefa 2 e
  `MOTOR_POSTDEPLOY_WALL_EXTENDS`); relógio cego não mata missão viva.
- Sem evidência de localidade (provider nulo e modelo puro sem prefixo), o
  comportamento histórico permanece — **nunca inventar localidade**.

Fonte única da decisão: `src/shared/localMissionBudget.ts`
(`isLocalProvider`, `isLocalModelRef`, `resolveLocalMissionBudgetFloorMs`,
`resolveLocalMissionBudgetMs`). Env de ajuste do piso:
**`MOTOR_LOCAL_MISSION_MIN_BUDGET_MS`** (default 10_800_000; inválido/ausente ⇒ default).

## Pontos de corte inventariados e estado

| Corte | Default | Onde | Estado p/ missão local |
|---|---|---|---|
| `MOTOR_POSTDEPLOY_TIMEOUT_MS` | 900_000 (15min) | `PostDeployVerifier` (ctor) | **Piso 3h** em `resolveEffectiveTimeoutMs` quando provider local |
| `postdeploy_timeout_ms` (coluna DB, migration 0139) | — | `resolveEffectiveTimeoutMs` | **Piso 3h** quando provider local (warn se menor) |
| `MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS` | 7_200_000 (2h) | `PostDeployVerifier` + `postDeployWorker` (start.ts) | **Piso 3h vale SOBRE o teto** em missão local (teto segue valendo para pagos) |
| `deadlineAt` do `executeTask` (pós-deploy) | `timeoutEfetivoMs` | `PostDeployVerifier.handle` | decorre do timeout efetivo já pisado; `context.budgetProvider` = provider do monitor |
| `MOTOR_WORKER_TIMEOUT_MS` (espera por tentativa) | 4_800_000 (80min) | `WorkerLauncher` | **Piso 3h** (`attemptWaitCapMs`) quando missão local |
| `MOTOR_WORKER_GLOBAL_TIMEOUT_MS` (orçamento global) | 5_100_000 (85min) | `WorkerLauncher` | **Piso 3h** em `baseGlobalTimeoutMs` quando missão local (warn auditado) |
| `MOTOR_RABBITMQ_CONSUMER_TIMEOUT_MS` − `MOTOR_RABBITMQ_ACK_SAFETY_MS` (`ackDeadlineAt` DEV) | 5_400_000 − 300_000 = 85min | `SubtaskExecutionConsumer` (2 sítios: canônico e urgente) | **Piso 3h** quando provider local (reserved do claim → `subtarefas.provider`) — ⚠ ver pendência de infra abaixo |
| `MOTOR_POSTDEPLOY_HEARTBEAT_STALE_SECONDS` | 2 × timeoutMs | `PostDeployVerifier` | Frescor de executor vivo (renovado a cada 30s); não corta missão por relógio — sem alteração |
| `MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS` / heartbeat da lease | 120s / 360s | `PostDeployVerifier` | Lease de intenção, renovada; sem alteração |
| `staleRunningMinutes` (janela órfã running) | timeoutMs + 5min | `PostDeployVerifier` | Só atua sem heartbeat/updated_at novos (sonda de inatividade) — sem alteração |
| `MOTOR_BUDGET_RECOVERIES` / `MOTOR_BUDGET_RESUMES` | 2 / 2 | `WorkerLauncher` / `DevelopmentSessionRecoveryReconciler` | Contadores de retomada (não temporais) — sem alteração |
| `MOTOR_LIVENESS_EXTENSIONS` / `MOTOR_POSTDEPLOY_WALL_EXTENDS` | 2 / 3 | `WorkerLauncher` / `PostDeployVerifier` | Contadores de extensão por sonda de vivacidade (R1/subtarefa 2) — sem alteração |
| `timeoutSeconds`/`maxTokens` do **run do Gateway** (OpenClaw) | config do Gateway | `openclaw.json` (fora do motor) | **PLANO — não aplicado** (abaixo) |
| `consumer_timeout` do broker RabbitMQ (fila `motor.commands`) | política do broker | RabbitMQ (fora do motor) | **PLANO — não aplicado** (abaixo) |

## Propagação do provider (quem conta × quem usa)

- **DEV**: `SubtaskExecutionConsumer` grava `context.budgetProvider` =
  `payload.reservedProvider` (claim) → `subtarefas.provider` → `null`. O
  `WorkerLauncher` lê o piso de `context.budgetProvider` (ou referência `org/modelo`
  local na cadeia).
- **Pós-deploy**: `PostDeployVerifier` grava `context.budgetProvider` =
  `monitorProvider(project_slug)` (mesma fonte do `resolveEffectiveTimeoutMs`).
- `PrimitiveContext.budgetProvider` é **aditivo** (ausente = comportamento histórico);
  a assinatura posicional de `executeTask` (11 argumentos) **não foi alterada**.

## Pendências de infra/config (PLANO — NÃO aplicadas, aguardam aprovação do Alexandre)

1. **Gateway (OpenClaw)** — `timeoutSeconds` do run e `maxTokens` do vllm/llama:
   se o run do Gateway expirar antes de 3h, a missão local cai em parede física
   mesmo com o piso do motor. Ajuste sugerido (já registrado como residual em
   MEMORY.md desde 2026-12-12): `timeoutSeconds` da biblioteca-global ≥ 10_800
   (3h) para lanes de missão longa. **Nunca editar `openclaw.json` sem aval.**
2. **RabbitMQ** — com o piso de 3h no `ackDeadlineAt` DEV, o `consumer_timeout` da
   fila `motor.commands` e o env `MOTOR_RABBITMQ_CONSUMER_TIMEOUT_MS` precisam
   acompanhar (≥ 3h + margem), senão o broker redelivere a mensagem em plena
   execução. Mitigação já existente: o guard de lease vivo rejeita a cópia
   duplicada (`worker_already_running_for_execution` / `duplicate_pipeline_before_worker`),
   mas o loop de redelivery deve ser evitado na política do broker.

## Validação

- `test/local-mission-budget-2515.test.ts` — 20 testes: helper (local vs pago,
  piso/warn/precedência), `WorkerLauncher` (espera elevada ao piso + warn; pagos
  e sem evidência de localidade intactos), `PostDeployVerifier` (piso sobre teto,
  coluna DB, valor customizado por construtor), `SubtaskExecutionConsumer`
  (`ackDeadlineAt` ≥ agora+3h em provider local; ~85min preservado em pago;
  precedência do `reservedProvider`).
- `npx tsc --noEmit` limpo.
- Regressão focada: worker-launcher*, subtask-execution-consumer,
  postdeploy-verifier-subtask4, provider-chain-escalation-gate (MySQL real com env).
