-- GF17 (task-p2-1176, subtarefa 2): estado do ambiente de testes por funcionalidade.
-- Aditivo puro sobre `funcionalidades` (0112): 7 colunas novas, todas NULL-able com
-- default NULL — nenhuma coluna existente é alterada (ambiente_teste_url intocado)
-- e nenhuma leitura/escrita nova do motor ainda (provisioning/teardown chegam nas
-- subtarefas seguintes da GF17).
-- Doc canônico: docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §7 e §9 GF17
-- (commit b4696581).
--
-- Escopo SÓ deste arquivo (zero mudança de comportamento no motor):
-- 1) `ambiente_teste_status` varchar(20) NULL — 'subindo' | 'ativo' | 'derrubando' |
--    'erro'; NULL = sem ambiente. varchar (não ENUM): espelha `status`/`sync_state`
--    da tabela e evita MODIFY de ENUM para adicionar estado futuro.
-- 2) `ambiente_teste_porta_api` int NULL — porta da API isolada do compose dedicado.
-- 3) `ambiente_teste_porta_front` int NULL — porta do front dedicado.
-- 4) `ambiente_teste_compose_project` varchar(120) NULL — nome do compose project
--    (`biblioteca-test-<slug>`; 120 = comprimento de `slug`, que compõe o nome).
-- 5) `ambiente_teste_commit` char(40) NULL — SHA do feat/<slug> buildado no ambiente.
-- 6) `ambiente_teste_teardown_apos` timestamp NULL — prazo final do ambiente (§7:
--    carência de N dias quando a funcionalidade vira concluida).
-- 7) `ambiente_teste_updated_at` timestamp NULL — último transition de status do
--    ambiente. `timestamp NULL` explícito (mesmo padrão de `autorizado_em` na 0112):
--    sem DEFAULT/onUpdate, não auto-inicializa nem toca em linhas existentes.
--
-- Rollback (down):
--   ALTER TABLE `funcionalidades`
--     DROP COLUMN `ambiente_teste_status`,
--     DROP COLUMN `ambiente_teste_porta_api`,
--     DROP COLUMN `ambiente_teste_porta_front`,
--     DROP COLUMN `ambiente_teste_compose_project`,
--     DROP COLUMN `ambiente_teste_commit`,
--     DROP COLUMN `ambiente_teste_teardown_apos`,
--     DROP COLUMN `ambiente_teste_updated_at`;
-- (Seguro: nenhuma FK/índice/generated column referencia as colunas novas; o down
--  restaura exatamente o estado da 0112.)
ALTER TABLE `funcionalidades`
  ADD COLUMN `ambiente_teste_status` varchar(20) NULL AFTER `ambiente_teste_url`,
  ADD COLUMN `ambiente_teste_porta_api` int NULL AFTER `ambiente_teste_status`,
  ADD COLUMN `ambiente_teste_porta_front` int NULL AFTER `ambiente_teste_porta_api`,
  ADD COLUMN `ambiente_teste_compose_project` varchar(120) NULL AFTER `ambiente_teste_porta_front`,
  ADD COLUMN `ambiente_teste_commit` char(40) NULL AFTER `ambiente_teste_compose_project`,
  ADD COLUMN `ambiente_teste_teardown_apos` timestamp NULL AFTER `ambiente_teste_commit`,
  ADD COLUMN `ambiente_teste_updated_at` timestamp NULL AFTER `ambiente_teste_teardown_apos`;
