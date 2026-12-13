-- AUDITORIA-CATALOGO-EVENTOS-REACOES (task-p2-1279, subtarefa 2152): D4b + D6 + D7.
-- Padrão aditivo/idempotente das migrations 0106/0117/0130/0131: INSERT ... SELECT ... WHERE NOT EXISTS,
-- sem DDL. Flags novas nascem desligadas ('0') — zero mudança de comportamento até o rollout.
--
-- Decisões registradas (docs/AUDITORIA-CATALOGO-EVENTOS-REACOES.md §10):
--  * D6: os quatro alertas de setup gravados direto por insertDeduplicatedChatMessage
--    (SetupGateRecovery ×2, SetupBlockedVisibility, SetupCompletionConsumer) ganham código de
--    evento próprio: E70_SETUP_GATE_RECOVERED (re-disparo automático da missão de setup),
--    E71_SETUP_BLOCKED (retenção/estagnação — humano deve agir) e E72_SETUP_RECONCILED
--    (conclusão reconciliada pelo fluxo de desenvolvimento). Os pontos em código viram
--    FALLBACK: com a flag do ponto ligada e a ação terminal executada com sucesso o catálogo
--    assume o alerta; qualquer outro desfecho (flag off, handler ausente, primitiva falhou,
--    não-terminal) roda o INSERT legado exatamente como antes.
--  * D7: os pontos de notificação final restantes (ResumeTerminalGuard, VerificationRouting,
--    environment_lost_reset, alerta intra-TX do failBlockBatchAtomically e o alerta-only da
--    GF8 em feature-sync-alert) permanecem fallback DELIBERADO — nenhum tem código de evento
--    próprio que cubra o caso sem colidir semântica (detalhes e critérios na §10 do doc);
--    esta migration não cria eventos novos para eles de propósito.
--  * Ação terminal própria `A_SETUP_ALERT_CHAT` [chat_notify, log] em vez de apontar as
--    reações para a ação legada `chat_notify` (is_terminal=0): não-terminal nunca dispensa o
--    legado e a flag ligada produziria chat duplicado… amortecido pelo dedup por marcador,
--    sim, mas com o efeito colateral inaceitável de o "sucesso" do alerta continuar dependendo
--    do caminho direto (política meia-governada — exatamente o estado que a §4 desta auditoria
--    denunciou). Com um wrapper terminal, a política (quem é notificado, com que recorrência)
--    passa a viver na tabela e o legado só age quando o catálogo NÃO assumiu.
--  * on_partial_failure='mark_dirty' (mesma correção de rota da 0131, não o 'continue' de
--    2150): falha de primitiva devolve success=false → chamador roda o legado. Como
--    chat_notify e o INSERT legado compartilham a MESMA função de dedup por marcador,
--    reexecutar nunca duplica alerta — idempotência vem do marker, não da sorte.
--  * Reações 1→A_SETUP_ALERT_CHAT e 2→A_SETUP_ALERT_CHAT: o EventClassifier repete a última
--    reação casada para ocorrências maiores (fallback verificado em EventClassifier.ts), e os
--    alertas de setup são janela/attempt-marcados por construção — cada janela é um alerta
--    novo, e o operador pode trocar a occ-2 por outra política (ex.: escalar para bloqueio)
--    via CatalogAdminService sem deploy.
--  * Prioridades 13/14/15: livres no banco real (SELECT sobre motor_events.priority — valem
--    10,11,12,16,17,20,21,...) e depois de E01 (p10, contains/message em inglês) que nunca
--    casa com as mensagens PT-BR determinísticas emitidas pelos pontos (evidência crua fica
--    só em metadata, que o classifier NÃO lê). Antes de todo pattern `contains` concorrente
--    (E02 p20, E58 p24, E59 p25, E60 p61) → roteamento determinístico, mesma regra de §8/§9.
--  * Scope 'projeto': os três eventos descrevem estado do setup de um projeto (o alerta pode
--    cair no chat da tarefa retida OU no da missão de setup, conforme o ponto) — a ocorrência
--    escopa por (event, task, subtask=NULL, generation=1), então cada tarefa afetada conta a
--    própria série, coerente com a deduplicação por marcador/janela do caminho legado.
--
-- Rollback (down) — remove somente o que esta seed adiciona (ordem respeita FKs):
--   DELETE r FROM motor_reactions r JOIN motor_events e ON e.id=r.event_id WHERE e.code IN ('E70_SETUP_GATE_RECOVERED','E71_SETUP_BLOCKED','E72_SETUP_RECONCILED');
--   DELETE p FROM motor_patterns p JOIN motor_events e ON e.id=p.event_id WHERE e.code IN ('E70_SETUP_GATE_RECOVERED','E71_SETUP_BLOCKED','E72_SETUP_RECONCILED');
--   DELETE FROM motor_events WHERE code IN ('E70_SETUP_GATE_RECOVERED','E71_SETUP_BLOCKED','E72_SETUP_RECONCILED');
--   DELETE FROM motor_actions WHERE code = 'A_SETUP_ALERT_CHAT';
--   DELETE FROM motor_configuracoes WHERE chave IN ('governed_failure_setup_gate_recovered','governed_failure_setup_gate_blocked','governed_failure_setup_stagnation','governed_failure_setup_reconciled');
SET NAMES utf8mb4;
--> statement-breakpoint

-- 1) Eventos novos (regra §7: a partir de E70; 0130 usou E62–E67, 0131 usou E68–E69).
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E70_SETUP_GATE_RECOVERED', 'Gate de setup recuperado — missão de setup re-disparada pelo motor (D6)', 'estado', 'projeto', 13, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E70_SETUP_GATE_RECOVERED');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E71_SETUP_BLOCKED', 'Setup retido/estagnado — intervenção humana necessária (D6)', 'erro', 'projeto', 14, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E71_SETUP_BLOCKED');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'E72_SETUP_RECONCILED', 'Conclusão do setup reconciliada pelo fluxo de desenvolvimento (D6)', 'estado', 'projeto', 15, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'E72_SETUP_RECONCILED');
--> statement-breakpoint

-- 2) Padrões exact/code com os códigos canônicos emitidos pelo código (formato 0075/0106/0130/0131).
INSERT INTO `motor_patterns` (`event_id`, `pattern`, `match_type`, `match_target`, `active`)
SELECT e.id, p.pattern, 'exact', 'code', 1
FROM `motor_events` e
INNER JOIN (
  SELECT 'E70_SETUP_GATE_RECOVERED' AS event_code, 'SETUP_GATE_RECOVERED' AS pattern
  UNION ALL SELECT 'E71_SETUP_BLOCKED', 'SETUP_BLOCKED'
  UNION ALL SELECT 'E72_SETUP_RECONCILED', 'SETUP_RECONCILED'
) p ON p.event_code = e.code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_patterns` existing
  WHERE existing.event_id = e.id
    AND existing.pattern = p.pattern
    AND existing.match_type = 'exact'
    AND existing.match_target = 'code'
);
--> statement-breakpoint

-- 3) Ação terminal própria — composta só por primitivas REAIS já registradas
--    (`chat_notify` resolve pool via contexto — o mesmo canal injetado pelas
--    primitivas da D2/2151 — e dedupa pelo MESMO marcador do caminho legado; `log`
--    é a trilha operacional). Nenhuma primitiva nova: chat_notify cobre o efeito
--    "notificar humano" sem segunda implementação do alerta (regra D7).
INSERT INTO `motor_actions`
  (`code`, `name`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'A_SETUP_ALERT_CHAT',
       'Notificar humano no chat da tarefa de setup (dedup por marcador) e registrar trilha (D6)',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'chat_notify'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'Alerta de setup roteado pelo catálogo (D6) — chat da tarefa notificado com dedup por marcador'))
       ),
       'mark_dirty', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'A_SETUP_ALERT_CHAT');
--> statement-breakpoint

-- 4) Reações (escopo de ocorrência: event × task × subtask × generation — B13).
--    occurrence > 2 repete a última reação casada (fallback do classifier), e os
--    marcadores de setup são únicos por janela/tentativa — recorrência de alerta
--    continua controlada pelo marcador, não pela sorte.
INSERT INTO `motor_reactions` (`event_id`, `occurrence`, `action_id`, `params_json`, `active`)
SELECT e.id, r.occurrence, a.id, r.params_json, 1
FROM (
  SELECT 'E70_SETUP_GATE_RECOVERED' AS event_code, 1 AS occurrence, 'A_SETUP_ALERT_CHAT' AS action_code,
         JSON_OBJECT('policy', 'notify_setup_task_chat') AS params_json
  UNION ALL SELECT 'E70_SETUP_GATE_RECOVERED', 2, 'A_SETUP_ALERT_CHAT', JSON_OBJECT('policy', 'notify_setup_task_chat')
  UNION ALL SELECT 'E71_SETUP_BLOCKED', 1, 'A_SETUP_ALERT_CHAT', JSON_OBJECT('policy', 'notify_setup_task_chat')
  UNION ALL SELECT 'E71_SETUP_BLOCKED', 2, 'A_SETUP_ALERT_CHAT', JSON_OBJECT('policy', 'human_alert')
  UNION ALL SELECT 'E72_SETUP_RECONCILED', 1, 'A_SETUP_ALERT_CHAT', JSON_OBJECT('policy', 'notify_setup_task_chat')
  UNION ALL SELECT 'E72_SETUP_RECONCILED', 2, 'A_SETUP_ALERT_CHAT', JSON_OBJECT('policy', 'notify_setup_task_chat')
) r
INNER JOIN `motor_events` e ON e.code = r.event_code
INNER JOIN `motor_actions` a ON a.code = r.action_code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_reactions` existing
  WHERE existing.event_id = e.id AND existing.occurrence = r.occurrence
);
--> statement-breakpoint

-- 5) Flags de rollout — INSERT IGNORE, default desligado. Com elas ausentes/'0', os pontos
--    novos passam direto pelo caminho legado (paridade byte a byte com o estado anterior).
INSERT IGNORE INTO `motor_configuracoes` (`chave`, `tipo`, `valor`, `valor_padrao`, `regra_validacao`, `descricao`) VALUES
('governed_failure_setup_gate_recovered', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo do aviso de re-disparo automático da missão de setup (D6, E70). Desligada (default), apenas o insertDeduplicatedChatMessage do SetupGateRecovery grava o aviso.'),
('governed_failure_setup_gate_blocked', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo do alerta único por janela de setup retido (D6, E71). Desligada (default), apenas o caminho direto do SetupGateRecovery grava o alerta.'),
('governed_failure_setup_stagnation', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo do alerta de estagnação de setup (D6, E71). Desligada (default), apenas o caminho direto do SetupBlockedVisibility grava o alerta.'),
('governed_failure_setup_reconciled', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo do alerta de reconciliação de conclusão do setup (D6, E72/E71). Desligada (default), apenas o caminho direto do SetupCompletionConsumer grava o alerta.');
