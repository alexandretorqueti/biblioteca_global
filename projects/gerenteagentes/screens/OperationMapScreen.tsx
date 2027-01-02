/**
 * Mapa de agentes — visualização alternativa do acompanhamento operacional.
 *
 * Esta tela compartilha os endpoints e o modelo de status com o acompanhamento
 * legado. O mapa é apenas outra representação: nenhuma ação de negócio mora
 * em TaskFlowMap.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogContent, DialogTitle,
  Checkbox, FormControlLabel, Divider, Drawer, IconButton, Paper, Stack, Tab, Table, TableBody, TableCell,
  TableHead, TableRow, Tabs, TextField, Tooltip, Typography,
  LinearProgress, useMediaQuery,
} from "@mui/material"
import { useTheme } from "@mui/material/styles"
import {
  AddTaskRounded, CloseRounded, CodeRounded, DashboardRounded, DeleteRounded, EditRounded, ExpandMoreRounded, ExpandLessRounded, HourglassBottomRounded,
  LockOpenRounded, PauseRounded, PlayArrowRounded, PsychologyRounded, ReplayRounded,
  SendRounded, UndoRounded, VisibilityRounded,
} from "@mui/icons-material"
import { DynamicForm } from "@biblioteca-global/ui"
import type { DynamicField, DynamicFormValues } from "@biblioteca-global/ui"
import { RealtimeClient } from "@biblioteca-global/api-client"
import { normalizeChatContent } from "@biblioteca-global/shared"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { resolveApiBaseUrl, resolveRealtimeUrl } from "../../../apps/web/src/api/client"
import TarefaForm, { type TarefaFormFuncionalidade, type TarefaFormValues } from "./TarefaForm"
import OperationMapCanvas from "./OperationMapCanvas"
import { capacityWaitMessage, capacityWaitSeverity, isOwnerlessRunning, ownerlessReason, recoveryEligibilityLabel, RecoveryEligibilityTooltipContent, type CapacityWaitProjection, type FiltrosMapa, type FlowTask, type MotorActivity, type RecoveryEligibility } from "./TaskFlowMap"
import type { TipoFuncionalidadeResumo } from "./taskFlowHelpers"
import AgentStatusStrip, { type AgentStatusStripProps, type PostDeployStatusInfo } from "./AgentStatusStrip"
import CockpitTelemetryBar from "./CockpitTelemetryBar"
import { SUBTASK_STATUS_OPTIONS, TASK_STATUS_EXECUTING, TASK_STATUS_FINAIS, TASK_STATUS_PAUSABLE, TASK_STATUS_STARTABLE, taskStatusColor, taskStatusLabel } from "../src/shared/task-statuses"
import { montarOpcoesDependencia } from "../src/shared/tarefa-dependencia-opcoes"
import { DEFAULT_TIMEZONE, formatarDataHora, resolveTimezone } from "../src/shared/timezone"
import TaskCodeViewer from "./TaskCodeViewer"
import { useDetailPanelResize } from "./DetailPanelResize"
import { COCKPIT_SPLIT_PANEL, COCKPIT_SURFACE, COCKPIT_TASK_DETAIL } from "./operation-map-tokens"
import OperationalFeedPanel from "./OperationalFeedPanel"
import FuncionalidadesPanel from "./FuncionalidadesPanel"
import { feedItemFromEnvelope, mergeFeedItem, normalizeFeedSnapshot, resolveFeedItemProjectId } from "./operational-feed-adapter"
import { mergeSnapshotTaskIntoTask, taskFromCreatedEvent, applyVisibleTaskFacts, pickVisibleTaskFacts } from "./map-task-merge"
import { REVIEW_PENALIDADES, type CalibracaoRevisaoItem, type CalibracaoRevisaoPenalidade, type DistribuicaoRodadasItem } from "../api/calibracao-revisao"
import { CALIBRACAO_PLANO_TIPOS_MUDANCA, type CalibracaoRevisaoPlanoResposta, type TaskPlanReviewResumoDetalhe } from "../api/calibracao-revisao-plano"
import { formatarPercent } from "../api/calibracao-modelos"

export const componentId = "gerenteagentes-operation-map"

/**
 * Normaliza o bloco ADITIVO `postDeploy` (task-p2-1397/2491) que chega pelo
 * GET /motor-activity e pelo payload realtime motor.activity.updated. Só
 * aceita os três estados conhecidos; qualquer outra forma vira null e o card
 * degrada para 'sem tarefas pendentes' (payload antigo ou dado inválido não
 * inventam estado). Campos opcionais são preservados quando presentes.
 */
function normalizePostDeployPayload(value: unknown): PostDeployStatusInfo | null {
  if (!value || typeof value !== "object") return null
  const raw = value as Record<string, unknown>
  if (raw.state !== "working" && raw.state !== "waiting_motor" && raw.state !== "idle") return null
  const texto = (v: unknown): string | null => (typeof v === "string" ? v : null)
  return {
    state: raw.state,
    taskId: texto(raw.taskId),
    batchId: texto(raw.batchId),
    titulo: texto(raw.titulo),
  }
}

/**
 * Formata médias numéricas do painel de calibração (score, rodadas/tarefa).
 * `null`/não-finito vira "—" — mesma convenção visual de `formatarPercent`
 * (biblioteca/MUI, sem componente próprio).
 */
function formatarMediaNumerica(valor: number | null | undefined, digito = 1): string {
  return valor === null || valor === undefined || !Number.isFinite(valor) ? "—" : valor.toFixed(digito)
}

/** Célula de penalidade: ocorrências observadas e o rebaixamento derivado (tabela V6). */
function formatarPenalidadeRevisao(p: CalibracaoRevisaoPenalidade): string {
  return p.ocorrencias === 0 ? "—" : `${p.ocorrencias}× → −${p.pontos}`
}

// ---------------------------------------------------------------------------
// Revisão de plano no detalhe da tarefa (funcionalidade 9 — task-p2-1402,
// subtarefa 5): badge + tooltip nos DOIS cabeçalhos do painel split/Drawer.
// O resumo vem de `detail.task.planReview` (motor-detail) ou é atualizado ao
// vivo pelo evento history.entry.created (`plan_review_applied`/
// `plan_review_skipped`) no canal task existente — nenhum canal novo.
// ---------------------------------------------------------------------------

const PLAN_REVIEW_VEREDITOS = new Set(["identico", "alterado", "skip", "rejeitado"])
const LABEL_TIPO_MUDANCA_PLANO: Record<string, string> = { fusao: "fusão", divisao: "divisão", adicao: "adição", remocao: "remoção", ajuste_escopo_criterio: "ajuste de escopo/critério" }

function lerNumeroPlanoReview(valor: unknown): number | null {
  if (valor == null || valor === "") return null
  const n = Number(valor)
  return Number.isFinite(n) ? n : null
}

/** Normaliza o payload bruto (evento realtime ou linha do motor-detail) em um resumo estável; veredito desconhecido → null. */
function normalizarPlanReviewPayload(raw: unknown): TaskPlanReviewResumoDetalhe | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const vereditoRaw = String(r.veredito ?? "").trim().toLowerCase()
  if (!PLAN_REVIEW_VEREDITOS.has(vereditoRaw)) return null
  const textoOpt = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null)
  const duracaoMs = lerNumeroPlanoReview(r.duracaoMs)
  // changeTypes pode chegar como objeto {fusao:1,...} OU como contagem agregada
  // do evento (`{ fusao, divisao, ... }`) — ambos viram contagens por tipo.
  let changeTypesSummary: Record<string, number> | undefined
  const ctBruto = r.changeTypesSummary ?? r.changeTypes
  if (ctBruto != null && typeof ctBruto === "object") {
    const resumo: Record<string, number> = {}
    for (const [chave, valor] of Object.entries(ctBruto as Record<string, unknown>)) {
      const n = lerNumeroPlanoReview(valor)
      if (n != null) resumo[chave] = Math.max(0, Math.floor(n))
    }
    if (Object.values(resumo).some(v => v > 0)) changeTypesSummary = resumo
  }
  return {
    veredito: vereditoRaw,
    modelo: textoOpt(r.modelo),
    provider: textoOpt(r.provider),
    sessaoId: textoOpt(r.sessaoId),
    skipAssinatura: textoOpt(r.skipAssinatura),
    justificativas: textoOpt(r.justificativas),
    motivoRejeicao: textoOpt((r.motivoRejeicao ?? r.reason)),
    duracaoMs: duracaoMs != null ? Math.round(duracaoMs) : null,
    subtarefasAntes: lerNumeroPlanoReview(r.subtarefasAntes) ?? 0,
    subtarefasDepois: lerNumeroPlanoReview(r.subtarefasDepois) ?? 0,
    ...(changeTypesSummary ? { changeTypesSummary } : {}),
  }
}

/** Duração em ms → "Xmin YYs"/"Ys"; null/negativo → "—" (mesma disciplina visual do formatDuration da tela, que recebe segundos). */
function formatarDuracaoMsPlanReview(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—"
  const totalSegundos = Math.max(0, Math.round(ms / 1000))
  if (totalSegundos >= 60) return `${Math.floor(totalSegundos / 60)}min ${String(totalSegundos % 60).padStart(2, "0")}s`
  return `${totalSegundos}s`
}

interface PlanReviewChipProps { planReview?: TaskPlanReviewResumoDetalhe | null; taskId: number }

/** Chip + tooltip da revisão de plano no cabeçalho do detalhe (compartilhado pelos dois headers — evita divergência entre painel split e Drawer). Retorna null quando não há resumo válido. */
function renderPlanReviewChip({ planReview, taskId }: PlanReviewChipProps): React.ReactNode {
  if (!planReview || typeof planReview !== "object") return null
  const veredito = String(planReview.veredito ?? "").trim().toLowerCase()
  const antes = lerNumeroPlanoReview(planReview.subtarefasAntes)
  const depois = lerNumeroPlanoReview(planReview.subtarefasDepois)
  const duracao = formatarDuracaoMsPlanReview(typeof planReview.duracaoMs === "number" ? planReview.duracaoMs : null)
  const linhasTooltip: string[] = []
  let chip: React.ReactElement
  if (veredito === "alterado") {
    chip = <Chip size="small" color="info" variant="outlined" label={`Plano revisado (${antes}→${depois})`} data-testid={`task-detail-plan-review-${taskId}`} />
    if (typeof planReview.modelo === "string" && planReview.modelo.trim()) linhasTooltip.push(`Modelo: ${planReview.modelo}`)
    if (duracao != null) linhasTooltip.push(`Duração da revisão: ${duracao}`)
    if (typeof planReview.justificativas === "string" && planReview.justificativas.trim()) linhasTooltip.push(`Justificativa do revisor: ${planReview.justificativas.trim()}`)
  } else if (veredito === "skip" || veredito === "rejeitado") {
    chip = <Chip size="small" color="warning" variant="outlined" label={veredito === "rejeitado" ? "Revisão de plano rejeitada" : "Revisão de plano pulada"} data-testid={`task-detail-plan-review-${taskId}`} />
    const assinatura = typeof planReview.skipAssinatura === "string" ? planReview.skipAssinatura.trim() : ""
    const motivo = typeof planReview.motivoRejeicao === "string" ? planReview.motivoRejeicao.trim() : ""
    if (assinatura) linhasTooltip.push(veredito === "rejeitado" ? `Motivo: ${motivo || assinatura}` : `Assinatura: ${assinatura}${motivo && !assinatura.includes(motivo) ? ` · Motivo: ${motivo}` : ""}`)
    else if (motivo) linhasTooltip.push(`Motivo: ${motivo}`)
  } else if (veredito === "identico") {
    chip = <Chip size="small" variant="outlined" label={`Plano revisado (${antes}→${depois})`} data-testid={`task-detail-plan-review-${taskId}`} />
    linhasTooltip.push("Plano idêntico ao do analista.")
    if (typeof planReview.modelo === "string" && planReview.modelo.trim()) linhasTooltip.push(`Modelo: ${planReview.modelo}`)
    if (duracao != null) linhasTooltip.push(`Duração da revisão: ${duracao}`)
  } else {
    return null
  }
  const tooltipTitle = linhasTooltip.length > 0
    ? <Stack spacing={.25} sx={{ p: .5, maxWidth: 360 }}>{linhasTooltip.map((linha, i) => <Typography key={i} variant="caption">{linha}</Typography>)}</Stack>
    : undefined
  return tooltipTitle != null
    ? <Tooltip arrow placement="top" title={tooltipTitle}>{chip}</Tooltip>
    : chip
}

/** Períodos do seletor do bloco de calibração da revisão de plano (`null` = todo o histórico). */
const PERIODOS_CALIBRACAO_PLANO: Array<{ dias: number | null; rotulo: string }> = [
  { dias: 7, rotulo: "7d" },
  { dias: 30, rotulo: "30d" },
  { dias: 90, rotulo: "90d" },
  { dias: null, rotulo: "Tudo" },
]

interface Task { id: number; titulo: string; descricao?: string | null; tipo?: string | null; status: string; projetoId: number; /** Projeto de origem materializado por plano macro/setup (subtarefa 3; vem de tarefas-com-status/motor-detail). */ origemProjetoId?: number | null; origemProjetoSlug?: string | null; origemProjetoNome?: string | null; origemDivergente?: boolean | null; dependsOnTaskId?: number | null; dependsOnTaskIds?: number[]; createdAt?: string; updatedAt?: string; /** Vem no payload de tarefas-com-status; exposto para o campo "Depende das tarefas" do TarefaForm (task-p2-1265). */ externalId?: string | null; subtaskCount?: number; recoveryEligibility?: RecoveryEligibility | null; capacityWait?: CapacityWaitProjection | null; /** Honestidade da execução ('ownerless' = running sem dono); vem de tarefas-com-status (ST3 pós-deploy). */ runningHonesty?: { state: "running" | "ownerless" | "queue_wait"; reason: string | null; subtaskId?: number } | null; funcionalidadeId?: number | null; /** Propriedades persistidas antes invisíveis (task-p2-1371/2): pausa/auto-start/urgente/limites/boot. `pausada` é derivada de `pausedAt != null` (mesma fonte do backend). */ pausada?: boolean | null; pausedAt?: string | null; autoStart?: boolean | null; urgente?: boolean | null; maxRework?: number | null; hardTimeoutMs?: number | null; bootRetryCount?: number | null }
interface DbSubtask { id: number; seq: number; titulo: string; descricao?: string | null; scope?: string | null; acceptanceCriteria?: unknown; status: string; resultado?: string | null; dependsOnSubtaskId?: number | null; workspaceStatus?: string | null; correctionForSubtaskId?: number | null }
interface MotorSubtask { id?: number; seq: number; title: string; status: string; /**
 * task-p2-1379 subtarefa 2 — marcador aditivo de reviews persistidas na revisão
 * pós-subtarefa (`motor_subtask_reviews`), usado pelo botão "Ver resultado da
 * verificação". Ausente ⇒ sem gate de visibilidade além do status.
 */ reviewCount?: number | null; deliverCount?: number; blockInfo?: { reason?: string; command?: string; exitCode?: number | null } | null; scope?: string | null; acceptanceCriteria?: unknown; resultado?: string | null; dependsOnSubtaskId?: number | null; workspaceStatus?: string | null; correctionForSubtaskId?: number | null; deliveryHistory?: Array<{ id: number; deliverNumber: number; model: string | null; eventType: string; reason: string | null; createdAt: string }>; currentModel?: string | null; modelHistory?: Array<{ id: number; model: string; purpose: string; status: string; openedAt: string; lastActivityAt: string; closedAt: string | null }> | null }
interface Detail { motorId?: string; exists: boolean; message?: string; task?: { status: string; title: string; descricao?: string | null; tipo?: string | null; /** Projeto de origem (motor-detail; subtarefa 3). */ origemProjetoId?: number | null; origemProjetoSlug?: string | null; origemProjetoNome?: string | null; origemDivergente?: boolean | null; dependsOnTaskIds?: number[]; dependencias?: Array<{ id: number; titulo: string; status?: string }> | null; errorMessage?: string; blockInfo?: { kind?: string; excerpt?: string; blockedAt?: string; subtaskId?: number | null } | null; promotionConflictAnalysis?: import('./ConflictViewer').PromotionConflictData | null; recoveryEligibility?: RecoveryEligibility | null; capacityWait?: CapacityWaitProjection | null; /** Propriedades persistidas antes invisíveis (task-p2-1371/2): chegam no `task` de motor-detail e são preservadas nos eventos do canal task. */ externalId?: string | null; funcionalidadeId?: number | null; pausada?: boolean | null; pausedAt?: string | null; autoStart?: boolean | null; urgente?: boolean | null; maxRework?: number | null; hardTimeoutMs?: number | null; bootRetryCount?: number | null; /** Revisão de plano mais recente (funcionalidade 9, task-p2-1402 subtarefa 5): campo aditivo do motor-detail (`planReview`), atualizado ao vivo por history.entry.created plan_review_applied/skipped. Ausente/null ⇒ sem badge. */ planReview?: TaskPlanReviewResumoDetalhe | null }; subtasks?: MotorSubtask[]; currentSubTask?: MotorSubtask | null; events?: Array<{ at: string; type: string; payload?: Record<string, unknown> }> }
/**
 * Linha de GET /gerenteagentes/motor-v3/tarefas/:taskId/solucoes — aplicação de
 * solução do catálogo numa tarefa/subtarefa (task-p2-1180, subtarefa 7).
 * Colunas chegam snake_case direto do SQL; o acessador abaixo aceita camelCase
 * como fallback (mesma defesa da MonitorSolucoesScreen).
 */
interface TaskSolutionApplication {
  id?: number | string
  /**
   * Contagens resolvidas pela classe da solução, EXCLUINDO a ocorrência atual.
   * Campo opcional e aditivo do endpoint `GET motor-v3/tarefas/:taskId/solucoes`
   * (tarefa monitor-solucoes-contagem-reuso-1, subtarefa 4): quando ausente,
   * a tela deriva `resolved_count - used_existing` — ou seja, mantém a semântica
   * DECIDIDA na descrição da tarefa "resoluções anteriores desta classe": o chip
   * de reuso nunca conta a própria resolução em curso. Com as contagens corrigidas
   * pelas subtarefas 1–3 (linha única por classe + incremento no reuso), classes
   * recorrentes passam a exibir valores >1 (ex.: agregado ids 18/21/23/25).
   */
  resolucoes_anteriores?: number | string | null
  task_id?: string | null
  subtask_id?: number | string | null
  used_existing?: boolean | number | string
  applied_at?: string | Date | null
  error_summary?: string | null
  solution_summary?: string | null
  category?: string | null
  agent_name?: string | null
  model?: string | null
  resolved_by_agent?: string | null
  resolved_by_model?: string | null
  resolved_count?: number | string | null
  last_resolved_at?: string | Date | null
}
function solucaoField(row: TaskSolutionApplication, key: keyof TaskSolutionApplication): unknown {
  const camel = String(key).replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase())
  const record = row as Record<string, unknown>
  return record[key] ?? record[camel]
}
function solucaoBoolean(row: TaskSolutionApplication, key: keyof TaskSolutionApplication): boolean {
  const value = solucaoField(row, key)
  return value === true || value === 1 || value === '1'
}
/**
 * Semântica do número exibido pelo chip "já resolvia este problema N vezes"
 * (tarefa monitor-solucoes-contagem-reuso-1, subtarefa 4 — decisão explícita da
 * descrição da tarefa): N são SEMPRE as resoluções ANTERIORES desta classe,
 * EXCLUINDO a ocorrência atual que originou esta aplicação.
 *
 * - Com o campo aditivo `resolucoes_anteriores` (calculado no endpoint), usa-o;
 * - Sem ele (compatibilidade com respostas antigas), deriva de `resolved_count`
 *   descontando a própria resolução quando `used_existing=1`:
 *     · reuso (`used_existing=1`): o catálogo já incrementou a linha na hora do
 *       reuso (subtarefa 2) ⇒ `resolved_count` inclui a ocorrência atual ⇒ desconta;
 *     · descoberta (`used_existing=0`): `resolved_count` conta só resoluções
 *       anteriores da classe ⇒ exibe como veio.
 */
function contarResolucoesAnteriores(row: TaskSolutionApplication): number {
  const explicito = solucaoField(row, "resolucoes_anteriores")
  if (explicito != null && explicito !== "" && Number.isFinite(Number(explicito))) return Math.max(0, Number(explicito))
  const total = Number(solucaoField(row, "resolved_count") ?? 0)
  if (!Number.isFinite(total)) return 0
  // O chip só é exibido para used_existing=true; o desconto protege qualquer outro uso futuro.
  return solucaoBoolean(row, "used_existing") ? Math.max(0, total - 1) : Math.max(0, total)
}
interface MotorOperation { operationId: string; sequence: number; phase: string; outcome: string; messageType: string; commandCode?: string | null; policyCode?: string | null; policyVersion?: number | null; actionCode?: string | null; primitiveCode?: string | null; reasonCode?: string | null; resultJson?: unknown; durationMs?: number | null; createdAt: string }
interface ChatMessage { id: number; tarefaId?: number; role: string; texto: string; createdAt: string; deliveryId?: number | null; deliveryState?: string | null; deliveryError?: string | null }
interface Session { sessionKey: string; model?: string; status?: string; executionOrder?: number; openedAt?: string; closedAt?: string | null; closeReason?: string | null; messages: { items: Array<{ role: string; text: string; sequenceNumber: number }>; nextCursor?: string | null; hasNextPage?: boolean } }
/** Opinião de uma rodada da revisão pós-subtarefa — espelha o contrato do
 * módulo projects/gerenteagentes/api/subtask-verificacao.ts (GET .../verificacao).
 * task-p2-1379 subtarefa 2. Aceita camelCase e snake_case defensivamente.
 * Escopo EXCLUSIVO da revisão pós-subtarefa — nenhum dado de verificação
 * pós-deploy entra aqui. */
interface VerificacaoOpiniao {
  id?: number | string
  round?: number | null
  opinionIndex?: number | null
  model?: string | null
  /** aprovado | reprovado | unavailable (opinião individual). */
  verdict?: string | null
  confidence?: number | null
  summary?: string | null
  reasons?: unknown
  guidance?: string | null
  /** Veredito efetivo da rodada (só na opinião final): aprova|rejeita|indisponível ou os valores brutos do banco. */
  effectiveVerdict?: string | null
  divergent?: boolean | null
  outcome?: string | null
}
function verificacaoField(row: Record<string, unknown>, key: string): unknown {
  // Aceita as duas formas do contrato (snake_case vindo do banco e camelCase):
  // tenta a chave literal e ambas as normalizações.
  const nome = String(key)
  const camel = nome.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase())
  const snake = nome.replace(/[A-Z]/g, char => `_${char.toLowerCase()}`)
  return row[nome] ?? row[camel] ?? row[snake]
}
/** Normaliza `reasons` (JSON array ou texto livre) para exibição em lista. */
function verificacaoReasonList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(item => String(item)).filter(item => item !== "")
  if (typeof value === "string" && value.trim() !== "") { try { const parsed = JSON.parse(value); if (Array.isArray(parsed)) return parsed.map(String) } catch { /* texto livre abaixo */ } return [value] }
  return []
}
/**
 * task-p2-1397 subtarefa 5 — cor de fundo do cockpit quando o MOTOR está
 * pausado (`motorActive=false`). Vermelho escuro chamativo/gritante, mas com
 * contraste WCAG AA ≥4.5:1 para o texto branco do banner (valor em
 * `COCKPIT_SURFACE.motorParadoBackground` — guardado pela guarda de tokens
 * 2391). Exportada para os testes conferirem valor e presença.
 */
export const MOTOR_PARADO_FUNDO = COCKPIT_SURFACE.motorParadoBackground
type VerificacaoTom = "success" | "error" | "warning"
/** Rótulo e cor do veredito efetivo da rodada — aprova/rejeita/indisponível
 * (escopo exige os três estados com cor). Aceita os valores brutos persistidos
 * pelo motor (`aprovado|reprovado|unavailable`) e sinônimos, sem inventar caso:
 * desconhecido cai como neutro/informação. */
function normalizarVereditoEfetivo(valor: unknown): { rotulo: string; tom: VerificacaoTom } {
  const v = String(valor ?? "").trim().toLowerCase()
  if (["aprova", "aprovado", "approved"].includes(v)) return { rotulo: "Aprova", tom: "success" }
  if (["rejeita", "reprovado", "rejected"].includes(v)) return { rotulo: "Rejeita", tom: "error" }
  if (["indisponivel", "indisponível", "unavailable"].includes(v)) return { rotulo: "Indisponível", tom: "warning" }
  return { rotulo: valor == null || valor === "" ? "Sem veredito" : String(valor), tom: "warning" }
}
/** Agrupa opiniões por rodada mantendo a ordem round → opinion_index da API. */
function agruparRodadas(verifitacoes: Array<Record<string, unknown>>): Map<number | string, Array<Record<string, unknown>>> {
  const grupos = new Map<number | string, Array<Record<string, unknown>>>()
  for (const item of verifitacoes) {
    const chave = verificacaoField(item, "round") ?? 0
    const lista = grupos.get(chave)
    if (lista) lista.push(item); else grupos.set(chave, [item])
  }
  return grupos
}
interface SessionsResponse { available: boolean; sessions: Session[] }
interface DeployDiagnostics { canStart: boolean; reasons: string[]; pendingRequests: number }
interface MotorState { active: boolean; monitorActive?: boolean }
interface DurationInterval { inicio: string; fim?: string | null; detalhe?: string | null; phase?: string | null; subtarefa?: string | null; estimado?: boolean; emAndamento?: boolean }
interface DurationSubtask { seq: number; titulo?: string | null; status?: string | null; segundos: number; inicio?: string | null; fim?: string | null; emAndamento?: boolean; estimado?: boolean; modelo?: string | null }
interface DurationActivity { tipo: string; rotulo: string; segundos: number; intervalos?: DurationInterval[]; subtarefas?: DurationSubtask[] }
interface TaskDurations { tarefaId: number; geradoEm: string; atividades: DurationActivity[]; totalSegundos: number }

const EMPTY_FILTERS: FiltrosMapa = { busca: "", status: [], projetoId: "", prioridade: "", origemProjetoId: "" }
const FINAL_STATUSES = TASK_STATUS_FINAIS
const AWAITING_STATUSES = new Set(["awaiting_clarification", "paused"])

/** Status de subtarefa elegível ao botão "Ver resultado da verificação"
 * (revisão pós-subtarefa; task-p2-1379 subtarefa 2). */
const VERIFICACAO_VISIVEL_STATUS = new Set(["completed", "verified"])

/**
 * A projeção de espera de capacidade é escrita pelo motor ANTES de a tarefa
 * entrar em execução e só é limpa no banco quando a vaga é liberada. Uma
 * tarefa com status de execução (running/analyzing) nunca está aguardando
 * capacidade: se um evento não traz `capacityWait` explícito, a projeção local
 * obsoleta é descartada imediatamente (tarefa 1039 — ícone de aguarde que
 * persistia após a tarefa passar para "em execução").
 *
 * Guarda defensiva (tarefa 1059): tarefa em status terminal
 * (completed/deployed/cancelled/failed/closed + legados) também NUNCA exibe
 * espera de capacidade. Flags residuais de capacity_wait_* em
 * task_runtime_facts não podem vazar para o mapa mesmo que algum caminho do
 * motor escape da limpeza na transição terminal.
 */
function nextCapacityWait(projection: CapacityWaitProjection | null | undefined, status: string): CapacityWaitProjection | null {
  if (TASK_STATUS_EXECUTING.has(status)) return null
  if (FINAL_STATUSES.has(status)) return null
  return projection ?? null
}

/**
 * Sanitiza o detalhe da tarefa (tarefa 1059): o motor-detail via REST e o
 * task_snapshot via WebSocket podem trazer `capacityWait` residual para
 * tarefa já terminal. Toda entrada de detail passa por aqui antes do setState.
 */
function sanitizeDetailCapacityWait(detail: Detail): Detail {
  if (!detail?.task) return detail
  return { ...detail, task: { ...detail.task, capacityWait: nextCapacityWait(detail.task.capacityWait, detail.task.status) } }
}

/**
 * Subtask 1774 — pedido "abrir tarefa no mapa" vindo de `bg:navigate` com
 * `detail.tarefaId` (ex.: badge de setup_status blocked na grid de Projetos).
 * O disparo acontece ANTES desta tela montar (o shell troca a rota), então um
 * listener só no componente perderia o pedido: o listener de módulo (executado
 * no import do bundle) guarda o tarefaId pendente e o componente consome a
 * pendência assim que a tarefa chega na lista (guarda pendingTarefaId até a
 * carga). Mesma direção de caminho de NotificacoesSino/MonitorSolucoes.
 */
let pendingTarefaMapaId: number | null = null

function lerTarefaIdDoEvento(event: Event): number | null {
  const detail = (event as CustomEvent<{ path?: string; tarefaId?: string | number }>).detail
  if (detail?.path !== "mapa-agentes") return null
  const raw = detail.tarefaId
  if (raw === undefined || raw === null || String(raw).trim() === "") return null
  const id = Number(raw)
  return Number.isFinite(id) ? id : null
}

if (typeof window !== "undefined") {
  window.addEventListener("bg:navigate", (event) => {
    const id = lerTarefaIdDoEvento(event)
    if (id !== null) pendingTarefaMapaId = id
  })
}

function selectInitialTask(tasks: Task[]): number | "" {
  if (!tasks.length) return ""
  const awaiting = tasks.filter(t => AWAITING_STATUSES.has(t.status)).sort((a, b) => new Date(b.updatedAt ?? b.createdAt ?? 0).getTime() - new Date(a.updatedAt ?? a.createdAt ?? 0).getTime())
  if (awaiting.length) return awaiting[0].id
  const completed = tasks.filter(t => FINAL_STATUSES.has(t.status)).sort((a, b) => { const au = new Date(a.updatedAt ?? 0).getTime(); const bu = new Date(b.updatedAt ?? 0).getTime(); if (au !== bu) return bu - au; return new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime() })
  if (completed.length) return completed[0].id
  return tasks.find(t => !FINAL_STATUSES.has(t.status) && t.status !== "draft")?.id ?? tasks[0]?.id ?? ""
}

/**
 * Normaliza a linha retornada pelo POST /gerenteagentes/tarefas (criarTarefa da
 * API devolve o registro criado, incluindo `id`) para o formato local `Task`.
 * Drizzle entrega chaves camelCase; o fallback snake_case protege contra
 * mudanças de serialização. Tarefa recém-criada nasce com status "draft" —
 * o mesmo valor publicado no evento `task.created` do outbox realtime.
 */
function taskFromCreatedRow(
  row: Record<string, unknown> | null | undefined,
  fallbacks: { titulo: string; projetoId: number; tipo: string },
): Task | null {
  const id = Number(row?.id ?? 0)
  if (!Number.isSafeInteger(id) || id <= 0) return null
  const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)
  const now = new Date().toISOString()
  const createdAt = text(row?.createdAt ?? row?.created_at) ?? now
  const updatedAt = text(row?.updatedAt ?? row?.updated_at) ?? createdAt
  const depends = Number(row?.dependsOnTaskId ?? row?.depends_on_task_id ?? 0)
  const dependsOnTaskIds = Array.isArray(row?.dependsOnTaskIds) ? row.dependsOnTaskIds.map(Number).filter((value) => Number.isSafeInteger(value) && value > 0) : (Number.isSafeInteger(depends) && depends > 0 ? [depends] : [])
  const descricao = row && typeof row.descricao === "string" ? row.descricao : null
  // Propriedades visíveis (task-p2-1371/2): o registro criado pode trazê-las
  // (camelCase do Drizzle ou snake_case cru); o fato de nascença é pausada —
  // `criarTarefa` grava `paused_at` no create — então, sem afirmação explícita
  // da resposta, a bolinha já nasce com a pausa marcada (sem esperar refresh).
  const facts = pickVisibleTaskFacts(row ?? {})
  return {
    id,
    titulo: text(row?.titulo) ?? fallbacks.titulo,
    descricao,
    tipo: text(row?.tipo) ?? fallbacks.tipo,
    status: text(row?.status) ?? "draft",
    projetoId: Number(row?.projetoId ?? row?.projeto_id ?? fallbacks.projetoId),
    dependsOnTaskId: Number.isSafeInteger(depends) && depends > 0 ? depends : null,
    dependsOnTaskIds,
    createdAt,
    updatedAt,
    externalId: text(row?.externalId ?? row?.external_id) ?? null,
    ...facts,
    pausada: facts.pausada ?? true,
    ...(facts.pausedAt === undefined ? { pausedAt: createdAt } : {}),
  }
}

function applyTaskUpdate(task: Task, payload: Record<string, unknown>, occurredAt: string): Task {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(payload, key)
  const dependencyPayload = payload.dependsOnTaskIds ?? payload.depends_on_task_ids
  const dependencies = Array.isArray(dependencyPayload)
    ? dependencyPayload.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    : task.dependsOnTaskIds
  const status = typeof payload.status === "string" && payload.status.trim() ? payload.status : task.status
  return applyVisibleTaskFacts({
    ...task,
    titulo: has("titulo") || has("title") ? String(payload.titulo ?? payload.title ?? "") : task.titulo,
    descricao: has("descricao") || has("description") ? (payload.descricao ?? payload.description) == null ? null : String(payload.descricao ?? payload.description) : task.descricao,
    tipo: has("tipo") || has("taskType") ? String(payload.tipo ?? payload.taskType ?? "") : task.tipo,
    status,
    capacityWait: payload.capacityWait !== undefined ? nextCapacityWait(payload.capacityWait as CapacityWaitProjection | null, status) : nextCapacityWait(task.capacityWait, status),
    dependsOnTaskIds: dependencies,
    dependsOnTaskId: dependencies?.[0] ?? (Array.isArray(dependencyPayload) ? null : task.dependsOnTaskId),
    updatedAt: String(payload.updatedAt ?? occurredAt),
  }, payload, occurredAt)
}

function eventLabel(type: string) { return ({ task_started: "Tarefa iniciada", task_completed: "Tarefa concluída", task_deployada: "Deploy realizado", task_status_changed: "Status alterado", task_blocked_baseline: "Bloqueada na triagem", subtask_started: "Subtarefa iniciada", subtask_delivered: "Subtarefa entregue", subtask_verified: "Subtarefa verificada", model_escalated: "Modelo escalado" } as Record<string, string>)[type] ?? type }

// ── Camada 2c (cockpit-v2-migracao-1, subtarefa 4): sub-abas do cockpit ─────
// As sub-abas execução/logs/chat da tela real seguem o vocabulário visual do
// cockpit mas consomem exclusivamente os canais do V1: chat via
// GET/POST /gerenteagentes/tarefas/:id/chat (lista integral com delivery state
// por mensagem), logs via GET /tarefas/:id/operacoes-motor e histórico via
// events do motor-detail. A fonte mock da antiga maquete foi removida na
// subtarefa 7 do fechamento; nenhum dado estático existe na rota real (guarda
// estática nos testes da subtarefa).
/**
 * Camada 2d (tarefa cockpit-v2-migracao-1): métricas agregadas da barra de
 * telemetria do topo. Derivadas EXCLUSIVAMENTE dos payloads já expostos pela
 * API do motor e carregados por esta tela — `tarefas-com-status` (REST +
 * eventos task.* / map_snapshot) para contadores/capacityWait/
 * recoveryEligibility/subtaskCount, `/motor-state` + `motor.activity.updated`
 * para o estado do Motor e o callback onOpen/onClose/onError do RealtimeClient
 * para a conexão. Nenhum endpoint novo; nada daqui alimenta outra parte da UI.
 */
interface TelemetriaMapa {
  totalTarefas: number
  ativasParalelo: number
  bloqueadas: number
  totalSubtarefas: number
  aguardandoCapacidade: number
  elegiveisRecuperacao: number
  /** Running sem dono (runningHonesty.state='ownerless'): sai das ativas e é sinalizado à parte. */
  ownerless: number
}
function computarTelemetria(tarefasLista: Task[]): TelemetriaMapa {
  let ativasParalelo = 0; let bloqueadas = 0; let totalSubtarefas = 0; let aguardandoCapacidade = 0; let elegiveisRecuperacao = 0; let ownerless = 0
  for (const tarefa of tarefasLista) {
    // Ownerless não conta como IA trabalhando/ativa em paralelo — é sinalizado à parte.
    const semDono = tarefa.runningHonesty?.state === "ownerless"
    if (semDono) ownerless++
    if (!semDono && ["running", "analyzing", "motor_fix"].includes(tarefa.status)) ativasParalelo++
    if (tarefa.status === "blocked") bloqueadas++
    if (typeof tarefa.subtaskCount === "number") totalSubtarefas += tarefa.subtaskCount
    if (tarefa.capacityWait != null) aguardandoCapacidade++
    if ((tarefa.recoveryEligibility as { state?: string } | null)?.state === "eligible") elegiveisRecuperacao++
  }
  return { totalTarefas: tarefasLista.length, ativasParalelo, bloqueadas, totalSubtarefas, aguardandoCapacidade, elegiveisRecuperacao, ownerless }
}

const CHAT_PAGE_SIZE = 30
const CHAT_TOP_TRIGGER_PX = 48
const AGENT_CHAT_ROLES = ["assistant", "agent", "analyst"]
const CHAT_GRADIENT_USER = COCKPIT_TASK_DETAIL.chatGradientUser

/** Ruído operacional: atualizações de atividade/heartbeat sem sinal para leitura humana. */
function isActivityNoiseOperation(operation: MotorOperation): boolean {
  const marker = `${operation.messageType ?? ""} ${operation.phase ?? ""} ${operation.commandCode ?? ""}`.toLowerCase()
  return marker.includes("activity.updated") || marker.includes("activity_updated") || marker.includes("heartbeat")
}

/** Rótulo de entrega (delivery state de tarefa_chat_entregas) vindo no GET /chat real. */
function chatDeliveryLabel(message: ChatMessage): { text: string; color: string } | null {
  const state = (message.deliveryState ?? "").trim()
  if (!state) return null
  if (state === "delivered") return { text: "Entregue", color: COCKPIT_TASK_DETAIL.delivery.delivered }
  if (state === "pending") return { text: "Enviando…", color: COCKPIT_TASK_DETAIL.delivery.pending }
  if (state === "failed") return { text: message.deliveryError ? `Falhou: ${message.deliveryError}` : "Falhou", color: COCKPIT_TASK_DETAIL.delivery.failed }
  if (state === "cancelled") return { text: "Entrega cancelada", color: COCKPIT_TASK_DETAIL.delivery.cancelled }
  return { text: state, color: COCKPIT_TASK_DETAIL.delivery.neutral }
}

/** Barra de sub-abas no estilo das abas do painel secundário do cockpit. */
const COCKPIT_SUBTABS_SX = {
  px: 1,
  flexShrink: 0,
  background: COCKPIT_SPLIT_PANEL.secondaryBarBackground,
  "& .MuiTabs-indicator": { backgroundColor: COCKPIT_TASK_DETAIL.subtabs.indicator, height: 2 },
  "& .MuiTab-root": { color: COCKPIT_SPLIT_PANEL.tab.text, fontSize: 12.5, fontWeight: 600, letterSpacing: .2, minHeight: 42 },
  "& .MuiTab-root:hover": { color: COCKPIT_SPLIT_PANEL.tab.hoverText },
  "& .Mui-selected": { color: `${COCKPIT_TASK_DETAIL.subtabs.selected} !important` },
} as const
function criteria(value: unknown): string[] { if (Array.isArray(value)) return value.map(String); if (typeof value !== "string" || !value.trim()) return []; try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.map(String) : [value] } catch { return value.split("\n").filter(Boolean) } }

export default function OperationMapScreen() {
  const theme = useTheme()
  const isWideScreen = useMediaQuery(theme.breakpoints.up("lg"))
  const bundle = useApi()
  const [tasks, setTasks] = useState<Task[]>([]); const [projects, setProjects] = useState<Array<{ id: number; nome: string; slug?: string | null }>>([])
  // Funcionalidades (tarefa 1221): alimentam os quadros dinâmicos do mapa entre
  // Concluídas e Deployadas. Recarregada junto de loadTasks (freshness a cada refresh/WS).
  const [funcionalidades, setFuncionalidades] = useState<TipoFuncionalidadeResumo[]>([])
  const [selectedId, setSelectedId] = useState<number | "">(""); const [detail, setDetail] = useState<Detail | null>(null); const [operations, setOperations] = useState<MotorOperation[]>([]); const [dbSubtasks, setDbSubtasks] = useState<DbSubtask[]>([]); const [taskSolucoes, setTaskSolucoes] = useState<TaskSolutionApplication[]>([])
  const [chat, setChat] = useState<ChatMessage[]>([]); const [chatInput, setChatInput] = useState(""); const [chatLoading, setChatLoading] = useState(false); const [chatSending, setChatSending] = useState(false); const [chatWaiting, setChatWaiting] = useState(false); const [chatError, setChatError] = useState<string | null>(null)
  const [durations, setDurations] = useState<TaskDurations | null>(null); const [durationsLoading, setDurationsLoading] = useState(false); const [durationsError, setDurationsError] = useState<string | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false); const [tab, setTab] = useState(0); const [filters, setFilters] = useState<FiltrosMapa>(EMPTY_FILTERS); const [activities, setActivities] = useState<MotorActivity[]>([]); const [diagnostics, setDiagnostics] = useState<DeployDiagnostics | null>(null); const [realtime, setRealtime] = useState<"connecting" | "open" | "closed">("closed"); const [error, setError] = useState<string | null>(null); const [tasksLoading, setTasksLoading] = useState(true); const [tasksError, setTasksError] = useState<string | null>(null); const [bulkMessage, setBulkMessage] = useState<string | null>(null); const [bulkAction, setBulkAction] = useState<string | null>(null)
  const [newTaskOpen, setNewTaskOpen] = useState(false); const [newTaskLoading, setNewTaskLoading] = useState(false); const [newTaskError, setNewTaskError] = useState<string | null>(null); const [newTaskDependencyError, setNewTaskDependencyError] = useState<string | null>(null); const [editOpen, setEditOpen] = useState(false); const [editLoading, setEditLoading] = useState(false); const [editError, setEditError] = useState<string | null>(null); const [acaoTarefa, setAcaoTarefa] = useState<"cancel" | "delete" | null>(null)
  // Funcionalidades do diálogo "Nova tarefa" (tarefa 1218, subtarefa 2): a lista é
  // carregada por projeto selecionado; falha (incluindo 403 de operador) degrada para [].
  const [dialogFuncionalidades, setDialogFuncionalidades] = useState<TarefaFormFuncionalidade[]>([])
  const dialogFuncReqRef = useRef(0)
  const [sessionOpen, setSessionOpen] = useState(false); const [sessionLoading, setSessionLoading] = useState(false); const [sessionError, setSessionError] = useState<string | null>(null); const [sessions, setSessions] = useState<Session[]>([]); const [sessionTitle, setSessionTitle] = useState(""); const [sessionSubtaskSeq, setSessionSubtaskSeq] = useState<number | null>(null); const [sessionPageLoading, setSessionPageLoading] = useState<Set<string>>(new Set()); const [sessionPageErrors, setSessionPageErrors] = useState<Record<string, string>>({}); const sessionPageLoadingRef = useRef(new Set<string>()); const [expandedHistory, setExpandedHistory] = useState<Set<number>>(new Set()); const [editingSub, setEditingSub] = useState<DbSubtask | null>(null); const [editSubOpen, setEditSubOpen] = useState(false); const [editSubLoading, setEditSubLoading] = useState(false); const [editSubError, setEditSubError] = useState<string | null>(null)
  const [detailMinimized, setDetailMinimized] = useState(false)
  const [codeViewerOpen, setCodeViewerOpen] = useState(false)
  const [funcionalidadesOpen, setFuncionalidadesOpen] = useState(false)
  // Registro formal de reversão (tarefa reversao-formalizada-tarefas-deployadas-1):
  // estado do modal + feedback. Puramente aditivo — nenhum contrato existente muda.
  const [reversaoOpen, setReversaoOpen] = useState(false)
  // task-p2-1379 subtarefa 2 — diálogo "Resultado da verificação" (revisão
  // pós-subtarefa). Estado separado das sessões/análise; não confunde com a
  // verificação pós-deploy (VerificacoesPosDeployScreen).
  const [verifOpen, setVerifOpen] = useState(false); const [verifLoading, setVerifLoading] = useState(false); const [verifError, setVerifError] = useState<string | null>(null); const [verifRodadas, setVerifRodadas] = useState<VerificacaoOpiniao[]>([]); const [verifSeq, setVerifSeq] = useState<number | null>(null)
  const [reversaoMotivo, setReversaoMotivo] = useState("")
  const [reversaoCommitSha, setReversaoCommitSha] = useState("")
  const [reversaoSaving, setReversaoSaving] = useState(false)
  const [reversaoError, setReversaoError] = useState<string | null>(null)
  const [reversaoFeedback, setReversaoFeedback] = useState<string | null>(null)
  // Largura redimensionável do painel de detalhe (tarefa 1118): a mesma largura
  // vale para a coluna larga e para o Drawer; persistida em localStorage.
  const detailResize = useDetailPanelResize(480)
  const activeTask = useRef<number | "">(""); const requestId = useRef(0)
  const initialSelectionDone = useRef(false)
  // Subtask 1774: espelho do openTask para os efeitos de bg:navigate (o
  // ref é sincronizado após a definição de openTask no corpo do componente).
  const openTaskRef = useRef<((id: number, options?: { resetTab?: boolean }) => void) | null>(null)
  const chatHistoryRef = useRef<HTMLDivElement | null>(null)
  // Camada 2c: cursor da janela do chat (rolagem infinita sobre a lista real
  // do GET /chat) e filtro de ruído da sub-aba "Atividade & Logs" (padrão
  // limpo, como na maquete).
  const [chatWindow, setChatWindow] = useState(CHAT_PAGE_SIZE)
  const [logsCleanNoise, setLogsCleanNoise] = useState(true)
  const chatScrollAnchorRef = useRef<{ height: number; top: number } | null>(null)

  const renderSubtaskExecutionInfo = (sub: MotorSubtask) => <>
    {sub.blockInfo?.reason && <Alert severity="error" data-testid={`subtask-block-${sub.seq}`} sx={{ mt: 1, py: 0, overflowWrap: "anywhere" }}>
      Motivo do bloqueio: {sub.blockInfo.reason}
    </Alert>}
    {["running", "verifying"].includes(sub.status) && <Typography variant="caption" display="block" color="text.secondary" sx={{ mt: .75 }} data-testid={`subtask-current-model-${sub.seq}`}>
      Modelo atual: {sub.currentModel ?? "desconhecido"}
    </Typography>}
    {["completed", "verified", "blocked", "failed"].includes(sub.status) && (
      (sub.modelHistory ?? []).length ? <Box sx={{ mt: .75 }} data-testid={`subtask-model-history-${sub.seq}`}>
        <Typography variant="caption" color="text.secondary" display="block">Modelos que trabalharam nesta subtarefa (mais recente primeiro):</Typography>
        {sub.modelHistory!.map(s => <Stack key={s.id} direction="row" spacing={.5} alignItems="center" sx={{ mt: .25 }}>
          <Chip size="small" variant="outlined" label={s.model} sx={{ height: 20, fontSize: "0.7rem", mr: 0 }} />
          <Typography variant="caption" color="text.secondary">{s.status} · {s.purpose} · {formatarDataHora(s.openedAt, timezone, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}{s.closedAt ? ` → ${formatarDataHora(s.closedAt, timezone, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}` : " → em andamento"}</Typography>
        </Stack>)}
      </Box> : <Typography variant="caption" display="block" color="text.secondary" sx={{ mt: .75 }} data-testid={`subtask-model-history-${sub.seq}`}>
        Nenhuma sessão registrada para esta subtarefa.
      </Typography>
    )}
    {(VERIFICACAO_VISIVEL_STATUS.has(sub.status) && sub.reviewCount != null && Number(sub.reviewCount) > 0) && (
      <Button size="small" variant="outlined" sx={{ mt: .75 }} data-testid={`btn-verificar-resultado-${sub.seq}`} onClick={() => void openVerification(sub)}>
        Ver resultado da verificação
      </Button>
    )}
    {sub.resultado && <Box data-testid={`subtask-result-${sub.seq}`} sx={{ mt: 1, maxHeight: "220px", overflowY: "auto", overflowWrap: "anywhere", p: 1.25, color: COCKPIT_TASK_DETAIL.subtaskResult.color, bgcolor: COCKPIT_TASK_DETAIL.subtaskResult.background, border: COCKPIT_TASK_DETAIL.subtaskResult.border, borderRadius: 1, fontSize: "0.9375rem", fontFamily: COCKPIT_TASK_DETAIL.subtaskResult.fontFamily, lineHeight: 1.6, fontWeight: 400, letterSpacing: "0.01em" }}>
      <Typography variant="caption" color="success.light" display="block">Resultado da execução</Typography>
      Resultado: {sub.resultado}
    </Box>}
  </>

  // Estado do motor — contrato real do motor-v3 (WorkerActivityResponse)
  const [motorIsRunning, setMotorIsRunning] = useState(false)
  const [motorActivity, setMotorActivity] = useState<AgentStatusStripProps["motorActivity"]>(null)
  const [workers, setWorkers] = useState<AgentStatusStripProps["workers"]>([])
  // Estado pós-deploy do card da faixa (task-p2-1397/2491): única fonte é o
  // payload do motor (polling + realtime); sem estado derivado local.
  const [postDeploy, setPostDeploy] = useState<PostDeployStatusInfo | null>(null)
  const [operationalFeed, setOperationalFeed] = useState<import("../api/operational-feed").OperationalFeedItem[]>([])
  const [feedRealtime, setFeedRealtime] = useState<"connecting" | "open" | "closed">("closed")
  const [feedRecovered, setFeedRecovered] = useState(false)
  const feedProjectRef = useRef<number | null>(null)
  // Estado do canal "map" — atualização da lista de tarefas por WebSocket
  const [mapRealtime, setMapRealtime] = useState<"connecting" | "open" | "closed">("closed")
  const [mapRecovered, setMapRecovered] = useState(false)
  const mapProjectRef = useRef<number | null>(null)
  // Cursor de sequência do canal "map" (B2). Escrito a cada mensagem com
  // `currentSequence` (subscribed/snapshot) e a cada evento entregue no canal,
  // para que a recriação do efeito (troca de projeto/seleção) reconecte com
  // `lastSequence` coerente — antes a ref nunca era escrita e o resume entre
  // recriações do efeito não funcionava.
  const mapLastSequenceRef = useRef<number | undefined>(undefined)
  const [timezone, setTimezone] = useState<string>(DEFAULT_TIMEZONE)
  // Calibração da revisão (task-p2-1237, subtarefa 3): agregados de
  // motor_subtask_reviews lidos de GET /gerenteagentes/relatorios/calibracao-revisao
  // na carga inicial. A seção é recolhida por padrão para não poluir o mapa.
  const [calibracaoRevisao, setCalibracaoRevisao] = useState<{ itens: CalibracaoRevisaoItem[]; distribuicaoRodadas: DistribuicaoRodadasItem[] } | null>(null)
  const [calibracaoRevisaoLoading, setCalibracaoRevisaoLoading] = useState(false)
  const [calibracaoRevisaoError, setCalibracaoRevisaoError] = useState<string | null>(null)
  const [calibracaoRevisaoOpen, setCalibracaoRevisaoOpen] = useState(false)

  // Calibração da revisão DE PLANO (funcionalidade 9 — task-p2-1402,
  // subtarefa 5): agregados de `task_plan_reviews` lidos de GET
  // /gerenteagentes/relatorios/calibracao-revisao-plano com seletor de período.
  // Mesma disciplina da seção irmã acima: recolhida por padrão, estados
  // loading/erro/vazio explícitos, nenhuma tela/dashboard novo.
  const [periodoCalibracaoPlanoDias, setPeriodoCalibracaoPlanoDias] = useState<number | null>(null)
  const [calibracaoPlano, setCalibracaoPlano] = useState<CalibracaoRevisaoPlanoResposta | null>(null)
  const [calibracaoPlanoLoading, setCalibracaoPlanoLoading] = useState(false)
  const [calibracaoPlanoError, setCalibracaoPlanoError] = useState<string | null>(null)
  const [calibracaoPlanoOpen, setCalibracaoPlanoOpen] = useState(false)

  const loadTimezone = useCallback(async () => {
    if (!bundle) return
    try {
      const result = await bundle.http.request<{ timezone: string; persistido: boolean }>("GET", "/gerenteagentes/timezone", { auth: "access" })
      setTimezone(resolveTimezone(result?.timezone))
    } catch {
      // mantém o padrão
    }
  }, [bundle])

  const loadTasks = useCallback(async () => { if (!bundle) { setTasksLoading(false); setTasksError("A conexão com a API ainda não está disponível."); setNewTaskDependencyError("Não foi possível carregar as opções de dependência: a conexão com a API ainda não está disponível."); return } setTasksLoading(true); setTasksError(null); setNewTaskDependencyError(null); void bundle.http.request<Array<{ id: number; nome: string; status: string }> | { items?: Array<{ id: number; nome: string; status: string }> }>("GET", "/gerenteagentes/funcionalidades", { auth: "access", query: {} }).then((payload) => { const lista = Array.isArray(payload) ? payload : (payload.items ?? []); setFuncionalidades(lista.map((item) => ({ id: item.id, nome: item.nome, status: item.status }))) }).catch(() => setFuncionalidades([])); try { const result = await bundle.http.request<Task[] | { items?: Task[] }>("GET", "/gerenteagentes/tarefas-com-status", { query: { pageSize: 100 }, auth: "access" }); const payload = Array.isArray(result) ? result : (result.items ?? []); const list = payload.map(t => ({ ...t, capacityWait: nextCapacityWait(t.capacityWait, t.status) })).sort((a, b) => new Date(b.updatedAt ?? b.createdAt ?? 0).getTime() - new Date(a.updatedAt ?? a.createdAt ?? 0).getTime()); setTasks(list); setSelectedId(current => { if (current !== "" && list.some(t => t.id === current)) return current; if (!initialSelectionDone.current) { initialSelectionDone.current = true; return selectInitialTask(list) } return list.find(t => !FINAL_STATUSES.has(t.status) && t.status !== "draft")?.id ?? list[0]?.id ?? "" }) } catch (e) { const message = e instanceof Error ? e.message : "Não foi possível carregar as tarefas do mapa."; setTasksError(message); setNewTaskDependencyError(`Não foi possível carregar as opções de dependência: ${message}`) } finally { setTasksLoading(false) } }, [bundle])
  const loadProjects = useCallback(async () => { if (!bundle) return; try { const result = await bundle.http.request<{ items: Array<{ id: number; nome: string; slug?: string | null }> }>("GET", "/gerenteagentes/projetos_captados", { query: { pageSize: 100 }, auth: "access" }); setProjects(result.items ?? []) } catch (e) { setProjects([]); setNewTaskDependencyError(`Não foi possível carregar as opções de dependência: ${e instanceof Error ? e.message : "erro desconhecido"}`) } }, [bundle])
  // Wrapper fino do painel de funcionalidades sobre bundle.http.request — mesma auth do loadTasks.
  const funcionalidadesRequest = useCallback(<T,>(method: string, path: string, options?: { query?: Record<string, string | number>; body?: unknown }): Promise<T> => {
    if (!bundle) return Promise.reject(new Error("A conexão com a API ainda não está disponível."))
    return bundle.http.request<T>(method, path, { ...options, auth: "access" })
  }, [bundle])
  // Vínculo feito pelo painel: atualiza o estado local para o progresso recomputar
  // sem refetch. Subtarefa task-p2-1311 (vínculo em lote): `funcionalidadeId`
  // pode ser null quando a tarefa foi DESVINCULADA pela lista de checkboxes.
  const handleFuncionalidadeLinked = useCallback((taskId: number, funcionalidadeId: number | null) => {
    setTasks(prev => prev.map(task => (task.id === taskId ? { ...task, funcionalidadeId } : task)))
  }, [])
  // Play/pause em lote do bloco (task-p2-1219, subtarefa 3): o painel recarrega a
  // lista de funcionalidades e avisa o mapa — reexecuta o mesmo carregamento de
  // tarefas usado após vínculo/loadTasks para os status dos cards ficarem coerentes.
  const handleFuncionalidadesTasksChanged = useCallback(() => { void loadTasks() }, [loadTasks])
  // Tarefa 1218 (subtarefa 2): recarrega as funcionalidades do diálogo "Nova tarefa"
  // quando o projeto selecionado muda. GET /gerenteagentes/funcionalidades é
  // @Roles('admin','gerente') — erro/403 vira lista vazia sem bloquear a criação.
  // O contador de sequência descarta respostas atrasadas de projeto anterior.
  const handleNovoProjetoDialog = useCallback((projetoId: string) => {
    const seq = ++dialogFuncReqRef.current
    setDialogFuncionalidades([])
    if (!projetoId || !bundle) return
    void bundle.http.request<TarefaFormFuncionalidade[] | { items?: TarefaFormFuncionalidade[] }>("GET", "/gerenteagentes/funcionalidades", { query: { managedProjectId: Number(projetoId) }, auth: "access" })
      .then(result => {
        if (seq !== dialogFuncReqRef.current) return
        setDialogFuncionalidades(Array.isArray(result) ? result : result?.items ?? [])
      })
      .catch(() => {
        if (seq === dialogFuncReqRef.current) setDialogFuncionalidades([])
      })
  }, [bundle])
  const [motorActive, setMotorActive] = useState(true)
  const [monitorActive, setMonitorActive] = useState(true)
  /**
   * Camada 2a (cockpit-v2-migracao-1, subtarefa 2367): ids de tarefas com
   * atividade AO VIVO para o pulso dos orbs do radar. Projeção derivada
   * EXCLUSIVAMENTE do que o realtime já entrega no evento
   * `motor.activity.updated` (workers ativos com taskId + leva taskIds da
   * atividade do motor) e do mesmo estado carregado uma vez por REST em
   * loadActivity. Motor pausado → lista vazia (nada pulsa). Nenhum endpoint
   * novo; nenhuma outra função consome esta lista.
   */
  const radarLiveTaskIds = useMemo<string[]>(() => {
    if (!motorActive) return []
    const ids = new Set<string>()
    for (const worker of workers ?? []) if (worker?.active && worker.taskId != null) ids.add(String(worker.taskId))
    for (const taskId of motorActivity?.taskIds ?? []) ids.add(String(taskId))
    return [...ids]
  }, [motorActive, workers, motorActivity])
  /**
   * Carrega o estado persistido do Motor E do monitor (motor_configuracoes).
   * motorActive também vem de /motor-activity (loadActivity), mas aqui
   * garantimos a fonte de verdade única para os dois interruptores do operador.
   */
  const loadMotorState = useCallback(async () => {
    if (!bundle) return
    try {
      const state = await bundle.http.request<MotorState>("GET", "/gerenteagentes/motor-state", { auth: "access" })
      setMotorActive(state.active)
      setMonitorActive(state.monitorActive ?? true)
    } catch {
      // mantém o último estado conhecido; o badge de tempo real já sinaliza reconexão
    }
  }, [bundle])
  const bulkMonitor = async (action: "pause" | "resume") => { if (!bundle) return; setBulkAction(`monitor-${action}`); setBulkMessage(null); try { const result = await bundle.http.request<{ active: boolean }>("POST", `/gerenteagentes/motor-monitor/${action}`, { auth: "access" }); setMonitorActive(result.active); setBulkMessage(result.active ? "Monitor ativado. Novas missões de resolução voltarão a ser despachadas." : "Monitor pausado. Missões em andamento continuam; novas resoluções serão adiadas."); } catch (e) { setBulkMessage(e instanceof Error ? e.message : "Não foi possível alterar o estado do Monitor.") } finally { setBulkAction(null) } }
  const loadActivity = useCallback(async () => {
    if (!bundle) return
    try {
      const result = await bundle.http.request<{
        motor?: {
          isActive?: boolean
          isRunning?: boolean
          activity?: { kind: "testing" | "worktree" | "git" | "deploying" | "executing"; message: string; taskIds: string[] } | null
        }
        workers?: AgentStatusStripProps["workers"]
        postDeploy?: AgentStatusStripProps["postDeploy"] | null
      }>("GET", "/gerenteagentes/motor-activity", { auth: "access" })
      setMotorActive(result.motor?.isActive ?? true)
      setMotorIsRunning(result.motor?.isRunning ?? false)
      setMotorActivity(result.motor?.activity ?? null)
      setWorkers(result.workers ?? [])
      // Bloco aditivo pós-deploy (task-p2-1397/2491): o card da faixa lê só
      // este estado — nenhuma derivação local; payloads antigos sem o bloco
      // degradam para null e o card exibe 'sem tarefas pendentes'.
      setPostDeploy(normalizePostDeployPayload(result.postDeploy))
    } catch {
      setMotorIsRunning(false)
      setMotorActivity(null)
      setWorkers([])
    }
  }, [bundle])
  const feedProjectId = tasks.find(task => task.id === selectedId)?.projetoId ?? tasks[0]?.projetoId ?? null
  const loadOperationalFeed = useCallback(async (projectId: number) => {
    if (!bundle) return
    try {
      const result = await bundle.http.request<import("../api/operational-feed").OperationalFeedSnapshot>("GET", "/gerenteagentes/operational-feed", { query: { limit: 100 }, auth: "access" })
      if (feedProjectRef.current === projectId) {
        setOperationalFeed(normalizeFeedSnapshot(result))
        setFeedRecovered(true)
      }
    } catch {
      if (feedProjectRef.current === projectId) setFeedRecovered(false)
    }
  }, [bundle])
  const loadDetail = useCallback(async (id: number) => { if (!bundle) return; try { const result = await bundle.http.request<Detail>("GET", `/gerenteagentes/tarefas/${id}/motor-detail`, { auth: "access" }); setDetail(sanitizeDetailCapacityWait(result)) } catch (e) { setError(e instanceof Error ? e.message : "Não foi possível carregar os detalhes.") } }, [bundle])
  const loadOperations = useCallback(async (id: number) => { if (!bundle) return; try { const result = await bundle.http.request<MotorOperation[]>("GET", `/gerenteagentes/tarefas/${id}/operacoes-motor`, { auth: "access" }); setOperations(Array.isArray(result) ? result : []) } catch { setOperations([]) } }, [bundle])
  const loadSubtasks = useCallback(async (id: number) => { if (!bundle) return; try { const result = await bundle.http.request<DbSubtask[]>("GET", `/gerenteagentes/tarefas/${id}/subtarefas`, { auth: "access" }); setDbSubtasks(Array.isArray(result) ? result : []) } catch { setDbSubtasks([]) } }, [bundle])
  // Soluções do catálogo aplicadas na tarefa (task-p2-1180, subtarefa 7): alimenta
  // a seção "Resolvido pelo Monitor" do detalhe. Sem registro → lista vazia → sem
  // seção. Falha de rede não polui o erro geral do painel (seção apenas some).
  const loadTaskSolucoes = useCallback(async (id: number) => { if (!bundle) return; try { const result = await bundle.http.request<{ items?: TaskSolutionApplication[] }>("GET", `/gerenteagentes/motor-v3/tarefas/${id}/solucoes`, { auth: "access" }); setTaskSolucoes(Array.isArray(result?.items) ? result.items : []) } catch { setTaskSolucoes([]) } }, [bundle])
  const loadChat = useCallback(async (id: number) => { if (!bundle) return; const current = ++requestId.current; setChatLoading(true); setChatError(null); try { const result = await bundle.http.request<ChatMessage[] | { items?: ChatMessage[] }>("GET", `/gerenteagentes/tarefas/${id}/chat`, { auth: "access" }); if (current === requestId.current) { const incoming = Array.isArray(result) ? result : result.items ?? []; setChat(old => [...new Map([...incoming, ...old].map(m => [m.id, m])).values()].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())); if (incoming.some(m => ["assistant", "agent", "analyst"].includes(m.role))) setChatWaiting(false) } } catch (e) { if (current === requestId.current) setChatError(e instanceof Error ? e.message : "Não foi possível carregar o chat.") } finally { if (current === requestId.current) setChatLoading(false) } }, [bundle])
  const loadDurations = useCallback(async (id: number) => {
    if (!bundle) return
    setDurationsLoading(true)
    setDurationsError(null)
    try {
      const result = await bundle.http.request<TaskDurations>("GET", `/gerenteagentes/tarefas/${id}/duracoes`, { auth: "access" })
      if (selectedId === id) setDurations(result)
    } catch (e) {
      if (selectedId === id) { setDurations(null); setDurationsError(e instanceof Error ? e.message : "Não foi possível carregar as durações.") }
    } finally {
      if (selectedId === id) setDurationsLoading(false)
    }
  }, [bundle, selectedId])
  const loadCalibracaoRevisao = useCallback(async () => {
    if (!bundle) { setCalibracaoRevisaoLoading(false); return }
    setCalibracaoRevisaoLoading(true)
    setCalibracaoRevisaoError(null)
    try {
      const result = await bundle.http.request<{ itens?: CalibracaoRevisaoItem[]; distribuicaoRodadas?: DistribuicaoRodadasItem[] }>("GET", "/gerenteagentes/relatorios/calibracao-revisao", { auth: "access" })
      setCalibracaoRevisao({
        itens: Array.isArray(result?.itens) ? result.itens : [],
        distribuicaoRodadas: Array.isArray(result?.distribuicaoRodadas) ? result.distribuicaoRodadas : [],
      })
    } catch (e) {
      setCalibracaoRevisao(null)
      setCalibracaoRevisaoError(e instanceof Error ? e.message : "Não foi possível carregar a calibração da revisão.")
    } finally {
      setCalibracaoRevisaoLoading(false)
    }
  }, [bundle])

  // Contadores de calibração da revisão de plano (task-p2-1402 subtarefa 5).
  // Recarrega quando o período muda; `dias` nulo = todo o histórico (sem query string).
  const loadCalibracaoPlano = useCallback(async (dias: number | null) => {
    if (!bundle) { setCalibracaoPlanoLoading(false); return }
    setCalibracaoPlanoLoading(true)
    setCalibracaoPlanoError(null)
    try {
      const result = await bundle.http.request<CalibracaoRevisaoPlanoResposta>("GET", "/gerenteagentes/relatorios/calibracao-revisao-plano", dias != null ? { query: { dias }, auth: "access" } : { auth: "access" })
      setCalibracaoPlano(result ?? null)
    } catch (e) {
      setCalibracaoPlano(null)
      setCalibracaoPlanoError(e instanceof Error ? e.message : "Não foi possível carregar a calibração da revisão de plano.")
    } finally {
      setCalibracaoPlanoLoading(false)
    }
  }, [bundle])
  const refreshSelected = useCallback(async (id: number) => { await Promise.all([loadDetail(id), loadOperations(id), loadSubtasks(id), loadChat(id), loadTaskSolucoes(id)]) }, [loadDetail, loadOperations, loadSubtasks, loadChat, loadTaskSolucoes])

  // Rolagem automática do histórico do chat: sempre que mensagens forem
  // adicionadas (POST de envio, reconciliação REST ou evento realtime
  // task.chat.message.created) ou a aba Chat for exibida, o contêiner vai ao
  // fim. A mesma ref atende as duas apresentações do painel de detalhe
  // (coluna larga e Drawer móvel), que nunca montam juntas.
  useEffect(() => {
    if (tab !== 1) return
    const element = chatHistoryRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [tab, chat])

  // Camada 2c: trocar de tarefa reinicia o cursor da janela (a lista exibida é
  // sempre a da tarefa selecionada, carregada por loadChat).
  useEffect(() => { setChatWindow(CHAT_PAGE_SIZE) }, [selectedId])

  // Rolar o histórico ao topo avança o cursor: a janela ganha mais
  // CHAT_PAGE_SIZE mensagens reais já carregadas (o GET /chat devolve a lista
  // integral; nenhuma fonte nova é inventada), preservando a posição de leitura.
  const handleChatScroll = useCallback((event: React.UIEvent<HTMLElement>) => {
    const element = event.currentTarget
    if (element.scrollTop > CHAT_TOP_TRIGGER_PX) return
    if (chatWindow >= chat.length) return
    chatScrollAnchorRef.current = { height: element.scrollHeight, top: element.scrollTop }
    setChatWindow(prev => Math.min(prev + CHAT_PAGE_SIZE, chat.length))
  }, [chat.length, chatWindow])

  useLayoutEffect(() => {
    const anchor = chatScrollAnchorRef.current
    const element = chatHistoryRef.current
    if (!anchor || !element) return
    chatScrollAnchorRef.current = null
    element.scrollTop = element.scrollHeight - anchor.height + anchor.top
  }, [chatWindow])

  // Durações são uma leitura sob demanda: não participam da carga da lista nem
  // da reconciliação geral do detalhe. A aba é preservada ao trocar de tarefa,
  // portanto selectedId também dispara a carga quando ela já estiver aberta.
  useEffect(() => {
    if (tab === 5 && selectedId !== "") void loadDurations(selectedId)
  }, [tab, selectedId, loadDurations])

  // Carga inicial (REST) — projetos, tarefas, atividade do motor
  // A atualização posterior acontece exclusivamente por WebSocket.
  useEffect(() => { void loadTasks(); void loadProjects(); void loadActivity(); void loadMotorState(); void loadTimezone(); void loadCalibracaoRevisao(); void loadCalibracaoPlano(periodoCalibracaoPlanoDias) }, [loadTasks, loadProjects, loadActivity, loadMotorState, loadTimezone, loadCalibracaoRevisao, periodoCalibracaoPlanoDias])

  // Subtask 1774: auto-seleção de tarefa pedida via bg:navigate (badge
  // "Ver tarefa no mapa" na grid de Projetos, sino, telas irmãs). Enquanto a
  // tarefa não está na lista, o pedido fica guardado em pendingTarefaMapaId
  // (listener de módulo) e é consumido a cada recarga da lista.
  useEffect(() => {
    const seleccionar = (id: number) => {
      if (!tasks.some(t => t.id === id)) return false
      if (pendingTarefaMapaId === id) pendingTarefaMapaId = null
      openTaskRef.current?.(id)
      return true
    }
    const handler = (event: Event) => {
      const id = lerTarefaIdDoEvento(event)
      if (id !== null) void seleccionar(id)
    }
    window.addEventListener("bg:navigate", handler)
    if (pendingTarefaMapaId !== null) void seleccionar(pendingTarefaMapaId)
    return () => window.removeEventListener("bg:navigate", handler)
  }, [tasks])

  // Canal "map" — atualização da lista de tarefas e contadores por WebSocket
  // Substitui o polling de 5s. O snapshot inicial vem do servidor; eventos
  // subsequentes atualizam a lista localmente. replay_unavailable dispara
  // uma única reconciliação REST (sem iniciar polling).
  const mapProjectId = tasks.find(task => task.id === selectedId)?.projetoId ?? tasks[0]?.projetoId ?? null
  // B11 (task-p2-1298/2215): espelho de selectedId para o handler do canal map.
  // O selectedId cru nas deps recriava o socket a cada seleção (ticket + snapshot
  // N+1 repetidos); o efeito agora depende apenas do projeto (mapProjectId) e o
  // handler lê a seleção corrente por ref — precedente openTaskRef (1774).
  const mapSelectedIdRef = useRef<number | "">("")
  useEffect(() => { mapSelectedIdRef.current = selectedId }, [selectedId])
  useEffect(() => {
    if (!bundle || mapProjectId == null) { setMapRealtime("closed"); return }
    const projectId = mapProjectId
    mapProjectRef.current = projectId
    setMapRealtime("connecting")
    let disposed = false
    const client = new RealtimeClient({
      url: resolveRealtimeUrl(), baseUrl: resolveApiBaseUrl(), channel: "map",
      lastSequence: mapLastSequenceRef.current,
      getAccessToken: () => bundle.getAccessToken(),
      onStatusChange: status => { if (!disposed && mapProjectRef.current === projectId) setMapRealtime(status) },
      onMessage: message => {
        if (disposed || mapProjectRef.current !== projectId) return
        // B2: mantém o cursor do canal map em sincronia com o servidor.
        // Regressão de sequência (restart) já é tratada no RealtimeClient
        // (reset do lastSequence + onServerRestart); aqui só se registra o valor.
        if ("currentSequence" in message && typeof message.currentSequence === "number") {
          mapLastSequenceRef.current = message.currentSequence
        }
        if (message.type === "map_replay_unavailable") {
          // Reconciliação controlada: uma única chamada REST para restaurar o estado
          void loadTasks()
          void loadActivity()
          setMapRecovered(true)
          return
        }
        if (message.type === "map_snapshot") {
          // Snapshot inicial do mapa — converte para o formato local de tarefas.
          // Identidade de projeto (B1): projetoId = st.managedProjectId (projeto
          // gerenciado); NUNCA message.snapshot.projectId (tenant que roteia o
          // canal). Merge campo a campo (B4): campos que o snapshot não traz
          // (descricao, subtaskCount, capacityWait…) preservam o valor anterior.
          const snapshotTasks = message.snapshot.tasks ?? []
          setTasks(prev => {
            // Preserva seleção atual se ainda existir
            const previousById = new Map(prev.map(task => [task.id, task]))
            const merged = snapshotTasks.length > 0
              ? snapshotTasks.map(st => {
                const mergedTask = mergeSnapshotTaskIntoTask(previousById.get(st.taskId), st, message.snapshot.projectId)
                return { ...mergedTask, capacityWait: nextCapacityWait(mergedTask.capacityWait as CapacityWaitProjection | null, mergedTask.status) }
              })
              : prev
            setSelectedId(current => {
              if (current !== "" && merged.some(t => t.id === current)) return current
              if (!initialSelectionDone.current) { initialSelectionDone.current = true; return selectInitialTask(merged) }
              return merged.find(t => !FINAL_STATUSES.has(t.status) && t.status !== "draft")?.id ?? merged[0]?.id ?? ""
            })
            return merged
          })
          setMapRecovered(true)
          return
        }
        if (message.type === "event") {
          const event = message.event
          const payload = event.payload
          // B2: registro do cursor por evento entregue (deduplicação e
          // descarte por sequência acontecem no RealtimeClient, antes daqui).
          if (typeof event.sequence === "number") mapLastSequenceRef.current = event.sequence
          if (event.type === "motor.activity.updated") {
            const motor = payload.motor as {
              isActive?: unknown
              isRunning?: unknown
              activity?: unknown
            } | undefined
            const activity = motor?.activity as {
              kind?: unknown
              message?: unknown
              taskIds?: unknown
            } | null | undefined
            const validKinds = new Set(["testing", "worktree", "git", "deploying", "executing"])
            setMotorActive(typeof motor?.isActive === "boolean" ? motor.isActive : true)
            setMotorIsRunning(typeof motor?.isRunning === "boolean" ? motor.isRunning : false)
            setMotorActivity(
              activity && validKinds.has(String(activity.kind)) && typeof activity.message === "string" && Array.isArray(activity.taskIds)
                ? {
                    kind: String(activity.kind) as NonNullable<AgentStatusStripProps["motorActivity"]>["kind"],
                    message: activity.message,
                    taskIds: activity.taskIds.map(String),
                  }
                : null,
            )
            setWorkers(Array.isArray(payload.workers) ? payload.workers as AgentStatusStripProps["workers"] : [])
            // Realtime propaga início/fim/pausa do pós-deploy no MESMO evento
            // motor.activity.updated (assinatura inclui postDeploy, subtarefa 2).
            setPostDeploy(normalizePostDeployPayload((payload as { postDeploy?: unknown }).postDeploy))
            return
          }
          // Atualiza lista de tarefas conforme o tipo de evento
          if (event.type === "task.created") {
            // Identidade de projeto (B1): projetoId = payload.managedProjectId
            // (projeto gerenciado gravado pelo emisor no outbox). NUNCA
            // event.projectId cru — é o tenant que roteia o canal (ex.: 640).
            // Fallback documentado: sem managedProjectId no payload, mantém o
            // projeto da tarefa existente no mapa e, na ausência, o escopo do
            // canal (mesma política do merge de snapshot — map-task-merge.ts).
            const fallbackProjectId = mapProjectRef.current ?? projectId
            setTasks(prev => {
              if (prev.some(t => t.id === event.taskId)) return prev
              const newTask = taskFromCreatedEvent(event, undefined, fallbackProjectId)
              return [newTask as Task, ...prev].sort((a, b) => new Date(b.updatedAt ?? b.createdAt ?? 0).getTime() - new Date(a.updatedAt ?? a.createdAt ?? 0).getTime())
            })
          } else if (event.type === "task.updated") {
            setTasks(prev => prev.map(t => t.id === event.taskId ? applyTaskUpdate(t, payload, event.occurredAt) : t))
            // B11: seleção corrente lida por ref (o efeito não re-run na troca de
            // seleção dentro do mesmo projeto; fechar o closure em selectedId
            // congelaria a comparação em um valor obsoleto).
            if (event.taskId === mapSelectedIdRef.current) {
              setDetail(prev => prev?.task ? {
                ...prev,
                task: applyVisibleTaskFacts({
                  ...prev.task,
                  title: String(payload.titulo ?? payload.title ?? prev.task.title),
                  ...(Object.prototype.hasOwnProperty.call(payload, "descricao") || Object.prototype.hasOwnProperty.call(payload, "description")
                    ? { descricao: (payload.descricao ?? payload.description) == null ? null : String(payload.descricao ?? payload.description) }
                    : {}),
                  ...(Object.prototype.hasOwnProperty.call(payload, "tipo") || Object.prototype.hasOwnProperty.call(payload, "taskType")
                    ? { tipo: String(payload.tipo ?? payload.taskType ?? "") }
                    : {}),
                  ...(typeof payload.status === "string" && payload.status.trim()
                    ? {
                        status: payload.status,
                        // O status pode ter ido a execução/terminal sem capacityWait
                        // explícito no payload; revalida a projeção residual (tarefas 1039/1059).
                        capacityWait: nextCapacityWait(payload.capacityWait !== undefined ? payload.capacityWait as CapacityWaitProjection | null : prev.task.capacityWait, payload.status),
                      }
                    : {}),
                  ...(Array.isArray(payload.dependsOnTaskIds) ? { dependsOnTaskIds: payload.dependsOnTaskIds.map(Number) } : {}),
                }, payload, event.occurredAt),
              } : prev)
            }
          } else if (event.type === "task.deleted") {
            setTasks(prev => prev.filter(t => t.id !== event.taskId))
            setSelectedId(current => current === event.taskId ? "" : current)
          } else if (event.type === "task.status.changed") {
            const newStatus = String(payload.status ?? "")
            if (newStatus) {
              // Propriedades visíveis (task-p2-1371/2): applyVisibleTaskFacts preserva
              // pausada/autoStart/etc. que o payload não afirma (R4 — nada de
              // descartar estado otimista) e deriva pausada quando o novo status é
              // 'paused' (a projeção do backend só produz 'paused' com paused_at set).
              setTasks(prev => prev.map(t => t.id === event.taskId ? applyVisibleTaskFacts({ ...t, status: newStatus, capacityWait: payload.capacityWait !== undefined ? nextCapacityWait(payload.capacityWait as CapacityWaitProjection | null, newStatus) : nextCapacityWait(t.capacityWait, newStatus), updatedAt: event.occurredAt }, payload, event.occurredAt) : t))
            }
          } else if (event.type === "task.counters.updated") {
            setTasks(prev => prev.map(t => t.id === event.taskId ? {
              ...t,
              subtaskCount: typeof payload.total === "number" ? payload.total : t.subtaskCount,
              updatedAt: event.occurredAt,
            } : t))
          }
          // O detalhe possui seu próprio canal; o mapa não faz reconciliação
          // REST para eventos normais (somente replay indisponível acima).
        }
      },
    })
    void client.connect()
    return () => { disposed = true; client.close() }
  // B11: deps mínimas — apenas o que o corpo usa (bundle, mapProjectId,
  // loadTasks, loadActivity). loadDetail/loadOperations/loadSubtasks não são
  // usados no corpo e saíram; selectedId passou a ser lido via mapSelectedIdRef
  // para a troca de tarefa no mesmo projeto não recriar o socket.
  }, [bundle, mapProjectId, loadTasks, loadActivity])
  // Canal "task" — atualização do detalhe da tarefa selecionada por WebSocket
  // Eventos de subtarefas, chat, atividades e histórico são aplicados localmente.
  // replay_unavailable dispara uma única reconciliação REST (sem polling).
  useEffect(() => {
    if (!bundle || selectedId === "") {
      activeTask.current = ""
      setRealtime("closed")
      return
    }
    activeTask.current = selectedId
    setRealtime("connecting")
    setChat([])
    setDetail(null)
    setOperations([])
    setDbSubtasks([])
    setTaskSolucoes([])
    setCodeViewerOpen(false)
    // A aba ativa do detalhe é preservada ao trocar de tarefa (tarefa 1039):
    // quem abre em contexto novo (seleção inicial, tarefa recém-criada) define
    // a aba como Resumo explicitamente via openTask(id, { resetTab: true }).
    void refreshSelected(selectedId)
    const client = new RealtimeClient({
      url: resolveRealtimeUrl(),
      baseUrl: resolveApiBaseUrl(),
      taskId: selectedId,
      getAccessToken: () => bundle.getAccessToken(),
      onStatusChange: status => {
        if (activeTask.current === selectedId) setRealtime(status)
      },
      // B2: regressão de sequência no canal task (servidor reiniciou). O cursor
      // do cliente já foi resetado para currentSequence; o detalhe local pode
      // estar obsoleto, então reconcilia via REST (mesma política do
      // replay_unavailable). A semântica de replay_unavailable não muda.
      onServerRestart: () => { if (activeTask.current === selectedId) void refreshSelected(selectedId) },
      onMessage: message => {
        if (activeTask.current !== selectedId) return
        // replay_unavailable: reconciliação controlada (uma única chamada REST)
        if (message.type === "replay_unavailable") {
          void refreshSelected(selectedId)
          return
        }
        // B2: a reconciliação por regressão de sequência no canal task acontece
        // no callback onServerRestart do RealtimeClient (que já resetou o
        // cursor); aqui nenhuma ação adicional é necessária.
        // task_snapshot: snapshot completo do detalhe (aplica diretamente)
        if (message.type === "task_snapshot") {
          const snap = message.snapshot
          setDetail(sanitizeDetailCapacityWait({
            exists: true,
            task: snap.task as Detail["task"],
            subtasks: snap.subtasks as MotorSubtask[],
            events: snap.history as Detail["events"],
          }))
          if (Array.isArray(snap.chat)) {
            setChat(snap.chat as ChatMessage[])
          }
          return
        }
        if (message.type === "error") {
          setChatError(message.message)
          return
        }
        if (message.type !== "event") return
        const payload = message.event.payload
        const eventType = message.event.type
        // Chat — aplica diretamente sem recarregar
        // B5/B6 (task-p2-1298/2212): snapshots de detalhe chegam via subscribe do
      // canal task. task_snapshot não entra aqui (tratado acima); os demais
      // eventos derivados (history/activity/diagnostics) também podem chegar
      // pelo canal map — o handler específico de cada um decide.
      if (eventType.includes("chat")) {
          const id = Number(payload.id)
          const texto = typeof payload.texto === "string" ? payload.texto : ""
          if (id && texto) {
            setChat(old => old.some(m => m.id === id) ? old : [...old, {
              id,
              tarefaId: selectedId,
              role: String(payload.role ?? "assistant"),
              texto,
              createdAt: String(payload.createdAt ?? message.event.occurredAt),
            }])
            if (String(payload.role) !== "user") setChatWaiting(false)
          } else {
            void loadChat(selectedId)
          }
          return
        }
        // Status da tarefa — atualiza a lista local (map channel também faz, mas aqui garante consistência)
        if (eventType === "task.status.changed" && typeof payload.status === "string" && payload.status.trim()) {
          const newStatus = String(payload.status)
          setTasks(old => old.map(t => t.id === selectedId ? applyVisibleTaskFacts({ ...t, status: newStatus, capacityWait: payload.capacityWait !== undefined ? nextCapacityWait(payload.capacityWait as CapacityWaitProjection | null, newStatus) : nextCapacityWait(t.capacityWait, newStatus) }, payload, message.event.occurredAt) : t))
          // O chip "Aguardando capacidade" do detalhe lê detail.task.capacityWait; sem
          // esta atualização, a projeção obsoleta permaneceria após passar a execução.
          setDetail(prev => prev?.task ? {
            ...prev,
            task: applyVisibleTaskFacts({
              ...prev.task,
              status: newStatus,
              capacityWait: payload.capacityWait !== undefined ? nextCapacityWait(payload.capacityWait as CapacityWaitProjection | null, newStatus) : nextCapacityWait(prev.task.capacityWait, newStatus),
            }, payload, message.event.occurredAt),
          } : prev)
        }
        if (eventType === "task.updated") {
          setTasks(old => old.map(t => t.id === selectedId ? applyTaskUpdate(t, payload, message.event.occurredAt) : t))
          setDetail(prev => prev?.task ? {
            ...prev,
            task: applyVisibleTaskFacts({
              ...prev.task,
              status: typeof payload.status === "string" && payload.status.trim() ? payload.status : prev.task.status,
              capacityWait: payload.capacityWait !== undefined
                ? nextCapacityWait(payload.capacityWait as CapacityWaitProjection | null, typeof payload.status === "string" && payload.status.trim() ? payload.status : prev.task.status)
                : nextCapacityWait(prev.task.capacityWait, typeof payload.status === "string" && payload.status.trim() ? payload.status : prev.task.status),
              title: String(payload.titulo ?? payload.title ?? prev.task.title),
              ...(Object.prototype.hasOwnProperty.call(payload, "descricao") || Object.prototype.hasOwnProperty.call(payload, "description") ? { descricao: (payload.descricao ?? payload.description) == null ? null : String(payload.descricao ?? payload.description) } : {}),
              ...(Object.prototype.hasOwnProperty.call(payload, "tipo") || Object.prototype.hasOwnProperty.call(payload, "taskType") ? { tipo: String(payload.tipo ?? payload.taskType ?? "") } : {}),
              ...(typeof payload.status === "string" && payload.status.trim() ? { status: payload.status } : {}),
              ...(Array.isArray(payload.dependsOnTaskIds) ? { dependsOnTaskIds: payload.dependsOnTaskIds.map(Number) } : {}),
            }, payload, message.event.occurredAt),
          } : prev)
        }
        // Subtarefas — o payload do evento não traz scope/critérios/seq; recarrega
        // as duas fontes de estado (dbSubtasks e detail.subtasks, que alimenta a
        // lista exibida) para que edições no drawer apareçam sem refresh manual.
        if (eventType === "subtask.created" || eventType === "subtask.updated" || eventType === "subtask.deleted") {
          void loadSubtasks(selectedId)
          void loadDetail(selectedId)
        }
        if (eventType === "subtask.status.changed") {
          const subtaskId = Number(message.event.subtaskId ?? payload.id)
          const status = typeof payload.status === "string" ? payload.status : null
          if (subtaskId && status) {
            setDetail(prev => prev ? {
              ...prev,
              subtasks: prev.subtasks?.map(subtask => subtask.id === subtaskId ? { ...subtask, status } : subtask),
            } : prev)
            setDbSubtasks(prev => prev.map(subtask => subtask.id === subtaskId ? { ...subtask, status } : subtask))
          } else {
            void loadSubtasks(selectedId)
          }
        }
        // Atividades e operações — recarrega para manter consistência
        if (eventType === "activity.created" || eventType === "activity.updated") {
          void loadOperations(selectedId)
        }
        // Histórico — adiciona ao estado local; quando o fato é a revisão de
        // plano (plan_review_applied/skipped), atualiza também `task.planReview`
        // para que o badge do cabeçalho apareça/atualize AO VIVO sem recarregar.
        if (eventType === "history.entry.created") {
          const eventoNome = String((payload.evento ?? payload.type) ?? "")
          const ehPlanReview = eventoNome === "plan_review_applied" || eventoNome === "plan_review_skipped"
          // Nome canônico do fato: o envelope do RealtimeMutationBoundary traz a
          // chave em `evento`; `type` é aceito por defensividade (outros projetores).
          // Sem isso o item entraria no histórico com o rótulo do envelope inteiro.
          const eventoHistorico = String(eventoNome || payload.type || eventType)
          setDetail(prev => {
            if (!prev) return prev
            const newEvent = {
              at: message.event.occurredAt,
              type: eventoHistorico,
              payload: payload as Record<string, unknown>,
            }
            let nextTask = prev.task
            if (ehPlanReview && prev.task) {
              // O envelope chega como { id, type/evento, ator, origem, payload },
              // com os campos da revisão dentro de `payload` (fallback no próprio
              // objeto por defensividade contra variações do projetor).
              const interno = (payload.payload != null && typeof payload.payload === "object" && !Array.isArray(payload.payload)) ? payload.payload as Record<string, unknown> : payload
              const resumo = normalizarPlanReviewPayload(interno)
              if (resumo) nextTask = { ...prev.task, planReview: resumo }
            }
            return { ...prev, task: nextTask, events: [...(prev.events ?? []), newEvent] }
          })
        }
        // Deploy diagnostics
        if (eventType === "deploy.diagnostics.updated") {
          setDiagnostics(prev => ({
            canStart: typeof payload.canStart === "boolean" ? payload.canStart : prev?.canStart ?? true,
            reasons: Array.isArray(payload.reasons) ? payload.reasons.map(String) : prev?.reasons ?? [],
            pendingRequests: typeof payload.pendingRequests === "number" ? payload.pendingRequests : prev?.pendingRequests ?? 0,
          }))
        }
        // Eventos genéricos de tarefa/subtarefa — recarrega o detalhe
        if ((eventType.startsWith("task.") || eventType.startsWith("subtask.")) &&
            !["task.updated", "task.status.changed", "subtask.created", "subtask.updated", "subtask.deleted", "subtask.status.changed"].includes(eventType)) {
          void loadDetail(selectedId)
        }
      },
    })
    void client.connect()
    return () => {
      if (activeTask.current === selectedId) activeTask.current = ""
      client.close()
    }
  }, [bundle, selectedId, refreshSelected, loadChat, loadDetail, loadOperations, loadSubtasks])

  // O quadro inferior acompanha o projeto inteiro. Ele não é resetado quando
  // o usuário troca a tarefa no drawer, evitando misturar históricos de seleção.
  useEffect(() => {
    if (!bundle || feedProjectId == null) { setFeedRealtime("closed"); return }
    const projectId = feedProjectId
    feedProjectRef.current = projectId
    setOperationalFeed([])
    setFeedRecovered(false)
    setFeedRealtime("connecting")
    let disposed = false
    const client = new RealtimeClient({
      url: resolveRealtimeUrl(), baseUrl: resolveApiBaseUrl(), channel: "project-feed",
      getAccessToken: () => bundle.getAccessToken(),
      onStatusChange: status => { if (!disposed && feedProjectRef.current === projectId) setFeedRealtime(status) },
      // B2: regressão de sequência no canal feed = restart do servidor. O cursor
      // do cliente já foi resetado; recarrega o snapshot REST para não depender
      // de o contador novo ultrapassar o antigo.
      onServerRestart: () => { if (!disposed && feedProjectRef.current === projectId) void loadOperationalFeed(projectId) },
      onMessage: message => {
        if (disposed || feedProjectRef.current !== projectId) return
        if (message.type === "feed_replay_unavailable") { void loadOperationalFeed(projectId); return }
        if (message.type === "event") {
          const item = feedItemFromEnvelope(message.event)
          // Filtro managed×managed explícito (B3/B4): o envelope traz o tenant
          // (ex.: 640) em `projectId`; a lista REST agrega pelo projeto
          // gerenciado. A comparação usa `payload.managedProjectId` (fallback
          // documentado em operational-feed-adapter.resolveFeedItemProjectId:
          // sem managedProjectId → null → evento descartado, nunca o tenant).
          if (item && resolveFeedItemProjectId(message.event) === projectId) setOperationalFeed(old => mergeFeedItem(old, item))
        }
      },
    })
    void (async () => { await loadOperationalFeed(projectId); if (!disposed) await client.connect() })()
    return () => { disposed = true; client.close() }
  }, [bundle, feedProjectId, loadOperationalFeed])

  const selected = tasks.find(t => t.id === selectedId); const mapped = useMemo<FlowTask[]>(() => tasks.map(t => ({ ...t, createdAt: t.createdAt ?? null, updatedAt: t.updatedAt ?? null, projetoNome: projects.find(p => p.id === t.projetoId)?.nome ?? null, origemProjetoNome: t.origemProjetoNome ?? projects.find(p => p.id === t.origemProjetoId)?.nome ?? null, funcionalidadeId: t.funcionalidadeId ?? null })), [tasks, projects]); const subtasks = detail?.subtasks?.length ? detail.subtasks : dbSubtasks.map(s => ({ id: s.id, seq: s.seq, title: s.titulo, status: s.status, scope: s.scope, acceptanceCriteria: s.acceptanceCriteria, resultado: s.resultado, workspaceStatus: s.workspaceStatus, correctionForSubtaskId: s.correctionForSubtaskId })); const status = detail?.task?.status ?? selected?.status ?? ""; /** Honestidade da execução no detalhe: motor-detail tem prioridade sobre a linha de tarefas-com-status (ST3 pós-deploy). */ const runningHonestyAtual = ((detail?.task as { runningHonesty?: Task["runningHonesty"] } | undefined)?.runningHonesty ?? selected?.runningHonesty) ?? null; const semDonoNoDetalhe = isOwnerlessRunning({ status, runningHonesty: runningHonestyAtual }); const origemProjeto = (() => { const id = detail?.task?.origemProjetoId ?? selected?.origemProjetoId ?? null; const slug = detail?.task?.origemProjetoSlug ?? selected?.origemProjetoSlug ?? null; const nome = detail?.task?.origemProjetoNome ?? selected?.origemProjetoNome ?? projects.find(p => p.id === id)?.nome ?? null; const divergente = detail?.task?.origemDivergente ?? selected?.origemDivergente ?? (id != null && selected != null && id !== selected.projetoId); return id != null ? { id, slug, nome, divergente: divergente !== false } : null })(); const capacityWaitProjection = nextCapacityWait(detail?.task?.capacityWait ?? selected?.capacityWait ?? null, status); const canStart = status === "paused" || TASK_STATUS_STARTABLE.has(status); const canPause = TASK_STATUS_PAUSABLE.has(status)
  // Botão único Iniciar/Pausar (task-p2-1371/3): o fato de pausa efetiva é
  // `pausada` (derivada de `paused_at`, mesma fonte do backend — subtarefas
  // 1/2); sem afirmação explícita no estado, o status 'paused' é a projeção
  // equivalente. É este fato que decide QUAL dos dois estados o botão mostra
  // — nunca os dois simultâneos.
  const pausadaAtual = (detail?.task?.pausada ?? selected?.pausada) ?? status === "paused"
  // Desabilita apenas quando o status não é pausável NEM retomável (terminais).
  const podeAlternarPausa = canPause || canStart
  const execute = useCallback(async (action: "start" | "pause" | "resume" | "unlock" | "sanitize-session", id = selectedId) => {
    if (!bundle || id === "") return
    if (action === "sanitize-session" && !window.confirm("Arquivar a sessão atual do agente e preparar uma continuação com contexto limpo? O histórico será preservado. Depois, desbloqueie a tarefa para retomá-la.")) return
    setError(null)
    try {
      await bundle.http.request("POST", `/gerenteagentes/tarefas/${id}/${action}`, { auth: "access" })
      // A atualização da lista e do detalhe acontece via WebSocket (canal "map" e "task")
      // Não chama loadTasks() aqui — o evento task.status.changed atualizará o estado local.
    } catch (e) {
      setError(e instanceof Error ? e.message : `Erro ao ${action} a tarefa.`)
    }
  }, [bundle, selectedId])
  /**
   * Alternância otimista de pausa (task-p2-1371/3, botão único do header).
   * Ao clicar, inverte `pausada`/`pausedAt`/`status` NA HORA na lista e no
   * detalhe (mesmo padrão otimista de confirmarDeploy) — o botão troca de
   * estado e a bolinha acompanha sem esperar o POST nem o WebSocket. Em erro
   * do POST, reverte para o snapshot pré-clique e expõe a mensagem via
   * setError; a reconciliação definitiva continua vindo pelos canais "map"/
   * "task" (applyVisibleTaskFacts preserva o fato otimista). `start` é a ação
   * canônica de retomada: o backend trata tarefa com `paused_at` como resume
   * (limpa a pausa e chama /resume no motor), então nenhum segundo endpoint
   * precisa ser descoberto aqui.
   */
  const alternarPausa = useCallback(async (acao: "start" | "pause", id = selectedId) => {
    if (!bundle || id === "") return
    setError(null)
    const agora = new Date().toISOString()
    const listaAnterior = tasks.find(t => t.id === id) ?? null
    const detalheAnterior = detail?.task ?? null
    const proximaPausada = acao === "pause"
    const patch = <T extends { status: string; pausada?: boolean | null; pausedAt?: string | null }>(t: T): T => proximaPausada
      ? { ...t, pausada: true, pausedAt: t.pausedAt ?? agora, status: "paused" }
      // Retomada: a sequência confirmada pelo backend é paused → planned
      // (iniciarTarefa) — só fabrica status quando o atual é o fantasma da
      // pausa; demais status permanecem até o fato real chegar por WS.
      : { ...t, pausada: false, pausedAt: null, ...(t.status === "paused" ? { status: "planned" } : {}) }
    setTasks(prev => prev.map(t => t.id === id ? patch(t) : t))
    setDetail(prev => prev?.task ? { ...prev, task: patch(prev.task) } : prev)
    try {
      await bundle.http.request("POST", `/gerenteagentes/tarefas/${id}/${acao}`, { auth: "access" })
    } catch (e) {
      if (listaAnterior) setTasks(prev => prev.map(t => t.id === id ? { ...t, pausada: listaAnterior.pausada ?? null, pausedAt: listaAnterior.pausedAt ?? null, status: listaAnterior.status } : t))
      if (detalheAnterior) setDetail(prev => prev?.task ? { ...prev, task: { ...prev.task, pausada: detalheAnterior.pausada ?? null, pausedAt: detalheAnterior.pausedAt ?? null, status: detalheAnterior.status } } : prev)
      setError(e instanceof Error ? e.message : `Erro ao ${acao === "pause" ? "pausar" : "iniciar"} a tarefa.`)
    }
  }, [bundle, selectedId, tasks, detail])
  /**
   * Lote "Iniciar todas" do quadro Rascunhos (tarefa task-p2-1445): dispara a
   * ação canônica `start` (POST /tarefas/:id/start) para cada tarefa draft em
   * sequência — o backend trata pausada como resume e rascunho como enqueue.
   * A reconciliação visual vem pelos canais realtime (task.status.changed no
   * canal map); nenhum patch otimista é fabricado aqui.
   */
  const [loteDraftBusy, setLoteDraftBusy] = useState(false)
  const [loteDraftEnviados, setLoteDraftEnviados] = useState(0)
  const draftsPendentes = useMemo(() => tasks.filter(t => t.status === "draft"), [tasks])
  const iniciarTodasDrafts = useCallback(async () => {
    if (!bundle || loteDraftBusy) return
    setLoteDraftBusy(true)
    setError(null)
    setLoteDraftEnviados(0)
    let falhas = 0
    for (const t of draftsPendentes) {
      try { await bundle.http.request("POST", `/gerenteagentes/tarefas/${t.id}/start`, { auth: "access" }) } catch { falhas += 1 }
      setLoteDraftEnviados(n => n + 1)
    }
    setLoteDraftBusy(false)
    if (falhas > 0) setError(`${falhas} tarefa(s) em rascunho não puderam ser iniciadas.`)
  }, [bundle, loteDraftBusy, draftsPendentes])
  /**
   * Cancelamento imediato da tarefa. O motor interrompe a execução no próximo
   * ponto seguro e registra o evento em `tarefa_eventos` (trilha de auditoria).
   */
  const cancelarTarefa = useCallback(async (id: number) => {
    if (!bundle || acaoTarefa !== null) return
    if (!window.confirm("Cancelar esta tarefa imediatamente? A execução será interrompida.")) return
    const motivo = window.prompt("Motivo do cancelamento (opcional):")?.trim() || undefined
    setAcaoTarefa("cancel")
    setError(null)
    try {
      await bundle.http.request("POST", `/gerenteagentes/tarefas/${id}/cancel`, { body: { motivo }, auth: "access" })
      // A atualização acontece via WebSocket (evento task.status.changed no canal "map")
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao cancelar a tarefa.")
    } finally {
      setAcaoTarefa(null)
    }
  }, [bundle, acaoTarefa])
  /**
   * Exclusão definitiva da tarefa e dos dados operacionais vinculados
   * (subtarefas, sessões, eventos). Irreversível — exige confirmação explícita.
   */
  const excluirTarefa = useCallback(async (id: number) => {
    if (!bundle || acaoTarefa !== null) return
    if (!window.confirm("Excluir esta tarefa e seus dados operacionais? Esta ação não pode ser desfeita.")) return
    setAcaoTarefa("delete")
    setError(null)
    try {
      await bundle.http.request("DELETE", `/gerenteagentes/tarefas/${id}`, { auth: "access" })
      setDrawerOpen(false)
      setSelectedId("")
      // A atualização da lista acontece via WebSocket (evento task.deleted no canal "map")
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao excluir a tarefa.")
    } finally {
      setAcaoTarefa(null)
    }
  }, [bundle, acaoTarefa])
  /**
   * Registra formalmente a reversão de uma tarefa já entregue
   * (POST /gerenteagentes/tarefas/:id/reversoes — contrato da seq 2).
   * Apenas registra o fato: NÃO executa deploy, rollback nem qualquer
   * mutação git/enqueue. Motivo é obrigatório no cliente (sem motivo não
   * chama a API); commit/sha é opcional e validado como hex ≤64 antes do
   * envio. A reavaliação imediata dos outcomes das revisões acontece no
   * servidor (seq 3) a partir deste registro.
   */
  const registrarReversao = useCallback(async () => {
    if (!bundle || selectedId === "" || reversaoSaving) return
    const motivo = reversaoMotivo.trim()
    if (!motivo) { setReversaoError("Informe o motivo da reversão — ele é obrigatório."); return }
    const sha = reversaoCommitSha.trim()
    if (sha !== "" && !/^[0-9a-fA-F]{1,64}$/.test(sha)) { setReversaoError("commit/sha deve ser hexadecimal com até 64 caracteres."); return }
    setReversaoSaving(true)
    setReversaoError(null)
    try {
      const resultado = await bundle.http.request<{ id?: number; duplicado?: boolean }>("POST", `/gerenteagentes/tarefas/${selectedId}/reversoes`, { body: { motivo, ...(sha !== "" ? { commit_sha: sha } : {}) }, auth: "access" })
      const sufixo = typeof resultado?.id === "number" ? ` (registro #${resultado.id})` : ""
      setReversaoFeedback(resultado?.duplicado
        ? `Esta reversão já estava registrada${sufixo} — nada novo foi gravado.`
        : `Reversão registrada${sufixo}. A reavaliação dos outcomes das revisões desta tarefa será disparada no servidor.`)
      setReversaoOpen(false)
      setReversaoMotivo("")
      setReversaoCommitSha("")
    } catch (e) {
      setReversaoError(e instanceof Error ? e.message : "Erro ao registrar a reversão.")
    } finally {
      setReversaoSaving(false)
    }
  }, [bundle, selectedId, reversaoMotivo, reversaoCommitSha, reversaoSaving])
  const confirmarDeploy = useCallback(async (id: number) => {
    if (!bundle || !window.confirm("Confirmar que o deploy foi realizado com sucesso?")) return
    setError(null)
    setAcaoTarefa("confirm-deploy")
    try {
      await bundle.http.request("POST", `/gerenteagentes/tarefas/${id}/confirm-deploy`, { auth: "access" })
      // Otimista: move a bolinha e o cabeçalho na hora, sem esperar o WebSocket
      // (o backend agora publica task.status.changed no commit, mas a resposta
      // do próprio POST já é prova suficiente do fato).
      setTasks(prev => prev.map(t => t.id === id ? { ...t, status: "deployed" } : t))
      setDetail(prev => prev?.task ? { ...prev, task: { ...prev.task, status: "deployed" } } : prev)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao confirmar deploy.")
    } finally {
      setAcaoTarefa(null)
    }
  }, [bundle])
  /** Métricas agregadas da barra de telemetria (Camada 2d); recalcula a cada atualização da coleção via realtime/REST já existentes. */
  const telemetriaMapa = useMemo<TelemetriaMapa>(() => computarTelemetria(tasks), [tasks])

  const bulk = async (action: "pause-all" | "resume-all") => { if (!bundle) return; setBulkAction(action); setBulkMessage(null); try { const result = await bundle.http.request<MotorState>("POST", `/gerenteagentes/tarefas/${action}`, { auth: "access" }); setMotorActive(result.active); setBulkMessage(result.active ? "Motor ativado. Novas atividades voltarão a ser despachadas." : "Motor pausado. Atividades em andamento continuam; novas atividades serão adiadas."); } catch (e) { setBulkMessage(e instanceof Error ? e.message : "Não foi possível alterar o estado do Motor.") } finally { setBulkAction(null) } }
  const sendChat = async (modo: "normal" | "solicitar_pausa" = "normal") => { const text = chatInput.trim(); if (!bundle || selectedId === "" || !text || chatSending) return; if ([...chatInput].length > 8000) { setChatError("A mensagem deve conter no máximo 8.000 caracteres."); return } const id = selectedId; setChatSending(true); setChatWaiting(true); setChatError(null); try { await bundle.http.request("POST", `/gerenteagentes/tarefas/${id}/chat`, { body: { texto: text, modo }, auth: "access" }); if (selectedId === id) { setChatInput(""); await loadChat(id) } } catch (e) { if (selectedId === id) { setChatWaiting(false); setChatError(e instanceof Error ? e.message : "Não foi possível enviar a mensagem.") } } finally { setChatSending(false) } }
  const resumeInteraction = async () => { if (!bundle || selectedId === "") return; setChatSending(true); setChatError(null); try { await bundle.http.request("POST", `/gerenteagentes/tarefas/${selectedId}/interacao/retomar`, { auth: "access" }); await refreshSelected(selectedId) } catch (e) { setChatError(e instanceof Error ? e.message : "Não foi possível retomar a execução.") } finally { setChatSending(false) } }

  const renderHeaderActions = () => (
    <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
      {/* Botão único contextual (task-p2-1371/3): pausada → só "Iniciar";
          não pausada → só "Pausar". Exatamente um dos dois, sempre. */}
      {pausadaAtual ? (
        <Button size="small" variant="contained" startIcon={<PlayArrowRounded />} disabled={!podeAlternarPausa} onClick={() => void alternarPausa("start")} data-testid="header-btn-start">Iniciar</Button>
      ) : (
        <Button size="small" variant="outlined" startIcon={<PauseRounded />} disabled={!podeAlternarPausa} onClick={() => void alternarPausa("pause")} data-testid="header-btn-pause">Pausar</Button>
      )}
      <Button size="small" variant="outlined" startIcon={<LockOpenRounded />} disabled={status !== "blocked"} onClick={() => void execute("unlock")} data-testid="header-btn-unlock">Desbloquear</Button>
      <Tooltip title="Arquivar a sessão do agente e preparar uma continuação com contexto limpo"><span><Button size="small" variant="outlined" startIcon={<ReplayRounded />} disabled={TASK_STATUS_EXECUTING.has(status)} onClick={() => void execute("sanitize-session")} data-testid="header-btn-sanitize">Sanear sessão</Button></span></Tooltip>
      {status === "completed" && <span data-testid="header-btn-confirm-deploy"><Button size="small" color="success" variant="contained" startIcon={<LockOpenRounded />} disabled={acaoTarefa !== null} onClick={() => void confirmarDeploy(selected.id)} data-testid="btn-confirm-deploy">Confirmar Deploy</Button></span>}
      <span data-testid="header-btn-cancel"><Button size="small" color="error" variant="outlined" startIcon={<CloseRounded />} disabled={acaoTarefa !== null || FINAL_STATUSES.has(status) || status === "cancelled" || status === "closed"} onClick={() => void cancelarTarefa(selected.id)} data-testid="btn-cancel">Cancelar</Button></span>
      <span data-testid="header-btn-delete"><Button size="small" color="error" variant="text" startIcon={<DeleteRounded />} disabled={acaoTarefa !== null || TASK_STATUS_EXECUTING.has(status)} onClick={() => void excluirTarefa(selected.id)} data-testid="btn-delete">Excluir</Button></span>
      <Button size="small" variant="text" startIcon={<EditRounded />} onClick={() => setEditOpen(true)}>Editar</Button>
      <Button size="small" variant="text" startIcon={<PsychologyRounded />} onClick={() => void openSessions()}>Sessões</Button>
      {(detail?.exists || status === "completed") && <Button size="small" variant="text" startIcon={<CodeRounded />} onClick={() => setCodeViewerOpen(true)}>Ver código</Button>}
      {/* Ação discreta de registro formal de reversão — puramente aditiva; não dispara deploy. */}
      <Tooltip title="Registra que esta entrega foi revertida (não executa rollback nem deploy)"><span><Button size="small" variant="text" color="warning" startIcon={<UndoRounded />} disabled={selectedId === ""} onClick={() => { setReversaoError(null); setReversaoFeedback(null); setReversaoOpen(true) }} data-testid="btn-marcar-revertida">Marcar como revertida</Button></span></Tooltip>
    </Stack>
  )

  // ── Camada 2c: sub-abas execução/logs/chat com dados reais do V1 ──────────
  // As funções abaixo substituem os dois blocos inline (coluna larga e Drawer)
  // por uma única implementação por aba — a mesma ref/estado atende as duas
  // apresentações, que nunca montam juntas (comportamento preservado do V1).
  const renderChatTab = () => {
    const chatStart = Math.max(0, chat.length - chatWindow)
    const visibleChat = chat.slice(chatStart)
    return (
      <Stack spacing={1.5}>
        <Stack direction="row" spacing={.75} flexWrap="wrap" useFlexGap>
          <Chip size="small" color={status === "awaiting_interaction" ? "warning" : "default"} label={status === "awaiting_interaction" ? "Aguardando você" : chatWaiting ? "Checkpoint pendente" : "Pronto para conversar"} />
          {status !== "awaiting_interaction" && <Typography variant="caption" color="text.secondary" sx={{ alignSelf: "center" }}>Mensagens durante a execução serão entregues no próximo checkpoint seguro.</Typography>}
        </Stack>
        <Box ref={chatHistoryRef} data-testid="operation-chat-history" onScroll={handleChatScroll} sx={{ minHeight: 160, maxHeight: isWideScreen ? "40vh" : "55vh", overflow: "auto", display: "flex", flexDirection: "column", gap: 1, p: 1, bgcolor: COCKPIT_TASK_DETAIL.chatHistory.background, border: COCKPIT_TASK_DETAIL.chatHistory.border, borderRadius: 2 }}>
          {chatStart > 0 && <Typography variant="caption" display="block" align="center" data-testid="operation-chat-cursor" sx={{ fontFamily: "monospace", color: COCKPIT_SPLIT_PANEL.tab.text }}>Exibindo as {visibleChat.length} mensagens mais recentes de {chat.length} — role para cima para abrir as anteriores.</Typography>}
          {chatLoading && <CircularProgress size={22} />}
          {chatError && <Alert severity="error">{chatError}</Alert>}
          {!chatLoading && !chat.length && !chatError && <Typography color="text.secondary" align="center">Nenhuma mensagem ainda.</Typography>}
          {visibleChat.map(message => {
            const isAgent = AGENT_CHAT_ROLES.includes(message.role)
            const delivery = chatDeliveryLabel(message)
            return (
              <Box key={message.id} data-testid={`operation-chat-message-${message.id}`} sx={{ alignSelf: isAgent ? "flex-start" : "flex-end", maxWidth: "90%", px: 1.5, pt: 1, pb: .75, borderRadius: 2, ...(isAgent ? { borderTopLeftRadius: 4, bgcolor: COCKPIT_TASK_DETAIL.chatBubbleAgent.background, border: COCKPIT_TASK_DETAIL.chatBubbleAgent.border, color: COCKPIT_TASK_DETAIL.chatBubbleAgent.color } : { borderTopRightRadius: 4, background: CHAT_GRADIENT_USER, border: COCKPIT_TASK_DETAIL.chatBubbleUser.border, color: COCKPIT_TASK_DETAIL.chatBubbleUser.color }) }}>
                <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{normalizeChatContent(message.texto)}</Typography>
                <Typography variant="caption" component="div" data-testid={`operation-chat-meta-${message.id}`} sx={{ fontFamily: "monospace", fontSize: 10, mt: .5, textAlign: isAgent ? "left" : "right", color: isAgent ? COCKPIT_TASK_DETAIL.chatBubbleAgent.meta : COCKPIT_TASK_DETAIL.chatBubbleUser.meta }}>
                  {formatarDataHora(message.createdAt, timezone)} · {isAgent ? "Agente" : "Você"}{delivery && <Box component="span" data-testid={`operation-chat-delivery-${message.id}`} sx={{ color: delivery.color, ml: .5 }}>· {delivery.text}</Box>}
                </Typography>
              </Box>
            )
          })}
        </Box>
        {chatWaiting && <Typography variant="caption" color="text.secondary">Mensagem aguardando resposta do agente…</Typography>}
        {realtime !== "open" && <Typography variant="caption" color="warning.main">Tempo real indisponível; tentando reconectar…</Typography>}
        <Stack direction="row" spacing={1} alignItems="flex-start">
          <TextField fullWidth multiline minRows={2} maxRows={5} placeholder="Conversar com o agente…" value={chatInput} disabled={chatSending} onChange={e => setChatInput(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void sendChat() } }} inputProps={{ "data-testid": "operation-chat-input" }} helperText={`${[...chatInput].length}/8000 · Ctrl+Enter para enviar`} />
          <Stack spacing={.75}>
            <Button variant="contained" disabled={!chatInput.trim() || chatSending} onClick={() => void sendChat()} startIcon={chatSending ? <CircularProgress size={16} /> : <SendRounded />}>Enviar</Button>
            <Button size="small" variant="outlined" disabled={!chatInput.trim() || chatSending || status === "awaiting_interaction"} onClick={() => void sendChat("solicitar_pausa")} startIcon={<PauseRounded />}>Pausar e conversar</Button>
            {status === "awaiting_interaction" && <Button size="small" variant="outlined" disabled={chatSending} onClick={() => void resumeInteraction()} startIcon={<ReplayRounded />}>Retomar execução</Button>}
          </Stack>
        </Stack>
      </Stack>
    )
  }

  const renderLogsTab = () => {
    // "Atividade & Logs" do cockpit com dados reais: linhas vindas de
    // GET /tarefas/:id/operacoes-motor e toggle de limpeza de ruído
    // (motor.activity.updated/heartbeat) no padrão da maquete.
    const visibleOperations = logsCleanNoise ? operations.filter(operation => !isActivityNoiseOperation(operation)) : operations
    const hiddenCount = operations.length - visibleOperations.length
    return (
      <Stack spacing={.75}>
        <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between" flexWrap="wrap" useFlexGap>
          <Typography variant="caption" color="text.secondary">Eventos do Motor v3 desta tarefa — {operations.length} registro(s){hiddenCount ? `, ${hiddenCount} oculto(s) pela limpeza de ruído` : ""}.</Typography>
          <FormControlLabel data-testid="operation-logs-noise-toggle" control={<Checkbox size="small" checked={logsCleanNoise} onChange={event => setLogsCleanNoise(event.target.checked)} inputProps={{ "aria-label": "Limpar ruído de eventos" }} />} label={<Typography variant="caption" sx={{ alignSelf: "center" }}>Limpar ruído de eventos (<Box component="span" sx={{ fontFamily: "monospace", fontSize: 10, color: COCKPIT_SPLIT_PANEL.tab.text }}>motor.activity.updated</Box>)</Typography>} />
        </Stack>
        {visibleOperations.map(operation => (
          <Box key={`${operation.operationId}-${operation.sequence}`} data-testid={`operation-log-row-${operation.operationId}-${operation.sequence}`} sx={{ px: 1.25, py: 1, borderBottom: COCKPIT_TASK_DETAIL.log.rowBorder }}>
            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
              <Typography variant="caption" sx={{ fontFamily: "monospace", color: COCKPIT_TASK_DETAIL.log.timestamp }}>{formatarDataHora(operation.createdAt, timezone)}</Typography>
              <Chip size="small" label={`${operation.phase} / ${operation.outcome}`} sx={{ height: "auto", borderRadius: "999px", bgcolor: COCKPIT_TASK_DETAIL.logChip.background, color: COCKPIT_TASK_DETAIL.logChip.color, "& .MuiChip-label": { px: 1, fontSize: 11, fontFamily: "monospace" } }} />
              <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>{operation.commandCode ?? operation.messageType}{operation.actionCode ? ` → ${operation.actionCode}` : ""}{operation.primitiveCode ? ` → ${operation.primitiveCode}` : ""}</Typography>
            </Stack>
            {operation.policyCode && <Typography variant="caption" display="block">Política: {operation.policyCode} v{operation.policyVersion ?? 1}</Typography>}
            {operation.reasonCode && <Typography variant="caption" display="block" color="warning.main">Motivo: {operation.reasonCode}</Typography>}
            {operation.resultJson && <Typography variant="caption" display="block" color="text.secondary">{JSON.stringify(operation.resultJson).slice(0, 300)}</Typography>}
          </Box>
        ))}
        {!visibleOperations.length && <Typography color="text.secondary">{operations.length ? "Nenhum evento além do ruído de atividade." : "Nenhuma operação do Motor v3 registrada."}</Typography>}
      </Stack>
    )
  }

  const renderHistoryTab = () => (
    <Stack spacing={.75}>{(detail?.events ?? []).slice().reverse().map((event, index) => <Typography key={`${event.at}-${index}`} variant="body2" sx={{ borderBottom: COCKPIT_TASK_DETAIL.log.eventBorder, pb: .5 }}>{formatarDataHora(event.at, timezone)} · {eventLabel(event.type)}</Typography>)}{!detail?.events?.length && <Typography color="text.secondary">Nenhum histórico disponível.</Typography>}</Stack>
  )

  const renderExecutionTab = () => (
    <Stack spacing={1}>{subtasks.map(sub => <Paper key={sub.seq} variant="outlined" sx={{ p: 1.25 }}><Stack direction="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" useFlexGap sx={{ rowGap: 0.5 }}><Box sx={{ flex: 1, minWidth: 0 }}><Typography variant="body2" fontWeight={600} sx={{ overflowWrap: "anywhere" }}>{sub.seq}. {sub.id != null ? `[#${sub.id}] ` : ""}{sub.title}</Typography>{sub.scope && <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>{sub.scope}</Typography>}<Typography variant="caption" display="block" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>Critérios: {criteria(sub.acceptanceCriteria).length} · Entregas: {sub.deliverCount ?? 0}{sub.workspaceStatus ? ` · Workspace: ${sub.workspaceStatus}` : ""}</Typography></Box><Stack direction="row" spacing={.5} alignItems="center" flexShrink={0} sx={{ ml: "auto" }}><Chip size="small" label={taskStatusLabel(sub.status)} color={taskStatusColor(sub.status)} />{sub.deliveryHistory?.length ? <IconButton size="small" aria-label="Ver histórico de entregas" onClick={() => setExpandedHistory(old => { const next = new Set(old); if (next.has(sub.seq)) next.delete(sub.seq); else next.add(sub.seq); return next })}>{expandedHistory.has(sub.seq) ? <ExpandLessRounded /> : <ExpandMoreRounded />}</IconButton> : null}<IconButton size="small" aria-label={`Editar subtarefa ${sub.seq}`} onClick={() => { const db = dbSubtasks.find(item => item.seq === sub.seq); if (db) { setEditingSub(db); setEditSubError(null); setEditSubOpen(true) } }}><EditRounded /></IconButton><IconButton size="small" aria-label={`Visualizar sessão da subtarefa ${sub.seq}`} onClick={() => void openSessions(sub)}><VisibilityRounded /></IconButton></Stack></Stack>{renderSubtaskExecutionInfo(sub)}{expandedHistory.has(sub.seq) && sub.deliveryHistory?.map(h => <Typography key={h.id} variant="caption" display="block" sx={{ mt: .5 }}>{h.deliverNumber}. {eventLabel(h.eventType)} · {h.model ?? "—"} · {h.reason ?? "sem motivo"}</Typography>)}</Paper>)}{!subtasks.length && <Typography color="text.secondary">Nenhuma subtarefa disponível.</Typography>}</Stack>
  )

  const renderSummaryTab = () => {
    const blockInfo = detail?.task?.blockInfo
    const conflictData = detail?.task?.promotionConflictAnalysis
    const isMergeConflict = blockInfo?.kind === 'merge_conflict' && conflictData
    // Dependências da tarefa exibidas no resumo (tarefa 1120). Fonte preferencial:
    // `detail?.task?.dependencias` (motor-detail já traz id+título+status). Fallback:
    // resolver `dependsOnTaskIds` (detalhe ou lista local) contra `tasks`; id que
    // não está na lista carregada exibe apenas `#<id>`. Sem dependências: sem bloco.
    const dependenciasDetalhe = detail?.task?.dependencias
    const dependencias: Array<{ id: number; titulo: string }> = Array.isArray(dependenciasDetalhe) && dependenciasDetalhe.length > 0
      ? dependenciasDetalhe.map((d) => ({ id: Number(d.id), titulo: d.titulo }))
      : (() => {
          const ids = [...new Set([...(detail?.task?.dependsOnTaskIds ?? []), ...(selected.dependsOnTaskIds ?? [])].map(Number).filter((n) => Number.isSafeInteger(n) && n > 0 && n !== selected.id))].sort((a, b) => a - b)
          return ids.map((id) => ({ id, titulo: tasks.find((t) => Number(t.id) === id)?.titulo ?? "" }))
        })()
    // Bloco "Propriedades" (task-p2-1371/5): fatos persistidos antes invisíveis
    // (subtarefa 1 normalizou em tarefas-com-status e motor-detail). Precedência
    // detalhe → lista, a mesma dos demais blocos do resumo; sem chamada nova.
    // `pausada` reflete o clique otimista do botão único (subtarefa 3) e a fonte
    // canônica do backend (`paused_at != null`). Campos com exibição própria
    // (dependências, projeto de origem, status, descrição) não se duplicam aqui.
    const factPausada = detail?.task?.pausada ?? selected?.pausada ?? null
    const factPausedAt = detail?.task?.pausedAt ?? selected?.pausedAt ?? null
    const pausadaExibida = factPausada ?? status === "paused"
    const autoStartExibido = detail?.task?.autoStart ?? selected?.autoStart ?? null
    const urgenteExibido = detail?.task?.urgente ?? selected?.urgente ?? null
    const maxReworkExibido = detail?.task?.maxRework ?? selected?.maxRework ?? null
    const hardTimeoutExibido = detail?.task?.hardTimeoutMs ?? selected?.hardTimeoutMs ?? null
    const bootRetryExibido = detail?.task?.bootRetryCount ?? selected?.bootRetryCount ?? null
    const externalIdExibido = detail?.task?.externalId ?? selected?.externalId ?? null
    const tipoExibido = detail?.task?.tipo ?? selected?.tipo ?? null
    const funcionalidadeIdExibida = detail?.task?.funcionalidadeId ?? selected?.funcionalidadeId ?? null
    // Nome da funcionalidade vem do estado já carregado por loadTasks (GET
    // /funcionalidades); id sem nome resolvido exibe `#<id>` em vez de sumir.
    const funcionalidadeExibida = funcionalidadeIdExibida != null
      ? funcionalidades.find((fn) => Number(fn.id) === Number(funcionalidadeIdExibida))?.nome ?? `#${funcionalidadeIdExibida}`
      : null
    const simNao = (valor: boolean | null) => valor == null ? "—" : valor ? "Sim" : "Não"

    return (
      <Stack spacing={1.5}>
        <Typography color="text.secondary" sx={{ whiteSpace: "pre-wrap" }}>{selected.descricao || detail?.task?.descricao || "Sem descrição"}</Typography>
        {dependencias.length > 0 && (
          <Stack spacing={0.5} component="ul" sx={{ m: 0, listStyle: "none", p: 0 }} data-testid="task-dependencies">
            <Typography variant="caption" color="text.secondary">Depende das tarefas:</Typography>
            {dependencias.map((d) => (
              <li key={d.id} style={{ listStyle: "none" }}>
                <Typography variant="body2" sx={{ overflowWrap: "anywhere" }} data-testid={`task-dependency-${d.id}`}>#{d.id} {d.titulo}</Typography>
              </li>
            ))}
          </Stack>
        )}
        <Paper variant="outlined" sx={{ p: 1.25 }} data-testid="task-propriedades">
          <Typography variant="subtitle2" fontWeight={700} sx={{ mb: .75 }}>Propriedades da tarefa</Typography>
          <Stack direction="row" spacing={.5} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: .5 }}>
            <Tooltip title={pausadaExibida && factPausedAt ? `Pausada desde ${formatarDataHora(factPausedAt, timezone)}`: "Estado derivado de paused_at (fonte única do backend)"}>
              <Chip size="small" data-testid="task-prop-pausada" color={pausadaExibida ? "warning" : "default"} label={pausadaExibida ? `Pausada${factPausedAt ? ` desde ${formatarDataHora(factPausedAt, timezone)}` : ""}` : "Não pausada"} />
            </Tooltip>
            <Chip size="small" variant="outlined" data-testid="task-prop-autostart" label={`Início automático: ${simNao(autoStartExibido)}`} />
            <Chip size="small" data-testid="task-prop-urgente" variant={urgenteExibido ? "filled" : "outlined"} color={urgenteExibido ? "error" : "default"} label={`Urgente: ${simNao(urgenteExibido)}`} />
            <Chip size="small" variant="outlined" data-testid="task-prop-tipo" label={`Tipo: ${tipoExibido ?? "—"}`} />
          </Stack>
          <Stack direction="row" spacing={.5} alignItems="center" flexWrap="wrap" useFlexGap>
            <Tooltip title="Limite de tentativas de retrabalho por subtarefa (max_rework)">
              <Chip size="small" variant="outlined" data-testid="task-prop-max-rework" label={`Máx. de retrabalho: ${maxReworkExibido ?? "—"}`} />
            </Tooltip>
            <Tooltip title="Tempo máximo rígido por execução (hard_timeout_ms)">
              <Chip size="small" variant="outlined" data-testid="task-prop-hard-timeout" label={`Timeout rígido: ${hardTimeoutExibido != null ? formatDuration(hardTimeoutExibido / 1000) : "—"}`} />
            </Tooltip>
            <Chip size="small" data-testid="task-prop-boot" variant={(bootRetryExibido ?? 0) > 0 ? "filled" : "outlined"} color={(bootRetryExibido ?? 0) > 0 ? "warning" : "default"} label={`Tentativas de boot: ${bootRetryExibido ?? 0}`} />
            <Chip size="small" variant="outlined" data-testid="task-prop-funcionalidade" label={`Funcionalidade: ${funcionalidadeExibida ?? "—"}`} />
            <Chip size="small" variant="outlined" data-testid="task-prop-external-id" sx={{ "& .MuiChip-label": { fontFamily: "monospace" } }} label={`ID externo: ${externalIdExibido || "—"}`} />
          </Stack>
          <Typography variant="caption" display="block" color="text.secondary" data-testid="task-prop-datas" sx={{ mt: .5 }}>
            Criada em {selected?.createdAt ? formatarDataHora(selected.createdAt, timezone) : "—"} · Atualizada em {selected?.updatedAt ? formatarDataHora(selected.updatedAt, timezone) : "—"}
          </Typography>
        </Paper>
        {blockInfo && !isMergeConflict && <Alert severity="error"><b>Bloqueio:</b> {blockInfo.excerpt || blockInfo.kind || detail?.task?.errorMessage}</Alert>}
        {isMergeConflict && conflictData && (
          <Alert severity="error" sx={{ p: 1.5 }}>
            <Typography variant="subtitle2" gutterBottom>
              <strong>Conflito de merge detectado no deploy</strong>
            </Typography>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              <strong>O que aconteceu:</strong> O motor tentou promover o commit para a branch {conflictData.baseBranch}, mas encontrou conflitos reais com mudanças na base.
            </Typography>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              <strong>Etapa:</strong> Promoção para branch de integração (git merge)
            </Typography>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              <strong>Branch de origem:</strong> <code>{conflictData.taskBranch}</code>
            </Typography>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              <strong>Branch de destino:</strong> <code>{conflictData.baseBranch}</code>
            </Typography>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              <strong>Commit da tarefa:</strong> <code>{conflictData.taskCommit.slice(0, 8)}</code>
            </Typography>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              <strong>Arquivos conflitantes ({conflictData.conflictFiles.length}):</strong>
            </Typography>
            <Box component="ul" sx={{ ml: 2, mt: 0.5, mb: 0.5 }}>
              {conflictData.conflictFiles.map((file) => (
                <Box component="li" key={file}>
                  <Typography variant="caption" component="code" sx={{ fontSize: '0.7rem' }}>{file}</Typography>
                </Box>
              ))}
            </Box>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              <strong>Ação necessária:</strong> Rebase ou merge manual da branch {conflictData.baseBranch} na branch de trabalho, resolvendo os conflitos nos arquivos listados.
            </Typography>
            <Button
              size="small"
              variant="outlined"
              startIcon={<CodeRounded />}
              onClick={() => setCodeViewerOpen(true)}
              sx={{ mt: 1 }}
            >
              Ver Conflitos
            </Button>
          </Alert>
        )}
        {detail && !detail.exists && <Alert severity="info">{detail.message ?? "Tarefa ainda não enviada ao motor."}</Alert>}
        {taskSolucoes.length > 0 && (
          <Paper variant="outlined" sx={{ p: 1.25 }} data-testid="monitor-solucoes-section">
            <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 0.75 }}>
              <Typography variant="subtitle2" fontWeight={700}>Resolvido pelo Monitor</Typography>
              <Chip size="small" color="success" label={`${taskSolucoes.length} soluç${taskSolucoes.length === 1 ? "ão" : "ões"}`} data-testid="monitor-solucoes-badge" />
            </Stack>
            <Stack spacing={0.75}>
              {taskSolucoes.map((item, index) => {
                const key = String(solucaoField(item, "id") ?? index)
                const solutionId = solucaoField(item, "solution_id")
                const usedExisting = solucaoBoolean(item, "used_existing")
                // Semântica documentada em `contarResolucoesAnteriores`: contagem da classe
                // EXCLUINDO a ocorrência atual (decisão explícita da tarefa).
                const resolvedCount = contarResolucoesAnteriores(item)
                const agent = String(solucaoField(item, "resolved_by_agent") ?? solucaoField(item, "agent_name") ?? "")
                const model = String(solucaoField(item, "resolved_by_model") ?? solucaoField(item, "model") ?? "")
                const appliedAt = solucaoField(item, "applied_at") as string | Date | null | undefined
                const subtaskId = solucaoField(item, "subtask_id")
                const category = solucaoField(item, "category")
                return (
                  <Box key={key} data-testid={`monitor-solucao-${key}`} sx={{ borderTop: 1, borderColor: "divider", pt: 0.75 }}>
                    <Stack direction="row" spacing={0.5} alignItems="center" flexWrap="wrap" useFlexGap>
                      <Chip size="small" variant="outlined" label={`catálogo #${solutionId ?? "—"}`} data-testid={`monitor-solucao-catalogo-${key}`} />
                      {category ? <Chip size="small" variant="outlined" label={String(category)} /> : null}
                      {usedExisting && resolvedCount > 0 && (
                        <Chip size="small" color="info" label={`já resolvia este problema ${resolvedCount} ${resolvedCount === 1 ? "vez" : "vezes"}`} data-testid={`monitor-solucao-reuso-${key}`} />
                      )}
                    </Stack>
                    <Typography variant="body2" sx={{ mt: 0.25, overflowWrap: "anywhere" }} data-testid={`monitor-solucao-resumo-${key}`}>{String(solucaoField(item, "solution_summary") ?? "—")}</Typography>
                    <Typography variant="caption" display="block" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                      Erro: {String(solucaoField(item, "error_summary") ?? "—")}
                      {subtaskId != null && subtaskId !== "" ? ` · subtarefa #${subtaskId}` : ""}
                      {agent ? ` · ${agent}` : ""}
                      {model ? ` · ${model}` : ""}
                      {appliedAt ? ` · ${formatarDataHora(appliedAt, timezone)}` : ""}
                    </Typography>
                  </Box>
                )
              })}
            </Stack>
          </Paper>
        )}
      </Stack>
    )
  }

  const formatDuration = (seconds: number) => {
    const value = Math.max(0, Math.round(seconds))
    if (value >= 3600) return `${Math.floor(value / 3600)}h ${Math.floor((value % 3600) / 60)}min`
    if (value >= 60) return `${Math.floor(value / 60)}min`
    return `${value}s`
  }

  const renderDurationsTab = () => {
    if (durationsLoading) return <Stack alignItems="center" spacing={1} sx={{ py: 3 }}><CircularProgress size={24} /><Typography color="text.secondary">Carregando durações…</Typography></Stack>
    if (durationsError) return <Alert severity="error">{durationsError}</Alert>
    if (!durations) return <Typography color="text.secondary">Nenhuma duração disponível.</Typography>
    const total = Math.max(0, durations.totalSegundos)
    return <Stack spacing={1.5} data-testid="operation-durations">
      <Typography variant="subtitle1" fontWeight={700}>Total: {formatDuration(total)}</Typography>
      {!durations.atividades.length && <Typography color="text.secondary">Nenhuma atividade registrada.</Typography>}
      {durations.atividades.map(activity => {
        const width = total > 0 ? Math.min(100, Math.max(0, activity.segundos / total * 100)) : 0
        // task-p2-1274: o bloco 'IA programando' passa a listar uma linha por subtarefa
        // (contrato estruturado da subtarefa 1). Sem o campo (contrato antigo/erro), o
        // tooltip degrada para os intervalos atuais.
        const subtarefas = activity.tipo === "desenvolvimento_ia" ? (activity.subtarefas ?? []) : []
        const intervalos = activity.intervalos ?? []
        const tooltipTitle = subtarefas.length
          ? <Stack spacing={.5} sx={{ p: .5, maxWidth: 360 }}>{subtarefas.map(sub => <Typography key={`sub-${sub.seq}`} variant="caption">subtarefa #{sub.seq}{sub.titulo ? ` — ${sub.titulo}` : ""} · {formatDuration(sub.segundos)} · {sub.inicio ? formatarDataHora(sub.inicio, timezone) : "sem início"} → {sub.fim ? formatarDataHora(sub.fim, timezone) : sub.emAndamento ? "agora" : "sem fim"}{sub.modelo ? ` · modelo ${sub.modelo}` : ""}{sub.estimado ? " · estimado" : ""}{sub.emAndamento ? " · em andamento" : ""}</Typography>)}</Stack>
          : <Stack spacing={.5} sx={{ p: .5, maxWidth: 360 }}>{intervalos.length ? intervalos.map((interval, index) => <Typography key={`${interval.inicio}-${index}`} variant="caption">{formatarDataHora(interval.inicio, timezone)} → {interval.fim ? formatarDataHora(interval.fim, timezone) : "agora"}{interval.detalhe ? ` · ${interval.detalhe}` : ""}{interval.phase ? ` · phase: ${interval.phase}` : ""}{interval.subtarefa ? ` · subtarefa: ${interval.subtarefa}` : ""}{interval.estimado ? " · estimado" : ""}{interval.emAndamento ? " · em andamento" : ""}</Typography>) : <Typography variant="caption">Nenhum intervalo detalhado.</Typography>}</Stack>
        return <Tooltip key={activity.tipo} arrow placement="top" title={tooltipTitle}>
          <Box sx={{ cursor: (subtarefas.length || intervalos.length) ? "help" : "default" }}>
            <Stack direction="row" justifyContent="space-between" spacing={1} sx={{ mb: .5 }}>
              <Typography variant="body2">{activity.rotulo}</Typography>
              <Typography variant="body2" fontWeight={600}>{formatDuration(activity.segundos)}</Typography>
            </Stack>
            <LinearProgress variant="determinate" value={width} aria-label={`${activity.rotulo}: ${formatDuration(activity.segundos)}`} />
          </Box>
        </Tooltip>
      })}
    </Stack>
  }

  // Seção discreta de calibração da revisão (task-p2-1237, subtarefa 3): só
  // componentes da biblioteca global/MUI já usados no projeto; recolhida por
  // padrão; estados loading/erro/vazio explícitos.
  const renderCalibracaoRevisaoSection = () => {
    const temDados = !!calibracaoRevisao && (calibracaoRevisao.itens.length > 0 || calibracaoRevisao.distribuicaoRodadas.length > 0)
    return (
      <Paper variant="outlined" sx={{ p: 1.25 }} data-testid="calibracao-revisao-section">
        <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle2">Calibração da revisão</Typography>
            <Typography variant="caption" color="text.secondary">
              Rodadas, vereditos, penalidades (−{REVIEW_PENALIDADES.porCitacaoFantasma}/−{REVIEW_PENALIDADES.porCriterioFaltante}/−{REVIEW_PENALIDADES.esforcoImplausivel}), score vs desfecho e fail-opens — insumo para ajustar limiar e penalidades. Somente leitura.
            </Typography>
          </Box>
          <Stack direction="row" spacing={1} alignItems="center" flexShrink={0}>
            {calibracaoRevisaoLoading && <CircularProgress size={18} aria-label="Carregando calibração da revisão" data-testid="calibracao-revisao-loading" />}
            {!calibracaoRevisaoLoading && calibracaoRevisaoError && <Typography variant="caption" color="warning.main" data-testid="calibracao-revisao-header-error">erro ao carregar</Typography>}
            {!calibracaoRevisaoLoading && !calibracaoRevisaoError && temDados && <Chip size="small" variant="outlined" data-testid="calibracao-revisao-badge" label={`${calibracaoRevisao!.itens.length} grupo(s)`} />}
            <IconButton size="small" aria-label={calibracaoRevisaoOpen ? "Ocultar métricas de calibração da revisão" : "Mostrar métricas de calibração da revisão"} data-testid="calibracao-revisao-toggle" onClick={() => setCalibracaoRevisaoOpen(open => !open)}>
              {calibracaoRevisaoOpen ? <ExpandLessRounded /> : <ExpandMoreRounded />}
            </IconButton>
          </Stack>
        </Stack>
        {calibracaoRevisaoOpen && <Box sx={{ mt: 1.25, display: "grid", gap: 1.5 }}>
          {calibracaoRevisaoError && <Alert severity="error" data-testid="calibracao-revisao-error">{calibracaoRevisaoError}</Alert>}
          {!calibracaoRevisaoError && calibracaoRevisaoLoading && <Stack alignItems="center" sx={{ py: 2 }}><CircularProgress size={24} /></Stack>}
          {!calibracaoRevisaoError && !calibracaoRevisaoLoading && !temDados && <Alert severity="info" data-testid="calibracao-revisao-empty">Nenhuma opinião de revisão registrada ainda — as métricas aparecem quando houver dados em motor_subtask_reviews.</Alert>}
          {!calibracaoRevisaoError && !calibracaoRevisaoLoading && temDados && <>
            <Box sx={{ overflowX: "auto" }}>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>Rodadas e vereditos por funcionalidade</Typography>
              <Table size="small" data-testid="calibracao-revisao-tabela-vereditos">
                <TableHead>
                  <TableRow>
                    <TableCell>Funcionalidade</TableCell>
                    <TableCell align="right">Opiniões</TableCell>
                    <TableCell align="right">Rodadas</TableCell>
                    <TableCell align="right">Média rodadas/tarefa</TableCell>
                    <TableCell align="right">Aceite</TableCell>
                    <TableCell align="right">Reprovado</TableCell>
                    <TableCell align="right">Indisponível</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {calibracaoRevisao!.itens.map((item, index) => (
                    <TableRow key={`ver-${item.funcionalidade}`} hover data-testid={`calibracao-revisao-row-${index}`}>
                      <TableCell>{item.funcionalidade}</TableCell>
                      <TableCell align="right">{item.opinioes}</TableCell>
                      <TableCell align="right">{item.rodadas}</TableCell>
                      <TableCell align="right">{formatarMediaNumerica(item.mediaRodadasPorTarefa)}</TableCell>
                      <TableCell align="right">{formatarPercent(item.taxaAceite)}</TableCell>
                      <TableCell align="right">{formatarPercent(item.taxaReprovacao)}</TableCell>
                      <TableCell align="right">{formatarPercent(item.taxaIndisponivel)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
            <Box sx={{ overflowX: "auto" }}>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>Penalidades por tipo e score médio vs desfecho real</Typography>
              <Table size="small" data-testid="calibracao-revisao-tabela-penalidades">
                <TableHead>
                  <TableRow>
                    <TableCell>Funcionalidade</TableCell>
                    <TableCell align="right">Citações fantasma (−{REVIEW_PENALIDADES.porCitacaoFantasma}/ocorr.)</TableCell>
                    <TableCell align="right">Critérios faltantes (−{REVIEW_PENALIDADES.porCriterioFaltante}/ocorr.)</TableCell>
                    <TableCell align="right">Esforço implausível (−{REVIEW_PENALIDADES.esforcoImplausivel}/ocorr.)</TableCell>
                    <TableCell align="right">Total</TableCell>
                    <TableCell align="right">Score médio</TableCell>
                    <TableCell align="right">Score survived</TableCell>
                    <TableCell align="right">Score regressed</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {calibracaoRevisao!.itens.map(item => (
                    <TableRow key={`pen-${item.funcionalidade}`} hover>
                      <TableCell>{item.funcionalidade}</TableCell>
                      <TableCell align="right">{formatarPenalidadeRevisao(item.penalidades.citacoesFantasma)}</TableCell>
                      <TableCell align="right">{formatarPenalidadeRevisao(item.penalidades.criteriosFaltantes)}</TableCell>
                      <TableCell align="right">{formatarPenalidadeRevisao(item.penalidades.esforcoImplausivel)}</TableCell>
                      <TableCell align="right">{item.penalidades.totalPontos === 0 ? "—" : `−${item.penalidades.totalPontos}`}</TableCell>
                      <TableCell align="right">{formatarMediaNumerica(item.scores.medio)}</TableCell>
                      <TableCell align="right">{formatarMediaNumerica(item.scores.medioSurvived)}</TableCell>
                      <TableCell align="right">{formatarMediaNumerica(item.scores.medioRegressed)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
            <Box sx={{ overflowX: "auto" }}>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>Desfecho real e fail-open por aviso</Typography>
              <Table size="small" data-testid="calibracao-revisao-tabela-desfecho">
                <TableHead>
                  <TableRow>
                    <TableCell>Funcionalidade</TableCell>
                    <TableCell align="right">Survived</TableCell>
                    <TableCell align="right">Regressed</TableCell>
                    <TableCell align="right">Pendente</TableCell>
                    <TableCell align="right">Indisponíveis</TableCell>
                    <TableCell align="right">Segunda opinião</TableCell>
                    <TableCell align="right">Baixa confiança</TableCell>
                    <TableCell align="right">Mono-modelo</TableCell>
                    <TableCell align="right">S/ justificativa</TableCell>
                    <TableCell align="right">Capacity wait</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {calibracaoRevisao!.itens.map(item => (
                    <TableRow key={`dfo-${item.funcionalidade}`} hover>
                      <TableCell>{item.funcionalidade}</TableCell>
                      <TableCell align="right">{item.scores.survived}</TableCell>
                      <TableCell align="right">{item.scores.regressed}</TableCell>
                      <TableCell align="right">{item.scores.outcomePendente}</TableCell>
                      <TableCell align="right">{item.failOpen.unavailable}</TableCell>
                      <TableCell align="right">{item.failOpen.porAviso.secondOpinionUnavailable}</TableCell>
                      <TableCell align="right">{item.failOpen.porAviso.baixaConfiancaAmbas}</TableCell>
                      <TableCell align="right">{item.failOpen.porAviso.singleModelChain}</TableCell>
                      <TableCell align="right">{item.failOpen.porAviso.justificativaAusente}</TableCell>
                      <TableCell align="right">{item.failOpen.porAviso.reviewCapacityWait}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
            {calibracaoRevisao!.distribuicaoRodadas.length > 0 && <Box sx={{ overflowX: "auto" }}>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>Histograma de rodadas por tarefa</Typography>
              <Table size="small" data-testid="calibracao-revisao-tabela-histograma">
                <TableHead>
                  <TableRow>
                    <TableCell>Funcionalidade</TableCell>
                    <TableCell align="right">Rodadas</TableCell>
                    <TableCell align="right">Tarefas</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {calibracaoRevisao!.distribuicaoRodadas.map(item => (
                    <TableRow key={`hist-${item.funcionalidade}-${item.rodadas}`} hover>
                      <TableCell>{item.funcionalidade}</TableCell>
                      <TableCell align="right">{item.rodadas}</TableCell>
                      <TableCell align="right">{item.tarefas}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>}
          </>}
        </Box>}
      </Paper>
    )
  }

  // Seção de calibração da revisão DE PLANO (task-p2-1402 subtarefa 5): mesmo
  // padrão colapsável da seção irmã acima — toggle + seletor de período que
  // refaz a query; resumo numérico, distribuição por tipo de mudança e tabela
  // por modelo. Sem dashboard novo; nenhuma seção existente é impactada.
  const renderCalibracaoPlanoSection = () => {
    const totais = calibracaoPlano?.totais ?? null
    const temDados = !!calibracaoPlano && (totais != null ? totais.totalRevisoes > 0 : false)
    return (
      <Paper variant="outlined" sx={{ p: 1.25 }} data-testid="calibracao-revisao-plano-section">
        <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1} flexWrap="wrap" useFlexGap>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle2">Calibração da revisão de plano</Typography>
            <Typography variant="caption" color="text.secondary">
              Revisor do plano do analista: vereditos, tipos de mudança, tempo médio e modelo usado — insumo para decidir continuar/ajustar ou mover o ganho para o prompt do analista. Somente leitura.
            </Typography>
          </Box>
          <Stack direction="row" spacing={1} alignItems="center" flexShrink={0} flexWrap="wrap" useFlexGap rowGap={.5}>
            {PERIODOS_CALIBRACAO_PLANO.map(periodo => (
              <Chip
                key={periodo.rotulo}
                size="small"
                variant={periodo.dias === periodoCalibracaoPlanoDias ? "filled" : "outlined"}
                label={periodo.rotulo}
                data-testid={`calibracao-revisao-plano-periodo-${periodo.rotulo}`}
                onClick={() => {
                  if (periodo.dias !== periodoCalibracaoPlanoDias) {
                    setPeriodoCalibracaoPlanoDias(periodo.dias)
                    void loadCalibracaoPlano(periodo.dias)
                  }
                }}
              />
            ))}
            {calibracaoPlanoLoading && <CircularProgress size={18} aria-label="Carregando calibração da revisão de plano" data-testid="calibracao-revisao-plano-loading" />}
            {!calibracaoPlanoLoading && calibracaoPlanoError && <Typography variant="caption" color="warning.main" data-testid="calibracao-revisao-plano-header-error">erro ao carregar</Typography>}
            {!calibracaoPlanoLoading && !calibracaoPlanoError && temDados && <Chip size="small" variant="outlined" data-testid="calibracao-revisao-plano-badge" label={`${totais!.totalRevisoes} revisão(ões)`} />}
            <IconButton size="small" aria-label={calibracaoPlanoOpen ? "Ocultar métricas de calibração da revisão de plano" : "Mostrar métricas de calibração da revisão de plano"} data-testid="calibracao-revisao-plano-toggle" onClick={() => setCalibracaoPlanoOpen(open => !open)}>
              {calibracaoPlanoOpen ? <ExpandLessRounded /> : <ExpandMoreRounded />}
            </IconButton>
          </Stack>
        </Stack>
        {calibracaoPlanoOpen && <Box sx={{ mt: 1.25, display: "grid", gap: 1.5 }}>
          {calibracaoPlanoError && <Alert severity="error" data-testid="calibracao-revisao-plano-error">{calibracaoPlanoError}</Alert>}
          {!calibracaoPlanoError && calibracaoPlanoLoading && <Stack alignItems="center" sx={{ py: 2 }}><CircularProgress size={24} /></Stack>}
          {!calibracaoPlanoError && !calibracaoPlanoLoading && !temDados && (
            <Alert severity="info" data-testid="calibracao-revisao-plano-empty">
              Nenhuma revisão de plano registrada no período — as métricas aparecem quando houver dados em task_plan_reviews.
            </Alert>
          )}
          {!calibracaoPlanoError && !calibracaoPlanoLoading && temDados && totais != null && <>
            {/* Resumo numérico do período */}
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }} data-testid="calibracao-revisao-plano-resumo">
              <Chip size="small" variant="outlined" label={`Total: ${totais.totalRevisoes}`} data-testid="calibracao-revisao-plano-total" />
              <Chip size="small" color="default" variant="outlined" label={`Idêntico: ${formatarPercent(totais.pctIdentico / 100)}`} data-testid="calibracao-revisao-plano-pct-identico" />
              <Chip size="small" color="info" variant="outlined" label={`Alterado: ${formatarPercent(totais.pctAlterado / 100)}`} data-testid="calibracao-revisao-plano-pct-alterado" />
              <Chip size="small" color="warning" variant="outlined" label={`Skip: ${formatarPercent(totais.pctSkip / 100)}`} data-testid="calibracao-revisao-plano-pct-skip" />
              {totais.rejeitado > 0 && (
                <Chip size="small" color="error" variant="outlined" label={`Rejeitado: ${formatarPercent(totais.pctRejeitado / 100)}`} data-testid="calibracao-revisao-plano-pct-rejeitado" />
              )}
              <Chip size="small" variant="outlined" label={`Tempo médio da sessão: ${formatarDuracaoMsPlanReview(totais.duracaoMediaMs)}`} data-testid="calibracao-revisao-plano-tempo-medio" />
            </Box>
            {/* Distribuição por tipo de mudança */}
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: .75 }} data-testid="calibracao-revisao-plano-tipos">
              {CALIBRACAO_PLANO_TIPOS_MUDANCA.map(tipo => {
                const contagem = calibracaoPlano!.distribuicaoMudancas?.[tipo] ?? 0
                return (
                  <Chip key={tipo} size="small" variant="outlined"
                    label={`${LABEL_TIPO_MUDANCA_PLANO[tipo] ?? tipo}: ${contagem}`}
                    data-testid={`calibracao-revisao-plano-tipo-${tipo}`} />
                )
              })}
            </Box>
            {/* Tabela por modelo/provider */}
            {(calibracaoPlano!.porModelo?.length ?? 0) > 0 && <Box sx={{ overflowX: "auto" }}>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: .5 }}>Revisões por modelo</Typography>
              <Table size="small" data-testid="calibracao-revisao-plano-tabela-modelos">
                <TableHead>
                  <TableRow>
                    <TableCell>Modelo</TableCell>
                    <TableCell align="right">Revisões</TableCell>
                    <TableCell align="right">Idêntico</TableCell>
                    <TableCell align="right">Alterado</TableCell>
                    <TableCell align="right">Skip</TableCell>
                    {totais.rejeitado > 0 && <TableCell align="right">Rejeitado</TableCell>}
                    <TableCell align="right">Tempo médio</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {calibracaoPlano!.porModelo.map(item => (
                    <TableRow key={`${item.modelo}-${item.provider ?? "sem-provider"}`} hover data-testid={`calibracao-revisao-plano-model-row-${item.modelo}`}>
                      <TableCell>{item.modelo}</TableCell>
                      <TableCell align="right">{item.totalRevisoes}</TableCell>
                      <TableCell align="right">{formatarPercent(item.pctIdentico / 100)}</TableCell>
                      <TableCell align="right">{formatarPercent(item.pctAlterado / 100)}</TableCell>
                      <TableCell align="right">{formatarPercent(item.pctSkip / 100)}</TableCell>
                      {totais.rejeitado > 0 && <TableCell align="right">{formatarPercent(item.pctRejeitado / 100)}</TableCell>}
                      <TableCell align="right">{formatarDuracaoMsPlanReview(item.duracaoMediaMs)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>}
          </>}
        </Box>}
      </Paper>
    )
  }

  const openTask = (id: number, options?: { resetTab?: boolean }) => {
    if (id === selectedId) {
      if (!drawerOpen) setDrawerOpen(true)
      return
    }
    setSelectedId(id)
    setDrawerOpen(true)
    // A troca de tarefa mantém a aba atualmente selecionada (tarefa 1039).
    // A seleção de contexto novo (criação de tarefa) volta para Resumo (aba 0).
    if (options?.resetTab) setTab(0)
    setDetailMinimized(false)
  }
  // Subtask 1774: espelho consumido pelos efeitos de bg:navigate.
  useEffect(() => { openTaskRef.current = openTask })
  const createTask = async (values: TarefaFormValues) => {
    if (!bundle) return
    setNewTaskLoading(true)
    setNewTaskError(null)
    try {
      const created = await bundle.http.request<Record<string, unknown>>("POST", "/gerenteagentes/tarefas", {
        body: { projeto_id: Number(values.projetoId), titulo: values.titulo, descricao: values.descricao || null, tipo: values.tipo, dependsOnTaskIds: values.dependsOnTaskIds, urgente: values.urgente, funcionalidadeId: values.funcionalidadeId ? Number(values.funcionalidadeId) : undefined },
        auth: "access",
      })
      setNewTaskOpen(false)
      // Auto-seleção da tarefa recém-criada (REQ: "Seleção automática de tarefa nova"):
      // aplica a seleção exatamente como um clique na tarefa, usando o fluxo openTask,
      // que dispara o efeito de selectedId (loadDetail/loadSubtasks/loadOperations/loadChat).
      const newTask = taskFromCreatedRow(created, { titulo: values.titulo, projetoId: Number(values.projetoId), tipo: values.tipo })
      if (newTask) {
        // Insere na lista local imediatamente para vencer a corrida com o evento
        // task.created; o handler WebSocket já deduplica por id (REQ-2 preservado).
        setTasks(prev => prev.some(t => t.id === newTask.id)
          ? prev
          : [newTask, ...prev].sort((a, b) => new Date(b.updatedAt ?? b.createdAt ?? 0).getTime() - new Date(a.updatedAt ?? a.createdAt ?? 0).getTime()))
        openTask(newTask.id, { resetTab: true })
      }
      // Atualizações seguintes continuam vindo via WebSocket (task.created/task.updated no canal "map")
    } catch (e) {
      setNewTaskError(e instanceof Error ? e.message : "Erro ao criar tarefa")
      // Padrão do TarefaForm (mesma semântica de NovaTarefaScreen.enviar):
      // retornar false mantém os campos preenchidos sem gerar promise rejection
      // não tratada no onClick — comportamento visível inalterado em caso de erro.
      return false
    } finally {
      setNewTaskLoading(false)
    }
  }
  const getLoadOptions = useCallback((resource: string) => async (search: string) => { if (!bundle) return []; try { const result = await bundle.http.request<{ items: Array<Record<string, unknown>> }>("GET", `/${resource}`, { query: search ? { search, pageSize: 50 } : { pageSize: 100 }, auth: "access" }); return result.items ?? [] } catch { return [] } }, [bundle])
  // Primitivos ancorados (task-p2-1265 / subtarefa 3): `selected` é recriado a
  // cada snapshot/evento WebSocket do mapa; usá-lo como dependência do
  // useCallback regenerava `loadOptions`, e o debounce de 300ms do
  // FieldMultipleChoice (cleanup clearTimeout) reinava indefinidamente enquanto
  // houvesse eventos — o campo "Depende das tarefas" nunca listava opções
  // (causa confirmada em screens/__tests__/OperationMapScreen.test.tsx).
  const dependencySelfId = selected?.id ?? null
  const dependencyProjetoId = selected?.projetoId ?? null
  const dependencySalvosSource = selected ? (selected.dependsOnTaskIds ?? (selected.dependsOnTaskId != null ? [selected.dependsOnTaskId] : [])) : []
  const dependencySalvosKey = dependencySalvosSource.map(Number).join(",")
  const loadTaskDependencyOptions = useCallback(async (search: string) => {
    if (!bundle || dependencySelfId == null || dependencyProjetoId == null) return []
    // Erro de fetch propaga (sem catch): o FieldMultipleChoice exibe a mensagem
    // via noOptionsText/helperText.
    const result = await bundle.http.request<Task[] | { items?: Task[] }>("GET", "/gerenteagentes/tarefas-com-status", { query: { projetoId: dependencyProjetoId }, auth: "access" })
    const rows = Array.isArray(result) ? result : (result.items ?? [])
    const opcoes = montarOpcoesDependencia(rows, {
      selfId: dependencySelfId,
      salvosIds: dependencySalvosKey ? dependencySalvosKey.split(",").map(Number) : [],
    })
    const query = search.trim().toLocaleLowerCase()
    return query ? opcoes.filter((opcao) => `${opcao.display} ${opcao.id}`.toLocaleLowerCase().includes(query)) : opcoes
  }, [bundle, dependencySelfId, dependencyProjetoId, dependencySalvosKey])
  const editFields: DynamicField[] = useMemo(() => [{ name: "titulo", label: "Título", type: "text", required: true, maxLength: 200, fullWidth: true }, { name: "descricao", label: "Descrição", type: "textarea", fullWidth: true }, { name: "tipo", label: "Tipo de tarefa", type: "select", options: [{ value: "desenvolvimento", label: "Desenvolvimento" }, { value: "automacao", label: "Automação" }, { value: "verificacao", label: "Verificação" }] }, { name: "dependsOnTaskIds", label: "Depende das tarefas", type: "multipleChoice", multipleChoice: { resource: "tarefas", idField: "id", displayField: "display", multiple: true, loadOptions: loadTaskDependencyOptions } }], [loadTaskDependencyOptions])
  // task-p2-1378 subtarefa 2 — `initialValues` do diálogo 'Editar tarefa' vira um
  // useMemo derivado da tarefa selecionada: a identidade do objeto fica estável
  // entre re-renders do pai provocados por eventos realtime (task.updated no
  // canal map, task_snapshot/eventos no canal task), evitando que o formulário
  // descarte o texto em edição (bug: "a tela recarrega e desfaz as alterações").
  const editInitialValues = useMemo(() => ({
    titulo: selected?.titulo ?? "",
    descricao: selected?.descricao ?? "",
    tipo: selected?.tipo ?? "desenvolvimento",
    dependsOnTaskIds: selected?.dependsOnTaskIds ?? detail?.task?.dependsOnTaskIds ?? (selected?.dependsOnTaskId != null ? [selected.dependsOnTaskId] : []),
  }), [selected, detail?.task?.dependsOnTaskIds])
  const editTask = async (values: DynamicFormValues) => {
    if (!bundle || !selected) return
    setEditLoading(true)
    setEditError(null)
    try {
      await bundle.http.request("PUT", `/gerenteagentes/tarefas/${selected.id}`, {
        body: {
          titulo: String(values.titulo ?? "").trim(),
          descricao: values.descricao ? String(values.descricao).trim() : null,
          tipo: String(values.tipo ?? "desenvolvimento"),
          dependsOnTaskIds: Array.isArray(values.dependsOnTaskIds) ? values.dependsOnTaskIds.map(Number) : [],
        },
        auth: "access",
      })
      setEditOpen(false)
      // A atualização acontece via WebSocket (evento task.updated no canal "map")
    } catch (e) {
      setEditError(e instanceof Error ? e.message : "Erro ao editar tarefa")
    } finally {
      setEditLoading(false)
    }
  }
  // task-p2-1379 subtarefa 2 — abre o diálogo do resultado da verificação da
  // revisão pós-subtarefa e consome GET .../subtarefas/:seq/verificacao com a
  // mesma auth 'access' das demais rotas deste componente.
  const openVerification = async (sub: MotorSubtask) => {
    if (!bundle || selectedId === "") return
    setVerifSeq(sub.seq)
    setVerifOpen(true)
    setVerifLoading(true)
    setVerifError(null)
    setVerifRodadas([])
    try {
      const result = await bundle.http.request<Array<Record<string, unknown>>>("GET", `/gerenteagentes/tarefas/${selectedId}/subtarefas/${sub.seq}/verificacao`, { auth: "access" })
      setVerifRodadas(Array.isArray(result) ? result : [])
    } catch (e) {
      setVerifError(e instanceof Error ? e.message : "Não foi possível carregar o resultado da verificação.")
    } finally {
      setVerifLoading(false)
    }
  }
  const openSessions = async (subtask?: MotorSubtask) => { if (!bundle || selectedId === "") return; setSessionSubtaskSeq(subtask?.seq ?? null); setSessionTitle(subtask ? `Sessão da subtarefa #${subtask.seq}` : "Sessões do analista"); setSessionOpen(true); setSessionLoading(true); setSessionError(null); setSessionPageLoading(new Set()); setSessionPageErrors({}); sessionPageLoadingRef.current.clear(); try { const path = subtask ? `/gerenteagentes/tarefas/${selectedId}/subtarefas/${subtask.seq}/sessao` : `/gerenteagentes/tarefas/${selectedId}/sessoes-analista`; const result = await bundle.http.request<SessionsResponse>("GET", path, { auth: "access" }); setSessions(result.sessions ?? []) } catch (e) { setSessionError(e instanceof Error ? e.message : "Não foi possível carregar as sessões.") } finally { setSessionLoading(false) } }
  const loadMoreSession = useCallback(async (session: Session) => { if (!bundle || selectedId === "" || !session.messages.hasNextPage || !session.messages.nextCursor || sessionPageLoadingRef.current.has(session.sessionKey)) return; const key = session.sessionKey; sessionPageLoadingRef.current.add(key); setSessionPageLoading(old => new Set(old).add(key)); setSessionPageErrors(old => { const next = { ...old }; delete next[key]; return next }); try { const path = sessionSubtaskSeq == null ? `/gerenteagentes/tarefas/${selectedId}/sessoes-analista` : `/gerenteagentes/tarefas/${selectedId}/subtarefas/${sessionSubtaskSeq}/sessao`; const result = await bundle.http.request<SessionsResponse>("GET", path, { query: { sessionKey: key, cursor: session.messages.nextCursor }, auth: "access" }); const page = result.sessions.find(item => item.sessionKey === key)?.messages; if (page) setSessions(old => old.map(item => item.sessionKey === key ? { ...item, messages: { ...item.messages, items: [...item.messages.items, ...page.items].sort((a, b) => b.sequenceNumber - a.sequenceNumber), nextCursor: page.nextCursor, hasNextPage: page.hasNextPage } } : item)) } catch (e) { setSessionPageErrors(old => ({ ...old, [key]: e instanceof Error ? e.message : "Não foi possível carregar mais mensagens." })) } finally { sessionPageLoadingRef.current.delete(key); setSessionPageLoading(old => { const next = new Set(old); next.delete(key); return next }) } }, [bundle, selectedId, sessionSubtaskSeq])
  const handleSessionScroll = useCallback((event: React.UIEvent<HTMLElement>, session: Session) => { const element = event.currentTarget; if (element.scrollHeight - element.scrollTop - element.clientHeight < 48) void loadMoreSession(session) }, [loadMoreSession])
  const editSubFields: DynamicField[] = useMemo(() => [{ name: "titulo", label: "Título", type: "text", required: true, fullWidth: true }, { name: "status", label: "Status", type: "select", options: SUBTASK_STATUS_OPTIONS }, { name: "seq", label: "Ordem", type: "number", min: 0 }, { name: "scope", label: "Escopo", type: "textarea", required: true, fullWidth: true }, { name: "acceptance_criteria", label: "Critérios de aceite (um por linha)", type: "textarea", fullWidth: true }, { name: "resultado", label: "Resultado", type: "textarea", fullWidth: true }, { name: "dependsOnSubtaskId", label: "Depende da subtarefa", type: "multipleChoice", multipleChoice: { resource: "subtarefas", idField: "id", displayField: "titulo", loadOptions: getLoadOptions("subtarefas") } }], [getLoadOptions])
  // task-p2-1378 subtarefa 2 — mesma estabilização para o diálogo 'Editar
  // subtarefa': initialValues derivado da subtarefa em edição via useMemo.
  const editSubInitialValues = useMemo(() => (editingSub ? {
    titulo: editingSub.titulo,
    status: editingSub.status,
    seq: editingSub.seq,
    scope: editingSub.scope ?? "",
    acceptance_criteria: criteria(editingSub.acceptanceCriteria).join("\n"),
    resultado: editingSub.resultado ?? "",
    dependsOnSubtaskId: editingSub.dependsOnSubtaskId ?? "",
  } : null), [editingSub])
  const saveSubtask = async (values: DynamicFormValues) => {
    if (!bundle || !editingSub) return
    const scope = String(values.scope ?? "").trim()
    if (!scope) { setEditSubError("O escopo é obrigatório."); return }
    setEditSubLoading(true)
    setEditSubError(null)
    try {
      await bundle.http.request("PUT", `/gerenteagentes/subtarefas/${editingSub.id}`, {
        body: {
          titulo: String(values.titulo ?? "").trim(),
          status: String(values.status ?? editingSub.status),
          seq: Number(values.seq ?? editingSub.seq),
          scope,
          acceptance_criteria: String(values.acceptance_criteria ?? "").split("\n").map(s => s.trim()).filter(Boolean),
          resultado: values.resultado ? String(values.resultado).trim() : null,
          dependsOnSubtaskId: values.dependsOnSubtaskId !== "" && values.dependsOnSubtaskId != null ? Number(values.dependsOnSubtaskId) : null,
        },
        auth: "access",
      })
      setEditSubOpen(false)
      setEditingSub(null)
      // A atualização acontece via WebSocket (evento subtask.updated no canal "task")
    } catch (e) {
      setEditSubError(e instanceof Error ? e.message : "Erro ao editar subtarefa")
    } finally {
      setEditSubLoading(false)
    }
  }

  if (tasksLoading && tasks.length === 0) return <Box data-testid="operation-map-screen" sx={{ width: "100%", display: "flex", justifyContent: "center", p: 4 }}><CircularProgress aria-label="Carregando tarefas" /></Box>
  const detailVisible = Boolean(selected && (isWideScreen || (drawerOpen && !detailMinimized)))
  return <Box data-testid="operation-map-screen" sx={{ width: "100%", maxWidth: 1800, mx: "auto", display: "flex", flexDirection: { xs: "column", lg: "row" }, gap: 2, alignItems: "flex-start", position: "relative", ...(motorActive ? {} : { backgroundColor: MOTOR_PARADO_FUNDO }) }}>
    {/* task-p2-1397 subtarefa 5 — banner '(MOTOR PARADO)' no topo da tela,
        centralizado, negrito e em fonte grande (h5/800). Só existe com o
        motor pausado; responsivo (texto quebra normalmente em telas estreitas). */}
    {!motorActive && (
      <Typography variant="h5" fontWeight={800} align="center" color={COCKPIT_SURFACE.motorParadoTexto}
        data-testid="motor-parado-banner"
        sx={{ position: "absolute", top: { xs: 4, md: 8 }, left: 0, right: 0, zIndex: 10, pointerEvents: "none", px: 1, textShadow: COCKPIT_SURFACE.motorParadoBannerSombra }}>
        (MOTOR PARADO)
      </Typography>
    )}
    <Stack spacing={1.5} sx={{ flex: 1, minWidth: 0, width: "100%" }}>
    {/* Cabeçalho limpo (subtarefa 2389): título em linha única + subtítulo à esquerda; ações principais à direita. Contadores (tarefas/executando) e status de conexão vivem só na barra de telemetria — sem duplicidade no topo. */}
    <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" alignItems={{ xs: "flex-start", md: "center" }} spacing={1} data-testid="operation-map-header">
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="h4" fontWeight={750} noWrap data-testid="operation-map-title">Mapa de agentes</Typography>
        <Typography variant="body2" color="text.secondary" noWrap data-testid="operation-map-subtitle">Controle operacional em tempo real</Typography>
      </Box>
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ ml: { md: "auto" }, flexShrink: 0 }}>
        <Button variant="outlined" size="small" startIcon={<DashboardRounded />} onClick={() => setFuncionalidadesOpen(true)} data-testid="btn-funcionalidades">Funcionalidades</Button>
        <Button variant="contained" size="small" startIcon={<AddTaskRounded />} onClick={() => setNewTaskOpen(true)}>Nova tarefa</Button>
      </Stack>
    </Stack>
    {/* Camada 2d — barra de telemetria do cockpit (topo), com dados reais já expostos pela API do motor. */}
    <CockpitTelemetryBar motorActive={motorActive} connection={mapRealtime} {...telemetriaMapa} monitorActive={monitorActive} bulkAction={bulkAction} onPauseMotor={() => void bulk("pause-all")} onResumeMotor={() => void bulk("resume-all")} onPauseMonitor={() => void bulkMonitor("pause")} onResumeMonitor={() => void bulkMonitor("resume")} />
    {/* Faixa de status dos agentes */}
    <AgentStatusStrip motorActive={motorActive} motorIsRunning={motorIsRunning} motorActivity={motorActivity} workers={workers} postDeploy={postDeploy} />
    {tasksError && <Alert severity="error" onClose={() => setTasksError(null)}>Não foi possível carregar as tarefas do mapa: {tasksError}</Alert>}{!tasksLoading && !tasksError && tasks.length === 0 && <Alert severity="info">Nenhuma tarefa encontrada.</Alert>}{!detailVisible && error && <Alert severity="error" onClose={() => setError(null)}>{error}</Alert>}{bulkMessage && <Alert severity="info" onClose={() => setBulkMessage(null)}>{bulkMessage}</Alert>}{diagnostics && <Tooltip title={diagnostics.reasons.join(" · ")}><Alert severity={diagnostics.canStart ? "success" : diagnostics.pendingRequests ? "warning" : "info"} sx={{ py: 0.5 }}>{diagnostics.canStart ? "Deploy pronto para iniciar" : diagnostics.reasons[0] ?? "Deploy aguardando condições operacionais"}{diagnostics.pendingRequests > 0 ? ` · ${diagnostics.pendingRequests} pendente(s)` : ""}</Alert></Tooltip>}
    <OperationMapCanvas tarefas={mapped} funcionalidades={funcionalidades} selectedTaskId={selectedId} motorActivities={activities} liveTaskIds={radarLiveTaskIds} projetos={projects} timezone={timezone} monitorActive={monitorActive} filtros={filters} onFiltrosChange={setFilters} onSelectTask={openTask} iniciarTodasDrafts={{ totalElegiveis: draftsPendentes.length, enviados: loteDraftBusy || loteDraftEnviados > 0 ? loteDraftEnviados : undefined, busy: loteDraftBusy }} onIniciarTodasDrafts={() => void iniciarTodasDrafts()} />
    <OperationalFeedPanel items={operationalFeed} connection={feedRealtime} recovered={feedRecovered} onSelectTask={openTask} timezone={timezone} />
    {renderCalibracaoRevisaoSection()}
    {renderCalibracaoPlanoSection()}
    </Stack>

    {isWideScreen && selected && (
      <Box sx={{ width: { lg: detailResize.width }, flexShrink: 0, position: "sticky", top: 16, alignSelf: "flex-start", maxHeight: "calc(100vh - 32px)", display: "flex", alignItems: "stretch" }} data-testid="detail-panel-wide">
        {/* Alça de redimensionamento: arrastar para a esquerda aumenta a largura */}
        <Box
          data-testid="detail-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Redimensionar detalhe da tarefa"
          title="Arraste para aumentar ou diminuir a largura"
          onPointerDown={detailResize.onHandlePointerDown}
          sx={{ flexShrink: 0, width: 10, cursor: detailResize.resizing ? "ew-resize" : "col-resize", display: "flex", alignItems: "center", justifyContent: "center", touchAction: "none" }}
        >
          <Box sx={{ width: 3, height: 40, borderRadius: 1, bgcolor: detailResize.resizing ? "primary.main" : "divider", transition: "background-color .15s" }} />
        </Box>
        <Paper variant="outlined" sx={{ display: "flex", flexDirection: "column", height: "calc(100vh - 32px)", flex: 1, minWidth: 0, overflow: "hidden", background: COCKPIT_SPLIT_PANEL.secondaryBackground, borderColor: COCKPIT_SPLIT_PANEL.secondaryBarBorder }} data-testid="detail-content">
          <Stack direction="row" justifyContent="space-between" alignItems="flex-start" sx={{ p: 2, pb: 1, background: COCKPIT_SPLIT_PANEL.secondaryBarBackground }}>
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <Typography variant="h6" noWrap sx={{ color: COCKPIT_SPLIT_PANEL.secondaryBarLabel }}>#{selected.id} {selected.titulo}</Typography>
              <Stack direction="row" spacing={.75} sx={{ mt: .75 }} flexWrap="wrap" useFlexGap>
                {semDonoNoDetalhe ? (
                  /* Ownerless nunca é rotulado 'Em execução' no detalhe; motivo visível. */
                  <Tooltip title={ownerlessReason({ runningHonesty: runningHonestyAtual })}>
                    <Chip size="small" data-testid={`task-detail-ownerless-${selected.id}`} icon={<HourglassBottomRounded sx={{ fontSize: 16 }} />} label="Sem dono" color="warning" variant="outlined" />
                  </Tooltip>
                ) : <Chip size="small" label={taskStatusLabel(status)} color={taskStatusColor(status)} />}
                {origemProjeto?.divergente && <Chip size="small" variant="outlined" color="info" label={`Projeto de origem: ${origemProjeto.nome ?? origemProjeto.slug ?? `#${origemProjeto.id}`}`} data-testid={`task-detail-origem-projeto-${selected.id}`} />}
                {selected.tipo && <Chip size="small" variant="outlined" label={selected.tipo} />}
                {status === "awaiting_clarification" && <Chip size="small" color="warning" label="Resposta necessária" />}
                {status === "blocked" && (detail?.task?.recoveryEligibility ?? selected.recoveryEligibility) && <Tooltip title={<RecoveryEligibilityTooltipContent eligibility={(detail?.task?.recoveryEligibility ?? selected.recoveryEligibility)!} timezone={timezone} />}><Chip size="small" color="warning" label={recoveryEligibilityLabel((detail?.task?.recoveryEligibility ?? selected.recoveryEligibility)!)} /></Tooltip>}
                {capacityWaitProjection && <Tooltip title={capacityWaitMessage(capacityWaitProjection)} arrow><Chip size="small" color={capacityWaitSeverity(capacityWaitProjection)} variant="outlined" icon={<HourglassBottomRounded />} label="Aguardando capacidade" data-severity={capacityWaitSeverity(capacityWaitProjection)} data-testid={`task-detail-capacity-wait-${selected.id}`} /></Tooltip>}
                {renderPlanReviewChip({ planReview: detail?.task?.planReview ?? null, taskId: selected.id })}
              </Stack>
            </Box>
          </Stack>
          <Divider sx={{ border: 0, borderTop: COCKPIT_SPLIT_PANEL.divider, opacity: 1 }} />
          <Box sx={{ px: 2, py: 1.5, flexShrink: 0, background: COCKPIT_SPLIT_PANEL.secondaryBarBackground }}>{renderHeaderActions()}</Box>
          {error && <Alert severity="error" onClose={() => setError(null)} data-testid="detail-action-error" sx={{ mx: 2, mt: 1, flexShrink: 0 }}>{error}</Alert>}
          <Divider sx={{ border: 0, borderTop: COCKPIT_SPLIT_PANEL.divider, opacity: 1 }} />
          <Tabs sx={COCKPIT_SUBTABS_SX} value={tab} onChange={(_, value) => setTab(value)} variant="scrollable" aria-label="Detalhes da tarefa"><Tab label="Resumo" /><Tab label="Chat" /><Tab label="Execução" /><Tab label="Logs" /><Tab label="Histórico" /><Tab label="Durações" /></Tabs>
          <Box sx={{ p: 2, flex: 1, minHeight: 0, minWidth: 0, overflow: "auto", overflowX: "hidden" }}>
            {tab === 0 && renderSummaryTab()}
            {tab === 1 && renderChatTab()}
            {tab === 2 && renderExecutionTab()}
            {tab === 3 && renderLogsTab()}
            {tab === 4 && renderHistoryTab()}
            {tab === 5 && renderDurationsTab()}
          </Box>
        </Paper>
      </Box>
    )}

    {!isWideScreen && detailMinimized && selected && (
      <Button variant="contained" size="small" onClick={() => { setDetailMinimized(false); setDrawerOpen(true) }} aria-label="Reabrir detalhe da tarefa" sx={{ position: "fixed", bottom: 16, right: 16, zIndex: 1100 }} data-testid="btn-reopen-detail">
        <ExpandLessRounded sx={{ mr: 0.5 }} /> Abrir detalhe
      </Button>
    )}

  <Drawer anchor="right" open={drawerOpen && selectedId !== "" && !isWideScreen && !detailMinimized} onClose={() => setDrawerOpen(false)} data-testid="operation-task-drawer" PaperProps={{ sx: { width: { xs: "100%", sm: detailResize.width }, maxWidth: 680, background: COCKPIT_SPLIT_PANEL.secondaryBackground, border: `1px solid ${COCKPIT_SPLIT_PANEL.secondaryBarBorder}` }}}>
    {selected && <Stack sx={{ height: "100%", overflow: "hidden" }}><Stack direction="row" justifyContent="space-between" alignItems="flex-start" sx={{ p: 2, background: COCKPIT_SPLIT_PANEL.secondaryBarBackground }}><Box sx={{ minWidth: 0 }}><Typography variant="h6" noWrap sx={{ color: COCKPIT_SPLIT_PANEL.secondaryBarLabel }}>#{selected.id} {selected.titulo}</Typography><Stack direction="row" spacing={.75} sx={{ mt: .75 }} flexWrap="wrap" useFlexGap>{semDonoNoDetalhe ? (<Tooltip title={ownerlessReason({ runningHonesty: runningHonestyAtual })}><Chip size="small" data-testid={`task-drawer-ownerless-${selected.id}`} icon={<HourglassBottomRounded sx={{ fontSize: 16 }} />} label="Sem dono" color="warning" variant="outlined" /></Tooltip>) : <Chip size="small" label={taskStatusLabel(status)} color={taskStatusColor(status)} />}{origemProjeto?.divergente && <Chip size="small" variant="outlined" color="info" label={`Projeto de origem: ${origemProjeto.nome ?? origemProjeto.slug ?? `#${origemProjeto.id}`}`} data-testid={`task-detail-origem-projeto-${selected.id}`} />}{selected.tipo && <Chip size="small" variant="outlined" label={selected.tipo} />}{status === "awaiting_clarification" && <Chip size="small" color="warning" label="Resposta necessária" />}{status === "blocked" && (detail?.task?.recoveryEligibility ?? selected.recoveryEligibility) && <Tooltip title={<RecoveryEligibilityTooltipContent eligibility={(detail?.task?.recoveryEligibility ?? selected.recoveryEligibility)!} timezone={timezone} />}><Chip size="small" color="warning" label={recoveryEligibilityLabel((detail?.task?.recoveryEligibility ?? selected.recoveryEligibility)!)} /></Tooltip>}{renderPlanReviewChip({ planReview: detail?.task?.planReview ?? null, taskId: selected.id })}</Stack></Box><Stack direction="row" spacing={0.5}><Tooltip title="Minimizar detalhe"><IconButton onClick={() => { setDrawerOpen(false); setDetailMinimized(true) }} aria-label="Minimizar detalhe"><ExpandMoreRounded /></IconButton></Tooltip><IconButton onClick={() => setDrawerOpen(false)} aria-label="Fechar detalhe"><CloseRounded /></IconButton></Stack></Stack><Divider sx={{ border: 0, borderTop: COCKPIT_SPLIT_PANEL.divider, opacity: 1, mx: 2 }} />
      <Box sx={{ px: 2, py: 1.5, flexShrink: 0, background: COCKPIT_SPLIT_PANEL.secondaryBarBackground }}>{renderHeaderActions()}</Box>{error && <Alert severity="error" onClose={() => setError(null)} data-testid="detail-action-error" sx={{ mx: 2, mt: 1, flexShrink: 0 }}>{error}</Alert>}<Divider sx={{ border: 0, borderTop: COCKPIT_SPLIT_PANEL.divider, opacity: 1, mx: 2 }} />
      <Tabs sx={COCKPIT_SUBTABS_SX} value={tab} onChange={(_, value) => setTab(value)} variant="scrollable" aria-label="Detalhes da tarefa"><Tab label="Resumo" /><Tab label="Chat" /><Tab label="Execução" /><Tab label="Logs" /><Tab label="Histórico" /><Tab label="Durações" /></Tabs><Box sx={{ p: 2, flex: 1, minHeight: 0, minWidth: 0, overflow: "auto", overflowX: "hidden" }}>
        {tab === 0 && renderSummaryTab()}
        {tab === 1 && renderChatTab()}
        {tab === 2 && renderExecutionTab()}
        {tab === 3 && renderLogsTab()}
        {tab === 4 && renderHistoryTab()}
        {tab === 5 && renderDurationsTab()}
      </Box></Stack>}
  </Drawer>

  {/* Painel de funcionalidades (GF3) — drawer lateral; o painel rebusca a lista a cada reabertura (prop open). */}
  <Drawer anchor="right" variant="temporary" open={funcionalidadesOpen} onClose={() => setFuncionalidadesOpen(false)} data-testid="funcionalidades-drawer" PaperProps={{ sx: { width: { xs: "100%", sm: 480 } } }}>
    <FuncionalidadesPanel
      open={funcionalidadesOpen}
      onClose={() => setFuncionalidadesOpen(false)}
      tasks={tasks}
      projects={projects}
      managedProjectId={filters.projetoId !== "" ? Number(filters.projetoId) : undefined}
      request={funcionalidadesRequest}
      onTaskLinked={handleFuncionalidadeLinked}
      onTasksChanged={handleFuncionalidadesTasksChanged}
    />
  </Drawer>

  <Dialog open={newTaskOpen} onClose={() => !newTaskLoading && setNewTaskOpen(false)} fullWidth maxWidth="md"><DialogTitle>Nova tarefa</DialogTitle><DialogContent><TarefaForm projetos={projects} tarefas={tasks} loading={newTaskLoading} error={newTaskError} dependencyError={newTaskDependencyError} funcionalidades={dialogFuncionalidades} onProjetoChange={handleNovoProjetoDialog} onSubmit={createTask} /></DialogContent></Dialog>
  <Dialog open={editOpen} onClose={() => !editLoading && setEditOpen(false)} fullWidth maxWidth="md"><DialogTitle>Editar tarefa</DialogTitle><DialogContent>{editError && <Alert severity="error">{editError}</Alert>}{selected && <DynamicForm key={selected.id} fields={editFields} initialValues={editInitialValues} loading={editLoading} actionState="update" submitLabel="Salvar alterações" onSubmit={editTask} onCancel={() => setEditOpen(false)} />}</DialogContent></Dialog>
  <Dialog open={sessionOpen} onClose={() => !sessionLoading && setSessionOpen(false)} fullWidth maxWidth="lg"><DialogTitle>{sessionTitle}</DialogTitle><DialogContent>{sessionLoading && <CircularProgress size={22} />}{sessionError && <Alert severity="error">{sessionError}</Alert>}{!sessionLoading && !sessionError && !sessions.length && <Typography color="text.secondary">Nenhuma sessão disponível.</Typography>}{sessions.map((session, index) => <Paper key={session.sessionKey} variant="outlined" sx={{ p: 1.5, mb: 1.5 }}><Stack direction="row" spacing={1} alignItems="center"><Typography fontWeight={700}>{session.model ?? `Sessão ${index + 1}`}</Typography>{session.status && <Chip size="small" label={session.status} />}</Stack><Box component="pre" onScroll={event => handleSessionScroll(event, session)} sx={{ whiteSpace: "pre-wrap", maxHeight: "45vh", overflow: "auto", bgcolor: "action.hover", p: 1 }}>{session.messages.items.slice().sort((a, b) => b.sequenceNumber - a.sequenceNumber).map(m => `[${m.role}]\n${m.text}\n`).join("\n")}</Box>{sessionPageErrors[session.sessionKey] && <Alert severity="error" sx={{ mt: 1 }}>{sessionPageErrors[session.sessionKey]}</Alert>}{sessionPageLoading.has(session.sessionKey) && <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }}><CircularProgress size={16} /><Typography variant="caption">Carregando mensagens…</Typography></Stack>}</Paper>)}</DialogContent></Dialog>
  <Dialog open={editSubOpen} onClose={() => !editSubLoading && setEditSubOpen(false)} fullWidth maxWidth="md"><DialogTitle>Editar subtarefa</DialogTitle><DialogContent>{editSubError && <Alert severity="error">{editSubError}</Alert>}{editingSub && <DynamicForm key={editingSub.id} fields={editSubFields} initialValues={editSubInitialValues} loading={editSubLoading} actionState="update" submitLabel="Salvar alterações" onSubmit={saveSubtask} onCancel={() => setEditSubOpen(false)} />}</DialogContent></Dialog>

  {/* Modal de registro formal de reversão (tarefa reversao-formalizada-tarefas-deployadas-1). */}
  <Dialog open={reversaoOpen} onClose={() => !reversaoSaving && setReversaoOpen(false)} fullWidth maxWidth="sm">
    <DialogTitle>Marcar tarefa como revertida</DialogTitle>
    <DialogContent>
      {reversaoError && <Alert severity="error" sx={{ mb: 1 }} data-testid="reversao-error">{reversaoError}</Alert>}
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>Registra o fato de a entrega desta tarefa ter sido revertida. Não executa deploy, rollback nem qualquer alteração no repositório — apenas registra quem/quando/motivo e dispara a reavaliação das revisões no servidor.</Typography>
      <Stack spacing={1.5}>
        <TextField required label="Motivo da reversão" multiline minRows={2} maxRows={6} value={reversaoMotivo} onChange={event => setReversaoMotivo(event.target.value)} disabled={reversaoSaving} inputProps={{ "data-testid": "reversao-motivo", maxLength: 8000 }} />
        <TextField label="Commit/sha (opcional)" value={reversaoCommitSha} onChange={event => setReversaoCommitSha(event.target.value)} disabled={reversaoSaving} helperText="Hexadecimal, até 64 caracteres" inputProps={{ "data-testid": "reversao-commit-sha", maxLength: 64 }} />
        <Stack direction="row" spacing={1} justifyContent="flex-end">
          <Button onClick={() => setReversaoOpen(false)} disabled={reversaoSaving}>Cancelar</Button>
          <Button variant="contained" color="warning" startIcon={reversaoSaving ? <CircularProgress size={16} /> : undefined} disabled={reversaoSaving || selectedId === ""} onClick={() => void registrarReversao()} data-testid="btn-confirmar-reversao">Registrar reversão</Button>
        </Stack>
      </Stack>
    </DialogContent>
  </Dialog>

  {/* task-p2-1379 subtarefa 2 — Resultado da verificação (revisão pós-subtarefa).
     Escopo EXCLUSIVO: nenhum dado de verificação pós-deploy entra aqui
     (esse vive em VerificacoesPosDeployScreen). */}
  <Dialog open={verifOpen} onClose={() => !verifLoading && setVerifOpen(false)} fullWidth maxWidth="md">
    <DialogTitle data-testid="dialog-verificacao">Resultado da verificação{verifSeq != null ? ` — subtarefa #${verifSeq}` : ""}</DialogTitle>
    <DialogContent dividers sx={{ minHeight: 160 }}>
      {verifLoading && <Stack alignItems="center" sx={{ py: 3 }}><CircularProgress size={24} /></Stack>}
      {!verifLoading && verifError && <Alert severity="error" data-testid="verificacao-error">{verifError}</Alert>}
      {!verifLoading && !verifError && verifRodadas.length === 0 && (
        <Typography color="text.secondary" data-testid="verificacao-empty">Nenhuma verificação registrada para esta subtarefa</Typography>
      )}
      {!verifLoading && !verifError && verifRodadas.length > 0 && (() => {
        const grupos = agruparRodadas(verifRodadas)
        return [...grupos.entries()].map(([rodada, opinioes]) => {
          // Veredito efetivo só existe na opinião final da rodada (coluna
          // effective_verdict); nas demais linhas o campo é NULL.
          const efetiva = opinioes.find(o => verificacaoField(o, "effectiveVerdict") !== null && verificacaoField(o, "effectiveVerdict") !== undefined)
          const bruto = efetiva ? String(verificacaoField(efetiva, "effectiveVerdict")) : null
          const { rotulo, tom } = normalizarVereditoEfetivo(bruto)
          const divergente = opinioes.some(o => verificacaoField(o, "divergent") === true || verificacaoField(o, "divergent") === 1)
          return <Paper key={String(rodada)} variant="outlined" sx={{ p: 1.5, mb: 1.25 }} data-testid={`verificacao-rodada-${rodada}`}>
            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ rowGap: .5 }}>
              <Typography fontWeight={700}>Rodada {rodada}</Typography>
              {bruto != null && (
                <Chip size="small" color={tom === "info" ? "default" : tom} label={`Veredito efetivo: ${rotulo}`} data-testid={`verificacao-veredito-${rodada}`} />
              )}
              {divergente && <Chip size="small" color="warning" variant="outlined" label="Opiniões divergentes" data-testid={`verificacao-divergencia-${rodada}`} />}
            </Stack>
            {opinioes.map((opiniao, idx) => {
              const record = opiniao as Record<string, unknown>
              const modelo = String(verificacaoField(record, "model") ?? "—")
              const confBruta = verificacaoField(record, "confidence")
              const confianca = confBruta == null || confBruta === "" ? null : Number(confBruta)
              const resumo = String(verificacaoField(record, "summary") ?? "")
              const reasonsList = verificacaoReasonList(verificacaoField(record, "reasons"))
              const guidance = String(verificacaoField(record, "guidance") ?? "")
              const outcomeRaw = verificacaoField(record, "outcome")
              return <Box key={idx} sx={{ mt: 1.25 }} data-testid={`verificacao-opiniao-${rodada}-${idx}`}>
                <Typography variant="caption" color="text.secondary">
                  Opinião {Number(verificacaoField(record, "opinionIndex")) || idx + 1} · Modelo: {modelo}{confianca != null && Number.isFinite(confianca) ? ` · Confiança: ${confianca}` : ""}
                </Typography>
                {resumo && <Typography variant="body2" sx={{ overflowWrap: "anywhere", mt: .25 }}>{resumo}</Typography>}
                {reasonsList.length > 0 && (
                  <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                    {reasonsList.map((razao, i) => <Typography key={i} variant="caption" display="block" sx={{ overflowWrap: "anywhere" }}>• {razao}</Typography>)}
                  </Box>
                )}
                {guidance && <Alert severity="info" sx={{ mt: .75, py: .5 }} data-testid={`verificacao-orientacao-${rodada}-${idx}`}>Orientação: {guidance}</Alert>}
                {outcomeRaw != null && outcomeRaw !== "" && (
                  <Chip size="small" variant="outlined" label={`Outcome: ${String(outcomeRaw)}`} sx={{ mt: .75 }} />
                )}
              </Box>
            })}
          </Paper>
        })
      })()}
    </DialogContent>
  </Dialog>

  {/* Feedback de sucesso do registro de reversão — dispensável após leitura. */}
  {reversaoFeedback && <Alert severity="success" sx={{ position: "fixed", bottom: 16, left: 16, zIndex: 1400, maxWidth: 520 }} onClose={() => setReversaoFeedback(null)} data-testid="reversao-feedback">{reversaoFeedback}</Alert>}

  {/* TaskCodeViewer — modal fullscreen dentro do espaço livre */}
  {selected && (
    <TaskCodeViewer
      taskId={selected.id}
      taskTitle={selected.titulo}
      hasIntegrationBranch={detail?.exists ?? false}
      open={codeViewerOpen}
      onClose={() => setCodeViewerOpen(false)}
      persistedConflictData={detail?.task?.promotionConflictAnalysis ?? null}
    />
  )}
  </Box>
}
