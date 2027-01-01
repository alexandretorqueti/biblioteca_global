/**
 * Sonda canônica de vivência da SESSÃO do Monitor pós-deploy (tarefa
 * tarefa posdeploy: liberar lane por morte de lease (heartbeat), subtarefa 1/R1 — requisitos confirmados por Alexandre em 26/12/2026).
 *
 * Contexto (evidência do dia): a lane pós-deploy (maxConcurrent=1) ficou presa duas vezes por leases órfãs e o heartbeat de linha congelou enquanto a sessão seguiu viva no Gateway (deploy-877ea479: linha deletada ~20:32Z com a sessão rodando até 21:54Z; veredito nunca coletado). Regra derivada: NENHUMA decisão de zumbi pós-deploy pode ser tomada sem antes sondar a sessão no Gateway — heartbeat de linha é apenas um sinal FRACO; a verdade está no `sessions.describe`.
 *
 * Classificação determinística (`PostDeploySessionProbeStatus`):
 * - `alive`: run em andamento (describe reporta atividade/lane ocupada) → dono vivo, lease deve SER renovada/adotada, jamais liberar a lane.
 * - `done`: run finalizado COM resposta disponível → consumidor coleta o veredito aqui mesmo.
 * - `dead`: describe HTTP 404 (sessão inexistente) OU terminal sem veredito → dono morto SEM trabalho recuperável; só depois de falha consecutiva confirmada quando não-há-certeza.
 * - `unknown`: erro transitório/timeout/rede do describe — NUNCA tratado como morte; exige falha consecutiva confirmada pelo contador interno (default 3). O status já reflete isso: enquanto `consecutiveFailures < threshold`, devolve `unknown`; somente ao atingir o limite uma única chamada com erro NÃO-classificável vira `dead` (sem certeza absoluta ⇒ nunca se crema/zumbifica).
 *
 * Taxonomia compartilhada (fonte única, sem regex duplicada): erros transitórios via `isTransientConsoleError`, ausência da sessão via `isSessionNotFoundError`, assinatura textual via `classifyFailureSignature`. A sonda é pura e stateless por chamada; o contador de falhas consecutivas vive na instância (`createPostDeploySessionProbe`) para que os callers das subtarefas 2-4 compartilhem a MESMA contagem por sessão sondada.
 *
 * ⚠️ PRECEDÊNCIA DO AGENTID (R4, hardening pós-deploy / incidente 29-12 task-p2-1385): esta sonda NÃO deriva agentId — quem chama deve passar o agente REAL extraído da sessionKey (`agent:<agentId>:<restante>`), pois o describe do Gateway é keyed por key+agentId e um agentId errado gera 404 FALSO contra uma sessão viva. Em `PostDeployVerifier` a resolução canônica é `resolveAgentIdFromSessionKey(sessionKey, tasks[].agent_id || 'biblioteca-global')`: a CHAVE VENCE o registro da tarefa; os fallbacks só se aplicam quando a key não carrega o padrão. Cache key interna = `sessionKey|agentId`, então sondar a mesma sessão com agentIds diferentes cria estados distintos de contador.
 *
 * Precedência determinística do describe bem-sucedido: sinal de run ativo (`laneBusy`/`activity.fingerprint`) ⇒ `alive` SEMPRE vence (R1: nunca decidir por cima de sessão viva, ainda que o payload traga `isComplete` obsoleto); terminal (`isComplete`/`isFailed`) com resposta ⇒ `done`; terminal sem resposta ⇒ `dead`; não-terminal sem nenhum sinal ⇒ `unknown` — ambiguidade jamais vira morte nem veredito obsoleto.
 */

import { asError, isSessionNotFoundError, isTransientConsoleError } from './consoleTransientErrors.js'
import { classifyFailureSignature } from './failureSignature.js'

/** Status classificado da sessão pós-deploy no Gateway. */
export type PostDeploySessionProbeStatus = 'alive' | 'done' | 'dead' | 'unknown'

/**
 * Sessão alvo da sondagem — mesma forma usada pelos clientes Console existentes.
 *
 * ⚠️ PRECEDÊNCIA DO AGENTID (R4, hardening pós-deploy / incidente 29-12 task-p2-1385):
 * o describe do Gateway é keyed por `sessionKey` + `agentId`, e a sessão vive no agente REAL
 * apontado pela própria chave (`agent:<agentId>:<restante>`). Um agentId errado gera 404 FALSO
 * contra uma sessão viva — exatamente a classe de bug deste requisito. Por isso:
 * - O chamador DEVE derivar `agentId` da sessionKey antes de montar este target (em motor-v3: `resolveAgentIdFromSessionKey(sessionKey, tasks[].agent_id || 'biblioteca-global')`). A CHAVE VENCE o registro da tarefa; os fallbacks só se aplicam quando a key não carrega o padrão `agent:`.
 * - Esta sonda NÃO deriva nem reescreve agentId: ela consome o que o chamador passou, para manter a decisão num único ponto e auditável.
 */
export interface PostDeploySessionTarget {
  /** sessionId do registro local; pode ser '' quando só a key é conhecida (describe é keyed por sessionKey+agentId). */
  sessionId?: string
  sessionKey: string
  /** Agente REAL da sessão — preferencialmente extraído do prefixo `agent:<id>:` da sessionKey (ver nota R4 acima). */
  agentId: string
}

/** Shape mínimo do describe consumido pela sonda (compatível com ConsoleHttpApi.getSessionStatus / AnalystConsole). */
export interface PostDeploySessionDescribeStatus {
  isComplete?: boolean
  isFailed?: boolean
  lastResponse?: string | null
  error?: string | null
  laneBusy?: boolean
  activity?: { fingerprint?: string; repeatedToolCalls?: number } | null
  finishReason?: string | null
  lastRunError?: string | null
}

/** Porta mínima de Console exigida pela sonda (mesmo contrato dos consumidores existentes). */
export interface PostDeploySessionProbeConsoleApi {
  getSessionStatus(session: PostDeploySessionTarget): Promise<PostDeploySessionDescribeStatus>
}

/** Evidência retornada junto do status para uso pelos callers das subtarefas 2-4. */
export interface PostDeploySessionProbeResult {
  status: PostDeploySessionProbeStatus
  target: PostDeploySessionTarget
  /** Timestamp da observação (Date.now() no momento da sondagem/classificação). */
  observedAt: number | null
  /** Última resposta disponível quando `done` (texto bruto do veredito, sem parse). */
  lastResponse?: string | undefined
  /** Assinatura determinística derivada via classifyFailureSignature quando há evidência textual (`lastRunError`). */
  failureSignature?: ReturnType<typeof classifyFailureSignature> | undefined
  /** Motivo humano-legível da classificação (auditoria/logs). */
  reason: string
  /** true quando a decisão veio de erro transitório ainda não confirmado por falhas consecutivas. */
  transient?: boolean | undefined
  /**
   * Sinal de progresso observado nesta sondagem (R1 — tarefa
   * hardening verificacao-pos-deploy): fingerprint da atividade (+
   * repeatedToolCalls) reportado pelo describe, ou null quando o describe não
   * trouxe atividade comparável. Presente somente em sondagens com describe
   * bem-sucedido.
   */
  progressSignal?: string | null
  /**
   * R1: true quando há sinal de run ativo AGORA E o sinal difere da última
   * sondagem da MESMA sessão (chave sessionKey+agentId) — ou quando não há
   * baseline anterior (a própria vivência observada neste ponto de decisão é a
   * evidência nova). False = sessão viva mas SEM progresso observável desde a
   * última sondagem (ou describe não comparável): quem decide por este campo
   * (ex.: extensão de deadline em parede de timeout) NÃO deve tratá-lo como
   * progresso. Presente somente em sondagens com describe bem-sucedido.
   */
  progressedSinceLastProbe?: boolean
  /**
   * task-p2-1385 (subtarefa 5 + portado órfão ad13f97c): fingerprint da atividade
   * reportada pelo describe (`activity.fingerprint`) — evidência CRUA de progresso usada pelo
   * PostDeploySessionWatchdog para distinguir "sessão viva E mudando" de "viva mas congelada"
   * entre ciclos. `null` quando o Gateway não trouxe fingerprint comparável ou não há run ativo;
   * `undefined` em ramos sem describe comparável; presente apenas em sondagens com describe
   * bem-sucedido e status='alive'.
   */
  activityFingerprint?: string | null | undefined
}

export interface CreatePostDeploySessionProbeOptions {
  consoleApi: PostDeploySessionProbeConsoleApi | null | undefined
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void } | null | undefined
  /** Nº mínimo de erros NÃO-classificáveis consecutivos antes de declarar `dead`. Default 3. */
  deadAfterConsecutiveFailures?: number
}

/** Contador interno por sessão sondada — chaveado por sessionKey+agentId. */
interface ProbeState {
  consecutiveUnknownFailures: number
  lastObservedAt: number | null
  /**
   * Baseline de progresso (R1): fingerprint(+repeatedToolCalls) da última
   * sondagem bem-sucedida. `hasBaseline=false` = primeira observação da
   * sessão nesta instância (sem comparação possível).
   */
  hasBaseline: boolean
  lastProgressSignal: string | null
}

const DEFAULT_DEAD_AFTER_CONSECUTIVE_FAILURES = 3

/** Normaliza a chave do contador (mesma entrada ⇒ mesma chave, independente de campos extras). ⚠️ R4: quem chama deve derivar agentId DA CHAVE (`resolveAgentIdFromSessionKey`) antes de montar o target — uma mesma sessão viva sondada por duas portas diferentes cria dois estados independentes aqui, preservando a contagem por porta. */
function probeStateKey(target: PostDeploySessionTarget): string {
  return `${target.sessionKey ?? ''}|${target.agentId ?? ''}`
}

/** Extrai texto evidenciável da resposta/erro do describe para assinatura determinística. */
function evidenceText(status: PostDeploySessionDescribeStatus, errorMessage?: string): string {
  const parts = [status.lastRunError, status.error, errorMessage].filter(Boolean).map(String)
  return parts.join(' ').trim()
}

/** true quando o describe prova run em andamento (lane ocupada ou atividade observada). */
function hasActiveRunSignal(status: PostDeploySessionDescribeStatus): boolean {
  if (status.laneBusy === true) return true
  // activity com fingerprint presente é sinal positivo de progresso observado; ausência não adia nem mata.
  return Boolean(status.activity && typeof status.activity.fingerprint === 'string' && status.activity.fingerprint.length > 0)
}

/**
 * Sinal de progresso comparável (R1): fingerprint da atividade + contagem de
 * tool-calls repetidos, normalizados em texto estável. null quando o describe
 * não trouxe atividade comparável (só laneBusy, ou nada) — nesse caso a
 * comparação de progresso não tem o que contrastar e `progressedSinceLastProbe`
 * decide pela ausência/presença de baseline.
 */
function progressSignalOf(status: PostDeploySessionDescribeStatus): string | null {
  const activity = status.activity
  if (!activity) return null
  const fingerprint = typeof activity.fingerprint === 'string' ? activity.fingerprint.trim() : ''
  const repeated = Number.isFinite(activity.repeatedToolCalls) ? Number(activity.repeatedToolCalls) : 0
  if (!fingerprint && repeated === 0) return null
  return `${fingerprint}|r${repeated}`
}

/**
 * Cria a sonda canônica de vivência da sessão pós-deploy. A instância mantém o contador de falhas consecutivas POR SESSÃO — os callers das subtarefas 2-4 devem compartilhar uma única instância por alvo para que "falha consecutiva confirmada" tenha semântica real entre ciclos de renew/boot-sweep.
 */
export function createPostDeploySessionProbe(options: CreatePostDeploySessionProbeOptions) {
  const deadAfter = Math.max(1, options.deadAfterConsecutiveFailures ?? DEFAULT_DEAD_AFTER_CONSECUTIVE_FAILURES)
  const states = new Map<string, ProbeState>()

  function stateFor(target: PostDeploySessionTarget): ProbeState {
    const key = probeStateKey(target)
    let state = states.get(key)
    if (!state) {
      state = { consecutiveUnknownFailures: 0, lastObservedAt: null, hasBaseline: false, lastProgressSignal: null }
      states.set(key, state)
    }
    return state
  }

  /** Limpa o estado acumulado de uma sessão (ex.: veredito coletado/lanche liberada). Aditivo e opcional. */
  function forget(sessionKey: string, agentId?: string): void {
    for (const [key] of Array.from(states.entries())) {
      if (sessionKey && !key.startsWith(`${sessionKey}|`)) continue
      if (agentId !== undefined && !key.endsWith(`|${agentId}`)) continue
      states.delete(key)
    }
  }

  async function probe(target: PostDeploySessionTarget): Promise<PostDeploySessionProbeResult> {
    const observedAt = Date.now()
    const state = stateFor(target)

    if (!options.consoleApi || typeof options.consoleApi.getSessionStatus !== 'function') {
      // Sem Console consultável não há como provar nada — jamais `dead`. O contador NÃO avança aqui: sem chamada bem-sucedida ou falha classificável, não há evidência nova; a decisão fica em `unknown` até um caller com acesso real ao describe confirmar morte por outra via (404 explícito). Isso preserva a regra R1: heartbeat/silêncio local nunca zumbificam sozinho.
      return {
        status: 'unknown',
        target,
        observedAt: null,
        reason: 'console_api_indisponivel_para_sondagem',
        transient: true,
      }
    }

    let status: PostDeploySessionDescribeStatus | null = null
    let errorMessage: string | undefined
    try {
      status = await options.consoleApi.getSessionStatus({ sessionId: target.sessionId ?? '', sessionKey: target.sessionKey, agentId: target.agentId })
    } catch (error) {
      errorMessage = asError(error).message
    }

    // 404 canônico do describe ⇒ sessão inexistente no Gateway: MORTE SEM DÚVIDA (fonte única isSessionNotFoundError). Não depende de contagem — é fato estrutural codificado na mensagem.
    if (errorMessage !== undefined && isSessionNotFoundError(new Error(errorMessage))) {
      state.consecutiveUnknownFailures = 0
      state.lastObservedAt = observedAt
      return { status: 'dead', target, observedAt, reason: 'sessao_inexistente_no_gateway_404' }
    }

    // Erro transitório/rede NUNCA vira morte; conta como falha não-confirmada e devolve unknown. Só ao atingir o limite uma chamada com erro NÃO-transiente classificado pode escalar para dead (sem certeza absoluta ⇒ nunca se crema um claim/zumbifica uma execução viva). Observação: erros transientes RESETAM o contador porque indicam que o problema é infra momentânea, não ausência da sessão — a próxima sondagem bem-sucedida decide com evidência fresca.
    if (status === null) {
      const error = new Error(errorMessage ?? 'desconhecido')
      if (isTransientConsoleError(error)) {
        state.consecutiveUnknownFailures = 0
        options.logger?.warn?.('[postDeploySessionProbe] describe transitório — mantendo unknown', { sessionKey: target.sessionKey, agentId: target.agentId, consecutiveFailures: state.consecutiveUnknownFailures })
        return { status: 'unknown', target, observedAt: null, reason: `erro_transitorio_describe`, transient: true }
      }
      state.consecutiveUnknownFailures += 1
      const signature = classifyFailureSignature({ text: evidenceText({}, errorMessage) })
      if (state.consecutiveUnknownFailures >= deadAfter && signature !== 'provider_unavailable' && signature !== 'run_timeout') {
        // Só declara morte quando as falhas consecutivas confirmaram e a assinatura NÃO aponta para parede de provedor/tempo (essas podem ser transitórias disfarçadas; R1 exige cautela máxima antes de zumbificar). Em caso duvidoso mantém unknown.
        return { status: 'dead', target, observedAt, reason: `falhas_consecutivas_confirmadas(${state.consecutiveUnknownFailures})_sem_certeza_absoluta`, failureSignature: signature }
      }
      return { status: 'unknown', target, observedAt: null, reason: `describe_falhou_nao_classificado_${signature}(consecutivos=${state.consecutiveUnknownFailures}/${deadAfter})`, transient: false }
    }

    // Describe respondeu com sucesso ⇒ qualquer contagem anterior está invalidada por evidência fresca.
    state.consecutiveUnknownFailures = 0
    state.lastObservedAt = observedAt

    // R1 (hardening verificacao-pos-deploy): comparação de progresso vs a
    // última sondagem da MESMA sessão. Sinal = fingerprint(+repeatedToolCalls);
    // sem baseline (primeira observação), a própria vivência no ponto de
    // decisão já é evidência nova. A baseline é atualizada em TODA sondagem
    // bem-sucedida (não só nas alive): progresso se mede contra a observação
    // anterior real, qualquer que tenha sido o status dela.
    const progressSignal = progressSignalOf(status)
    const runSignalNow = hasActiveRunSignal(status)
    const progressed = runSignalNow && (!state.hasBaseline || progressSignal !== state.lastProgressSignal)
    state.hasBaseline = true
    state.lastProgressSignal = progressSignal
    // task-p2-1385 subtarefa 2: fingerprint cru do describe exposto para o watchdog de estagnação
    // (o watchdog compara este valor entre ciclos; a sonda segue stateless por chamada).
    const rawFingerprint = status.activity && typeof status.activity.fingerprint === 'string' ? status.activity.fingerprint.trim() : ''
    const activityFingerprint = runSignalNow && rawFingerprint.length > 0 ? rawFingerprint : null
    const progressFields = { progressSignal, progressedSinceLastProbe: progressed, activityFingerprint }

    // 1) Run em andamento / lane ocupada ⇒ ALIVE tem precedência absoluta sobre done/dead: nunca liberar a lane por cima de sessão viva (R1 explícito — linha congelada + sessão running = dono morto mas trabalho vivo; renovar/adotar lease). O sinal positivo vence até um `isComplete` obsoleto no mesmo payload.
    const activeFingerprint = typeof status.activity?.fingerprint === 'string' && status.activity.fingerprint.length > 0
      ? status.activity.fingerprint
      : undefined
    if (runSignalNow || activeFingerprint !== undefined) {
      // task-p2-1385 subtarefa 5: fingerprint exposto para o watchdog distinguir progresso real de run congelado.
      return { status: 'alive', target, observedAt, reason: 'run_em_andamento_ou_lane_ocupada', ...progressFields, ...(activeFingerprint !== undefined ? { activityFingerprint: activeFingerprint } : {}) }
    }

    const terminal = status.isComplete === true || status.isFailed === true

    // 2) Não-terminal sem nenhum sinal de run ativo: sessão EXISTE no Gateway mas não há evidência de vida nem de término. Ambiguidade ⇒ `unknown` — nunca `dead` (R1 proíbe zumbificar sem 404/terminal confirmado) e nunca `done` com texto obsoleto de run anterior.
    if (!terminal) {
      return { status: 'unknown', target, observedAt, reason: 'sessao_existe_sem_run_ativo_nem_terminal', ...progressFields }
    }

    // 3) Terminal COM resposta disponível ⇒ DONE (consumidor coleta o veredito aqui mesmo; evita perder trabalho como no incidente deploy-877ea479). lastResponse vazia em terminal não é veredito recuperável — cai na regra 4.
    const responseText = typeof status.lastResponse === 'string' ? status.lastResponse.trim() : ''
    if (responseText.length > 0) {
      return { status: 'done', target, observedAt, reason: 'terminal_com_veredito_disponivel', lastResponse: status.lastResponse as string | undefined, failureSignature: classifyFailureSignature({ text: evidenceText(status), finishReason: status.finishReason ?? null }), ...progressFields }
    }

    // 4) Terminal SEM veredito/resposta ⇒ DEAD (sessão inexistente funcionalmente para o pós-deploy). Assinatura textual quando houver evidência de parede física.
    const terminalSignature = classifyFailureSignature({ text: evidenceText(status), finishReason: status.finishReason ?? null })
    return { status: 'dead', target, observedAt, reason: 'terminal_sem_veredito', failureSignature: terminalSignature, ...progressFields }
  }

  return { probe, forget }
}

/** Atalho stateless para chamadas pontuais sem contagem compartilhada (usa sempre threshold=1 e estado efêmero). Prefira createPostDeploySessionProbe nos loops de renew/boot-sweep. */
export async function probePostDeploySessionStatus(
  consoleApi: PostDeploySessionProbeConsoleApi | null | undefined,
  target: PostDeploySessionTarget,
): Promise<PostDeploySessionProbeResult> {
  const instance = createPostDeploySessionProbe({ consoleApi, deadAfterConsecutiveFailures: 1 })
  return instance.probe(target)
}
