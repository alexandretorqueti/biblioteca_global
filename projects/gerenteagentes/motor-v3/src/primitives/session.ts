/**
 * Primitivas de sessão (interação com Console OpenClaw)
 */

import { createHash } from 'node:crypto'
import type { PrimitiveDefinition, PrimitiveContext, PrimitiveResult } from './types.js'
import { asError, isTransientConsoleError, TRANSIENT_CREATE_RETRY_DELAYS_MS, TRANSIENT_POLL_ERROR_LIMIT } from '../shared/consoleTransientErrors.js'

/**
 * Intervalo de renovação da lease de intenção (tarefa posdeploy-claim-lease-
 * resiliencia-1, subtarefa 2): enquanto a primitiva `session_create` aguarda,
 * o dono da execução é notificado para renovar heartbeat/lease. Menor que o
 * TTL default (MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS = 120s) com margem.
 */
export const POSTDEPLOY_LEASE_RENEW_MS = 45_000

/**
 * Teto do label/key de sessão no Console (batch deploy-4e371b3b, 17/12): o
 * Console responde HTTP 400 `label: String must contain at most 200
 * character(s)` quando a sessionKey ultrapassa 200 chars — e o WorkerLauncher
 * trata 400 como parede da execução. `createSession` envia `label: key`
 * (ConsoleHttpApi), então a sessionKey é o valor limitado.
 *
 * ⚠️ O QUE É ENVIADO ≠ O QUE É ARMAZENADO (bloqueio 5452 / subtarefa 2531, task
 * syncfix-9, 2026-12-30): o Console compõe a chave canônica como
 * `agent:<agentId>:<key>` antes de persistir, e é esse valor que chega em
 * `tarefa_contextos_execucao.sessao_chave` / `tarefa_chat_entregas.sessao_chave`
 * (VARCHAR(200)). Com taskId slug de 64 chars + executionId de ~69, a key
 * baseline_fix tinha 176 chars (≤ 200, então `capSessionKey` NÃO cortava) e a
 * linha armazenada estourava para 201 → `Data too long for column
 * 'sessao_chave'` no INSERT do hook `onSessionCreated`: o createSession no
 * Console tinha sucesso (sessão zumbi a cada retry) e as 2 tentativas da
 * subtarefa queimavam no banco. `storedSessionKeyMaxChars()` desconta o
 * prefixo `agent:<agentId>:` (agentId do motor, default `programador-senior`)
 * para que o teto proteja o valor ARMAZENADO, não só o enviado.
 */
export const CONSOLE_SESSION_LABEL_MAX_CHARS = 200
export const MONITOR_SESSION_KEY_PREFIX = 'analysis-monitor-'
const SESSION_KEY_HASH_CHARS = 12

/** agentId default do motor no OpenClaw (mesma fonte das keys `agent:<id>:…`). */
export const CONSOLE_AGENT_ID_DEFAULT = 'programador-senior'

/** Custo do prefixo `agent:<agentId>:` que o Console acrescenta à key. */
export function consoleAgentKeyPrefixLength(agentId?: string): number {
  const id = String(agentId ?? process.env.MOTOR_AGENT_ID ?? CONSOLE_AGENT_ID_DEFAULT).trim() || CONSOLE_AGENT_ID_DEFAULT
  return `agent:${id}:`.length
}

/**
 * Teto da key CONSTRUÍDA pelo motor tal como armazenada pelo Console:
 * 200 − `agent:<agentId>:` (23 com `programador-senior` ⇒ 177).
 */
export function storedSessionKeyMaxChars(agentId?: string): number {
  return Math.max(1, CONSOLE_SESSION_LABEL_MAX_CHARS - consoleAgentKeyPrefixLength(agentId))
}

/**
 * Gera a sessionKey do Monitor pós-deploy com teto determinístico.
 *
 * Formato canônico: `analysis-monitor-{modelo}-{taskId}-b{blockerRef}`.
 * Quando o id composto excede `maxChars`, o excedente é substituído por um
 * hash SHA-256 (12 hex) da key COMPLETA: o prefixo reconhecível
 * `analysis-monitor-` e o início do dinâmico sobrevivem, e entradas distintas
 * produzem keys distintas (o hash discrimina a cauda truncada). Mesma entrada
 * ⇒ mesma key (determinístico — exige o resgate de veredito órfão localizar a
 * sessão pelo sessionKey após restart).
 *
 * Exportado puro para reuso: o PostDeployVerifier/resgate (subtarefa 3)
 * reconstrói a key exata da sessão auditada sem depender do handler.
 */
export function buildMonitorSessionKey(
  modelName: string,
  taskId: string | number,
  blockerRef: string | number,
  maxChars: number = storedSessionKeyMaxChars(),
): string {
  return capSessionKey(
    MONITOR_SESSION_KEY_PREFIX,
    `${MONITOR_SESSION_KEY_PREFIX}${modelName}-${taskId}-b${blockerRef}`,
    maxChars,
  )
}

/**
 * Teto determinístico compartilhado de sessionKey (incidente do label >200 no
 * Console): preserva o prefixo reconhecível e substitui o excedente por hash
 * SHA-256 (12 hex) da key COMPLETA. Mesma entrada ⇒ mesma key; entradas
 * distintas produzem keys distintas (o hash discrimina a cauda truncada).
 */
function capSessionKey(prefix: string, fullKey: string, maxChars: number): string {
  if (fullKey.length <= maxChars) return fullKey
  const hash = createHash('sha256').update(fullKey).digest('hex').slice(0, SESSION_KEY_HASH_CHARS)
  const dynamic = fullKey.slice(prefix.length)
  const headBudget = Math.max(0, maxChars - prefix.length - hash.length - 1)
  let head = dynamic.slice(0, headBudget)
  let candidate = `${prefix}${head}-${hash}`
  // Salvaguarda para entradas multibyte: o teto vale em chars E em bytes UTF-8.
  while (head.length > 0 && (candidate.length > maxChars || Buffer.byteLength(candidate, 'utf8') > maxChars)) {
    head = head.slice(0, -1)
    candidate = `${prefix}${head}-${hash}`
  }
  return candidate
}

export const BASELINE_FIX_SESSION_KEY_PREFIX = 'analysis-baseline-fix-'

/**
 * Gera a sessionKey da sessão de correção de baseline (baseline_fix) com teto
 * determinístico e unicidade POR EXECUÇÃO (task baseline-fix-sessao-por-execucao-1,
 * subtarefa 2379 — evidência do bloqueio 5373 / 2026-12-24).
 *
 * Formato canônico: `analysis-baseline-fix-{modelo}-{taskId}-s{subtaskId}-e{executionId}`.
 * Antes a key era estável por modelo+tarefa+subtarefa durante o dia inteiro
 * (`-s${subtaskId ?? executionId}` sem sufixo de execução): reexecuções da
 * mesm subtarefa reativavam a MESMA sessão do Console, acumulando contexto
 * (856KB/458KB observados → mortes por overflow/compaction) e disparando
 * `development_session_loop_detected` pelo briefing repetido na mesma sessão.
 * Com `-e{executionId}`, cada tentativa/reexecução (executionId novo) começa
 * em sessão limpa; retomadas/orçamento DENTRO da mesma execução mantêm a key
 * (determinismo exigido pelo budget-resume de c6e66bd7). A criação da nova
 * sessão fecha a anterior via registro de sessões (hook onSessionCreated →
 * supersede por (subtarefa, purpose)), expirando as linhas antigas antes do
 * briefing novo.
 */
export function buildBaselineFixSessionKey(
  modelName: string,
  taskId: string | number,
  subtaskId: string | number | null | undefined,
  executionId: string | number,
  maxChars: number = storedSessionKeyMaxChars(),
): string {
  const subRef = subtaskId ?? executionId
  return capSessionKey(
    BASELINE_FIX_SESSION_KEY_PREFIX,
    `${BASELINE_FIX_SESSION_KEY_PREFIX}${modelName}-${taskId}-s${subRef}-e${executionId}`,
    maxChars,
  )
}

/**
 * create_session - Cria sessão no Console
 *
 * Tolerância transitória na criação (bloqueio 5308, task-p2-1281/2159,
 * 2026-12-14): erro de infraestrutura Console/Gateway no momento do
 * `createSession` (502/503/504, "Gateway connection closed", ECONN*) não
 * reflete capacidade do modelo — re-tenta na MESMA chamada da primitiva com
 * backoff limitado (`TRANSIENT_CREATE_RETRY_DELAYS_MS`, sobrescrevível via
 * `params.transientRetryDelaysMs`). Esgotadas as re-tentativas, o resultado
 * carrega `data.transient = true` para que o chamador (WorkerLauncher) adie a
 * execução SEM queimar tentativa e SEM promover modelo. Erros NÃO transitórios
 * (ex.: 4xx) mantêm o comportamento atual: falha imediata na 1ª chamada, sem
 * retry e sem sinal transitório.
 */
export const createSession: PrimitiveDefinition = {
  code: 'create_session',
  name: 'Criar sessão no Console',
  domain: 'session',
  handler: async (context: PrimitiveContext, params?: Record<string, any>): Promise<PrimitiveResult> => {
    // Declarada ANTES do `try`: o uso no `finally` exige visibilidade no
    // escopo da função inteira (TS não resolve let declarado em bloco
    // aninhado usado fora dele).
    let cleanupLeaseRenewal: (() => void) | undefined
    try {
      if (!context.consoleApi) {
        return { success: false, error: 'Console API não disponível' }
      }

      // Retomada NA MESMA SESSÃO (task-p2-1397/2489 — clarificação 29/12, a
      // sonda do dono provou que a sessão pausada pelo yield segue viva no
      // Gateway): o dono pré-definiu sessionId/sessionKey e ligou a flag; a
      // primitiva NÃO cria sessão — a criação nova seria exatamente o
      // comportamento que o usuário inverteu (duas sessões para o mesmo
      // trabalho). As operações subsequentes (send/status/history) são
      // keyed por sessionKey+agentId no ConsoleHttpApi, então o sessionId
      // pré-definido funciona como pseudônimo local de roteamento (mesmo
      // contrato do resgate órfão, que sonda com sessionId '').
      // Monouso: consumir a flag garante que a próxima tentativa da cadeia
      // (escalada de modelo) volta ao fluxo histórico de sessão própria.
      // Nunca envia mensagem aqui — injection em run ativo segue vedada
      // (decisão Alexandre, incidente 1137; guard lane-busy do send).
      if (
        context.sessionKind === 'monitor'
        && context.resumeExistingSession === true
        && typeof context.sessionId === 'string' && context.sessionId.trim().length > 0
        && typeof context.sessionKey === 'string' && context.sessionKey.trim().length > 0
      ) {
        const resumedSessionKey = context.sessionKey
        const resumedSessionId = context.sessionId
        context.resumeExistingSession = false
        context.logger?.info('session_create: retomada na MESMA sessão (sem criar nova)', {
          sessionId: resumedSessionId,
          sessionKey: resumedSessionKey,
        })
        return { success: true, data: { sessionId: resumedSessionId, sessionKey: resumedSessionKey, createAttempts: 0, resumedSameSession: true } }
      }

      // Extrai nome do modelo removendo prefixo do provider (ex.: openai/gpt-5.6-luna → gpt-5.6-luna)
      // Fallback para console-default quando context.model estiver ausente
      const modelName = context.model ? context.model.split('/').pop()! : 'console-default'
      const sessionKey = context.sessionKind === 'monitor'
        ? buildMonitorSessionKey(modelName, context.taskId, context.monitorBlockerId ?? context.executionId)
        : context.sessionKind === 'baseline_fix'
          ? buildBaselineFixSessionKey(modelName, context.taskId, context.subtaskId, context.executionId)
        : context.subtaskId == null
          ? (() => { throw new Error('Sessão DEV exige subtaskId') })()
          : `dev-${modelName}-${context.taskId}-s${context.subtaskId}`
      
      const delays = Array.isArray(params?.transientRetryDelaysMs)
        ? (params!.transientRetryDelaysMs as unknown[]).map((ms) => Number(ms) || 0)
        : [...TRANSIENT_CREATE_RETRY_DELAYS_MS]
      const maxCreateAttempts = delays.length + 1

      // Claim à prova de morte (tarefa posdeploy-claim-lease-resiliencia-1,
      // subtarefa 2): notifica o dono da execução com a key PREVISTA antes do
      // primeiro createSession — é a única janela em que batch→sessão pode ser
      // vinculado ANTES da criação real. O hook persiste a intenção + renova a
      // lease curta na linha postdeploy; falha nunca derruba a criação.
      if (context.sessionKind === 'monitor' && typeof context.onSessionCreateAttempt === 'function') {
        const notify = () => {
          try {
            context.onSessionCreateAttempt!({
              sessionKey,
              modelName,
              taskId: context.taskId,
              blockerRef: context.monitorBlockerId ?? context.executionId,
              attempt: 0,
            })
          } catch {
            context.logger?.warn?.('session_create: hook onSessionCreateAttempt falhou (ignorado)', { sessionKey })
          }
        }
        notify()
        // Renovação periódica enquanto a primitiva aguarda (o dono usa o mesmo
        // canal para renovar heartbeat/lease). Não bloqueia o handler; `finally`
        // sempre limpa — sem timer órfão segurando o event loop.
        const renewTimer = setInterval(notify, POSTDEPLOY_LEASE_RENEW_MS)
        ;(renewTimer as unknown as { unref?: () => void }).unref?.()
        cleanupLeaseRenewal = () => clearInterval(renewTimer)
      }

      let createAttempts = 0
      let lastError: Error | undefined
      let lastErrorTransient = false

      for (;;) {
        createAttempts++
        try {
          const response = await context.consoleApi.createSession({
            key: sessionKey,
            agentId: context.agentId,
            ...(context.model ? { model: context.model } : {}),
            metadata: {
              taskId: context.taskId,
              databaseTaskId: context.databaseTaskId,
              subtaskId: context.subtaskId,
              sessionKind: context.sessionKind,
              monitorBlockerId: context.monitorBlockerId,
              executionId: context.executionId,
              generation: context.generation,
              baselineRunId: context.baselineRunId,
              worktreePath: context.worktreePath,
              branchName: context.branchName,
            },
          })

          context.sessionId = response.sessionId
          context.sessionKey = sessionKey
          // Resgate de veredito órfão (subtarefa 2277): notifica o dono da
          // execução com a key criada ANTES do retorno — é a única janela em
          // que o vínculo batch→sessão existe com o modelo efetivo da tentativa
          // (o gerador puro é a mesma fonte da key). Erro do hook nunca
          // derruba a criação da sessão.
          try {
            context.onSessionCreated?.({ sessionId: response.sessionId, sessionKey, model: context.model ?? null })
          } catch {
            context.logger?.warn?.('session_create: hook onSessionCreated falhou (ignorado)', { sessionKey })
          }
          context.logger?.info('Sessão criada', { sessionId: response.sessionId, sessionKey, createAttempts })

          return { success: true, data: { sessionId: response.sessionId, sessionKey, createAttempts } }
        } catch (error) {
          const createErr = asError(error)
          lastErrorTransient = isTransientConsoleError(createErr)
          lastError = createErr
          if (!lastErrorTransient || createAttempts >= maxCreateAttempts) break
          const delayMs = delays[createAttempts - 1]!
          context.logger?.warn?.('Falha transitória na criação de sessão; re-tentando na mesma chamada', {
            sessionKey,
            createAttempts,
            maxCreateAttempts,
            delayMs,
            error: createErr.message.slice(0, 200),
          })
          await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
      }

      if (lastErrorTransient) {
        context.logger?.error?.('Criação de sessão esgotou re-tentativas transitórias; adiando sem queimar tentativa', {
          sessionKey,
          createAttempts,
          error: lastError!.message.slice(0, 200),
        })
        return {
          success: false,
          error: `Erro ao criar sessão: ${lastError!.message}`,
          data: { transient: true, createAttempts },
        }
      }
      return { success: false, error: `Erro ao criar sessão: ${lastError!.message}` }
    } catch (error: any) {
      return { success: false, error: `Erro ao criar sessão: ${error.message}` }
    } finally {
      cleanupLeaseRenewal?.()
    }
  },
}

/**
 * archive_session - Arquiva sessão física
 */
export const archiveSession: PrimitiveDefinition = {
  code: 'archive_session',
  name: 'Arquivar sessão física',
  domain: 'session',
  handler: async (context: PrimitiveContext, params?: Record<string, any>): Promise<PrimitiveResult> => {
    try {
      if (!context.consoleApi || !context.sessionId) {
        return { success: false, error: 'Console API ou sessionId não disponível' }
      }

      await context.consoleApi.archiveSession(context.sessionId)
      context.logger?.info('Sessão arquivada', { sessionId: context.sessionId })

      return { success: true }
    } catch (error: any) {
      return { success: false, error: `Erro ao arquivar sessão: ${error.message}` }
    }
  },
}

/**
 * increment_generation - Incrementa geração da sessão
 */
export const incrementGeneration: PrimitiveDefinition = {
  code: 'increment_generation',
  name: 'Incrementar geração da sessão',
  domain: 'session',
  handler: async (context: PrimitiveContext, params?: Record<string, any>): Promise<PrimitiveResult> => {
    const oldGeneration = context.generation
    context.generation++
    
    context.logger?.info('Geração incrementada', {
      taskId: context.taskId,
      subtaskId: context.subtaskId,
      oldGeneration,
      newGeneration: context.generation,
    })

    return { success: true, data: { oldGeneration, newGeneration: context.generation } }
  },
}

// ---------------------------------------------------------------------------
// Briefing adiado quando a lane está ocupada (tarefa baseline-fix-sessao-por-
// execucao-1, subtarefa 2; precedente 'deferred_lane_busy' do incidente 1137 /
// AnalysisSessionRecoveryReconciler).
//
// Injetar mensagem em sessão com run ativo (`hasActiveRun === true`, exposto
// pelo describe como `laneBusy`) provoca EmbeddedAttemptSessionTakeoverError e
// aborta o run sadio — o bloqueio 5373 mediu exatamente isso: briefing injetado
// no meio do run da sessão baseline_fix matou a correção que já tinha arquivos
// corrigidos e o resultado virou falha auto-infligida consumindo tentativa.
// Regra: NUNCA injetar em laneBusy. O envio fica diferido (`success=false` +
// data.deferredLaneBusy) SEM fechar a sessão, sem registrar falha e sem
// consumir tentativa; quem retomou é reavaliado level-triggered no próximo
// ciclo/wake (mesma classe de provider_limit). Falha ao consultar o status NÃO
// bloqueia o envio (fail-open histórico): só o sinal POSITIVO de lane ocupada
// adia. A marca canônica vive em session-lane-busy-guard.ts para que
// consumidores (ex.: WorkerConsoleAdapter) distinguam adiamento de falha real.
import { DEFERRED_LANE_BUSY_ERROR, isLaneBusySignal } from './session-lane-busy-guard.js'

type SessionSendOutcome = { sent: boolean; deferred?: boolean }

/**
 * Decide se a mensagem pode ser enviada agora ou deve ser adiada.
 * - `laneBusy === true` → adiar (nunca injetar em run ativo);
 * - consulta indisponível/sem método → enviar (comportamento histórico,
 *   fail-open); erro do próprio envio depois é tratado pelo chamador.
 */
async function checkLaneBeforeInject(
  consoleApi: any,
  target: { sessionId?: string; sessionKey?: string },
): Promise<SessionSendOutcome> {
  if (!consoleApi || typeof consoleApi.getSessionStatus !== 'function') return { sent: true }
  try {
    const status = await consoleApi.getSessionStatus(target)
    if (isLaneBusySignal(status)) return { sent: false, deferred: true }
    return { sent: true }
  } catch {
    // Status não consultável não prova lane ocupada — preserva o fluxo atual.
    return { sent: true }
  }
}

/** Registra o evento de auditoria do adiamento melhor esforço (falha vira eco). */
function recordDeferredInjection(context: PrimitiveContext, payload: Record<string, unknown>): void {
  try {
    context.logger?.warn('Briefing/mensagem adiados por lane ocupada', {
      taskId: context.taskId,
      subtaskId: context.subtaskId,
      executionId: context.executionId,
      sessionKind: context.sessionKind ?? null,
      ...payload,
    })
  } catch {
    // Logger best-effort — nunca derruba o caminho do envio.
  }
}

/**
 * send_message - Envia mensagem ao modelo via Console
 */
export const sendMessage: PrimitiveDefinition = {
  code: 'send_message',
  name: 'Enviar mensagem ao modelo',
  domain: 'session',
  handler: async (context: PrimitiveContext, params?: Record<string, any>): Promise<PrimitiveResult> => {
    try {
      if (!context.consoleApi || !context.sessionId) {
        return { success: false, error: 'Console API ou sessionId não disponível' }
      }

      if (!params?.message) {
        return { success: false, error: 'Parâmetro "message" é obrigatório' }
      }

      // Briefing adiado quando a lane está ocupada (ver session-lane-busy-guard).
      // Alvo da consulta: sessionId do contexto; sem ele, cai no guard direto
      // (sem status consultável não há como provar laneBusy — fail-open).
      const target = context.sessionId ? { sessionId: context.sessionId } : undefined
      if (!target) {
        return { success: false, error: 'Console API ou sessionId não disponível' }
      }
      const gate = await checkLaneBeforeInject(context.consoleApi, target)
      if (!gate.sent) {
        recordDeferredInjection(context, { sessionId: context.sessionId ?? null, reason: 'lane_busy' })
        return { success: false, error: DEFERRED_LANE_BUSY_ERROR, data: { deferredLaneBusy: true } }
      }

      await context.consoleApi.sendMessage({
        sessionId: context.sessionId,
        message: params.message,
      })

      context.logger?.info('Mensagem enviada', {
        sessionId: context.sessionId,
        messageLength: params.message.length,
      })

      return { success: true }
    } catch (error: any) {
      return { success: false, error: `Erro ao enviar mensagem: ${error.message}` }
    }
  },
}

/**
 * send_feedback - Envia feedback corretivo ao modelo
 */
export const sendFeedback: PrimitiveDefinition = {
  code: 'send_feedback',
  name: 'Enviar feedback corretivo',
  domain: 'session',
  handler: async (context: PrimitiveContext, params?: Record<string, any>): Promise<PrimitiveResult> => {
    try {
      if (!context.consoleApi || !context.sessionId) {
        return { success: false, error: 'Console API ou sessionId não disponível' }
      }

      if (!params?.feedback) {
        return { success: false, error: 'Parâmetro "feedback" é obrigatório' }
      }

      // Mesmo guard de lane do send_message — feedback injetado em run ativo
      // mata o trabalho sadio da mesma forma.
      const target = context.sessionId ? { sessionId: context.sessionId } : undefined
      if (!target) {
        return { success: false, error: 'Console API ou sessionId não disponível' }
      }
      const gate = await checkLaneBeforeInject(context.consoleApi, target)
      if (!gate.sent) {
        recordDeferredInjection(context, { sessionId: context.sessionId ?? null, reason: 'lane_busy', kind: 'feedback' })
        return { success: false, error: DEFERRED_LANE_BUSY_ERROR, data: { deferredLaneBusy: true } }
      }

      await context.consoleApi.sendMessage({
        sessionId: context.sessionId,
        message: `[FEEDBACK] ${params.feedback}`,
      })

      context.logger?.info('Feedback enviado', {
        sessionId: context.sessionId,
        feedback: params.feedback.substring(0, 100),
      })

      return { success: true }
    } catch (error: any) {
      return { success: false, error: `Erro ao enviar feedback: ${error.message}` }
    }
  },
}

/**
 * wait_for_completion - Aguarda fim do run
 */
export const waitForCompletion: PrimitiveDefinition = {
  code: 'wait_for_completion',
  name: 'Aguardar fim do run',
  domain: 'session',
  handler: async (context: PrimitiveContext, params?: Record<string, any>): Promise<PrimitiveResult> => {
    try {
      if (!context.consoleApi || !context.sessionId) {
        return { success: false, error: 'Console API ou sessionId não disponível' }
      }

      const timeout = params?.timeoutMs || 300000 // 5 minutos default
      const pollInterval = params?.pollIntervalMs || 5000

      const startTime = Date.now()
      let transientPollErrors = 0
      // Vivacidade observada (regra Alexandre 2026-12-22): o deadline é um
      // SINAL para consultar a sessão, não um veredito. Guardamos o último
      // fingerprint de atividade para detectar progresso entre polls e decidir
      // no instante do corte se o agente está trabalhando ou foi interrompido.
      let lastFingerprint: string | undefined
      let progressCount = 0
      let lastProgressAt = startTime

      while (Date.now() - startTime < timeout) {
        let status: { isComplete?: boolean; isFailed?: boolean; error?: string; lastResponse?: string; finishReason?: string; lastRunError?: string; laneBusy?: boolean; activity?: { fingerprint?: string; repeatedToolCalls: number } }
        try {
          status = await context.consoleApi.getSessionStatus(context.sessionId)
          transientPollErrors = 0
        } catch (pollError) {
          // Sobrecarga transitória do Console/Gateway (HTTP 502/503/504, reset
          // de conexão) não reflete estado terminal da sessão DEV e não deve
          // consumir a tentativa do programador — incidente isas-mt-05
          // (bloqueio 3466, 2026-11-17): `Console HTTP 503: Gateway connection
          // closed` no polling esgotou as 3 tentativas e bloqueou a tarefa,
          // enquanto a sessão DEV concluía o trabalho órfã no Console. Mesmo
          // tratamento já aplicado ao analista no incidente task-p2-1060.
          // Tolere até o limite de erros consecutivos; além dele, propague
          // para a falha de tentativa existente.
          const error = asError(pollError)
          if (!isTransientConsoleError(error) || ++transientPollErrors > TRANSIENT_POLL_ERROR_LIMIT) {
            return { success: false, error: `Erro ao aguardar conclusão: ${error.message}` }
          }
          context.logger?.warn?.('Erro transitório do Console ao consultar status da sessão DEV; tolerando', {
            sessionId: context.sessionId,
            consecutiveTransientErrors: transientPollErrors,
            error: error.message.slice(0, 200),
          })
          await new Promise(resolve => setTimeout(resolve, pollInterval))
          continue
        }

        if (status.isComplete) {
          context.logger?.info('Run completado', { sessionId: context.sessionId })
          return {
            success: true,
            data: {
              response: status.lastResponse,
              ...(status.finishReason ? { finishReason: status.finishReason } : {}),
              ...(status.lastRunError ? { lastRunError: status.lastRunError } : {}),
            },
          }
        }

        if (status.isFailed) {
          return { success: false, error: `Run falhou: ${status.error}` }
        }

        if (status.activity?.fingerprint !== undefined && status.activity.fingerprint !== lastFingerprint) {
          if (lastFingerprint !== undefined) progressCount++
          lastFingerprint = status.activity.fingerprint
          lastProgressAt = Date.now()
        }

        await new Promise(resolve => setTimeout(resolve, pollInterval))
      }

      // Deadline atingido: Sonda final de vivacidade — nunca declarar
      // falha às cegas quando o estado da sessão é consultável
      // (regra Alexandre, 2026-12-22). O consumidor roteia os três casos:
      // - sessão concluída entre o último poll e aqui → sucesso real;
      // - `sessionActive` (run vivo / progresso recente) → launcher estende a
      //   espera na MESMA sessão dentro do orçamento global;
      // - `sessionInterrupted` (sem run ativo, sem resposta) → launcher pede
      //   continuação na MESMA sessão sem queimar tentativa da cadeia.
      // O prefixo exato do erro é preservado: regex/assinaturas existentes
      // (`/timeout aguardando conclusão/i`, classifyFailureSignature) continuam
      // casando no caminho de esgotamento.
      const baseError = 'Timeout aguardando conclusão do run'
      try {
        const final = await context.consoleApi.getSessionStatus(context.sessionId)
        if (final.isComplete) {
          return {
            success: true,
            data: {
              response: final.lastResponse,
              ...(final.finishReason ? { finishReason: final.finishReason } : {}),
              ...(final.lastRunError ? { lastRunError: final.lastRunError } : {}),
            },
          }
        }
        if (final.isFailed) {
          return { success: false, error: `Run falhou: ${final.error ?? baseError}` }
        }
        const progressedNow =
          final.activity?.fingerprint !== undefined && final.activity.fingerprint !== lastFingerprint
        const recentWindowMs = Math.min(120_000, Math.max(pollInterval * 3, Math.floor(timeout / 2)))
        const hadRecentProgress = progressCount > 0 && (Date.now() - lastProgressAt) <= recentWindowMs
        if (final.laneBusy === true || progressedNow || hadRecentProgress) {
          return {
            success: false,
            error: `${baseError} (sessão ativa: agente trabalhando)`,
            data: {
              sessionActive: true,
              lastProgressAt,
              ...(final.lastRunError ? { lastRunError: String(final.lastRunError).slice(0, 500) } : {}),
            },
          }
        }
        return {
          success: false,
          error: `${baseError} (sessão interrompida: sem run ativo, sem resposta)`,
          data: {
            sessionInterrupted: true,
            ...(final.lastRunError ? { lastRunError: String(final.lastRunError).slice(0, 500) } : {}),
            ...(final.finishReason ? { finishReason: final.finishReason } : {}),
          },
        }
      } catch {
        // Sonda indisponível (Console/Gateway fora do ar): comportamento
        // histórico — timeout simples, sem flags de vivacidade.
        return { success: false, error: baseError }
      }
    } catch (error: any) {
      return { success: false, error: `Erro ao aguardar conclusão: ${error.message}` }
    }
  },
}

/**
 * parse_reply - Parse da resposta do agente (detecta marcador ::DONE::)
 */
export const parseReply: PrimitiveDefinition = {
  code: 'parse_reply',
  name: 'Parse da resposta do agente',
  domain: 'session',
  handler: async (context: PrimitiveContext, params?: Record<string, any>): Promise<PrimitiveResult> => {
    try {
      const response = params?.response
      if (!response || typeof response !== 'string') {
        return { success: false, error: 'Parâmetro "response" inválido' }
      }

      // Detecta marcador ::DONE:: (D3)
      const donePattern = /::DONE::/i
      const hasDoneMarker = donePattern.test(response)

      // Detecta marcador ::NO_CHANGES:: — o DEV informa que a tarefa não exigiu alterações de código
      const noChangesPattern = /::NO_CHANGES::/i
      const noChangesNeeded = noChangesPattern.test(response)

      context.logger?.info('Resposta parseada', {
        hasDoneMarker,
        noChangesNeeded,
        responseLength: response.length,
      })

      return {
        success: true,
        data: {
          hasDoneMarker,
          noChangesNeeded,
          response,
        },
      }
    } catch (error: any) {
      return { success: false, error: `Erro ao parsear resposta: ${error.message}` }
    }
  },
}
