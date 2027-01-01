# Saneamento do backlog do outbox — subtarefa 2632 (tarefa postdeploy-e7252fef-1359-high-1798669359798)

Data: 2027-01-01 ~04:45 UTC (01:45 GMT-3) · Execução: DEV automática, external_operation
Alvo: `host.docker.internal:3308/projeto_640` · Via `/tmp/mq.py` (mysql2, `.env` do motor-v3)

## Estado ANTES do saneamento (baseline de evidência)

```sql
SELECT delivery_status, COUNT(*) n, SUM(attempts) total, MAX(attempts) max, MIN(created_at) oldest
FROM realtime_event_outbox
WHERE project_id=640 AND type='task.status.changed' GROUP BY delivery_status;
```
| delivery_status | n | total_attempts | max_attempts | oldest |
|---|---|---|---|---|
| pending | 157 | 0 | 0 | 2026-12-23T21:05Z |
| published | 4371 | 13160 | 62 | 2026-10-12 |
| failed | 30 | 7.324.866 | 762.403 | 2026-12-22T15:47Z |

- 199661 (task 1409, `completed→deployed`): `pending`, **attempts=0 desde 2026-12-30T02:36Z** — nunca tentado.
- Crescimento ativo confirmado por amostragem (15s): id 111063 (1337) 762.414→762.429; id 202780 (1415) 144.612→144.638 (~1/s por linha). **Critério "zero linhas com attempts crescendo" não alcançável no estado atual.**
- Causa raiz da 1409 confirmada ao vivo: `planned→failed` (id 199067) segura a cabeça da fila por task_id; sob o dispatcher em produção (gate estrito `NOT EXISTS earlier <> 'published'`), toda a cauda da 1409 (seq 5,8,12,14,21,23) fica presa com attempts=0. É exatamente o head-of-line que as subtarefas 2629–2631 corrigem.
- Classificação do backlog failed (join com `realtime_task_status_state`): **27/32** linhas já foram **superadas pelo status corrente** da tarefa (reentrega seria replay errado → regra 'superseded' da sub 2630); **5 linhas** (tasks 1337, 1347, 1348, 1349, 1361 — as piores em attempts, todas `planned→analyzing` com HTTP 429) não têm estado vivo correspondente → 'dead' por teto (sub 2629).
- Fail-fast adicional: **18 tarefas do projeto 640** têm primeira linha não-`published` travando a fila inteiro (contagem `tasks_blocked_lt1409=18` no mesmo instante) — o saneamento automático pós-deploy alcançará mais do que as 19 originais; registrar antes/depois por `delivery_status` cobre.

## Por que a subtarefa está BLOQUEADA (não executável nesta corrida)

1. **Premissa da subtarefa não satisfeita**: o escopo recebido começa com "Após deploy do batch (deploy.sh da Biblioteca Global, DEPLOY_HOST_ADDR=host.docker.internal, **janela autorizada pelo Alexandre**)". Não há janela autorizada registrada nesta execução, e o batch do fix ainda nem existe no ar (item 2). A regra operacional do workspace é explícita: deploy sem ordem/janela do Alexandre não é ação autorizada de sessão DEV.
2. **O batch do fix NÃO está no ar** (verificado nesta execução):
   - `origin/base-desenvolvimento` HEAD `fc11c5e2`: `RealtimeOutboxDispatcher.ts` sem `superseded`/`maxLineAttempts` (grep = 0); commits do fix `667f30e1`/`f4ceda6f`/`f40396af` existem apenas na branch de integração `motor-v3-work/integration-postdeploy-e7252fef-1359-high-1798669359798`.
   - Produção: `grep -c superseded .../motor-v3/dist/realtime/RealtimeOutboxDispatcher.js` = **0** (container `biblioteca-*-api-1`, volume do repo no host).
   - `deploy_requests` para tarefa 1435: **nenhum**. Sem `dead`/`superseded` em produção, "deixar as regras novas atuarem" é impossível — as regras não existem no binário ativo.
3. **Contensão ativa de deploy no momento da execução** (risco real de recidiva do INCIDENTE-2026-12-22-DEPLOY-PARALELO): batches 2109 (`ce9039ca`, succeeded 04:38Z) e 2110 (04:40Z) recém-executados, `deploy_requests` id 778 `pending` (task 1483) e o slot ativo trocou green→blue durante esta sessão. `docs/PROTOCOLO-DEPLOY-BLUE-GREEN.md`: nunca subir stack em paralelo; deploy manual fora do fluxo canônico está proibido sem janela.

## Pré-requisitos para reexecução (ordem canônica)

1. Integrar `f40396af` (sub 2631) para `base-desenvolvimento` + gates na base nova (caminho do motor).
2. Batch de deploy via lane canônica (`deploy_requests` da tarefa 1435 → `deploy.sh`/`deploy-blue-green.sh`, `DEPLOY_HOST_ADDR=host.docker.internal`) **com janela autorizada pelo Alexandre**.
3. Reexecutar esta subtarefa: medir contagens `antes` (já há baseline acima), aguardar 2–3 ciclos do dispatcher, medir `depois`; linhas `dead` por teto que ainda mereçam entrega → reemitir via transição da fronteira/dispatcher (nunca UPDATE ad hoc).
4. Validar no WebSocket `/api/realtime/ws` que a 1409 recebe `completed→deployed` (estado atual em `realtime_task_status_state.last_status='deployed'` desde 2026-12-30T02:36Z — a reancoragem da sub 2631 é quem produzirá o evento vivo) e que o Mapa de agentes atualiza sem reload.

## Re-verificação na segunda rodada da mesma sessão (2027-01-01 ~05:05Z)

- `origin/base-desenvolvimento` continua `fc11c5e2` sem os commits do fix; `grep -c superseded` na base = 0.
- `deploy_requests` da tarefa 1435: ainda **zero linhas**.
- Container ativo (`biblioteca-blue-api-1`, healthy): `grep -c superseded` no `dist` do dispatcher = **0**.
- Coluna `next_attempt_at` **não existe** no MySQL de produção (migration 0162 da sub 2629 também não aplicada) — terceiro indicador independente de que o batch não está no ar.
- Contagens: `pending=160`, `failed=32` (111063 subiu 762.429→764.116; 199661 permanece attempts=0). Crescimento ativo mantém o critério "zero linhas crescendo" inatingível sem o fix.

## Consultas de evidência reutilizáveis

```sql
-- contagens antes/depois por tarefa, projeto 640
SELECT delivery_status, COUNT(*) n, MAX(attempts) mx FROM realtime_event_outbox
WHERE project_id=640 AND type='task.status.changed' GROUP BY delivery_status;
-- fila da 1409
SELECT per_task_seq, id, status, delivery_status, attempts FROM realtime_event_outbox
WHERE project_id=640 AND task_id=1409 ORDER BY per_task_seq;
-- teste de crescimento (repetir com ~15s de intervalo)
SELECT id, attempts FROM realtime_event_outbox WHERE id IN (111063,202780,199661);
-- estado vivo por tarefa vs eventos failed
SELECT o.task_id, s.last_status, o.status, o.attempts FROM realtime_event_outbox o
LEFT JOIN realtime_task_status_state s ON s.task_id=o.task_id
WHERE o.project_id=640 AND o.delivery_status='failed';
```
