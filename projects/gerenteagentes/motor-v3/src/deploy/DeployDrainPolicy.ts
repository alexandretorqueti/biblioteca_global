/**
 * Políticas de dreno de deploy — dois regimes convivem atrás de flag
 * (doc viva: `docs/DRENO-FILA-INTEGRACAO.md` do projeto).
 *
 * - `motor.deploy.drain.integrationQueue` DESLIGADA (default): dreno
 *   histórico por threshold — `evaluateDeployDrain` governa dispatch/claims e
 *   as execuções DEV em andamento seguram o lote até terminarem.
 * - Flag LIGADA (task-p2-1272): o batch é composto pelo snapshot atual da
 *   base e claims novos ficam segurados APENAS na janela de swap
 *   (`isDeploySwapWindowActive`, motivo `'deploy_swap'`); neste regime
 *   `evaluateDeployDrain` NÃO governa claims — continua servindo às
 *   diagnósticas e ao fallback de lock stale.
 *
 * Erro de leitura em qualquer ponto = flag desligada (fail-safe legado).
 * `evaluateBlockDrain`: tarefa segurada pelo próprio dreno ou bloqueada
 * aguardando humano nunca é bloqueio do dreno (incidentes b3535, 1181).
 */
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { DEPLOY_SWAP_LEASE_KEY } from './BatchIntegrationWindow.js'

export interface DeployDrainDecision {
  active: boolean
  thresholdMinutes: number
  oldestPendingAgeMinutes: number | null
  oldestRequestId: number | null
}

interface ConfigRow extends RowDataPacket { valor: number | string | null }
interface PendingRow extends RowDataPacket {
  id: number
  age_minutes: number | string | null
}

/**
 * Avalia o dreno LEGADO (por threshold) contra a mesma definição de pedido
 * elegível usada pelo despacho. O threshold pode ser fornecido pelo chamador
 * quando a linha de configuração já foi bloqueada na transação do claim.
 * Com `motor.deploy.drain.integrationQueue` ativa, este resultado NÃO pausa
 * claims (ver cabeçalho do módulo e `isDeploySwapWindowActive`).
 */
export async function evaluateDeployDrain(
  database: Pool | PoolConnection,
  lockedThresholdMinutes?: number,
): Promise<DeployDrainDecision> {
  let thresholdMinutes = lockedThresholdMinutes
  if (thresholdMinutes === undefined) {
    const [configRows] = await database.query<ConfigRow[]>(
      `SELECT CAST(JSON_UNQUOTE(valor) AS UNSIGNED) AS valor
         FROM motor_configuracoes
        WHERE chave = 'deploy_drain_threshold_minutes'
        LIMIT 1`,
    )
    thresholdMinutes = Math.max(0, Number(configRows[0]?.valor ?? 0))
  }

  const [pendingRows] = await database.query<PendingRow[]>(
    `SELECT dr.id,
            TIMESTAMPDIFF(MINUTE, dr.requested_at, NOW()) AS age_minutes
       FROM deploy_requests dr
      WHERE dr.status = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM bloqueios b
           WHERE b.tarefa_id = dr.tarefa_id AND b.resolved_at IS NULL
        )
      ORDER BY dr.requested_at ASC, dr.id ASC
      LIMIT 1`,
  )
  const oldest = pendingRows[0]
  const oldestPendingAgeMinutes = oldest ? Math.max(0, Number(oldest.age_minutes ?? 0)) : null
  return {
    active: thresholdMinutes > 0 && oldestPendingAgeMinutes != null && oldestPendingAgeMinutes >= thresholdMinutes,
    thresholdMinutes,
    oldestPendingAgeMinutes,
    oldestRequestId: oldest ? Number(oldest.id) : null,
  }
}

/* ──────────────────────────────────────────────────────────────────────────
 * task-p2-1272 / subtarefa 5 — dreno com fila de integração no CLAIM.
 *
 * Com a flag `motor.deploy.drain.integrationQueue` ativa (mesma flag da
 * migration 0126; ausente/ilegível = legado fail-safe), o claim de NOVAS
 * subtarefas deixa de ser segurado pelo dreno histórico
 * (`evaluateDeployDrain`) e passa a ser segurado APENAS enquanto o lease de
 * swap da subtarefa 4 (`global:deploy-swap`, holder `deploy-batch:*`,
 * `motor_queue_leadership`) está vivo — a única janela em que o restart
 * blue-green corta workers e o snapshot promove. Fora dela, claims seguem
 * normalmente mesmo com `deploy_requests` pendentes (regressão direta do
 * cenário 600/601: tarefas pequenas presas atrás de execuções-monstro em
 * modelos locais).
 *
 * A espera usa motivo dedicado `'deploy_swap'` (mesma coluna varchar(40)
 * `task_runtime_facts.capacity_wait_reason_code` da migration 0091 — nenhum
 * DDL novo; o enum TS físico é espelhado em todas as uniões do contrato).
 * A retomada é level-triggered no `OrphanCapacityQueueReconciler`
 * (swap-off → reemite wake deduplicado), nunca exclusivamente edge-triggered.
 * ────────────────────────────────────────────────────────────────────────── */

/** Motivo de espera de capacidade dedicado à janela de swap (subtarefa 5). */
export const DEPLOY_SWAP_WAIT_REASON = 'deploy_swap'

/**
 * Chave da flag lida no claim (mesma string de `DRAIN_INTEGRATION_QUEUE_FLAG`
 * em IntegrateOnVerify.ts — fonte única do contrato fixada por teste em
 * test/claim-swap-window-1272.test.ts; duplicar a string aqui evita puxar o
 * módulo de git para o domínio de configuração do claim).
 */
export const DRAIN_INTEGRATION_QUEUE_CONFIG_KEY = 'motor.deploy.drain.integrationQueue'

/** Parsing tolerante do `valor` de motor_configuracoes (boolean/number/string). */
export function parseIntegrationQueueFlag(raw: unknown): boolean {
  if (raw == null) return false
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') return raw !== 0
  const text = String(raw).trim().toLowerCase()
  return text === 'true' || text === '1'
}

/**
 * Flag da fila de integração lida das linhas de configuração já bloqueadas
 * pelo claim (`chave` + `valor_texto` do `JSON_UNQUOTE(valor)`). Sem linha =
 * desligada (legado). Zero queries novas: o claim estende o IN-list e o
 * `SELECT` que já executa sob `FOR UPDATE`.
 */
export function integrationQueueFlagFromConfigRows(
  rows: ReadonlyArray<{ chave: string; valor_texto?: unknown }>,
): boolean {
  const row = rows.find(candidate => candidate.chave === DRAIN_INTEGRATION_QUEUE_CONFIG_KEY)
  return parseIntegrationQueueFlag(row?.valor_texto)
}

/**
 * Flag da fila de integração (`motor.deploy.drain.integrationQueue`).
 * Leitura aceita os formatos do driver (boolean/number/string). Qualquer
 * erro = `false` (legado, mesmo contrato do resolver da subtarefa 1).
 */
export async function isDrainIntegrationQueueEnabled(
  database: Pool | PoolConnection,
): Promise<boolean> {
  try {
    const [rows] = await database.query<Array<RowDataPacket & { valor: unknown }>>(
      `SELECT valor FROM motor_configuracoes
        WHERE chave = '${DRAIN_INTEGRATION_QUEUE_CONFIG_KEY}'
        LIMIT 1`,
    )
    return parseIntegrationQueueFlag(rows[0]?.valor)
  } catch {
    return false
  }
}

/**
 * `true` quando o lease de swap da subtarefa 4 está VIVO nas mãos de um batch
 * (`global:deploy-swap`, holder `deploy-batch:*`). Erro de leitura → `false`
 * (falha segura na direção do fluxo novo: o claim segue e, se o promote
 * estiver ativo, o sweeper/reconciler cobre o corte — nunca deploy pela
 * metade depende do caminho do batch, não do claim).
 */
export async function isDeploySwapWindowActive(
  database: Pool | PoolConnection,
): Promise<boolean> {
  try {
    const [rows] = await database.query<Array<RowDataPacket & { active: number | string }>>(
      `SELECT EXISTS(
         SELECT 1 FROM motor_queue_leadership
          WHERE leadership_key = ?
            AND holder_id LIKE 'deploy-batch:%'
            AND lease_expires_at > NOW(3)
       ) AS active`,
      [DEPLOY_SWAP_LEASE_KEY],
    )
    return Number(rows[0]?.active ?? 0) !== 0
  } catch {
    return false
  }
}

/* ──────────────────────────────────────────────────────────────────────────
 * GF10 — Retenção de lote por funcionalidade + pré-condições de autorização
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §5 (regra de drenagem do lote), §6 (toggle com validação) e §9 GF10.
 *
 * `evaluateBlockDrain` é a decisão PURA do bloco: recebe fatos já resolvidos
 * pelo chamador (sem SQL, sem git, sem I/O). Pedidos SEM funcionalidade
 * drenam no lote oportunista atual (retorno 'drain'); pedidos COM
 * funcionalidade só drenam quando autorizados, com bloco completo,
 * `sync_state='ok'` e `last_synced_base_sha == HEAD da base`. Caso
 * contrário, ficam retidos (status visível `aguardando_bloco`) com a lista
 * de motivos que os produziu.
 * ────────────────────────────────────────────────────────────────────────── */

/** Motivos canônicos de retenção do bloco (§5/§9 GF10). */
export type MotivoBloco =
  | 'autorizacao_pendente'
  | 'bloco_incompleto'
  | 'sync_conflict'
  | 'base_dessincronizada'

/**
 * Tabela canônica de rótulos dos motivos de retenção (contrato dividido com
 * a API na subtarefa 4 da tarefa — padrão "espelho fiel" do projeto: a UI
 * reproduz exatamente estes textos).
 */
export const MOTIVO_BLOCO_ROTULOS: Record<MotivoBloco, string> = {
  autorizacao_pendente: 'Autorização de deploy do bloco ainda não concedida',
  bloco_incompleto: 'Há tarefas do bloco ainda não concluídas/verificadas',
  sync_conflict: 'Funcionalidade em conflito de sincronização com a base',
  base_dessincronizada: 'Última varredura divergente do HEAD atual da base',
}

/** Fatos da funcionalidade necessários para a decisão do bloco. */
export interface BlocoFuncionalidadeFatos {
  /** 'em_andamento' | 'concluida' (§4/D12). */
  status: string
  /** 'ok' | 'conflict' (§4/D12). */
  syncState: string
  /** SHA da base na última varredura bem-sucedida; NULL = nunca sincronizou. */
  lastSyncedBaseSha: string | null
  /** Decisão humana explícita (D10); o chamador converte tinyint → boolean. */
  deployAutorizado: boolean
  /**
   * Há bloqueio DA FUNCIONALIDADE (`bloqueios.funcionalidade_id`, tarefa_id
   * NULL) ainda não resolvido (§8.2.2/GF12). Fato opcional (default false):
   * quando verdadeiro, o bypass do status `'concluida'` NÃO se aplica — o
   * bloqueio aberto é, por definição, pendência de decisão humana, e ignorá-lo
   * reabre o ciclo dispatch→batch→mesma falha→requeue (incidente do bloco
   * vitrine-ia, conflitos 574/576).
   */
  temBloqueioAberto?: boolean
}

/** Fato de uma tarefa do bloco (campo `terminal_status` de task_runtime_facts). */
export interface BlocoTarefaFatos {
  /** 'completed' | 'cancelled' | ... ; NULL quando a tarefa não é terminal. */
  terminalStatus: string | null
}

/** Entrada da decisão pura do bloco. */
export interface BlockDrainFatos {
  /** Funcionalidade do pedido; NULL/undefined = pedido avulso (lote oportunista). */
  funcionalidade: BlocoFuncionalidadeFatos | null
  /** Todas as tarefas vinculadas à funcionalidade (inclui não terminais). */
  tarefas: readonly BlocoTarefaFatos[]
  /** HEAD atual da base do projeto; NULL quando desconhecido. */
  baseHead: string | null
}

/** Saída da decisão pura do bloco. */
export interface BlockDrainDecision {
  decision: 'drain' | 'retain'
  motivos: MotivoBloco[]
}

const FUNCIONALIDADE_STATUS_CONCLUIDA = 'concluida'
const TAREFA_TERMINAL_EXCLUIDA = 'cancelled'
const TAREFAS_ELEGIVEIS = new Set(['completed', 'verified'])

/**
 * Decide se um pedido de deploy com funcionalidade pode entrar no lote.
 *
 * Regras (§5, §9 GF10):
 * - sem funcionalidade → `'drain'` (lote oportunista atual, intocado);
 * - funcionalidade `'concluida'` → `'drain'` (não segurar anomalia para sempre),
 *   SALVO havendo bloqueio da funcionalidade aberto (`temBloqueioAberto`) —
 *   bloqueio não resolvido exige decisão humana e segura o dreno mesmo com o
 *   bloco encerrado;
 * - `temBloqueioAberto` também garante ao menos o motivo `'autorizacao_pendente'`
 *   quando todas as demais pré-condições passam;
 * - retenção (`'retain'`) quando qualquer pré-condição falha, com múltiplos
 *   motivos simultâneos permitidos, em ordem canônica:
 *   1. `deployAutorizado = false` → `'autorizacao_pendente'`;
 *   2. alguma tarefa do bloco não-terminal-completed — tarefas `'cancelled'`
 *      são excluídas do conjunto → `'bloco_incompleto'`;
 *   3. `syncState ≠ 'ok'` → `'sync_conflict'`;
 *   4. `lastSyncedBaseSha ≠ baseHead` ou `baseHead` ausente →
 *      `'base_dessincronizada'`.
 *
 * Função 100% pura: não importa mysql2/git, não faz I/O, não mutar as
 * entradas.
 */
export function evaluateBlockDrain(fatos: BlockDrainFatos): BlockDrainDecision {
  const funcionalidade = fatos.funcionalidade
  // Pedido avulso (sem funcionalidade) → lote oportunista atual.
  if (!funcionalidade) return { decision: 'drain', motivos: [] }
  const bloqueioAberto = funcionalidade.temBloqueioAberto === true
  // Bloco já encerrado não pode segurar o pedido indefinidamente (anomalia) —
  // mas NUNCA com bloqueio da funcionalidade aberto: bloqueio pendente é
  // decisão humana em aberto (§8.2.2) e o bypass aqui reabria o loop
  // dispatch→batch→mesma falha→requeue do incidente do bloco vitrine-ia.
  if (funcionalidade.status === FUNCIONALIDADE_STATUS_CONCLUIDA && !bloqueioAberto) {
    return { decision: 'drain', motivos: [] }
  }

  const motivos: MotivoBloco[] = []

  if (!funcionalidade.deployAutorizado) motivos.push('autorizacao_pendente')

  const restantes = fatos.tarefas.filter((tarefa) => tarefa.terminalStatus !== TAREFA_TERMINAL_EXCLUIDA)
  if (restantes.some((tarefa) => !TAREFAS_ELEGIVEIS.has(tarefa.terminalStatus ?? ''))) {
    motivos.push('bloco_incompleto')
  }

  if (funcionalidade.syncState !== 'ok') motivos.push('sync_conflict')

  if (
    fatos.baseHead === null ||
    funcionalidade.lastSyncedBaseSha === null ||
    funcionalidade.lastSyncedBaseSha !== fatos.baseHead
  ) {
    motivos.push('base_dessincronizada')
  }

  // Bloqueio aberto sem nenhuma outra pendência: ainda exige decisão humana
  // sobre o bloqueio — retenção explícita com o motivo canônico de autorização.
  if (bloqueioAberto && motivos.length === 0) motivos.push('autorizacao_pendente')

  if (motivos.length > 0) return { decision: 'retain', motivos }
  return { decision: 'drain', motivos: [] }
}
