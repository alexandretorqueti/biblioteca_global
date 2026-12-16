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
  } as TaskLike
}
