-- AUDITORIA-CATALOGO-EVENTOS-REACOES (task-p2-1279, subtarefa 2151): D1 + D2.
-- Padrão aditivo/idempotente das migrations 0106/0117/0130: INSERT ... SELECT ... WHERE NOT EXISTS,
-- sem DDL. Flags novas nascem desligadas ('0') — zero mudança de comportamento até o rollout.
--
-- Decisões registradas (docs/AUDITORIA-CATALOGO-EVENTOS-REACOES.md §9):
--  * D1: provider_config_unresolved vivia 100% no SQL de execution/ProviderConfigBlock.ts
--    (bloqueio durável da tarefa + TASK_BLOCKED + alerta de chat) sem evento em motor_events.
--    Renasce como E68_PROVIDER_CONFIG_UNRESOLVED (padrão exact/code 'PROVIDER_CONFIG_UNRESOLVED');
--    a gravação vira a primitiva nomeada `provider_config_block` (wrapper fino que REENTRA no
--    writer canônico recordProviderConfigUnresolvedBlock com a MESMA conexão da transação do
--    claim — nenhuma SQL é reescrita e a atomicidade bloqueio+efeitos da fase é preservada).
--  * D2: development_budget_exhausted (regra MEMORY 2026-12-12, subtarefa 2134) bloqueava direto
--    via blockIncompleteDevelopmentSession no DevelopmentSessionRecoveryReconciler. Renasce como
--    E69_DEVELOPMENT_BUDGET_EXHAUSTED (exact/code 'DEVELOPMENT_BUDGET_EXHAUSTED') com a primitiva
--    `dev_budget_block` (wrapper sobre o método existente do repositório DEV).
--  * Primitivas stub: `block_task`/`persist_blocker` (src/primitives/db.ts) são stubs que não
--    gravam — por isso as reações 1 NÃO apontam para A03_BLOCK (seria bloqueio fantasma com flag
--    ligada). Segue-se o precedente D4a (subtarefa 2150): ação terminal própria composta pela
--    primitiva nomeada com implementação real.
--  * on_partial_failure='mark_dirty' (e não 'continue' como em 2150): com 'continue', uma
--    primitiva que falha ainda devolve action.success=true e o chamador dispensaria o fallback
--    legado — perda silenciosa do bloqueio. 'mark_dirty' aborta com success=false e o caminho
--    legado roda (paridade). `blockIncompleteDevelopmentSession` é idempotente por status
--    (só age em subtarefa 'running'), então falhar APÓS a primitiva já ter bloqueado não
--    duplica nada.
--  * Prioridades 16/17: livres no banco real (verificado via SELECT) e antes de qualquer
--    pattern `contains` (E02 'model_unavailable'=20, E58=24 '_journal.json', E59=25
--    'deploy_failed', E60=61 '503'). Únicos eventos avaliados antes são E01 (10, contains/message
--    em inglês) e túmulos inativos da 0129 — as mensagens emitidas aqui não casam com eles
--    (roteamento determinístico, same rule as §8).
--  * Reações: E68: 1→A_PROVIDER_CONFIG_BLOCK (terminal), 2→chat_notify (não-terminal → o
--    legado roda de novo e o NOT EXISTS do writer deduplica; alerta humano vira política de
--    tabela). E69: 1→A_DEV_BUDGET_BLOCK (terminal), 2→A_DEV_BUDGET_BLOCK_ALERT (terminal,
--    bloqueia DE NOVO + alerta): differente de 2150 de propósito — se a 2ª ocorrência fosse
--    só chat_notify (não-terminal), o bloqueio da 2ª exaustão dependeria do acaso; bloquear
--    sempre é a semântica atual do reconciler e o alerta humano escala na recorrência.
--  * Mensagens emitidas ao classifier são determinísticas e não carregam texto arbitrário
--    (evidência crua do provider fica só em metadata.blockMessage/mensagem, que o classifier
--    NÃO lê) — evita roubo de pattern por substring ('503', 'context overflow').
--
-- Rollback (down) — remove somente o que esta seed adiciona (ordem respeita FKs):
--   DELETE r FROM motor_reactions r JOIN motor_events e ON e.id=r.event_id WHERE e.code IN ('E68_PROVIDER_CONFIG_UNRESOLVED','E69_DEVELOPMENT_BUDGET_EXHAUSTED');
--   DELETE p FROM motor_patterns p JOIN motor_events e ON e.id=p.event_id WHERE e.code IN ('E68_PROVIDER_CONFIG_UNRESOLVED','E69_DEVELOPMENT_BUDGET_EXHAUSTED');
--   DELETE FROM motor_events WHERE code IN ('E68_PROVIDER_CONFIG_UNRESOLVED','E69_DEVELOPMENT_BUDGET_EXHAUSTED');
--   DELETE FROM motor_actions WHERE code IN ('A_PROVIDER_CONFIG_BLOCK','A_DEV_BUDGET_BLOCK','A_DEV_BUDGET_BLOCK_ALERT');
--   DELETE FROM motor_primitives WHERE code IN ('provider_config_block','dev_budget_block');
--   DELETE FROM motor_configuracoes WHERE chave IN ('governed_failure_provider_config_unresolved','governed_failure_development_budget_exhausted');
SET NAMES utf8mb4;
--> statement-breakpoint

-- 1) Eventos novos (regra §7: a partir de E62; 0130 usou E62–E67).
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E68_PROVIDER_CONFIG_UNRESOLVED', 'Modelo na cadeia sem provider derivável (D1)', 'infra', 'projeto', 16, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E68_PROVIDER_CONFIG_UNRESOLVED');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E69_DEVELOPMENT_BUDGET_EXHAUSTED', 'Sessão DEV esgotou retomadas por parede de orçamento (D2)', 'infra', 'subtarefa', 17, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E69_DEVELOPMENT_BUDGET_EXHAUSTED');
--> statement-breakpoint

-- 2) Padrões exact/code com os códigos canônicos emitidos pelo código (formato 0075/0106/0130).
INSERT INTO `motor_patterns` (`event_id`, `pattern`, `match_type`, `match_target`, `active`)
SELECT e.id, p.pattern, 'exact', 'code', 1
FROM `motor_events` e
INNER JOIN (
  SELECT 'E68_PROVIDER_CONFIG_UNRESOLVED' AS event_code, 'PROVIDER_CONFIG_UNRESOLVED' AS pattern
  UNION ALL SELECT 'E69_DEVELOPMENT_BUDGET_EXHAUSTED', 'DEVELOPMENT_BUDGET_EXHAUSTED'
) p ON p.event_code = e.code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_patterns` existing
  WHERE existing.event_id = e.id
    AND existing.pattern = p.pattern
    AND existing.match_type = 'exact'
    AND existing.match_target = 'code'
);
--> statement-breakpoint

-- 3) Primitivas nomeadas (wrappers finos — a SQL existente é reaproveitada, não reescrita).
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'provider_config_block', 'Bloquear tarefa por provider não derivável (wrapper recordProviderConfigUnresolvedBlock)', 'db',
       'Reentra no writer canônico de ProviderConfigBlock.ts com a conexão da transação do claim (bloqueio idempotente + TASK_BLOCKED + alerta), sem duplicar SQL.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'provider_config_block');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'dev_budget_block', 'Bloquear subtarefa por esgotamento de orçamento DEV (wrapper blockIncompleteDevelopmentSession)', 'db',
       'Bloqueio honesto por parede de orçamento pelo método existente do repositório DEV (idempotente por status running), sem duplicar SQL.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'dev_budget_block');
--> statement-breakpoint

-- 4) Ações terminais. is_terminal=1 + on_partial_failure='mark_dirty': o chamador só dispensa
--    o gravador legado quando a primitiva executou com sucesso; falha → aborta com success=false
--    → legado roda (paridade). `blockIncompleteDevelopmentSession` idempotente por status torna
--    seguro o caso "primitiva bloqueou e uma primitiva posterior falhou".
INSERT INTO `motor_actions`
  (`code`, `name`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A_PROVIDER_CONFIG_BLOCK',
       'Bloquear tarefa do gate de capacidade e registrar trilha (D1)',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'provider_config_block'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'Tarefa bloqueada pelo catálogo: cadeia de modelos sem provider derivável (D1)'))
       ),
       'mark_dirty', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A_PROVIDER_CONFIG_BLOCK');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A_DEV_BUDGET_BLOCK',
       'Bloquear subtarefa por esgotamento de orçamento DEV e registrar trilha (D2)',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'dev_budget_block'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'Subtarefa bloqueada pelo catálogo: parede de orçamento sem recuperação (D2)'))
       ),
       'mark_dirty', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A_DEV_BUDGET_BLOCK');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A_DEV_BUDGET_BLOCK_ALERT',
       'Re-bloquear e alertar humano na recorrência de esgotamento de orçamento DEV (D2)',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'dev_budget_block'),
         JSON_OBJECT('primitive', 'chat_notify'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'Recaída de parede de orçamento: subtarefa re-bloqueada e humano alertado pelo catálogo (D2)'))
       ),
       'mark_dirty', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A_DEV_BUDGET_BLOCK_ALERT');
--> statement-breakpoint

-- 5) Reações (escopo de ocorrência: event × task × subtask × generation — B13).
INSERT INTO `motor_reactions` (`event_id`, `occurrence`, `action_id`, `params_json`, `active`)
SELECT e.id, r.occurrence, a.id, r.params_json, 1
FROM (
  SELECT 'E68_PROVIDER_CONFIG_UNRESOLVED' AS event_code, 1 AS occurrence, 'A_PROVIDER_CONFIG_BLOCK' AS action_code,
         JSON_OBJECT('policy', 'block_task_and_notify_monitor') AS params_json
  UNION ALL SELECT 'E68_PROVIDER_CONFIG_UNRESOLVED', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert')
  UNION ALL SELECT 'E69_DEVELOPMENT_BUDGET_EXHAUSTED', 1, 'A_DEV_BUDGET_BLOCK', JSON_OBJECT('policy', 'block_subtask_and_close_session')
  UNION ALL SELECT 'E69_DEVELOPMENT_BUDGET_EXHAUSTED', 2, 'A_DEV_BUDGET_BLOCK_ALERT', JSON_OBJECT('policy', 'block_subtask_and_human_alert')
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
('governed_failure_provider_config_unresolved', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo do bloqueio durável por provider não derivável (D1, E68). Desligada (default), apenas recordProviderConfigUnresolvedBlock decide a consequência.'),
('governed_failure_development_budget_exhausted', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo do bloqueio por esgotamento de orçamento de parede DEV (D2, E69). Desligada (default), apenas o DevelopmentSessionRecoveryReconciler grava o bloqueio direto.');
