# Nota — Subtarefa 3 (task-p2-1359 / postdeploy-e7252fef / sub 2631): reancoragem da sequência publicada ao re-emitir

## Diagnóstico confirmado

`publicarSeDivergente` media o drift contra `realtime_task_status_state.last_status`, que só é escrito **na entrega** (`registrarStatusPublicado`). Com uma linha antiga presa no outbox (buraco), cada ciclo do reconciliador comparava o status derivado com um registro congelado em valor velho e **re-injetava outro evento para a mesma transição corrente**: as novas linhas entravam atrás do buraco na fila R3 do dispatcher, acumulando eventos sem entrega — assinatura dos ~35k attempts das tasks 1415/1416.

## Correção aplicada (mínima, escopo RealtimeMutationBoundary.ts)

1. **`supersedeStaleLines(connection, taskId)`** — novo helper: marca como `'superseded'` as linhas de status da tarefa que não são `published` nem já supersededas. É exatamente o uso reservado do enum desde a subtarefa 1. Não toca `attempts` (entrega continua sendo quem consome tentativas; re-emitência nunca queima attempts contra buraco conhecido).
2. **Re-emissão = transição corrente:** `publicarSeDivergente` chama `supersedeStaleLines` ANTES do append → a nova linha passa a ser a única transportadora viva por destino, elegível à janela R3 por construção (não fica atrás de linha supersededada). Idempotente: se o drift some entre lock e re-leitura, rollback sem inserir nada (`published === current`).
3. **Emissão canônica também supersede** (`insertEvent`, só para `task.status.changed` com task_id>0): nenhum escritor futuro pode strands novas sequências atrás de uma linha defunta.
4. Drift continua medido contra `realtime_task_status_state` na mesma transação sob lock da tarefa (invariante fiel preservada); registro é atualizado na entrega via caminho existente.

**Proibidos respeitados:** single-instance (lease + GET_LOCK) e intervalo do reconciliador NÃO foram tocados — coberto pelo teste de contrato item (d).

## Critérios de aceite

- **(a)** Cenário da queixa (transição presa + reconciliador rodando) termina publicado em ≤2 intervalos: reproduzido e VERDE em integração MySQL real no teste dedicado `test/realtime-reancoracao-reemissao-mysql.test.ts` (buraco pending→superseded, exatamente 1 linha pending para o destino corrente, publicação via flush do dispatcher com publish-stub = WebSocket, ciclo 2 não acumula linhas nem attempts). Credenciais do `.env` da base (só-leitura) fornecidas via `MOTOR_MYSQL_*`/`MYSQL_*` no run.
- **(a-bis) Gate do dispatcher (4 linhas, mínimo necessário):** sem a correção, a linha `superseded` continuava bloqueando sucessores (`delivery_status <> 'published'`) — a re-emitência morreria atrás do buraco de qualquer forma. Gate agora exclui `'superseded'` junto de `'published'` (supersededada nunca será entregue; mesmo semantics) e `o.per_task_seq - N` virou `CAST(o.per_task_seq AS SIGNED) - N` (substração unsigned estourava ER_DATA_OUT_OF_RANGE quando seq < N — erro observado ao rodar o integrador). Single-instance/lease e intervalo do reconciliador intactos (teste de contrato (d)).
- **(b)** Sem acúmulo sem queima de attempts contra buraco: garantido por construção (supersede não incrementa contador; rollback quando já há transportador vivo) e coberto pelo contrato executável `test/realtime-reancoracao-reemissao.test.ts` itens (a),(c),(e) + suíte fake-pool de janela R3 da sub 2.

## Gates executados neste workspace

| Gate | Comando | Resultado | Log |
|---|---|---|---|
| tsc | `npx tsc --noEmit` | EXIT=0, 0 erros TS | /tmp/gate-sub3-tsc-tests.log |
| Contrato novo | `vitest run test/realtime-reancoracao-reemissao.test.ts` | 5/5 verdes | /tmp/gate-sub3-contrato.log |
| Regressão realtime core | `vitest run realtime-outbox-janela-desordem, -dead-backoff, outbox-publish-attempt-inflation, realtime-mutation-boundary` | 16/16 verdes | /tmp/gate-sub3-suite.log |
| Regressão ampliada | `vitest run realtime-derived-events, realtime-mutation-publisher, outbox-stuck-reconciler, deploy-batch-outbox-routing` | 24/24 verdes | /tmp/gate-sub3-suite-ampla.log |
| Integrador MySQL dedicado + contrato | `vitest run test/realtime-reancoracao-reemissao{,-mysql}.test.ts` (com MYSQL_* do .env da base) | 8/8 verdes | /tmp/gate-sub3-run3.log |
| Suíte realtime/outbox/deploy | `vitest run realtime outbox deploy-realtime-status block-wait-cancel-realtime` | 19 arquivos / 105 testes verdes | /tmp/gate-sub3-suite3.log |
| SUÍTE COMPLETA | `vitest run` | 465 arquivos / 4637 verdes, 2 skipped, EXIT=0 | /tmp/gate-sub3-full.log |

Diff: `RealtimeMutationBoundary.ts` +56/-3 (só método público tocado + 2 helpers privados); `mysql-regression-support.ts` +5 (coluna de retry da sub 1 no scratch DDL). Nenhum commit.
