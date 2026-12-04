/**
 * GF17 (subtarefa 5, task-p2-1176) — `AmbienteTesteReconciler`: reconciliador
 * de boot + ciclo do ambiente de testes por funcionalidade (§7): carencia da
 * conclusao, prazo maximo de vida e orfaos de 'subindo'/'derrubando'.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §7 e §9 GF17.
 *
 * Regras por linha de `funcionalidades` com ambiente registrado
 * (`ambiente_teste_status IN ('subindo','ativo','derrubando','erro')`):
 * - (a) funcionalidade `status='concluida'` e `ambiente_teste_teardown_apos`
 *   ainda NULL → grava `now + MOTOR_AMBIENTE_TESTE_GRACE_DAYS` (default 2) UMA
 *   unica vez (o WHERE exige `teardown_apos IS NULL`: reconcile repetido nunca
 *   empurra o prazo); prazo vencido → `derrubarAmbiente(motivo 'concluida_carencia')`.
 * - (b) vencimento do prazo maximo do ambiente (MOTOR_AMBIENTE_TESTE_MAX_AGE_DAYS,
 *   default 7): como a subida (subtarefas 1–4) nao grava `teardown_apos` no
 *   claim, o reconciliador e quem materializa o prazo — para ambiente com prazo
 *   NULL da funcionalidade ainda `em_andamento` (ou outro status nao-`concluida`),
 *   ancora em `ambiente_teste_updated_at` (a transicao mais recente; igual ao da
 *   subida enquanto o ambiente nao transiciona) e grava
 *   `updated_at + maxAgeDays` (CAS no WHERE: corrida de re-subida não é
 *   sobrescrita). Se o prazo calculado ja esta vencido, a derrubada sai no
 *   mesmo ciclo (`motivo 'prazo_maximo'`). Qualquer prazo vencido (incluído o
 *   da carencia de (a)) derruba.
 * - (c) 'subindo'/'derrubando' com `ambiente_teste_updated_at` mais antigo que
 *   o timeout da operacao (MOTOR_AMBIENTE_TESTE_OP_TIMEOUT_MS, default 20 min)
 *   → `statusAmbiente(id)` — o adaptador da subtarefa 4 consulta o status file
 *   remoto e conclui/limpa (subindo+success → 'ativo'+url; failed/absent/
 *   invalid → 'erro'; derrubando+success → limpeza total). Regra de projeto do
 *   §9 GF9/smoke: todo job duravel com claim precisa de reconciliador de
 *   orfaos — nunca fica estado intermediario permanente.
 *
 * Seguranca/custo: NENHUM docker/ssh direto — a derrubada e a reconciliacao
 * usam exclusivamente `AmbienteTesteService` (subtarefa 4). NUNCA toca
 * blue/green de producao. Flag `MOTOR_AMBIENTE_TESTE_ENABLED` via
 * `createGovernanceFlagResolver(pool)` ANTES de qualquer SELECT/lease:
 * desligada = no-op estruturado (zero pool.query com resolver injetado).
 *
 * Padrao de codigo: `FeatureSyncReconciler` (GF9) — constructor(pool, config),
 * `reconcile()` com barreira de erro (nunca lanca), claim nao-bloqueante por
 * projeto `project:<slug>:ambiente-teste-reconciler` (lease TTL 30s, release em
 * `finally`), guarda `inFlight` (sem sobreposicao intra-processo), isolamento
 * por projeto e por ambiente, `start()`/`stop()` idempotentes.
 *
 * Resultado (shape estavel, serializavel em log JSON):
 * `{enabled, environments:[{projectSlug, funcionalidadeId?, slug?,
 * status:'carencia_definida'|'prazo_maximo_definido'|'teardown_solicitado'|
 * 'orfao_reconciliado'|'nenhuma_acao'|'skipped'|'falha', motivo?, detalhe?}],
 * startedAt, finishedAt}`.
 *
 * Invariantes: nenhuma migration nova (colunas da 0116); nenhuma escrita fora
 * de `funcionalidades.ambiente_teste_*` (e apenas `teardown_apos`, nunca
 * status/url/portas — transicoes sao exclusivas do servico GF17); em
 * `motor_queue_leadership` apenas acquire/release do proprio claim;
 * `AmbienteTesteService` intacto.
 */
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import {
  AmbienteTesteService,
  MOTOR_AMBIENTE_TESTE_ENABLED_FLAG,
  type AmbienteDerrubadaResult,
  type AmbienteStatusResult,
} from './ambiente-teste-exec.js'
import { releaseIntegrationLease, tryAcquireIntegrationLease } from './integration-lease.js'

/** Chave de lease do reconciliador para um projeto (claim nao-bloqueante). */
export function ambienteTesteReconcilerResourceKey(projectSlug: string): string {
  return `project:${projectSlug}:ambiente-teste-reconciler`
}

const GRACE_DAYS_DEFAULT = 2
const MAX_AGE_DAYS_DEFAULT = 7
/** Timeout da operacao remota (up/down destacado no host): 20 min. */
const OP_TIMEOUT_MS_DEFAULT = 20 * 60_000
const MS_POR_DIA = 86_400_000

function envInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

/** timestamp (Date/string/number do driver) → epoch ms; null = ausente/ilegivel. */
function toMs(value: unknown): number | null {
  if (value == null) return null
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const t = Date.parse(value)
    return Number.isNaN(t) ? null : t
  }
  return null
}

// SQL canônico — candidatos: qualquer linha com ambiente registrado. O filtro
// por status da FUNCIONALIDADE (concluida → carencia) é por linha, não aqui:
// ambientes de funcionalidades encerradas também precisam de derrubada/reconciliacao.
const SELECT_AMBIENTES =
  `SELECT f.id, f.slug, f.project_slug, f.status AS funcionalidade_status, ` +
  `f.ambiente_teste_status, f.ambiente_teste_teardown_apos, f.ambiente_teste_updated_at ` +
  `FROM funcionalidades f ` +
  `WHERE f.ambiente_teste_status IN ('subindo','ativo','derrubando','erro') ` +
  `ORDER BY f.project_slug, f.id`

// (a) carencia: escrita idempotente — so grava se o prazo ainda e NULL
// (reconcile repetido nunca empurra o prazo). Nao mexe em updated_at (prazo
// nao e transicao de status). Guarda de status: nunca reabrir prazo de
// ambiente ja limpo ou em derrubada.
const UPDATE_CARENCIA =
  `UPDATE funcionalidades SET ambiente_teste_teardown_apos = ? ` +
  `WHERE id = ? AND ambiente_teste_teardown_apos IS NULL ` +
  `AND ambiente_teste_status IN ('subindo','ativo','erro')`

// (b) prazo maximo: ancora na ultima transicao observada (CAS em updated_at:
// se o ambiente transicionou desde o SELECT, o ciclo reavalia no proximo tick).
const UPDATE_PRAZO_MAXIMO =
  `UPDATE funcionalidades SET ambiente_teste_teardown_apos = ? ` +
  `WHERE id = ? AND ambiente_teste_teardown_apos IS NULL AND ambiente_teste_updated_at = ? ` +
  `AND ambiente_teste_status IN ('subindo','ativo','erro')`

interface AmbienteRow extends RowDataPacket {
  id: number
  slug: string
  project_slug: string | null
  funcionalidade_status: string
  ambiente_teste_status: string | null
  ambiente_teste_teardown_apos: Date | string | null
  ambiente_teste_updated_at: Date | string | null
}

export type AmbienteTesteReconciledStatus =
  | 'carencia_definida'
  | 'prazo_maximo_definido'
  | 'teardown_solicitado'
  | 'orfao_reconciliado'
  | 'nenhuma_acao'
  | 'skipped'
  | 'falha'

export interface AmbienteTesteReconciledEntry {
  projectSlug: string
  /** ausente em skips de projeto (ex.: lease_ativo). */
  funcionalidadeId?: number
  slug?: string
  status: AmbienteTesteReconciledStatus
  /** motivo canonico da acao (concluida_carencia, prazo_maximo, lease_ativo, ...). */
  motivo?: string
  /** detalhe de falha/skip (mensagem do erro ou diagnostico remoto). */
  detalhe?: string
}

export type AmbienteTesteReconcileResult = {
  enabled: false
  skipped: 'flag_desativada'
  environments: []
  startedAt: number
  finishedAt: number
} | {
  enabled: true
  environments: AmbienteTesteReconciledEntry[]
  startedAt: number
  finishedAt: number
}

export interface AmbienteTesteLogger {
  info?: (msg: string) => void
  warn: (msg: string) => void
}

/** Surface do servico GF17 que o reconciliador usa (injetavel em testes). */
export interface AmbienteTesteServicoLike {
  derrubarAmbiente(funcionalidadeId: number, opts?: { motivo?: string }): Promise<AmbienteDerrubadaResult>
  statusAmbiente(funcionalidadeId: number): Promise<AmbienteStatusResult>
}

export interface AmbienteTesteReconcilerConfig {
  /** Intervalo do ciclo em ms (default: 300_000, como os demais reconciliadores). */
  intervalMs?: number
  /** Dias de carencia apos a conclusao (default: MOTOR_AMBIENTE_TESTE_GRACE_DAYS || 2). */
  graceDays?: number
  /** Dias de vida maxima do ambiente (default: MOTOR_AMBIENTE_TESTE_MAX_AGE_DAYS || 7). */
  maxAgeDays?: number
  /** Timeout de operacao p/ orfaos 'subindo'/'derrubando' em ms (default: MOTOR_AMBIENTE_TESTE_OP_TIMEOUT_MS || 1_200_000). */
  operationTimeoutMs?: number
  /** TTL do claim do reconciliador em ms (default: 30_000, piso do QueueLeadership). */
  claimLeaseTtlMs?: number
  /** Identificador do holder do claim (default: uuid@hostname). */
  instanceId?: string
  /** Resolver de flags (default: createGovernanceFlagResolver(pool); injetavel em teste). */
  flagResolver?: (key: string) => boolean | Promise<boolean>
  /** Relogio (default: Date.now; injetavel para testes). */
  now?: () => number
  /** Logger (default: console). */
  logger?: AmbienteTesteLogger
  /** Servico GF17 (default: AmbienteTesteService(pool); injetavel em teste). */
  service?: AmbienteTesteServicoLike
}

const defaultLogger: AmbienteTesteLogger = {
  warn: (msg: string) => console.warn(msg),
  info: (msg: string) => console.log(msg),
}

function logEvent(logger: AmbienteTesteLogger, event: Record<string, unknown>): void {
  const line = JSON.stringify(event)
  if (logger.info) logger.info(line)
  else logger.warn(line)
}

/**
 * GF17 — reconciliador de boot/ciclo do ambiente de testes.
 *
 * `reconcile()` nunca lanca: erros de SQL, lease, servico ou do proprio ciclo
 * viram eventos estruturados (`ambiente_teste_reconcile_failed`) e entries
 * `falha`/`skipped` no resultado. Um ciclo em andamento bloqueia outro na mesma
 * instancia (guarda `inFlight`); o claim por projeto serializa entre instancias.
 */
export class AmbienteTesteReconciler {
  private timer: NodeJS.Timeout | null = null
  private inFlight = false
  private readonly intervalMs: number
  private readonly graceDays: number
  private readonly maxAgeDays: number
  private readonly operationTimeoutMs: number
  private readonly claimLeaseTtlMs: number
  private readonly instanceId: string
  private readonly flagResolver: (key: string) => boolean | Promise<boolean>
  private readonly now: () => number
  private readonly logger: AmbienteTesteLogger
  private readonly service: AmbienteTesteServicoLike

  constructor(
    private readonly pool: Pool,
    private readonly config: AmbienteTesteReconcilerConfig = {},
  ) {
    this.intervalMs = Math.max(1_000, config.intervalMs ?? 300_000)
    this.graceDays = Math.max(1, config.graceDays ?? envInt(process.env.MOTOR_AMBIENTE_TESTE_GRACE_DAYS, GRACE_DAYS_DEFAULT))
    this.maxAgeDays = Math.max(1, config.maxAgeDays ?? envInt(process.env.MOTOR_AMBIENTE_TESTE_MAX_AGE_DAYS, MAX_AGE_DAYS_DEFAULT))
    this.operationTimeoutMs = Math.max(
      1_000,
      config.operationTimeoutMs ?? envInt(process.env.MOTOR_AMBIENTE_TESTE_OP_TIMEOUT_MS, OP_TIMEOUT_MS_DEFAULT),
    )
    this.claimLeaseTtlMs = Math.max(3_000, config.claimLeaseTtlMs ?? 30_000)
    this.instanceId = config.instanceId ?? `${randomUUID()}@${hostname()}`
    this.flagResolver = config.flagResolver ?? createGovernanceFlagResolver(pool)
    this.now = config.now ?? Date.now
    this.logger = config.logger ?? defaultLogger
    this.service = config.service ?? new AmbienteTesteService(pool, {
      // Mesmo resolver do reconciliador: o gate da flag do servico permanece
      // consistente com o gate do ciclo (flag vira desligada no meio do ciclo =
      // recusa canonica `flag_desligada`, nunca SQL/ssh fora do gate).
      flagResolver: async (key) => Boolean(await this.flagResolver(key)),
      logger: {
        info: (msg) => this.logger.info?.(`[ambiente-teste] ${msg}`),
        warn: (msg) => this.logger.warn(`[ambiente-teste] ${msg}`),
      },
    })
  }

  /**
   * Uma passagem completa. Nunca lanca; retorna o resultado estruturado do
   * ciclo. Chamadas sobrepostas na mesma instancia sao serializadas pela guarda
   * `inFlight` (skip estruturado).
   */
  async reconcile(): Promise<AmbienteTesteReconcileResult> {
    const startedAt = this.now()
    if (this.inFlight) {
      logEvent(this.logger, { event: 'ambiente_teste_reconcile_skipped', reason: 'ciclo_em_andamento' })
      return { enabled: true, environments: [], startedAt, finishedAt: this.now() }
    }
    this.inFlight = true
    try {
      return await this.reconcileOnce(startedAt)
    } catch (error) {
      // Barreira final: SQL de candidatos ou bug do ciclo nao derruba o motor.
      logEvent(this.logger, {
        event: 'ambiente_teste_reconcile_failed',
        detail: error instanceof Error ? error.message : String(error),
      })
      return { enabled: true, environments: [], startedAt, finishedAt: this.now() }
    } finally {
      this.inFlight = false
    }
  }

  private async reconcileOnce(startedAt: number): Promise<AmbienteTesteReconcileResult> {
    // (1) flag antes de qualquer SELECT de entidade/lease e antes de qualquer
    // chamada ao servico (zero SSH por construcao: sem candidatos, zero servico).
    const enabled = Boolean(await this.flagResolver(MOTOR_AMBIENTE_TESTE_ENABLED_FLAG))
    if (!enabled) {
      logEvent(this.logger, { event: 'ambiente_teste_reconcile_skipped', reason: 'flag_desativada' })
      return { enabled: false, skipped: 'flag_desativada', environments: [], startedAt, finishedAt: this.now() }
    }

    // (2) candidatos: toda linha com ambiente registrado (subindo/ativo/
    // derrubando/erro), agrupada por projeto para o claim.
    const [rows] = await this.pool.query<AmbienteRow[]>(SELECT_AMBIENTES)
    const porProjeto = new Map<string, AmbienteRow[]>()
    const environments: AmbienteTesteReconciledEntry[] = []
    for (const row of rows) {
      const projectSlug = String(row.project_slug ?? '').trim()
      if (!projectSlug) {
        // Linha sem projeto: nada para claimar; registra a anomalia e segue.
        logEvent(this.logger, {
          event: 'ambiente_teste_reconcile_skipped',
          funcionalidadeId: Number(row.id), reason: 'projeto_invalido',
        })
        environments.push({
          projectSlug: String(row.project_slug ?? ''),
          funcionalidadeId: Number(row.id),
          slug: row.slug,
          status: 'skipped',
          motivo: 'projeto_invalido',
        })
        continue
      }
      const grupo = porProjeto.get(projectSlug)
      if (grupo) grupo.push(row)
      else porProjeto.set(projectSlug, [row])
    }

    // (3) isolamento por projeto: um projeto nunca impede os demais.
    for (const [projectSlug, grupo] of porProjeto) {
      // eslint-disable-next-line no-await-in-loop -- ciclo serial por projeto e o padrao do reconciliador GF9 (evita pilha de SSH no host)
      environments.push(...(await this.reconcileProject(projectSlug, grupo)))
    }

    logEvent(this.logger, {
      event: 'ambiente_teste_reconcile_completed',
      instanceId: this.instanceId,
      projetos: porProjeto.size,
      carenciaDefinida: environments.filter(e => e.status === 'carencia_definida').length,
      prazoMaximoDefinido: environments.filter(e => e.status === 'prazo_maximo_definido').length,
      teardownsSolicitados: environments.filter(e => e.status === 'teardown_solicitado').length,
      orfaosReconciliados: environments.filter(e => e.status === 'orfao_reconciliado').length,
      falhas: environments.filter(e => e.status === 'falha').length,
      durationMs: this.now() - startedAt,
    })
    return { enabled: true, environments, startedAt, finishedAt: this.now() }
  }

  /** Resolve um projeto: claim nao-bloqueante; senao skip; procesa as linhas sob claim com release em finally. */
  private async reconcileProject(projectSlug: string, rows: AmbienteRow[]): Promise<AmbienteTesteReconciledEntry[]> {
    const leaseKey = ambienteTesteReconcilerResourceKey(projectSlug)
    let acquired: boolean
    try {
      // Uma tentativa, sem retry: lease vivo de outro ciclo/instancia → projeto
      // pulado neste ciclo.
      acquired = await tryAcquireIntegrationLease(this.pool, leaseKey, this.instanceId, this.claimLeaseTtlMs)
    } catch (error) {
      logEvent(this.logger, {
        event: 'ambiente_teste_reconcile_failed', projectSlug, fase: 'claim',
        detail: error instanceof Error ? error.message : String(error),
      })
      return [{ projectSlug, status: 'falha', motivo: 'claim_falhou', detalhe: error instanceof Error ? error.message : String(error) }]
    }
    if (!acquired) {
      logEvent(this.logger, { event: 'ambiente_teste_reconcile_skipped', projectSlug, reason: 'lease_ativo' })
      return [{ projectSlug, status: 'skipped', motivo: 'lease_ativo' }]
    }

    const entries: AmbienteTesteReconciledEntry[] = []
    try {
      for (const row of rows) {
        // Isolamento por ambiente: throw de uma linha vira entry `falha`; as
        // demais seguem no mesmo projeto/ciclo.
        try {
          entries.push(await this.reconcileAmbiente(row))
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          logEvent(this.logger, {
            event: 'ambiente_teste_reconcile_failed', projectSlug,
            funcionalidadeId: Number(row.id), detail,
          })
          entries.push({ projectSlug, funcionalidadeId: Number(row.id), slug: row.slug, status: 'falha', detalhe: detail })
        }
      }
      return entries
    } finally {
      // Claim SEMPRE liberado (sucesso, falha ou throw), apenas o proprio hold;
      // erro de liberacao e logado sem mascarar o resultado.
      try {
        await releaseIntegrationLease(this.pool, leaseKey, this.instanceId)
      } catch (error) {
        this.logger.warn(JSON.stringify({
          event: 'ambiente_teste_reconcile_release_failed', projectSlug,
          detail: error instanceof Error ? error.message : String(error),
        }))
      }
    }
  }

  /** Regras (a)/(b)/(c) para UMA linha de ambiente. Retorna entry estruturada; throws do servico sao capturados pelo chamador. */
  private async reconcileAmbiente(row: AmbienteRow): Promise<AmbienteTesteReconciledEntry> {
    const projectSlug = String(row.project_slug ?? '').trim()
    const id = Number(row.id)
    const base = { projectSlug, funcionalidadeId: id, slug: row.slug }
    const agora = this.now()
    const envStatus = String(row.ambiente_teste_status ?? '')
    const atualizado = toMs(row.ambiente_teste_updated_at)
    const prazoAtual = toMs(row.ambiente_teste_teardown_apos)
    const concluida = row.funcionalidade_status === 'concluida'

    // (c) orfao de operacao: 'subindo'/'derrubando' mais antigo que o timeout
    // do operation → o adaptador da subtarefa 4 consulta o status file remoto
    // e conclui/limpa. updated_at ausente em estado intermediario e anomalia:
    // trata como vencido (nunca deixar estado intermediario permanente).
    if ((envStatus === 'subindo' || envStatus === 'derrubando')
      && (atualizado === null || agora - atualizado >= this.operationTimeoutMs)) {
      const st = await this.service.statusAmbiente(id)
      if (!st.ok) {
        if (st.motivo === 'flag_desligada') return { ...base, status: 'skipped', motivo: 'flag_desativada' }
        return { ...base, status: 'falha', motivo: st.motivo, detalhe: st.detalhe }
      }
      const novoStatus = st.status ?? 'sem_ambiente'
      logEvent(this.logger, {
        event: 'ambiente_teste_orfao_reconciliado', projectSlug, funcionalidadeId: id, slug: row.slug,
        acao: envStatus, resultou_em: novoStatus, reconciliado: st.reconciliado,
      })
      return {
        ...base,
        status: st.reconciliado ? 'orfao_reconciliado' : 'nenhuma_acao',
        motivo: `orfao_${envStatus}:${novoStatus}`,
        ...(st.progresso ? { detalhe: String(st.progresso).slice(0, 400) } : {}),
      }
    }

    // (b) prazo vencido (carencia de (a) vencida ou prazo maximo): derruba.
    if (prazoAtual !== null && prazoAtual <= agora) {
      if (envStatus === 'derrubando') {
        return { ...base, status: 'nenhuma_acao', motivo: 'teardown_em_curso' }
      }
      const motivo = concluida ? 'concluida_carencia' : 'prazo_maximo'
      const res = await this.service.derrubarAmbiente(id, { motivo })
      return this.classifyDerrubada(base, motivo, res)
    }

    if (envStatus === 'derrubando') {
      // Derrubada ja em andamento e prazo ainda vigente: nada a fazer alem da
      // reconciliacao de orfao (c), que cobre o timeout acima.
      return { ...base, status: 'nenhuma_acao', motivo: 'teardown_em_curso' }
    }

    // (a) concluida com ambiente e sem prazo registrado: carencia UMA vez
    // (WHERE teardown_apos IS NULL — reconcile repetido nao empurra o prazo).
    if (concluida && prazoAtual === null) {
      const prazo = new Date(agora + this.graceDays * MS_POR_DIA)
      const [result] = await this.pool.query<ResultSetHeader>(UPDATE_CARENCIA, [prazo, id])
      if (result.affectedRows === 1) {
        logEvent(this.logger, {
          event: 'ambiente_teste_carencia_definida', projectSlug, funcionalidadeId: id, slug: row.slug,
          graceDays: this.graceDays, teardownApos: prazo.toISOString(),
        })
        return { ...base, status: 'carencia_definida', motivo: `grace_${this.graceDays}d` }
      }
      return { ...base, status: 'nenhuma_acao', motivo: 'prazo_ja_registrado' }
    }

    // (b) materializacao do prazo maximo: ambiente vivo sem prazo e funcionalidade
    // ainda em andamento (ou status nao-`concluida`) → ancora na ultima
    // transicao (updated_at ~ subida). Sem updated_at nao ha ancora possivel:
    // deixa para o proximo ciclo (a transicao grava updated_at).
    if (prazoAtual === null && atualizado !== null) {
      const prazo = new Date(atualizado + this.maxAgeDays * MS_POR_DIA)
      const [result] = await this.pool.query<ResultSetHeader>(UPDATE_PRAZO_MAXIMO, [prazo, id, new Date(atualizado)])
      if (result.affectedRows !== 1) {
        return { ...base, status: 'nenhuma_acao', motivo: 'prazo_ja_registrado' }
      }
      if (prazo.getTime() <= agora) {
        // Ambiente ja mais velho que a vida maxima: derruba no mesmo ciclo.
        const res = await this.service.derrubarAmbiente(id, { motivo: 'prazo_maximo' })
        return this.classifyDerrubada(base, 'prazo_maximo', res)
      }
      logEvent(this.logger, {
        event: 'ambiente_teste_prazo_maximo_definido', projectSlug, funcionalidadeId: id, slug: row.slug,
        maxAgeDays: this.maxAgeDays, teardownApos: prazo.toISOString(),
      })
      return { ...base, status: 'prazo_maximo_definido', motivo: `max_age_${this.maxAgeDays}d` }
    }

    return { ...base, status: 'nenhuma_acao' }
  }

  /** Classifica o resultado de `derrubarAmbiente` (subtarefa 4) em entry estruturada. */
  private classifyDerrubada(
    base: { projectSlug: string; funcionalidadeId: number; slug: string },
    motivo: string,
    res: AmbienteDerrubadaResult,
  ): AmbienteTesteReconciledEntry {
    if (res.ok) {
      logEvent(this.logger, {
        event: 'ambiente_teste_teardown_solicitado', projectSlug: base.projectSlug,
        funcionalidadeId: base.funcionalidadeId, slug: base.slug, motivo, emCurso: res.emCurso ?? false,
      })
      return { ...base, status: 'teardown_solicitado', motivo }
    }
    // Corrida benigna: ambiente ja limpo/removido por outro caminho.
    if (res.motivo === 'sem_ambiente' || res.motivo === 'funcionalidade_nao_encontrada') {
      return { ...base, status: 'nenhuma_acao', motivo: res.motivo }
    }
    if (res.motivo === 'flag_desligada') {
      return { ...base, status: 'skipped', motivo: 'flag_desativada' }
    }
    // execucao_remota_falhou & cia.: o servico ja marcou 'erro' quando cabivel;
    // o proximo ciclo reavalia o prazo (vencido → nova tentativa de derrubada).
    logEvent(this.logger, {
      event: 'ambiente_teste_reconcile_failed', projectSlug: base.projectSlug,
      funcionalidadeId: base.funcionalidadeId, fase: 'derrubada', motivo: res.motivo, detail: res.detalhe ?? null,
    })
    return { ...base, status: 'falha', motivo: `derrubada_${res.motivo}`, detalhe: res.detalhe }
  }

  /** Agenda o ciclo periodico; idempotente (nunca duplica timer). */
  start(): void {
    if (this.timer) return
    // `reconcile` carrega a barreira de erro; o void explicito evita unhandled rejection.
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
  }

  /** Cancela o ciclo; idempotente (stop() nunca lanca). */
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
