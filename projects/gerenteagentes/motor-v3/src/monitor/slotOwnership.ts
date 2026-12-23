import type { Pool } from 'mysql2/promise'

// Primitiva canônica de dedupe por marcador no chat da tarefa (mesmo canal dos alertas do Monitor).
import { insertDeduplicatedChatMessage } from '../execution/blockerChatAlert.js'

/**
 * Blindagem do deploy blue/green (tarefa blindagem-deploy-slots-1, subtarefa 3)
 * — M3: vigilância de posse dos slots no host. Incidente 2026-12-22 (deploy_requests
 * 666/1336 e 667/1335): um compose cru sem protocolo blue/green sentou a stack legada
 * nas portas do par ({API,MOTOR,WEB} = blue 3003/3010/5174 · green 3004/3011/5175) e
 * ainda assumiu a liderança do motor (`motor_queue_leadership`), travando todos os
 * deploys com "Bind for 0.0.0.0:3003 already allocated" por horas até correção manual.
 *
 * Este ciclo verifica periodicamente duas invariantes de posse e alerta quando são
 * violadas — SEM QUALQUER auto-ação sobre containers/portas/lease (não para container,
 * não reescreve o state file, não tenta reclaim):
 *
 * - (a) POSSE DE PORTAS: todo container publicado em qualquer porta do par precisa ter
 *   label `com.docker.compose.project ∈ {biblioteca-blue, biblioteca-green}`. Intruso ⇒
 *   alerta nomeado (container, projeto, porta). Um container cujo projeto compose é do
 *   par mas publica portas das DUAS cores ao mesmo tempo também é violação nomeada
 *   (identidade de cor); residual de UM slot em portas da outra cor NÃO é intrusão — quem
 *   trata residuais no momento do deploy é o preflight M2. Container sem nenhuma porta
 *   publicada fica fora deste check (docker ps só lista published ports; o holder real pode
 *   ser outro processo na máquina).
 * - (b) HOLDER DO LEASE NA COR ATIVA: lê-se `motor_queue_leadership` (key 'motor-queues',
 *   SQL direto no pool do motor) e cruza-se o sufixo `@<hostname>` do holder_id com os
 *   hostnames reportados pelos containers dos slots (`docker inspect .Config.Hostname`,
 *   obtidos pela MESMA via SSH), contra a cor `active=` do state file blue-green-state
 *   lido por SSH no host. Holder cujo hostname não pertence a NENHUM container da cor
 *   ativa ⇒ alerta nomeado. State file ausente/vazio/ilegível ⇒ tratado como 'none' SEM
 *   crash (sem referência declarada não há violação afirmável além do próprio log). Lease
 *   ausente/formato inesperado ⇒ fora do escopo do alerta (nada em posse). Probe de
 *   hostnames falho ou par de slots totalmente invisível ⇒ adia silenciosamente, nunca
 *   alerta falso.
 *
 * Transporte: SSH canônico do motor para o host que roda o docker — mesmas envs do
 * RemoteBlueGreenDeployer (`MOTOR_DEPLOY_SSH_TARGET`, `MOTOR_DEPLOY_SSH_IDENTITY`, padrão
 * BatchMode; o compose raiz já repassa as duas ao serviço api, ~l.106/107 — passagem já
 * presente, nada a adicionar). Nenhum docker.sock montado, nenhuma dependência nova. Falha
 * de transporte ⇒ loga e ADIA silenciosamente (nunca alerta falso, nunca derruba o loop nem
 * o boot). Sem alvo configurado ou sem pool ⇒ inabitado com log explícito único por ciclo.
 * Pool: sempre injetado pelo start.ts (mesmo DB_CONFIG do processo); o fallback interno só
 * existe para testes/uso isolado e espelha DB_CONFIG (~l.83) com MYSQL_* genérico.
 *
 * Canal do alerta (decisão tarefa 1043): chat da tarefa operacional — external id via
 * `MOTOR_SLOT_WATCHDOG_TASK_EXTERNAL_ID` (default 'task-p1-1336', a tarefa-mãe do incidente)
 * resolvido por SQL (`tarefas.external_id`) + fallback conservador para a missão mais recente
 * com bloqueio aberto quando a externa não resolve. Dedupe por marcador estável
 * `[motor-v3:slot-watchdog:<kind>:<digest>]` via insertDeduplicatedChatMessage + evento
 * estruturado `slot_ownership_violated` no TaskEventSink quando injetado. O digest cobre
 * kind+detalhes estruturais SEM timestamp — violação repetida NÃO duplica mensagem; violação
 * nova/reaparecida gera marcador novo. Alerta é melhor-esforço: falha de gravação é isolada e
 * logada, jamais derruba a passagem nem as demais violações. Intervalo configurável via env
 * (`MOTOR_SLOT_WATCHDOG_INTERVAL_MS`, default 5min, piso 30s); guarda anti-reentrância no padrão
 * dos reconciliadores existentes.
 */

/** Portas canônicas dos dois slots (espelho de deploy-blue-green.sh ~l.356/358). */
export const SLOT_PORTAS = { blue: [3003, 3010, 5174], green: [3004, 3011, 5175] } as const

/** Projetos compose legítimos do par blue/green (identidade forçada pela M1). */
const PROJETOS_PAR = new Set(['biblioteca-blue', 'biblioteca-green'])

/** Estado file canônico do deploy-blue-green.sh (~l.38), replicável por env em teste. */
export const BLUE_GREEN_STATE_FILE_DEFAULT = '/home/alexandre/containers/biblioteca-global/blue-green-state'

/** External id default da tarefa operacional dona do chat de alerta (incidente-mãe). */
export const SLOT_WATCHDOG_TASK_EXTERNAL_ID_DEFAULT = 'task-p1-1336'

/** Todas as portas do par, achatadas — usada nos checks de posse (literal union exige cast para.includes(number)). */
const PORTAS_PAR: ReadonlyArray<number> = [...SLOT_PORTAS.blue, ...SLOT_PORTAS.green]

/** Intervalo default da vigilância (env `MOTOR_SLOT_WATCHDOG_INTERVAL_MS`). */
export const SLOT_WATCHDOG_INTERVAL_MS_DEFAULT = 300_000

export interface SlotWatchdogExecutorLike {
  /** Executa um comando shell no host de docker via transporte SSH; lança se falhar. */
  run(command: string): Promise<string>
}

export interface SlotPortHolder {
  containerId: string
  containerName: string | null
  projetoCompose: string | null
  portasPublicadas: number[]
}

export type SlotOwnershipViolationKind = 'porta_intrusa' | 'dual_color_no_mesmo_container' | 'holder_lease_cor_inativa'

export interface SlotOwnershipViolation {
  /** Tipo estável da violação — ancora o dedupe do alerta. */
  kind: SlotOwnershipViolationKind
  /** Resumo legível para o chat operacional. */
  resumo: string
  /** Detalhes estruturados (container, porta, holder vs cor ativa...). O timestamp NÃO entra aqui (marker estável). */
  detalhes: Record<string, unknown>
}

export interface SlotWatchdogSummary {
  checkedAt: string | null
  violations: SlotOwnershipViolation[]
  alerted: number
  deferredReasons: string[]
}

/** Subconjunto de TaskEventRecorder usado aqui (evita acoplamento direto à classe). */
export interface TaskEventSinkLike {
  record(taskId: string, evento: string, ator?: string, payload?: Record<string, unknown> | null): Promise<void>
}

export interface SlotWatchdogConfig {
  pool?: Pool | undefined
  executor?: SlotWatchdogExecutorLike | null | undefined
  stateFilePath?: string | undefined
  taskExternalId?: string | undefined
  intervalMs?: number | undefined
  taskEvents?: TaskEventSinkLike | undefined
}

function quote(value: string): string { return `'${value.replace(/'/g, `'"'"'`)}'` }

/** Há env de MySQL configurada o bastante para criar o pool do motor sob demanda? */
function hasMysqlEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.MYSQL_HOST?.trim() || env.MOTOR_MYSQL_HOST?.trim())
}

/** Marcador estável de dedupe do alerta no chat — uma violação por marcador. */
export function slotWatchdogMarker(violation: Pick<SlotOwnershipViolation, 'kind' | 'detalhes'>): string {
  const digest = stableDigest(JSON.stringify({ kind: violation.kind, detalhes: violation.detalhes }))
  return `[motor-v3:slot-watchdog:${violation.kind}:${digest}]`
}

/** Digest determinístico djb2 sem dependência nova (o marker só precisa ser reproduzível em teste). */
function stableDigest(input: string): string {
  let h = 5381
  for (let i = 0; i < input.length; i += 1) h = ((h << 5) + h + input.charCodeAt(i)) >>> 0
  return h.toString(16).padStart(8, '0')
}

/** Parseia as linhas `<id>|<projeto>|<nome>|<hostports-csv>` da inspeção remota única. */
export function parsePortHolders(stdout: string): SlotPortHolder[] {
  const holders: SlotPortHolder[] = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('|')) continue
    const [containerId, projetoRaw, nomeRaw, portasCsv] = trimmed.split('|')
    if (!containerId?.trim()) continue
    const portasPublicadas = [...new Set((portasCsv ?? '')
      .split(/[\s,]+/)
      .map(p => Number.parseInt(p.replace(/\D/g, ''), 10))
      .filter(n => Number.isInteger(n) && n > 0))]
      .sort((a, b) => a - b)
    holders.push({
      containerId: containerId.trim(),
      containerName: nomeRaw?.trim() ? nomeRaw.trim().replace(/^\//, '') : null,
      projetoCompose: projetoRaw?.trim() ? projetoRaw.trim() : null,
      portasPublicadas,
    })
  }
  return holders.filter(h => h.portasPublicadas.length > 0) // sem porta publicada não há posse de slot a auditar
}

/** Aplica os checks de posse sobre a lista coletada (função pura — testável sem SSH/pool). */
export function detectViolations(holders: SlotPortHolder[]): SlotOwnershipViolation[] {
  const violations: SlotOwnershipViolation[] = []
  for (const holder of holders) {
    const emPar = holder.portasPublicadas.some(p => (PORTAS_PAR as readonly number[]).includes(p))
    if (!emPar) continue // fora das portas do par não é assunto deste check (ex.: mysql/minio/chats base)
    const projetoLegitimo = holder.projetoCompose != null && PROJETOS_PAR.has(holder.projetoCompose)
    if (!projetoLegitimo) {
      violations.push({
        kind: 'porta_intrusa',
        resumo: `Container '${holder.containerName ?? holder.containerId}' publicado nas portas ${holder.portasPublicadas.join('/')} pertence ao projeto compose '${holder.projetoCompose ?? '<sem label>'}' — fora do par biblioteca-blue/biblioteca-green`,
        detalhes: { containerId: holder.containerId, containerName: holder.containerName, projetoCompose: holder.projetoCompose, portasPublicadas: holder.portasPublicadas },
      })
      continue
    }
    const coresOcupadas = new Set<string>()
    for (const porta of holder.portasPublicadas) {
      if ((SLOT_PORTAS.blue as readonly number[]).includes(porta)) coresOcupadas.add('blue')
      if ((SLOT_PORTAS.green as readonly number[]).includes(porta)) coresOcupadas.add('green')
    }
    if (coresOcupadas.size > 1) {
      // Um único projeto compose legítimo publicando nas duas cores viola a identidade de cor da M1.
      violations.push({
        kind: 'dual_color_no_mesmo_container',
        resumo: `Container '${holder.containerName ?? holder.containerId}' do projeto legítimo '${holder.projetoCompose}' publica portas das duas cores (${[...coresOcupadas].join('+')}) simultaneamente — identidade de cor violada`,
        detalhes: { containerId: holder.containerId, containerName: holder.containerName, projetoCompose: holder.projetoCompose, portasPublicadas: holder.portasPublicadas, coresOcupadas: [...coresOcupadas] },
      })
    }
  }
  return violations
}

/** Monta o comando remoto único que inspeciona TODOS os containers publicados em uma viagem SSH. */
export function buildInspectCommand(): string {
  const portsFilter = [3003, 3010, 5174, 3004, 3011, 5175].map(p => `--filter publish=${p}`).join(' ')
  return [
    `docker ps ${portsFilter} --no-trunc --format '{{.ID}}\\t{{.Names}}' | while IFS=$'\\t' read -r cid cname; do`,
    '  [ -z "$cid" ] && continue',
    `  projeto=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$cid" 2>/dev/null || true)`,
    '  portas=$(docker inspect -f \'{{range $p,$conf := .NetworkSettings.Ports}}{{range $conf}}{{.HostPort}} {{end}}{{end}}\' "$cid")',
    '  printf "%s|%s|%s|%s\\n" "$cid" "${projeto:-}" "${cname:-}" "$(echo $portas)"',
    'done',
  ].join('\n')
}

/** Probe: hostname reportado por cada container canônico dos dois slots (via nome), numa única viagem SSH. */
export function buildHostnameProbeCommand(): string {
  return ['for c in biblioteca-blue-api-1 biblioteca-blue-motor-1 biblioteca-blue-web-1 biblioteca-green-api-1 biblioteca-green-motor-1 biblioteca-green-web-1; do', 'docker inspect -f "{{.Name}} {{.Config.Hostname}}" "$c" 2>/dev/null || true; done'].join(' ')
}

function parseActiveColor(stdout: string): 'blue' | 'green' | null {
  // Dois contratos reais de leitura: formato canônico com prefixo ('active=<cor>') e saída bare do comando do watchdog — `sed -n 's/^active=//p'` REMOVE o prefixo e devolve só a cor (bug pós-deploy c913c9b8: o fallback existia apenas no comentário e adia o check (b) eternamente).
  const trimmed = stdout.trim()
  const match = /^active=(\w+)$/i.exec(trimmed)?.[1] ?? /^(\w+)$/i.exec(trimmed)?.[1]
  const recorded = String(match ?? '').toLowerCase()
  return recorded === 'blue' || recorded === 'green' ? recorded : null // ausente/vazio/ilegível/cor-desconhecida ⇒ sem referência de cor ('none'), nunca crash
}

/** Normaliza o retorno de `pool.query` para o array de linhas — tolerante aos dois contratos reais:
 * (a) mysql2/promise resolve `[RowsData[], FieldPacket[]]` ⇒ posição 0;
 * (b) dubles/fakes simples devolvem apenas `RowsData[]`.
 * Sem isso, um fake que devolve `[{id}]` viraria linha única sob desempacotamento e o
 * watchdog perderia alertas silenciosamente (aprendido na subtarefa 3 — ver memória). */
function normalizeQueryRows(result: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(result)) return []
  // Tupla mysql2 quando o primeiro elemento é ele mesmo um array; caso contrário o valor JÁ é RowsData[].
  const rowsLike = Array.isArray(result[0]) ? result[0] : result
  return Array.isArray(rowsLike) ? rowsLike as Array<Record<string, unknown>> : []
}

export class SlotOwnershipWatchdog {
  private injectedPool: Pool | null
  private ownPool: Pool | null = null
  private readonly executor: SlotWatchdogExecutorLike | null
  private readonly stateFilePath: string
  private readonly taskExternalId: string | null
  private readonly intervalMs: number
  private readonly taskEvents: TaskEventSinkLike | undefined
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(config: SlotWatchdogConfig = {}) {
    // Pool sempre injetável por config (testes/start.ts); fallback lazy a partir das envs canônicas.
    this.injectedPool = config.pool ?? null
    this.executor = config.executor !== undefined ? config.executor : createSshExecutorFromEnv()
    this.stateFilePath = config.stateFilePath?.trim() || process.env.BLUE_GREEN_STATE_FILE?.trim() || BLUE_GREEN_STATE_FILE_DEFAULT
    this.taskExternalId = config.taskExternalId?.trim() || process.env.MOTOR_SLOT_WATCHDOG_TASK_EXTERNAL_ID?.trim() || SLOT_WATCHDOG_TASK_EXTERNAL_ID_DEFAULT
    const configuredInterval = Number(process.env.MOTOR_SLOT_WATCHDOG_INTERVAL_MS || SLOT_WATCHDOG_INTERVAL_MS_DEFAULT)
    this.intervalMs = Math.max(30_000, config.intervalMs ?? (Number.isFinite(configuredInterval) && configuredInterval > 0 ? configuredInterval : SLOT_WATCHDOG_INTERVAL_MS_DEFAULT))
    this.taskEvents = config.taskEvents
  }

  start(): void {
    if (this.timer) return
    // Boot pass fire-and-forget com barreira — nunca segura o boot nem derruba o motor.
    void this.reconcile('boot_sweep').catch(() => { /* reconcile já loga internamente */ })
    this.timer = setInterval(() => void this.reconcile('periodic'), this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Uma passagem de verificação. Nunca lança; violações viram alertas deduplicados no chat operacional. */
  async reconcile(origin: string): Promise<SlotWatchdogSummary> {
    const summary: SlotWatchdogSummary = { checkedAt: new Date().toISOString(), violations: [], alerted: 0, deferredReasons: [] }
    if (this.running) return summary // guarda anti-reentrância (padrão dos demais ciclos)
    this.running = true
    try {
      const temPool = this.injectedPool != null || hasMysqlEnv()
      if (!this.executor || !temPool) {
        summary.deferredReasons.push(!this.executor ? 'ssh_executor_indisponivel' : 'pool_ausente')
        console.warn(`[Motor v3][slot-watchdog] inabitado (${summary.deferredReasons[0]}) — sem vigilância de posse neste processo`)
        return summary
      }

      let holders: SlotPortHolder[] | null = null
      try {
        holders = parsePortHolders(await this.executor.run(buildInspectCommand()))
      } catch (error) {
        const reason = `transporte_ssh_inspect: ${error instanceof Error ? error.message : String(error)}`
        summary.deferredReasons.push(reason)
        console.warn(`[Motor v3][slot-watchdog] coleta de posse adiada (${reason})`)
        return summary // falha de transporte ⇒ adia silencioso; NUNCA alerta falso
      }

      for (const violation of detectViolations(holders)) summary.violations.push(violation)

      const leaseViolation = await this.checkLeaseHolder(summary)
      if (leaseViolation != null) summary.violations.push(leaseViolation)

      for (const violation of summary.violations) {
        console.warn(`[Motor v3][slot-watchdog] VIOLAÇÃO ${violation.kind}: ${violation.resumo} origin=${origin}`)
        try {
          const resultado = await this.alertar(violation)
          if (resultado.persistidoAgora || resultado.jaExistiaNoCanal) summary.alerted += 1
        } catch (error) {
          // Alerta é melhor-esforço: falha de gravação não derruba a passagem nem as demais violações.
          console.error('[Motor v3][slot-watchdog] falha isolada ao alertar:', error instanceof Error ? error.message : String(error))
        }
      }
    } catch (error) {
      // Barreira GF8: qualquer falha inesperada é logada e adiada — nunca derruba o loop.
      const reason = `passagem_falhou: ${error instanceof Error ? error.message : String(error)}`
      summary.deferredReasons.push(reason)
      console.error('[Motor v3][slot-watchdog] passagem falhou (adiada):', reason)
    } finally {
      this.running = false
    }
    return summary
  }

  /** Resolve o pool efetivo: injetado tem precedência; senão cria sob demanda a partir das envs (cache). */
  private async ensurePool(): Promise<Pool> {
    if (this.injectedPool) return this.injectedPool
    if (!this.ownPool) {
      await preloadMysqlCreatePool().catch(() => { /* createPoolFromEnv loga e devolve undefined quando o import falha */ })
      const created = createPoolFromEnv(process.env)
      if (!created) throw new Error('pool indisponível (sem MYSQL_*/config.pool)')
      this.ownPool = created
    }
    return this.ownPool as Pool
  }

  /** Check (b): holder_id vigente do lease vs cor ativa no state file, cruzando hostnames dos containers da cor. */
  private async checkLeaseHolder(summary: SlotWatchdogSummary): Promise<SlotOwnershipViolation | null> {
    let holderId: string | null = null
    try {
      const poolForLease = await this.ensurePool()
      // Args locais determinísticos; normalizeQueryRows cobre [rows, fields] (mysql2 real) e rows puro (fakes).
      const sqlLease = 'SELECT holder_id FROM motor_queue_leadership WHERE leadership_key = ?'
      const paramsLease: (string | number | null)[] = ['motor-queues']
      const leaseRaw = await poolForLease.query(sqlLease, paramsLease)
      const rows = normalizeQueryRows(leaseRaw) as Array<{ holder_id?: string | null }>
      const first = Array.isArray(rows) ? rows[0]?.holder_id : undefined
      if (typeof first === 'string' && first.includes('@')) holderId = first.trim() || null
    } catch (error) {
      summary.deferredReasons.push(`lease_indisponivel: ${error instanceof Error ? error.message : String(error)}`)
      return null // leitura de lease falhou ⇒ adia o check sem alerta falso
    }
    if (holderId == null) return null // lease ausente/formato inesperado/expirado-limpo ⇒ fora do escopo deste check

    let activeColorRaw: 'blue' | 'green' | null
    try {
      // Estado file ausente ⇒ saída vazia ⇒ parseActiveColor devolve null ('none'), sem crash.
      const stateFileCmd = `if [ -f ${quote(this.stateFilePath)} ]; then sed -n 's/^active=//p' ${quote(this.stateFilePath)} | head -1; fi`
      const rawStateOutput = await this.executor!.run(stateFileCmd)
      activeColorRaw = parseActiveColor(rawStateOutput)
    } catch (error) {
      summary.deferredReasons.push(`state_file_indisponivel: ${error instanceof Error ? error.message : String(error)}`)
      return null // SSH falhou na leitura do state file ⇒ não há base para alertar com segurança
    }
    const hostnameLider = holderId.split('@').pop()?.trim().toLowerCase() ?? ''
    if (!hostnameLider) return null

    // Hostnames reportados pelos containers dos slots — MESMA via SSH já usada em collectPortHolders.
    const hostnamesPorCor: Record<'blue' | 'green', Set<string>> = { blue: new Set(), green: new Set() }
    try {
      const probeRaw = await this.executor!.run(buildHostnameProbeCommand());
      for (const line of probeRaw.split('\n')) {
        // Aceita tanto 'biblioteca-blue-api-1 hostname' quanto '/biblioteca-blue-api-1 hostname' (caminho absoluto no docker inspect format).
        const match = /^(?:\/)?biblioteca-(blue|green)-\S+\s+(\S+)$/.exec(line.trim())
        if (match?.[2]) hostnamesPorCor[match[1] as 'blue' | 'green'].add(match[2].toLowerCase())
      }
    } catch (error) {
      summary.deferredReasons.push(`probe_hostnames_falhou: ${error instanceof Error ? error.message : String(error)}`)
      return null // sem o probe não é possível afirmar que o holder está fora da cor — adia, nunca alerta falso
    }
    const ativosNaCor = activeColorRaw === 'blue' || activeColorRaw === 'green' ? activeColorRaw : null
    if (ativosNaCor == null) {
      // Decisão registrada: state file ausente/vazio/ilegível é tratado como cor "none" SEM crash — e sem cor declarada NÃO existe posse rompida afirmável (o holder pode ser legítimo durante uma janela de troca). Loga e adia o check; nunca alerta sobre referência ambígua.
      summary.deferredReasons.push(`state_file_sem_cor_ativa (${this.stateFilePath})`)
      console.warn('[Motor v3][slot-watchdog] state file sem cor ativa válida — check de lease adiado sem afirmar violação')
      return null
    }

    const pertenceAAlgumaCorAtiva = hostnamesPorCor[ativosNaCor].has(hostnameLider)
    if (!pertenceAAlgumaCorAtiva) {
      return {
        kind: 'holder_lease_cor_inativa',
        resumo: `Lease motor-queues em '${holderId}' fora da cor ativa '${ativosNaCor}' — nenhum container biblioteca-${ativosNaCor}-* reporta o hostname '${hostnameLider}'`,
        detalhes: { holderId, hostnameLider, activeColor: ativosNaCor, stateFile: this.stateFilePath },
      }
    }
    return null
  }

  /** Grava o alerta deduplicado no chat operacional + evento estruturado. Nunca lança (barreira). */
  private async alertar(violation: SlotOwnershipViolation): Promise<{ persistidoAgora: boolean; jaExistiaNoCanal: boolean }> {
    const marker = slotWatchdogMarker(violation)
    const texto = buildSlotWatchdogAlertText(violation, new Date().toISOString(), marker)
    let databaseTaskId: number | null = await this.resolverDatabaseTaskId()

    if (databaseTaskId == null && this.taskExternalId != null) {
      // Fallback conservador do canal: missão mais recente com bloqueio aberto ainda tem chat ativo.
      try {
        const poolForFallback = await this.ensurePool()
        // Args locais determinísticos; normalizeQueryRows cobre os dois contratos (ver bloco lease).
        const sqlFallback = 'SELECT t.id AS tarefa_id FROM bloqueios b INNER JOIN tarefas t ON t.id = b.tarefa_id WHERE b.resolved_at IS NULL ORDER BY b.id DESC LIMIT 1'
        const fallbackRaw = await poolForFallback.query(sqlFallback)
        const rows = normalizeQueryRows(fallbackRaw) as Array<{ tarefa_id?: number }>
        const fb = Array.isArray(rows) ? Number(rows[0]?.tarefa_id) : NaN
        if (Number.isInteger(fb) && fb > 0) databaseTaskId = fb
      } catch { /* sem fallback disponível — segue apenas com log/evento */ }
    }

    let persistidoAgora = false
    let jaExistiaNoCanal = false
    if (databaseTaskId != null) {
      const created = await insertDeduplicatedChatMessage(await this.ensurePool(), databaseTaskId, marker, texto)
      if (created != null) {
        persistidoAgora = true // INSERT novo gravado agora nesta passagem
      } else {
        jaExistiaNoCanal = true // dedupe: marcador já estava no chat ⇒ redelivery é no-op silencioso (não re-alerta)
      }
    } else {
      console.warn(`[Motor v3][slot-watchdog] sem tarefa de chat para o alerta (${marker}) — trilha apenas por log/evento`)
    }

    if (this.taskEvents && this.taskExternalId != null) {
      try {
        await this.taskEvents.record(this.taskExternalId, 'slot_ownership_violated', 'motor', violation.detalhes)
      } catch (error) {
        // Evento é acréscimo de auditoria: falha não invalida o alerta emitido.
        console.warn('[Motor v3][slot-watchdog] falha ao registrar evento slot_ownership_violated:', error instanceof Error ? error.message : String(error))
      }
    }
    return { persistidoAgora, jaExistiaNoCanal }
  }

  /** Resolve o id numérico da tarefa operacional dona do chat (mesma convenção canônica dos demais notifiers). */
  private async resolverDatabaseTaskId(): Promise<number | null> {
    const externalId = this.taskExternalId?.trim() || SLOT_WATCHDOG_TASK_EXTERNAL_ID_DEFAULT
    try {
      // Args avaliados em locais ANTES da chamada (ordem de avaliação determinística); o pool real resolve [rows, fields] e o fake das specs devolve só rows — normalizeQueryRows cobre os dois.
      const isNumericExternal = /^\d+$/.test(externalId)
      const sqlTarefas = isNumericExternal
        ? 'SELECT id FROM tarefas WHERE external_id = ? OR CAST(id AS CHAR) = ? LIMIT 1'
        : 'SELECT id FROM tarefas WHERE external_id = ? LIMIT 1'
      const paramsTarefas: (string | number)[] = isNumericExternal ? [externalId, externalId] : [externalId]
      const poolForTaskes = await this.ensurePool()
      const tarefasRaw = await poolForTaskes.query(sqlTarefas, paramsTarefas)
      const rows = normalizeQueryRows(tarefasRaw) as Array<{ id?: number }>
      const first = Array.isArray(rows) ? Number(rows[0]?.id) : NaN
      return Number.isInteger(first) && first > 0 ? first : null
    } catch (error) {
      console.warn('[Motor v3][slot-watchdog] falha ao resolver tarefa de alerta:', error instanceof Error ? error.message : String(error))
      return null
    }
  }
}

function buildSlotWatchdogAlertText(violation: SlotOwnershipViolation, verificadoEmIso: string, marker: string): string {
  const detalhes = Object.entries(violation.detalhes).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ')
  return `[M3 slot-watchdog] VIOLAÇÃO DE POSSE (${violation.kind}) — blindagem blue/green (incidente 2026-12-22)\n${violation.resumo}\nDetalhes: ${detalhes}\nVerificado em ${verificadoEmIso}. Nenhuma ação automática foi tomada.\n${marker}`
}

/** Cria o executor SSH a partir das envs canônicas do deploy blue/green. */
export function createSshExecutorFromEnv(env: NodeJS.ProcessEnv = process.env): SlotWatchdogExecutorLike | null {
  // Sem alvo configurado não há host de docker para inspecionar; o watchdog fica inabitado com log explícito.
  if (!env.MOTOR_DEPLOY_SSH_TARGET?.trim()) return null
  const sshTarget = env.MOTOR_DEPLOY_SSH_TARGET.trim()
  const sshIdentity = env.MOTOR_DEPLOY_SSH_IDENTITY?.trim() || '/root/.ssh/id_ed25519'
  const timeoutMs = Number(env.MOTOR_DEPLOY_SSH_TIMEOUT_MS || 15_000)
  return new SshSlotWatchdogExecutor(sshTarget, sshIdentity, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000)
}

/** Executor real: mesmo transporte BatchMode do RemoteBlueGreenDeployer (sem dependência nova). */
class SshSlotWatchdogExecutor implements SlotWatchdogExecutorLike {
  constructor(
    private readonly target: string,
    private readonly identity: string,
    private readonly timeoutMs: number,
  ) {}

  async run(command: string): Promise<string> {
    const { execFile } = await import('node:child_process') as unknown as typeof import('node:child_process')
    const { promisify } = await import('node:util') as unknown as typeof import('node:util')
    const execFileAsync = promisify(execFile) as (file: string, args: string[], opts?: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>
    const { stdout } = await execFileAsync('ssh', [
      '-i', this.identity, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/root/.ssh/known_hosts', '-o', 'ConnectTimeout=10', this.target, command,
    ], { encoding: 'utf8', timeout: this.timeoutMs })
    return stdout
  }
}

let cachedCreatePool: ((config: Record<string, unknown>) => Pool | null) | null = null

/** Import preguiçoso e cacheado de mysql2/promise — espelha o módulo que start.ts usa (~l.19/190). O pacote é CJS puro com exports NOMEADOS (`createPool`), então o namespace module é a forma correta sob NodeNext; nunca `.default`. */
async function preloadMysqlCreatePool(): Promise<void> {
  if (cachedCreatePool) return
  const mod = await import('mysql2/promise') as unknown as { createPool?: (config: Record<string, unknown>) => Pool }
  if (typeof mod.createPool !== 'function') throw new Error("mysql2/promise sem export createPool — injete config.pool explicitamente")
  cachedCreatePool = cfg => mod.createPool!(cfg) ?? null
}

/** Pool do motor a partir das envs canônicas — espelho de DB_CONFIG em start.ts (~l.83). Sem MySQL configurado ⇒ undefined (watchdog inabitado com log explícito no ciclo). */
function createPoolFromEnv(env: NodeJS.ProcessEnv): Pool | undefined {
  if (!env.MYSQL_HOST?.trim() && !env.MOTOR_MYSQL_HOST?.trim()) return undefined // sem MySQL configurado → inabitado com log explícito no ciclo
  try {
    const mysqlPromiseDefault = requireCachedCreatePool()
    return mysqlPromiseDefault(dbConfigFromEnv(env)) ?? undefined
  } catch (error) {
    console.warn('[Motor v3][slot-watchdog] criação de pool adiada:', error instanceof Error ? error.message : String(error))
    return undefined
  }
}

function requireCachedCreatePool(): (config: Record<string, unknown>) => Pool | null {
  if (!cachedCreatePool) throw new Error('createPool não pré-carregado — chame preloadMysqlCreatePool() ou injete config.pool')
  return cachedCreatePool!
}

/** Espelho de DB_CONFIG em start.ts (~l.83), com os mesmos defaults e precedências MOTOR_* > MYSQL_*. */
export function dbConfigFromEnv(env: NodeJS.ProcessEnv): Record<string, unknown> {
  return {
    host: env.MOTOR_MYSQL_HOST || env.MYSQL_HOST || 'host.docker.internal',
    port: parseInt(env.MOTOR_MYSQL_PORT || env.MYSQL_PORT || '3308', 10),
    user: env.MOTOR_MYSQL_USER || env.MYSQL_USER || 'biblioteca',
    password: env.MOTOR_MYSQL_PASSWORD || env.MYSQL_PASSWORD || '',
    database: env.MOTOR_MYSQL_DATABASE || env.MYSQL_DATABASE || 'projeto_640',
    charset: 'utf8mb4',
  }
}
