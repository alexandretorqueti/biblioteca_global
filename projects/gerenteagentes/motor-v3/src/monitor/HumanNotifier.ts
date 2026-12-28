import { createHash } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { insertDeduplicatedChatMessage } from '../execution/blockerChatAlert.js'
import { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'

/**
 * Porta de notificação humana do Monitor-Resolvedor.
 *
 * Quando o Monitor NÃO resolve um bloqueio (NAO_RESOLVIDO, resposta fora do
 * contrato, worker sem sucesso, sem cadeia MONITOR configurada ou falha final
 * da missão), o humano precisa saber — a tarefa não pode ficar travada em
 * silêncio.
 *
 * Decisão do usuário (tarefa 1043): o canal do alerta é o **chat da tarefa na
 * plataforma** (`tarefa_chats`), não Telegram. `TaskChatHumanNotifier` grava a
 * mensagem 'assistant' com deduplicação por marcador estável (blockId quando
 * disponível; caso contrário digest de taskId+blockReason+resumo) usando o
 * mesmo padrão `INSERT ... WHERE NOT EXISTS` de `blockerChatAlert.ts`, e mantém
 * log estruturado como eco diagnóstico.
 *
 * PENDÊNCIA FORA DE ESCOPO (tarefa 1043): a lacuna do `MonitorBridge.notifyHuman`
 * (catálogo/monitor-bridge, ainda log-only) permanece — não faz parte desta
 * subtarefa. Nenhum cliente Telegram é implementado aqui.
 *
 * A interface continua plugável: qualquer implementação de
 * `MonitorHumanNotifier` (ex.: entrega externa futura) pode ser injetada nos
 * consumidores sem alterá-los.
 */
export interface MonitorHumanNotifyInput {
  /** Id externo/legível da tarefa (ex.: task-p2-1043) ou id numérico. */
  taskId: string
  /** Causa do bloqueio (bloqueios.block_reason ou reason sintético do Monitor). */
  blockReason: string
  /** Evidência/resumo legível do que o Monitor apurou. */
  summary: string
  /** Id do bloqueio (bloqueios.id) quando disponível no contexto da chamada — ancora a deduplicação. */
  blockId?: number | string | null
}

export interface MonitorHumanNotifier {
  notify(input: MonitorHumanNotifyInput): Promise<void>
  /**
   * Mensagem de resolução no chat da tarefa (task-p2-1180, subtarefa 7): linha
   * curta com o resumo da solução registrada no catálogo e âncora para a tela
   * "Erros e Soluções do Monitor". Opcional na interface — consumidores devem
   * tratar ausência como "sem mensagem de resolução" (notificação é
   * melhor-esforço, nunca impede o desbloqueio).
   */
  notifyResolution?(input: MonitorHumanResolutionInput): Promise<void>
  /**
   * Mensagem de rodada de revisão do analista no chat da tarefa (T8/ST3 —
   * task-p2-1213): resumo legível (veredito + confiança efetiva) deduplicado
   * pelo marcador estável `review-<subtaskId>-<round>`. Opcional na interface
   * — ausência é tratada como "sem notificação de revisão" (melhor-esforço,
   * D2: falha de auditoria nunca altera o fluxo da revisão).
   */
  notifyReview?(input: ReviewChatMessageInput): Promise<void>
  /**
   * Mensagem de AUTO-RETOMADA por exaustão de modelos (tarefa recuperacao-de-
   * tarefa, subtarefa 2): avisa no chat da tarefa que o bloqueio
   * `worker_exhausted` foi resolvido automaticamente depois da janela
   * configurável, citando a janela e o total de execuções da subtarefa
   * (`subtarefas.tentativas`). Opcional — ausência é tratada como "sem
   * notificação" (melhor-esforço, nunca impede o desbloqueio).
   */
  notifyAutoResume?(input: ModelExhaustionAutoResumeChatInput): Promise<void>
}

/**
 * Entrada da mensagem de auto-retomada por exaustão de modelos.
 */
export interface ModelExhaustionAutoResumeChatInput {
  /** Id externo/legível da tarefa (ex.: task-p2-1384) ou id numérico. */
  taskId: string
  /** Id do bloqueio resolvido (`bloqueios.id`) — ancora a deduplicação. */
  blockId: number
  /** Janela configurada (`motor.auto_resume_exaustao_modelos.minutos`). */
  windowMinutes: number
  /** Total acumulado de execuções da subtarefa (`subtarefas.tentativas`). */
  tentativas?: number | null
  /** Subtarefa reaberta, quando conhecida. */
  subtaskId?: number | null
}

/**
 * Entrada da mensagem de rodada de revisão (T8/ST3). O `marker` é estável por
 * rodada (`[review-<subtaskId>-<round>]`) e ancora a deduplicação no banco:
 * redelivery da mesma rodada não duplica a mensagem no chat da tarefa.
 */
export interface ReviewChatMessageInput {
  /** Id externo/legível da tarefa (ex.: task-p2-1213) ou id numérico. */
  taskId: string
  /** Marcador estável de deduplicação da rodada. */
  marker: string
  /** Resumo legível da rodada (texto pronto, já com o marcador embutido). */
  summary: string
}

/**
 * Entrada da mensagem de resolução (catálogo de soluções).
 * Preenchida pelo `MonitorResolutionConsumer.persistResolution` somente quando
 * há application efetivamente registrada (`recordApplication` true).
 */
export interface MonitorHumanResolutionInput {
  /** Id externo/legível da tarefa ou id numérico (mesma convenção de notify). */
  taskId: string
  /** Id da solução no catálogo (`motor_error_solutions.id`). */
  solutionId: number
  /** Resumo da solução registrada (SOLUCAO_RESUMIDA / fallback do veredito). */
  solutionSummary: string
  /** Resumo do erro associado (ERRO_RESUMIDO / causa). */
  errorSummary?: string | null
  /** true quando a resolução reaproveitou solução já catalogada. */
  usedExisting?: boolean | null
  /** Id do bloqueio resolvido — ancora a deduplicação quando disponível. */
  blockId?: number | string | null
  /** Agente que resolveu (contexto opcional na mensagem). */
  agent?: string | null
  /** Modelo usado na resolução (contexto opcional na mensagem). */
  model?: string | null
}

/** Caminho da tela "Erros e Soluções do Monitor" no menu do projeto (âncora da mensagem). */
export const MONITOR_SOLUCOES_SCREEN_PATH = 'motor-v3/solucoes'

/**
 * Marcador estável de deduplicação embutido no texto da mensagem:
 * - com blockId numérico válido → `[motor-v3:monitor-notify:block:<blockId>]`
 *   (redelivery/tentativas repetidas do MESMO bloqueio não duplicam o alerta);
 * - sem blockId → digest sha256 de `taskId|blockReason|summary` (alertas
 *   idênticos para o mesmo contexto também colapsam em uma mensagem).
 */
export function monitorNotifyMarker(input: MonitorHumanNotifyInput): string {
  const blockId = Number(input.blockId)
  if (input.blockId != null && Number.isInteger(blockId) && blockId > 0) {
    return `[motor-v3:monitor-notify:block:${blockId}]`
  }
  const digest = createHash('sha256')
    .update(`${input.taskId}|${input.blockReason}|${input.summary}`)
    .digest('hex')
    .slice(0, 32)
  return `[motor-v3:monitor-notify:${digest}]`
}

/**
 * Marcador da mensagem de resolução: `[motor-v3:monitor-resolved:block:<id>:sol:<id>]`
 * com blockId válido; sem blockId, digest de taskId+solutionId. Redelivery do
 * mesmo bloqueio/solução não duplica a mensagem no chat.
 */
export function monitorResolutionMarker(input: MonitorHumanResolutionInput): string {
  const blockId = Number(input.blockId)
  if (input.blockId != null && Number.isInteger(blockId) && blockId > 0) {
    return `[motor-v3:monitor-resolved:block:${blockId}:sol:${input.solutionId}]`
  }
  const digest = createHash('sha256')
    .update(`${input.taskId}|${input.solutionId}`)
    .digest('hex')
    .slice(0, 32)
  return `[motor-v3:monitor-resolved:${digest}]`
}

function resumoUmaLinha(value: unknown, max: number): string {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/**
 * Texto da mensagem de resolução: linha curta com o resumo da solução
 * registrada, referência ao catálogo e âncora para a tela Erros e Soluções.
 */
export function buildMonitorResolutionText(input: MonitorHumanResolutionInput): string {
  const resumo = resumoUmaLinha(input.solutionSummary, 300)
  const erro = resumoUmaLinha(input.errorSummary, 200)
  return [
    `🧩 **Monitor: solução registrada no catálogo #${input.solutionId}**`,
    erro ? `**Erro:** ${erro}` : null,
    resumo ? `**Solução:** ${resumo}` : null,
    input.usedExisting ? 'A solução já era conhecida — reaproveitada nesta ocorrência.' : null,
    `**Registro completo:** tela "Erros e Soluções do Monitor" (menu Motor v3 → /${MONITOR_SOLUCOES_SCREEN_PATH})`,
    '',
    monitorResolutionMarker(input),
  ].filter(Boolean).join('\n').slice(0, 4_000)
}

/**
 * Marcador estável da mensagem de auto-retomada:
 * `[motor-v3:auto-resume:exaustao:block:<blockId>]` — a resolução do MESMO
 * bloqueio nunca duplica mensagem no chat (redelivery/repasses do reconciliador).
 */
export function modelExhaustionAutoResumeMarker(input: ModelExhaustionAutoResumeChatInput): string {
  return `[motor-v3:auto-resume:exaustao:block:${Math.trunc(Number(input.blockId))}]`
}

/**
 * Texto da mensagem de auto-retomada: cita a janela configurada e o total de
 * execuções já tentadas pela subtarefa (`subtarefas.tentativas`).
 */
export function buildModelExhaustionAutoResumeText(input: ModelExhaustionAutoResumeChatInput): string {
  const tentativas = Number(input.tentativas ?? 0)
  const subtarefa = input.subtaskId != null ? `#${Math.trunc(Number(input.subtaskId))}` : '—'
  return [
    `🔁 **Auto-retomada por exaustão de modelos — bloqueio #${Math.trunc(Number(input.blockId))} resolvido automaticamente**`,
    `**Janela:** ${Math.trunc(Number(input.windowMinutes))} min após o bloqueio (motor.auto_resume_exaustao_modelos.minutos)`,
    `**Subtarefa:** ${subtarefa} — **execuções já tentadas:** ${Number.isFinite(tentativas) ? tentativas : 0}`,
    'A subtarefa volta para a fila como `pending` e será reprogramada pelo motor — nenhuma ação humana é necessária. Desligue a flag `motor.auto_resume_exaustao_modelos` para voltar a exigir resolução manual.',
    '',
    modelExhaustionAutoResumeMarker(input),
  ].join('\n').slice(0, 4_000)
}

/** Texto do alerta ao operador: causa, evidência e ação recomendada + marcador. */
export function buildMonitorAlertText(input: MonitorHumanNotifyInput): string {
  return [
    '🚨 **Monitor: bloqueio não resolvido — ação humana necessária**',
    '',
    `**Tarefa:** ${input.taskId}`,
    `**Causa:** ${String(input.blockReason).slice(0, 500)}`,
    `**Evidência:** ${String(input.summary).slice(0, 2_000)}`,
    '**Ação recomendada:** revise o bloqueio no Mapa de agentes, corrija a causa raiz e resolva o bloqueio para retomar a tarefa a partir da subtarefa correta.',
    '',
    monitorNotifyMarker(input),
  ].join('\n').slice(0, 8_000)
}

/** Contrato mínimo de pool aceito pela implementação real (facilita testes). */
export type HumanNotifierPool = Pick<Pool, 'query'> & Partial<Pick<Pool, 'getConnection'>>

/**
 * Notificador humano real: grava o alerta no chat da tarefa (`tarefa_chats`,
 * role 'assistant') com deduplicação por marcador estável, e propaga o evento
 * realtime do chat em melhor-esforço (mesmo padrão do `safePostChat` do
 * MonitorResolutionConsumer). Falhas nunca derrubam o fluxo do Monitor — o
 * chamador já trata a notificação como melhor-esforço, e aqui também registramos
 * o eco diagnóstico em log estruturado.
 */
export class TaskChatHumanNotifier implements MonitorHumanNotifier {
  constructor(private readonly pool: HumanNotifierPool) {}

  async notify(input: MonitorHumanNotifyInput): Promise<void> {
    // Eco diagnóstico (log estruturado) — permanece mesmo com entrega real.
    console.warn(
      `[Monitor] ⚠️ tarefa=${input.taskId} bloqueio=${input.blockReason} blockId=${input.blockId ?? '—'} NÃO resolvido — alerta no chat da tarefa`,
    )
    console.warn(`[Monitor] Resumo: ${input.summary}`)
    try {
      const databaseTaskId = await this.resolveDatabaseTaskId(input.taskId)
      if (databaseTaskId == null) {
        console.warn(`[Monitor] TaskChatHumanNotifier: tarefa ${input.taskId} não encontrada; alerta não gravado no chat.`)
        return
      }
      const texto = buildMonitorAlertText(input)
      const marker = monitorNotifyMarker(input)
      const created = await insertDeduplicatedChatMessage(this.pool, databaseTaskId, marker, texto)
      if (!created) {
        console.warn(`[Monitor] TaskChatHumanNotifier: alerta já existente (marcador ${marker}) — deduplicado.`)
        return
      }
      await this.enqueueRealtime(databaseTaskId, created)
    } catch (error) {
      console.warn(
        '[Monitor] TaskChatHumanNotifier: falha ao gravar alerta no chat:',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Mensagem de resolução no chat da tarefa: resumo da solução registrada +
   * âncora para a tela Erros e Soluções. Deduplicada por marcador estável e
   * melhor-esforço — falha aqui jamais compromete o desbloqueio já efetuado.
   */
  async notifyResolution(input: MonitorHumanResolutionInput): Promise<void> {
    console.warn(
      `[Monitor] ✅ tarefa=${input.taskId} bloqueio=${input.blockId ?? '—'} resolvido — solução registrada no catálogo #${input.solutionId}`,
    )
    try {
      const databaseTaskId = await this.resolveDatabaseTaskId(input.taskId)
      if (databaseTaskId == null) {
        console.warn(`[Monitor] TaskChatHumanNotifier: tarefa ${input.taskId} não encontrada; mensagem de resolução não gravada.`)
        return
      }
      const texto = buildMonitorResolutionText(input)
      const marker = monitorResolutionMarker(input)
      const created = await insertDeduplicatedChatMessage(this.pool, databaseTaskId, marker, texto)
      if (!created) {
        console.warn(`[Monitor] TaskChatHumanNotifier: mensagem de resolução já existente (marcador ${marker}) — deduplicada.`)
        return
      }
      await this.enqueueRealtime(databaseTaskId, created)
    } catch (error) {
      console.warn(
        '[Monitor] TaskChatHumanNotifier: falha ao gravar mensagem de resolução no chat:',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Mensagem de rodada de revisão do analista no chat da tarefa (T8/ST3):
   * resumo legível deduplicado pelo marcador estável da rodada e
   * melhor-esforço — falha jamais altera o fluxo da revisão (D2).
   */
  async notifyReview(input: ReviewChatMessageInput): Promise<void> {
    try {
      const databaseTaskId = await this.resolveDatabaseTaskId(input.taskId)
      if (databaseTaskId == null) {
        console.warn(`[Motor v3] TaskChatHumanNotifier: tarefa ${input.taskId} não encontrada; resumo de revisão não gravado no chat.`)
        return
      }
      const created = await insertDeduplicatedChatMessage(this.pool, databaseTaskId, input.marker, input.summary)
      if (!created) {
        console.warn(`[Motor v3] TaskChatHumanNotifier: resumo de revisão já existente (marcador ${input.marker}) — deduplicado.`)
        return
      }
      await this.enqueueRealtime(databaseTaskId, created)
    } catch (error) {
      console.warn(
        '[Motor v3] TaskChatHumanNotifier: falha ao gravar resumo de revisão no chat:',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Mensagem de AUTO-RETOMADA por exaustão de modelos no chat da tarefa
   * (subtarefa 2 da tarefa recuperacao-de-tarefa): deduplicada pelo bloqueio e
   * melhor-esforço — falha aqui jamais desfaz o desbloqueio já commitado.
   */
  async notifyAutoResume(input: ModelExhaustionAutoResumeChatInput): Promise<void> {
    console.warn(
      `[ModelExhaustionAutoResumeReconciler] 🔁 tarefa=${input.taskId} bloqueio=${input.blockId} auto-retomado após ${input.windowMinutes}min (tentativas=${input.tentativas ?? 0})`,
    )
    try {
      const databaseTaskId = await this.resolveDatabaseTaskId(input.taskId)
      if (databaseTaskId == null) {
        console.warn(`[ModelExhaustionAutoResumeReconciler] tarefa ${input.taskId} não encontrada; mensagem de auto-retomada não gravada.`)
        return
      }
      const texto = buildModelExhaustionAutoResumeText(input)
      const marker = modelExhaustionAutoResumeMarker(input)
      const created = await insertDeduplicatedChatMessage(this.pool, databaseTaskId, marker, texto)
      if (!created) {
        console.warn(`[ModelExhaustionAutoResumeReconciler] mensagem de auto-retomada já existente (marcador ${marker}) — deduplicada.`)
        return
      }
      await this.enqueueRealtime(databaseTaskId, created)
    } catch (error) {
      console.warn(
        '[ModelExhaustionAutoResumeReconciler] falha ao gravar mensagem de auto-retomada no chat:',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /** Resolve o id numérico de `tarefas` a partir do taskId externo ou numérico. */
  private async resolveDatabaseTaskId(taskId: string): Promise<number | null> {
    const numeric = /^\d+$/.test(taskId)
    const [rows] = await this.pool.query<Array<RowDataPacket & { id: number }>>(
      numeric
        ? 'SELECT id FROM tarefas WHERE external_id = ? OR CAST(id AS CHAR) = ? LIMIT 1'
        : 'SELECT id FROM tarefas WHERE external_id = ? LIMIT 1',
      numeric ? [taskId, taskId] : [taskId],
    )
    const id = Number(rows[0]?.id)
    return Number.isInteger(id) && id > 0 ? id : null
  }

  /** Evento realtime do chat em melhor-esforço (tela acompanha sem reload). */
  private async enqueueRealtime(databaseTaskId: number, message: { id: number; texto: string }): Promise<void> {
    if (typeof this.pool.getConnection !== 'function') return
    try {
      const realtime = new RealtimeMutationBoundary(this.pool as Pool)
      await realtime.enqueueChatMessage(databaseTaskId, {
        id: message.id, role: 'assistant', texto: message.texto,
      })
    } catch {
      // Realtime é melhor-esforço; o alerta já está persistido no chat.
    }
  }
}

/**
 * Notificador log-only (fallback sem banco, ex.: testes rápidos/ambientes
 * degradados). Mantido para preservar a interface plugável; a implementação
 * padrão de produção é `TaskChatHumanNotifier`.
 */
export class ConsoleHumanNotifier implements MonitorHumanNotifier {
  async notify(input: MonitorHumanNotifyInput): Promise<void> {
    console.warn(`[Monitor] ⚠️ tarefa=${input.taskId} bloqueio=${input.blockReason} NÃO resolvido (notificador log-only)`)
    console.warn(`[Monitor] Resumo: ${input.summary}`)
  }

  async notifyResolution(input: MonitorHumanResolutionInput): Promise<void> {
    console.warn(
      `[Monitor] ✅ tarefa=${input.taskId} resolvido — solução #${input.solutionId}: ${resumoUmaLinha(input.solutionSummary, 300)} (notificador log-only)`,
    )
  }
}
