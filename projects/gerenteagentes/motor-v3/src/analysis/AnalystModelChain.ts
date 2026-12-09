import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { TaskSnapshot } from '../coordinator/TaskCoordinator.js'
import { orderChainFromReserved } from '../execution/ProviderCapacity.js'

/**
 * Cria o resolvedor da cadeia ANALYST do projeto (task-p2-1239).
 *
 * A consulta permanece a mesma (tipo='ANALYST', enabled, cooldown excluído
 * pela query, ordem crescente). A reordenação espelha o fix DEV 2554707b:
 * quando o claim de análise reservou um par (provider+modelo) cuja cota foi
 * contada no gate, a cadeia do runner deve COMEÇAR no modelo reservado —
 * `orderChainFromReserved` move o reservado para a cabeça mantendo a ordem
 * relativa dos demais (cascata de fallback em erro/429/cooldown intacta).
 * Sem reserva (`reservedModel` NULL/vazio) ou reserva fora da cadeia →
 * identidade, preservando o comportamento histórico.
 */
export function createAnalystModelChainResolver(
  pool: Pool,
): (task: TaskSnapshot) => Promise<string[]> {
  return async (task) => {
    if (!task.projectSlug) return []
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT selection.model FROM project_model_selection selection
        WHERE selection.project_slug = ? AND selection.tipo = 'ANALYST' AND selection.enabled = 1
          AND NOT EXISTS (
            SELECT 1 FROM motor_model_cooldown cooldown
             WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
               AND cooldown.until > NOW()
          )
        ORDER BY selection.ordem ASC`,
      [task.projectSlug],
    )
    const models = rows.map(row => String(row.model)).filter(Boolean)
    return orderChainFromReserved(models, task.reservedModel ?? null)
  }
}
