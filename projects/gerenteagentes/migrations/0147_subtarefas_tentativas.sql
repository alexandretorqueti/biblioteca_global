-- Migration: CONTADOR CUMULATIVO DE TENTATIVAS por subtarefa (tarefa recuperacao-de-tarefa, subtarefa 1).

-- POR QUE

--   O motor só conhece o número de tentativas DENTRO de uma execução
--   (`WorkerLauncher` conta `result.attempts` e a mensagem da fila carrega
--   `attempt`). Quando a subtarefa é bloqueada por exaustão de modelos e depois
--   desbloqueada/retomada, o acumulado entre execuções se perde: nem o
--   `block_excerpt` do bloqueio nem o detalhe da tarefa (Mapa de agentes) têm
--   como mostrar "esta subtarefa já foi executada N vezes". A recuperação
--   automática de bloqueios por exaustão precisa desse total para decidir e
--   para o operador entender o histórico.

-- O QUE MUDA (puramente aditivo; DEFAULT 0 para linhas existentes)

--   `subtarefas.tentativas` int unsigned NOT NULL DEFAULT 0 — total acumulado
--   de execuções (claims pending->running) da subtarefa, incrementado por +1 na
--   MESMA transação do UPDATE de claim (`DevelopmentExecutionRepository`,
--   reserveNextSubtask e reserveNextSubtaskInTransaction). Subtarefas
--   pré-existentes ficam com 0 (o contador passa a valer das execuções
--   seguintes; nada é recalculado, nenhuma linha é convertida ou apagada).
--> statement-breakpoint

ALTER TABLE `subtarefas`
  ADD COLUMN `tentativas` int unsigned NOT NULL DEFAULT 0 AFTER `duracao_segundos`;
--> statement-breakpoint

-- ROLLBACK documentado:
-- ALTER TABLE `subtarefas` DROP COLUMN `tentativas`;
