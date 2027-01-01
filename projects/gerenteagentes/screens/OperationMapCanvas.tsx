import "./operation-map-tokens.css"
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  AccountTreeRounded,
  BuildRounded,
  CheckCircleRounded,
  ContentPasteRounded,
  EditNoteRounded,
  FilterAltRounded,
  HourglassBottomRounded,
  PauseCircleRounded,
  PlayArrowRounded,
  RocketLaunchRounded,
  SearchRounded,
  SettingsRounded,
  WarningAmberRounded,
} from "@mui/icons-material"
import {
  Box,
  Button,
  ButtonBase,
  Chip,
  Collapse,
  FormControl,
  IconButton,
  InputLabel,
  MenuItem,
  Paper,
  Select,
  Stack,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material"
import { deriveTaskPriority, estacoesFuncionalidades, type Prioridade, type TipoFuncionalidadeResumo } from "./taskFlowHelpers"
import { capacityWaitMessage, isOwnerlessRunning, ownerlessReason, type FiltrosMapa, type FlowTask, type MotorActivity } from "./TaskFlowMap"
import { DEFAULT_TIMEZONE, formatarDataHora } from "../src/shared/timezone"
import {
  COCKPIT_RADAR,
  COCKPIT_SURFACE,
  cockpitDotSx,
  cockpitOrbSelectedSx,
  cockpitOrbSx,
  cockpitProgressBarSx,
  cockpitProgressTrackSx,
  cockpitRootSx,
  cockpitStageToken,
  type StageKey,
} from "./operation-map-tokens"

type StationTone = "neutral" | "active" | "success" | "warning" | "danger"
type Station = { id: string; label: string; description: string; statuses: string[]; tone: StationTone }

const MAIN_STATIONS: Station[] = [
  { id: "draft", label: "Rascunhos", description: "não iniciadas", statuses: ["draft"], tone: "neutral" },
  { id: "planned", label: "Planejadas", description: "aguardando análise", statuses: ["planned"], tone: "neutral" },
  { id: "analyzing", label: "Em análise", description: "IA analisando", statuses: ["analyzing"], tone: "active" },
  { id: "ready", label: "Fila de execução", description: "próximas subtarefas", statuses: ["ready"], tone: "neutral" },
  { id: "running", label: "Em execução", description: "IA trabalhando", statuses: ["running"], tone: "active" },
  { id: "completed", label: "Concluídas", description: "entregues", statuses: ["completed", "finalizada"], tone: "success" },
  { id: "deployed", label: "Deployadas", description: "em produção", statuses: ["deployed", "deployada"], tone: "success" },
]
const EXCEPTION_STATIONS: Station[] = [
  { id: "waiting", label: "Aguardando", description: "resposta humana", statuses: ["awaiting_clarification", "paused"], tone: "warning" },
  { id: "repair", label: "Correção do motor", description: "motor corrigindo", statuses: ["motor_fix"], tone: "active" },
  { id: "attention", label: "Atenção", description: "intervenção necessária", statuses: ["blocked", "failed"], tone: "danger" },
  { id: "closed", label: "Encerradas", description: "finalizadas sem deploy", statuses: ["closed"], tone: "success" },
  { id: "cancelled", label: "Canceladas", description: "canceladas ou abortadas", statuses: ["cancelled", "aborted"], tone: "neutral" },
]
const ALL_STATIONS = [...MAIN_STATIONS, ...EXCEPTION_STATIONS]
const STATUS_FILTERS = [
  { value: "active", label: "Em execução", statuses: ["running", "analyzing", "motor_fix"], dot: "#818CF8" },
  { value: "attention", label: "Atenção", statuses: ["blocked", "failed", "awaiting_clarification"], dot: "#F59E0B" },
  { value: "done", label: "Concluídas", statuses: ["completed", "closed", "finalizada", "deployed", "deployada"], dot: "#22C55E" },
]
// Chips de prioridade sem a palavra "Prioridade" repetida (limpa a faixa —
// o rótulo do grupo já comunica a categoria) e com a acentuação correta.
const PRIORITY_FILTERS: Array<{ value: Prioridade; label: string; dot: string }> = [
  { value: "alta", label: "Alta", dot: "#EF4444" },
  { value: "media", label: "Média", dot: "#F59E0B" },
  { value: "baixa", label: "Baixa", dot: "#64748B" },
]
const ICONS: Record<string, React.ComponentType<{ sx?: object }>> = {
  draft: EditNoteRounded, planned: ContentPasteRounded, analyzing: SearchRounded, ready: HourglassBottomRounded,
  running: SettingsRounded, completed: CheckCircleRounded, deployed: RocketLaunchRounded, waiting: PauseCircleRounded,
  repair: BuildRounded, attention: WarningAmberRounded, closed: CheckCircleRounded, cancelled: CheckCircleRounded,
}

const EMPTY_FILTERS: FiltrosMapa = { busca: "", status: [], projetoId: "", prioridade: "", origemProjetoId: "" }

/**
 * Botão "Iniciar todas" do quadro Rascunhos (tarefa task-p2-1445): despausa/
inicia de uma só vez todas as tarefas em rascunho, reutilizando a ação canônica
 * `start` da tela (POST /tarefas/:id/start por tarefa). Sem a prop (ou sem
 * tarefas elegíveis), o botão não aparece — mapa idêntico ao anterior.
 */
export interface IniciarTodasDraftsState {
  /** Total de tarefas draft visíveis no quadro. */
  totalElegiveis: number
  /** Quantas já foram enviadas nesta execução em lote. */
  enviados?: number
  busy?: boolean
}

function StationStartAllButton({ state, onIniciar }: { state: IniciarTodasDraftsState; onIniciar: () => void }) {
  const [confirmando, setConfirmando] = useState(false)
  if (!state.totalElegiveis) return null
  return (
    <Box data-testid="operation-map-draft-start-all" sx={{ display: "flex", alignItems: "center", gap: .75 }}>
      {!confirmando && !state.busy && (
        <Button size="small" variant="outlined" color="primary" startIcon={<PlayArrowRounded fontSize="small" />} onClick={() => setConfirmando(true)} aria-label={`Iniciar todas as ${state.totalElegiveis} tarefas em rascunho`} data-testid="operation-map-draft-start-all-btn">
          Iniciar todas ({state.totalElegiveis})
        </Button>
      )}
      {confirmando && !state.busy && (
        <Stack direction="row" spacing={.75} alignItems="center">
          <Typography sx={{ fontSize: 11, color: COCKPIT_SURFACE.textMuted }}>Iniciar {state.totalElegiveis} tarefa(s)?</Typography>
          <Button size="small" variant="contained" onClick={() => { setConfirmando(false); onIniciar() }} data-testid="operation-map-draft-start-all-confirm">Sim</Button>
          <Button size="small" onClick={() => setConfirmando(false)} data-testid="operation-map-draft-start-all-cancel">Não</Button>
        </Stack>
      )}
      {(state.busy || (state.enviados != null && state.enviados > 0)) && (
        <Typography data-testid="operation-map-draft-start-all-progress" sx={{ fontSize: 11, fontWeight: 700, color: cockpitStageToken("dev").pillText }}>
          Iniciando… {Math.max(state.enviados ?? 0, 0)}/{state.totalElegiveis}
        </Typography>
      )}
    </Box>
  )
}

/* ── Camada 2a (cockpit-v2-migracao-1): vocabulário visual do radar =========
   O estágio do cockpit (StageKey dos tokens da Camada 1) é derivado do status
   REAL da tarefa (FlowTask de `tarefas-com-status`). Nenhuma projeção nova:
   cor = estágio; pulso = atividade ao vivo (liveTaskIds vindos do payload
   realtime `motor.activity.updated` já tratado em OperationMapScreen). */

const STAGE_BY_STATUS: Record<string, StageKey> = {
  draft: "draft", planned: "draft", ready: "draft", paused: "draft",
  analyzing: "analysis",
  running: "dev", motor_fix: "dev",
  awaiting_clarification: "alert", blocked: "alert", failed: "alert",
  completed: "monitor", finalizada: "monitor",
  deployed: "deployada", deployada: "deployada",
  closed: "encerrada",
  cancelled: "cancelada", aborted: "cancelada",
}

/** Estágio do cockpit para o status real da tarefa (rótulo desconhecido → draft). */
export function cockpitStageForStatus(status: string): StageKey {
  return STAGE_BY_STATUS[status] ?? "draft"
}

/**
 * Realce do quadro 'Atenção' quando o Monitor está DESLIGADO (task-p2-1397/4):
 * borda mais espessa e cor de alto contraste derivada dos tokens do cockpit —
 * nenhum hex solto; a cor vem sempre do token `pillBorder` do estágio `alert`.
 */
const monitorPausadoAttentionSx = {
  borderWidth: 3,
  borderColor: cockpitStageToken("alert").pillBorder,
} as const

/** Cor do título do grupo (radar): groupTitles por estágio, com fallback da paleta. */
const stationTitleColor = (station: Station): string => {
  const stage = cockpitStageForStatus(station.statuses[0] ?? "draft")
  return (COCKPIT_RADAR.groupTitles as Partial<Record<StageKey, string>>)[stage] ?? cockpitStageToken(stage).pillText
}

// Pílula discreta para estatísticas de cabeçalho (token-only, funciona em tema claro/escuro).
const StatPill = ({ children, tone = "neutral" }: { children: React.ReactNode; tone?: "neutral" | "active" }) => (
  <Box sx={{ display: "inline-flex", alignItems: "center", px: 1.25, py: 0.25, borderRadius: 999, border: 1, borderColor: tone === "active" ? "primary.light" : "divider", bgcolor: "background.paper" }}>
    <Typography variant="caption" color="text.secondary" component="span" sx={{ whiteSpace: "nowrap", lineHeight: 1.4 }}>{children}</Typography>
  </Box>
)

// Rótulo de grupo da faixa de filtros rápidos ("Estado" / "Prioridade").
const FilterGroupLabel = ({ children }: { children: React.ReactNode }) => (
  <Typography component="span" sx={{ fontSize: "0.72rem", fontWeight: 600, textTransform: "uppercase", letterSpacing: ".05em", color: "text.secondary", mr: .25, lineHeight: 1.4, whiteSpace: "nowrap" }}>{children}</Typography>
)

// Chip de filtro rápido: dot + rótulo em inline-flex com gap REAL de ~6px
// (.75) garantido por sx próprio — não depende do spacing do Stack interno.
const QuickFilterChipLabel = ({ children }: { children: React.ReactNode }) => (
  <Stack direction="row" alignItems="center" component="span" sx={{ display: "inline-flex", gap: .75 }}>{children}</Stack>
)

// Dot de status dentro do chip (mesma linguagem das cores de estágio da maquete).
const FilterChipDot = ({ color }: { color: string }) => (
  <Box component="span" aria-hidden="true" sx={{ width: 6, height: 6, borderRadius: "50%", bgcolor: color, flexShrink: 0 }} />
)

// Conector sutil entre estações (setas discretas, aria-hidden preservado para os testes).
const StationConnector = () => (
  <Box sx={{ display: "flex", alignItems: "center", color: "#475569", fontSize: 15, flexShrink: 0, '@media (prefers-reduced-motion: reduce)': { opacity: 0.9 } }} aria-hidden="true">→</Box>
)

export interface OperationMapCanvasProps {
  tarefas: FlowTask[]
  /** Estado do lote "Iniciar todas" do quadro Rascunhos; ausente = botão oculto. */
  iniciarTodasDrafts?: IniciarTodasDraftsState
  /** Dispara o início em lote das tarefas draft (OperationMapScreen). */
  onIniciarTodasDrafts?: () => void
  /**
   * Funcionalidades (tarefa 1221): derivam os quadros dinâmicos 'func-<id>'
   * entre Concluídas e Deployadas para tarefas concluídas aguardando deploy.
   * Sem a prop (ou sem funcionalidade elegível), o mapa é o estático de antes.
   */
  funcionalidades?: TipoFuncionalidadeResumo[]
  selectedTaskId: number | ""
  projetos: Array<{ id: number; nome: string }>
  motorActivities?: MotorActivity[]
  /**
   * Camada 2a: ids de tarefas com atividade AO VIVO (workers/motor-activity do
   * evento realtime `motor.activity.updated`, já projetado em OperationMapScreen).
   * Dirige apenas o pulso do orb — nenhuma outra função; lista vazia (ou prop
   * ausente) deixa todos os orbs estáticos (mesmo estado visual anterior).
   */
  liveTaskIds?: Array<string | number>
  /** Fuso para o tooltip "Pausada desde" do marcador de pausa (task-p2-1371/4). */
  timezone?: string
  /**
   * Estado persistido do Monitor (GET /motor-state → monitorActive, task-p2-1397/4).
   * Quando `false`, o quadro 'Atenção' ganha borda chamativa e o rótulo
   * '(MONITOR PAUSADO)'. Padrão `true`: aparência atual inalterada.
   */
  monitorActive?: boolean
  filtros?: FiltrosMapa
  onFiltrosChange?: (filters: FiltrosMapa) => void
  onSelectTask: (id: number) => void
}

export default function OperationMapCanvas({ tarefas, funcionalidades = [], selectedTaskId, projetos, motorActivities = [], liveTaskIds = [], timezone = DEFAULT_TIMEZONE, monitorActive = true, filtros: externalFilters, onFiltrosChange, onSelectTask, iniciarTodasDrafts, onIniciarTodasDrafts }: OperationMapCanvasProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null)
  const markerElementsRef = useRef(new Map<number, HTMLElement>())
  const markerRectsRef = useRef(new Map<number, DOMRect>())
  const previousMarkerRectsRef = useRef(new Map<number, DOMRect>())
  const previousStatusesRef = useRef(new Map<number, string>())
  const animationsRef = useRef(new Map<number, Animation>())
  const [internalFilters, setInternalFilters] = useState(EMPTY_FILTERS)
  const [view, setView] = useState<"map" | "list">("map")
  const [filtersOpen, setFiltersOpen] = useState(true)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const filters = externalFilters ?? internalFilters
  const setFilters = onFiltrosChange ?? setInternalFilters
  const liveSet = useMemo(() => new Set(liveTaskIds.map(String)), [liveTaskIds])
  const filtered = useMemo(() => tarefas.filter(task => {
    const query = filters.busca.trim().toLocaleLowerCase("pt-BR")
    if (query && !(`#${task.id} ${task.titulo}`).toLocaleLowerCase("pt-BR").includes(query)) return false
    if (filters.projetoId !== "" && task.projetoId !== filters.projetoId) return false
    // Filtro por projeto de origem (roteador-macro-executor, subtarefa 3):
    // mantém tarefas cuja origem seja o projeto escolhido (ou, sem origem
    // declarada, tarefas do próprio projeto).
    const filtroOrigem = filters.origemProjetoId ?? ""
    if (filtroOrigem !== "" && (task.origemProjetoId ?? task.projetoId) !== filtroOrigem) return false
    if (filters.prioridade && deriveTaskPriority(task.status) !== filters.prioridade) return false
    if (filters.status.length && !filters.status.flatMap(value => STATUS_FILTERS.find(item => item.value === value)?.statuses ?? []).includes(task.status)) return false
    return true
  }), [tarefas, filters])
  // Quadros dinâmicos de funcionalidade (tarefa 1221): tarefas concluídas de
  // funcionalidades 'em_andamento' saem de Concluídas e ganham quadro próprio.
  const estacoesFunc = useMemo(() => estacoesFuncionalidades(
    tarefas.map(task => ({ id: task.id, status: task.status, funcionalidadeId: task.funcionalidadeId, updatedAt: task.updatedAt })),
    funcionalidades,
  ), [tarefas, funcionalidades])
  const mainStations = useMemo<Station[]>(() => {
    if (!estacoesFunc.estacoes.length) return MAIN_STATIONS
    const idxCompleted = MAIN_STATIONS.findIndex(station => station.id === "completed")
    const dinamicas: Station[] = estacoesFunc.estacoes.map(estacao => ({ id: estacao.id, label: estacao.label, description: "aguardando deploy", statuses: estacao.statuses, tone: estacao.tone }))
    return [...MAIN_STATIONS.slice(0, idxCompleted + 1), ...dinamicas, ...MAIN_STATIONS.slice(idxCompleted + 1)]
  }, [estacoesFunc])
  const estacaoInclui = (station: Station, task: FlowTask): boolean => {
    if (!station.statuses.includes(task.status)) return false
    const destino = estacoesFunc.tarefaParaEstacao.get(task.id)
    if (station.id === "completed") return destino === undefined
    if (station.id.startsWith("func-")) return destino === station.id
    return true
  }
  const activeFilters = filters.busca || filters.projetoId !== "" || filters.origemProjetoId || filters.prioridade || filters.status.length > 0
  const taskStation = (task: FlowTask) => ALL_STATIONS.find(station => station.statuses.includes(task.status)) ?? EXCEPTION_STATIONS[2]
  const byStation = (station: Station) => filtered.filter(task => estacaoInclui(station, task)).sort((a, b) => b.id - a.id)
  const updateFilters = (next: Partial<FiltrosMapa>) => setFilters({ ...filters, ...next })
  const toggleStatus = (value: string) => updateFilters({ status: filters.status.includes(value) ? filters.status.filter(item => item !== value) : [...filters.status, value] })
  const activityCount = new Set(motorActivities.map(activity => activity.taskId)).size

  useLayoutEffect(() => {
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    const containerRect = mapContainerRef.current?.getBoundingClientRect()

    if (!reducedMotion && containerRect) {
      tarefas.forEach(task => {
        const previousStatus = previousStatusesRef.current.get(task.id)
        const previousRect = previousMarkerRectsRef.current.get(task.id)
        const marker = markerElementsRef.current.get(task.id)
        const destinationRect = markerRectsRef.current.get(task.id)
        if (!previousStatus || previousStatus === task.status || !previousRect || !destinationRect || !marker || typeof marker.animate !== "function") return

        const deltaX = (previousRect.left - containerRect.left) - (destinationRect.left - containerRect.left)
        const deltaY = (previousRect.top - containerRect.top) - (destinationRect.top - containerRect.top)
        animationsRef.current.get(task.id)?.cancel()
        animationsRef.current.set(task.id, marker.animate(
          [
            { transform: `translate(${deltaX}px, ${deltaY}px)` },
            { transform: "translate(0px, 0px)" },
          ],
          { duration: 3000, easing: "ease-out", fill: "both" },
        ))
      })
    }

    previousMarkerRectsRef.current = new Map(markerRectsRef.current)
    previousStatusesRef.current = new Map(tarefas.map(task => [task.id, task.status]))
  }, [tarefas])

  useEffect(() => () => {
    animationsRef.current.forEach(animation => animation.cancel())
    animationsRef.current.clear()
  }, [])

  // Orb do radar (Camada 2a): marcador da tarefa como nó do cockpit — cor pelo
  // estágio real, pulso pela atividade ao vivo, anel de seleção do HTML-fonte.
  // Mantém todos os ganchos do V1: testid, aria-label, tooltip, espera de
  // capacidade (ampulheta + número) e o registro do elemento p/ animação FLIP.
  const Marker = ({ task, station }: { task: FlowTask; station: Station }) => {
    const selected = task.id === selectedTaskId
    const stage = cockpitStageForStatus(task.status)
    const token = cockpitStageToken(stage)
    // Sem dono (running sem lease/sessão) não pulsa nem conta como atividade viva.
    const live = liveSet.has(String(task.id)) && task.status !== "paused" && !isOwnerlessRunning(task)
    // Pausa é fato da tarefa, não da estação (task-p2-1371/4): o badge da bolinha
    // segue `pausada` (derivada de pausedAt) OU status 'paused', e reflete o estado
    // otimista aplicado no clique (subtarefas 3/R4) porque a lista é atualizada já.
    const taPausada = task.pausada === true || task.status === "paused"
    const pausadaDesde = taPausada && task.pausedAt ? formatarDataHora(task.pausedAt, timezone) : ""
    const label = `#${task.id}`
    const orbSx = {
      ...cockpitOrbSx(stage, "sm"),
      animation: live ? token.orbAnimation ?? undefined : undefined,
      ...(selected ? cockpitOrbSelectedSx() : null),
      "&:hover": { background: token.orbBackgroundHover ?? token.orbBackground, transform: "scale(1.05)" },
    }
    return <Tooltip title={<Box><Typography variant="caption" display="block" fontWeight={700}>#{task.id} {task.titulo}</Typography><Typography variant="caption" display="block">{station.label} · Projeto {task.projetoNome ?? task.projetoId}</Typography>{task.capacityWait && <Typography variant="caption" display="block" fontWeight={700} data-testid={`operation-map-task-capacity-wait-tooltip-${task.id}`}>{capacityWaitMessage(task.capacityWait)}</Typography>}{isOwnerlessRunning(task) && <Typography variant="caption" display="block" fontWeight={700} data-testid={`operation-map-task-ownerless-tooltip-${task.id}`}>Sem dono · {ownerlessReason(task)}</Typography>}{taPausada && <Typography variant="caption" display="block" fontWeight={700} data-testid={`operation-map-task-paused-tooltip-${task.id}`}>{pausadaDesde ? `Pausada desde ${pausadaDesde}` : "Tarefa pausada"}</Typography>}</Box>} arrow>
      <IconButton ref={(element: HTMLButtonElement | null) => {
        if (!element) return
        markerElementsRef.current.set(task.id, element)
        markerRectsRef.current.set(task.id, element.getBoundingClientRect())
      }} size="small" onClick={() => onSelectTask(task.id)} aria-label={`Abrir tarefa ${task.id}: ${task.titulo}`} data-testid={`operation-map-task-${task.id}`} data-stage={stage} data-live={live ? "true" : "false"} data-selection-border-width={selected ? 4 : 0} data-selection-border-color={selected ? "secondary.main" : undefined} sx={{ p: 0, position: "relative", borderRadius: "50%", lineHeight: 1 }}>
        <Box component="span" sx={orbSx}>
          {/* Aguardando capacidade: ampulheta + número convivem — o marcador nunca perde o identificador (tarefa 1039). */}
          {task.capacityWait ? (
            <Box component="span" data-testid={`operation-map-task-capacity-wait-${task.id}`} aria-label="Aguardando capacidade" sx={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 0.125 }}>
              <HourglassBottomRounded sx={{ fontSize: 11, color: "inherit" }} />
              <Typography component="span" sx={{ fontSize: 9, fontWeight: 700, lineHeight: 1, color: "inherit", userSelect: "none", whiteSpace: "nowrap" }}>{label}</Typography>
            </Box>
          ) : isOwnerlessRunning(task) ? (
            /* Sem dono (running sem lease/sessão): ampulheta + número convivem — o marcador nunca perde o identificador. */
            <Box component="span" data-testid={`operation-map-task-ownerless-${task.id}`} aria-label="Sem dono" title={ownerlessReason(task)} sx={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 0.125 }}>
              <HourglassBottomRounded sx={{ fontSize: 11, color: "inherit" }} />
              <Typography component="span" sx={{ fontSize: 9, fontWeight: 700, lineHeight: 1, color: "inherit", userSelect: "none", whiteSpace: "nowrap" }}>{label}</Typography>
            </Box>
          ) : <Typography component="span" sx={{ fontSize: 10.5, fontWeight: 700, lineHeight: 1, color: "inherit", userSelect: "none", whiteSpace: "nowrap" }}>{label}</Typography>}
        </Box>
        {taPausada && <Box component="span" data-testid={`operation-map-task-paused-${task.id}`} aria-label="Tarefa pausada" sx={{ position: "absolute", top: -2, right: -2, width: 11, height: 11, borderRadius: "50%", bgcolor: "#FBBF24", border: `1px solid ${COCKPIT_SURFACE.card }`, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>
          <PauseCircleRounded sx={{ fontSize: 9, color: "#070A12" }} />
        </Box>}
      </IconButton>
    </Tooltip>
  }

  const StationNode = ({ station }: { station: Station }) => {
    const stationTasks = byStation(station)
    const allStationTasks = tarefas.filter(task => estacaoInclui(station, task))
    const isExpanded = expanded.has(station.id)
    const visible = isExpanded ? stationTasks : stationTasks.slice(0, 5)
    const Icon = station.id.startsWith("func-") ? HourglassBottomRounded : ICONS[station.id]
    const titleColor = stationTitleColor(station)
    // Monitor desligado → quadro 'Atenção' com borda chamativa + rótulo sobre o
    // quadro; pointer-events:none garante que a etiqueta não bloqueia os cards.
    const monitorPausado = !monitorActive && station.id === "attention"

    return <Paper variant="outlined" data-testid={`operation-station-${station.id}`} sx={{ position: "relative", minWidth: { xs: 170, md: 190 }, flex: "1 1 0", display: "flex", flexDirection: "column", p: 1.5, borderRadius: 2, border: `1px solid ${COCKPIT_SURFACE.cardBorder}`, borderTop: `2px solid ${titleColor}`, bgcolor: COCKPIT_SURFACE.card, ...(monitorPausado ? monitorPausadoAttentionSx : null), opacity: stationTasks.length ? 1 : 0.72, transition: "border-color 180ms ease, opacity 180ms ease", '@media (prefers-reduced-motion: reduce)': { transition: "none" } }}>
      {monitorPausado && (
        <Box aria-hidden="true" data-testid="operation-map-monitor-pausado" sx={{ position: "absolute", top: -13, left: "50%", transform: "translateX(-50%)", px: 1.25, py: .25, borderRadius: 999, bgcolor: COCKPIT_SURFACE.card, border: `2px solid ${cockpitStageToken("alert").pillBorder}`, pointerEvents: "none", zIndex: 1 }}>
          <Typography component="span" sx={{ fontSize: 10.5, fontWeight: 800, letterSpacing: ".06em", whiteSpace: "nowrap", color: cockpitStageToken("alert").pillText }}>(MONITOR PAUSADO)</Typography>
        </Box>
      )}
      <Stack direction="row" spacing={1} alignItems="flex-start"><Box sx={{ display: "flex", alignItems: "center", pt: 0.25 }}><Icon sx={{ color: titleColor, fontSize: 20 }} /></Box><Box sx={{ minWidth: 0, flex: 1 }}><Typography variant="caption" component="div" fontWeight={700} textTransform="uppercase" letterSpacing=".08em" noWrap sx={{ color: titleColor, fontFamily: COCKPIT_SURFACE.fontSans }}>{station.label}</Typography><Typography variant="caption" component="div" sx={{ lineHeight: 1.5, mt: 0.25, color: COCKPIT_SURFACE.textMuted }} noWrap>{station.description}</Typography></Box><Typography variant="h6" fontWeight={800} lineHeight={1.1} sx={{ minWidth: "1.5ch", textAlign: "right", fontFamily: COCKPIT_SURFACE.fontMono, color: COCKPIT_SURFACE.text }} data-testid={`operation-count-${station.id}`}>{allStationTasks.length}</Typography></Stack>
      <Box sx={{ flex: 1, minHeight: 44, mt: 1.25, display: "flex", gap: .75, alignItems: "center", alignContent: "center", flexWrap: "wrap" }}>{visible.map(task => <Marker key={task.id} task={task} station={station} />)}{!stationTasks.length && <Typography variant="caption" sx={{ color: COCKPIT_SURFACE.textSubtle }}>vazio</Typography>}{stationTasks.length > 5 && <Button size="small" onClick={() => setExpanded(old => { const next = new Set(old); if (isExpanded) next.delete(station.id); else next.add(station.id); return next })} sx={{ minWidth: 0, p: 0, ml: "auto", color: COCKPIT_SURFACE.textMuted, fontSize: 11, "&:hover": { color: COCKPIT_SURFACE.text } }}>+{isExpanded ? " recolher" : ` ${stationTasks.length - 5}`}</Button>}</Box>
    </Paper>
  }

  // Item da visualização "Lista" do radar (vocabulário `.listItem` do cockpit):
  // card escuro com número, título, barra de progresso real (verified/total) e
  // dot de estágio — mantendo a mesma coleção `filtered` (1:1 com a API).
  const RadarListItem = ({ task }: { task: FlowTask }) => {
    const selected = task.id === selectedTaskId
    const stage = cockpitStageForStatus(task.status)
    // Sem dono não pulsa nem conta como atividade viva na lista do radar.
    const live = liveSet.has(String(task.id)) && task.status !== "paused" && !isOwnerlessRunning(task)
    const total = task.progresso?.total ?? 0
    const progress = total > 0 ? Math.min(100, Math.round((task.progresso!.verified / total) * 100)) : 50
    const station = taskStation(task)
    const ownerless = isOwnerlessRunning(task)
    const statusLine = ownerless
      ? `Sem dono · ${ownerlessReason(task)}`
      : task.status === "paused" ? "Pausada" : task.capacityWait ? capacityWaitMessage(task.capacityWait) : station.label
    return <ButtonBase onClick={() => onSelectTask(task.id)} aria-label={`Abrir tarefa ${task.id}: ${task.titulo}`} data-testid={`operation-map-task-${task.id}`} data-stage={stage} data-live={live ? "true" : "false"} sx={{ display: "block", width: "100%", textAlign: "left", p: 1.5, borderRadius: 2, border: `1px solid ${selected ? COCKPIT_RADAR.listItem.borderSelected : COCKPIT_RADAR.listItem.border}`, bgcolor: selected ? COCKPIT_RADAR.listItem.backgroundSelected : COCKPIT_RADAR.listItem.background, transition: "background-color 150ms ease, border-color 150ms ease", "&:hover": { bgcolor: COCKPIT_RADAR.listItem.hoverBackground } }}>
      <Stack spacing={.5}>
        <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
          <Typography component="span" sx={{ fontFamily: COCKPIT_SURFACE.fontMono, fontSize: 12, fontWeight: 700, color: COCKPIT_SURFACE.textStrong }}>#{task.id}</Typography>
          <Typography component="span" sx={{ fontSize: 10, color: COCKPIT_SURFACE.textSubtle, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{task.projetoNome ?? (task.projetoId !== "" ? `Projeto ${task.projetoId}` : "")}</Typography>
        </Stack>
        <Typography sx={{ fontSize: 12.5, fontWeight: 600, color: COCKPIT_SURFACE.textSecondary, lineHeight: 1.35, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{task.titulo}</Typography>
        <Box sx={cockpitProgressTrackSx()}><Box sx={cockpitProgressBarSx(stage, progress)} /></Box>
        <Stack direction="row" spacing={.75} alignItems="center" sx={{ minWidth: 0 }}>
          <Box component="span" sx={cockpitDotSx(stage, { live })} />
          <Typography sx={{ fontSize: 11, color: COCKPIT_SURFACE.textMuted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{statusLine}</Typography>
        </Stack>
      </Stack>
    </ButtonBase>
  }

  return <Paper ref={mapContainerRef} variant="outlined" data-testid="operation-map-canvas" sx={{ overflow: "hidden" }}>
    <Stack spacing={1.5} sx={{ p: { xs: 1.5, md: 2 } }}>
      <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" alignItems={{ xs: "stretch", md: "center" }} spacing={1}>
        <Stack direction="row" spacing={1} alignItems="center"><AccountTreeRounded color="primary" /><Box><Typography variant="h6" fontWeight={800}>Mapa da operação</Typography><Typography variant="body2" color="text.secondary">Fluxo vivo de tarefas e intervenções</Typography></Box></Stack>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap><StatPill><Box component="span" sx={{ fontWeight: 700, color: "text.primary" }}>{filtered.length}</Box> de {tarefas.length} tarefas</StatPill><StatPill tone={activityCount ? "active" : "neutral"}><Box component="span" sx={{ color: activityCount ? "primary.main" : "text.disabled", mr: .5 }}>●</Box><Box component="span" sx={{ fontWeight: 700, color: activityCount ? "text.primary" : "text.secondary" }}>{activityCount}</Box> em atividade</StatPill><Button size="small" startIcon={<FilterAltRounded />} onClick={() => setFiltersOpen(open => !open)} aria-expanded={filtersOpen}>{filtersOpen ? "Ocultar filtros" : activeFilters ? "Filtros ativos" : "Mostrar filtros"}</Button></Stack>
      </Stack>
      <Collapse in={filtersOpen}>
        {/* Linha 2 — pesquisa e seletores com larguras equilibradas e mesma
            altura (40px), sem os chips competindo espaço na mesma linha. */}
        <Box sx={{ display: "grid", gap: 1.5, gridTemplateColumns: { xs: "1fr", md: "minmax(260px, 1fr) 210px 210px" }, "& .MuiInputBase-root": { height: 40 } }}>
          <TextField size="small" fullWidth placeholder="Buscar tarefa…" value={filters.busca} onChange={event => updateFilters({ busca: event.target.value })} InputProps={{ startAdornment: <SearchRounded fontSize="small" sx={{ mr: .75, color: "text.secondary" }} /> }} inputProps={{ "aria-label": "Buscar tarefa" }} />
          <FormControl size="small"><InputLabel>Projeto</InputLabel><Select label="Projeto" aria-label="Filtrar por projeto" value={filters.projetoId} onChange={event => updateFilters({ projetoId: event.target.value as number | "" })}><MenuItem value="">Todos os projetos</MenuItem>{projetos.map(project => <MenuItem key={project.id} value={project.id}>{project.nome}</MenuItem>)}</Select></FormControl>
          <FormControl size="small"><InputLabel>Projeto de origem</InputLabel><Select label="Projeto de origem" aria-label="Filtrar por projeto de origem" value={filters.origemProjetoId ?? ""} onChange={event => updateFilters({ origemProjetoId: event.target.value as number | "" })} data-testid="map-filter-origem-projeto"><MenuItem value="">Todas as origens</MenuItem>{projetos.map(project => <MenuItem key={project.id} value={project.id}>{project.nome}</MenuItem>)}</Select></FormControl>
        </Box>
        {/* Linha 3 — faixa dedicada de filtros rápidos em uma única linha,
            agrupados por categoria (Estado | Prioridade) com divisor sutil.
            Gap da faixa = 12px entre linhas / 16px entre colunas; grupos
            quebram em wrap; divisor vertical fixo de 1px, oculto em xs. */}
        <Stack direction="row" alignItems="center" spacing={2} useFlexGap data-testid="operation-map-quick-filters" sx={{ mt: 1.5, flexWrap: "wrap", rowGap: 1.5 }}>
          <Stack direction="row" alignItems="center" spacing={.75} useFlexGap sx={{ flexWrap: "wrap", rowGap: 1 }}>
            <FilterGroupLabel>Estado</FilterGroupLabel>
            {STATUS_FILTERS.map(item => <Chip key={item.value} size="small" label={<QuickFilterChipLabel><FilterChipDot color={item.dot} />{item.label}</QuickFilterChipLabel>} clickable color={filters.status.includes(item.value) ? "primary" : "default"} variant={filters.status.includes(item.value) ? "filled" : "outlined"} onClick={() => toggleStatus(item.value)} />)}
          </Stack>
          {/* Divisor ESTADO | PRIORIDADE — barra vertical compacta; oculto em xs. */}
          <Box aria-hidden="true" sx={{ width: 1, minWidth: 1, height: 20, flexShrink: 0, bgcolor: "divider", display: { xs: "none", md: "block" } }} />
          <Stack direction="row" alignItems="center" spacing={.75} useFlexGap sx={{ flexWrap: "wrap", rowGap: 1 }}>
            <FilterGroupLabel>Prioridade</FilterGroupLabel>
            {PRIORITY_FILTERS.map(level => <Chip key={level.value} size="small" label={<QuickFilterChipLabel><FilterChipDot color={level.dot} />{level.label}</QuickFilterChipLabel>} clickable color={filters.prioridade === level.value ? "primary" : "default"} variant={filters.prioridade === level.value ? "filled" : "outlined"} onClick={() => updateFilters({ prioridade: filters.prioridade === level.value ? "" : level.value })} />)}
          </Stack>
        </Stack>
      </Collapse>
      <Stack direction="row" justifyContent="space-between" alignItems="center"><Tabs value={view} onChange={(_, value) => setView(value)} aria-label="Visualização da operação"><Tab value="map" label="Mapa" /><Tab value="list" label="Lista" /></Tabs>{activeFilters && <Button size="small" onClick={() => setFilters(EMPTY_FILTERS)}>Limpar filtros</Button>}</Stack>
      {view === "map" ? <Box data-testid="operation-map-radar" sx={{ ...cockpitRootSx(), borderRadius: 2, p: { xs: 1.25, md: 1.75 } }}>
        <Stack spacing={2}>
          <Stack direction="row" alignItems="stretch" sx={{ flexWrap: "wrap", gap: { xs: 1, md: 1.5 } }}>{mainStations.map((station, index) => <React.Fragment key={station.id}><Box sx={{ display: "flex", alignItems: "stretch", gap: 0.75, flex: "1 1 190px", minWidth: 0 }}><StationNode station={station} />{index < mainStations.length - 1 && <StationConnector />}</Box>{iniciarTodasDrafts && onIniciarTodasDrafts && station.id === "draft" && (
            <Stack justifyContent="center"><StationStartAllButton state={iniciarTodasDrafts} onIniciar={onIniciarTodasDrafts} /></Stack>
          )}</React.Fragment>)}</Stack>
          <Stack direction="row" spacing={1.5} alignItems="center" sx={{ flexWrap: "wrap" }}><Typography variant="overline" sx={{ letterSpacing: ".12em", color: COCKPIT_SURFACE.textMuted }}>Exceções / intervenções</Typography><Box sx={{ height: 1, bgcolor: COCKPIT_SURFACE.divider, flex: 1, minWidth: 100 }} /></Stack>
          <Stack direction="row" alignItems="stretch" sx={{ flexWrap: "wrap", gap: { xs: 1, md: 1.5 } }}>{EXCEPTION_STATIONS.map((station, index) => <React.Fragment key={station.id}><Box sx={{ display: "flex", alignItems: "stretch", gap: 0.75, flex: "1 1 190px", minWidth: 0 }}><StationNode station={station} />{index < EXCEPTION_STATIONS.length - 1 && <StationConnector />}</Box></React.Fragment>)}</Stack>
          {/* Legenda de cores do radar (vocabulário da maquete, tokens da Camada 1). */}
          <Stack direction="row" spacing={1.5} divider={<Box sx={{ width: 1, height: 12, bgcolor: COCKPIT_SURFACE.dividerSoft }} />} sx={{ px: .5, flexWrap: "wrap", rowGap: .75 }} data-testid="operation-map-legend">{COCKPIT_RADAR.legend.map(item => <Box key={item.key} sx={{ display: "inline-flex", alignItems: "center", gap: .5 }}><Box component="span" sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: item.color, boxShadow: `0 0 6px ${item.color}` }} /><Typography component="span" sx={{ fontSize: 10, color: COCKPIT_SURFACE.textMuted }}>{item.label}</Typography></Box>)}</Stack>
        </Stack>
      </Box> : <Box data-testid="operation-map-radar-list" sx={{ ...cockpitRootSx(), borderRadius: 2, p: { xs: 1.25, md: 1.75 } }}>
        {filtered.length ? <Stack spacing={1}>{filtered.map(task => <RadarListItem key={task.id} task={task} />)}</Stack> : <Typography sx={{ py: 3, textAlign: "center", fontSize: 12, color: COCKPIT_SURFACE.textSubtle }}>Nenhuma tarefa corresponde aos filtros.</Typography>}
      </Box>}
    </Stack>
  </Paper>
}
