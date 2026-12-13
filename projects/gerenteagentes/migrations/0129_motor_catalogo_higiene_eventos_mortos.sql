-- Higiene do catálogo de eventos — subtarefa 2149 (task-p2-1279), auditoria de 13/12/2026 §4.
-- Doc canônica: motor-v3/docs/AUDITORIA-CATALOGO-EVENTOS-REACOES.md (§3 D1–D8, §4 "Higiene do catálogo",
-- §7 "Execução da higiene") e motor-v3/docs/GOVERNANCA-COMANDOS-E-OBSERVABILIDADE.md (registro 13/12/2026).
--
-- O QUE ESTA MIGRATION FAZ
--   Desativa (`active = 0`) os 19 eventos-irmãos da família de planejamento semeada pela 0075
--   (28/09/2026) que NUNCA foram conectados: zero reações efetivas, zero emissões no código,
--   zero ocorrências históricas em `motor_occurrences`. Os patterns `exact/code` desses eventos
--   também são desativados, e o `name` ganha um marcador autoexplicativo para que a tabela
--   deixe de "mentir" sobre política governada (a classe do achado D3/D5 da auditoria).
--
-- POR QUE 19 E NÃO 12 (a auditoria contou 12)
--   A 0075 semeou 22 eventos (E36_VERIFICATION…E57_UNHANDLED). Desses, 3 (E49_DEPLOY_INVARIANT,
--   E50_DEPLOY_REMOTE, E53_DEPLOY_LOCK_BUSY) receberam reações ATIVAS pela 0106 (governança de
--   conflitos de deploy) — cadeia de política completa aguardando só o ponto de emissão, que é
--   trabalho das subtarefas irmãs (D4a/2150). Estes 3 PERMANECEM ATIVOS. Os 19 restantes têm
--   0 reações ativas: 12 citados na auditoria (E36–E47) + 7 da mesma classe que a auditoria não
--   listou porque nem chegou a consultá-los (E48_OUTBOX, E51_WORKSPACE_ENV, E52_GIT_INTEGRATION,
--   E54_ANALYSIS_SESSION_ORPHAN, E55_WORKER_TIMEOUT, E56_INVALID_SUBTASK_COMMAND, E57_UNHANDLED —
--   este último com reação A24 SEMPRE INATIVA pela própria 0075).
--
-- EVIDÊNCIAS (produção projeto_640, SELECTs de 13/12/2026; re-verificadas no worktree)
--   1. `motor_occurrences`: nenhuma linha para event_id 36–57 desde a criação. Os únicos eventos
--      com histórico são as famílias vivas (ids 58/63/67).
--   2. Código (grep total do repositório): zero referências a qualquer um dos 19 códigos. Os
--      padrões `exact/code` lowercase ('queue_invalid_message', 'verification_terminal_failure',
--      'analysis_session_orphan', 'development_session_loop'…) nunca casam com o que é emitido
--      hoje: o QueueConsumer passa `code='QUEUE_DLQ'` e `point='queue_invalid_message'` — o
--      classificador casa contra `code`, não contra `point`; os reconcilers gravam strings
--      diferentes ('analysis_session_orphaned', 'development_session_loop_suspected') via
--      `record()`, caminho que não passa pelo EventClassifier.
--   3. Header da própria 0075: "Ações e reações novas ficam INATIVAS até o handler transacional
--      existir. Ativá-las antes disso produziria uma falsa sensação de recuperação." — o handler
--      nunca chegou (a auditoria, §4, é quem registra isso).
--
-- COLISÕES DE PREFIXO E36–E42 — RESOLUÇÃO
--   A família governada (ids 58–64, seed 05–07/10/2026) reutilizou os prefixos E36–E42 para
--   códigos diferentes (E36_DEPLOY_FAILED × E36_VERIFICATION_TERMINAL_FAILURE, etc.). Com esta
--   higiene, no espaço ATIVO cada prefixo E36–E42 passa a ter um único dono: a família
--   governada. Os registros desativados permanecem como túmulos auditáveis (soft-disable —
--   mesmo padrão do CatalogAdminService; nenhum DELETE). REGRA DE NUMERAÇÃO para as irmãs:
--   novos eventos D1/D2/D3/D5/D6/D7 nascem a partir de E62 (E48–E61 já ocupados em produção —
--   nota de handoff da subtarefa 2148), com cadeia ATÔMICA no mesmo seed (evento+pattern+
--   ação+reações ativas+emissão no código), no formato idempotente da 0117; nunca deixar
--   evento ativo sem reação efetiva ("meio-registrado" é o que esta migration elimina).
--
-- ROLLBACK (down) — reverte exatamente o que esta seed desativou:
--   UPDATE `motor_events` SET `active` = 1,
--     `name` = REPLACE(`name`, ' [higiene 13/12/2026: planejamento 0075 nunca conectado]', '')
--   WHERE `code` IN ('E36_VERIFICATION_TERMINAL_FAILURE','E37_QUEUE_INVALID_MESSAGE',
--     'E38_QUEUE_UNEXPECTED_PROCESSING_STATE','E39_ANALYSIS_TERMINAL_FAILURE',
--     'E40_DEVELOPMENT_SESSION_LOST','E41_DEVELOPMENT_SESSION_LOOP',
--     'E42_DEVELOPMENT_PROTOCOL_EXHAUSTED','E43_DEVELOPMENT_ORPHAN_EXECUTION',
--     'E44_TEST_GATE_ORPHAN_JOB','E45_TEST_GATE_EXECUTION_FAILURE',
--     'E46_BASELINE_PREEXISTING_FAILURE','E47_TEST_RECOVERY_EXHAUSTED',
--     'E48_OUTBOX_PUBLISH_FAILURE','E51_WORKSPACE_ENVIRONMENT_FAILURE',
--     'E52_GIT_INTEGRATION_FAILURE','E54_ANALYSIS_SESSION_ORPHAN','E55_WORKER_TIMEOUT',
--     'E56_INVALID_SUBTASK_COMMAND','E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE');
--   UPDATE `motor_patterns` p JOIN `motor_events` e ON e.id = p.event_id SET p.active = 1
--     WHERE e.code IN (mesma lista);
--   (Seguro: nenhum outro registro referencia linhas desativadas; reações/inativações alheias
--    não são tocadas por esta migration.)
SET NAMES utf8mb4;
--> statement-breakpoint
UPDATE `motor_events` SET `active` = 0, `updated_at` = NOW()
WHERE `code` IN (
  'E36_VERIFICATION_TERMINAL_FAILURE','E37_QUEUE_INVALID_MESSAGE',
  'E38_QUEUE_UNEXPECTED_PROCESSING_STATE','E39_ANALYSIS_TERMINAL_FAILURE',
  'E40_DEVELOPMENT_SESSION_LOST','E41_DEVELOPMENT_SESSION_LOOP',
  'E42_DEVELOPMENT_PROTOCOL_EXHAUSTED','E43_DEVELOPMENT_ORPHAN_EXECUTION',
  'E44_TEST_GATE_ORPHAN_JOB','E45_TEST_GATE_EXECUTION_FAILURE',
  'E46_BASELINE_PREEXISTING_FAILURE','E47_TEST_RECOVERY_EXHAUSTED',
  'E48_OUTBOX_PUBLISH_FAILURE','E51_WORKSPACE_ENVIRONMENT_FAILURE',
  'E52_GIT_INTEGRATION_FAILURE','E54_ANALYSIS_SESSION_ORPHAN','E55_WORKER_TIMEOUT',
  'E56_INVALID_SUBTASK_COMMAND','E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE'
) AND `active` = 1;
--> statement-breakpoint
UPDATE `motor_patterns` p
JOIN `motor_events` e ON e.id = p.event_id
SET p.`active` = 0
WHERE e.`code` IN (
  'E36_VERIFICATION_TERMINAL_FAILURE','E37_QUEUE_INVALID_MESSAGE',
  'E38_QUEUE_UNEXPECTED_PROCESSING_STATE','E39_ANALYSIS_TERMINAL_FAILURE',
  'E40_DEVELOPMENT_SESSION_LOST','E41_DEVELOPMENT_SESSION_LOOP',
  'E42_DEVELOPMENT_PROTOCOL_EXHAUSTED','E43_DEVELOPMENT_ORPHAN_EXECUTION',
  'E44_TEST_GATE_ORPHAN_JOB','E45_TEST_GATE_EXECUTION_FAILURE',
  'E46_BASELINE_PREEXISTING_FAILURE','E47_TEST_RECOVERY_EXHAUSTED',
  'E48_OUTBOX_PUBLISH_FAILURE','E51_WORKSPACE_ENVIRONMENT_FAILURE',
  'E52_GIT_INTEGRATION_FAILURE','E54_ANALYSIS_SESSION_ORPHAN','E55_WORKER_TIMEOUT',
  'E56_INVALID_SUBTASK_COMMAND','E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE'
) AND p.`active` = 1;
--> statement-breakpoint
UPDATE `motor_events` SET `name` = CONCAT(`name`, ' [higiene 13/12/2026: planejamento 0075 nunca conectado]')
WHERE `code` IN (
  'E36_VERIFICATION_TERMINAL_FAILURE','E37_QUEUE_INVALID_MESSAGE',
  'E38_QUEUE_UNEXPECTED_PROCESSING_STATE','E39_ANALYSIS_TERMINAL_FAILURE',
  'E40_DEVELOPMENT_SESSION_LOST','E41_DEVELOPMENT_SESSION_LOOP',
  'E42_DEVELOPMENT_PROTOCOL_EXHAUSTED','E43_DEVELOPMENT_ORPHAN_EXECUTION',
  'E44_TEST_GATE_ORPHAN_JOB','E45_TEST_GATE_EXECUTION_FAILURE',
  'E46_BASELINE_PREEXISTING_FAILURE','E47_TEST_RECOVERY_EXHAUSTED',
  'E48_OUTBOX_PUBLISH_FAILURE','E51_WORKSPACE_ENVIRONMENT_FAILURE',
  'E52_GIT_INTEGRATION_FAILURE','E54_ANALYSIS_SESSION_ORPHAN','E55_WORKER_TIMEOUT',
  'E56_INVALID_SUBTASK_COMMAND','E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE'
) AND `name` NOT LIKE '%higiene 13/12/2026%';
