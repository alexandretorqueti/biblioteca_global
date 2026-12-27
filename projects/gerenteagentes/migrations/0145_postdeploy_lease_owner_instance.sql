-- Migration: DONO DA LEASE pós-deploy por instância de processo (tarefa posdeploy-lease-morte-heartbeat-1, subtarefa 3).

-- POR QUE

--   As leases `postdeploy_monitor` em motor_active_executions só carregam a identidade da execução (`execution_id`). Quando um swap blue/green ou um restart encerra o processo dono, não existe forma determinística de saber que a linha pertence à instÂNCIA ANTERIOR — o resgate depende das janelas de TTL/expiração e da varredura level-triggered, horas depois. A reconciliação de sessões órfãs no boot precisa distinguir "dono vivo" de "dono morto" no PRIMEIRO ciclo, sem esperar TTL.

-- O QUE MUDA (aditivo; NULL para linhas existentes)

--   `owner_instance` varchar(200) NULL em motor_active_executions — identidade da instância de processo que criou/manutenha a lease (formato canônico `${randomUUID()}@${hostname()}`, mesmo padrão do ReviewOutcomeReconciler.instanceId). No boot/swap, toda lease postdeploy_monitor com owner_instance ≠ da instância atual é RESGATADA IMEDIATAMENTE (lane liberada no boot, não horas depois); linhas com owner_instance NULL conservam o comportamento histórico (janela TTL/stale), nunca zumbificadas por inferência.
--> statement-breakpoint

ALTER TABLE `motor_active_executions`
  ADD COLUMN `owner_instance` varchar(200) NULL AFTER `model`;
--> statement-breakpoint

-- ROLLBACK documentado:
-- ALTER TABLE `motor_active_executions` DROP COLUMN `owner_instance`;
