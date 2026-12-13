-- AUDITORIA-CATALOGO-EVENTOS-REACOES (task-p2-1279, subtarefa 3): D3 + D5 + D4a.
-- Padrão aditivo/idempotente das migrations 0106/0117: INSERT ... SELECT ... WHERE NOT EXISTS,
-- sem DDL. Flags novas nascem desligadas ('0') — zero mudança de comportamento até o rollout.
--
-- Decisões registradas (docs/AUDITORIA-CATALOGO-EVENTOS-REACOES.md §7):
--  * D3: E36_VERIFICATION_TERMINAL_FAILURE foi tombstoned pela 0129 (colisão de prefixo com a
--    família roteada). Os códigos canônicos renascem aqui como E62/E63 (regra 0129: eventos novos
--    a partir de E62), com reação 1→A06_RETRY, 2→A03_BLOCK, 3→chat_notify (espelho E37) para
--    verificação, e 1→A03_BLOCK, 2→chat_notify para execução de subtarefa (bloqueio imediato é a
--    semântica atual do SubtaskTerminalFailureBlocker).
--  * D5: E39_ANALYSIS_TERMINAL_FAILURE permanece tombstoned (0129) — opção "active=0 documentado".
--    A terminalidade de análise já é roteada via E41_ANALYSIS_FAILED no TaskCoordinator; o único
--    sumidouro sem roteamento era blockForAnalysisRecoveryFailure (reconciler), que passa a emitir
--    E64_ANALYSIS_TERMINAL_FAILURE (1→A03_BLOCK, 2→chat_notify).
--  * D4a: E49/E50/E53 (padrões exact/code da 0075, reações da 0106) ganham emissão no código.
--    Gravações de bloqueio/isolamento do lote viram primitivas nomeadas (deploy_block_task,
--    deploy_isolate_gate_members, deploy_block_batch — wrappers finos sobre os métodos existentes
--    do DeployRepository, sem reescrever SQL) apontadas por ações novas terminais, e os três pontos
--    de falha emitem E65/E66/E67. Mensagens emitidas evitam substrings de patterns alheios
--    ('_journal.json', 'deploy_failed', 'script blue-green') para roteamento determinístico.
--
-- Rollback (down) — remove somente o que esta seed adiciona (ordem respeita FKs):
--   DELETE r FROM motor_reactions r JOIN motor_events e ON e.id=r.event_id WHERE e.code IN ('E62_VERIFICATION_TERMINAL_FAILURE','E63_SUBTASK_TERMINAL_FAILURE','E64_ANALYSIS_TERMINAL_FAILURE','E65_DEPLOY_MEMBER_CONFLICT','E66_DEPLOY_GATE_ISOLATION','E67_DEPLOY_BATCH_BLOCKED');
--   DELETE p FROM motor_patterns p JOIN motor_events e ON e.id=p.event_id WHERE e.code IN ('E62_VERIFICATION_TERMINAL_FAILURE','E63_SUBTASK_TERMINAL_FAILURE','E64_ANALYSIS_TERMINAL_FAILURE','E65_DEPLOY_MEMBER_CONFLICT','E66_DEPLOY_GATE_ISOLATION','E67_DEPLOY_BATCH_BLOCKED');
--   DELETE FROM motor_events WHERE code IN ('E62_VERIFICATION_TERMINAL_FAILURE','E63_SUBTASK_TERMINAL_FAILURE','E64_ANALYSIS_TERMINAL_FAILURE','E65_DEPLOY_MEMBER_CONFLICT','E66_DEPLOY_GATE_ISOLATION','E67_DEPLOY_BATCH_BLOCKED');
--   DELETE FROM motor_actions WHERE code IN ('A_DEPLOY_ISOLATE_GATE_MEMBERS','A_DEPLOY_BLOCK_BATCH_CONFLICT','A_DEPLOY_BLOCK_TASK_BATCH');
--   DELETE FROM motor_primitives WHERE code IN ('deploy_block_task','deploy_isolate_gate_members','deploy_block_batch');
--   DELETE FROM motor_configuracoes WHERE chave IN ('governed_failure_verification_terminal_failure','governed_failure_subtask_terminal_failure','governed_failure_analysis_terminal_failure','governed_failure_deploy_member_conflict','governed_failure_deploy_gate_isolation','governed_failure_deploy_batch_blocked','governed_failure_deploy_invariant_failure','governed_failure_deploy_remote_failure','governed_failure_deploy_lock_busy');
SET NAMES utf8mb4;
--> statement-breakpoint

-- 1) Eventos novos (códigos E62+; nunca reativar túmulos da 0129).
--    Prioridades: E65/E66/E67 nascem em 20/21/22 — antes de qualquer pattern
--    `contains/message` da família deploy (E58=24 '…_journal.json', E59=25
--    'deploy_failed', E60=61 '503') — para que o match exact/code seja
--    determinístico mesmo quando o `reason` do lote carrega texto arbitrário.
--    E62/E63/E64 ficam na esteira da família roteada (500-502, após E41=460).
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E62_VERIFICATION_TERMINAL_FAILURE', 'Verificação terminal da subtarefa sem ::DONE:: (D3)', 'erro', 'subtarefa', 500, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E62_VERIFICATION_TERMINAL_FAILURE');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E63_SUBTASK_TERMINAL_FAILURE', 'Execução terminal da subtarefa sem resolução (D3)', 'erro', 'subtarefa', 501, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E63_SUBTASK_TERMINAL_FAILURE');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E64_ANALYSIS_TERMINAL_FAILURE', 'Falha terminal de análise (recovery) — D5', 'erro', 'tarefa', 502, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E64_ANALYSIS_TERMINAL_FAILURE');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E65_DEPLOY_MEMBER_CONFLICT', 'Conflito de merge bloqueia lote do bloco (D4a)', 'erro', 'tarefa', 20, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E65_DEPLOY_MEMBER_CONFLICT');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E66_DEPLOY_GATE_ISOLATION', 'Membros isolados por falha no gate pré-deploy (D4a)', 'erro', 'tarefa', 21, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E66_DEPLOY_GATE_ISOLATION');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E67_DEPLOY_BATCH_BLOCKED', 'Lote falho bloqueia tarefas do bloco (D4a)', 'erro', 'tarefa', 22, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E67_DEPLOY_BATCH_BLOCKED');
--> statement-breakpoint

-- 2) Padrões exact/code (mesma família de formatos da 0075/0106). D3/D5 usam o código
--    canônico uppercase emitido pelo handleFailure; D4a usa os códigos lowercase canônicos.
INSERT INTO `motor_patterns` (`event_id`, `pattern`, `match_type`, `match_target`, `active`)
SELECT e.id, p.pattern, 'exact', 'code', 1
FROM `motor_events` e
INNER JOIN (
  SELECT 'E62_VERIFICATION_TERMINAL_FAILURE' AS event_code, 'VERIFICATION_TERMINAL_FAILURE' AS pattern
  UNION ALL SELECT 'E63_SUBTASK_TERMINAL_FAILURE', 'SUBTASK_TERMINAL_FAILURE'
  UNION ALL SELECT 'E64_ANALYSIS_TERMINAL_FAILURE', 'ANALYSIS_TERMINAL_FAILURE'
  UNION ALL SELECT 'E65_DEPLOY_MEMBER_CONFLICT', 'deploy_member_conflict'
  UNION ALL SELECT 'E66_DEPLOY_GATE_ISOLATION', 'deploy_gate_isolation'
  UNION ALL SELECT 'E67_DEPLOY_BATCH_BLOCKED', 'deploy_batch_blocked'
) p ON p.event_code = e.code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_patterns` existing
  WHERE existing.event_id = e.id
    AND existing.pattern = p.pattern
    AND existing.match_type = 'exact'
    AND existing.match_target = 'code'
);
--> statement-breakpoint

-- 3) Primitivas nomeadas do deploy (D4a). São registradas no ActionExecutor em start.ts como
--    wrappers finos sobre DeployRepository.blockTask / isolateGateFailureMembers /
--    blockBatchForMergeConflict — a SQL existente é reaproveitada, não reescrita.
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'deploy_block_task', 'Bloquear tarefa do lote (wrapper DeployRepository.blockTask)', 'db',
       'Grava bloqueio + TASK_BLOCKED pela trilha canônica do repositório de deploy (blockTask), sem duplicar SQL.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'deploy_block_task');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'deploy_isolate_gate_members', 'Isolar membros com falha no gate (wrapper isolateGateFailureMembers)', 'db',
       'Isola membros do lote cuja verificação de gate falhou, usando o método existente do DeployRepository.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'deploy_isolate_gate_members');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'deploy_block_batch', 'Bloquear lote por conflito de merge (wrapper blockBatchForMergeConflict)', 'db',
       'Bloqueia as tarefas do lote por conflito de merge com diagnóstico estruturado, pelo método existente do DeployRepository.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'deploy_block_batch');
--> statement-breakpoint

-- 4) Ações terminais do deploy (D4a). `on_partial_failure='continue'` e `is_terminal=1`:
--    o chamador só deixa de executar a gravação direta quando o catálogo executou a ação
--    com sucesso (semântica já usada por TaskCoordinator.handleGovernedFailure).
INSERT INTO `motor_actions`
  (`code`, `name`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A_DEPLOY_ISOLATE_GATE_MEMBERS',
       'Isolar membros do lote rejeitados pelo gate e registrar trilha',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'deploy_isolate_gate_members'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'Membros isolados pelo catálogo após falha de gate pré-deploy'))
       ),
       'continue', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A_DEPLOY_ISOLATE_GATE_MEMBERS');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A_DEPLOY_BLOCK_BATCH_CONFLICT',
       'Bloquear tarefas do lote por conflito de merge via catálogo',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'deploy_block_batch'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'Lote bloqueado pelo catálogo após conflito de merge na composição'))
       ),
       'continue', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A_DEPLOY_BLOCK_BATCH_CONFLICT');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A_DEPLOY_BLOCK_TASK_BATCH',
       'Bloquear tarefa do lote falho via catálogo',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'deploy_block_task'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'Tarefa do lote bloqueada pelo catálogo após falha definitiva do deploy'))
       ),
       'continue', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A_DEPLOY_BLOCK_TASK_BATCH');
--> statement-breakpoint

-- 5) Reações. D3 verificação espelha E37_WORKER_EXHAUSTED (retry → bloqueio → alerta humano);
--    D3 execução/D5 análise bloqueiam na primeira ocorrência (semântica atual preservada) e
--    notificam no chat na recorrência. D4a replica a gravação direta atual via primitiva própria
--    na primeira ocorrência e alerta humano na segunda.
INSERT INTO `motor_reactions` (`event_id`, `occurrence`, `action_id`, `params_json`, `active`)
SELECT e.id, r.occurrence, a.id, r.params_json, 1
FROM (
  SELECT 'E62_VERIFICATION_TERMINAL_FAILURE' AS event_code, 1 AS occurrence, 'A06_RETRY' AS action_code,
         JSON_OBJECT('policy', 'retry_once_then_block') AS params_json
  UNION ALL SELECT 'E62_VERIFICATION_TERMINAL_FAILURE', 2, 'A03_BLOCK', JSON_OBJECT('policy', 'human_alert_and_block')
  UNION ALL SELECT 'E62_VERIFICATION_TERMINAL_FAILURE', 3, 'chat_notify', JSON_OBJECT('policy', 'human_alert')
  UNION ALL SELECT 'E63_SUBTASK_TERMINAL_FAILURE', 1, 'A03_BLOCK', JSON_OBJECT('policy', 'human_alert_and_block')
  UNION ALL SELECT 'E63_SUBTASK_TERMINAL_FAILURE', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert')
  UNION ALL SELECT 'E64_ANALYSIS_TERMINAL_FAILURE', 1, 'A03_BLOCK', JSON_OBJECT('policy', 'human_alert_and_block')
  UNION ALL SELECT 'E64_ANALYSIS_TERMINAL_FAILURE', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert')
  UNION ALL SELECT 'E65_DEPLOY_MEMBER_CONFLICT', 1, 'A_DEPLOY_BLOCK_BATCH_CONFLICT', JSON_OBJECT('policy', 'block_batch_tasks_and_analyze')
  UNION ALL SELECT 'E65_DEPLOY_MEMBER_CONFLICT', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert')
  UNION ALL SELECT 'E66_DEPLOY_GATE_ISOLATION', 1, 'A_DEPLOY_ISOLATE_GATE_MEMBERS', JSON_OBJECT('policy', 'isolate_conflicting_members')
  UNION ALL SELECT 'E66_DEPLOY_GATE_ISOLATION', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert')
  UNION ALL SELECT 'E67_DEPLOY_BATCH_BLOCKED', 1, 'A_DEPLOY_BLOCK_TASK_BATCH', JSON_OBJECT('policy', 'block_failed_batch_tasks')
  UNION ALL SELECT 'E67_DEPLOY_BATCH_BLOCKED', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert')
) r
INNER JOIN `motor_events` e ON e.code = r.event_code
INNER JOIN `motor_actions` a ON a.code = r.action_code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_reactions` existing
  WHERE existing.event_id = e.id AND existing.occurrence = r.occurrence
);
--> statement-breakpoint

-- 6) Flags de rollout — INSERT IGNORE, default desligado. Com elas ausentes/'0', os pontos novos
--    passam direto pelo caminho legado (paridade byte a byte com o estado anterior).
INSERT IGNORE INTO `motor_configuracoes` (`chave`, `tipo`, `valor`, `valor_padrao`, `regra_validacao`, `descricao`) VALUES
('governed_failure_verification_terminal_failure', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo da falha terminal de VERIFICAÇÃO de subtarefa (D3, E62). Desligada (default), apenas o SubtaskTerminalFailureBlocker decide a consequência.'),
('governed_failure_subtask_terminal_failure', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo da falha terminal de EXECUÇÃO de subtarefa (D3, E63). Desligada (default), apenas o SubtaskTerminalFailureBlocker decide a consequência.'),
('governed_failure_analysis_terminal_failure', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo da falha terminal de RECUPERAÇÃO de análise (D5, E64). Desligada (default), apenas o AnalysisFailureBlocker (fallback) grava o bloqueio.'),
('governed_failure_deploy_member_conflict', 'boolean', '0', '0', 'booleano',
 'Liga a emissão governada do conflito de merge que bloqueia lote (D4a, E65). Desligada (default), a gravação direta do DeployRepository é o único efeito.'),
('governed_failure_deploy_gate_isolation', 'boolean', '0', '0', 'booleano',
 'Liga a emissão governada do isolamento de membros por falha de gate (D4a, E66). Desligada (default), a gravação direta do DeployRepository é o único efeito.'),
('governed_failure_deploy_batch_blocked', 'boolean', '0', '0', 'booleano',
 'Liga a emissão governada do bloqueio de tarefas por lote falho (D4a, E67). Desligada (default), a gravação direta do DeployRepository é o único efeito.'),
('governed_failure_deploy_invariant_failure', 'boolean', '0', '0', 'booleano',
 'Liga a emissão do evento E49_DEPLOY_INVARIANT_FAILURE (padrão da 0075) no gate de invariante pré-deploy. Desligada (default), o bloqueio segue apenas o caminho direto.'),
('governed_failure_deploy_remote_failure', 'boolean', '0', '0', 'booleano',
 'Liga a emissão do evento E50_DEPLOY_REMOTE_FAILURE (padrão da 0075) quando o worker remoto de deploy falha. Desligada (default), o adiamento segue apenas o caminho direto.'),
('governed_failure_deploy_lock_busy', 'boolean', '0', '0', 'booleano',
 'Liga a emissão do evento E53_DEPLOY_LOCK_BUSY (padrão da 0075) quando o lock de deploy está ocupado. Desligada (default), o retry segue apenas o caminho direto.');
