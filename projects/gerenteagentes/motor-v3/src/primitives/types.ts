/**
 * Tipos base para primitivas
 */

/** Assinatura de falha persistida (`motor_agent_sessions.last_failure_signature`).
 * Alias estrutural local para não amarrar os tipos das primitivas ao módulo de
 * assinaturas; a fonte canônica dos valores é `shared/failureSignature.ts`. */
export type FailureSignatureLike = string

export interface PrimitiveContext {
  taskId: string
  databaseTaskId?: number
  projectId?: number
  subtaskId?: number
  /**
   * Número sequencial da subtarefa na tarefa (`subtarefas.seq`, bloqueio 5510):
   * a convenção de commit do Motor (`GitVerificationIntegrator.verifyAndIntegrate`)
   * e o briefing do DEV (placeholder NUMSUBTAREFA) escrevem `subtarefa <seq>`,
   * nunca o id bancário. O gate de entrega commitada precisa reconhecer AMBOS,
   * senão fecha a porta (b) que ele mesmo ensina no re-brief corretivo.
   * Aditivo: ausente = casa só pelo id (comportamento pré-5510).
   */
  subtaskSeq?: number
  executionId: string
  generation: number
  projectSlug: string
  repoPath: string
  worktreePath: string
  /**
   * Modo urgente (2026-12-12): `worktreePath === repoPath` — o workspace
   * autorizado é o próprio diretório-base, sob a lock única `urgente-<taskId>`.
   * Libera os controles 1/2 do worktreeGuard (npm/build na base) e seleciona o
   * briefing de caminho do regime urgente. Somente a lane urgente define isto.
   */
  allowBaseWorkspace?: boolean
  branchName: string
  baseCommitSha?: string
  baselineRunId?: number
  buildCommand?: string
  testCommand?: string
  /** Modelo escolhido pela política de execução para esta tentativa. */
  model?: string
  /** Namespace da sessão no Console. DEV e Monitor não compartilham o mesmo formato. */
  sessionKind?: 'dev' | 'monitor' | 'baseline_fix'
  /** Incidente que originou uma sessão do Monitor. */
  monitorBlockerId?: number
  sessionId?: string
  sessionKey?: string
  /**
   * Retomada NA MESMA SESSÃO (task-p2-1397, subtarefa 2489 — clarificação
   * 29/12/2026, inverte a decisão "Reinício = NOVA sessão" da task-p2-1385
   * sub 4): quando o dono da execução pré-define `sessionId`/`sessionKey` e
   * liga esta flag, a primitiva `session_create` NÃO cria sessão no Console —
   * a sessão pausada pelo yield sobreviveu no Gateway e as operações de
   * chat/describe/history/abort são keyed por `sessionKey+agentId` (o
   * sessionId é pseudônimo local, precedente `rescueOrphanVerdict`).
   * Monouso: a primitiva consome a flag no salto para que tentativas
   * seguintes (escalada de cadeia) voltem ao fluxo histórico de sessão nova.
   * Aditivo: ausente = comportamento atual. A primitiva nunca envia mensagem
   * — injection em run ativo segue guardada pelo lane-busy do incidente 1137.
   */
  resumeExistingSession?: boolean
  /**
   * Notificação de sessão criada (subtarefa 2277 — resgate de veredito órfão):
   * a primitiva `session_create` chama o dono da execução com a key EXATA
   * enviada ao Console no momento da criação, permitindo persistir o vínculo
   * execução→sessão antes de qualquer restart. Aditivo: ausente = no-op.
   */
  onSessionCreated?: (info: { sessionId: string; sessionKey: string; model?: string | null }) => void
  /**
   * Notificação de TENTATIVA de criação de sessão ANTES do createSession
   * (tarefa posdeploy-claim-lease-resiliencia-1, subtarefa 2 — claim à prova
   * de morte). O dono da execução usa o hook para persistir a key PREVISTA e
   * renovar a lease de intenção no MESMO ponto do claim pending→running:
   * se o processo morrer entre o claim e a criação real da sessão, a linha
   * já carrega intenção + lease curta vencível em minutos (não mais a janela
   * longa staleRunningMinutes = timeout+5min). Aditivo: ausente = no-op.
   */
  onSessionCreateAttempt?: (info: {
    sessionKey: string
    modelName: string
    taskId: string | number
    blockerRef: string | number
    attempt: number
  }) => void
  /**
   * task-p2-1439 subtarefa 3 — persistência da ASSINATURA de falha da sessão em
   * `motor_agent_sessions.last_failure_signature` para os ramos novos do launcher:
   * continuação na MESMA sessão (`continuation`, assinatura de parede) e handoff ao
   * reconciliador (`handoff`). Melhor esforço: erro vira eco no logger e NUNCA conta
   * como falha de modelo, cooldown ou promoção. Ausente = sem gravação (caminho histórico).
   */
  onFailureSignaturePersist?: (info: {
    sessionId?: string | null
    sessionKey?: string | null
    agentId?: string | null
    branch: 'continuation' | 'handoff'
    signature: FailureSignatureLike
    reason: string
  }) => void
  /**
   * Bloqueio 5489 / subtarefa 2760 — preparo de ambiente SOB DEMANDA do gate:
   * quando `run_build` falha com assinatura ambiental (`hasEnvironmentFailureSignature`
   * em message+stdout+stderr), o dono da execução usa este hook para preparar as
   * dependências do worktree e re-tentar UMA vez o comando que falhou. O consumer
   * fecha sobre `environmentPreparer.prepare(worktreePath)` respeitando
   * `allowBaseWorkspace`; sem o campo (contextos legados, lanes monitor/
   * pós-deploy) o comportamento é exatamente o atual — nenhuma detecção nova.
   */
  prepareEnvironment?: () => Promise<void>
  agentId: string
  /**
   * R2 (subtarefa 2515 — hardening verificacao-pos-deploy): provider EFETIVO
   * da missão, derivado da cadeia `project_model_selection` (reserved/contado
   * no claim ou coluna `provider` da execução). O WorkerLauncher usa este
   * campo — quando local (`llama-*`/`ollama*`) — para aplicar o piso de
   * orçamento de 3h no deadline da missão. Aditivo: ausente = sem piso
   * (comportamento histórico, nunca inventar localidade).
   */
  budgetProvider?: string | null
  db: any // Drizzle DB instance
  consoleApi?: any // Console API client
  logger?: any // Logger instance
}

export interface PrimitiveResult {
  success: boolean
  error?: string
  /**
   * Mensagem de falha no contrato do ActionExecutor (`result.message ?? fallback`).
   * Aditivo (GF13): primitivas que compõem reações do catálogo deviam preencher
   * para que o `on_partial_failure` registre a causa real; as existentes não
   * usam o campo e permanecem inalteradas.
   */
  message?: string
  data?: any
}

export type PrimitiveHandler = (
  context: PrimitiveContext,
  params?: Record<string, any>
) => Promise<PrimitiveResult>

export interface PrimitiveDefinition {
  code: string
  name: string
  domain: 'session' | 'model' | 'git' | 'db' | 'queue' | 'control'
  handler: PrimitiveHandler
}
