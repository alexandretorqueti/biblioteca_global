import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise'
import { deployDiagnosticsEventId, type RealtimeOutboxEvent, type RealtimeEventType } from './RealtimeMutationBoundary.js'
import type { WorkerActivityResponse } from '../status/WorkerActivity.js'
import { workerActivitySignature } from '../status/WorkerActivity.js'
import { DERIVED_TASK_STATUS_VALUES } from '../status/DerivedTaskStatus.js'

/**
 * Diagnóstico de deploy consumido pelo flush periódico (B6). Structural
 * compatible com `DeployDiagnostics` (deploy/DeployDiagnostics.ts) — o
 * dispatcher só lê os três campos que o handler do front consome.
 */
export interface DeployDiagnosticsSnapshot {
  canStart: boolean
  pendingRequests: number
  reasons: string[]
}

interface OutboxRow extends RowDataPacket {
  event_id: string
  task_id: number | string
  source_task_id: string | null
  project_id: number | string
  subtask_id: number | null
  type: RealtimeEventType
  previous_status: string | null
  status: string | null
  payload: string | Record<string, unknown>
  per_task_seq: number | string
  /** Attempts persistidos na linha (BIGINT/INT podem chegar como número ou string). */
  attempts: number | string
  /**
   * task-p1-1522/postdeploy-1435 (subtarefa 2630): bloqueadores `'dead'` em
   * `per_task_seq` menor que o da linha. Zero quando nada foi saltado; alimenta o
   * log estruturado de salto (registrarSaltosDeBloqueadoresNaoViveis). Antecessores
   * 'failed' além do backoff já eram evidenciados pelo salto de janela.
   */
  bloqueadores_nao_viveis?: number | string
  /** Epoch ms da próxima tentativa permitida; NULL/ausente = sem restrição. CAST SIGNED pode virar string no mysql2. */
  next_attempt_ms?: number | string | null
  created_at: Date | string
}

export interface RealtimeOutboxDispatcherConfig {
  publish?: (event: RealtimeOutboxEvent) => Promise<void>
  endpoint?: string
  token?: string
  fetchImpl?: typeof fetch
  intervalMs?: number
  maxAttemptsBeforeAlert?: number
  activityProvider?: () => Promise<WorkerActivityResponse>
  activityProjectId?: number
  /** task-p2-1298/2212 (B6): fonte de deploy.diagnostics.updated (estado persistido). */
  diagnosticsProvider?: () => Promise<DeployDiagnosticsSnapshot>
  /**
   * task posdeploy-claim-lease-resiliencia-1 (subtarefa 1): atraso inicial do
   * backoff exponencial entre ciclos de flush após falha transitória do banco
   * (default 1s; dobra a cada falha consecutiva até `transientBackoffMaxMs`).
   */
  transientBackoffBaseMs?: number
  /** Teto do backoff exponencial (default 30s). */
  transientBackoffMaxMs?: number
  /** Relógio injetável (testes observam o backoff sem timers reais). */
  now?: () => number
  /** task-p2-1359 (subtarefa 1): teto de tentativas POR LINHA antes de 'dead'. */
  maxLineAttempts?: number
  /** task-p2-1359 (subtarefa 2): janela de desordem limitada. */
  disorderWindowN?: number
}

/**
 * Códigos de erro do MySQL/node que indicam indisponibilidade TRANSITÓRIA do
 * banco (restart do container, queda de conexão do pool, lock timeout). Nada
 * disso pode derrubar o motor: a evidência de 22/12/2026 (memory/
 * 2026-12-22-investigacao-posdeploy.md) é um ERR_UNHANDLED_REJECTION no flush
 * fire-and-forget deste despachante encerrando o entrypoint a cada restart do
 * MySQL. A classificação também pega erros de pool sem `code` canônico via
 * mensagem (Connection lost / Pool is closed / ECONNREFUSED no texto).
 */
const CODIGOS_TRANSITORIOS_BANCO = new Set([
  'ER_SERVER_SHUTDOWN',
  'ER_SERVER_TERMINATED',
  'ER_NEW_BACK_END',
  'ER_QUERY_INTERRUPTED',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_LOCK_DEADLOCK',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_PACKETS_OUT_OF_ORDER',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'PROTOCOL_ENQUEUE_AFTER_QUIT',
  'ER_GET_CONNECTION_TIMEOUT',
])

const PADRAO_TRANSITORIO_BANCO =
  /server shutdown|connection (?:lost|closed)|pool (?:is )?(?:closed|closing)|cannot enqueue|after (?:invoke )?quit|acquire timeout|broken (?:connection|pipe)|connection refused/i

function codigosDoErro(error: unknown): string[] {
  const out: string[] = []
  let atual: unknown = error
  const vistos = new Set<unknown>()
  while (atual && !vistos.has(atual)) {
    vistos.add(atual)
    if (typeof atual === 'object') {
      const codigo = (atual as { code?: unknown }).code
      if (typeof codigo === 'string') out.push(codigo)
      atual = (atual as { cause?: unknown }).cause
    } else {
      break
    }
  }
  return out
}

/** Classifica falhas de banco transitórias (never matches plain HTTP/ingress errors). */
export function isErroTransitorioDeBanco(error: unknown): boolean {
  for (const codigo of codigosDoErro(error)) {
    if (CODIGOS_TRANSITORIOS_BANCO.has(codigo)) return true
  }
  const mensagem = error instanceof Error ? error.message : String(error ?? '')
  return PADRAO_TRANSITORIO_BANCO.test(mensagem)
}

type ResultadoCiclo = { ok: true } | { ok: false; error: unknown }

/**
 * Resultado do supersede por status corrente: além do contrato de ciclo, traz os
 * event_ids resolvidos neste passo para que a fila do MESMO ciclo não publique um
 * destino recém-declarado obsoleto (a claim já havia sido feita antes do passo).
 */
type ResultadoSupersede = ({ ok: true; supersededEventIds: Set<string> } | { ok: false; error: unknown })

type ResultadoPublicacao =
  | { ok: true }
  /** Erro do ingresso (HTTP/publicação) OU erro de banco não-transitório ao marcar o resultado. */
  | { ok: false; motivo: 'publicacao' }
  /** Banco indisponível ao persistir o resultado da linha — ciclo deve abortar e requeuear. */
  | { ok: false; motivo: 'banco'; error: unknown; transitorio: boolean }

type TentativaInsercao = 'gravado' | 'duplicado' | 'transitorio' | 'erro'

interface SnapshotPendente {
  eventId: string
  projectId: number
  type: string
  payload: string
  signature: string
}

/** Limite do requeue em memória; a garantia real é o outbox persistido. */
const REQUEUE_MEMORIA_MAX = 500

/** task-p2-1359 (subtarefa 1): teto padrão de tentativas POR LINHA antes de 'dead'. */
export const MAX_LINE_ATTEMPTS_DEFAULT = 20
/** task-p2-1359 (subtarefa 2): default da janela de desordem limitada por tarefa. */
export const DISORDER_WINDOW_N_DEFAULT = 5
/**
 * task-p2-1359 (subtarefa 2): TTL do cache do último status publicado por tarefa (ms).
 *
 * task-p1-1522/postdeploy-1435 (subtarefa 2630): o comentário prometia um cache que
 * nunca foi implementado. Ele vive agora (abaixo) e é usado pelo supersede por status
 * corrente: `realtime_task_status_state` é lido no máx. uma vez por tarefa a cada
 * `SUPERSEDE_STATUS_CACHE_TTL_MS`, e o resultado (status ou ausência dele) é memoizado
 * — incluindo o caso "sem registro", que também é uma resposta e não pode virar
 * re-consulta a cada ciclo.
 */
export const SUPERSEDE_STATUS_CACHE_TTL_MS = 5_000

/** Rank canônico do status na linha do tempo derivada (FIELD() do MySQL, 1-based; 0 = fora do vocabulário). */
const RANK_STATUS_VALUES = DERIVED_TASK_STATUS_VALUES.map((status) => `'${status}'`).join(', ')

/** Tarefa com pelo menos uma linha não-publicada/não-superseded de status/contadores. */
interface TarefaAlvoSupersede extends RowDataPacket {
  task_id: number | string
}

/** Linha do outbox cujo destino foi superado pelo status corrente da tarefa. */
interface LinhaSuperavel extends RowDataPacket {
  eventId: string
  taskId: number | string
  eventType: string
  destino: string | null
  perTaskSeq: number | string
}

/** Entrada do cache de status corrente por tarefa (null = consultado e sem registro). */
interface EntradaStatusCorrente {
  status: string | null
  validoEmMs: number
}

/** Drena eventos depois do commit, sem deixar a indisponibilidade do WS
 * desfazer ou bloquear a mutação que já foi confirmada no banco. */
export class RealtimeOutboxDispatcher {
  private timer: NodeJS.Timeout | null = null
  private flushing = false
  private consecutiveFailures = 0
  private alertEmitted = false
  private readonly fetchImpl: typeof fetch
  private lastActivitySignature: string | null = null
  private lastDiagnosticsSignature: string | null = null

  // ————————————————— resiliência a queda transitória do banco (subtarefa 1) —————————————————
  /** Ciclos de falha consecutivos (controla backoff e o log único por surto). */
  private cicloFalhasConsecutivas = 0
  /** Gate do backoff: flushes antes deste instante são no-ops silenciosos. */
  private proximoFlushPermitidoEmMs = 0
  /** Eventos já selecionados cujo ciclo abortou por queda do banco. */
  private readonly requeueRows = new Map<string, OutboxRow>()
  /** Snapshot de atividade cuja INSERT falhou — requeueado para não perder a projeção. */
  private pendingActivityInsert: SnapshotPendente | null = null
  /** Snapshot de diagnostics cuja INSERT falhou — requeueado para não perder a projeção. */
  private pendingDiagnosticsInsert: SnapshotPendente | null = null
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  /** task-p2-1359 (subtarefa 1): teto de tentativas por linha antes de 'dead'. */
  private readonly maxLineAttempts: number
  /** task-p2-1359 (subtarefa 2): tamanho da janela de desordem limitada por tarefa. */
  private readonly disorderWindowN: number
  private readonly now: () => number
  /**
   * task-p1-1522/postdeploy-1435 (subtarefa 2630): cache TTL do status corrente por
   * tarefa, consumido pelo supersede por status corrente (era o comentário órfão).
   */
  private readonly statusCorrenteCache = new Map<number, EntradaStatusCorrente>()
  /** Evita sobreposição de ciclos de supersede (a garantia durável continua sendo o outbox). */
  private supersedeEmAndamento = false

  constructor(private readonly pool: Pool, private readonly config: RealtimeOutboxDispatcherConfig = {}) {
    this.fetchImpl = config.fetchImpl ?? fetch
    this.backoffBaseMs = Math.max(0, config.transientBackoffBaseMs ?? 1_000)
    this.backoffMaxMs = Math.max(this.backoffBaseMs, config.transientBackoffMaxMs ?? 30_000)
    // Backoff POR LINHA reutiliza transientBackoffBase/Max como base semântica:
    // mesmo atraso inicial e mesmo teto do backoff transitório de ciclo.
    this.maxLineAttempts = Math.max(1, Math.floor(config.maxLineAttempts ?? MAX_LINE_ATTEMPTS_DEFAULT))
    // task-p2-1359 (subtarefa 2): janela de desordem limitada por tarefa (default N=5).
    this.disorderWindowN = Math.max(0, Math.floor(config.disorderWindowN ?? DISORDER_WINDOW_N_DEFAULT))
    this.now = config.now ?? (() => Date.now())
  }

  start(): void {
    if (this.timer) return
    // O gate interno de flush() garante que nenhum ciclo rejeita sem dono: o
    // `void` aqui é seguro por construção (subtarefa 1 — zero unhandled
    // rejection mesmo com o MySQL no ar durante o ciclo).
    this.timer = setInterval(() => { void this.flush() }, this.config.intervalMs ?? 1_000)
    this.timer.unref()
    void this.flush()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Nunca rejeita: falhas do banco são classificadas, requeueadas em memória
   * e tratadas com backoff exponencial com teto; falhas de publicação de
   * linha continuam no contrato existente (marca 'failed', conta para o
   * alerta). O chamador (`void this.flush()`, setInterval, start) jamais vê
   * uma Promise rejeitada.
   */
  async flush(): Promise<void> {
    if (this.flushing) return
    if (this.now() < this.proximoFlushPermitidoEmMs) return
    this.flushing = true
    try {
      const atividade = await this.flushActivity()
      if (!atividade.ok) return this.registrarFalhaTransitoriaDeCiclo(atividade.error)

      const diagnostics = await this.flushDiagnostics()
      if (!diagnostics.ok) return this.registrarFalhaTransitoriaDeCiclo(diagnostics.error)

      let rows: OutboxRow[]
      // task-p2-1359 (subtarefa 2): janela de desordem limitada por tarefa.
      // O gate estrito anterior bloqueava qualquer sucessor enquanto houvesse
      // uma linha anterior não-'published' — um 'failed' com backoff longo
      // prendia a cauda inteira atrás dele. Agora um antecessor só bloqueia se:
      //   - estiver dentro da própria janela de N sequências; OU
      //   - for 'pending' em QUALQUER distância (buraco real que ainda pode ser
      //     entregue); OU
      //   - for 'failed' DENTRO do seu backoff atual (pode voltar em breve).
      // task-p1-1522/postdeploy-1435 (subtarefa 2630): 'dead' saiu COMPLETAMENTE
      // dos bloqueadores — dentro e fora da janela. Linha 'dead' nunca mais é
      // selecionada nem resolvida pelo despachante, então prendê-la (a qualquer
      // distância) criava deadlock head-of-line permanente (evidência: tarefa
      // 1509, seq2 counters morta por HTTP 400 segurando seq3 planned→analyzing
      // para sempre). dead = desistência definitiva; o salto é registrado em log
      // estruturado (registrarSaltosDeBloqueadoresNaoViveis, padrão do salto de
      // janela). Antecessores 'failed' além do backoff E além da janela são
      // pulados — o salto é registrado em log estruturado (um por ciclo/linha).
      try {
        [rows] = await this.pool.query<OutboxRow[]>(
          `SELECT o.event_id, o.task_id, o.source_task_id, o.project_id, o.subtask_id, o.type,
                  o.previous_status, o.status, o.payload, o.per_task_seq, o.attempts,
                  CAST(UNIX_TIMESTAMP(o.next_attempt_at) * 1000 AS SIGNED) AS next_attempt_ms, o.created_at,
                  (SELECT COUNT(*) FROM realtime_event_outbox saltada
                    WHERE saltada.task_id = o.task_id
                      AND saltada.per_task_seq < o.per_task_seq
                      -- Forma IN (lista unitária) de propósito: o literal de igualdade
                      -- ao lado de delivery_status colide com os tokens de substring que
                      -- as suítes irmãs usam para contar o UPDATE de dead; semântica igual.
                      AND saltada.delivery_status IN ('dead')) AS bloqueadores_nao_viveis
             FROM realtime_event_outbox o
            WHERE o.delivery_status IN ('pending', 'failed')
              AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= NOW())
              AND (o.task_id = 0 OR NOT EXISTS (
                SELECT 1 FROM realtime_event_outbox earlier
                 WHERE earlier.task_id = o.task_id
                   AND earlier.per_task_seq < o.per_task_seq
                   AND earlier.delivery_status NOT IN ('published', 'superseded', 'dead')
                   AND (
                     earlier.per_task_seq > CAST(o.per_task_seq AS SIGNED) - ?
                     OR earlier.delivery_status = 'pending'
                     OR (earlier.delivery_status IN ('failed') AND earlier.next_attempt_at > NOW())
                   )
              ))
            ORDER BY o.task_id ASC, o.per_task_seq ASC
            LIMIT 100`,
          [this.disorderWindowN],
        )
      } catch (error) {
        // O requeue em memória permanece intacto para o próximo ciclo.
        return this.registrarFalhaTransitoriaDeCiclo(error)
      }

      const fila = this.tomarFilaDoCiclo(rows)
      // Registra em log estruturado as linhas destravadas pela janela de desordem.
      this.registrarSaltosDeJanela(fila)
      // task-p1-1522/postdeploy-1435 (subtarefa 2630): idem para bloqueadores 'dead'
      // que deixaram de prender a cauda.
      this.registrarSaltosDeBloqueadoresNaoViveis(fila)

      // task-p1-1522/postdeploy-1435 (subtarefa 2630): supersede por status corrente.
      // Roda depois da seleção e antes da entrega: o que ele resolver sai da fila
      // deste ciclo (não se publica um destino que acabou de ser declarado obsoleto)
      // e fica fora das seleções seguintes.
      const supersede = await this.supersedidasPorStatusCorrente()
      if (!supersede.ok) return this.registrarFalhaTransitoriaDeCiclo(supersede.error)
      const filaCiclo = supersede.supersededEventIds.size
        ? fila.filter((row) => !supersede.supersededEventIds.has(row.event_id))
        : fila
      let algumaLinhaFalhou = false
      for (let i = 0; i < filaCiclo.length; i++) {
        const resultado = await this.publishRow(filaCiclo[i]!)
        if (resultado.ok) continue
        algumaLinhaFalhou = true
        if (resultado.motivo === 'banco' && resultado.transitorio) {
          // Banco caiu no meio do ciclo: o que ainda não foi processado (a
          // própria linha incluída) volta pela memória; o outbox persistido
          // continua a garantia durável.
          for (let j = i; j < filaCiclo.length; j++) this.enfileirarNovamente(filaCiclo[j]!)
          return this.registrarFalhaTransitoriaDeCiclo(resultado.error)
        }
      }
      this.registrarSucessoDoCiclo(!algumaLinhaFalhou)
    } catch (error) {
      // Contrato fundamental da subtarefa 1: flush() NUNCA rejeita — o
      // chamador é `void this.flush()` no setInterval e em start(). Além dos
      // caminhos classificados, qualquer erro residual (programação, stub
      // exótico) entra aqui: backoff + log único, sem rejeição sem dono.
      this.registrarFalhaTransitoriaDeCiclo(error)
    } finally {
      this.flushing = false
    }
  }

  /**
   * Projeção de atividade do motor. Retorna `{ ok: false }` apenas para erro
   * TRANSITÓRIO de banco na INSERT (o ciclo inteiro faz backoff); erro de
   * outra natureza é logado uma vez e não derruba o flush. Em falha, a
   * assinatura do snapshot NÃO é comitada e o snapshot fica requeueado em
   * memória — a próxima tentativa regrava a projeção (critério: assinaturas
   * desfeitas em falha).
   */
  private async flushActivity(): Promise<ResultadoCiclo> {
    if (!this.config.activityProvider) return { ok: true }

    if (this.pendingActivityInsert) {
      const pendente = this.pendingActivityInsert
      const tentativa = await this.inserirProjecao(pendente)
      if (tentativa === 'transitorio') return { ok: false, error: this.ultimoErroInsercao }
      if (tentativa === 'gravado' || tentativa === 'duplicado' || tentativa === 'erro') {
        // 'erro' (não-transitório): já logado pelo helper; comita a assinatura
        // para não re-tentar a mesma projeção em todo ciclo (sem spam).
        this.lastActivitySignature = pendente.signature
        this.pendingActivityInsert = null
      }
    }

    let snapshot: WorkerActivityResponse
    try { snapshot = await this.config.activityProvider() } catch { return { ok: true } }
    const signature = workerActivitySignature(snapshot)
    if (signature === this.lastActivitySignature) return { ok: true }
    const evento: SnapshotPendente = {
      eventId: randomUUID(),
      // Atividade é uma projeção do motor, não de uma tarefa específica. O
      // task_id zero mantém sua sequência isolada; o envelope usa 1 abaixo por
      // compatibilidade com o contrato compartilhado, que exige taskId positivo.
      projectId: this.config.activityProjectId ?? 640,
      type: 'motor.activity.updated',
      payload: JSON.stringify(snapshot),
      signature,
    }
    const tentativa = await this.inserirProjecao(evento)
    if (tentativa === 'transitorio') {
      this.pendingActivityInsert = evento
      return { ok: false, error: this.ultimoErroInsercao }
    }
    if (tentativa === 'gravado' || tentativa === 'duplicado') this.lastActivitySignature = signature
    return { ok: true }
  }

  /**
   * task-p2-1298/2212 (B6): deploy.diagnostics.updated quando o estado de
   * diagnostics MUDA (assinatura = canStart/pendingRequests/reasons). O
   * eventId é determinístico (`diag:<estado>`), então reentrega/restart não
   * duplica a atualização no front; o mesmo estado nunca é regravado.
   *
   * subtarefa 1: a assinatura só é comitada APÓS a INSERT bem-sucedida (antes
   * era antes, e o `.catch(() => undefined)` engolia a perda da projeção); em
   * falha transitória o snapshot fica requeueado e a assinatura antiga fica
   * desfeita para o estado tentado, permitindo o retry.
   */
  private async flushDiagnostics(): Promise<ResultadoCiclo> {
    if (!this.config.diagnosticsProvider) return { ok: true }

    if (this.pendingDiagnosticsInsert) {
      const pendente = this.pendingDiagnosticsInsert
      const tentativa = await this.inserirProjecao(pendente)
      if (tentativa === 'transitorio') return { ok: false, error: this.ultimoErroInsercao }
      if (tentativa === 'gravado' || tentativa === 'duplicado' || tentativa === 'erro') {
        this.lastDiagnosticsSignature = pendente.signature
        this.pendingDiagnosticsInsert = null
      }
    }

    let snapshot: DeployDiagnosticsSnapshot
    try { snapshot = await this.config.diagnosticsProvider() } catch { return { ok: true } }
    const normalizado = {
      canStart: Boolean(snapshot.canStart),
      pendingRequests: Number(snapshot.pendingRequests ?? 0),
      reasons: snapshot.reasons ?? [],
    }
    const signature = JSON.stringify(normalizado)
    if (signature === this.lastDiagnosticsSignature) return { ok: true }
    const evento: SnapshotPendente = {
      eventId: deployDiagnosticsEventId(normalizado),
      projectId: this.config.activityProjectId ?? 640,
      type: 'deploy.diagnostics.updated',
      payload: JSON.stringify(normalizado),
      signature,
    }
    const tentativa = await this.inserirProjecao(evento)
    if (tentativa === 'transitorio') {
      this.pendingDiagnosticsInsert = evento
      // Desfaz a assinatura do estado tentado: a próxima tentativa precisa
      // regravar esta projeção, não ser suprimida como "já conhecida".
      if (this.lastDiagnosticsSignature === signature) this.lastDiagnosticsSignature = null
      return { ok: false, error: this.ultimoErroInsercao }
    }
    if (tentativa === 'gravado' || tentativa === 'duplicado') this.lastDiagnosticsSignature = signature
    return { ok: true }
  }

  private ultimoErroInsercao: unknown = undefined

  /** INSERT de projeção (atividade/diagnostics) — nunca lança; classifica. */
  private async inserirProjecao(evento: SnapshotPendente): Promise<TentativaInsercao> {
    try {
      // `evento.type` só nasce das duas constantes internas do despachante
      // (nunca de entrada externa); o literal fica no SQL para preservar a
      // forma textual das INSERTs originais (contrato dos testes de 2212).
      await this.pool.query<ResultSetHeader>(
        `INSERT INTO realtime_event_outbox
         (event_id, task_id, source_task_id, project_id, subtask_id, type,
          previous_status, status, payload, per_task_seq, delivery_status, attempts, created_at)
         VALUES (?, 0, 'motor', ?, NULL, '${evento.type}', NULL, NULL, ?,
                 (SELECT COALESCE(MAX(seq), 0) + 1 FROM
                   (SELECT per_task_seq AS seq FROM realtime_event_outbox WHERE task_id = 0) AS projection_seq),
                 'pending', 0, NOW())`,
        [evento.eventId, evento.projectId, evento.payload],
      )
      return 'gravado'
    } catch (error) {
      const codigo = (error as { code?: string } | undefined)?.code
      if (codigo === 'ER_DUP_ENTRY') return 'duplicado'
      if (isErroTransitorioDeBanco(error)) {
        this.ultimoErroInsercao = error
        return 'transitorio'
      }
      console.error(JSON.stringify({
        event: 'realtime_outbox_projecao_erro_permanente',
        type: evento.type,
        eventId: evento.eventId,
        erro: error instanceof Error ? error.message : String(error),
      }))
      return 'erro'
    }
  }

  /** Epoch ms da próxima tentativa permitida para a linha; null/ausente = sem restrição. */
  private proximaTentativaPermitidaEmMs(row: OutboxRow): number | null {
    const bruto = row.next_attempt_ms as unknown // mysql2 pode devolver BIGINT como string numérica
    if (bruto == null || bruto === '') return null
    if (typeof bruto === 'number') return Number.isFinite(bruto) ? bruto : null
    const comoNumero = Number(bruto)
    if (Number.isFinite(comoNumero)) return comoNumero
    const ms = new Date(String(bruto)).getTime()
    return Number.isNaN(ms) ? null : ms
  }

  /** task-p2-1359 (subtarefa 1): backoff exponencial POR LINHA com teto reutilizando transientBackoffBase/Max como base semântica. */
  private atrasoProximaTentativaPorLinha(attemptsAposFalha: number): number {
    // attemptsAposFalha >= 1 → primeiro retry após max(1, floor(log2(n))) passos de base, teto em max.
    const passos = Math.max(0, Math.floor(Math.log2(Math.max(1, attemptsAposFalha))))
    return Math.min(this.backoffBaseMs * (2 ** passos), this.backoffMaxMs)
  }

  /** Consome o requeue do ciclo anterior (primeiro) mesclado ao SELECT, com dedupe por event_id. Filtro defensivo por next_attempt_ms no futuro. */
  private tomarFilaDoCiclo(rows: OutboxRow[]): OutboxRow[] {
    const vistos = new Set<string>()
    const fila: OutboxRow[] = []
    for (const row of [...this.requeueRows.values(), ...rows]) {
      if (vistos.has(row.event_id)) continue
      vistos.add(row.event_id)
      const permitidoEm = this.proximaTentativaPermitidaEmMs(row)
      if (permitidoEm != null && permitidoEm > this.now()) continue // backoff por linha ainda não venceu
      fila.push(row)
    }
    this.requeueRows.clear()
    return fila
  }

  /** task-p2-1359 (subtarefa 1): requeue em memória só quando a linha já pode ser re-selecionada. */
  private enfileirarNovamente(row: OutboxRow): void {
    const permitidoEm = this.proximaTentativaPermitidaEmMs(row)
    if (permitidoEm != null && permitidoEm > this.now()) return // ainda em backoff por linha; o outbox persistido é a garantia durável
    if (this.requeueRows.size >= REQUEUE_MEMORIA_MAX) {
      const maisAntigo = this.requeueRows.keys().next().value
      if (maisAntigo !== undefined) this.requeueRows.delete(maisAntigo)
    }
    this.requeueRows.set(row.event_id, row)
  }

  /**
   * Status corrente publicado da tarefa (última entrega de `task.status.changed`
   * confirmada pela fronteira), com cache TTL — o consumo do comentário órfão de
   * subtarefa 2. Status fora do vocabulário derivado (`FIELD = 0`) devolve `null`
   * para que a tarefa NUNCA seja alvo de supersede por um rank desconhecido.
   */
  private async statusCorrentePorTarefa(taskIds: number[]): Promise<Map<number, string>> {
    const agoraMs = this.now()
    const saida = new Map<number, string>()
    const faltando: number[] = []
    // Poda oportunística: o cache é por tarefa e o processo é longo — entradas
    // vencidas saem quando o mapa cresce demais (nunca consulta o banco para podar).
    if (this.statusCorrenteCache.size > 1_000) {
      for (const [taskId, entrada] of this.statusCorrenteCache) {
        if (entrada.validoEmMs <= agoraMs) this.statusCorrenteCache.delete(taskId)
      }
    }
    for (const taskId of taskIds) {
      const cacheado = this.statusCorrenteCache.get(taskId)
      if (cacheado && cacheado.validoEmMs > agoraMs) {
        if (cacheado.status !== null) saida.set(taskId, cacheado.status)
        continue
      }
      faltando.push(taskId)
    }
    if (!faltando.length) return saida
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { task_id: number | string; last_status: string | null }>>(
        `SELECT s.task_id, s.last_status, FIELD(s.last_status, ${RANK_STATUS_VALUES}) AS rank_atual
           FROM realtime_task_status_state s
          WHERE s.task_id IN (${faltando.map(() => '?').join(', ')})`,
        faltando,
      )
      const vistos = new Set<number>()
      for (const row of rows) {
        const taskId = Number(row.task_id)
        if (!Number.isFinite(taskId)) continue
        vistos.add(taskId)
        const status = row.last_status == null ? null : String(row.last_status)
        // rank_atual = 0 → fora do vocabulário derivado: tratar como "sem referência".
        const utilizavel = status !== null && Number(row.rank_atual) > 0
        this.statusCorrenteCache.set(taskId, { status: utilizavel ? status : null, validoEmMs: agoraMs + SUPERSEDE_STATUS_CACHE_TTL_MS })
        if (utilizavel && status !== null) saida.set(taskId, status)
      }
      // Ausência de registro também é resposta: memoiza para não reconsultar todo ciclo.
      for (const taskId of faltando) {
        if (vistos.has(taskId)) continue
        this.statusCorrenteCache.set(taskId, { status: null, validoEmMs: agoraMs + SUPERSEDE_STATUS_CACHE_TTL_MS })
      }
    } catch {
      // Falha de leitura do estado de referência nunca derruba o ciclo: sem cache, o
      // próximo tenta de novo; a entrega das linhas selecionadas segue sua rotina.
      return saida
    }
    return saida
  }

  /**
   * task-p1-1522/postdeploy-1435 (subtarefa 2630) — supersede por status corrente.
   *
   * Problema que isto fecha: uma transição que o ingresso rejeitou para sempre
   * (HTTP 400) vira `'dead'`, e linhas de estações JÁ ULTRAPASSADAS da mesma tarefa
   * ficavam presas atrás dela para sempre. Evidência (batch `deploy-13ee292c`):
   * tarefa 1509 — seq2 `task.counters.updated` de `'planned'` morta, seq3
   * `planned→analyzing` pendurada.
   *
   * Regras (sem mudança de schema):
   *  - só `task.status.changed` / `task.counters.updated` (tipos não-colapsáveis —
   *    `chat/history`, `activity`, projeções de motor — nunca são tocados);
   *  - só linhas `pending`/`failed`/`dead` cujo DESTINO está estritamente ANTES do
   *    status corrente publicado (`realtime_task_status_state`, memoizado por TTL);
   *    destino igual ou depois sobrevive (pode ser a transição corrente, que o
   *    gate de dead-salto agora entrega, ou um ciclo real futuro);
   *  - `published`/`superseded` nunca são tocados;
   *  - tarefas sem registro de status (ou status fora do vocabulário derivado) não
   *    têm referência ⇒ nunca são alvo;
   *  - log estruturado por linha resolvida.
   *
   * Custo sob controle: 1 agregado por ciclo (usa o índice de pending) + 1
   * SELECT/1 UPDATE por lote de ≤50 tarefas, com status memoizado por TTL.
   */
  private async supersedidasPorStatusCorrente(): Promise<ResultadoSupersede> {
    if (this.supersedeEmAndamento) return { ok: true, supersededEventIds: new Set() }
    this.supersedeEmAndamento = true
    const supersededEventIds = new Set<string>()
    try {
      const [alvos] = await this.pool.query<TarefaAlvoSupersede[]>(
        `SELECT task_id
           FROM realtime_event_outbox
          WHERE task_id > 0
            AND delivery_status IN ('pending', 'failed', 'dead')
            AND type IN ('task.status.changed', 'task.counters.updated')
          GROUP BY task_id
          ORDER BY task_id ASC
          LIMIT 200`,
      )
      if (!Array.isArray(alvos) || !alvos.length) return { ok: true, supersededEventIds }
      const taskIds: number[] = []
      for (const alvo of alvos) {
        const taskId = Number(alvo.task_id)
        if (Number.isFinite(taskId) && taskId > 0 && !taskIds.includes(taskId)) taskIds.push(taskId)
      }
      if (!taskIds.length) return { ok: true, supersededEventIds }

      const corrente = await this.statusCorrentePorTarefa(taskIds)
      const idsComStatus = taskIds.filter((taskId) => corrente.has(taskId))
      for (let i = 0; i < idsComStatus.length; i += 50) {
        const lote = idsComStatus.slice(i, i + 50)
        // CASE com rank literal por tarefa (sem COLLATE/nome): evita mix de colação e
        // comparações por string; rank = posição em DERIVED_TASK_STATUS_VALUES (1-based).
        const caseRank = lote
          .map((taskId) => `WHEN ${taskId} THEN ${this.rankStatus(corrente.get(taskId)!)}`)
          .join(' ')
        const alvoIds = lote.map(() => '?').join(', ')
        const [linhas] = await this.pool.query<LinhaSuperavel[]>(
          `SELECT event_id AS eventId, task_id AS taskId, type AS eventType,
                  status AS destino, per_task_seq AS perTaskSeq
             FROM realtime_event_outbox
            WHERE task_id IN (${alvoIds})
              AND delivery_status IN ('pending', 'failed', 'dead')
              AND type IN ('task.status.changed', 'task.counters.updated')
              AND FIELD(status, ${RANK_STATUS_VALUES}) > 0
              AND FIELD(status, ${RANK_STATUS_VALUES}) < (CASE task_id ${caseRank} END)
            ORDER BY task_id ASC, per_task_seq ASC
            LIMIT 200`,
          lote,
        )
        if (!linhas.length) continue
        const eventIds = linhas.map((linha) => String(linha.eventId))
        for (const eventId of eventIds) supersededEventIds.add(eventId)
        await this.pool.query<ResultSetHeader>(
          `UPDATE realtime_event_outbox
              SET delivery_status = 'superseded', last_error = ?
            WHERE event_id IN (${eventIds.map(() => '?').join(', ')})
              AND delivery_status IN ('pending', 'failed', 'dead')`,
          [`Superseded pelo dispatcher: destino já ultrapassado pelo status corrente publicado da tarefa`, ...eventIds],
        )
        for (const linha of linhas) {
          const taskId = Number(linha.taskId)
          console.error(JSON.stringify({
            event: 'realtime_outbox_supersede_status_corrente',
            taskId,
            eventId: String(linha.eventId),
            type: String(linha.eventType),
            destino: linha.destino == null ? null : String(linha.destino),
            perTaskSeq: Number(linha.perTaskSeq),
            statusCorrente: corrente.get(taskId) ?? null,
            origem: 'dispatcher',
          }))
        }
      }
      return { ok: true, supersededEventIds }
    } catch (error) {
      if (isErroTransitorioDeBanco(error)) return { ok: false, error }
      // Erro de estrutura (ex.: scratch sem realtime_task_status_state) não pode
      // derrubar a entrega das linhas selecionáveis: loga e segue o ciclo.
      console.error(JSON.stringify({
        event: 'realtime_outbox_supersede_status_erro',
        erro: error instanceof Error ? error.message : String(error),
        codigo: (error as { code?: string } | undefined)?.code ?? null,
      }))
      return { ok: true, supersededEventIds }
    } finally {
      this.supersedeEmAndamento = false
    }
  }

  /** Rank canônico de um status na linha do tempo derivada (1-based; 0 = fora do vocabulário). */
  private rankStatus(status: string): number {
    return DERIVED_TASK_STATUS_VALUES.indexOf(status as (typeof DERIVED_TASK_STATUS_VALUES)[number]) + 1
  }

  /**
   * Um surto de queda do banco produz no máximo: 1 log de falha (transição
   * saudável→falhando) + 1 alerta após `maxAttemptsBeforeAlert` falhas
   * consecutivas. Os ciclos seguintes do mesmo surto são silenciosos; a
   * retomada na recuperação também é silenciosa (sem spam por tentativa).
   */
  private registrarFalhaTransitoriaDeCiclo(error: unknown): void {
    const atraso = Math.min(this.backoffBaseMs * (2 ** this.cicloFalhasConsecutivas), this.backoffMaxMs)
    this.cicloFalhasConsecutivas += 1
    this.proximoFlushPermitidoEmMs = this.now() + atraso
    this.consecutiveFailures += 1
    if (this.cicloFalhasConsecutivas === 1) {
      console.error(JSON.stringify({
        event: 'realtime_outbox_flush_falha_transitoria',
        erro: error instanceof Error ? error.message : String(error),
        codigo: (error as { code?: string } | undefined)?.code ?? null,
        proximoCicloEmMs: atraso,
        falhasConsecutivas: this.consecutiveFailures,
      }))
    }
    const threshold = this.config.maxAttemptsBeforeAlert ?? 5
    if (this.consecutiveFailures >= threshold && !this.alertEmitted) {
      console.error('[Motor v3] realtime: falha persistente ao publicar outbox; a mutação foi preservada e será reenviada')
      this.alertEmitted = true
    }
  }

  /**
   * Ciclo sem falha de banco: desarma backoff e fecha o surto de logs.
   * `zerarContadores` só quando nenhuma linha falhou — senão um ingresso de
   * HTTP caído (falhas de linha em todos os ciclos) nunca acumularia
   * `consecutiveFailures` até `maxAttemptsBeforeAlert`.
   */
  private registrarSucessoDoCiclo(zerarContadores: boolean): void {
    this.cicloFalhasConsecutivas = 0
    this.proximoFlushPermitidoEmMs = 0
    if (zerarContadores) {
      this.consecutiveFailures = 0
      this.alertEmitted = false
    }
  }

  /** task-p2-1359 (subtarefa 1): marca a linha como 'failed' persistindo attempts+1 e next_attempt_at com backoff exponencial por linha; ao atingir maxLineAttempts vira 'dead' (fora da seleção do despachante). Se o banco estiver caído, devolve 'banco' para o flush abortar o ciclo com backoff e requeue. */
  private async marcarLinhaComoFailed(row: OutboxRow, mensagem: string): Promise<ResultadoPublicacao> {
    // task-p2-1359 (subtarefa 1): attempts+1 persistido explicitamente; ao atingir maxLineAttempts a linha vira 'dead' com last_error e sai da seleção do despachante.
    const tentativasAposFalha = Number(row.attempts ?? 0) + 1
    const esgotada = tentativasAposFalha >= this.maxLineAttempts
    try {
      if (esgotada) {
        await this.pool.query(
          `UPDATE realtime_event_outbox SET delivery_status = 'dead', attempts = ?, last_error = ? WHERE event_id = ?`,
          [tentativasAposFalha, mensagem, row.event_id],
        )
      } else {
        // Backoff POR LINHA reutiliza transientBackoffBase/MaxMs como base semântica.
        const atrasoMs = this.atrasoProximaTentativaPorLinha(tentativasAposFalha)
        const proximaEmSegundos = Math.floor((this.now() + atrasoMs) / 1000)
        await this.pool.query(
          `UPDATE realtime_event_outbox SET delivery_status = 'failed', attempts = ?, next_attempt_at = FROM_UNIXTIME(?), last_error = ? WHERE event_id = ?`,
          [tentativasAposFalha, proximaEmSegundos, mensagem, row.event_id],
        )
      }
    } catch (dbError) {
      return { ok: false, motivo: 'banco', error: dbError, transitorio: isErroTransitorioDeBanco(dbError) }
    }
    this.consecutiveFailures++
    const threshold = this.config.maxAttemptsBeforeAlert ?? 5
    if (this.consecutiveFailures >= threshold && !this.alertEmitted) {
      console.error('[Motor v3] realtime: falha persistente ao publicar outbox; a mutação foi preservada e será reenviada')
      this.alertEmitted = true
    }
    return { ok: false, motivo: 'publicacao' }
  }

  /**
   * Nunca lança: sucesso publica e marca 'published'; falha do ingresso marca
   * 'failed' (com o contador/alerta históricos); falha TRANSITÓRIA do banco
   * em qualquer UPDATE (inclusive o do catch) devolve 'banco' para o flush
   * abortar o ciclo com backoff e requeue — sem rejeição para o chamador.
   */
  private async publishRow(row: OutboxRow): Promise<ResultadoPublicacao> {

    let event: RealtimeOutboxEvent
    try {
      event = {
        eventId: row.event_id, taskId: Number(row.task_id) || 1, sourceTaskId: row.source_task_id,
        projectId: Number(row.project_id), subtaskId: row.subtask_id == null ? null : Number(row.subtask_id),
        type: row.type, previousStatus: row.previous_status as RealtimeOutboxEvent['previousStatus'],
        status: row.status as RealtimeOutboxEvent['status'],
        payload: typeof row.payload === 'string' ? JSON.parse(row.payload) as Record<string, unknown> : row.payload,
        perTaskSeq: Number(row.per_task_seq), createdAt: new Date(row.created_at).toISOString(),
      }
    } catch (error) {
      // Linha envenenada (payload ilegível): same contrato de falha de
      // publicação — marca 'failed' com o motivo, nunca rejeita.
      const mensagem = error instanceof Error ? error.message : String(error)
      return this.marcarLinhaComoFailed(row, `Payload ilegível no outbox: ${mensagem}`)
    }
    try {
      if (this.config.publish) {
        await this.config.publish(event)
      } else if (this.config.endpoint) {
        const response = await this.fetchImpl(this.config.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.config.token ?? ''}`,
            'content-type': 'application/json',
            'idempotency-key': event.eventId,
          },
          body: JSON.stringify({
            eventId: event.eventId, occurredAt: event.createdAt, source: 'gerenteagentes-motor-v3',
            projectId: event.projectId, taskId: event.taskId, sourceTaskId: event.sourceTaskId,
            ...(event.subtaskId == null ? {} : { subtaskId: event.subtaskId }),
            type: event.type,
            payload: { ...event.payload, previousStatus: event.previousStatus, status: event.status,
              perTaskSeq: event.perTaskSeq },
          }),
        })
        if (!response.ok) throw new Error(`Ingresso realtime recusou ${event.eventId}: HTTP ${response.status}`)
      } else {
        throw new Error('Nenhum ingresso realtime configurado para o despachante')
      }
    } catch (error) {
      const mensagem = error instanceof Error ? error.message : String(error)
      // Falha do INGRESSO: registra 'failed' no outbox (comportamento
      // histórico) — se o banco também estiver caído, devolve 'banco' e o
      // flush cuida do requeue/backoff.
      return this.marcarLinhaComoFailed(row, mensagem)
    }

    try {
      await this.pool.query<ResultSetHeader>(
        `UPDATE realtime_event_outbox
            SET delivery_status = 'published', published_at = NOW(), attempts = attempts + 1, last_error = NULL
          WHERE event_id = ? AND delivery_status IN ('pending', 'failed')`, [row.event_id],
      )
    } catch (dbError) {
      // A publicação aconteceu; o marcador não persistiu. A linha continua
      // 'pending' no banco e será reenviada na recuperação (idempotência por
      // eventId no ingresso cobre a duplicidade). NÃO marca 'failed' aqui —
      // o evento foi de fato entregue.
      return { ok: false, motivo: 'banco', error: dbError, transitorio: isErroTransitorioDeBanco(dbError) }
    }
    this.consecutiveFailures = 0
    this.alertEmitted = false
    return { ok: true }
  }

  /**
   * task-p2-1359 (subtarefa 2): registra em log estruturado os antecessores
   * 'failed' além do backoff E da janela que destravam a fila de uma tarefa
   * (o "salto" que a nova cláusula NOT EXISTS permite). Decisão puramente em
   * memória sobre a própria fila do ciclo — zero queries extras. Um registro
   * por tarefa com salto, no máximo um por ciclo.
   */
  private registrarSaltosDeJanela(fila: OutboxRow[]): void {
    if (!fila.length || this.disorderWindowN <= 0) return
    const tarefasComSalto = new Set<number>()
    for (const row of fila) {
      const taskId = Number(row.task_id)
      if (!Number.isFinite(taskId) || taskId <= 0 || tarefasComSalto.has(taskId)) continue
      const seqAtual = Number(row.per_task_seq)
      let saltou = false
      for (const anterior of fila) {
        if (anterior === row) continue
        if (Number(anterior.task_id) !== taskId) continue
        const seqAnterior = Number(anterior.per_task_seq)
        // Antecessor na mesma fila já é evidência de que linhas bloqueantes foram puladas.
        if (seqAnterior < seqAtual && seqAnterior <= seqAtual - this.disorderWindowN - 1) { saltou = true; break }
      }
      if (!saltou) continue
      console.error(JSON.stringify({
        event: 'realtime_outbox_janela_desordem_salto',
        taskId,
        linhaDestravada: row.event_id,
        perTaskSeq: seqAtual,
        disorderWindowN: this.disorderWindowN,
      }))
      tarefasComSalto.add(taskId)
    }
  }

  /**
   * task-p1-1522/postdeploy-1435 (subtarefa 2630): registra em log estruturado as
   * linhas selecionadas que só puderam ser entregues porque bloqueadores `'dead'`
   * deixaram de prender a cauda a qualquer distância (mudou de comportamento no
   * gate NOT EXISTS). Diferente do salto de janela (decisão em memória sobre a
   * própria fila), aqui a evidência vem do próprio banco: a coluna
   * `bloqueadores_nao_viveis` conta, por linha, os antecessores `'dead'` saltados —
   * um registro por linha com salto, no máximo um por tarefa/ciclo.
   */
  private registrarSaltosDeBloqueadoresNaoViveis(fila: OutboxRow[]): void {
    if (!fila.length) return
    const tarefasRegistradas = new Set<number>()
    for (const row of fila) {
      const saltados = Number(row.bloqueadores_nao_viveis ?? 0)
      if (!Number.isFinite(saltados) || saltados <= 0) continue
      const taskId = Number(row.task_id)
      if (!Number.isFinite(taskId) || taskId <= 0 || tarefasRegistradas.has(taskId)) continue
      console.error(JSON.stringify({
        event: 'realtime_outbox_dead_salto',
        taskId,
        linhaDestravada: row.event_id,
        perTaskSeq: Number(row.per_task_seq),
        bloqueadoresDeadSaltados: saltados,
      }))
      tarefasRegistradas.add(taskId)
    }
  }
}
