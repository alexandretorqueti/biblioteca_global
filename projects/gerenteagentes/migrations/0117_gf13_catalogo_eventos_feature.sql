-- GF13 (task-p2-1172, subtarefa 1): seed do catálogo de governança — eventos/reações do §8.3 + flags desligadas.
-- Doc canônica: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §8.3 e §9 (GF13).
--
-- Padrão aditivo/idempotente da 0106: INSERT ... SELECT ... WHERE NOT EXISTS e INSERT IGNORE.
-- Seed PURO: nenhum DDL, nenhuma tabela estrutural alterada. As flags novas nascem desligadas
-- ('0'), então o catálogo fica inerte — zero mudança de comportamento até o wiring das subtarefas
-- seguintes da GF13 (emitter/flagResolver nos pontos já preparados da GF8/GF12).
--
-- Decisões registradas:
-- 1) NUMERAÇÃO: a análise reservou "0116", mas `0116_funcionalidades_ambiente_teste.sql` já foi
--    publicado na base (task-p2-1176/GF17, commit 5fbdd8bd). Esta migration ocupa o próximo
--    número livre (0117) e aplica exatamente sobre o schema atual (após 0115/0116).
-- 2) SCOPO: o enum `motor_events.scope` é ('global','projeto','tarefa','subtarefa') e NÃO possui
--    'funcionalidade'; estendê-lo exigiria DDL, proibido pelos critérios desta subtarefa. Os
--    eventos §8.3 usam scope 'projeto' (a funcionalidade é entidade vinculada ao projeto — mesmo
--    escopo dos eventos de deploy E50/E53/E60). O campo `scope` é metadata no catálogo atual
--    (nenhum consumidor de classificação o filtra); a semântica de "evento da funcionalidade"
--    vive nos códigos canônicos lowercase emitidos pela GF8/GF12.
-- 3) PRIORIDADES: sequenciais livres após as da 0106 (24, 25, 29, 61): 62, 63, 64, 65
--    (nenhuma colisão com o catálogo vigente).
-- 4) FLAGS em `motor_configuracoes` via INSERT IGNORE (chave é UNIQUE): um valor já existente de
--    MOTOR_FEATURES_ENABLED NUNCA é sobrescrito; `parseFlag` do createGovernanceFlagResolver
--    trata '0' como desligado, igual à ausência.
--
-- Rollback (down) — remove só o que esta seed adiciona (ordem respeita as FKs):
--   DELETE r FROM `motor_reactions` r JOIN `motor_events` e ON e.id = r.event_id
--     WHERE e.code IN ('feature_sync_conflict','feature_deploy_failed_code','feature_deploy_failed_infra','feature_fix_exhausted');
--   DELETE p FROM `motor_patterns` p JOIN `motor_events` e ON e.id = p.event_id
--     WHERE e.code IN ('feature_sync_conflict','feature_deploy_failed_code','feature_deploy_failed_infra','feature_fix_exhausted');
--   DELETE FROM `motor_events` WHERE `code` IN ('feature_sync_conflict','feature_deploy_failed_code','feature_deploy_failed_infra','feature_fix_exhausted');
--   DELETE FROM `motor_actions` WHERE `code` IN ('feature_revoke_authorization','feature_create_fix_task','feature_block','chat_notify');
--   DELETE FROM `motor_primitives` WHERE `code` IN ('feature_revoke_authorization','feature_create_fix_task','feature_block','chat_notify');
--   DELETE FROM `motor_configuracoes` WHERE `chave` IN ('MOTOR_FEATURES_ENABLED','MOTOR_FEATURES_AUTOFIX_ENABLED');
-- (Seguro: reações/padrões novos apontam apenas para eventos/ações criados pela própria seed;
--  nenhum outro registro do catálogo referencia estas linhas.)
SET NAMES utf8mb4;
--> statement-breakpoint

-- (a) Eventos §8.3 — códigos canônicos exatamente como emitidos pela GF8 (`feature_sync_conflict`)
-- e pela GF12 (`feature_deploy_failed_code` / `feature_deploy_failed_infra`; `feature_fix_exhausted`
-- chega com o autofix da GF14, envelopado aqui). Categoria 'erro'; scope 'projeto' (ver decisão 2).
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'feature_sync_conflict', 'Conflito de merge na varredura base→feat da funcionalidade', 'erro', 'projeto', 62, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'feature_sync_conflict');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'feature_deploy_failed_code', 'Falha definitiva de deploy do bloco por motivo de código', 'erro', 'projeto', 63, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'feature_deploy_failed_code');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'feature_deploy_failed_infra', 'Falha definitiva de deploy do bloco por infraestrutura', 'erro', 'projeto', 64, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'feature_deploy_failed_infra');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'feature_fix_exhausted', 'Correção automática da funcionalidade esgotada (tentativas findas)', 'erro', 'projeto', 65, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'feature_fix_exhausted');
--> statement-breakpoint

-- (c) Primitivas canônicas — comportamento já implementado por chamada direta na GF8/GF12;
-- o catálogo as descreve para governar a reação (domain 'db': todas persistem/propagam via DB).
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'feature_revoke_authorization', 'Revogar autorização de deploy da funcionalidade', 'db',
       'Desliga deploy_autorizado da funcionalidade após falha definitiva do bloco (§8.2 item 1). Idempotente: sem vínculo de bloco não revoga.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'feature_revoke_authorization');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'feature_create_fix_task', 'Criar tarefa de correção da funcionalidade', 'db',
       'Cria tarefa de correção idempotente (marcador deployfix-<batchId>) com briefing de diagnóstico e fix-forward (§8.1/§8.2 item 4; classe código).'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'feature_create_fix_task');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'feature_block', 'Bloquear a funcionalidade (bloqueios com funcionalidade_id)', 'db',
       'Grava um bloqueio da FUNCIONALIDADE (tarefa_id/subtarefa_id NULL, migration 0115) para decisão humana (§8.2 item 2, §8.3 feature_fix_exhausted).'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'feature_block');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'chat_notify', 'Notificar no chat da tarefa com dedup por âncora', 'db',
       'Insere mensagem do assistente em tarefa_chats deduplicada por âncora (padrão insertDeduplicatedChatMessage; alertas §8.1/§8.2).'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'chat_notify');
--> statement-breakpoint

-- (d) Ações compostas — primitiva canônica homônima + eco estruturado via primitiva `log` vigente.
-- on_partial_failure 'continue' e is_terminal 0: a cadeia de reações do §8.3 roda por inteiro.
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'feature_revoke_authorization',
       'Revogar autorização de deploy da funcionalidade e ecoar',
       'Ação do catálogo §8.3: revoga deploy_autorizado da funcionalidade e registra o eco estruturado.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'feature_revoke_authorization'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'gf13_catalogo:feature_revoke_authorization'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'feature_revoke_authorization');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'feature_create_fix_task',
       'Criar tarefa de correção da funcionalidade e ecoar',
       'Ação do catálogo §8.3: cria (idempotentemente) a tarefa de correção do bloco e registra o eco estruturado.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'feature_create_fix_task'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'gf13_catalogo:feature_create_fix_task'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'feature_create_fix_task');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'feature_block',
       'Bloquear a funcionalidade para decisão humana e ecoar',
       'Ação do catálogo §8.3: grava bloqueio da funcionalidade (funcionalidade_id, tarefa NULL) e registra o eco estruturado.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'feature_block'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'error', 'message', 'gf13_catalogo:feature_block'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'feature_block');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'chat_notify',
       'Notificar o conflito/falha no chat e ecoar',
       'Ação do catálogo §8.3: alerta deduplicado no chat da tarefa vinculado ao evento e eco estruturado.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'chat_notify'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'info', 'message', 'gf13_catalogo:chat_notify'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'chat_notify');
--> statement-breakpoint

-- (b) Padrões — 1 por evento, match exato pelo code canônico (targets dos emissores GF8/GF12).
INSERT INTO `motor_patterns` (`event_id`, `pattern`, `match_type`, `match_target`, `active`)
SELECT e.id, p.pattern, p.match_type, p.match_target, 1
FROM `motor_events` e
INNER JOIN (
  SELECT 'feature_sync_conflict' AS event_code, 'feature_sync_conflict' AS pattern, 'exact' AS match_type, 'code' AS match_target
  UNION ALL SELECT 'feature_deploy_failed_code', 'feature_deploy_failed_code', 'exact', 'code'
  UNION ALL SELECT 'feature_deploy_failed_infra', 'feature_deploy_failed_infra', 'exact', 'code'
  UNION ALL SELECT 'feature_fix_exhausted', 'feature_fix_exhausted', 'exact', 'code'
) p ON p.event_code = e.code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_patterns` existing
  WHERE existing.event_id = e.id
    AND existing.pattern = p.pattern
    AND existing.match_type = p.match_type
    AND existing.match_target = p.match_target
);
--> statement-breakpoint

-- (e) Reações — exatamente a ordem do §8.3 (occurrences 1/2/3). `params_json.flag` documenta a
-- flag que governa cada evento na execução (gate do wiring, subtarefas seguintes da GF13):
-- MOTOR_FEATURES_AUTOFIX_ENABLED para sync_conflict/deploy_failed_code; MOTOR_FEATURES_ENABLED
-- para deploy_failed_infra/fix_exhausted. Com as flags desligadas (default desta seed), zero efeito.
INSERT INTO `motor_reactions` (`event_id`, `occurrence`, `action_id`, `params_json`, `active`)
SELECT e.id, r.occurrence, a.id, r.params_json, 1
FROM (
  SELECT 'feature_sync_conflict' AS event_code, 1 AS occurrence, 'feature_create_fix_task' AS action_code,
         JSON_OBJECT('policy', 'autofix_create_task', 'flag', 'MOTOR_FEATURES_AUTOFIX_ENABLED') AS params_json
  UNION ALL SELECT 'feature_sync_conflict', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert', 'flag', 'MOTOR_FEATURES_AUTOFIX_ENABLED')
  UNION ALL SELECT 'feature_deploy_failed_code', 1, 'feature_revoke_authorization', JSON_OBJECT('policy', 'revoke_deploy_autorizado', 'flag', 'MOTOR_FEATURES_AUTOFIX_ENABLED')
  UNION ALL SELECT 'feature_deploy_failed_code', 2, 'feature_create_fix_task', JSON_OBJECT('policy', 'create_deployfix_task', 'flag', 'MOTOR_FEATURES_AUTOFIX_ENABLED')
  UNION ALL SELECT 'feature_deploy_failed_code', 3, 'chat_notify', JSON_OBJECT('policy', 'human_alert', 'flag', 'MOTOR_FEATURES_AUTOFIX_ENABLED')
  UNION ALL SELECT 'feature_deploy_failed_infra', 1, 'feature_revoke_authorization', JSON_OBJECT('policy', 'revoke_deploy_autorizado', 'flag', 'MOTOR_FEATURES_ENABLED')
  UNION ALL SELECT 'feature_deploy_failed_infra', 2, 'feature_block', JSON_OBJECT('policy', 'block_feature', 'flag', 'MOTOR_FEATURES_ENABLED')
  UNION ALL SELECT 'feature_deploy_failed_infra', 3, 'chat_notify', JSON_OBJECT('policy', 'human_alert', 'flag', 'MOTOR_FEATURES_ENABLED')
  UNION ALL SELECT 'feature_fix_exhausted', 1, 'feature_block', JSON_OBJECT('policy', 'block_feature_human_decision', 'flag', 'MOTOR_FEATURES_ENABLED')
  UNION ALL SELECT 'feature_fix_exhausted', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert', 'flag', 'MOTOR_FEATURES_ENABLED')
) r
INNER JOIN `motor_events` e ON e.code = r.event_code
INNER JOIN `motor_actions` a ON a.code = r.action_code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_reactions` existing
  WHERE existing.event_id = e.id AND existing.occurrence = r.occurrence
);
--> statement-breakpoint

-- (f) Flags de governança — INSERT IGNORE (UNIQUE em `chave`): nunca sobrescreve valor existente.
-- Default desligado ('0'): com elas ausentes ou '0', nada do §8.3 acontece (parser do motor trata
-- '0'/ausência como false).
INSERT IGNORE INTO `motor_configuracoes` (`chave`, `tipo`, `valor`, `valor_padrao`, `regra_validacao`, `descricao`) VALUES
('MOTOR_FEATURES_ENABLED', 'boolean', '0', '0', 'booleano',
 'Liga o fluxo de funcionalidades/deploy por bloco do Motor (GF13 §8.3). Desligada (default), nenhum evento/reação do catálogo de features tem efeito e os caminhos legados seguem byte a byte.'),
('MOTOR_FEATURES_AUTOFIX_ENABLED', 'boolean', '0', '0', 'booleano',
 'Liga o autofix de conflitos da funcionalidade (GF14 §8.1; reações feature_sync_conflict e feature_deploy_failed_code do catálogo §8.3). Desligada (default), conflito e falha de código seguem apenas alerta/bloqueio, sem tarefa automática.');
