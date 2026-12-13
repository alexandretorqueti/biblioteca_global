-- Auditoria "Catálogo de Eventos e Reações" (13/12/2026) — correções D1–D7.
-- Formato canônico da 0117: seed aditivo/idempotente (INSERT ... SELECT ... WHERE NOT
-- EXISTS), SEM DDL, flags novas nascem desligadas ('0') — zero mudança de comportamento
-- até o wiring das flags em motor_configuracoes.
--
-- Escopo desta seed:
--   D1 provider_config_unresolved  → E62_PROVIDER_CONFIG_UNRESOLVED + pattern PROVIDER_CONFIG_UNRESOLVED
--   D2 development_budget_exhausted → E63_DEV_BUDGET_EXHAUSTED + pattern DEVELOPMENT_BUDGET_EXHAUSTED
--   D3 subtask/verification terminal failure → E36_VERIFICATION_TERMINAL_FAILURE ganha 3 reações ativas
--      (1 retry → 2 bloqueio → 3 alerta); pattern 'verification_terminal_failure' já existe desde 0075.
--   D4 deploy member/gate/batch → E64/E65/E66 + patterns dos códigos novos.
--   D5 analysis terminalidade → E39_ANALYSIS_TERMINAL_FAILURE ganha 2 reações ativas
--      (1 bloqueio → 2 alerta); pattern 'analysis_terminal_failure' já existe desde 0075.
--   D6 setup → E67/E68/E69 (estado/erro) + reações chat_notify; observação pura enquanto flag off.
--   D7 notificações de chat → documentado; chat_notify já é a ação de catálogo (sem seed novo).
--   Higiene → eventos mortos da família 0075 que NÃO ganham conexão nesta rodada são
--      desativados (active=0) para nunca ficarem "meio-registrados".
--
-- NUMERAÇÃO: a auditoria sugeriu E48/E49, mas 0075 já ocupa E48_OUTBOX_PUBLISH_FAILURE e
-- E49_DEPLOY_INVARIANT_FAILURE (colisão de prefixo apontada no item 4). Esta seed usa a
-- família livre E62–E69 e NUNCA renumera eventos existentes (chaves de dados em
-- motor_occurrences/patterns).
--
-- PRIORIDADES: 66–73, livres após as da 0106 (24,25,29,61) e da 0117 (62–65).
--
-- Rollback (down) — remove só o que esta seed adiciona (ordem respeita as FKs):
--   DELETE r FROM `motor_reactions` r JOIN `motor_events` e ON e.id = r.event_id
--     WHERE e.code IN ('E62_PROVIDER_CONFIG_UNRESOLVED','E63_DEV_BUDGET_EXHAUSTED',
--       'E64_DEPLOY_MEMBER_CONFLICT','E65_DEPLOY_GATE_MEMBER_FAILED','E66_DEPLOY_BATCH_BLOCKED',
--       'E36_VERIFICATION_TERMINAL_FAILURE','E39_ANALYSIS_TERMINAL_FAILURE',
--       'setup_gate_recovered','setup_blocked','setup_reconciled');
--   DELETE p FROM `motor_patterns` p JOIN `motor_events` e ON e.id = p.event_id
--     WHERE e.code IN ('E62_PROVIDER_CONFIG_UNRESOLVED','E63_DEV_BUDGET_EXHAUSTED',
--       'E64_DEPLOY_MEMBER_CONFLICT','E65_DEPLOY_GATE_MEMBER_FAILED','E66_DEPLOY_BATCH_BLOCKED',
--       'setup_gate_recovered','setup_blocked','setup_reconciled');
--   DELETE FROM `motor_events` WHERE `code` IN ('E62_PROVIDER_CONFIG_UNRESOLVED','E63_DEV_BUDGET_EXHAUSTED',
--       'E64_DEPLOY_MEMBER_CONFLICT','E65_DEPLOY_GATE_MEMBER_FAILED','E66_DEPLOY_BATCH_BLOCKED',
--       'setup_gate_recovered','setup_blocked','setup_reconciled');
--   DELETE FROM `motor_primitives` WHERE `code` IN ('block_task_entity','block_subtask_entity',
--       'deploy_block_batch','deploy_isolate_members','deploy_member_conflict_analysis',
--       'deploy_gate_failure_isolation','deploy_block_task');
--   DELETE FROM `motor_actions` WHERE `code` IN ('A03_BLOCK','A06_RETRY','A31_BLOCK_TASK_ENTITY',
--       'A32_BLOCK_SUBTASK_ENTITY','A33_DEPLOY_BLOCK_BATCH','A34_DEPLOY_ISOLATE_MEMBERS',
--       'A35_DEPLOY_MEMBER_CONFLICT_ANALYSIS','A36_DEPLOY_GATE_FAILURE_ISOLATION','A37_DEPLOY_BLOCK_TASK',
--       'A38_BLOCK_TASK_AFTER_ANALYSIS_FAILURE');
--   DELETE FROM `motor_configuracoes` WHERE `chave` IN
--     ('governed_failure_provider_config_unresolved','governed_failure_development_budget_exhausted',
--      'governed_failure_subtask_terminal_failure','governed_failure_verification_terminal_failure',
--      'governed_failure_deploy_member_conflict','governed_failure_deploy_gate_isolation',
--      'governed_failure_deploy_batch_blocked','governed_failure_analysis_terminal_failure',
--      'governed_failure_setup_gate_recovered','governed_failure_setup_blocked',
--      'governed_failure_setup_reconciled');
--   (Seguro: reações/padrões novos apontam apenas para eventos/ações criados pela própria
--    seed; nenhum outro registro do catálogo referencia estas linhas. A desativação dos
--    mortos não é revertida aqui — é decisão de higiene registrável via CatalogAdminService.)
SET NAMES utf8mb4;
--> statement-breakpoint

-- (1) Primitivas canônicas — comportamento JÁ implementado por chamada direta nos
-- módulos citados pela auditoria; o catálogo as descreve para governar a reação.
-- Idempotência idêntica à implementação legada (NOT EXISTS por block_reason ativo /
-- INSERT IGNORE por fingerprint / UPDATE condicional).
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'block_task_entity', 'Bloquear tarefa (bloqueio durável + TASK_BLOCKED + alerta)', 'db',
       'Espelho transacional de recordProviderConfigUnresolvedBlock/DeployRepository.blockTask: INSERT idempotente em bloqueios (tarefa, subtarefa NULL) + UPDATE tarefas status + TASK_BLOCKED no outbox motor.monitor + alerta deduplicado no chat. D1.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'block_task_entity');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'block_subtask_entity', 'Bloquear subtarefa (bloqueio + status blocked + TASK_BLOCKED + alerta)', 'db',
       'Espelho transacional de SubtaskTerminalFailureBlocker.blockForTerminalFailure: INSERT idempotente em bloqueios (subtarefa) + UPDATE subtarefas status=blocked + TASK_BLOCKED no outbox + alerta deduplicado no chat. D3.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'block_subtask_entity');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'deploy_block_batch', 'Falhar lote e bloquear tarefas do lote', 'db',
       'Espelho de DeployRepository.failBlockBatchAtomically: batch failed + requests failed + bloqueio por tarefa + alerta. D4.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'deploy_block_batch');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'deploy_isolate_members', 'Isolar membros conflitantes de um lote', 'db',
       'Espelho de DeployRepository.isolateConflictingMembers: requests volta a pending fora do batch + bloqueio deploy_member_conflict + promotion_conflict_analyses. D4.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'deploy_isolate_members');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'deploy_member_conflict_analysis', 'Gravar análise de conflito de membro', 'db',
       'Espelho de DeployRepository.recordMemberConflictAnalysis: bloqueio deploy_member_conflict + promotion_conflict_analyses idempotente por fingerprint. D4.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'deploy_member_conflict_analysis');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'deploy_gate_failure_isolation', 'Isolar culpados de falha de gate', 'db',
       'Espelho de DeployRepository.isolateGateFailureMembers: requests dos culpados failed + bloqueio deploy_pre_gate_member_failed + chat de visibilidade; inocentes re-compostos. D4.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'deploy_gate_failure_isolation');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'deploy_block_task', 'Bloquear tarefa por falha de deploy', 'db',
       'Espelho de DeployRepository.blockTask: bloqueio por reason + TASK_BLOCKED no outbox motor.monitor. D4.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'deploy_block_task');
--> statement-breakpoint

-- (2) Ações compostas. A03_BLOCK/A06_RETRY já existem no catálogo (0106) e são as
-- ações canônicas de bloqueio/retentativa referenciadas pela auditoria — aqui apenas
-- as referenciamos nas reações. A31–A38 são as ações novas (primitiva dedicada + eco).
INSERT INTO `motor_actions` (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A31_BLOCK_TASK_ENTITY', 'Bloquear tarefa para decisão humana (catálogo)',
       'Bloqueio durável da tarefa (bloqueios + status + TASK_BLOCKED + alerta) executado pelo catálogo. D1/D4/D5.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'block_task_entity'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'error', 'message', 'catalogo:A31_BLOCK_TASK_ENTITY'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A31_BLOCK_TASK_ENTITY');
--> statement-breakpoint
INSERT INTO `motor_actions` (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A32_BLOCK_SUBTASK_ENTITY', 'Bloquear subtarefa para decisão humana (catálogo)',
       'Bloqueio durável da subtarefa (bloqueios + status + TASK_BLOCKED + alerta) executado pelo catálogo. D3.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'block_subtask_entity'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'error', 'message', 'catalogo:A32_BLOCK_SUBTASK_ENTITY'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A32_BLOCK_SUBTASK_ENTITY');
--> statement-breakpoint
INSERT INTO `motor_actions` (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A33_DEPLOY_BLOCK_BATCH', 'Falhar lote e bloquear tarefas (catálogo)',
       'Consequência de deploy_batch_blocked: lote failed + bloqueio das tarefas + alerta. D4.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'deploy_block_batch'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'error', 'message', 'catalogo:A33_DEPLOY_BLOCK_BATCH'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A33_DEPLOY_BLOCK_BATCH');
--> statement-breakpoint
INSERT INTO `motor_actions` (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A34_DEPLOY_ISOLATE_MEMBERS', 'Isolar membros conflitantes do lote (catálogo)',
       'Consequência de deploy_member_conflict: membros conflitam voltam a pending fora do batch, com bloqueio informativo e análise gravada. D4.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'deploy_isolate_members'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'catalogo:A34_DEPLOY_ISOLATE_MEMBERS'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A34_DEPLOY_ISOLATE_MEMBERS');
--> statement-breakpoint
INSERT INTO `motor_actions` (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A35_DEPLOY_MEMBER_CONFLICT_ANALYSIS', 'Gravar análise de conflito de membro (catálogo)',
       'Consequência de deploy_member_conflict (todos os membros conflitaram): análise gravada em promotion_conflict_analyses. D4.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'deploy_member_conflict_analysis'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'catalogo:A35_DEPLOY_MEMBER_CONFLICT_ANALYSIS'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A35_DEPLOY_MEMBER_CONFLICT_ANALYSIS');
--> statement-breakpoint
INSERT INTO `motor_actions` (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A36_DEPLOY_GATE_FAILURE_ISOLATION', 'Isolar culpados de falha de gate (catálogo)',
       'Consequência de deploy_gate_isolation: culpados do gate falham/bloqueiam, inocentes re-compostos. D4.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'deploy_gate_failure_isolation'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'catalogo:A36_DEPLOY_GATE_FAILURE_ISOLATION'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A36_DEPLOY_GATE_FAILURE_ISOLATION');
--> statement-breakpoint
INSERT INTO `motor_actions` (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A37_DEPLOY_BLOCK_TASK', 'Bloquear tarefa por falha de deploy (catálogo)',
       'Consequência de deploy_batch_blocked em tarefa única: bloqueio + TASK_BLOCKED. D4.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'deploy_block_task'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'error', 'message', 'catalogo:A37_DEPLOY_BLOCK_TASK'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A37_DEPLOY_BLOCK_TASK');
--> statement-breakpoint
INSERT INTO `motor_actions` (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A38_BLOCK_TASK_AFTER_ANALYSIS_FAILURE', 'Bloquear tarefa após falha terminal de análise (catálogo)',
       'Consequência de analysis_terminal_failure: espelho de MySqlAnalysisFailureBlocker.blockForAnalysisFailure (bloqueio durável + TASK_BLOCKED + alerta). D5.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'block_task_entity'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'error', 'message', 'catalogo:A38_BLOCK_TASK_AFTER_ANALYSIS_FAILURE'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A38_BLOCK_TASK_AFTER_ANALYSIS_FAILURE');
--> statement-breakpoint

-- (3) Eventos novos (família livre E62–E69; ver decisão de numeração no cabeçalho).
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E62_PROVIDER_CONFIG_UNRESOLVED', 'Modelo na cadeia sem provider derivável', 'infra', 'projeto', 66, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E62_PROVIDER_CONFIG_UNRESOLVED');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E63_DEV_BUDGET_EXHAUSTED', 'Sessão DEV esgotou retomadas por parede de orçamento', 'erro', 'subtarefa', 67, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E63_DEV_BUDGET_EXHAUSTED');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E64_DEPLOY_MEMBER_CONFLICT', 'Conflito de membro no compose do lote', 'erro', 'projeto', 68, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E64_DEPLOY_MEMBER_CONFLICT');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E65_DEPLOY_GATE_MEMBER_FAILED', 'Membro isolado por falha do gate pre_deploy', 'erro', 'projeto', 69, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E65_DEPLOY_GATE_MEMBER_FAILED');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E66_DEPLOY_BATCH_BLOCKED', 'Lote de deploy bloqueado para decisão humana', 'erro', 'projeto', 70, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E66_DEPLOY_BATCH_BLOCKED');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'setup_gate_recovered', 'Setup do projeto re-disparado automaticamente', 'estado', 'projeto', 71, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'setup_gate_recovered');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'setup_blocked', 'Setup do projeto bloqueado/estagnado para decisão humana', 'erro', 'projeto', 72, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'setup_blocked');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'setup_reconciled', 'Conclusão da missão de setup reconciliada', 'estado', 'projeto', 73, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'setup_reconciled');
--> statement-breakpoint

-- (4) Padrões — match exato pelo código canônico emitido nos pontos de detecção.
INSERT INTO `motor_patterns` (`event_id`, `pattern`, `match_type`, `match_target`, `active`)
SELECT e.id, p.pattern, 'exact', 'code', 1
FROM `motor_events` e
INNER JOIN (
  SELECT 'E62_PROVIDER_CONFIG_UNRESOLVED' AS event_code, 'PROVIDER_CONFIG_UNRESOLVED' AS pattern
  UNION ALL SELECT 'E63_DEV_BUDGET_EXHAUSTED', 'DEVELOPMENT_BUDGET_EXHAUSTED'
  UNION ALL SELECT 'E64_DEPLOY_MEMBER_CONFLICT', 'DEPLOY_MEMBER_CONFLICT'
  UNION ALL SELECT 'E65_DEPLOY_GATE_MEMBER_FAILED', 'DEPLOY_GATE_MEMBER_FAILED'
  UNION ALL SELECT 'E66_DEPLOY_BATCH_BLOCKED', 'DEPLOY_BATCH_BLOCKED'
  UNION ALL SELECT 'setup_gate_recovered', 'setup_gate_recovered'
  UNION ALL SELECT 'setup_blocked', 'setup_blocked'
  UNION ALL SELECT 'setup_reconciled', 'setup_reconciled'
) p ON p.event_code = e.code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_patterns` existing
  WHERE existing.event_id = e.id AND existing.pattern = p.pattern
    AND existing.match_type = 'exact' AND existing.match_target = 'code'
);
--> statement-breakpoint

-- (5) Reações dos eventos novos. A03_BLOCK (bloqueio) e A06_RETRY (retentativa) já
-- existem no catálogo desde 0075/0106; chat_notify desde 0117. `flag` documenta a
-- flag que governa o ponto (gate do wiring); com flags off (default) nada acontece.
INSERT INTO `motor_reactions` (`event_id`, `occurrence`, `action_id`, `params_json`, `active`)
SELECT e.id, r.occurrence, a.id, r.params_json, 1
FROM (
  SELECT 'E62_PROVIDER_CONFIG_UNRESOLVED' AS event_code, 1 AS occurrence, 'A03_BLOCK' AS action_code,
         JSON_OBJECT('policy', 'human_alert_and_block', 'flag', 'governed_failure_provider_config_unresolved') AS params_json
  UNION ALL SELECT 'E63_DEV_BUDGET_EXHAUSTED', 1, 'A03_BLOCK',
         JSON_OBJECT('policy', 'human_alert_and_block', 'flag', 'governed_failure_development_budget_exhausted')
  UNION ALL SELECT 'E63_DEV_BUDGET_EXHAUSTED', 2, 'chat_notify',
         JSON_OBJECT('policy', 'human_alert', 'flag', 'governed_failure_development_budget_exhausted')
  UNION ALL SELECT 'E64_DEPLOY_MEMBER_CONFLICT', 1, 'A34_DEPLOY_ISOLATE_MEMBERS',
         JSON_OBJECT('policy', 'isolate_conflicting_members', 'flag', 'governed_failure_deploy_member_conflict')
  UNION ALL SELECT 'E64_DEPLOY_MEMBER_CONFLICT', 2, 'A35_DEPLOY_MEMBER_CONFLICT_ANALYSIS',
         JSON_OBJECT('policy', 'record_member_conflict_analysis', 'flag', 'governed_failure_deploy_member_conflict')
  UNION ALL SELECT 'E65_DEPLOY_GATE_MEMBER_FAILED', 1, 'A36_DEPLOY_GATE_FAILURE_ISOLATION',
         JSON_OBJECT('policy', 'isolate_gate_failure_members', 'flag', 'governed_failure_deploy_gate_isolation')
  UNION ALL SELECT 'E66_DEPLOY_BATCH_BLOCKED', 1, 'A33_DEPLOY_BLOCK_BATCH',
         JSON_OBJECT('policy', 'block_batch_tasks', 'flag', 'governed_failure_deploy_batch_blocked')
  UNION ALL SELECT 'E66_DEPLOY_BATCH_BLOCKED', 2, 'A37_DEPLOY_BLOCK_TASK',
         JSON_OBJECT('policy', 'block_task_deploy', 'flag', 'governed_failure_deploy_batch_blocked')
  UNION ALL SELECT 'setup_gate_recovered', 1, 'chat_notify',
         JSON_OBJECT('policy', 'human_alert', 'flag', 'governed_failure_setup_gate_recovered')
  UNION ALL SELECT 'setup_blocked', 1, 'A03_BLOCK',
         JSON_OBJECT('policy', 'human_alert_and_block', 'flag', 'governed_failure_setup_blocked')
  UNION ALL SELECT 'setup_blocked', 2, 'chat_notify',
         JSON_OBJECT('policy', 'human_alert', 'flag', 'governed_failure_setup_blocked')
  UNION ALL SELECT 'setup_reconciled', 1, 'chat_notify',
         JSON_OBJECT('policy', 'human_alert', 'flag', 'governed_failure_setup_reconciled')
) r
INNER JOIN `motor_events` e ON e.code = r.event_code
INNER JOIN `motor_actions` a ON a.code = r.action_code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_reactions` existing
  WHERE existing.event_id = e.id AND existing.occurrence = r.occurrence
);
--> statement-breakpoint

-- (6) Higiene — D3/D5: eventos seedados da família 0075 que a auditoria apontou como
-- "meio-registrados". E36 e E39 GANHAM conexão nesta rodada (reações ativas abaixo);
-- os demais mortos sem conexão permanecem desativados (active=0) para não criar falsa
-- sensação de política governada. A desativação é idempotente.
UPDATE `motor_events` SET `active` = 0
WHERE `code` IN (
  'E37_QUEUE_INVALID_MESSAGE',
  'E38_QUEUE_UNEXPECTED_PROCESSING_STATE',
  'E40_DEVELOPMENT_SESSION_LOST',
  'E41_DEVELOPMENT_SESSION_LOOP',
  'E42_DEVELOPMENT_PROTOCOL_EXHAUSTED',
  'E43_DEVELOPMENT_ORPHAN_EXECUTION',
  'E44_TEST_GATE_ORPHAN_JOB',
  'E45_TEST_GATE_EXECUTION_FAILURE',
  'E46_BASELINE_PREEXISTING_FAILURE',
  'E47_TEST_RECOVERY_EXHAUSTED'
);
--> statement-breakpoint

-- (7) D3 — E36_VERIFICATION_TERMINAL_FAILURE ganha reações ativas espelhando a cadeia
-- recomendada pela auditoria (1 retry → 2 bloqueio → 3 alerta). As reações candidatas
-- inativas da 0075 (A23) permanecem; estas novas são ativas e governadas por flag.
INSERT INTO `motor_reactions` (`event_id`, `occurrence`, `action_id`, `params_json`, `active`)
SELECT e.id, r.occurrence, a.id, r.params_json, 1
FROM (
  SELECT 'E36_VERIFICATION_TERMINAL_FAILURE' AS event_code, 1 AS occurrence, 'A06_RETRY' AS action_code,
         JSON_OBJECT('policy', 'retry_once', 'flag', 'governed_failure_subtask_terminal_failure') AS params_json
  UNION ALL SELECT 'E36_VERIFICATION_TERMINAL_FAILURE', 2, 'A03_BLOCK',
         JSON_OBJECT('policy', 'human_alert_and_block', 'flag', 'governed_failure_subtask_terminal_failure')
  UNION ALL SELECT 'E36_VERIFICATION_TERMINAL_FAILURE', 3, 'chat_notify',
         JSON_OBJECT('policy', 'human_alert', 'flag', 'governed_failure_verification_terminal_failure')
  UNION ALL SELECT 'E36_VERIFICATION_TERMINAL_FAILURE', 1, 'A32_BLOCK_SUBTASK_ENTITY',
         JSON_OBJECT('policy', 'block_subtask', 'flag', 'governed_failure_subtask_terminal_failure')
) r
INNER JOIN `motor_events` e ON e.code = r.event_code
INNER JOIN `motor_actions` a ON a.code = r.action_code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_reactions` existing
  WHERE existing.event_id = e.id AND existing.occurrence = r.occurrence
);
--> statement-breakpoint

-- (8) D5 — E39_ANALYSIS_TERMINAL_FAILURE ganha reações ativas (1 bloqueio → 2 alerta),
-- resolvendo o "meio-registrado" apontado pela auditoria. A reação candidata inativa da
-- 0075 (A25) permanece; esta nova é ativa e governada por flag.
INSERT INTO `motor_reactions` (`event_id`, `occurrence`, `action_id`, `params_json`, `active`)
SELECT e.id, r.occurrence, a.id, r.params_json, 1
FROM (
  SELECT 'E39_ANALYSIS_TERMINAL_FAILURE' AS event_code, 1 AS occurrence, 'A38_BLOCK_TASK_AFTER_ANALYSIS_FAILURE' AS action_code,
         JSON_OBJECT('policy', 'block_task', 'flag', 'governed_failure_analysis_terminal_failure') AS params_json
  UNION ALL SELECT 'E39_ANALYSIS_TERMINAL_FAILURE', 2, 'chat_notify',
         JSON_OBJECT('policy', 'human_alert', 'flag', 'governed_failure_analysis_terminal_failure')
) r
INNER JOIN `motor_events` e ON e.code = r.event_code
INNER JOIN `motor_actions` a ON a.code = r.action_code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_reactions` existing
  WHERE existing.event_id = e.id AND existing.occurrence = r.occurrence
);
--> statement-breakpoint

-- (9) Flags de rollout dos pontos novos — INSERT IGNORE (UNIQUE em `chave`): nunca
-- sobrescreve valor existente. Default desligado ('0'): com ausentes/'0', nada do
-- catálogo novo tem efeito e os caminhos legados seguem byte a byte.
INSERT IGNORE INTO `motor_configuracoes` (`chave`, `tipo`, `valor`, `valor_padrao`, `regra_validacao`, `descricao`) VALUES
('governed_failure_provider_config_unresolved', 'boolean', '0', '0', 'booleano',
 'D1: liga o roteamento governado do bloqueio provider_config_unresolved pelo catálogo (E62). Desligada (default), recordProviderConfigUnresolvedBlock segue como autoridade.'),
('governed_failure_development_budget_exhausted', 'boolean', '0', '0', 'booleano',
 'D2: liga o roteamento governado da parede de orçamento esgotada (E63). Desligada (default), o bloqueio honesto do DevelopmentSessionRecoveryReconciler segue como autoridade.'),
('governed_failure_subtask_terminal_failure', 'boolean', '0', '0', 'booleano',
 'D3: liga o roteamento governado da falha terminal de execução de subtarefa (E36). Desligada (default), SubtaskTerminalFailureBlocker segue como autoridade.'),
('governed_failure_verification_terminal_failure', 'boolean', '0', '0', 'booleano',
 'D3: liga o alerta governado da falha terminal de verificação (E36 ocorrência 3). Desligada (default), o bloqueio legado segue como autoridade.'),
('governed_failure_deploy_member_conflict', 'boolean', '0', '0', 'booleano',
 'D4: liga o roteamento governado do isolamento/gravação de conflito de membro (E64). Desligada (default), DeployRepository.isolateConflictingMembers/recordMemberConflictAnalysis seguem como autoridade.'),
('governed_failure_deploy_gate_isolation', 'boolean', '0', '0', 'booleano',
 'D4: liga o roteamento governado do isolamento de culpados de gate (E65). Desligada (default), DeployRepository.isolateGateFailureMembers segue como autoridade.'),
('governed_failure_deploy_batch_blocked', 'boolean', '0', '0', 'booleano',
 'D4: liga o roteamento governado do bloqueio de lote/tarefa por falha de deploy (E66). Desligada (default), DeployRepository.blockTask/failBlockBatchAtomically seguem como autoridade.'),
('governed_failure_analysis_terminal_failure', 'boolean', '0', '0', 'booleano',
 'D5: liga o roteamento governado da terminalidade de análise (E39). Desligada (default), MySqlAnalysisFailureBlocker segue como autoridade.'),
('governed_failure_setup_gate_recovered', 'boolean', '0', '0', 'booleano',
 'D6: liga o evento de catálogo setup_gate_recovered (observação + alerta). Desligada (default), SetupGateRecovery segue com o insertDeduplicatedChatMessage direto.'),
('governed_failure_setup_blocked', 'boolean', '0', '0', 'booleano',
 'D6: liga o evento de catálogo setup_blocked (bloqueio/estagnação + alerta). Desligada (default), SetupBlockedVisibility segue com o insertDeduplicatedChatMessage direto.'),
('governed_failure_setup_reconciled', 'boolean', '0', '0', 'booleano',
 'D6: liga o evento de catálogo setup_reconciled (observação + alerta). Desligada (default), SetupCompletionConsumer segue com o insertDeduplicatedChatMessage direto.');
