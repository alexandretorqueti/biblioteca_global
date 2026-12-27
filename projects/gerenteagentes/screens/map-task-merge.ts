/**
 * Helpers puros de identidade/merge de tarefas do canal realtime "map"
 * (tarefa task-p2-1298, subtarefa 1 — bugs B1/B3/B4 do processo websocket).
 *
 * Regra central (B1): o WebSocket é roteado pelo tenant da Biblioteca
 * (`message.snapshot.projectId` / `event.projectId` = projeto do tenant,
 * ex.: 640). O `projetoId` de cada tarefa NO mapa é sempre o projeto
 * gerenciado (`tarefas.projeto_id`), transportado em `managedProjectId`:
 *
 * - `map_snapshot` → `taskSummarySchema.managedProjectId` (contrato §4.1);
 * - `task.created` → `payload.managedProjectId` (o emisor já inclui —
 *   `realtimeEventOutbox`/boundary gravam `managedProjectId` no payload).
 *
 * NUNCA usar `event.projectId`/`snapshot.projectId` (tenant) como
 * `projetoId` da tarefa: isso corrompia o nome do projeto (projects.find),
 * o filtro por projeto e a query de dependências (tarefas-com-status).
 *
 * Regra de merge (B4): o snapshot não carrega todos os campos locais
 * (descricao, subtaskCount, capacityWait...). Campos ausentes do snapshot
 * NUNCA espalham `undefined` por cima do valor anterior — a mesclagem é
 * campo a campo.
 */
import type { AgentMapSnapshot, TaskEventEnvelope } from '@biblioteca-global/shared'

export interface TaskLike {
  id: number
  titulo: string
  descricao?: string | null
  tipo?: string | null
  status: string
  projetoId: number
  dependsOnTaskId?: number | null
  dependsOnTaskIds?: number[]
  createdAt?: string
  updatedAt?: string
  externalId?: string | null
  subtaskCount?: number
  recoveryEligibility?: unknown
  capacityWait?: unknown
  funcionalidadeId?: number | null
  /**
   * Propriedades persistidas da tarefa que antes não apareciam em lugar nenhum
   * (task-p2-1371, subtarefa 2). `pausada` é derivada de `pausedAt != null` —
   * mesma fonte da listagem/detalhe no backend (`camposTarefaVisiveis`).
   */
  pausada?: boolean | null
  pausedAt?: string | null
  autoStart?: boolean | null
  urgente?: boolean | null
  maxRework?: number | null
  hardTimeoutMs?: number | null
  bootRetryCount?: number | null
}

/** Recorte de TaskLike com as propriedades visíveis normalizadas (task-p2-1371/2). */
export interface VisibleTaskFacts {
  pausada?: boolean | null
  pausedAt?: string | null
  autoStart?: boolean | null
  urgente?: boolean | null
  maxRework?: number | null
  hardTimeoutMs?: number | null
  externalId?: string | null
  funcionalidadeId?: number | null
  tipo?: string | null
  bootRetryCount?: number | null
}

const hasKey = (payload: Record<string, unknown>, ...keys: string[]): boolean =>
  keys.some((key) => Object.prototype.hasOwnProperty.call(payload, key))

const num = (value: unknown): number | null => {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Extrai do payload realtime as propriedades visíveis presentes (task-p2-1371/2).
 * Aceita camelCase (contratos novos da API) e snake_case (linhas cruas do motor).
 * Retorna APENAS as chaves presentes no payload — chave ausente significa
 * "não sei", nunca "limpar": o chamador preserva o valor anterior (R4, mesmo
 * princípio do merge campo a campo do snapshot — B4).
 *
 * `pausada`: booleano explícito vence; na ausência, é derivada de
 * `pausedAt`/`paused_at` (`null` explícito → `false`, pois a chave estava no
 * payload e o fato persistido é "sem pausa").
 */
export function pickVisibleTaskFacts(
  payload: Record<string, unknown>,
): Partial<VisibleTaskFacts> {
  const facts: Partial<VisibleTaskFacts> = {}
  if (typeof payload.tipo === 'string' || typeof payload.taskType === 'string') {
    facts.tipo = String(payload.tipo ?? payload.taskType ?? '')
  }
  if (hasKey(payload, 'externalId', 'external_id')) {
    const raw = payload.externalId ?? payload.external_id
    facts.externalId = raw == null || String(raw).trim() === '' ? null : String(raw)
  }
  if (hasKey(payload, 'funcionalidadeId', 'funcionalidade_id')) {
    facts.funcionalidadeId = num(payload.funcionalidadeId ?? payload.funcionalidade_id)
  }
  if (hasKey(payload, 'autoStart', 'auto_start')) {
    facts.autoStart = Boolean(payload.autoStart ?? payload.auto_start)
  }
  if (hasKey(payload, 'urgente')) facts.urgente = Boolean(payload.urgente)
  if (hasKey(payload, 'maxRework', 'max_rework')) facts.maxRework = num(payload.maxRework ?? payload.max_rework)
  if (hasKey(payload, 'hardTimeoutMs', 'hard_timeout_ms')) facts.hardTimeoutMs = num(payload.hardTimeoutMs ?? payload.hard_timeout_ms)
  if (hasKey(payload, 'bootRetryCount', 'boot_retry_count')) facts.bootRetryCount = num(payload.bootRetryCount ?? payload.boot_retry_count)
  if (hasKey(payload, 'pausedAt', 'paused_at')) {
    const raw = (payload.pausedAt ?? payload.paused_at) as string | Date | null | undefined
    const normalized = raw == null || String(raw).trim() === '' ? null : raw instanceof Date ? raw.toISOString() : String(raw)
    facts.pausedAt = normalized
    if (typeof payload.pausada !== 'boolean') facts.pausada = normalized != null
  }
  if (typeof payload.pausada === 'boolean') facts.pausada = payload.pausada
  return facts
}

/**
 * Aplica as propriedades visíveis de um payload sobre um alvo (lista ou detalhe)
 * sem descartar nada que o payload não afirma (R4: estado otimista local
 * sobrevive a eventos que não trazem o campo).
 *
 * Derivação de status: `task.status.changed` com `status === 'paused'` prova a
 * pausa (a projeção do backend só produz 'paused' com `paused_at` preenchido),
 * então `pausada=true` e `pausedAt` (fallback: instante do evento) são marcados
 * mesmo quando o payload não carrega o campo. O caminho inverso NÃO é
 * inferido: sair de 'paused' não garante que `paused_at` foi limpo
 * (resourceWait pode ter movido o status), então só um campo explícito limpa.
 */
export function applyVisibleTaskFacts<T extends VisibleTaskFacts & { status: string }>(
  target: T,
  payload: Record<string, unknown>,
  occurredAt?: string,
): T {
  const facts = pickVisibleTaskFacts(payload)
  const next = { ...target, ...facts } as T
  const status = typeof payload.status === 'string' && payload.status.trim() ? payload.status.trim() : target.status
  if (status === 'paused') {
    if (facts.pausada === undefined) next.pausada = true
    if (next.pausedAt == null && occurredAt) next.pausedAt = occurredAt
  }
  return next
}

type SnapshotTaskItem = AgentMapSnapshot['tasks'][number]
type TaskSummary = NonNullable<SnapshotTaskItem>

/**
 * Converte um item do `map_snapshot` para o formato local `Task` preservando
 * campo a campo o anterior quando o snapshot não o traz.
 *
 * `projetoId` = `managedProjectId` do snapshot; na ausência (servidor antigo
 * ou tarefa nova sem registro), mantém o projeto anterior da tarefa e só
 * então recorre ao escopo do canal (`fallbackProjectId` — tenant, usado apenas
 * como último recurso, nunca como primeira escolha).
 */
export function mergeSnapshotTaskIntoTask(
  previous: TaskLike | undefined,
  item: TaskSummary,
  fallbackProjectId: number,
): TaskLike {
  const managedProjectId = typeof item.managedProjectId === 'number' && Number.isSafeInteger(item.managedProjectId) && item.managedProjectId > 0
    ? item.managedProjectId
    : previous?.projetoId ?? fallbackProjectId
  return {
    ...previous,
    id: item.taskId,
    titulo: item.title ?? previous?.titulo ?? `Tarefa ${item.taskId}`,
    status: item.status ?? previous?.status ?? 'planned',
    projetoId: managedProjectId,
    updatedAt: item.updatedAt ?? previous?.updatedAt,
    // O snapshot não carrega a descrição; ela vem da carga REST.
    descricao: previous?.descricao ?? null,
    // Campos que o snapshot não traz nunca apagam o valor anterior.
    ...(item.counters?.total !== undefined ? { subtaskCount: item.counters.total } : previous?.subtaskCount !== undefined ? { subtaskCount: previous.subtaskCount } : {}),
    ...(item.capacityWait !== undefined ? { capacityWait: item.capacityWait } : previous?.capacityWait !== undefined ? { capacityWait: previous.capacityWait } : {}),
    ...(previous?.tipo !== undefined ? { tipo: previous.tipo } : {}),
    ...(previous?.dependsOnTaskId !== undefined ? { dependsOnTaskId: previous.dependsOnTaskId } : {}),
    ...(previous?.dependsOnTaskIds !== undefined ? { dependsOnTaskIds: previous.dependsOnTaskIds } : {}),
    ...(previous?.createdAt !== undefined ? { createdAt: previous.createdAt } : {}),
    ...(previous?.externalId !== undefined ? { externalId: previous.externalId } : {}),
    ...(previous?.recoveryEligibility !== undefined ? { recoveryEligibility: previous.recoveryEligibility } : {}),
    ...(previous?.funcionalidadeId !== undefined ? { funcionalidadeId: previous.funcionalidadeId } : {}),
    // Propriedades visíveis (task-p2-1371/2): o snapshot não as carrega — o
    // valor anterior (REST ou otimista) é sempre preservado, incluindo
    // `false`/`null` legítimos (daí a comparação com undefined).
    ...(previous?.pausada !== undefined ? { pausada: previous.pausada } : {}),
    ...(previous?.pausedAt !== undefined ? { pausedAt: previous.pausedAt } : {}),
    ...(previous?.autoStart !== undefined ? { autoStart: previous.autoStart } : {}),
    ...(previous?.urgente !== undefined ? { urgente: previous.urgente } : {}),
    ...(previous?.maxRework !== undefined ? { maxRework: previous.maxRework } : {}),
    ...(previous?.hardTimeoutMs !== undefined ? { hardTimeoutMs: previous.hardTimeoutMs } : {}),
    ...(previous?.bootRetryCount !== undefined ? { bootRetryCount: previous.bootRetryCount } : {}),
  } as TaskLike
}

/**
 * Converte um evento `task.created` para o formato local `Task`.
 *
 * `projetoId` = `payload.managedProjectId` (o emisor do contrato inclui o
 * projeto gerenciado no payload); na ausência, mantém o projeto da tarefa
 * existente no mapa e só então recorre ao escopo do canal. `event.projectId`
 * (tenant) NUNCA é usado como identidade de projeto da tarefa (B1).
 */
export function taskFromCreatedEvent(
  event: TaskEventEnvelope,
  existing: TaskLike | undefined,
  fallbackProjectId: number,
): TaskLike {
  const payload = (event.payload ?? {}) as Record<string, unknown>
  const rawManaged = payload.managedProjectId
  const managedProjectId = typeof rawManaged === 'number' && Number.isSafeInteger(rawManaged) && rawManaged > 0
    ? rawManaged
    : typeof rawManaged === 'string' && rawManaged.trim() !== '' && Number.isSafeInteger(Number(rawManaged)) && Number(rawManaged) > 0
      ? Number(rawManaged)
      : existing?.projetoId ?? fallbackProjectId
  const occurredAt = event.occurredAt
  return {
    ...existing,
    id: event.taskId,
    titulo: payload.titulo != null || payload.title != null
      ? String(payload.titulo ?? payload.title)
      : existing?.titulo ?? `Tarefa ${event.taskId}`,
    descricao: payload.descricao != null ? String(payload.descricao) : existing?.descricao ?? null,
    tipo: payload.tipo != null || payload.taskType != null ? String(payload.tipo ?? payload.taskType ?? '') : existing?.tipo ?? null,
    status: typeof payload.status === 'string' && payload.status.trim() ? payload.status : existing?.status ?? 'draft',
    projetoId: managedProjectId,
    updatedAt: occurredAt,
    createdAt: existing?.createdAt ?? occurredAt,
    // Propriedades visíveis vindas no payload do `task.created` (o emissor do
    // motor pode incluí-las); ausentes, preservam o que já era conhecido.
    ...pickVisibleTaskFacts(payload),
  } as TaskLike
}
