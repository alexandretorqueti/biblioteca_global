/**
 * Primitivas de sessão (interação com Console OpenClaw)
 */

import type { PrimitiveDefinition, PrimitiveContext, PrimitiveResult } from './types.js'
import { asError, isTransientConsoleError, TRANSIENT_CREATE_RETRY_DELAYS_MS, TRANSIENT_POLL_ERROR_LIMIT } from '../shared/consoleTransientErrors.js'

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
    try {
      if (!context.consoleApi) {
        return { success: false, error: 'Console API não disponível' }
      }

      // Extrai nome do modelo removendo prefixo do provider (ex.: openai/gpt-5.6-luna → gpt-5.6-luna)
      // Fallback para console-default quando context.model estiver ausente
      const modelName = context.model ? context.model.split('/').pop()! : 'console-default'
      const sessionKey = context.sessionKind === 'monitor'
        ? `analysis-monitor-${modelName}-${context.taskId}-b${context.monitorBlockerId ?? context.executionId}`
        : context.sessionKind === 'baseline_fix'
          ? `analysis-baseline-fix-${modelName}-${context.taskId}-s${context.subtaskId ?? context.executionId}`
        : context.subtaskId == null
          ? (() => { throw new Error('Sessão DEV exige subtaskId') })()
          : `dev-${modelName}-${context.taskId}-s${context.subtaskId}`
      
      const delays = Array.isArray(params?.transientRetryDelaysMs)
        ? (params!.transientRetryDelaysMs as unknown[]).map((ms) => Number(ms) || 0)
        : [...TRANSIENT_CREATE_RETRY_DELAYS_MS]
      const maxCreateAttempts = delays.length + 1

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

      while (Date.now() - startTime < timeout) {
        let status: { isComplete?: boolean; isFailed?: boolean; error?: string; lastResponse?: string; finishReason?: string; lastRunError?: string }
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

        await new Promise(resolve => setTimeout(resolve, pollInterval))
      }

      return { success: false, error: 'Timeout aguardando conclusão do run' }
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
