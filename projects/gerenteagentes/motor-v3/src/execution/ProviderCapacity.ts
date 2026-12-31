import type { PoolConnection, RowDataPacket } from 'mysql2/promise'

/**
 * Fases contadas pela política de capacidade (spec specs/politica-capacidade-provider.md).
 *
 * `plan_review` (funcionalidade revisao-de-plano-analista, task-p2-1398): a sessão do
 * REVISOR DE PLANO tem fase PRÓPRIA em motor_active_executions — não reaproveita
 * `'monitor'` (semântica de missão de bloqueio) nem `'review'` (revisão de subtarefa).
 * DECISÃO DE CONTAGEM: revisão de plano é revisão DO ANALISTA → conta em
 * `limite_revisoes` (mesmo bucket da fase `'review'`) e também no
 * `limite_execucao_total`. Saturação gera espera durável com phase `'plan_review'`
 * (ENUM ampliado pela migration 0154_capacity_wait_phase_plan_review.sql).
 */
export type ProviderPhase = 'analysis' | 'development' | 'monitor' | 'review' | 'plan_review'

export interface ProviderCapacityDecision {
  available: boolean
  limitScope: 'provider' | null
  limitValue: number | null
}

export function providerFromModel(model: string | null | undefined): string | null {
  const value = String(model ?? '').trim()
  const slash = value.indexOf('/')
  return slash > 0 ? value.slice(0, slash) : null
}

/**
 * Par modelo+provider da cadeia de um projeto (`project_model_selection`).
 * `provider` vem da coluna dedicada; quando ausente, deriva do prefixo
 * `org/model` do modelo (mesma regra do claim histórico).
 */
export interface ProviderChainPair {
  model: string
  provider?: string | null
  /** true quando o modelo está em cooldown (não despachável neste instante). */
  inCooldown?: boolean
}

/**
 * Resultado da política de cadeia (spec politica-capacidade-provider.md):
 * - `selected`: par com capacidade global→min(global,provider) encontrado —
 *   despachar com provider/model efetivos desse par;
 * - `provider_limit`: existe par derivável e fora de cooldown, mas todos os
 *   provedores da cadeia estão saturados → espera `provider_limit` (persistida
 *   no primeiro provedor avaliado);
 * - `unresolved_provider`: há modelo habilitado fora de cooldown sem provider
 *   derivável e nenhum par acionável → erro de configuração DURÁVEL: o dispatch
 *   deve ser rejeitado com bloqueio explícito (regra de ouro: nunca isentar o
 *   gate com provider NULL quando existe modelo habilitado);
 * - `defer_chain`: nada a decidir por provider (nenhum par habilitado, ou todos
 *   em cooldown) → o chamador segue o fluxo existente (cooldown/terminal).
 */
export type ProviderChainSelection =
  | { kind: 'selected'; model: string; provider: string }
  | { kind: 'provider_limit'; provider: string; limitValue: number | null }
  | { kind: 'unresolved_provider'; models: string[] }
  | { kind: 'defer_chain' }

/** Provider efetivo de um par: coluna `provider` ou prefixo `org/model`. */
export function derivePairProvider(pair: { model?: string | null; provider?: string | null }): string | null {
  const column = String(pair.provider ?? '').trim()
  return column || providerFromModel(pair.model ?? null)
}

/**
 * Provider efetivo de um modelo da CADEIA do projeto (Bug B — tarefa
 * fix-analyst-reserva-pre-claim, subtarefa 2).
 *
 * `providerFromModel` só entende nomes `org/modelo`; neste projeto os modelos
 * da cadeia são nomes puros (`qwen4-35b-a3b-cpu`, `deepseek-v4-flash`) e o
 * provider vive na coluna dedicada `project_model_selection.provider`. A
 * ordem de precedência é a mesma de `derivePairProvider`: coluna do par
 * primeiro, prefixo `org/modelo` só quando o modelo realmente tem barra. Sem
 * par e sem barra → null (mesmo veredito do fluxo legado).
 */
export function resolveChainModelProvider(
  model: string | null | undefined,
  pairProviderByModel?: Map<string, string | null> | ReadonlyMap<string, string | null> | null,
): string | null {
  const name = String(model ?? '').trim()
  const fromChain = String(pairProviderByModel?.get(name) ?? '').trim()
  if (fromChain) return fromChain
  return providerFromModel(name)
}

/**
 * Reordena a cadeia do runner para começar pelo par reservado pelo claim
 * (spec politica-capacidade-provider.md — propagação reserved→runner).
 * Mantém a ordem relativa restante (fallback de erro em cascata intacto);
 * sem reserva, reserva fora da cadeia ou já na cabeça → identidade.
 */
export function orderChainFromReserved(models: string[], reservedModel?: string | null): string[] {
  const target = String(reservedModel ?? '').trim()
  if (!target) return models
  const idx = models.findIndex(model => String(model).trim() === target)
  if (idx <= 0) return models
  const head = models[idx]
  if (head === undefined) return models
  return [head, ...models.slice(0, idx), ...models.slice(idx + 1)]
}

/**
 * Percorre a cadeia na ordem configurada (`ordem`) e aplica a política
 * global→min(global,provider)→troca de provider: seleciona o primeiro par
 * habilitado, fora de cooldown, com provider derivável e com capacidade em
 * `motor_provider_limits`. A cota é avaliada por par dentro da MESMA
 * transação do claim (as linhas de `motor_provider_limits` ficam travadas até
 * o commit, como no gate histórico de um único par).
 *
 * Prioridades quando nada despacha: saturação de pares acionáveis →
 * `provider_limit` (espera recuperável); resto com modelo habilitado fora de
 * cooldown sem provider derivável → `unresolved_provider` (bloqueio durável);
 * cadeia só em cooldown ou vazia → `defer_chain` (semântica existente).
 */
export async function selectProviderChainPair(
  connection: PoolConnection,
  chain: ProviderChainPair[],
  phase: ProviderPhase,
): Promise<ProviderChainSelection> {
  const pairs = chain
    .map(pair => ({ ...pair, model: String(pair.model ?? '').trim() }))
    .filter(pair => pair.model)
  if (pairs.length === 0) return { kind: 'defer_chain' }
  const dispatchable: Array<{ model: string; provider: string }> = []
  const unresolved: string[] = []
  for (const pair of pairs) {
    const provider = derivePairProvider(pair)
    if (!provider) {
      if (!pair.inCooldown) unresolved.push(pair.model)
      continue
    }
    if (!pair.inCooldown) dispatchable.push({ model: pair.model, provider })
  }
  let saturatedFirst: { provider: string; limitValue: number | null } | null = null
  for (const pair of dispatchable) {
    const decision = await providerCapacityDecision(connection, pair.provider, phase)
    if (decision.available) return { kind: 'selected', model: pair.model, provider: pair.provider }
    saturatedFirst ??= { provider: pair.provider, limitValue: decision.limitValue }
  }
  if (saturatedFirst) return { kind: 'provider_limit', ...saturatedFirst }
  if (unresolved.length > 0) return { kind: 'unresolved_provider', models: unresolved }
  return { kind: 'defer_chain' }
}

/**
 * Verifica a cota do provider dentro da transação de reserva.
 * O chamador deve bloquear motor_configuracoes antes desta função; aqui a
 * linha de motor_provider_limits é sempre bloqueada antes das contagens.
 *
 * Contagem de ANÁLISE (task-p2-1239 subtarefa 4): a vaga conta desde a
 * RESERVA, não apenas desde `analysis_started_at`. O COUNT é a UNIÃO
 * deduplicada por tarefa de (i) fatos de análise em curso
 * (`task_runtime_facts` com provider, started_at e execution_id presentes,
 * não-terminais) e (ii) leases vivos de análise (`motor_active_executions`
 * phase='analysis' com provider e expires_at > NOW()). A janela
 * reserva→started_at (incidente 08/12, tarefas 1236/1237: lease vivo com
 * `analysis_started_at` NULL — fato liberado por retry sem expurgo do lease)
 * deixa de existir: um lease vivo SEMPRE conta, e a mesma execução contada
 * pelo fato nunca soma duas vezes (UNION sobre `tarefa_id`, que é chave de
 * `task_runtime_facts`). Consequência conservadora aceita e documentada: um
 * lease ainda vivo de tarefa já terminal segura a vaga até `expires_at`
 * (TTL curto, renovado por heartbeat; vence sozinho ou é varrido pelo sweeper).
 * `development_count`/`monitor_count` permanecem exatamente como antes.
 * REVISÕES (task-p2-1234): sessões revisoras (lease `phase='review'`) contam
 * em `review_count` e também no `limite_execucao_total` — quem reserva é quem
 * executa, então lease de revisão é execução ativa. `limite_revisoes` é o
 * limite específico da fase de revisão.
 * REVISÃO DE PLANO (funcionalidade 9, task-p2-1398 subtarefa 1): a sessão do
 * revisor de plano tem fase PRÓPRIA (`plan_review`, não reaproveita `'monitor'`
 * nem `'review'`) mas conta NO MESMO bucket: leases vivos phase IN ('review',
 * 'plan_review') somam em `review_count` → regidos por `limite_revisoes` e pelo
 * total compartilhado. Decisão registrada na spec §4.4; espera durável usa
 * phase `'plan_review'` (ENUM ampliado pela migration 0154).
 * PÓS-DEPLOY (tarefa monitor-posdeploy-leitura, subtarefa 3 — decisão do
 * Alexandre 2026-12-15): o Monitor clássico (lease `phase='monitor'`) continua
 * contando em `monitor_count` E no `limite_execucao_total` exatamente como
 * antes; a auditoria read-only pós-deploy (lease `phase='postdeploy_monitor'`)
 * SAI de `monitor_count` e do total — ela é regida pela lane própria
 * (`MOTOR_POSTDEPLOY_MAX_CONCURRENT`, guarda em PostDeployVerifier) e nunca
 * pode consumir cota do pipeline nem esfomear DEV/ANALYSIS/MONITOR.
 * A alternativa "marcar a vaga na reserva" foi descartada: o provider só é
 * conhecido dentro da transação do claim (spec politica-capacidade-provider).
 */
export async function providerHasCapacity(
  connection: PoolConnection,
  provider: string | null,
  phase: ProviderPhase,
): Promise<boolean> {
  return (await providerCapacityDecision(connection, provider, phase)).available
}

export async function providerCapacityDecision(
  connection: PoolConnection,
  provider: string | null,
  phase: ProviderPhase,
): Promise<ProviderCapacityDecision> {
  if (!provider) return { available: true, limitScope: null, limitValue: null }
  const [limitRows] = await connection.query<Array<RowDataPacket & {
    limite_execucao_total: number | string | null
    limite_analises: number | string | null
    limite_desenvolvimento: number | string | null
    limite_revisoes: number | string | null
  }>>(
    `SELECT limite_execucao_total, limite_analises, limite_desenvolvimento, limite_revisoes
       FROM motor_provider_limits WHERE provider = ? LIMIT 1 FOR UPDATE`, [provider],
  )
  const limit = limitRows[0]
  if (!limit) return { available: true, limitScope: null, limitValue: null }
  const phaseLimit = phase === 'analysis'
    ? limit.limite_analises
    : phase === 'development'
      ? limit.limite_desenvolvimento
      // Revisor de plano (`plan_review`) é revisão do analista: mesmo teto da fase
      // `review` (`limite_revisoes`) — decisão registrada na spec §4.4.
      : phase === 'review' || phase === 'plan_review'
        ? limit.limite_revisoes
        : null
  const [rows] = await connection.query<Array<RowDataPacket & { analysis_count: number | string; development_count: number | string; monitor_count: number | string; review_count: number | string }>>(
    `SELECT
       (SELECT COUNT(*) FROM (
          SELECT f.tarefa_id FROM task_runtime_facts f
            WHERE f.provider = ? AND f.analysis_started_at IS NOT NULL
              AND f.analysis_execution_id IS NOT NULL AND f.terminal_status IS NULL
          UNION
          SELECT e.tarefa_id FROM motor_active_executions e
            WHERE e.provider = ? AND e.phase = 'analysis' AND e.expires_at > NOW()
        ) AS analysis_slots) AS analysis_count,
       (SELECT COUNT(*) FROM subtarefas s
         WHERE s.provider = ? AND s.status IN ('running', 'delivered', 'verifying')) AS development_count,
       (SELECT COUNT(*) FROM motor_active_executions e
         WHERE e.provider = ? AND e.phase = 'monitor' AND e.expires_at > NOW()) AS monitor_count,
       (SELECT COUNT(*) FROM motor_active_executions e
         WHERE e.provider = ? AND e.phase IN ('review', 'plan_review') AND e.expires_at > NOW()) AS review_count`,
    [provider, provider, provider, provider, provider],
  )
  const counts = rows[0] ?? { analysis_count: 0, development_count: 0, monitor_count: 0, review_count: 0 }
  const analysis = Number(counts.analysis_count ?? 0)
  const development = Number(counts.development_count ?? 0)
  const monitor = Number(counts.monitor_count ?? 0)
  // Sessões revisoras (lease phase='review') também contam no limite total do
  // provider: quem reserva é quem executa — lease de revisão é execução ativa.
  const review = Number(counts.review_count ?? 0)
  const total = analysis + development + monitor + review
  const totalLimit = limit.limite_execucao_total == null ? null : Number(limit.limite_execucao_total)
  if (totalLimit != null && total >= totalLimit) return { available: false, limitScope: 'provider', limitValue: totalLimit }
  if (phaseLimit != null) {
    const current =
      phase === 'analysis'
        ? analysis
        : phase === 'development'
          ? development
          : phase === 'review' || phase === 'plan_review'
            ? review
            : monitor
    if (current >= Number(phaseLimit)) return { available: false, limitScope: 'provider', limitValue: Number(phaseLimit) }
  }
  return { available: true, limitScope: null, limitValue: null }
}
