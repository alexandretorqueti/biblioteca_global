-- T9 (task-p2-1214, subtarefa 1): seed do catálogo de governança da revisão — eventos/reações do §6 + flags por ponto.
-- Doc canônica: projects/gerenteagentes/docs/REVISAO-ANALISTA-SUBTAREFAS.md §6 (e §2 D1/D2/D3).
--
-- Padrão aditivo/idempotente da 0106/0117: INSERT ... SELECT ... WHERE NOT EXISTS e INSERT IGNORE.
-- Seed PURO: nenhum DDL, nenhuma tabela estrutural alterada. As flags novas nascem desligadas
-- ('0'), então o catálogo fica inerte — zero mudança de comportamento até o wiring (subtarefas
-- seguintes da T9: flagResolver por ponto + emissão nos gatilhos).
--
-- Decisões registradas:
-- 1) NUMERAÇÃO: a análise reservou "0119", mas `0119_motor_subtask_reviews.sql` (T1,
--    task-p2-1206, commit fddf62e6) já foi publicado na base. Esta migration ocupa o próximo
--    número livre (0120) — mesmo precedente da 0117 (0116 reservado e já publicado).
--    Registrada em `migrations/meta/_journal.json` (idx 120, tag exata, `when` monotônico após
--    0119) — exigência do gate de integridade do journal (MigrationJournalIntegrity); sem o
--    registro a migration fica órfã e o drizzle check do projeto reprova.
-- 2) CATEGORY: o enum `motor_events.category` é ('erro','verificacao','conclusao','estado',
--    'humano','infra') e NÃO possui 'review'; estendê-lo exigiria DDL, proibido pelos critérios
--    desta subtarefa. Os eventos §6 usam category 'verificacao' (a revisão verifica a entrega da
--    subtarefa). `category` é metadata do catálogo — a classificação é feita pelo padrão
--    exact/code (decision análoga à 2 da 0117, que tratou o `scope`).
-- 3) PRIORIDADES: sequenciais livres após as da 0106/0117 (que terminam em 65):
--    66, 67, 68, 69, 71, 72 na ordem da tabela do §6. O número 70 foi pulado porque está OCUPADO
--    pelo evento inicial E07_WORKSPACE_INVALID (verificado no catálogo vigente da base real do
--    motor, projeto_640, em 07/12/2026; a reserva "66–71" da análise não considerava o seed
--    inicial 70–99). Nenhuma colisão com o catálogo vigente (padrão da decisão 3 da 0117).
-- 4) REUSO: a reação 2 de `review_low_confidence` usa a ação EXISTENTE `chat_notify` (criada pela
--    0117), resolvida via join pelo code — nenhuma linha nova de chat_notify é criada aqui. As
--    primitivas `chat_notify` e `log` já existem em `motor_primitives` e NÃO são reinseridas; este
--    seed descreve apenas as 4 primitivas novas do §6 (session_send, session_create, audit_log,
--    feed_event). `session_send`/`session_create` são linhas descritivas (a tabela é referência;
--    registro real em código vem com o wiring), correspondem às operações de sessão da Console API
--    usadas pelo §6 (correctiveContext na mesma sessão / próxima sessão da cadeia de modelos).
-- 5) ECO E NÃO-TERMINALIDADE: toda ação nova compõe a primitiva canônica + eco estruturado via
--    primitiva `log` vigente (message `review_catalogo:<code>`, padrão da 0117; nível 'warn' para
--    corretivas — return_to_dev/second_opinion/fail_open — e 'info' para notificação/auditoria —
--    divergence/audit_log/calibration_record). Todas `on_partial_failure='continue'` e
--    `is_terminal=0`: NENHUMA ação do §6 bloqueia — bloqueio continua pertencendo exclusivamente
--    ao caminho `worker_exhausted` existente (D1); chain_exhausted é fail-open, subtarefa segue (D2).
-- 6) FLAGS em `motor_configuracoes` via INSERT IGNORE (chave é UNIQUE): valores já existentes
--    nunca são sobrescritos. ATENÇÃO à distinção: `MOTOR_REVIEW_ENABLED` é a flag DOS PONTOS do
--    catálogo §6 (divergent_opinions e chain_exhausted) e NÃO se confunde com
--    `MOTOR_SUBTASK_REVIEW_ENABLED` — gate global da execução da revisão (D3, responsabilidade da
--    T8, NÃO é inserida por esta migration).
--
-- Rollback (down) — remove só o que esta seed adiciona (ordem respeita as FKs):
--   DELETE r FROM `motor_reactions` r JOIN `motor_events` e ON e.id = r.event_id
--     WHERE e.code IN ('review_verdict_rejected','review_low_confidence','review_citation_mismatch',
--                      'review_divergent_opinions','review_chain_exhausted','review_outcome_regressed');
--   DELETE p FROM `motor_patterns` p JOIN `motor_events` e ON e.id = p.event_id
--     WHERE e.code IN ('review_verdict_rejected','review_low_confidence','review_citation_mismatch',
--                      'review_divergent_opinions','review_chain_exhausted','review_outcome_regressed');
--   DELETE FROM `motor_events` WHERE `code` IN ('review_verdict_rejected','review_low_confidence',
--     'review_citation_mismatch','review_divergent_opinions','review_chain_exhausted','review_outcome_regressed');
--   DELETE FROM `motor_actions` WHERE `code` IN ('review_return_to_dev','review_second_opinion',
--     'chat_notify_divergence','audit_log','review_fail_open','calibration_record');
--   DELETE FROM `motor_primitives` WHERE `code` IN ('session_send','session_create','audit_log','feed_event');
--   DELETE FROM `motor_configuracoes` WHERE `chave` IN ('MOTOR_REVIEW_REJECTION_ENABLED',
--     'MOTOR_REVIEW_SECOND_OPINION_ENABLED','MOTOR_REVIEW_ENABLED','MOTOR_REVIEW_OUTCOMES_ENABLED');
-- (Seguro: reações/padrões novos apontam apenas para eventos/ações criados pela própria seed — a
--  exceção é a reação que referencia a ação `chat_notify` da 0117, que o rollback NÃO apaga;
--  nenhum outro registro do catálogo referencia estas linhas.)
SET NAMES utf8mb4;
--> statement-breakpoint

-- (a) Eventos §6 — códigos canônicos exatamente como o wiring da T9 os emitirá.
-- category 'verificacao' (ver decisão 2); scope 'subtarefa' (a revisão incide sobre a subtarefa);
-- priorities 66,67,68,69,71,72 na ordem da tabela do §6 (ver decisão 3).
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'review_verdict_rejected', 'Revisão do analista reprovou a entrega da subtarefa (veredito rejected)', 'verificacao', 'subtarefa', 66, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'review_verdict_rejected');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'review_low_confidence', 'Revisão concluiu com confiança declarada abaixo do limiar', 'verificacao', 'subtarefa', 67, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'review_low_confidence');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'review_citation_mismatch', 'Revisão detectou citações de arquivos inexistentes (fantasma) no relatório', 'verificacao', 'subtarefa', 68, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'review_citation_mismatch');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'review_divergent_opinions', 'Primeira opinião e segunda opinião divergem no veredito', 'verificacao', 'subtarefa', 69, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'review_divergent_opinions');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'review_chain_exhausted', 'Cadeia de modelos da revisão esgotada sem veredito (fail-open, D2)', 'verificacao', 'subtarefa', 71, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'review_chain_exhausted');
--> statement-breakpoint
INSERT INTO `motor_events` (`code`, `name`, `category`, `scope`, `priority`, `active`)
SELECT 'review_outcome_regressed', 'Regressão de outcome pós-merge de subtarefa revisada (V7)', 'verificacao', 'subtarefa', 72, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_events` WHERE `code` = 'review_outcome_regressed');
--> statement-breakpoint

-- (c) Primitivas descritivas novas do §6 — a tabela é referência de catálogo; o registro real em
-- código vem com o wiring. `chat_notify` e `log` já existem (0117/seed inicial) e NÃO são
-- reinseridas aqui.
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'session_send', 'Enviar mensagem corretiva numa sessão existente', 'session',
       'Continua a MESMA sessão do dev com correctiveContext da reprovação (§6 review_return_to_dev; texto "corrija ou justifique" da T7).'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'session_send');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'session_create', 'Criar sessão nova (próximo modelo da cadeia)', 'session',
       'Abre sessão de 2ª opinião com o próximo modelo disponível da cadeia ANALYST (§6 review_second_opinion; teto 2, V6).'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'session_create');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'audit_log', 'Registrar trilha auditável do evento de revisão', 'db',
       'Persiste registro auditável (motivo, vereditos, citações) para os pontos do §6 que exigem evidência sem alerta humano obrigatório.'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'audit_log');
--> statement-breakpoint
INSERT INTO `motor_primitives` (`code`, `name`, `domain`, `description`)
SELECT 'feed_event', 'Publicar evento no feed operacional da tarefa', 'db',
       'Emite item no feed da tarefa (visibilidade do fail-open sem bloqueio; §6 review_chain_exhausted, D2).'
WHERE NOT EXISTS (SELECT 1 FROM `motor_primitives` WHERE `code` = 'feed_event');
--> statement-breakpoint

-- (d) Ações compostas — primitivas do §6 + eco estruturado via primitiva `log` vigente
-- (message `review_catalogo:<code>`, nível conforme decisão 5). Todas não-terminais e
-- 'continue': nenhuma ação do §6 bloqueia (D1 — bloqueio pertence só ao worker_exhausted).
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'review_return_to_dev',
       'Devolver a subtarefa ao dev com contexto corretivo na mesma sessão e ecoar',
       'Ação do catálogo §6: veredito reprovado → correctiveContext na MESMA sessão do dev (session_send) + alerta no chat + trilha de auditoria; a subtarefa não é bloqueada (D1).',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'session_send'),
         JSON_OBJECT('primitive', 'chat_notify'),
         JSON_OBJECT('primitive', 'audit_log'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'review_catalogo:review_return_to_dev'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'review_return_to_dev');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'review_second_opinion',
       'Provocar segunda opinião com o próximo modelo da cadeia e ecoar',
       'Ação do catálogo §6: caso fraco (baixa confiança ou citações fantasma) → nova sessão com o próximo modelo da cadeia (session_create) + trilha de auditoria; citações fantasma vão no prompt da 2ª opinião.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'session_create'),
         JSON_OBJECT('primitive', 'audit_log'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'review_catalogo:review_second_opinion'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'review_second_opinion');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'chat_notify_divergence',
       'Notificar a divergência de opiniões no chat (mostra os dois lados) e ecoar',
       'Ação do catálogo §6: opiniões divergentes → alerta no chat apresentando os DOIS lados da divergência para decisão humana + eco estruturado.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'chat_notify'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'info', 'message', 'review_catalogo:chat_notify_divergence'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'chat_notify_divergence');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'audit_log',
       'Registrar auditoria do evento de revisão e ecoar',
       'Ação do catálogo §6: grava trilha auditável do evento (ex.: citações fantasma, desempate divergente) sem alerta obrigatório + eco estruturado.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'audit_log'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'info', 'message', 'review_catalogo:audit_log'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'audit_log');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'review_fail_open',
       'Fail-open da cadeia esgotada: auditoria, aviso e feed — subtarefa segue (D2) e ecoar',
       'Ação do catálogo §6: cadeia de modelos da revisão esgotada → audit_log + chat_notify + feed_event; a subtarefa CONTINUA sem bloqueio (D2; bloqueio é só worker_exhausted, D1).',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'audit_log'),
         JSON_OBJECT('primitive', 'chat_notify'),
         JSON_OBJECT('primitive', 'feed_event'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'warn', 'message', 'review_catalogo:review_fail_open'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'review_fail_open');
--> statement-breakpoint
INSERT INTO `motor_actions`
  (`code`, `name`, `description`, `primitives_json`, `on_partial_failure`, `is_terminal`, `active`)
SELECT 'calibration_record',
       'Registrar outcome pós-merge para calibração (v1 sem ação corretiva) e ecoar',
       'Ação do catálogo §6: outcome regridido (V7) → grava outcome auditável via audit_log + eco. A persistência estruturada em motor_subtask_reviews é da T10 (ReviewOutcomeReconciler); v1 NÃO tem ação corretiva automática.',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'audit_log'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'info', 'message', 'review_catalogo:calibration_record'))
       ),
       'continue', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM `motor_actions` WHERE `code` = 'calibration_record');
--> statement-breakpoint

-- (b) Padrões — 1 por evento, match exato pelo code canônico (targets dos emissores do wiring T9).
INSERT INTO `motor_patterns` (`event_id`, `pattern`, `match_type`, `match_target`, `active`)
SELECT e.id, p.pattern, p.match_type, p.match_target, 1
FROM `motor_events` e
INNER JOIN (
  SELECT 'review_verdict_rejected' AS event_code, 'review_verdict_rejected' AS pattern, 'exact' AS match_type, 'code' AS match_target
  UNION ALL SELECT 'review_low_confidence', 'review_low_confidence', 'exact', 'code'
  UNION ALL SELECT 'review_citation_mismatch', 'review_citation_mismatch', 'exact', 'code'
  UNION ALL SELECT 'review_divergent_opinions', 'review_divergent_opinions', 'exact', 'code'
  UNION ALL SELECT 'review_chain_exhausted', 'review_chain_exhausted', 'exact', 'code'
  UNION ALL SELECT 'review_outcome_regressed', 'review_outcome_regressed', 'exact', 'code'
) p ON p.event_code = e.code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_patterns` existing
  WHERE existing.event_id = e.id
    AND existing.pattern = p.pattern
    AND existing.match_type = p.match_type
    AND existing.match_target = p.match_target
);
--> statement-breakpoint

-- (e) Reações — exatamente a ordem e os occurrences do §6 (1→2). `params_json.flag` é a flag do
-- PONTO que governa a reação (padrão H1–H5, flagResolver — wiring nas subtarefas seguintes da T9).
-- A reação 2 de review_low_confidence REUSA a ação `chat_notify` existente da 0117 (join pelo code,
-- decisão 4). Com as flags desligadas (default desta seed), zero efeito.
INSERT INTO `motor_reactions` (`event_id`, `occurrence`, `action_id`, `params_json`, `active`)
SELECT e.id, r.occurrence, a.id, r.params_json, 1
FROM (
  SELECT 'review_verdict_rejected' AS event_code, 1 AS occurrence, 'review_return_to_dev' AS action_code,
         JSON_OBJECT('policy', 'return_with_corrective_context', 'flag', 'MOTOR_REVIEW_REJECTION_ENABLED') AS params_json
  UNION ALL SELECT 'review_low_confidence', 1, 'review_second_opinion', JSON_OBJECT('policy', 'second_opinion_next_chain_model', 'flag', 'MOTOR_REVIEW_SECOND_OPINION_ENABLED')
  UNION ALL SELECT 'review_low_confidence', 2, 'chat_notify', JSON_OBJECT('policy', 'human_alert', 'flag', 'MOTOR_REVIEW_SECOND_OPINION_ENABLED')
  UNION ALL SELECT 'review_citation_mismatch', 1, 'review_second_opinion', JSON_OBJECT('policy', 'second_opinion_ghost_citations', 'flag', 'MOTOR_REVIEW_SECOND_OPINION_ENABLED')
  UNION ALL SELECT 'review_citation_mismatch', 2, 'audit_log', JSON_OBJECT('policy', 'audit_ghost_citations', 'flag', 'MOTOR_REVIEW_SECOND_OPINION_ENABLED')
  UNION ALL SELECT 'review_divergent_opinions', 1, 'chat_notify_divergence', JSON_OBJECT('policy', 'human_alert_both_sides', 'flag', 'MOTOR_REVIEW_ENABLED')
  UNION ALL SELECT 'review_divergent_opinions', 2, 'audit_log', JSON_OBJECT('policy', 'audit_divergence', 'flag', 'MOTOR_REVIEW_ENABLED')
  UNION ALL SELECT 'review_chain_exhausted', 1, 'review_fail_open', JSON_OBJECT('policy', 'fail_open_subtask_continues', 'flag', 'MOTOR_REVIEW_ENABLED')
  UNION ALL SELECT 'review_outcome_regressed', 1, 'calibration_record', JSON_OBJECT('policy', 'record_outcome_no_autocorrection', 'flag', 'MOTOR_REVIEW_OUTCOMES_ENABLED')
) r
INNER JOIN `motor_events` e ON e.code = r.event_code
INNER JOIN `motor_actions` a ON a.code = r.action_code
WHERE NOT EXISTS (
  SELECT 1 FROM `motor_reactions` existing
  WHERE existing.event_id = e.id AND existing.occurrence = r.occurrence
);
--> statement-breakpoint

-- (f) Flags de governança por ponto (§6) — INSERT IGNORE (UNIQUE em `chave`): nunca sobrescreve
-- valor existente (nenhuma das 4 existe hoje na base; se um rollout já a criou, o valor vigente é
-- preservado). Default desligado ('0'): com elas ausentes ou '0', nada do §6 acontece
-- (`parseFlag` do flagResolver trata '0'/ausência como false).
INSERT IGNORE INTO `motor_configuracoes` (`chave`, `tipo`, `valor`, `valor_padrao`, `regra_validacao`, `descricao`) VALUES
('MOTOR_REVIEW_REJECTION_ENABLED', 'boolean', '0', '0', 'booleano',
 'Liga o ponto de reprovação do catálogo §6 da revisão (evento review_verdict_rejected → ação review_return_to_dev: correctiveContext na mesma sessão do dev). Desligada (default), a reprovação não devolve a subtarefa ao dev e não tem nenhum efeito. Não confunda com MOTOR_SUBTASK_REVIEW_ENABLED (gate global da revisão, T8/D3).'),
('MOTOR_REVIEW_SECOND_OPINION_ENABLED', 'boolean', '0', '0', 'booleano',
 'Liga a segunda opinião do catálogo §6 (eventos review_low_confidence e review_citation_mismatch → ação review_second_opinion com o próximo modelo da cadeia + alerta/auditoria). Desligada (default), casos fracos seguem sem 2ª opinião e sem efeito. Não confunda com MOTOR_SUBTASK_REVIEW_ENABLED (gate global da revisão, T8/D3).'),
('MOTOR_REVIEW_ENABLED', 'boolean', '0', '0', 'booleano',
 'Liga os pontos de desempate do catálogo §6 (eventos review_divergent_opinions → chat_notify_divergence + audit_log; review_chain_exhausted → review_fail_open, subtarefa segue, D2). É a flag DOS PONTOS do catálogo e NÃO se confunde com MOTOR_SUBTASK_REVIEW_ENABLED — gate global da execução da revisão (D3, responsabilidade da T8). Desligada (default), divergência e esgotamento de cadeia não têm efeito.'),
('MOTOR_REVIEW_OUTCOMES_ENABLED', 'boolean', '0', '0', 'booleano',
 'Liga o registro de outcomes do catálogo §6 (evento review_outcome_regressed → ação calibration_record; v1 sem ação corretiva automática — persistência estruturada é da T10). Desligada (default), sinais pós-merge não geram reação do catálogo. Não confunda com MOTOR_SUBTASK_REVIEW_ENABLED (gate global da revisão, T8/D3).');
