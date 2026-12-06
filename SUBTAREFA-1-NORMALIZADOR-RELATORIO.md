# SUBTAREFA 1 — RELATÓRIO DE EXECUÇÃO

**Tarefa:** [Motor-v3] Médias de Modelos — normalização de nomes de modelo
**Subtarefa:** 1 — Normalizador de nomes de modelo: forma canônica e aplicação em todos os gravadores de `motor_agent_sessions.model`
**Data:** 2026-12-06
**Workspace:** `worktrees/relatorios-medias-modelos-normalizacao/1885/a1`

## 1. Decisão da forma canônica (registrada no módulo)

**Forma canônica:** identificador como vem do Console, com prefixo de provider
quando conhecido (ex.: `openai/gpt-5.6-luna`, `alibaba/qwen3.8-flash`);
variantes de quantização/tamanho de um mesmo modelo físico unificadas em um
único id canônico (ex.: as 4 variantes de `qwen3.8-flash-next` →
`qwen3.8-flash-next`). Aliases legados sem grupo de alias confirmado em
produção (ex.: `125b-turno`, `27b-fixed`, `deepseek-r1:70b`) são preservados
verbatim — normalizar "na força" apagaria informação real. Sentinelas
(`console-default`, `unknown`) preservados. Decisão documentada em comentário
no topo de `src/shared/modelNameNormalizer.ts` (consolidação em `docs/` fica
para a subtarefa 5, conforme escopo).

## 2. Levantamento de produção (base da tabela de aliases)

`SELECT DISTINCT model FROM motor_agent_sessions` executado em produção em
2026-12-06 (38 valores distintos). Grupos de alias confirmados e cobertos:

| Grupo | Aliases observados | Canônico |
|---|---|---|
| gpt-5.6-luna | `gpt-5.6-luna`, `openai/gpt-5.6-luna` | `openai/gpt-5.6-luna` |
| qwen3.8-flash | `qwen3.8-flash`, `alibaba/qwen3.8-flash` | `alibaba/qwen3.8-flash` |
| qwen3.8-flash-next (4 variantes) | `qwen3.8-flash-next:125b-a6b-q8_0`, `qwen3.8-flash-next:125b-a6b-q4_K_M`, `qwen3.8-flash-next@q8_0`, `qwen3.8-flash-next@q4_k_xl`, `qwen3.8-flash-next-q8` | `qwen3.8-flash-next` |
| prefixo ausente → provider | `gpt-5.6-sol`, `gpt-5.6-terra`, `qwen3.8-max`, `qwen3.7-max`, `qwen3.7-plus`, `qwen4-max`, `deepseek-v4-flash` | forma com provider |

Preservados (sem grupo confirmado): `125b-turno`, `27b-fixed`, `r1-70b-fixed`,
`ornith-1.5:397b`, `ornith-397b-turno`, `deepseek-r1:70b`, `webai/gemini`,
`ollama/*` (já têm provider), `qwen3.8-27b-awq`, `qwen3.8:27b*`,
`qwen3.8-omni-flash`, `Qwen3-Coder-Next:q4_K_M`, `unknown`.

## 3. Mapeamento EXAUSTIVO de writers de `motor_agent_sessions.model`

Grep em todo o repositório (`INSERT INTO motor_agent_sessions` case-insensitive,
excluindo node_modules; também varredura de `UPDATE ... SET model`):

| Writer | Local | Estado |
|---|---|---|
| INSERT sessão development | `motor-v3/src/start.ts` ~L615-621 (`onSessionCreated` do `developmentConsole`) | **normalizado** (`normalizeModelNameOr(input.model, 'console-default')`) |
| INSERT sessão baseline_fix | `motor-v3/src/start.ts` ~L674-681 (`onSessionCreated` do `baselineConsole`) | **normalizado** (idem) |

**Não há outros writers da coluna** no repositório. Todos os demais
`UPDATE motor_agent_sessions` (TaskExecutionReconciler,
DevelopmentSessionRecoveryReconciler, OrphanCapacityQueueReconciler,
DevelopmentExecutionRepository, BaselinePreflightRecovery, start.ts L1753)
mexem apenas em status/timestamps/métricas — nunca em `model`.

**Nota de escopo (fora do subtarefa 1):**
- `analyst_task_sessions.model` (INSERT em start.ts ~L362) — não normalizado;
- `motor_active_executions.model` (registerDevelopmentLease/heartbeat em
  DevelopmentExecutionRepository, PostDeployVerifier, MonitorResolutionConsumer,
  start.ts L374) — não normalizado. Obs.: o `registerDevelopmentLease` chamado
  junto ao INSERT de sessão DEV (start.ts ~L623) RECEBE agora o modelo
  normalizado, mantendo lease e sessão consistentes (a coluna em si não foi
  alterada nem tem normalização própria).

`primitives/session.ts` (L23) só usa o nome do modelo para montar a
session-key e repassa `context.model` íntegro ao Console — não grava a coluna
`motor_agent_sessions.model`; não foi alterado (a session-key permanece com o
nome como vem, decisão fora do escopo).

## 4. Arquivos criados/alterados

| Arquivo | Mudança |
|---|---|
| `motor-v3/src/shared/modelNameNormalizer.ts` | **NOVO** — módulo normalizador: decisão canônica documentada, tabela provider→prefixo, tabela EXPLÍCITA de grupos de alias, regra genérica de sufixo de quantização (aplicada só a ids mapeados), `normalizeModelName` (função pura, idempotente, nunca lança — fallback devolve a entrada) e `normalizeModelNameOr` (fallback string obrigatória). |
| `motor-v3/src/start.ts` | import + normalização nos 2 INSERTs de `motor_agent_sessions` + modelo do `registerDevelopmentLease` adjacente. |
| `motor-v3/src/shared/index.ts` | re-export de `normalizeModelName`/`normalizeModelNameOr`. |
| `motor-v3/test/model-name-normalizer.test.ts` | **NOVO** — 15 testes: grupos de alias de produção, prefixo de provider, unificação de quantização, preservação de aliases sem grupo, idempotência (`n(n(x))===n(x)`), ausência de exceção (tipos não-string, degenerados, whitespace), fallback de `normalizeModelNameOr`. |

## 5. Validação (evidências)

- **Testes unitários:** `npx vitest run test/model-name-normalizer.test.ts` → **15 passed**.
- **Build motor-v3:** `npm run build` (npx tsc) → **verde, sem erros**.
- **Suíte completa do motor:** `npm run test` → **2203 passed | 44 skipped**;
  7 arquivos falham exclusivamente por MySQL indisponível
  (`Access denied ... (using password: NO)`, sem `MOTOR_MYSQL_*`) — falha
  ambiental conhecida e pré-existente (confirmado rodando o mesmo teste na
  pasta base somente-leitura: mesmo erro lá).
- **Diff inspecionado:** apenas os 4 arquivos acima; nenhuma alteração fora do
  escopo; sem mudança de schema (coluna permanece string simples).

## 6. Critérios de aceite — status

| Critério | Status |
|---|---|
| Módulo normalizador com fonte única + tabela de alias cobrindo grupos observados | ✅ (seção 2/4) |
| Idempotente e nunca lança exceção (fallback = entrada) | ✅ (testes cobrem) |
| Todos os writers de `motor_agent_sessions.model` passam pelo normalizador | ✅ (grep exaustivo: só start.ts L615/L674; lista na seção 3) |
| Decisão canônica documentada | ✅ (comentário no módulo; docs/ fica p/ subtarefa 5) |
| Build motor-v3 verde | ✅ |
