/**
 * GF17 (§7, task-p2-1176 subtarefa 4) — orquestração sob demanda do ambiente de
 * testes por funcionalidade: subir / status consolidado / derrubar.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §7 e §9 GF17.
 *
 * Invariantes:
 * - NUNCA toca blue/green de produção: o que se orquestra aqui é o compose
 *   project dedicado `biblioteca-test-<slug>` criado por
 *   `scripts/ambiente-teste.sh` (subtarefa 3) no host, via SSH, em processo
 *   destacado (nohup + status/log/pid em /tmp), exatamente no padrão do
 *   RemoteBlueGreenDeployer — o adaptador remoto é injetável (testes stubbam).
 * - Gate `MOTOR_AMBIENTE_TESTE_ENABLED` via `createGovernanceFlagResolver(pool)`
 *   ANTES de qualquer SQL em `funcionalidades` e antes de qualquer SSH: flag
 *   desligada = a funcionalidade não existe para este serviço (o único query
 *   feito é a própria leitura da flag em `motor_configuracoes`).
 * - Claim atômico anti-dup-up: SELECT ... FOR UPDATE +
 *   `UPDATE ... WHERE ambiente_teste_status IS NULL OR ='erro'` — duas chamadas
 *   concorrentes nunca disparam dois `up` para a mesma funcionalidade.
 * - `ambiente_teste_url` só é gravada na reconciliação do status file remoto
 *   com `success` (transição 'subindo' → 'ativo'); falha terminal → 'erro' e a
 *   url permanece NULL. Formato da url == formato do plano (§7/subtarefa 1).
 * - Derrubada: 'derrubando' → processo remoto `down` → na confirmação de
 *   sucesso TODAS as colunas do ambiente são limpas (inclusive url).
 * - Recusas canônicas (sem gravar nada): flag_desligada,
 *   funcionalidade_nao_encontrada (404), funcionalidade_nao_em_andamento,
 *   ambiente_ja_ativo, limite_ambientes, sem_porta_livre, slug_invalido,
 *   branch_nao_resolvivel; sem_ambiente (404) no DELETE; execucao_remota_falhou
 *   marca 'erro' (o motivo/diagnóstico fica no par .status/.log do host,
 *   reexposto pelo GET — migration 0116 não provisionou coluna de motivo).
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import { planejarAmbienteTeste, sanitizarSlugTeste } from './ambiente-teste-plan.js'

const execFileAsync = promisify(execFile)

export const MOTOR_AMBIENTE_TESTE_ENABLED_FLAG = 'MOTOR_AMBIENTE_TESTE_ENABLED'

/** Motivos canônicos de recusa (resposta HTTP 400; 404 nos marcados). */
export type AmbienteMotivo =
  | 'flag_desligada'
  | 'funcionalidade_nao_encontrada' // 404
  | 'funcionalidade_nao_em_andamento'
  | 'ambiente_ja_ativo'
  | 'sem_ambiente' // 404
  | 'limite_ambientes'
  | 'sem_porta_livre'
  | 'slug_invalido'
  | 'branch_nao_resolvivel'
  | 'execucao_remota_falhou'

export type AmbienteStatus = 'subindo' | 'ativo' | 'derrubando' | 'erro'

// ---------------------------------------------------------------------------
// Adaptador remoto (interface + implementação SSH no padrão do deployer)
// ---------------------------------------------------------------------------

export interface AmbienteTesteRemoteHandle {
  pid: string
  statusPath: string
  logPath: string
}

export interface AmbienteTesteRemoteStatus {
  state: 'active' | 'success' | 'failed' | 'absent' | 'invalid'
  status: string | null
  diagnostic: string | null
}

export interface AmbienteTesteUpInput {
  /** Slug JÁ sanitizado (domínio do script: ^[a-z0-9][a-z0-9_-]{0,46}$). */
  slug: string
  hostRepoRoot: string
  scriptPath: string
  portaApi: number
  portaFront: number
  mysqlHost: string
  mysqlPort: string
}

export interface AmbienteTesteDownInput {
  slug: string
  hostRepoRoot: string
  scriptPath: string
}

/**
 * Surface que o serviço usa do host. `readStatus(slug, action)` é keyed pelo
 * slug (os caminhos em /tmp são determinísticos), então a reconciliação do GET
 * sobrevive a restart do motor — não depende de handle em memória.
 */
export interface IAmbienteTesteRemote {
  resolveBranchSha(input: { branch: string; hostRepoRoot: string }): Promise<string | null>
  startUp(input: AmbienteTesteUpInput): Promise<AmbienteTesteRemoteHandle>
  startDown(input: AmbienteTesteDownInput): Promise<AmbienteTesteRemoteHandle>
  readStatus(slug: string, action: 'up' | 'down'): Promise<AmbienteTesteRemoteStatus>
}

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,46}$/
const SHA_RE = /^[0-9a-f]{7,64}$/

function quote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

/** `/tmp/biblioteca-global-amb-<slug>-(up|down).<ext>` — nunca outro caminho.
 * O diretório base pode ser isolado via `MOTOR_AMBIENTE_REMOTE_STATE_DIR`
 * (default `/tmp`, comportamento de produção inalterado). Existe para os
 * e2e que rodam o wrapper real: sem isolamento, execuções concorrentes do
 * MESMO teste (gates pre_deploy paralelos em worktrees distintos) colidem
 * nos arquivos fixos status/pid/log — o `rm -f` de um start apaga o status
 * terminal do outro ('absent' → 'erro') ou um success alheio confirma
 * 'ativo' antes do script próprio rodar (listeners vazios). Incidente
 * gate 4415 / tarefa 1547 (2027-01-02, 3 suíte simultâneas). */
export function ambienteRemotePaths(slug: string, action: 'up' | 'down'): {
  statusPath: string
  logPath: string
  pidPath: string
} {
  if (!SAFE_SLUG_RE.test(slug)) throw new Error(`slug de ambiente inválido: ${slug}`)
  const dir = (process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR || '/tmp').replace(/\/+$/, '') || '/tmp'
  const base = `${dir}/biblioteca-global-amb-${slug}-${action}`
  return { statusPath: `${base}.status`, logPath: `${base}.log`, pidPath: `${base}.pid` }
}

/**
 * Adaptador de infraestrutura: SSH + quoting nunca vazam para o serviço.
 * Mesmas variáveis do deploy blue/green (mesmo host) — `MOTOR_DEPLOY_SSH_TARGET`,
 * `MOTOR_DEPLOY_SSH_IDENTITY`, `MOTOR_DEPLOY_SSH_TIMEOUT_MS`. O parâmetro
 * `exec` (injetável) existe para o teste e2e rodar o script REAL localmente
 * com docker/ss/curl/npm stubados no PATH, sem abrir mão do wrapper real de
 * status/log/pid.
 */
export class RemoteAmbienteTesteDeployer implements IAmbienteTesteRemote {
  private readonly sshTarget: string | undefined
  private readonly sshIdentity: string
  private readonly timeoutMs: number

  constructor(
    sshTarget = process.env.MOTOR_DEPLOY_SSH_TARGET,
    sshIdentity = process.env.MOTOR_DEPLOY_SSH_IDENTITY || '/root/.ssh/id_ed25519',
    timeoutMs = Number(process.env.MOTOR_DEPLOY_SSH_TIMEOUT_MS || 15_000),
    private readonly exec?: (command: string) => Promise<{ stdout: string }>,
  ) {
    this.sshTarget = sshTarget
    this.sshIdentity = sshIdentity
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000
  }

  /** `feat/<slug>` no host: fetch best-effort (padrão GF11) + rev-parse. */
  async resolveBranchSha(input: { branch: string; hostRepoRoot: string }): Promise<string | null> {
    if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(input.branch)) return null
    const { stdout } = await this.ssh(
      `git -C ${quote(input.hostRepoRoot)} fetch --quiet origin ${quote(input.branch)} 2>/dev/null; ` +
        `(git -C ${quote(input.hostRepoRoot)} rev-parse --verify ${quote(`refs/remotes/origin/${input.branch}`)} 2>/dev/null ` +
        `|| git -C ${quote(input.hostRepoRoot)} rev-parse --verify ${quote(input.branch)} 2>/dev/null) || true`,
    )
    const sha = stdout.trim().split('\n').pop()?.trim() ?? ''
    return SHA_RE.test(sha) ? sha : null
  }

  async startUp(input: AmbienteTesteUpInput): Promise<AmbienteTesteRemoteHandle> {
    const script = this.resolveScript(input.hostRepoRoot, input.scriptPath)
    const command =
      `bash ${quote(script)} up ${quote(input.slug)} ${quote(input.hostRepoRoot)} ` +
      `${input.portaApi} ${input.portaFront} ${quote(input.mysqlHost)} ${quote(input.mysqlPort)}`
    return this.startDetached(input.slug, 'up', command)
  }

  async startDown(input: AmbienteTesteDownInput): Promise<AmbienteTesteRemoteHandle> {
    const script = this.resolveScript(input.hostRepoRoot, input.scriptPath)
    const command = `bash ${quote(script)} down ${quote(input.slug)}`
    return this.startDetached(input.slug, 'down', command)
  }

  /**
   * Lê o triplo `process=/status=/log=` no host (padrão do deployer): o status
   * file é a fonte terminal (success | failed:<code>); o pid file (regravado a
   * cada start) diz se ainda há processo em voo.
   */
  async readStatus(slug: string, action: 'up' | 'down'): Promise<AmbienteTesteRemoteStatus> {
    const { statusPath, logPath, pidPath } = ambienteRemotePaths(slug, action)
    const probe =
      `printf 'process='; ` +
      `if [ -f ${quote(pidPath)} ] && kill -0 "$(cat ${quote(pidPath)} 2>/dev/null)" 2>/dev/null; ` +
      `then printf 'active'; else printf 'absent'; fi; ` +
      `printf '\\nstatus='; if [ -f ${quote(statusPath)} ]; then cat ${quote(statusPath)}; fi; ` +
      `printf '\\nlog='; if [ -f ${quote(logPath)} ]; then tail -n 40 ${quote(logPath)}; fi`
    const { stdout } = await this.ssh(probe)
    const processState = stdout.match(/(?:^|\n)process=([^\n]*)/)?.[1]?.trim() ?? 'absent'
    const rawStatus = stdout.match(/(?:^|\n)status=([^\n]*)/)?.[1]?.trim() || null
    const rawLog = stdout.match(/(?:^|\n)log=([\s\S]*)/)?.[1] ?? ''
    const diagnostic = rawLog.trim() ? rawLog.trim().slice(-2000) : null
    if (rawStatus === 'success') return { state: 'success', status: 'success', diagnostic }
    if (/^failed:[1-9]\d*$/.test(rawStatus ?? '')) {
      return { state: 'failed', status: rawStatus as `failed:${number}`, diagnostic }
    }
    if (processState === 'active') {
      return {
        state: 'active',
        status: null,
        diagnostic: diagnostic || (rawStatus ? `status ainda não terminal: ${rawStatus}` : null),
      }
    }
    if (!rawStatus) return { state: 'absent', status: null, diagnostic: diagnostic || 'processo remoto ausente sem status terminal' }
    return { state: 'invalid', status: rawStatus, diagnostic: diagnostic || `status remoto inválido: ${rawStatus}` }
  }

  private resolveScript(hostRepoRoot: string, scriptPath: string): string {
    return scriptPath.startsWith('/') ? scriptPath : `${hostRepoRoot.replace(/\/+$/, '')}/${scriptPath}`
  }

  /** Disco destacado: wrapper grava status terminal e pid file; stdout = pid. */
  private async startDetached(
    slug: string,
    action: 'up' | 'down',
    command: string,
  ): Promise<AmbienteTesteRemoteHandle> {
    const { statusPath, logPath, pidPath } = ambienteRemotePaths(slug, action)
    const wrapped =
      `(${command}; code=$?; if [ $code -eq 0 ]; then status=success; else status=failed:$code; fi; ` +
      `printf '%s' "$status" > ${quote(statusPath)}; exit $code)`
    // Limpeza ANTES do background, no mesmo shell: entre o start e a primeira
    // leitura nunca pode sobrar status/pid de um ciclo anterior (janela de
    // corrida que confirmaria/falharia o ambiente errado).
    const launch =
      `rm -f ${quote(statusPath)} ${quote(pidPath)}; ` +
      `nohup bash -lc ${quote(wrapped)} > ${quote(logPath)} 2>&1 < /dev/null & pid=$!; ` +
      `printf '%s' "$pid" > ${quote(pidPath)}; echo "$pid"`
    const { stdout } = await this.ssh(launch)
    const pid = stdout.trim().split('\n').pop()?.trim() ?? ''
    if (!/^\d+$/.test(pid)) throw new Error(`pid remoto inválido ao iniciar ${action} do ambiente`)
    return { pid, statusPath, logPath }
  }

  private async ssh(command: string): Promise<{ stdout: string }> {
    if (this.exec) return this.exec(command)
    if (!this.sshTarget) throw new Error('MOTOR_DEPLOY_SSH_TARGET não configurado')
    return execFileAsync(
      'ssh',
      [
        '-i', this.sshIdentity,
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'UserKnownHostsFile=/root/.ssh/known_hosts',
        '-o', 'ConnectTimeout=10',
        this.sshTarget,
        command,
      ],
      { encoding: 'utf8', timeout: this.timeoutMs },
    )
  }
}

// ---------------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------------

export interface AmbienteTesteServicoConfig {
  basePort: number
  rangeMax: number
  urlHost: string
  maxAtivos: number
  hostRepoRoot: string
  scriptPath: string
  mysqlHost: string
  mysqlPort: string
}

export interface AmbienteTesteServiceDeps {
  flagResolver?: (key: string) => Promise<boolean>
  remote?: IAmbienteTesteRemote
  config?: Partial<AmbienteTesteServicoConfig>
  logger?: { info: (msg: string) => void; warn: (msg: string) => void }
}

export type AmbienteResultado<T> = ({ ok: true } & T) | { ok: false; motivo: AmbienteMotivo; detalhe?: string }

export type AmbienteSubidaResult = AmbienteResultado<{
  status: 'subindo'
  ambiente: {
    funcionalidadeId: number
    slug: string
    portaApi: number
    portaFront: number
    composeProject: string
    commit: string
    url: null
  }
}>

export type AmbienteDerrubadaResult = AmbienteResultado<{
  status: 'derrubando'
  emCurso?: boolean
}>

export type AmbienteStatusResult = AmbienteResultado<{
  funcionalidadeId: number
  slug: string
  /** null = sem ambiente registrado. */
  status: AmbienteStatus | null
  url: string | null
  portaApi: number | null
  portaFront: number | null
  composeProject: string | null
  commit: string | null
  /** diagnóstico do processo remoto em estados não terminais / 'erro'. */
  progresso: string | null
  /** true quando este GET reconciliou o estado persistido. */
  reconciliado: boolean
}>

interface FuncionalidadeAmbienteRow extends RowDataPacket {
  id: number
  slug: string
  status: string
  ambiente_teste_url: string | null
  ambiente_teste_status: AmbienteStatus | null
  ambiente_teste_porta_api: number | null
  ambiente_teste_porta_front: number | null
  ambiente_teste_compose_project: string | null
  ambiente_teste_commit: string | null
}

// SQL canônico — colunas da migration 0116 (schema.ts funcionalidades).
const SELECT_FUNCIONALIDADE_FOR_UPDATE =
  `SELECT id, slug, status, ambiente_teste_url, ambiente_teste_status, ` +
  `ambiente_teste_porta_api, ambiente_teste_porta_front, ambiente_teste_compose_project, ambiente_teste_commit ` +
  `FROM funcionalidades WHERE id = ? FOR UPDATE`

const SELECT_FUNCIONALIDADE = SELECT_FUNCIONALIDADE_FOR_UPDATE.replace(' FOR UPDATE', '')

const SELECT_PORTAS_ATIVAS =
  `SELECT ambiente_teste_porta_api, ambiente_teste_porta_front FROM funcionalidades ` +
  `WHERE ambiente_teste_status IN ('subindo','ativo','derrubando') AND id <> ?`

const UPDATE_CLAIM_UP =
  `UPDATE funcionalidades SET ambiente_teste_status = 'subindo', ` +
  `ambiente_teste_porta_api = ?, ambiente_teste_porta_front = ?, ` +
  `ambiente_teste_compose_project = ?, ambiente_teste_commit = ?, ` +
  `ambiente_teste_updated_at = NOW() ` +
  `WHERE id = ? AND (ambiente_teste_status IS NULL OR ambiente_teste_status = 'erro')`

const UPDATE_CONFIRMAR_ATIVO =
  `UPDATE funcionalidades SET ambiente_teste_status = 'ativo', ambiente_teste_url = ?, ` +
  `ambiente_teste_updated_at = NOW() WHERE id = ? AND ambiente_teste_status = 'subindo'`

const UPDATE_MARCAR_ERRO =
  `UPDATE funcionalidades SET ambiente_teste_status = 'erro', ambiente_teste_updated_at = NOW() ` +
  `WHERE id = ? AND ambiente_teste_status = ?`

const UPDATE_CLAIM_DOWN =
  `UPDATE funcionalidades SET ambiente_teste_status = 'derrubando', ambiente_teste_updated_at = NOW() ` +
  `WHERE id = ? AND ambiente_teste_status IN ('subindo','ativo','erro')`

const UPDATE_LIMPAR_AMBIENTE =
  `UPDATE funcionalidades SET ambiente_teste_url = NULL, ambiente_teste_status = NULL, ` +
  `ambiente_teste_porta_api = NULL, ambiente_teste_porta_front = NULL, ` +
  `ambiente_teste_compose_project = NULL, ambiente_teste_commit = NULL, ` +
  `ambiente_teste_teardown_apos = NULL, ambiente_teste_updated_at = NULL ` +
  `WHERE id = ? AND ambiente_teste_status = 'derrubando'`

function envInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

/**
 * Ambiente de testes sob demanda (GF17). Recebe o pool do motor (mesmo padrão
 * feature-sync-exec: funções/métodos com pool injetado, flags via
 * createGovernanceFlagResolver, sem ORM). O adaptador remoto é injetável para
 * testes determinísticos (pool stateful + ssh stubbed).
 */
export class AmbienteTesteService {
  private readonly pool: Pool
  private readonly flagResolver: (key: string) => Promise<boolean>
  private readonly remote: IAmbienteTesteRemote
  readonly config: AmbienteTesteServicoConfig
  private readonly logger: { info: (msg: string) => void; warn: (msg: string) => void }

  constructor(pool: Pool, deps: AmbienteTesteServiceDeps = {}) {
    this.pool = pool
    this.flagResolver = deps.flagResolver ?? createGovernanceFlagResolver(pool)
    this.remote = deps.remote ?? new RemoteAmbienteTesteDeployer()
    const cfg = deps.config ?? {}
    this.config = {
      basePort: cfg.basePort ?? envInt(process.env.MOTOR_AMBIENTE_TESTE_BASE_PORT, 3200),
      rangeMax: cfg.rangeMax ?? envInt(process.env.MOTOR_AMBIENTE_TESTE_RANGE_MAX, 3299),
      urlHost: cfg.urlHost ?? (process.env.MOTOR_AMBIENTE_TESTE_URL_HOST || 'host.docker.internal'),
      maxAtivos: cfg.maxAtivos ?? envInt(process.env.MOTOR_AMBIENTE_TESTE_MAX_ATIVOS, 3),
      hostRepoRoot: cfg.hostRepoRoot ?? (process.env.DEPLOY_REPO_HOST || '/home/alexandre/codigofonte/biblioteca-global'),
      scriptPath: cfg.scriptPath ?? (process.env.MOTOR_AMBIENTE_TESTE_SCRIPT || 'projects/gerenteagentes/scripts/ambiente-teste.sh'),
      mysqlHost: cfg.mysqlHost ?? (process.env.MOTOR_AMBIENTE_TESTE_MYSQL_HOST || 'host.docker.internal'),
      mysqlPort: cfg.mysqlPort ?? (process.env.MOTOR_AMBIENTE_TESTE_MYSQL_PORT || '3308'),
    }
    this.logger = deps.logger ?? {
      info: (msg) => console.log(`[ambiente-teste] ${msg}`),
      warn: (msg) => console.warn(`[ambiente-teste] ${msg}`),
    }
  }

  /** URL do ambiente no mesmo formato do plano (`http://<urlHost>:<front>/`). */
  urlDoAmbiente(portaFront: number): string {
    return `http://${this.config.urlHost}:${portaFront}/`
  }

  /**
   * Sobe o ambiente dedicado da funcionalidade. Precondições (na ordem, todas
   * recusadas SEM gravar nada): flag ligada → funcionalidade existe (404) →
   * `em_andamento` → sem ambiente em voo/ativo → branch `feat/<slug>`
   * resolvível → plano de portas viável (limite_ambientes/sem_porta_livre) →
   * claim atômico. Depois do claim dispara o `up` destacado no host e devolve
   * 'subindo' imediatamente; a url só chega com a reconciliação do GET.
   */
  async subirAmbiente(funcionalidadeId: number): Promise<AmbienteSubidaResult> {
    if (!(await this.flagResolver(MOTOR_AMBIENTE_TESTE_ENABLED_FLAG))) {
      return { ok: false, motivo: 'flag_desligada' }
    }
    if (!Number.isSafeInteger(funcionalidadeId) || funcionalidadeId <= 0) {
      return { ok: false, motivo: 'funcionalidade_nao_encontrada' }
    }

    const conn = await this.pool.getConnection()
    let claim: { slug: string; slugSanitizado: string; portaApi: number; portaFront: number; composeProject: string; commit: string } | null = null
    try {
      await conn.beginTransaction()
      const [rows] = await conn.query<FuncionalidadeAmbienteRow[]>(SELECT_FUNCIONALIDADE_FOR_UPDATE, [funcionalidadeId])
      const row = rows[0]
      if (!row) {
        await conn.rollback()
        return { ok: false, motivo: 'funcionalidade_nao_encontrada' }
      }
      if (row.status !== 'em_andamento') {
        await conn.rollback()
        return { ok: false, motivo: 'funcionalidade_nao_em_andamento' }
      }
      if (row.ambiente_teste_status === 'subindo' || row.ambiente_teste_status === 'ativo' || row.ambiente_teste_status === 'derrubando') {
        await conn.rollback()
        return { ok: false, motivo: 'ambiente_ja_ativo' }
      }

      const branch = `feat/${row.slug}`
      const commit = await this.remote.resolveBranchSha({ branch, hostRepoRoot: this.config.hostRepoRoot })
      if (!commit) {
        await conn.rollback()
        return { ok: false, motivo: 'branch_nao_resolvivel', detalhe: branch }
      }

      const [reservas] = await conn.query<RowDataPacket[]>(SELECT_PORTAS_ATIVAS, [funcionalidadeId])
      const portasReservadas: number[] = []
      for (const r of reservas) {
        const a = Number(r.ambiente_teste_porta_api)
        const f = Number(r.ambiente_teste_porta_front)
        if (Number.isFinite(a)) portasReservadas.push(a)
        if (Number.isFinite(f)) portasReservadas.push(f)
      }

      const slugSanitizado = sanitizarSlugTeste(row.slug)
      const plano = planejarAmbienteTeste({
        slug: row.slug,
        funcionalidadeId,
        portasReservadas,
        config: {
          basePort: this.config.basePort,
          rangeMax: this.config.rangeMax,
          urlHost: this.config.urlHost,
          maxAtivos: this.config.maxAtivos,
        },
      })
      if (!plano.ok || plano.portaApi === null || plano.portaFront === null || !slugSanitizado) {
        await conn.rollback()
        return { ok: false, motivo: plano.motivo ?? 'sem_porta_livre' }
      }

      const [result] = await conn.query<ResultSetHeader>(UPDATE_CLAIM_UP, [
        plano.portaApi,
        plano.portaFront,
        plano.composeProject,
        commit,
        funcionalidadeId,
      ])
      if (result.affectedRows !== 1) {
        // Corrida sob o mesmo lock não deveria alcançar aqui; guarda de
        // profundidade: duas subidas nunca partem do mesmo claim.
        await conn.rollback()
        return { ok: false, motivo: 'ambiente_ja_ativo' }
      }
      await conn.commit()
      claim = {
        slug: row.slug,
        slugSanitizado,
        portaApi: plano.portaApi,
        portaFront: plano.portaFront,
        composeProject: plano.composeProject,
        commit,
      }
    } catch (error) {
      try { await conn.rollback() } catch { /* melhor esforço */ }
      throw error
    } finally {
      conn.release()
    }

    // Já confirmado (claim + portas + commit registrados): o `up` roda fora da
    // transação. Falha de dispara → 'erro' persistido, url continua NULL.
    try {
      const handle = await this.remote.startUp({
        slug: claim.slugSanitizado,
        hostRepoRoot: this.config.hostRepoRoot,
        scriptPath: this.config.scriptPath,
        portaApi: claim.portaApi,
        portaFront: claim.portaFront,
        mysqlHost: this.config.mysqlHost,
        mysqlPort: this.config.mysqlPort,
      })
      this.logger.info(
        `subida disparada func=${funcionalidadeId} slug=${claim.slugSanitizado} ` +
        `compose=${claim.composeProject} portas=${claim.portaApi}/${claim.portaFront} pid=${handle.pid}`,
      )
    } catch (error) {
      const detalhe = error instanceof Error ? error.message : String(error)
      this.logger.warn(`execucao_remota_falhou ao disparar up func=${funcionalidadeId}: ${detalhe}`)
      await this.pool.query<ResultSetHeader>(UPDATE_MARCAR_ERRO, [funcionalidadeId, 'subindo'])
      return { ok: false, motivo: 'execucao_remota_falhou', detalhe }
    }

    return {
      ok: true,
      status: 'subindo',
      ambiente: {
        funcionalidadeId,
        slug: claim.slug,
        portaApi: claim.portaApi,
        portaFront: claim.portaFront,
        composeProject: claim.composeProject,
        commit: claim.commit,
        url: null,
      },
    }
  }

  /**
   * Derruba o ambiente sob demanda. Aceita 'subindo'/'ativo'/'erro' (claim
   * atômico → 'derrubando') e é idempotente em 'derrubando' (não re-dispara o
   * `down`). A limpeza das colunas acontece na confirmação do GET.
   */
  async derrubarAmbiente(
    funcionalidadeId: number,
    opts: { motivo?: string } = {},
  ): Promise<AmbienteDerrubadaResult> {
    if (!(await this.flagResolver(MOTOR_AMBIENTE_TESTE_ENABLED_FLAG))) {
      return { ok: false, motivo: 'flag_desligada' }
    }
    const conn = await this.pool.getConnection()
    let slugSanitizado: string | null = null
    let emCurso = false
    try {
      await conn.beginTransaction()
      const [rows] = await conn.query<FuncionalidadeAmbienteRow[]>(SELECT_FUNCIONALIDADE_FOR_UPDATE, [funcionalidadeId])
      const row = rows[0]
      if (!row) {
        await conn.rollback()
        return { ok: false, motivo: 'funcionalidade_nao_encontrada' }
      }
      if (!row.ambiente_teste_status) {
        await conn.rollback()
        return { ok: false, motivo: 'sem_ambiente' }
      }
      slugSanitizado = sanitizarSlugTeste(row.slug)
      if (!slugSanitizado) {
        await conn.rollback()
        return { ok: false, motivo: 'slug_invalido' }
      }
      if (row.ambiente_teste_status === 'derrubando') {
        await conn.rollback()
        emCurso = true
      } else {
        const [result] = await conn.query<ResultSetHeader>(UPDATE_CLAIM_DOWN, [funcionalidadeId])
        if (result.affectedRows !== 1) {
          await conn.rollback()
          return { ok: false, motivo: 'sem_ambiente' }
        }
        await conn.commit()
      }
    } catch (error) {
      try { await conn.rollback() } catch { /* melhor esforço */ }
      throw error
    } finally {
      conn.release()
    }

    if (emCurso) {
      return { ok: true, status: 'derrubando', emCurso: true }
    }

    try {
      const handle = await this.remote.startDown({
        slug: slugSanitizado!,
        hostRepoRoot: this.config.hostRepoRoot,
        scriptPath: this.config.scriptPath,
      })
      this.logger.info(
        `derrubada disparada func=${funcionalidadeId} motivo=${opts.motivo ?? 'usuario'} slug=${slugSanitizado!} pid=${handle.pid}`,
      )
    } catch (error) {
      const detalhe = error instanceof Error ? error.message : String(error)
      this.logger.warn(`execucao_remota_falhou ao disparar down func=${funcionalidadeId}: ${detalhe}`)
      await this.pool.query<ResultSetHeader>(UPDATE_MARCAR_ERRO, [funcionalidadeId, 'derrubando'])
      return { ok: false, motivo: 'execucao_remota_falhou', detalhe }
    }
    return { ok: true, status: 'derrubando' }
  }

  /**
   * Estado consolidado do ambiente. Para estados não terminais ('subindo',
   * 'derrubando') consulta o status file remoto e RECONCILIA o estado
   * persistido (subindo→ativo+url / →erro; derrubando→limpeza total / →erro).
   * Falha transitória de leitura (ssh) NÃO transiciona — devolve o estado
   * atual com progresso null.
   */
  async statusAmbiente(funcionalidadeId: number): Promise<AmbienteStatusResult> {
    if (!(await this.flagResolver(MOTOR_AMBIENTE_TESTE_ENABLED_FLAG))) {
      return { ok: false, motivo: 'flag_desligada' }
    }
    const [rows] = await this.pool.query<FuncionalidadeAmbienteRow[]>(SELECT_FUNCIONALIDADE, [funcionalidadeId])
    const row = rows[0]
    if (!row) return { ok: false, motivo: 'funcionalidade_nao_encontrada' }

    const base = {
      funcionalidadeId: Number(row.id),
      slug: row.slug,
      url: row.ambiente_teste_url ?? null,
      portaApi: row.ambiente_teste_porta_api ?? null,
      portaFront: row.ambiente_teste_porta_front ?? null,
      composeProject: row.ambiente_teste_compose_project ?? null,
      commit: row.ambiente_teste_commit ?? null,
    }
    const status = row.ambiente_teste_status
    if (!status) {
      return { ok: true, ...base, status: null, progresso: null, reconciliado: false }
    }
    if (status === 'ativo') {
      return { ok: true, ...base, status, progresso: null, reconciliado: false }
    }
    if (status === 'erro') {
      // O motivo vive no par .status/.log do host (schema 0116 não tem coluna
      // de motivo): reexpor best-effort, sem transicionar nada.
      const leitura = await this.lerRemote(sanitizarSlugTeste(row.slug), 'up')
      return { ok: true, ...base, status, progresso: leitura?.diagnostic ?? null, reconciliado: false }
    }

    const slugSanitizado = sanitizarSlugTeste(row.slug)
    if (status === 'subindo') {
      const leitura = await this.lerRemote(slugSanitizado, 'up')
      if (!leitura) {
        return { ok: true, ...base, status, progresso: null, reconciliado: false }
      }
      if (leitura.state === 'success') {
        const url = base.portaFront !== null ? this.urlDoAmbiente(Number(base.portaFront)) : null
        const [result] = await this.pool.query<ResultSetHeader>(UPDATE_CONFIRMAR_ATIVO, [url, funcionalidadeId])
        this.logger.info(`ambiente ATIVO func=${funcionalidadeId} url=${url} confirmado=${result.affectedRows === 1}`)
        return { ok: true, ...base, url, status: 'ativo', progresso: null, reconciliado: true }
      }
      if (leitura.state === 'failed' || leitura.state === 'absent' || leitura.state === 'invalid') {
        await this.pool.query<ResultSetHeader>(UPDATE_MARCAR_ERRO, [funcionalidadeId, 'subindo'])
        this.logger.warn(
          `ambiente ERRO func=${funcionalidadeId} status=${leitura.status ?? 'absent'} — ` +
          `motivo persistido no arquivo remoto (up): ${leitura.diagnostic ? 'diagnóstico disponível' : 'sem log'}`,
        )
        return { ok: true, ...base, url: null, status: 'erro', progresso: leitura.diagnostic, reconciliado: true }
      }
      return { ok: true, ...base, status, progresso: leitura.diagnostic, reconciliado: false }
    }

    // status === 'derrubando'
    const leitura = await this.lerRemote(slugSanitizado, 'down')
    if (!leitura) {
      return { ok: true, ...base, status, progresso: null, reconciliado: false }
    }
    if (leitura.state === 'success') {
      await this.pool.query<ResultSetHeader>(UPDATE_LIMPAR_AMBIENTE, [funcionalidadeId])
      this.logger.info(`ambiente derrubado func=${funcionalidadeId} — colunas limpas`)
      return {
        ok: true,
        funcionalidadeId: base.funcionalidadeId,
        slug: base.slug,
        status: null,
        url: null,
        portaApi: null,
        portaFront: null,
        composeProject: null,
        commit: null,
        progresso: null,
        reconciliado: true,
      }
    }
    if (leitura.state === 'failed' || leitura.state === 'absent' || leitura.state === 'invalid') {
      await this.pool.query<ResultSetHeader>(UPDATE_MARCAR_ERRO, [funcionalidadeId, 'derrubando'])
      this.logger.warn(`derrubada falhou func=${funcionalidadeId} status=${leitura.status ?? 'absent'} — colunas preservadas para retry`)
      return { ok: true, ...base, status: 'erro', progresso: leitura.diagnostic, reconciliado: true }
    }
    return { ok: true, ...base, status, progresso: leitura.diagnostic, reconciliado: false }
  }

  /** Leitura remota tolerante a falha transitória (null = não transicionar). */
  private async lerRemote(slug: string, action: 'up' | 'down'): Promise<AmbienteTesteRemoteStatus | null> {
    if (!slug) return null
    try {
      return await this.remote.readStatus(slug, action)
    } catch (error) {
      this.logger.warn(`leitura de status remoto indisponível (slug=${slug} ${action}): ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
}
