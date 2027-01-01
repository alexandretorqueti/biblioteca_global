import type { MessageBus } from '../bus/MessageBus.js'
import type { QueueMessage } from '../queue/QueueMessage.js'
import type { AnalysisOutcome, PlannedSubtask } from '../analysis/AnalystReply.js'
import type { DerivedTaskStatus } from '../status/DerivedTaskStatus.js'
import { randomUUID } from 'node:crypto'
import { AnalystProviderCapacityHeldError } from '../shared/providerCapacityWait.js'
import { registerPlanReviewOutcome, type PlanReviewRegistration, type ConsumedPlanReviewOutcome } from '../review/planReviewMaterialization.js'
import { CommandPolicyResolver, type CommandPolicyRepository, type OperationLogger } from '../commands/index.js'
import type { TaskEventSink } from './TaskEventRecorder.js'
import type { AnalysisFailureSink } from './AnalysisFailureBlocker.js'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'
import type { ErrorInput } from '../classifier/EventClassifier.js'
import type { ClarificationCheckpointStore, ClarificationResumeInput } from './ClarificationCheckpoints.js'
import type { SetupGateSubReason } from '../setup/SetupGateRecovery.js'
import type { ResumeRejectionNotifier } from './ResumeTerminalGuard.js'
import { deriveResumeRejection } from './ResumeTerminalGuard.js'
import { classifyMotorErrorDetail } from '../queue/ErrorTaxonomy.js'
import { DEPLOY_DRAIN_MODE_EVENT } from '../deploy/DeployDiagnostics.js'
// task-p2-1398 subtarefa 3 — tipos da revisão de plano (porta estreita; o
// runner concreto vive em src/review e é injetado pelo start.ts).
import type {
  PlanReviewRunInput,
  PlanReviewRunOutcome,
} from '../review/PlanReviewRunner.js'

/**
 * Porta OPCIONAL consumida pelo coordinator para a revisão do plano (task-
 * p2-1398, funcionalidade revisao-de-plano-analista). O `PlanReviewRunner`
 * concreto satisfaz este contrato estruturalmente (`run(input): Promise<
 * PlanReviewRunOutcome>`); sem implementação injetada o fluxo permanece
 * exatamente o atual.
 */
/**
 * Leitura do plano persistido de UMA execução (rascunho órfão) para a fase de
 * revisão — postdeploy-bf66d649 (plano-review-3/2651, subtarefa 2).
 *
 * Retorna `null` quando NÃO existe rascunho pendente utilizável para
 * `(tarefa, executionId)` — ausência de linha, draft já com parecer/
 * materializado/consumido ou `plano_do_analista` ilegível/vazio. Opcional no
 * repositório por contrato: fakes/fixtures legados seguem válidos e o
 * coordinator mantém integralmente o comportamento histórico.
 */
export interface PendingPlanDraftSnapshot {
  /** Plano do analista tal como gravado em `task_plan_reviews.plano_do_analista`. */
  plan: unknown
}

export interface PlanReviewPort {
  run(input: PlanReviewRunInput): Promise<PlanReviewRunOutcome>
}

export type TaskLifecycleStatus = DerivedTaskStatus
/**
 * Par reservado devolvido pelo claim de análise (task-p2-1387, bug A).
 * A reserva é decidida e persistida DENTRO do claim (`selectProviderChainPair`
 * → UPDATE condicional de `task_runtime_facts.provider`/`reserved_model`); o
 * snapshot de `getTask` foi lido ANTES do claim e traz `reservedProvider`/
 * `reservedModel` stale/NULL. Devolver o par aqui permite ao coordenador
 * entregar ao runner o MESMO par que o gate contou — sem query nova e sem
 * segunda leitura dentro da transação do claim.
 */
export interface AnalysisClaimReservation {
  provider: string | null
  reservedModel: string | null
}

/**
 * `false` = claim recusado (já reivindicado/terminal/afetou 0 linhas);
 * `'capacity_waiting'`/`'provider_limit_held'` = retenção por capacidade;
 * `true` = claim concedido sem par reservado (fluxo legado/fixtures);
 * objeto = claim concedido COM par reservado (truthy — `if (!claimed)` e
 * `claimed ? 'succeeded' : 'rejected'` permanecem corretos).
 */
export type AnalysisClaimResult = boolean | 'capacity_waiting' | 'provider_limit_held' | AnalysisClaimReservation

/**
 * Razão de bloqueio dedicada quando a linha do projeto em
 * `projeto_motor_config` não existe (incidente 27/11, projeto 16): é falta de
 * setup do motor, não falha genérica de análise. Categoria canônica de
 * SETUP_GATE_SUB_REASONS (src/setup/SetupGateRecovery.ts) — o desbloqueio
 * retoma a análise pelo mesmo caminho de `analysis_failed`
 * (TaskUnblockedConsumer).
 */
const MOTOR_CONFIG_MISSING_BLOCK_REASON = 'setup_faltando' satisfies SetupGateSubReason

export interface CapacityWaitProjection {
  phase: 'analysis' | 'development'
  reasonCode: 'global_limit' | 'project_limit' | 'provider_limit' | 'model_cooldown' | 'setup_not_verified' | 'deploy_drain' | 'deploy_swap' | 'priority_hold'
  limitScope: 'global' | 'project' | 'provider' | 'model'
  limitValue: number
  provider: string | null
  /** Instante previsto (ISO) de nova elegibilidade — usado no cooldown de modelo DEV. */
  retryAt?: string | null
  /**
   * Sub-motivo da espera `setup_not_verified` (tarefa
   * motor-visibilidade-setup-not-verified): `setup_faltando` (sem setup
   * concluído e sem missão ativa), `setup_failed` (setup/última geração
   * falhou — exige ação), `setup_em_andamento` (transitório normal) ou
   * `setup_bloqueado` (missão de setup com bloqueio em aberto — exige
   * intervenção humana no Mapa de agentes; nunca re-disparado pelo gate).
   * Null/ausente para os demais reason codes.
   */
  setupState?: SetupGateSubReason | null
  /** Resumo do erro real do setup (LEFT 300 de geracoes_projeto.erro/setup_error). */
  setupError?: string | null
  /** Detalhe legível da espera (inclui estado do re-disparo automático). */
  detail?: string | null
}

export interface TaskDependencySnapshot {
  taskId: string
  taskType: string | null
  terminalStatus: string | null
  deployStatus: string | null
  /**
   * `false` quando a tarefa dependente não existe no banco (LEFT JOIN sem
   * linha). `undefined` em snapshots legados construídos fora do repositório
   * MySQL — nunca inferir ausência sem evidência. Usado apenas para o motivo
   * explícito do payload `dependency_not_met` (observabilidade; NÃO participa
   * da decisão do gate).
   */
  found?: boolean
}

/**
 * Motivos explícitos de bloqueio por dependência (task-p2-1071, subtarefa 1).
 * Substituem os nulls ambíguos (status/terminal_status/deploy status) no
 * evento `dependency_not_met` e no `motor_operation_log`. Enum fixo — o
 * Monitor-Resolvedor classifica a partir dele.
 */
export const DEPENDENCY_BLOCKING_REASONS = [
  'dependency_not_completed',
  'dependency_deploy_failed',
  'dependency_deploy_pending',
  'dependency_type_unknown',
  'dependency_not_found',
] as const

export type DependencyBlockingReason = (typeof DEPENDENCY_BLOCKING_REASONS)[number]

/**
 * Resolve o motivo explícito de uma dependência QUE BLOQUEIA a tarefa.
 * Espelha exatamente as regras do gate `checkDependenciesSatisfied` (paridade
 * de comportamento — apenas observabilidade):
 *
 * - tarefa dependente inexistente → `dependency_not_found`
 * - ainda sem facts/terminal_status ≠ 'completed' → `dependency_not_completed`
 *   (raiz do falso diagnóstico da tarefa 1063: status nulo não é ambíguo,
 *   é dependência não concluída)
 * - concluída mas tipo ausente/desconhecido → `dependency_type_unknown`
 *
 * Tipos conhecidos ('desenvolvimento'|'verificacao'|'automacao') concluídas
 * NUNCA bloqueiam desde a tarefa 1121 (dependência 'desenvolvimento' deixou de
 * exigir deploy_requests.status='succeeded' — basta terminal_status='completed'),
 * portanto só um tipo desconhecido/concluído chega ao último branch. As entradas
 * `dependency_deploy_failed`/`dependency_deploy_pending` do enum são mantidas
 * por compatibilidade de consumidores/observabilidade, mas não são mais
 * retornadas para desenvolvimento concluído.
 */
export function resolveDependencyBlockingReason(dependency: TaskDependencySnapshot): DependencyBlockingReason {
  if (dependency.found === false) return 'dependency_not_found'
  if (dependency.terminalStatus !== 'completed') return 'dependency_not_completed'
  // 'desenvolvimento'/'verificacao'/'automacao' concluídas satisfazem a
  // dependência (tarefa 1121) e nunca chegam a esta função via gate; qualquer
  // outro tipo (ou tipo nulo) concluído bloqueia por tipo não reconhecido.
  return 'dependency_type_unknown'
}

export interface TaskSnapshot {
  taskId: string
  title: string
  description: string
  taskType: string
  agentId: string
  projectSlug: string | null
  repoPath: string
  projectLayout?: 'monorepo' | 'standalone'
  status: TaskLifecycleStatus
  paused: boolean
  terminal: boolean
  analysisStartedAt: string | null
  analysisExecutionId?: string | null
  subtaskCount: number
  /**
   * Modo urgente (tarefas.urgente — Fase B): lane direta na base sem análise.
   * Opcional para snapshots/fixtures legados (undefined = não urgente).
   */
  urgente?: boolean
  /** ID da tarefa da qual esta depende (null = sem dependência). */
  dependsOnTaskId?: string | null
  /** Estado da dependência (carregado pelo repositório). */
  dependencyTerminalStatus?: string | null
  dependencyDeployStatus?: string | null
  dependencyTaskType?: string | null
  /** Todas as dependências N:N; o trio acima é mantido para o legado. */
  dependencies?: TaskDependencySnapshot[]
  capacityWait?: CapacityWaitProjection | null
  /**
   * ID numérico do projeto no banco (null = tarefa sem projeto). Opcional:
   * snapshots legados/fixtures antigos continuam válidos sem o campo.
   */
  projetoId?: number | null
  /**
   * `false` somente quando a linha do projeto em `projeto_motor_config` NÃO
   * existe (projetado por `pmc.id IS NOT NULL`). `undefined` = desconhecido
   * (fixtures legados) — o preflight preserva o comportamento antigo nesse
   * caso. Config ausente não é repo inacessível: é setup do motor faltando.
   */
  motorConfigPresent?: boolean
  /**
   * Provedor do par reservado pelo claim de análise (`task_runtime_facts.provider`).
   * Opcional: SELECTs/fixtures que não projetam a coluna deixam o campo ausente
   * (mesmo padrão de `projetoId`/`motorConfigPresent`). Consumidores usam o par
   * junto: sem `reservedModel` não há par reservado (fluxo legado).
   */
  reservedProvider?: string | null
  /**
   * Modelo do par reservado pelo claim de análise (`task_runtime_facts.reserved_model`,
   * migration 0122). O runner deve começar a cadeia a partir deste par quando
   * presente (espelho de `orderChainFromReserved` do DEV); NULL/ausente = sem
   * reserva → comportamento atual.
   */
  reservedModel?: string | null
}

/**
 * Porta mínima de persistência do coordenador.
 *
 * A implementação MySQL será adicionada no ciclo de outbox/persistência. O
 * método claimAnalysis precisa ser atômico no banco (UPDATE condicional ou
 * lock transacional); ele é a proteção definitiva contra duas análises.
 */
export interface TaskCoordinatorRepository {
  getTask(taskId: string): Promise<TaskSnapshot | null>
  /**
   * Modo urgente (Fase B): garante o plano sintético único (uma subtarefa
   * seq 1, code_change) sem análise. Opcional: fixtures/implementações legadas
   * não o têm — o coordinator falha explicitamente se uma urgente chegar a um
   * motor sem capacidade (nunca cai silenciosamente no fluxo de análise).
   */
  ensureUrgentPlan?(taskId: string): Promise<{ subtaskCount: number; created: boolean }>
  claimAnalysis(taskId: string, executionId: string): Promise<AnalysisClaimResult>
  releaseAnalysisClaim(taskId: string, executionId: string): Promise<void>
  /**
   * task-p2-1403/2517 — `opts.planReviewEnabled === false` (flag `projeto_motor_config.
   * plan_review_enabled` lida UMA vez por análise pelo chamador, migration 0161) faz o
   * ramo 'plan' seguir o caminho PRÉ-FUNCIONALIDADE: materialização direta das
   * subtarefas do analista na MESMA transação, zero linhas em `task_plan_reviews`,
   * zero eventos plan_review_*. Omitido/true = fluxo vigente da feat (draft →
   * revisão → materialização condicionada). Fakes legados recebem o argumento e o
   * ignoram — chamadas com 3 argumentos permanecem idênticas a hoje.
   */
  persistAnalysis(
    taskId: string,
    executionId: string,
    outcome: AnalysisOutcome,
    opts?: { planReviewEnabled?: boolean | null },
  ): Promise<void>
  /**
   * task-p2-1403/2517 — flag por projeto da etapa de revisão de plano (migration 0161).
   * Lida pelo coordinator UMA vez por análise (sem cache — ligar/desligar na tela vale
   * para a próxima análise sem redeploy). `true` = revisor ligado; `false` = caminho
   * pré-funcionalidade; `null` = projeto sem linha de config (default 0 ⇒ tratado como
   * desligado). Repositórios legados sem o método = flag desconhecida → o coordinator
   * preserva o fluxo vigente da feat (mesmo padrão opcional de getPlanReviewDraftState).
   */
  getPlanReviewEnabled?(projectSlug: string): Promise<boolean | null>
  /**
   * task-p2-1400/2487 — materialização condicionada ao parecer (entregável 4).
   * Opcional: fakes/fixtures legados seguem válidos (sem o método, o
   * coordinator mantém o comportamento pós-subtarefa-2 — draft sem
   * materialização). Implementações reais registram o parecer (só NULL→valor),
   * materializam o plano escolhido e viram a tarefa para `ready` na MESMA
   * transação; replay é no-op (materializado_em). Retorna `null` quando a
   * implementação não materializa.
   */
  materializeDraftForExecution?(
    taskId: string,
    executionId: string,
    registration?: PlanReviewRegistration | null,
  ): Promise<{
    status: 'materialized' | 'already_materialized' | 'no_draft' | 'no_verdict' | 'invalid_draft'
    draftId?: number
    veredito?: string | null
    subtaskCount?: number
  } | null>
  /**
   * task-p2-1400/2488 — estado do DRAFT de plano de UMA execução de análise
   * (leitura sem lock). Existe para o coordinator decidir PULAR uma segunda
   * revisão em replay/retentativa com o mesmo analysis_execution_id: se a
   * linha do draft já tem parecer gravado (veredito NOT NULL) ou já foi
   * materializada (materializado_em), a materialização condicionada consome
   * o outcome persistido e NENHUMA nova revisão é aberta. Opcional — fakes
   * legados não o têm (sem o método, o coordinator mantém o comportamento
   * pós-2487). Retorna `null` quando não há draft para (tarefa, executionId).
   */
  getPlanReviewDraftState?(
    taskId: string,
    executionId: string,
  ): Promise<{
    hasDraft: boolean
    veredito: string | null
    materializadoEm: boolean
    consumidoEm: boolean
  } | null>
  /**
   * postdeploy-bf66d649 (plano-review-3/2651, subtarefa 2) — leitura do plano
   * persistido do DRAFT ÓRFÃO de UMA execução (retomada/replay com o MESMO
   * analysis_execution_id depois que a recuperação liberou o claim):
   * `veredito NULL`, `materializado_em/consumido_em NULL` e
   * `plano_do_analista` íntegro. O TaskCoordinator usa esta leitura ANTES do
   * claim para NÃO abrir nova sessão do analista quando existe rascunho
   * pendente — salta direto para a fase de revisão/materialização.
   *
   * Retorna `null` em TODAS as situações sem rascunho utilizável:
   * ausência de linha, draft já com parecer/materializado/consumido ou JSON
   * ilegível/vazio — nesses casos o coordinator cai na análise completa do
   * zero (comportamento histórico) com evento durável de fallback.
   * Opcional por contrato: fakes/fixtures legados seguem válidos.
   */
  getPendingPlanDraft?(taskId: string, executionId: string): Promise<PendingPlanDraftSnapshot | null>
  /**
   * Contexto da funcionalidade vinculada à tarefa (`funcionalidades.nome`/
   * `slug`/`descricao`) para o marcador `{contexto_funcionalidade}` da revisão
   * de plano. Opcional — fakes legados não o têm; retorna `null` quando a
   * tarefa não tem funcionalidade vinculada ou sem conteúdo útil (degradação
   * honesta para `[SEM_VALOR:contexto_funcionalidade]`).
   */
  getTaskFeatureContext?(taskId: string): Promise<string | null>
  /**
   * task-p2-1272/2122 (observabilidade): motivo persistido da última retenção
   * de claim (`task_runtime_facts.capacity_wait_reason_code`), lido APÓS o
   * commit do claim para o espelho canônico no chat (DEPLOY_DRAIN_MODE).
   * Opcional — fakes/testes antigos permanecem válidos; implementação deve
   * retornar `null` quando não houver espera registrada.
   */
  getCapacityWaitReason?(taskId: string): Promise<string | null>
}

/** Presença durável da análise enquanto o processo a executa. */
export interface AnalysisExecutionLeaseRepository {
  acquireAnalysisLease(taskId: string, executionId: string, ttlMs: number): Promise<void>
  heartbeatAnalysisLease(executionId: string, ttlMs: number): Promise<void>
  releaseAnalysisLease(executionId: string): Promise<void>
}

export interface AnalysisRunner {
  start(task: TaskSnapshot, executionId: string): Promise<AnalysisOutcome>
}

/**
 * Capacidade opcional do runner: retomar a análise na MESMA sessão do
 * analista a partir de um checkpoint de clarificação, sem reenviar a
 * investigação integral (tarefa task-p2-1040).
 */
export interface ClarificationResumeRunner {
  resumeClarification(task: TaskSnapshot, executionId: string, input: ClarificationResumeInput): Promise<AnalysisOutcome>
}

export interface TaskCoordinatorConfig {
  analysisExecutionId?: (message: QueueMessage) => string
  commandPolicies?: CommandPolicyRepository
  operationLogger?: OperationLogger
  publishTaskReady?: (source: QueueMessage, payload: Record<string, unknown>) => Promise<void>
  /**
   * Etapa 6 do Monitor-Resolvedor: quando um resume encontra a tarefa
   * bloqueada, reemite `TASK_BLOCKED` para o Monitor trabalhar (despausar
   * → estação Atenção → Monitor acionado). Segue o mesmo contrato de
   * durabilidade do publishTaskReady: falhas propagam para o QueueConsumer.
   */
  publishTaskBlocked?: (source: QueueMessage, reason: string) => Promise<void>
  /** Trilha de auditoria em `tarefa_eventos` (item 6, incidente 862). */
  taskEvents?: TaskEventSink
  /** Bloqueio persistente na falha definitiva de análise (item 2, incidente 862). */
  analysisFailure?: AnalysisFailureSink
  /** Última tentativa antes da DLQ; na falha final o bloqueio é persistido. Default 3. */
  maxAnalysisAttempts?: number
  /** Lease durável usado pelo reconciliador para distinguir análise viva de queda. */
  analysisLeaseTtlMs?: number
  /**
   * Verificação de lock de deploy. Quando fornecido, o coordenador verifica
   * se o deploy está em andamento antes de iniciar análise. Se locked,
   * rejeita com reasonCode 'deploy_in_progress' e emite TASK_IGNORED.
   */
  deployLock?: { isDeployLocked(): Promise<boolean>; requeueForDeployRetry(message: QueueMessage, reason: string): Promise<void> }
  /** Requeue durável quando não há vaga de análise, sem consumir tentativa do broker. */
  analysisCapacity?: { requeueForDeployRetry(message: QueueMessage, reason: string): Promise<void> }
  /**
   * task-p2-1381 subtarefa 1 — "Limites por provider": motivo persistido da
   * retenção de FALLBACK que cruza provider (re-check antes de abrir sessão).
   * Opcional: fakes/testes antigos permanecem válidos; implementação deve
   * retornar `null` quando não houver espera registrada.
   */
  getFallbackProviderHoldReason?(taskId: string): Promise<string | null>
  /**
   * Checkpoints de clarificação. Quando presente (e o runner suporta
   * `resumeClarification`), uma resposta de clarificação retoma a análise na
   * sessão anterior em vez de reiniciar a investigação.
   */
  checkpoints?: ClarificationCheckpointStore
  /**
   * Roteador opcional do catálogo para falhas de análise. Quando ausente, o
   * coordenador mantém integralmente o comportamento legado.
   */
  governedFailureHandler?: GovernedFailureHandler
  /**
   * Rejeição explícita de resume em tarefa terminal (task-p2-1047, subtarefa 3):
   * quando `TASK_RESUME_REQUESTED` encontra tarefa terminal — em especial
   * `completed` com 0 subtarefas (status derivado `closed`, encerrada por
   * veredito da análise) — a rejeição deixa de ser no-op silencioso: grava
   * evento `resume_rejected_terminal` em `tarefa_eventos` e mensagem legível
   * no chat da tarefa (padrão da resposta already-terminal do cancel).
   */
  resumeRejectionNotifier?: ResumeRejectionNotifier
  /**
   * Revisor de plano opcional (task-p2-1398, subtarefa 3): quando presente e
   * a análise conclui com um PLANO, o resultado da revisão é registrado
   * (evento + log) — fail-open com assinatura `plan_review_skipped` em caso
   * de falha. A materialização continua usando o plano do analista nesta fase;
   * draft/invariantes/materialização pós-parecer pertencem à tarefa
   * plano-review-3-draft-materializacao. Ausente → comportamento idêntico ao
   * atual (nenhuma chamada extra).
   */
  planReviewer?: PlanReviewPort | null
}

// Criar/enfileirar apenas registra a tarefa. Toda tarefa nasce pausada e a
// análise só pode começar por uma retomada explícita depois de `paused_at`
// ser removido pela API.
const ANALYSIS_COMMANDS = new Set(['TASK_RESUME_REQUESTED'])

/**
 * Coordena a decisão inicial da tarefa sem conhecer RabbitMQ nem HTTP.
 *
 * O consumidor entrega comandos aqui. O coordenador consulta o estado atual,
 * faz o claim atômico e só então chama o runner do analista.
 */
export class TaskCoordinator {
  private readonly executionIdFactory: (message: QueueMessage) => string
  private readonly commandResolver = new CommandPolicyResolver()
  private readonly commandPolicies?: CommandPolicyRepository
  private readonly operationLogger?: OperationLogger
  private readonly publishTaskReady?: (source: QueueMessage, payload: Record<string, unknown>) => Promise<void>
  private readonly publishTaskBlocked?: (source: QueueMessage, reason: string) => Promise<void>
  private readonly taskEvents?: TaskEventSink
  private readonly analysisFailure?: AnalysisFailureSink
  private readonly maxAnalysisAttempts: number
  private readonly analysisLease?: AnalysisExecutionLeaseRepository
  private readonly analysisLeaseTtlMs: number
  private readonly deployLock?: { isDeployLocked(): Promise<boolean>; requeueForDeployRetry(message: QueueMessage, reason: string): Promise<void> }
  private readonly analysisCapacity?: { requeueForDeployRetry(message: QueueMessage, reason: string): Promise<void> }
  private readonly getFallbackProviderHoldReason?: (taskId: string) => Promise<string | null>
  private readonly governedFailureHandler?: GovernedFailureHandler
  private readonly checkpoints?: ClarificationCheckpointStore
  private readonly resumeRejectionNotifier?: ResumeRejectionNotifier
  private readonly planReviewer?: PlanReviewPort

  constructor(
    private readonly repository: TaskCoordinatorRepository,
    private readonly runner: AnalysisRunner,
    private readonly bus: MessageBus,
    config: TaskCoordinatorConfig = {},
  ) {
    // postdeploy-30836170 (plano-review-3/2651, subtarefa 1): o replay
    // disparado pelo AnalysisSessionRecoveryReconciler publica
    // TASK_RESUME_REQUESTED com o MESMO executionId da análise recuperada —
    // sem honrar esse campo a factory padrão derivava um id novo por mensagem,
    // o coordinator claimia/persistia sob outro executionId e o draft órfão
    // ficava permanente em task_plan_reviews. A fábrica padrão agora usa o
    // executionId da mensagem quando presente; mensagens legadas sem esse
    // campo mantêm exatamente o formato histórico.
    // Leitura defensiva: campo ausente, não-string ou vazio ⇒ formato histórico.
    this.executionIdFactory = config.analysisExecutionId ?? ((message) => {
      const fromMessage = typeof (message as { executionId?: unknown }).executionId === 'string'
        ? (message as { executionId: string }).executionId.trim()
        : ''
      return fromMessage
        ? fromMessage
        : `exec-analyze-${message.taskId}-${message.messageId}-attempt-${message.attempt || 1}`
    })
    this.planReviewer = config.planReviewer ?? undefined
    this.commandPolicies = config.commandPolicies
    this.operationLogger = config.operationLogger
    this.publishTaskReady = config.publishTaskReady
    this.publishTaskBlocked = config.publishTaskBlocked
    this.taskEvents = config.taskEvents
    this.analysisFailure = config.analysisFailure
    this.maxAnalysisAttempts = config.maxAnalysisAttempts ?? 3
    this.analysisLease = this.hasAnalysisLease(repository) ? repository : undefined
    this.analysisLeaseTtlMs = config.analysisLeaseTtlMs ?? 90_000
    this.deployLock = config.deployLock
    this.analysisCapacity = config.analysisCapacity
    this.getFallbackProviderHoldReason = config.getFallbackProviderHoldReason
    this.governedFailureHandler = config.governedFailureHandler
    this.checkpoints = config.checkpoints
    this.resumeRejectionNotifier = config.resumeRejectionNotifier
  }

  async handle(message: QueueMessage): Promise<void> {
    if (!ANALYSIS_COMMANDS.has(message.type)) return

    const operationId = randomUUID()
    let sequence = 1
    await this.log(operationId, sequence++, 'received', 'executed', message)
    const task = await this.repository.getTask(message.taskId)
    if (!task) {
      await this.log(operationId, sequence++, 'rejected', 'rejected', message, { reasonCode: 'task_not_found' })
      await this.emit('TASK_IGNORED', message, { reason: 'not_found' })
      return
    }

    if (this.commandPolicies) {
      const governed = await this.commandPolicies.findByMessageType(message.type)
      const decision = this.commandResolver.decide(governed?.command, governed?.policies ?? [], {
        paused: task.paused || task.status === 'paused',
        terminal: task.terminal || ['cancelled', 'completed', 'failed'].includes(task.status),
        blocked: task.status === 'blocked',
        subtaskCount: task.subtaskCount,
        analysisClaimed: task.analysisStartedAt !== null,
      })
      if (decision.kind === 'reject') {
        await this.log(operationId, sequence++, 'rejected', 'rejected', message, {
          commandCode: decision.command?.code,
          reasonCode: decision.reasonCode,
          result: { evaluatedPolicies: decision.evaluatedPolicies },
        })
        if (decision.reasonCode === 'task_has_plan') {
          await this.emitTaskReady(message, { reason: decision.reasonCode, subtaskCount: task.subtaskCount })
        } else {
          if (decision.reasonCode === 'task_blocked') await this.publishTaskBlocked?.(message, decision.reasonCode)
          // Resume de tarefa terminal nunca é no-op silencioso (task-p2-1047):
          // rejeição explícita com motivo legível em tarefa_eventos + chat.
          if (decision.reasonCode === 'task_terminal') await this.announceTerminalResumeRejection(task, 'task_terminal')
          await this.emit('TASK_IGNORED', message, { reason: decision.reasonCode })
        }
        return
      }
      if (decision.policy.actionCode !== 'A21_RESUME_TASK_ANALYSIS') {
        await this.log(operationId, sequence++, 'rejected', 'rejected', message, {
          commandCode: decision.command.code, policyCode: decision.policy.code, policyVersion: decision.policy.version,
          actionCode: decision.policy.actionCode, reasonCode: 'unsupported_command_action',
        })
        await this.emit('TASK_IGNORED', message, { reason: 'unsupported_command_action' })
        return
      }
      await this.log(operationId, sequence++, 'decision', 'executed', message, {
        commandCode: decision.command.code, policyCode: decision.policy.code, policyVersion: decision.policy.version,
        actionCode: decision.policy.actionCode,
      })
      await this.log(operationId, sequence++, 'action', 'executed', message, {
        commandCode: decision.command.code, policyCode: decision.policy.code, policyVersion: decision.policy.version,
        actionCode: decision.policy.actionCode,
      })
    }

    const ignoredReason = this.getIgnoredReason(task)
    if (ignoredReason) {
      await this.log(operationId, sequence++, 'rejected', 'rejected', message, { reasonCode: ignoredReason })
      // Despausar tarefa bloqueada cai aqui (status derivado 'blocked'):
      // reemite TASK_BLOCKED para o Monitor-Resolvedor trabalhar.
      if (ignoredReason === 'blocked') await this.publishTaskBlocked?.(message, ignoredReason)
      // Caminho legado (sem políticas governadas): resume de tarefa terminal
      // também exige rejeição explícita — evento + chat, nunca silêncio.
      if (ignoredReason === 'terminal') await this.announceTerminalResumeRejection(task, 'terminal')
      await this.emit('TASK_IGNORED', message, { reason: ignoredReason })
      return
    }

    const dependencyCheck = this.checkDependenciesSatisfied(task)
    if (!dependencyCheck.satisfied) {
      // Payload enriquecido (task-p2-1071, subtarefa 1): taskType da tarefa
      // bloqueada + motivo explícito por dependência, no evento E no
      // motor_operation_log. A decisão do gate permanece intacta — apenas
      // observabilidade.
      const first = dependencyCheck.blocking[0]
      const dependencyDetails = task.dependencies && task.dependencies.length > 1
        ? { dependencies: dependencyCheck.blocking.map(dependency => ({ ...dependency, reason: resolveDependencyBlockingReason(dependency) })) }
        : {}
      const dependencyPayload = {
        taskType: task.taskType,
        dependencyTaskId: first?.taskId ?? null,
        dependencyTaskType: first?.taskType ?? null,
        dependencyStatus: first?.terminalStatus ?? null,
        dependencyDeployStatus: first?.deployStatus ?? null,
        dependencyReason: first ? resolveDependencyBlockingReason(first) : null,
        ...dependencyDetails,
      }
      await this.log(operationId, sequence++, 'rejected', 'rejected', message, {
        reasonCode: 'dependency_not_met',
        result: dependencyPayload,
      })
      await this.recordEvent(task.taskId, 'dependency_not_met', dependencyPayload)
      await this.emit('TASK_IGNORED', message, { reason: 'dependency_not_met' })
      return
    }

    if (task.subtaskCount > 0 || task.analysisStartedAt !== null) {
      await this.log(operationId, sequence++, 'rejected', 'rejected', message, { reasonCode: task.subtaskCount > 0 ? 'task_has_plan' : 'analysis_already_claimed' })
      if (task.subtaskCount > 0) await this.emitTaskReady(message, { reason: 'plan_exists', subtaskCount: task.subtaskCount })
      else await this.emit('TASK_IGNORED', message, { reason: 'analysis_recovery_in_progress' })
      return
    }

    // Modo urgente (Fase B): pula a análise por completo — o plano é UMA
    // subtarefa sintética e a execução acontece na lane urgente do
    // SubtaskExecutionConsumer (direto no diretório-base, sob o lock
    // `urgente-<taskId>`). Reentregas desta mensagem caem no ramo
    // `task_has_plan` acima e apenas reemitem TASK_READY — idempotência
    // natural. O gate de lock de deploy abaixo NÃO se aplica: a urgente É o
    // dono do lock quando executar; enquanto ela espera, o fluxo normal fica
    // retido pelos gates dos próprios consumidores (bloqueio de merges na
    // base exigido pelo Alexandre).
    if (task.urgente) {
      if (!this.repository.ensureUrgentPlan) {
        await this.log(operationId, sequence++, 'rejected', 'failed', message, { reasonCode: 'urgent_capability_missing' })
        throw new Error('Tarefa urgente exige repositório com ensureUrgentPlan (motor desatualizado?)')
      }
      const plan = await this.repository.ensureUrgentPlan(task.taskId)
      await this.log(operationId, sequence++, 'decision', 'executed', message, { reasonCode: 'urgent_direct_lane', result: plan })
      await this.recordEvent(task.taskId, 'urgent_plan_ensured', plan)
      await this.emitTaskReady(message, { reason: 'urgent_direct', subtaskCount: plan.subtaskCount, urgente: true })
      return
    }

    // Deploy atômico: verifica se o lock de deploy está ativo antes de claim.
    // Se locked, rejeita com reasonCode 'deploy_in_progress' e reenfileira
    // com delay de 30s para processamento pós-deploy.
    if (this.deployLock) {
      const locked = await this.deployLock.isDeployLocked()
      if (locked) {
        await this.log(operationId, sequence++, 'rejected', 'rejected', message, { reasonCode: 'deploy_in_progress' })
        await this.emit('TASK_IGNORED', message, { reason: 'deploy_in_progress' })
        await this.deployLock.requeueForDeployRetry(message, 'deploy_in_progress')
        return
      }
    }

    const executionId = this.executionIdFactory(message)
    const analysisAttempt = message.attempt || 1

    // postdeploy-bf66d649 (plano-review-3/2651, subtarefa 2) — RASCUNHO ÓRFÃO:
    // retomada/replay com o MESMO executionId cujo draft ficou pendente em
    // task_plan_reviews depois que a recuperação liberou o claim. Quando existe
    // rascunho utilizável (veredito/materializado/consumido NULL e plano íntegro),
    // NÃO se abre nova sessão do analista nem segunda linha de draft: salta-se
    // direto para a fase de revisão + materialização (ramos idênticos aos do
    // caminho pós-persistAnalysis). Sem rascunho ou com JSON ilegível ⇒ análise
    // completa do zero (comportamento histórico) + evento durável de fallback.
    if (
      typeof this.repository.getPendingPlanDraft === 'function'
      && task.projectSlug != null
      && this.planReviewer != null
      && await this.readPlanReviewFlag(task.projectSlug as string) !== false
    ) {
      let pendingDraft: PendingPlanDraftSnapshot | null = null
      try {
        pendingDraft = await this.repository.getPendingPlanDraft(task.taskId, executionId)
      } catch (error) {
        console.warn(`[TaskCoordinator] falha ao ler rascunho órfão da tarefa ${task.taskId}:`, error instanceof Error ? error.message : String(error))
      }
      if (!pendingDraft) {
        await this.recordEvent(task.taskId, 'plan_draft_resume_fallback', {
          executionId,
          attempt: analysisAttempt,
          note: 'retomada sem rascunho pendente utilizável em task_plan_reviews — análise completa do zero (comportamento histórico)',
        })
      } else {
        const resumed = await this.replayOrphanedPlanDraft({
          message, task, executionId, analysisAttempt, operationId, sequenceStart: sequence, draft: pendingDraft,
        })
        if (resumed) {
          // Ciclo concluído ou pendência durável registrada: a mensagem foi
          // consumida. NÃO se re-enfileira nem se duplica o enfileiramento de
          // resume; falhas internas caíram no fluxo histórico via evento fallback.
          return
        }
      }
    }

    const claimed = await this.repository.claimAnalysis(task.taskId, executionId)
    if (claimed === 'capacity_waiting') {
      const deferCount = this.readCapacityDeferCount(message)
      const capacityWaitPayload = {
        reasonCode: 'capacity_waiting',
        deferredReason: 'analysis_capacity_waiting',
        ...(deferCount === undefined ? {} : { deferCount }),
      }
      await this.log(operationId, sequence++, 'rejected', 'rejected', message, {
        reasonCode: 'capacity_waiting',
        result: capacityWaitPayload,
      })
      await this.recordEvent(task.taskId, 'capacity_waiting', capacityWaitPayload)
      // task-p2-1272/2122: quando a retenção vem do portão de dreno/swap
      // (subtarefas 5/4), o chat ganha o motivo canônico DEPLOY_DRAIN_MODE com
      // o modo vigente lido do FATO persistido (nunca re-derivado). A leitura é
      // pós-commit: o claim devolveu 'capacity_waiting' após gravar os flags
      // capacity_wait_*. Melhor-esforço: nunca derruba o fluxo de requeue.
      try {
        const waitReason = this.repository.getCapacityWaitReason
          ? await this.repository.getCapacityWaitReason(task.taskId)
          : null
        if (waitReason === 'deploy_swap' || waitReason === 'deploy_drain') {
          await this.recordEvent(task.taskId, DEPLOY_DRAIN_MODE_EVENT, {
            mode: waitReason === 'deploy_swap' ? 'swap-window' : 'legacy-drain',
            action: 'claim_held', reasonCode: waitReason, phase: 'analysis',
          })
        }
      } catch { /* espelho de chat jamais trava o claim */ }
      await (this.analysisCapacity ?? this.deployLock)?.requeueForDeployRetry(message, 'analysis_capacity_waiting')
      return
    }
    await this.log(operationId, sequence++, 'primitive', claimed ? 'succeeded' : 'rejected', message, { primitiveCode: 'claim_analysis_atomic', result: { executionId, analysisAttempt }, reasonCode: claimed ? undefined : 'analysis_already_claimed' })
    if (!claimed) {
      await this.emit('TASK_IGNORED', message, { reason: 'analysis_already_claimed', executionId, analysisAttempt })
      return
    }

    let heartbeat: NodeJS.Timeout | undefined
    try {
      if (this.analysisLease) {
        await this.analysisLease.acquireAnalysisLease(task.taskId, executionId, this.analysisLeaseTtlMs)
        heartbeat = this.armAnalysisLeaseHeartbeat(executionId)
      }
      await this.emit('ANALYSIS_SELECTED', message, { executionId, analysisAttempt })
      await this.log(operationId, sequence++, 'primitive', 'succeeded', message, { primitiveCode: 'emit_analysis_selected', result: { executionId, analysisAttempt } })
      await this.emit('ANALYSIS_STARTED', message, { executionId, analysisAttempt })
      await this.recordEvent(task.taskId, 'analysis_started', { executionId, attempt: analysisAttempt })
      // A projeção do status pode já enxergar a última mensagem do usuário e
      // retornar `planned`. O comando durável é a fonte de verdade de que esta
      // execução é uma retomada; preserve isso para o resolvedor do prompt.
      const isClarificationResponse = message.payload.reason === 'clarification_response'
      // Bug A (task-p2-1387): o snapshot de `getTask` foi lido ANTES do claim —
      // `reservedProvider`/`reservedModel` podem estar NULL/stale. O par do
      // claim tem precedência sobre o snapshot (par do claim > snapshot);
      // sem par (claim booleano legado/fixtures) o snapshot permanece.
      const claimReservation = typeof claimed === 'object' && claimed !== null ? claimed : null
      const reservedPair = claimReservation
        ? { reservedProvider: claimReservation.provider, reservedModel: claimReservation.reservedModel }
        : {}
      const analysisTask = isClarificationResponse
        ? { ...task, status: 'awaiting_clarification' as const, ...reservedPair }
        : { ...task, ...reservedPair }
      // Retomada incremental (task-p2-1040): com checkpoint válido, continua
      // na mesma sessão do analista em vez de reiniciar a investigação.
      const clarificationResume = isClarificationResponse
        ? await this.prepareClarificationResume(task, executionId, message)
        : null
      const outcome = clarificationResume
        ? await (this.runner as unknown as ClarificationResumeRunner).resumeClarification(analysisTask, executionId, clarificationResume)
        : await this.runner.start(analysisTask, executionId)
      await this.log(operationId, sequence++, 'primitive', 'succeeded', message, { primitiveCode: clarificationResume ? 'resume_analyst_clarification' : 'start_analyst', result: { executionId, analysisAttempt, outcome: outcome.kind, ...(clarificationResume ? { checkpointId: clarificationResume.checkpointId, roundNumber: clarificationResume.roundNumber } : {}) } })
      if (clarificationResume) {
        await this.checkpoints?.consumeClarificationCheckpoint(clarificationResume.checkpointId, executionId)
      }
      // task-p2-1398 subtarefa 3 + task-p2-1400/2487 — revisor de plano OPCIONAL.
      // Gancho APÓS a persistência do outcome: sem runner injetado ou sem projeto
      // definido, nenhuma chamada extra e o fluxo permanece idêntico ao atual.
      // A partir da subtarefa 4, o resultado da revisão também vira REGISTRO
      // validado (registerPlanReviewOutcome, subtarefa 2486) e alimenta a
      // materialização condicionada logo após o draft — veredito algum (runner
      // ausente/sem projeto) mantém o comportamento pós-2485: draft sem materializar.
      let planRegistration: PlanReviewRegistration | null = null
      // task-p2-1403/2517 — FLAG POR PROJETO da revisão de plano (migration 0161, leitura
      // única por análise aqui no coordinator/start — sem cache). false/null ⇒ caminho
      // PRÉ-FUNCIONALIDADE: nenhuma leitura de draft, nenhum PlanReviewRunner, nenhum
      // evento plan_review_*, materialização direta na persistAnalysis. Método ausente
      // (fakes legados) ⇒ undefined ⇒ fluxo vigente da feat preservado.
      const reviewGateEligible = outcome.kind === 'plan' && this.planReviewer && task.projectSlug
      const planReviewFlag = reviewGateEligible
        ? await this.readPlanReviewFlag(task.projectSlug as string)
        : undefined
      const planReviewOff = planReviewFlag === false || planReviewFlag === null
      // Ciclo rascunho-antes-da-revisão: persistir o draft ANTES de invocar
      // readPlanReviewDraftState / planReviewer.run(), garantindo que exista linha
      // em task_plan_reviews (veredito = NULL) durante toda a sessão revisora.
      if (planReviewOff) {
        // Flag desligada: persiste materializando direto (comportamento idêntico ao
        // pré-funcionalidade — mesma transação, mesmos eventos, zero task_plan_reviews).
        await this.repository.persistAnalysis(task.taskId, executionId, outcome, { planReviewEnabled: false })
      } else {
        await this.repository.persistAnalysis(task.taskId, executionId, outcome)
      }
      // task-p2-1400/2488 — idempotência de replay/retentativa: se o draft
      // desta execução já tem parecer PERSISTIDO (veredito NOT NULL) ou já foi
      // materializado, NÃO se abre segunda revisão — a materialização
      // condicionada logo abaixo consome o outcome persistido na linha
      // (registration=null ⇒ materializeDraftForExecution usa o veredito já
      // gravado; materializado_em ⇒ no-op 'already_materialized'). Um draft
      // SEM parecer (crash antes/ durante a primeira revisão) ainda é revisado
      // normalmente — isso é a primeira revisão, não uma repetição.
      const persistedDraftState = reviewGateEligible && !planReviewOff
        ? await this.readPlanReviewDraftState(task.taskId, executionId)
        : null
      const reviewAlreadyPersisted = persistedDraftState != null
        && (persistedDraftState.materializadoEm || persistedDraftState.veredito != null)
      if (reviewAlreadyPersisted) {
        console.log(`[TaskCoordinator] plan_review_reused ${JSON.stringify({ taskId: task.taskId, executionId, veredito: persistedDraftState?.veredito ?? null, materializado: persistedDraftState?.materializadoEm === true })}`)
        await this.recordEvent(task.taskId, 'plan_review_reused', {
          executionId, attempt: analysisAttempt,
          veredito: persistedDraftState?.veredito ?? null,
          materializado: persistedDraftState?.materializadoEm === true,
          note: 'replay com o mesmo analysis_execution_id — parecer já persistido; nenhuma segunda revisão é aberta (plano-review-3/2488)',
        })
      } else if (reviewGateEligible && !planReviewOff) {
        try {
          const contextoFuncionalidade = await this.readTaskFeatureContext(task.taskId)
          const reviewOutcome = await this.planReviewer.run({
            // reviewGateEligible garante projectSlug truthy (o booleano não carrega
            // o narrowing do union — assertção local equivalente à condição).
            projectSlug: task.projectSlug as string,
            agentId: analysisTask.agentId,
            taskId: task.taskId,
            executionId,
            markers: {
              tarefaTitulo: analysisTask.title ?? undefined,
              tarefaDescricao: analysisTask.description ?? undefined,
              planoAnalista: { subtasks: outcome.subtasks, coverage: outcome.coverage },
              ...(contextoFuncionalidade ? { contextoFuncionalidade } : {}),
            },
          })
          if (reviewOutcome.status === 'revised') {
            planRegistration = registerPlanReviewOutcome(
              reviewOutcome as ConsumedPlanReviewOutcome,
              outcome as unknown as Parameters<typeof registerPlanReviewOutcome>[1],
            )
            await this.log(operationId, sequence++, 'primitive', 'succeeded', message, {
              primitiveCode: 'run_plan_review', result: { executionId, model: reviewOutcome.model ?? null, provider: reviewOutcome.provider ?? null }, reasonCode: 'plan_review_revised',
            }).catch(() => {})
            await this.recordEvent(task.taskId, 'plan_review_completed', {
              executionId, attempt: analysisAttempt,
              status: 'revised', model: reviewOutcome.model ?? null, provider: reviewOutcome.provider ?? null,
              veredito: planRegistration.decisao.veredito,
              // task-p2-1402/2498 — payload coerente com o fato canônico que a
              // materialização projeta (history.entry.created); aqui fica só como
              // diagnóstico da fase de análise (repositórios fake sem materialização).
              sessaoId: reviewOutcome.sessionKey ?? null,
              subtarefasAntes: planRegistration.line.subtarefasAntes,
              subtarefasDepois: planRegistration.line.subtarefasDepois,
              duracaoMs: planRegistration.line.duracaoMs,
              promptExecucaoId: planRegistration.line.promptExecucaoId,
              skipAssinatura: planRegistration.line.skipAssinatura,
              note: planRegistration.decisao.veredito === 'alterado'
                ? 'parecer alterado validado — materializacao condicionada usara o plano revisado (plano-review-3)'
                : planRegistration.decisao.veredito === 'rejeitado'
                  ? 'parecer invalido — fail-open: materializacao seguira com o plano do analista (plano-review-3)'
                  : 'parecer identico — materializacao condicionada usara o plano do analista (plano-review-3)',
            })
          } else {
            // Fail-open por contrato do runner (capacity_wait/technical_failure/
            // invalid_response/configuration): registra a assinatura durável e
            // segue — NUNCA pendura nem bloqueia a tarefa. O veredito 'skip'
            // também é registrado (2487): a materialização condicionada usará o
            // plano do analista, exatamente como o fail-open sempre prometeu.
            planRegistration = registerPlanReviewOutcome(
              reviewOutcome as ConsumedPlanReviewOutcome,
              outcome as unknown as Parameters<typeof registerPlanReviewOutcome>[1],
            )
            await this.log(operationId, sequence++, 'primitive', 'skipped', message, {
              primitiveCode: 'run_plan_review', result: { executionId, signature: reviewOutcome.signature, reason: reviewOutcome.reason ?? null }, reasonCode: `plan_review_skipped_${reviewOutcome.reason ?? 'unknown'}`,
            }).catch(() => {})
            await this.recordEvent(task.taskId, 'plan_review_skipped', {
              executionId, attempt: analysisAttempt,
              signature: reviewOutcome.signature,
              reason: reviewOutcome.reason ?? null,
              error: reviewOutcome.error ?? null,
              failureSignature: reviewOutcome.failureSignature ?? null,
              // task-p2-1402/2498 — espelha o payload do fato canônico (skip) sem
              // duplicar a projeção: o evento de histórico sai da materialização.
              veredito: planRegistration.line.veredito,
              sessaoId: reviewOutcome.sessionKey ?? null,
              duracaoMs: planRegistration.line.duracaoMs,
              promptExecucaoId: planRegistration.line.promptExecucaoId,
              note: 'fail-open — materializacao continua com o plano do analista (plano-review-3)',
            })
          }
        } catch (error) {
          // Exceção inesperada não derruba persistência/materialização:
          // vira skip registrado com a mesma assinatura canônica — e com
          // registro 'skip' no draft (2487), a materialização segue fail-open.
          const errorMessage = error instanceof Error ? error.message : String(error)
          planRegistration = registerPlanReviewOutcome(
            { status: 'skipped', reason: 'technical_failure', error: errorMessage.slice(0, 500) } as ConsumedPlanReviewOutcome,
            outcome as unknown as Parameters<typeof registerPlanReviewOutcome>[1],
          )
          console.warn(`[TaskCoordinator] revisor de plano falhou inesperadamente na tarefa ${task.taskId}:`, errorMessage)
          await this.log(operationId, sequence++, 'primitive', 'failed', message, {
            primitiveCode: 'run_plan_review', result: { executionId, error: errorMessage.slice(0, 500) }, reasonCode: 'plan_review_failed_open',
          }).catch(() => {})
          await this.recordEvent(task.taskId, 'plan_review_skipped', {
            executionId, attempt: analysisAttempt,
            signature: 'plan_review_skipped',
            reason: 'technical_failure',
            error: errorMessage.slice(0, 500),
            note: 'excecao inesperada do revisor — fail-open; materializacao segue com o plano do analista (plano-review-3)',
          }).catch(() => {})
        }
      }

      // task-p2-1400/2487 — materialização condicionada AO DRAFT EXISTIR (ramo
      // plan). Sem parecer (planRegistration null) ou sem implementação real do
      // repositório (fakes legados), nada muda: o método é opcional por
      // contrato. O claim de análise só é liberado DEPOIS da materialização
      // (invariante: claim ativo até o fim da materialização — tarefa 1391).
      let materialization: Awaited<ReturnType<NonNullable<TaskCoordinatorRepository['materializeDraftForExecution']>>> | null = null
      if (outcome.kind === 'plan' && !planReviewOff) {
        try {
          materialization = await this.repository.materializeDraftForExecution?.(task.taskId, executionId, planRegistration) ?? null
        } catch (error) {
          // Materializar falhou (ex.: INSERT inválido): o draft permanece não
          // materializado (rollback total na transação do repositório) e o fluxo
          // segue o comportamento pós-2485 — nunca se perde a análise.
          console.warn(`[TaskCoordinator] materializacao condicionada falhou na tarefa ${task.taskId}:`, error instanceof Error ? error.message : String(error))
        }
      }
      await this.repository.releaseAnalysisClaim(task.taskId, executionId)
      if (outcome.kind === 'questions') {
        await this.emit('ANALYSIS_CLARIFICATION_REQUESTED', message, { executionId, analysisAttempt, questionCount: outcome.questions.length })
        await this.recordEvent(task.taskId, 'analysis_clarification', { executionId, attempt: analysisAttempt, questionCount: outcome.questions.length })
      } else if (outcome.kind === 'verification') {
        await this.emit('ANALYSIS_COMPLETED', message, { executionId, analysisAttempt, outcome: 'verification' })
        await this.recordEvent(task.taskId, 'verification_completed', {
          executionId, attempt: analysisAttempt, verdict: outcome.verdict, evidenceCount: outcome.evidence.length,
        })
      } else {
        const materializedCount = materialization && (materialization.status === 'materialized' || materialization.status === 'already_materialized')
          ? materialization.subtaskCount ?? outcome.subtasks.length
          : undefined
        await this.emit('ANALYSIS_COMPLETED', message, {
          executionId, analysisAttempt, subtaskCount: outcome.subtasks.length,
          ...(materializedCount != null ? { planMaterializado: true, subtaskCountMaterializado: materializedCount, vereditoPlanoRevisor: materialization?.veredito ?? null } : {}),
        })
        await this.recordEvent(task.taskId, 'analysis_completed', {
          executionId, attempt: analysisAttempt, subtaskCount: outcome.subtasks.length,
          ...(materializedCount != null ? { planMaterializado: true, subtaskCountMaterializado: materializedCount, vereditoPlanoRevisor: materialization?.veredito ?? null } : {}),
        })
        await this.emitTaskReady(message, { executionId, analysisAttempt, subtaskCount: outcome.subtasks.length })
      }
      await this.log(operationId, sequence++, 'completed', 'succeeded', message, { result: { executionId, analysisAttempt, outcome: outcome.kind } })
    } catch (error) {
      await this.repository.releaseAnalysisClaim(task.taskId, executionId)
      const errorMessage = error instanceof Error ? error.message : String(error)
      await this.log(operationId, sequence++, 'primitive', 'failed', message, { primitiveCode: 'start_analyst', result: { executionId, analysisAttempt, error: errorMessage }, reasonCode: 'analyst_failed' })
      if (errorMessage.includes('project_setup_preflight_failed')) {
        const recordSetupFailure = this.analysisFailure?.recordProjectSetupFailure
        // Um repo ausente/inacessível é um bloqueio operacional do projeto,
        // não prova de que o setup falhou. Preservar essa razão explícita
        // evita converter repo_inacessivel em setup_failed.
        if (recordSetupFailure && !errorMessage.includes('repo_inacessivel') && !errorMessage.includes('projeto_motor_config ausente')) {
          await recordSetupFailure.call(this.analysisFailure, task.taskId, { executionId, attempt: analysisAttempt, error: errorMessage }).catch(recordError => {
            console.warn(`[TaskCoordinator] falha ao persistir erro de setup do projeto ${task.taskId}:`, this.errorMessage(recordError))
          })
        }
      }

      // Incidente 862 (item 2): na tentativa final (a próxima parada é a DLQ),
      // a falha precisa virar bloqueio persistente — status derivado `blocked`
      // (estação Atenção) em vez de voltar silenciosamente para `planned`.
      // Tentativas anteriores seguem para o retry do broker sem bloqueio.
      //
      // Incidente block 3650 (macro-marketingglobal-3, 04/12): o reboot do
      // host derrubou Console/Gateway e `Console HTTP 503: ... Gateway
      // connection closed` no create_session consumiu as 3 tentativas do
      // broker (o defer de capacidade falhou porque o MySQL também estava
      // subindo) — a "tentativa final" bloqueou a tarefa por um erro que não
      // é do trabalho. A taxonomia ("bloqueio é exceção", ErrorTaxonomy de
      // 30/10) também vale aqui: erros `infra`/`capacity` nunca geram bloqueio
      // analysis_failed nem passam pela governança de falha de modelo (que
      // poderia resfriar modelos saudáveis); o adiamento com backoff é do
      // QueueConsumer, que classifica o MESMO erro antes de qualquer DLQ.
      const errorKind = classifyMotorErrorDetail(error).kind
      const finalAttempt = analysisAttempt >= this.maxAnalysisAttempts
      const governedTerminal = finalAttempt && errorKind === 'work'
        ? await this.handleGovernedFailure(task, executionId, analysisAttempt, errorMessage)
        : false
      if (finalAttempt && errorKind !== 'work') {
        await this.log(operationId, sequence++, 'primitive', 'succeeded', message, { primitiveCode: 'block_task_for_analysis_failure', result: { executionId, analysisAttempt, skipped: 'transient_error', errorKind } })
      }
      if (finalAttempt && errorKind === 'work' && !governedTerminal && this.analysisFailure) {
        try {
          // Config do motor ausente é um bloqueio de setup, não falha de análise.
          const blockReason = errorMessage.includes('projeto_motor_config ausente') ? MOTOR_CONFIG_MISSING_BLOCK_REASON : undefined
          await this.analysisFailure.blockForAnalysisFailure(task.taskId, { executionId, attempt: analysisAttempt, error: errorMessage }, blockReason)
          await this.log(operationId, sequence++, 'primitive', 'succeeded', message, { primitiveCode: 'block_task_for_analysis_failure', result: { executionId, analysisAttempt, blockReason } })
        } catch (blockError) {
          const blockErrorMessage = blockError instanceof Error ? blockError.message : String(blockError)
          console.error(`[TaskCoordinator] falha ao persistir bloqueio de análise da tarefa ${task.taskId}: ${blockErrorMessage}`)
          await this.log(operationId, sequence++, 'primitive', 'failed', message, { primitiveCode: 'block_task_for_analysis_failure', reasonCode: 'block_persistence_failed', result: { error: blockErrorMessage } })
        }
      }
      await this.recordEvent(task.taskId, 'analysis_failed', { executionId, attempt: analysisAttempt, final: finalAttempt, errorKind, error: errorMessage.slice(0, 1800) })

      // task-p2-1381 subtarefa 1 — "Limites por provider": o runner sinaliza
      // retenção de CAPACIDADE (não falha do trabalho) quando um candidato de
      // fallback cruza para outro provider sem cota. Re-enfileira pelo mesmo
      // caminho canônico do claim ('capacity_waiting'), com motivo persistido
      // no chat da tarefa; nunca bloqueia nem consome tentativa.
      if (error instanceof AnalystProviderCapacityHeldError) {
        const deferCount = this.readCapacityDeferCount(message)
        let holdDetail: string | null = null
        try {
          holdDetail = this.getFallbackProviderHoldReason ? await this.getFallbackProviderHoldReason(task.taskId) : null
        } catch { /* espelho de chat jamais trava o requeue */ }
        await this.log(operationId, sequence++, 'rejected', 'rejected', message, {
          reasonCode: 'provider_limit_held',
          result: { deferredReason: 'analysis_provider_capacity_held', ...(holdDetail ? { detail: holdDetail.slice(0, 500) } : {}) },
        })
        await this.recordEvent(task.taskId, 'capacity_waiting', {
          reasonCode: 'provider_limit_held', deferredReason: 'analysis_provider_capacity_held', ...error.detail,
          ...(deferCount === undefined ? {} : { deferCount }),
        })
        if (this.analysisCapacity ?? this.deployLock) {
          await (this.analysisCapacity ?? this.deployLock)!.requeueForDeployRetry(message, 'analysis_provider_capacity_held')
          return
        }
      }
      await this.log(operationId, sequence++, 'failed', 'failed', message, { result: { executionId, analysisAttempt, error: errorMessage }, reasonCode: 'analyst_failed' })
      await this.emit('ANALYSIS_FAILED', message, {
        executionId,
        analysisAttempt,
        error: errorMessage,
      })
      throw error
    } finally {
      if (heartbeat) clearInterval(heartbeat)
      if (this.analysisLease) {
        await this.analysisLease.releaseAnalysisLease(executionId).catch(leaseError => {
          console.warn(`[TaskCoordinator] falha ao remover lease de análise ${executionId}:`, this.errorMessage(leaseError))
        })
      }
    }
  }

  /**
   * Prepara a retomada incremental de uma resposta de clarificação.
   *
   * Retorna `null` (com justificativa auditada em `tarefa_eventos`) quando o
   * fluxo incremental não está disponível — runner sem suporte, checkpoint
   * inexistente/inválido ou conflito de reivindicação. Nesses casos o
   * coordenador recai na análise completa (`runner.start`), que reinjeta o
   * histórico do chat no prompt de retomada.
   */
  private async prepareClarificationResume(task: TaskSnapshot, executionId: string, message: QueueMessage): Promise<ClarificationResumeInput | null> {
    const store = this.checkpoints
    if (!store || typeof (this.runner as Partial<ClarificationResumeRunner>).resumeClarification !== 'function') return null
    const checkpoint = await store.findPendingClarificationCheckpoint(task.taskId)
    if (!checkpoint) {
      await this.recordEvent(task.taskId, 'analysis_clarification_checkpoint_missing', {
        executionId,
        justification: 'nenhum checkpoint awaiting_response válido; retomada via análise completa com histórico do chat',
      })
      return null
    }
    if (!checkpoint.sessionKey || !checkpoint.runtimeSessionId) {
      await this.recordEvent(task.taskId, 'analysis_clarification_checkpoint_unusable', {
        executionId,
        checkpointId: checkpoint.id,
        justification: 'checkpoint sem sessão/runtime vinculada; retomada via análise completa com histórico do chat',
      })
      return null
    }
    const rawChatMessageId = Number(message.payload.chatMessageId ?? Number.NaN)
    const answer = await store.findClarificationAnswer(task.taskId, Number.isInteger(rawChatMessageId) ? rawChatMessageId : null)
    const claimed = await store.claimClarificationCheckpoint(checkpoint.id, executionId, answer?.chatMessageId ?? null)
    if (!claimed) {
      await this.recordEvent(task.taskId, 'analysis_clarification_resume_conflict', {
        executionId,
        checkpointId: checkpoint.id,
        justification: 'checkpoint indisponível para reivindicação (consumido, superado ou reivindicado por outra execução)',
      })
      return null
    }
    await this.recordEvent(task.taskId, 'analysis_clarification_resumed', {
      executionId,
      checkpointId: checkpoint.id,
      roundNumber: checkpoint.roundNumber,
      sessionKey: checkpoint.sessionKey,
      runtimeSessionId: checkpoint.runtimeSessionId,
      analysisExecutionId: checkpoint.analysisExecutionId,
      answerChatMessageId: answer?.chatMessageId ?? null,
    })
    return {
      checkpointId: checkpoint.id,
      roundNumber: checkpoint.roundNumber,
      sessionKey: checkpoint.sessionKey,
      runtimeSessionId: checkpoint.runtimeSessionId,
      model: checkpoint.model,
      modelAttempt: checkpoint.modelAttempt,
      analysisAttemptId: checkpoint.analysisAttemptId,
      questions: checkpoint.questions,
      answer,
    }
  }

  /**
   * Entrega somente a falha terminal ao catálogo. A ação governada só
   * substitui o bloqueio legado quando é uma ação terminal bem-sucedida;
   * reações intermediárias continuam permitindo o fallback seguro do H1.
   */
  private async handleGovernedFailure(
    task: TaskSnapshot,
    executionId: string,
    attempt: number,
    errorMessage: string,
  ): Promise<boolean> {
    if (!this.governedFailureHandler) return false

    const context = {
      taskId: task.taskId,
      subtaskId: null,
      executionId,
      generation: attempt,
      agentId: task.agentId,
      repoPath: task.repoPath,
      metadata: { analysisAttempt: attempt, taskType: task.taskType },
    }
    const error: ErrorInput = {
      code: 'ANALYSIS_FAILED',
      message: errorMessage,
    }

    try {
      const result = await this.governedFailureHandler.handleFailure('analysis_terminal', context, error)
      return Boolean(result.governed && result.action?.success && result.classification?.action.isTerminal)
    } catch (handlerError) {
      console.warn('[TaskCoordinator] falha no roteamento governado da análise:', handlerError instanceof Error ? handlerError.message : String(handlerError))
      return false
    }
  }

  private armAnalysisLeaseHeartbeat(executionId: string): NodeJS.Timeout {
    const intervalMs = Math.max(1_000, Math.min(30_000, Math.floor(this.analysisLeaseTtlMs / 3)))
    const heartbeat = setInterval(() => {
      void this.analysisLease?.heartbeatAnalysisLease(executionId, this.analysisLeaseTtlMs).catch(error => {
        // O lease expira sozinho caso o banco continue indisponível; não há
        // rejeição não tratada e o reconciliador decide somente após expirar.
        console.warn(`[TaskCoordinator] falha ao renovar lease de análise ${executionId}:`, this.errorMessage(error))
      })
    }, intervalMs)
    heartbeat.unref?.()
    return heartbeat
  }

  private hasAnalysisLease(repository: TaskCoordinatorRepository): repository is TaskCoordinatorRepository & AnalysisExecutionLeaseRepository {
    return typeof (repository as Partial<AnalysisExecutionLeaseRepository>).acquireAnalysisLease === 'function'
      && typeof (repository as Partial<AnalysisExecutionLeaseRepository>).heartbeatAnalysisLease === 'function'
      && typeof (repository as Partial<AnalysisExecutionLeaseRepository>).releaseAnalysisLease === 'function'
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  /**
   * postdeploy-bf66d649 (plano-review-3/2651, subtarefa 2) — replay de um
   * RASCUNHO ÓRFÃO: a retomada chega com o MESMO executionId da análise
   * recuperada (ST1), sem claim ativo (o reconciliador liberou antes de enfileirar)
   * e sem sub-tarefas. Em vez de abrir nova sessão do analista (`runner.start`),
   * revisa-se o plano persistido no draft existente e materializa-se com o
   * parecer resultante — os mesmos ramos `planReviewer.run(...)` +
   * `registerPlanReviewOutcome` + `materializeDraftForExecution(registration)`
   * do caminho pós-persistAnalysis, SEM `persistAnalysis` (a linha já existe:
   * gravá-la de novo criaria segunda linha órfã).
   *
   * Retorna `true` quando o ciclo terminou em estado durável — revisão+materialização
   * concluídas ou pendência registrada para reavaliação posterior. Nunca lança:
   * falhas viram evento durável (`plan_draft_resume_fallback`) e devolvem
   * `false`, deixando a mensagem seguir pelo fluxo histórico completo.
   */
  private async replayOrphanedPlanDraft(args: {
    message: QueueMessage
    task: TaskSnapshot
    executionId: string
    analysisAttempt: number
    operationId?: string | null
    sequenceStart?: number | null
    draft: PendingPlanDraftSnapshot
  }): Promise<boolean> {
    const { message, task, executionId, analysisAttempt } = args
    let sequence = args.sequenceStart ?? 1
    try {
      if (args.operationId != null) {
        const seq = args.sequenceStart ?? 1
        await this.log(args.operationId, seq + 0, 'decision', 'executed', message, {
          reasonCode: 'plan_draft_orphan_replay', result: { executionId },
        }).catch(() => {})
      }
      await this.recordEvent(task.taskId, 'plan_draft_orphan_replay_started', {
        executionId,
        attempt: analysisAttempt,
        note: 'rascunho órfão pendente (veredito/materializado NULL) — revisão direta sem runner.start nem persistAnalysis (plano-review-3/2651)',
      })
      // Espelho do marcador do caminho pós-persistAnalysis: o revisor recebe o
      // plano EXATAMENTE como gravado no rascunho ({subtasks, coverage}).
      const contextoFuncionalidade = await this.readTaskFeatureContext(task.taskId)
      const reviewOutcome = await this.planReviewer!.run({
        projectSlug: task.projectSlug as string,
        agentId: task.agentId,
        taskId: task.taskId,
        executionId,
        markers: {
          tarefaTitulo: task.title ?? undefined,
          tarefaDescricao: task.description ?? undefined,
          planoAnalista: args.draft.plan,
          ...(contextoFuncionalidade ? { contextoFuncionalidade } : {}),
        },
      })
      if (reviewOutcome.status === 'revised') {
        const planRegistration = registerPlanReviewOutcome(
          reviewOutcome as ConsumedPlanReviewOutcome,
          args.draft.plan as Parameters<typeof registerPlanReviewOutcome>[1],
        )
        if (args.operationId != null) {
          await this.log(args.operationId, sequence++, 'primitive', 'succeeded', message, {
            primitiveCode: 'run_plan_review_orphan_replay', result: { executionId, model: reviewOutcome.model ?? null, provider: reviewOutcome.provider ?? null }, reasonCode: 'plan_review_revised',
          }).catch(() => {})
        }
        await this.recordEvent(task.taskId, 'plan_review_completed', {
          executionId, attempt: analysisAttempt,
          status: 'revised', model: reviewOutcome.model ?? null, provider: reviewOutcome.provider ?? null,
          veredito: planRegistration.decisao.veredito,
          sessaoId: reviewOutcome.sessionKey ?? null,
          subtarefasAntes: planRegistration.line.subtarefasAntes,
          subtarefasDepois: planRegistration.line.subtarefasDepois,
          duracaoMs: planRegistration.line.duracaoMs,
          promptExecucaoId: planRegistration.line.promptExecucaoId,
          skipAssinatura: planRegistration.line.skipAssinatura,
          note: 'retomada de rascunho órfão — parecer validado; materializacao condicionada usa o plano revisado (plano-review-3/2651)',
        })
        return await this.materializeOrphanReplay(args, planRegistration)
      }
      // Fail-open por contrato do runner (capacity_wait/technical_failure/
      // invalid_response/configuration): a assinatura durável é registrada e a
      // materialização segue com o plano do analista — exatamente como no ramo
      // pós-persistAnalysis. O draft recebe veredito/materializado_em.
      const planRegistration = registerPlanReviewOutcome(
        reviewOutcome as ConsumedPlanReviewOutcome,
        args.draft.plan as Parameters<typeof registerPlanReviewOutcome>[1],
      )
      if (args.operationId != null) {
        await this.log(args.operationId, sequence++, 'primitive', 'skipped', message, {
          primitiveCode: 'run_plan_review_orphan_replay', result: { executionId, signature: reviewOutcome.signature, reason: reviewOutcome.reason ?? null }, reasonCode: `plan_review_skipped_${reviewOutcome.reason ?? 'unknown'}`,
        }).catch(() => {})
      }
      await this.recordEvent(task.taskId, 'plan_review_skipped', {
        executionId, attempt: analysisAttempt,
        signature: reviewOutcome.signature,
        reason: reviewOutcome.reason ?? null,
        error: reviewOutcome.error ?? null,
        failureSignature: reviewOutcome.failureSignature ?? null,
        veredito: planRegistration.line.veredito,
        sessaoId: reviewOutcome.sessionKey ?? null,
        duracaoMs: planRegistration.line.duracaoMs,
        promptExecucaoId: planRegistration.line.promptExecucaoId,
        note: 'retomada de rascunho órfão — fail-open; materializacao continua com o plano do analista (plano-review-3/2651)',
      })
      return await this.materializeOrphanReplay(args, planRegistration)
    } catch (error) {
      // Falha inesperada no replay NÃO derruba a mensagem nem perde dados:
      // evento durável + devolução ao fluxo histórico completo (runner.start).
      const errorMessage = error instanceof Error ? error.message : String(error)
      console.warn(`[TaskCoordinator] replay de rascunho órfão falhou na tarefa ${task.taskId}:`, errorMessage)
      try {
        await this.recordEvent(task.taskId, 'plan_draft_resume_fallback', {
          executionId, attempt: analysisAttempt, error: errorMessage.slice(0, 500),
          note: 'falha inesperada no replay do rascunho órfão — retomada via análise completa do zero (comportamento histórico)',
        })
      } catch { /* trilha best-effort nunca trava o fallback */ }
      return false
    }
  }

  /** Materialização condicionada do replay de rascunho órfão + desfecho auditado. */
  private async materializeOrphanReplay(
    args: Omit<Parameters<TaskCoordinator['replayOrphanedPlanDraft']>[0], 'draft'>,
    planRegistration: PlanReviewRegistration,
  ): Promise<boolean> {
    let materializationStatus: string | null = null
    try {
      const materialization = await this.repository.materializeDraftForExecution?.(args.task.taskId, args.executionId, planRegistration) ?? null
      materializationStatus = materialization?.status ?? null
    } catch (error) {
      // Rollback total na transação do repositório; a pendência é registrada e
      // a mensagem NÃO se perde — sem runner.start nem segunda linha.
      console.warn(`[TaskCoordinator] materializacao do replay orfao falhou na tarefa ${args.task.taskId}:`, error instanceof Error ? error.message : String(error))
    }
    if (materializationStatus === 'invalid_draft') {
      // Plano gravado corrompido descoberto tarde demais para revisar: evento
      // durável e fluxo histórico completo como rede de segurança.
      await this.recordEvent(args.task.taskId, 'plan_draft_resume_fallback', {
        executionId: args.executionId, attempt: args.analysisAttempt,
        status: 'invalid_draft', note: 'draft órfão com plano ilegível/sem subtasks na materialização — análise completa do zero (comportamento histórico)',
      })
      return false
    }
    if (materializationStatus === 'materialized' || materializationStatus === 'already_materialized') {
      await this.emit('ANALYSIS_COMPLETED', args.message, { executionId: args.executionId, analysisAttempt: args.analysisAttempt })
      await this.recordEvent(args.task.taskId, 'analysis_completed_orphan_replay', {
        executionId: args.executionId, attempt: args.analysisAttempt,
        planMaterializado: true, vereditoPlanoRevisor: planRegistration.line.veredito,
        materializationStatus,
        note: 'rascunho órfão consumido pela retomada — sem runner.start nem segunda linha em task_plan_reviews (plano-review-3/2651)',
      })
      await this.emitTaskReady(args.message, { executionId: args.executionId, analysisAttempt: args.analysisAttempt })
      return true
    }
    // no_draft/no_verdict/unavailable/null ou falha de leitura: o estado não é
    // durável ainda. Registra a pendência e devolve `false` para o fluxo histórico
    // assumir (claim → runner.start), que reaproveita o draft via idempotência.
    await this.recordEvent(args.task.taskId, 'plan_materialization_pending_recovery', {
      executionId: args.executionId,
      status: materializationStatus ?? 'unavailable',
      note: 'replay do rascunho órfão não concluiu a materialização — fluxo completo assume como rede de segurança (plano-review-3/2651)',
    })
    return false
  }

  /** Auditoria best-effort: falha de trilha não derruba o fluxo principal. */
  private async recordEvent(taskId: string, evento: string, payload: Record<string, unknown>): Promise<void> {
    if (!this.taskEvents) return
    try {
      await this.taskEvents.record(taskId, evento, 'motor', payload)
    } catch (error) {
      console.warn(`[TaskCoordinator] falha ao registrar evento ${evento} da tarefa ${taskId}:`, error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * task-p2-1400/2488 — leitura DEFENSIVA do estado do draft de plano para a
   * decisão de pular segunda revisão em replay. Fakes/repositórios sem o
   * método (contrato opcional) e falhas de leitura retornam `null` — nesse
   * caso o coordinator mantém o comportamento pós-2487 (revisa normalmente);
   * a idempotência de linha (UNIQUE + guarda do draft + materializado_em)
   * continua valendo independentemente desta leitura.
   */
  private async readPlanReviewDraftState(taskId: string, executionId: string): Promise<{
    hasDraft: boolean; veredito: string | null; materializadoEm: boolean; consumidoEm: boolean
  } | null> {
    try {
      return (await this.repository.getPlanReviewDraftState?.(taskId, executionId)) ?? null
    } catch (error) {
      console.warn(`[TaskCoordinator] falha ao ler estado do draft de plano da tarefa ${taskId}:`, error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /**
   * task-p2-1403/2517 — leitura DEFENSIVA da flag `plan_review_enabled` do projeto
   * (UMA vez por análise). Repositório sem o método (fakes legados) e falhas de
   * leitura retornam `undefined` — nesse caso o coordinator mantém o fluxo vigente
   * da feat (mesma filosofia de readPlanReviewDraftState). `null` do repositório
   * (projeto sem linha de config) é tratado como DESLIGADO (default 0 da 0161).
   */
  private async readPlanReviewFlag(projectSlug: string): Promise<boolean | null | undefined> {
    if (typeof this.repository.getPlanReviewEnabled !== 'function') return undefined
    try {
      return await this.repository.getPlanReviewEnabled(projectSlug)
    } catch (error) {
      console.warn(`[TaskCoordinator] falha ao ler plan_review_enabled do projeto ${projectSlug}:`, error instanceof Error ? error.message : String(error))
      return undefined
    }
  }

  /**
   * Leitura defensiva do contexto funcional da tarefa para o marcador
   * `{contexto_funcionalidade}` da revisão de plano. Repositório sem o método
   * (fakes legados), ausência de vínculo ou falha de leitura retornam `null`
   * para omitir o campo e manter `[SEM_VALOR:contexto_funcionalidade]`.
   */
  private async readTaskFeatureContext(taskId: string): Promise<string | null> {
    if (typeof this.repository.getTaskFeatureContext !== 'function') return null
    try {
      const value = await this.repository.getTaskFeatureContext(taskId)
      const trimmed = typeof value === 'string' ? value.trim() : ''
      return trimmed.length > 0 ? trimmed : null
    } catch (error) {
      console.warn(`[TaskCoordinator] falha ao ler contexto da funcionalidade da tarefa ${taskId}:`, error instanceof Error ? error.message : String(error))
      return null
    }
  }

  private async emitTaskReady(message: QueueMessage, payload: Record<string, unknown>): Promise<void> {
    // A persistência precisa propagar falhas ao QueueConsumer. O MessageBus
    // deliberadamente captura erros de handlers e não pode ser a garantia de durabilidade.
    await this.publishTaskReady?.(message, payload)
    await this.emit('TASK_READY_FOR_PROGRAMMING', message, payload)
  }

  private async log(operationId: string, sequence: number, phase: 'received' | 'decision' | 'action' | 'primitive' | 'completed' | 'failed' | 'rejected', outcome: 'pending' | 'executed' | 'skipped' | 'rejected' | 'succeeded' | 'failed', message: QueueMessage, extra: Omit<Parameters<OperationLogger['append']>[0], 'operationId' | 'sequence' | 'phase' | 'outcome' | 'messageId' | 'messageType' | 'correlationId' | 'causationId' | 'taskId'> = {}): Promise<void> {
    if (!this.operationLogger) return
    await this.operationLogger.append({ operationId, sequence, phase, outcome, messageId: message.messageId, messageType: message.type, correlationId: message.correlationId, causationId: message.causationId, taskId: message.taskId, ...extra })
  }

  /**
   * Rejeição explícita de `TASK_RESUME_REQUESTED` em tarefa terminal
   * (task-p2-1047, subtarefa 3 — caso real task-p6-1029: completed + 0
   * subtarefas = `closed`). Grava o fato auditável (`resume_rejected_terminal`
   * em `tarefa_eventos`) e delega ao notificador a mensagem legível no chat da
   * tarefa. Melhor-esforço: falha de auditoria não derruba o fluxo do comando
   * (o `TASK_IGNORED` e o log de operação já carregam a rejeição).
   */
  private async announceTerminalResumeRejection(task: TaskSnapshot, reasonCode: string): Promise<void> {
    const terminalStatus = ['completed', 'cancelled', 'failed'].includes(task.status) ? task.status : 'terminal'
    const { derivedStatus, reason } = deriveResumeRejection(terminalStatus, task.subtaskCount)
    await this.recordEvent(task.taskId, 'resume_rejected_terminal', {
      reasonCode,
      terminalStatus,
      subtaskCount: task.subtaskCount,
      derivedStatus,
      reason,
    })
    try {
      await this.resumeRejectionNotifier?.notifyResumeRejected(task.taskId, terminalStatus, task.subtaskCount)
    } catch (error) {
      console.warn(
        `[TaskCoordinator] falha ao notificar rejeição de resume da tarefa ${task.taskId}:`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private getIgnoredReason(task: TaskSnapshot): string | null {
    if (task.paused || task.status === 'paused') return 'paused'
    if (task.terminal || ['cancelled', 'completed', 'failed'].includes(task.status)) return 'terminal'
    if (task.status === 'blocked') return 'blocked'
    return null
  }

  /**
   * Verifica se a dependência entre tarefas (depends_on_task_id) está satisfeita.
   *
   * Regras (tarefa 1121 — a análise de dependentes inicia na CONCLUSÃO da
   * dependência, sem esperar o deploy):
   * - dependsOnTaskId NULL → satisfeita (sem dependência)
   * - dependência do tipo conhecido ('desenvolvimento'|'verificacao'|'automacao')
   *   → exige apenas terminal_status='completed' (deploy pendente/em andamento
   *   ou falho NÃO bloqueia mais)
   * - dependência não encontrada (dependencyTaskType null) ou de tipo
   *   desconhecido → não satisfeita
   */
  private checkDependenciesSatisfied(task: TaskSnapshot): {
    satisfied: boolean
    blocking: TaskDependencySnapshot[]
  } {
    const dependencies = task.dependencies?.length
      ? task.dependencies
      : task.dependsOnTaskId
        ? [{ taskId: task.dependsOnTaskId, taskType: task.dependencyTaskType ?? null, terminalStatus: task.dependencyTerminalStatus ?? null, deployStatus: task.dependencyDeployStatus ?? null }]
        : []
    const blocking = dependencies.filter(dependency => {
      if (!dependency.taskType || dependency.terminalStatus !== 'completed') return true
      if (dependency.taskType === 'desenvolvimento' || dependency.taskType === 'verificacao' || dependency.taskType === 'automacao') return false
      return true
    })
    return { satisfied: blocking.length === 0, blocking }
  }

  /**
   * O broker pode devolver a contagem do requeue no payload. Quando presente,
   * ela acompanha o registro de capacity-wait; ausência não impede o requeue.
   */
  private readCapacityDeferCount(message: QueueMessage): number | undefined {
    const value = message.payload.deferCount ?? message.payload.defer_count
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }

  private async emit(eventName: string, source: QueueMessage, payload: Record<string, unknown>): Promise<void> {
    await this.bus.emit(eventName, {
      taskId: source.taskId,
      executionId: payload.executionId as string ?? source.executionId,
      correlationId: source.correlationId ?? source.messageId,
      payload: {
        ...payload,
        sourceMessageId: source.messageId,
        sourceType: source.type,
      },
    })
  }
}
