-- Coluna tarefas.origem_projeto_id (roteador do plano macro, tarefa do Motor
-- roteador-macro-executor-projeto-20261215, subtarefa 1; incidente NicaPetShop
-- 2026-12-16 02:04-02:38 UTC, geracoes_projeto #12).
--
-- POR QUE
--   O materializador do plano macro roteava tarefas com executor
--   'biblioteca-global' para o projeto biblioteca-global (projeto de mesmo
--   slug), deixando o projeto de origem (ex.: nicapetshop, projetos_captados
--   id=18) sem nenhuma tarefa visível do seu plano. A origem passa a ser
--   preservada em tarefas.origem_projeto_id (bigint unsigned NULL, FK
--   projetos_captados.id ON DELETE SET NULL): o executor pode ser de outro
--   projeto, mas o plano nunca "desaparece" do projeto que o gerou.
--   external_id macro-<slug>-<n>/setup-<slug> continua sendo a fonte de
--   verdade legada da origem; esta coluna torna o vínculo consultável sem
--   parse de string.
--
-- SEGURANÇA
--   Totalmente aditiva: coluna NULL (todas as linhas existentes = tarefa no
--   próprio projeto de origem), sem backfill, sem mudança de comportamento —
--   apenas o materializador e o dispararMissaoSetup passam a gravá-la.
--   Re-execução idempotente via IF NOT exist em script wrapper; em MySQL puro
--   ADD COLUMN não é idempotente por natureza (mesmo padrão das migrations
--   0112/0128 deste diretório).
--
-- ROLLBACK DOCUMENTADO (não executado):
--   ALTER TABLE `tarefas` DROP FOREIGN KEY `fk_tarefas_origem_projeto`,
--     DROP COLUMN `origem_projeto_id`;

ALTER TABLE `tarefas`
  ADD COLUMN `origem_projeto_id` bigint unsigned NULL AFTER `projeto_id`,
  ADD CONSTRAINT `fk_tarefas_origem_projeto` FOREIGN KEY (`origem_projeto_id`) REFERENCES `projetos_captados` (`id`) ON DELETE SET NULL;
