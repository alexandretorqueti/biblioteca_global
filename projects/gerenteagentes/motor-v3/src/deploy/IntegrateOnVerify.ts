/**
 * Motor-v3 — Integração imediata na base ao verificar (lição 1160/1161, 2026-12-02).
 *
 * Problema resolvido: no fluxo original, o código de uma tarefa só encontra a
 * base no fim do pipeline (compose do lote de deploy, minutos/horas após o
 * `verified`). Duas tarefas que duplicam a mesma entidade (migration no mesmo
 * idx do journal, âncora de string no schema) passam nos gates individuais e
 * explodem tarde como `deploy_pre_gate_member_failed` / `pre_deploy_gate_failed`,
 * travando o pipeline inteiro (incidentes das tarefas 1160/1161).
 *
 * Com esta fase, quando o gate `pre_deploy` do MEMBRO passa e a flag
 * `motor.integration.onVerified` está ativa, o commit de integração é mergeado
 * na base imediatamente (merge --no-ff + push sob o lock natural do consumidor
 * único). O lote de deploy subsequente encontra o commit já ancestral da base
 * (containment existente em `composeBatch`) e apenas promove/deploya o estado
 * da base — sem cherry-pick tardio, sem colisão de lote, sem commit obsoleto.
 *
 * Semântica de falha (trunk-based, acordada com Alexandre em 2026-12-02):
 * - Conflito real de merge  → bloqueio `integration_conflict` (missão do
 *   monitor corrige a branch e re-enfileira; nada é empurrado para a base).
 * - Falha operacional (rede/push) → caminho LEGADO continua responsável pelo
 *   lote (a integração imediata é melhor esforço, nunca bloqueia por isso).
 * - Flag desligada → comportamento idêntico ao histórico (zero risco).
 *
 * A mecânica de git espelha `DeployConsumer.promote()` (a mesma sequência é
 * validada em produção desde 2026-11), mas isolada para não tocar no caminho
 * legado.
 */
import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Chave em `motor_configuracoes`. Ausente/ilegível = desligado (fail-safe). */
export const INTEGRATE_ON_VERIFY_FLAG = 'motor.integration.onVerified'

/**
 * Flag da fila de integrações held (task-p2-1272/2117 — dreno com fila de
 * integração). Ausente/ilegível = desligado (fail-safe): o fluxo de integração
 * permanece byte a byte o histórico.
 */
export const DRAIN_INTEGRATION_QUEUE_FLAG = 'motor.deploy.drain.integrationQueue'

/**
 * Item da fila `motor_held_integrations` (migration 0126). Uma linha por
 * tarefa (UNIQUE `tarefa_id`): a re-aplicação é feita pelo reconciler periódico
 * (escopo de outra subtarefa) na primeira janela livre, já sobre a base nova.
 */
export interface HeldIntegration {
  /** `tarefas.id` (bigint) da tarefa cujo gate pre_deploy passou. */
  tarefaId: number
  /** Subtarefa de entrega, quando o contexto a expõe (nullable na fila). */
  subtarefaId?: number | null
  /** SHA do commit de integração a aplicar na base. */
  integracaoCommit: string
  /** Branch-alvo da integração (`base_branch` do pedido). */
  branchAlvo: string
  /** SHA do commit validado pelo gate pre_deploy (referência da janela). */
  baseCommitEsperada: string
  /** Motivo da espera (truncado por bytes antes de gravar). */
  motivo: string
}

export interface FlagPool {
  query(sql: string, values?: unknown[]): Promise<unknown>
}

/** Aceita os formatos do driver ([rows, fields] ou rows diretas). */
function extractRows(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) {
    const first = result[0]
    if (Array.isArray(first)) return first as Array<Record<string, unknown>>
    if (first && typeof first === 'object' && 'valor' in first) return result as Array<Record<string, unknown>>
  }
  return []
}

/**
 * Lê a flag de integração imediata. Qualquer erro de leitura é tratado como
 * desligado — o pipeline legado assume (fail-safe).
 */
export async function isIntegrateOnVerifyEnabled(pool: FlagPool): Promise<boolean> {
  try {
    const result = await pool.query(
      `SELECT valor FROM motor_configuracoes WHERE chave = ? LIMIT 1`,
      [INTEGRATE_ON_VERIFY_FLAG],
    )
    const value = extractRows(result)[0]?.valor
    if (value == null) return false
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return value !== 0
    return value === 'true' || value === '1'
  } catch {
    return false
  }
}

/**
 * Selo de decisão (função pura para teste): a integração imediata só acontece
 * no gate pre_deploy PASSADO do portador (sem lote composto associado — quando
 * existe lote, o gate é o do commit composto e a promoção é dele).
 */
export function shouldAttemptIntegration(input: {
  flagEnabled: boolean
  gateStatus: string
  hasPendingBatch: boolean
}): boolean {
  return input.flagEnabled && input.gateStatus === 'passed' && !input.hasPendingBatch
}

export interface IntegrateIntoBaseSuccess {
  ok: true
  /** true quando o commit já era ancestral do alvo (idempotência/reuso). */
  alreadyContained: boolean
  /** SHA do commit no alvo após a operação (merge novo ou alvo corrente). */
  targetCommit: string
  /** Alias de compatibilidade: mesmo valor de `targetCommit` (alvo histórico = base). */
  baseCommit: string
}

export interface IntegrateIntoBaseConflict {
  ok: false
  isMergeConflict: true
  conflicts: string[]
  /** Branch-alvo da integração (base quando `targetBranch` omitido). */
  targetBranch: string
  /** SHA do alvo no momento do conflito (HEAD do worktree, pré-merge). */
  targetCommit: string
  /** Alias de compatibilidade: mesmo valor de `targetCommit`. */
  baseCommit: string
  mergeBaseCommit: string
  error: string
}

export interface IntegrateIntoBaseOperationalFailure {
  ok: false
  isMergeConflict: false
  /** Branch-alvo da integração (base quando `targetBranch` omitido). */
  targetBranch: string
  error: string
}

export type IntegrateIntoBaseOutcome =
  | IntegrateIntoBaseSuccess
  | IntegrateIntoBaseConflict
  | IntegrateIntoBaseOperationalFailure

export interface IntegrateIntoBaseOptions {
  repoPath: string
  baseBranch: string
  /**
   * Branch-alvo do merge (GF5: `feat/<slug>` quando a tarefa pertence a uma
   * funcionalidade). Ausente = `baseBranch` — sequência git idêntica ao
   * comportamento histórico.
   */
  targetBranch?: string
  integrationCommit: string
  /** Diretório do worktree temporário de integração. */
  worktreePath: string
  /** Remote do push (monorepo: 'origin'; standalone: gitRemote do projeto). */
  remote: string
  /** Callback opcional: adianta a base local ao origin antes do merge (mesma
   * semântica de `syncBaseBranchWithOrigin` do consumidor legado). */
  syncBase?: () => Promise<void>
}

const SHA_RE = /^[a-f0-9]{7,64}$/i

/**
 * Faz o commit de integração entrar no alvo (`targetBranch`, ou a base quando
 * omitido): fetch/sync (melhor esforço), worktree destacada no alvo,
 * merge --no-ff --no-commit, `diff --check`, commit, push
 * `<remote> HEAD:<alvo>`.
 *
 * Sem `targetBranch`, a sequência de comandos git é byte a byte a do
 * comportamento histórico (alvo = baseBranch).
 *
 * Nunca lança: retorna desfecho estruturado. Em conflito, os campos
 * (`isMergeConflict`, `conflicts`, `targetBranch`, `targetCommit`/`baseCommit`,
 * `mergeBaseCommit`) espelham o erro estruturado de `promote()` para compatibilidade
 * com os detectores do
 * monitor.
 */
export async function integrateCommitIntoBase(
  opts: IntegrateIntoBaseOptions,
): Promise<IntegrateIntoBaseOutcome> {
  const { repoPath, baseBranch, integrationCommit, worktreePath } = opts
  const targetBranch = opts.targetBranch ?? baseBranch
  if (!SHA_RE.test(integrationCommit)) {
    return { ok: false, isMergeConflict: false, targetBranch, error: 'Commit de integração inválido' }
  }
  if (!opts.remote) {
    return { ok: false, isMergeConflict: false, targetBranch, error: 'Integração imediata sem remote configurado' }
  }
  const git = (args: string[], cwd = repoPath) =>
    execFileAsync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 })

  try {
    if (opts.syncBase) await opts.syncBase().catch(() => undefined)

    // Idempotência: se o commit já é ancestral do alvo local, nada a fazer.
    if (await git(['merge-base', '--is-ancestor', integrationCommit, targetBranch]).then(() => true, () => false)) {
      const { stdout } = await git(['rev-parse', targetBranch])
      return { ok: true, alreadyContained: true, targetCommit: stdout.trim(), baseCommit: stdout.trim() }
    }

    // Worktree destacada no alvo. Resíduo de tentativa anterior é limpo antes.
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
    await git(['worktree', 'prune']).catch(() => undefined)
    await git(['worktree', 'add', '--detach', worktreePath, targetBranch])

    try {
      await git(['merge', '--no-ff', '--no-commit', integrationCommit], worktreePath)
      await git(['diff', '--check'], worktreePath)
      await git(['commit', '--no-edit'], worktreePath)
      const { stdout: headOut } = await git(['rev-parse', 'HEAD'], worktreePath)
      const mergedCommit = headOut.trim()
      // Destino totalmente qualificado: de HEAD destacado, git não infere
      // refs/heads/ quando a branch ainda não existe no remoto (feat recém-criada).
      await git(['push', opts.remote, `HEAD:refs/heads/${targetBranch}`], worktreePath)
      return {
        ok: true, alreadyContained: false,
        targetCommit: mergedCommit, baseCommit: mergedCommit,
      }
    } catch (error) {
      const { stdout: conflictOut } = await git(['diff', '--name-only', '--diff-filter=U'], worktreePath)
        .catch(() => ({ stdout: '' }))
      const conflicts = conflictOut.trim().split('\n').filter(Boolean)
      await git(['merge', '--abort'], worktreePath).catch(() => undefined)
      if (conflicts.length > 0) {
        let targetCommit = ''
        let mergeBaseCommit = ''
        try {
          targetCommit = (await git(['rev-parse', 'HEAD'], worktreePath)).stdout.trim()
          mergeBaseCommit = (await git(['merge-base', 'HEAD', integrationCommit], worktreePath)).stdout.trim()
        } catch { /* diagnóstico best-effort */ }
        return {
          ok: false, isMergeConflict: true, conflicts, targetBranch,
          targetCommit, baseCommit: targetCommit, mergeBaseCommit,
          error: `Conflito de merge ao integrar ${integrationCommit.slice(0, 12)} em ${targetBranch}: ${conflicts.join(', ')}`,
        }
      }
      return { ok: false, isMergeConflict: false, targetBranch, error: error instanceof Error ? error.message : String(error) }
    }
  } catch (error) {
    return { ok: false, isMergeConflict: false, targetBranch, error: error instanceof Error ? error.message : String(error) }
  } finally {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
    await git(['worktree', 'prune']).catch(() => undefined)
  }
}
