-- Modo urgente (task-p16 2026-12-12): tarefa que pula análise/subtarefas e
-- executa direto na branch base, segurando a trava única de deploy durante
-- toda a execução (bloqueia merges e deploys normais enquanto ativa).
-- `urgente = 1` no INSERT; a serialização dura vem de motor_deploy_lock
-- (dono `urgente-<external_id>`) — a validação de "uma por vez" é aplicada
-- na camada de criação (gerenteagentes.service.criarTarefa).
ALTER TABLE `tarefas`
  ADD COLUMN `urgente` tinyint(1) NOT NULL DEFAULT 0 AFTER `auto_start`;
