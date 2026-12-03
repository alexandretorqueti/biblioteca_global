-- GF10 (task-p2-1169): retenção de lote por funcionalidade — novo estado visível
-- `aguardando_bloco` em deploy_requests.status.
-- Doc canônico: docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §5 e §9 GF10.
-- Pedidos COM funcionalidade_id só drenam quando o bloco está completo e
-- autorizado; enquanto não podem entrar no lote, ficam retidos com este status
-- (antes eram deixados em `pending`). Aditivo: VALUES extras no fim do ENUM não
-- reposicionam os existentes — MODIFY preserva todas as linhas (mesmo padrão da 0080).
ALTER TABLE `deploy_requests`
  MODIFY COLUMN `status` ENUM('pending','running','succeeded','failed','cancelled','aguardando_bloco') NOT NULL DEFAULT 'pending';

-- Rollback (down): restaura o ENUM pré-0113 (estado da 0080).
--   ALTER TABLE `deploy_requests`
--     MODIFY COLUMN `status` ENUM('pending','running','succeeded','failed','cancelled') NOT NULL DEFAULT 'pending';
-- Atenção: com STRICT_TRANS_TABLES (sql_mode do servidor), o revert com linhas
-- em `aguardando_bloco` FALHA com ERROR 1265 (data truncated) — validado em
-- sandbox 2026-12-03. Transicione/cancele os pedidos retidos antes de reverter.
