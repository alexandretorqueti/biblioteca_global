-- Migration: FLAG POR PROJETO `plan_review_enabled` em `projeto_motor_config` (funcionalidade 9 — revisao-de-plano-analista), tarefa task-p2-1403 (plano-review-5-flag-spec-e2e), subtarefa 2517.
--
-- POR QUE
--   A etapa de revisão de plano (migration 0158 + fluxo draft→revisão→materialização condicionada)
--   só pode entrar em produção com LIGAR/DESLIGAR por projeto SEM redeploy. A flag vive em
--   `projeto_motor_config` (mesma tabela da configuração operacional do Motor — repo_path,
--   deploy_kind, postdeploy_timeout_ms), editável na tela CONFIGURAÇÕES DO MOTOR do projeto
--   (mesmo lugar onde hoje se configuram os campos operacionais; modelos/limites ficam na aba
--   Modelos). DEFAULT 0 = desligado: todo projeto existente continua exatamente no comportamento
--   pré-funcionalidade até o Alexandre ligar a flag projeto a projeto.
--
-- NÚMERO (desvio registrado da especificação)
--   A especificação da subtarefa pedia "migration 0158", mas a numeração foi consolidada no
--   merge base→feat (a base ocupou 0150/0151_postdeploy e, na segunda consolidação — bloqueio
--   5463, 0152–0154 do bloqueio 5452/widen-failure-signature; as irmãs desta funcionalidade foram
--   renumeradas para 0155–0160, sendo `0160_task_plan_reviews_auditoria_diff` a última antes da
--   flag). 0161 é o próximo número livre (journal idx 162). O critério de aceite real —
--   "próximo número livre confirmado na feat" — está satisfeito.
--
-- O QUE ESTA MIGRATION FAZ (puramente aditiva — UMA coluna em tabela EXISTENTE; zero toque em dados)
--   `projeto_motor_config.plan_review_enabled TINYINT(1) NOT NULL DEFAULT 0`:
--   0 = revisor de plano DESLIGADO para o projeto (fluxo pré-funcionalidade: materialização direta
--   das subtarefas do analista em persistAnalysis, nenhuma linha em task_plan_reviews, nenhum
--   evento plan_review_*); 1 = fluxo vigente da feat (draft → sessão MONITOR → parecer →
--   materialização condicionada). A leitura é feita UMA vez por análise (TaskCoordinator /
--   AnalysisSessionRecoveryReconciler) SEM cache em memória — ligar/desligar na tela vale para a
--   próxima análise imediatamente, sem redeploy.
--
-- DECISÕES DE ESQUEMA (precedentes registrados)
--   1) Idempotência by construction: o ALTER só é emitido quando a coluna NÃO existe
--      (information_schema.COLUMNS); reexecutar é no-op (`SELECT 1`). Padrão canônico
--      0028/0065/0083/0144/0159/0158. Statements separados pelo marcador de breakpoint do
--      drizzle-kit (SET/PREPARE/EXECUTE/DEALLOCATE exigem query única sem multipleStatements —
--      padrão 0145/0147/0148); as variáveis de sessão persistem na MESMA conexão da migration.
--   2) TINYINT(1) NOT NULL DEFAULT 0: mesma família booleana da tabela (0020 `obrigatoria`/
--      `ativa` tinyint(1)); NUNCA NULL — "sem informação" não é um estado da flag; projetos sem
--      linha em projeto_motor_config são tratados pelo Motor como DESLIGADOS para efeitos desta
--      funcionalidade? NÃO — leitura ausente (tarefa sem projeto/fixture legado) preserva o fluxo
--      vigente da feat (documentado no gate do TaskCoordinator); a coluna em si é sempre 0/1.
--   3) SEM meta/snapshot próprio: as irmãs 0147–0160 evoluem apenas o `meta/_journal.json`
--      (a pasta meta/snapshots está congelada em 0019 — padrão do branch confirmado em bcab0c58).
--   4) WATERMARK: journal idx 162, when=1798724407000 estritamente acima de todos os entries
--      conhecidos (0160=1798724406000; lição bloqueio 5385 / task-p2-989: when <= watermark faz
--      o drizzle-kit pular a migration em silêncio). NUNCA reusar números existentes.
--   5) Sem coluna espelve global (motor_configuracoes): a revisão é decisão POR PROJETO (decisão
--      fechada com o Alexandre); uma chave global criaria duas fontes de verdade.
--
-- ROLLBACK DOCUMENTADO (down — manual, fora do escopo desta migration)
--   ALTER TABLE `projeto_motor_config` DROP COLUMN `plan_review_enabled`;
--   (após o down, o Motor deve voltar à build anterior à 0161: a leitura da flag falha em coluna
--    inexistente e o gate trata isso como "sem informação" = fluxo vigente da feat — por isso o
--    rollback de schema só faz sentido junto do rollback de código.)

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'projeto_motor_config' AND COLUMN_NAME = 'plan_review_enabled'
);
--> statement-breakpoint
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE `projeto_motor_config` ADD COLUMN `plan_review_enabled` tinyint(1) NOT NULL DEFAULT 0',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
