-- Migration: TABELA `task_plan_reviews` — drafts/revisões do plano do analista antes da materialização das subtarefas (funcionalidade 9 — revisao-de-plano-analista), tarefa task-p2-1400 (plano-review-3-draft-materializacao), subtarefa 2484.
--
-- POR QUE / DIVERGÊNCIA DE NUMERAÇÃO REGISTRADA NA ENTREGA (padrão 2472)
--   A descrição da tarefa fixava "migration 0148", mas o checkout de base-desenvolvimento já contém 0147_subtarefas_tentativas, 0148_auto_resume_exaustao_modelos e 0149_tarefas_correcao_origem_e_propagacoes_consistencia, e a própria linhagem da feature trouxe 0155_analyst_plan_review_contract (contrato JSON em prompts_contratos/prompts_contratos_versoes), 0156_analista_revisao_plano (seed do prompt) e 0157_capacity_wait_phase_plan_review (fase plan_review no ENUM capacity_wait_phase). Este arquivo usa portanto o próximo número livre REAL do branch: 0156. NUNCA reusar números existentes. Registrada também no meta/_journal.json como entrada idx 154, tag '0158_task_plan_reviews', com `when`=1798656483000 acima do último registro aplicado em __drizzle_migrations nos dois folders que alimentam o MESMO banco do projeto (projeto migrations: MAX=1798656482000 = tag 0157; motor-v3/drizzle: MAX=1798300375044 = tag 0017_realtime_task_status_state) — classe MigrationWatermarkError / incidente task-p2-989 + bloqueio 5385 (precedente correção 0957cc0f): quando <= watermark o drizzle-kit PULARIA a migration em silêncio.
--
-- O QUE ESTA MIGRATION FAZ (puramente aditiva — um único CREATE TABLE IF NOT EXISTS; zero toque em tabelas existentes além de nada)
--   Cria a tabela de drafts/revisões de plano da etapa nova: hoje persistAnalysis insere subtarefas + plan_coverage e a tarefa vira `ready` na mesma transação; passa a existir um revisor (cadeia MONITOR do projeto) que devolve o plano COMPLETO antes de as subtarefas serem materializadas. Cada análise com plano gera UMA linha aqui, ANTES da revisão:
--   - `plano_do_analista` JSON NOT NULL: snapshot fiel do plano recebido do analista (é este o plano materializado quando o parecer for 'identico'/'skip', ou quando o parecer for inválido/rejeitado — fail-open nunca materializa plano inválido);
--   - `veredito` ENUM('identico','alterado','skip','rejeitado') NULL até o parecer chegar; `plano_revisado` JSON NULL enquanto não há resposta válida; `motivo_rejeicao` NULL (preenchido só no veredito rejeitado);
--   - modelo/provider/sessao_id identificam a execução do REVISOR (par reservado pela cadeia project_model_selection tipo='MONITOR'); justificativas TEXT guarda as observações do revisor;
--   - criado_em/materializado_em/consumido_em marcam o ciclo de vida do draft: gravado → parecer validado+materializado → consumido (não é reaberto).
--   UNIQUE (`tarefa_id`,`analysis_execution_id`) = idempotência exigida pelo contrato: replay/retentativa com o mesmo analysis_execution_id reaproveita o draft existente em vez de duplicar revisão/subtarefas.
--
-- DECISÕES DE ESQUEMA (precedentes registrados)
-- 1) SEM FK física em `tarefa_id`: referência lógica, precedente 0119_motor_subtask_reviews / 0123_review_attempts_budget / 0136_motor_subtask_commits — o registro sobrevive ao ciclo de vida da tarefa e evita acoplamento destrutivo. O índice KEY dedicado cobre a consulta canônica por tarefa. A especificação pede "FK→tarefas"; a decisão registrada aqui mantém a forma LÓGICA documentada nos precedentes acima (mesma linha das tabelas irmãs desta funcionalidade); se uma subtarefa posterior exigir FK física, adiciona-se via ALTER próprio.
-- 2) Statement ÚNICO (CREATE TABLE IF NOT EXISTS): nenhum marcador de breakpoint necessário para DDL único (precedente 0136/0144); a idempotência fica no próprio DDL (`IF NOT EXISTS`), exigida pelo aceite — reexecutar é no-op sem efeito colateral.
-- 3) Colunas de texto grande são JSON/TEXT: `plano_do_analista`/`plano_revisado` guardam o plano completo (contrato analista.revisao_plano tem até 20 subtarefas com escopo/critérios — TEXT bastaria, mas JSON dá validação nativa do MySQL e espelha plan_coverage em tarefas); `justificativas` TEXT livre; `motivo_rejeicao` TEXT NULL.
-- 4) Timestamps DATETIME DEFAULT CURRENT_TIMESTAMP (espelho de tasks.runtime_facts/análise e do padrão created_at das tabelas irmãs): criado_em nunca vem NULL do gravador; materializado_em/consumido_em NULL = etapa ainda não alcançada.
-- 5) `analysis_execution_id` varchar(200): mesmo tipo dos identificadores de execução existentes (task_runtime_facts.analysis_execution_id / analysis_clarification_checkpoints.analysis_execution_id).
--
-- IDEMPOTÊNCIA (critério de aceite: rodar duas vezes = exatamente a mesma tabela, zero efeito colateral)
--   CREATE TABLE IF NOT EXISTS: segunda aplicação é silenciosa no-op — não duplica tabela nem dados; a UNIQUE por (tarefa_id, analysis_execution_id) garante que um segundo INSERT do MESMO par falhe (ER_DUP_ENTRY), fechando o ciclo idempotente no nível de linha. O teste task-plan-reviews-migration-0160-mysql prova ambos os níveis contra MySQL real.
--
-- ROLLBACK DOCUMENTADO (down — executar manualmente apenas se necessário; fora do escopo desta migration)
--   DROP TABLE IF EXISTS `task_plan_reviews`;
--   -- e remover a entrada correspondente em __drizzle_migrations (hash sha256 do SQL);

CREATE TABLE IF NOT EXISTS `task_plan_reviews` (
  `id` bigint unsigned AUTO_INCREMENT NOT NULL,
  `tarefa_id` bigint unsigned NOT NULL,
  `analysis_execution_id` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  `plano_do_analista` json NOT NULL,
  `plano_revisado` json DEFAULT NULL,
  `veredito` enum('identico','alterado','skip','rejeitado') COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `modelo` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `provider` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `sessao_id` varchar(300) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `justificativas` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `motivo_rejeicao` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `criado_em` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `materializado_em` datetime DEFAULT NULL,
  `consumido_em` datetime DEFAULT NULL,
  CONSTRAINT `task_plan_reviews_id` PRIMARY KEY(`id`),
  UNIQUE KEY `uk_task_plan_reviews_tarefa_execucao` (`tarefa_id`, `analysis_execution_id`),
  KEY `idx_task_plan_reviews_tarefa` (`tarefa_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
