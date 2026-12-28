import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { TaskSnapshot } from '../coordinator/TaskCoordinator.js'
import { derivePairProvider, orderChainFromReserved, type ProviderChainPair } from '../execution/ProviderCapacity.js'

/**
 * Consulta da cadeia ANALYST do projeto (task-p2-1239).
 *
 * A seleção continua a mesma (tipo='ANALYST', enabled, cooldown excluído pela
 * query, ordem crescente). Bug B (tarefa fix-analyst-reserva-pre-claim,
 * subtarefa 2): passou a trazer também `selection.provider` — o par
 * (modelo+provider) é a verdade da reserva; o prefixo `org/modelo` só vale
 * como fallback quando o modelo realmente tem barra (ver
 * `resolveChainModelProvider`). Modelos de nome puro (`qwen4-35b-a3b-cpu`) só
 * têm provider na coluna.
 */
const ANALYST_CHAIN_PAIRS_SQL = `SELECT selection.model, selection.provider FROM project_model_selection selection
        WHERE selection.project_slug = ? AND selection.tipo = 'ANALYST' AND selection.enabled = 1
          AND NOT EXISTS (
            SELECT 1 FROM motor_model_cooldown cooldown
             WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
               AND cooldown.until > NOW()
          )
        ORDER BY selection.ordem ASC`

/** Par modelo+provider da cadeia ANALYST (provider pode ser NULL/ausente em fakes legados). */
export interface AnalystChainPair {
  model: string
  provider: string | null
}

/** Normaliza o retorno de `pool.query` (mysql2 devolve `[rows, fields]`; fakes devolvem array puro). */
function rowsOf(result: unknown): Array<RowDataPacket & { model?: unknown; provider?: unknown }> {
  const candidate = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result
  return Array.isArray(candidate) ? candidate as Array<RowDataPacket & { model?: unknown; provider?: unknown }> : []
}

/**
 * Lê a cadeia ANALYST do projeto já em PARES, na ordem configurada.
 * Reaproveita `derivePairProvider` (coluna `provider` > prefixo `org/modelo`)
 * para que modelos de nome puro carreguem o provider da coluna.
 */
export async function loadAnalystChainPairs(
  pool: Pick<Pool, 'query'>,
  projectSlug: string,
): Promise<AnalystChainPair[]> {
  const result = await pool.query<RowDataPacket[]>(ANALYST_CHAIN_PAIRS_SQL, [projectSlug])
  return rowsOf(result)
    .map(row => ({
      model: String(row.model ?? '').trim(),
      provider: derivePairProvider({ model: row.model == null ? null : String(row.model), provider: row.provider == null ? null : String(row.provider) }),
    }))
    .filter(pair => pair.model.length > 0)
}

/**
 * Reordena os PARES para começar no modelo reservado pelo claim (a reserva do
 * fato/claim é sempre o MODELO — `task_runtime_facts.reserved_model`). Delega
 * a `orderChainFromReserved` sobre os nomes (mesma regra do fluxo DEV) e
 * mapeia de volta para os pares, preservando o objeto original quando a ordem
 * não muda. Sem reserva, reserva fora da cadeia ou já na cabeça → identidade.
 */
export function orderChainPairsFromReserved(
  pairs: AnalystChainPair[],
  reservedModel?: string | null,
): AnalystChainPair[] {
  const ordered = orderChainFromReserved(pairs.map(pair => pair.model), reservedModel ?? null)
  if (ordered.length !== pairs.length) return pairs
  if (ordered.every((model, index) => model === pairs[index]?.model)) return pairs
  const byModel = new Map(pairs.map(pair => [pair.model, pair] as const))
  return ordered
    .map(model => byModel.get(model))
    .filter((pair): pair is AnalystChainPair => pair !== undefined)
}

/**
 * Cria o resolvedor da cadeia ANALYST do projeto (task-p2-1239).
 *
 * A reordenação espelha o fix DEV 2554707b: quando o claim de análise reservou
 * um par (provider+modelo) cuja cota foi contada no gate, a cadeia do runner
 * deve COMEÇAR no modelo reservado — `orderChainFromReserved` move o reservado
 * para a cabeça mantendo a ordem relativa dos demais (cascata de fallback em
 * erro/429/cooldown intacta). Sem reserva (`reservedModel` NULL/vazio) ou
 * reserva fora da cadeia → identidade, preservando o comportamento histórico.
 */
export function createAnalystModelChainResolver(
  pool: Pool,
): (task: TaskSnapshot) => Promise<string[]> {
  return async (task) => {
    if (!task.projectSlug) return []
    const pairs = await loadAnalystChainPairs(pool, task.projectSlug)
    return orderChainPairsFromReserved(pairs, task.reservedModel ?? null).map(pair => pair.model)
  }
}

/**
 * Resolvedor de PARES da cadeia ANALYST (Bug B — tarefa
 * fix-analyst-reserva-pre-claim, subtarefa 2). É o mesmo dado do resolvedor de
 * nomes, porém carregando o `provider` da coluna junto: sem isso
 * `isCrossProviderFallback`/`recheckAnalystFallbackCapacity` não enxergam
 * modelos de nome puro (`qwen4-35b-a3b-cpu`) e o re-check cross-provider da
 * task-p2-1381 subtarefa 1 fica inoperante nesses projetos.
 */
export function createAnalystModelChainPairResolver(
  pool: Pool,
): (task: TaskSnapshot) => Promise<AnalystChainPair[]> {
  return async (task) => {
    if (!task.projectSlug) return []
    const pairs = await loadAnalystChainPairs(pool, task.projectSlug)
    return orderChainPairsFromReserved(pairs, task.reservedModel ?? null)
  }
}

export type { ProviderChainPair }
