/**
 * Tipos base para primitivas
 */

export interface PrimitiveContext {
  taskId: string
  databaseTaskId?: number
  projectId?: number
  subtaskId?: number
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
  agentId: string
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
