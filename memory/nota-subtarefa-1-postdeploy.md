# Subtarefa 1 — Dispatcher: teto de attempts com 'dead' + backoff por linha (task-p2-1359 / bloqueio postdeploy-e7252fef / sub 2629)

## Implementação (workspace worktree .../postdeploy-e7252fef-1359-high-.../2629/a1, SEM commit)

### src/realtime/RealtimeOutboxDispatcher.ts
- Config nova `maxLineAttempts?: number` (default exportado `MAX_LINE_ATTEMPTS_DEFAULT = 20`).
- SELECT do flush: `AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= NOW())` + projeção `CAST(UNIX_TIMESTAMP(o.next_attempt_at)*1000 AS SIGNED) AS next_attempt_ms`.
- `marcarLinhaComoFailed`: persiste `attempts+1` explícito e `next_attempt_at = FROM_UNIXTIME(?)` com backoff exponencial POR LINHA (`base*2^floor(log2(n))`, teto em transientBackoffMaxMs; base semântica reutilizada conforme escopo). Ao atingir o teto → `delivery_status='dead'` com last_error. Caminho transitório de banco intacto; flush() nunca rejeita.
- Filtro defensivo adicional em memória (`tomarFilaDoCiclo`/`enfileirarNovamente`) por next_attempt_ms no futuro.

### Schema/migrations (+revert)
- ENUM delivery_status alargado para ('pending','published','failed','dead','superseded') + coluna `next_attempt_at` em: motor-v3/src/db/schema.ts, projects/gerenteagentes/schema.ts, DDLs de teste (4 arquivos), spec funcional da API urgent-slot-deploy.
- Migrations novas: motor-v3 runtime 0019_realtime_outbox_dead_backoff.sql (+journal idx 20); projetos 0162_realtime_outbox_dead_backoff.sql (+journal idx 163). Reverts: ambos os .revert.sql ficam em motor-v3/drizzle/migrations/ (a pasta global de migrations NÃO aceita .revert.sql — gate MigrationJournalIntegrity conta todo *.sql como orphaned).

### Testes
- test/realtime-outbox-dead-backoff.test.ts (NOVO, 6 casos verdes): cadência 429/400, dead com last_error e não-reseleção, maxLineAttempts configurável/default, SELECT exclui futuro/dead/superseded, flush não rejeita com UPDATE transitório.
- realtime-outbox-dispatcher-resiliencia.test.ts: caso "falha de ingresso sem gate" adaptado para cadência persistida; +3 casos novos (429 nunca ~1/s, 400 exponencial, dead no teto). Bug corrigido durante depuração: o fake SELECT precisa devolver `[rows]` (tupla mysql2) — sem o wrap o destructure do dispatcher quebrava tudo silenciosamente.
- b9-boundary-wiring: asserção extra do filtro next_attempt_at na claim.
- Regressões da tentativa anterior CORRIGIDAS: `mine is not defined` ×3 (task-plan-reviews-migration-0158/plan-review-flag-0161/task-plan-reviews-auditoria-0160) — linha residual removida; GF17 orphaned resolvido movendo os .revert.sql para fora de projects/gerenteagentes/migrations/.

## Gates (logs em /tmp)
- /tmp/gate-final.log: vitest 6 arquivos outbox → **46 passed** (resiliencia+outbox+b9+0147+0148+dead-backoff), EXIT=0.
- /tmp/gate-tsc2.log: tsc --noEmit → **0 erros**.
- /tmp/gate-watermark.log: casos "sem MySQL" dos 3 testes de migration passam; suítes MySQL-real falham apenas por ER_ACCESS_DENIED no ambiente atual (sem credenciais MOTOR_MYSQL_*) — pré-existente, fora do escopo.
- GF17 (/tmp/gate-gf17.log): 5 skipped + erro de acesso MySQL no ambiente atual; a asserção orphaned que falhava agora está resolvida pela remoção do revert da pasta global.

## Lições registradas
- Debug por console.log em src exige limpeza imediata; este turno removeu todos os DBG-* antes dos gates finais (verificado grep = 0).
- Fake de pool mysql2 SEMPRE devolver `[rows]` embrulhado.
