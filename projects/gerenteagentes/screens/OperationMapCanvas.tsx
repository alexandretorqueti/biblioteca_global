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
  RocketLaunchRounded,
  SearchRounded,
  SettingsRounded,
  WarningAmberRounded,
} from "@mui/icons-material"
import {
  Box,
  Button,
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
import { capacityWaitMessage, type FiltrosMapa, type FlowTask, type MotorActivity } from "./TaskFlowMap"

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
  { value: "active", label: "Em execução", statuses: ["running", "analyzing", "motor_fix"] },
  { value: "attention", label: "Atenção", statuses: ["blocked", "failed", "awaiting_clarification"] },
  { value: "done", label: "Concluídas", statuses: ["completed", "closed", "finalizada", "deployed", "deployada"] },
]
const ICONS: Record<string, React.ComponentType<{ sx?: object }>> = {
  draft: EditNoteRounded, planned: ContentPasteRounded, analyzing: SearchRounded, ready: HourglassBottomRounded,
  running: SettingsRounded, completed: CheckCircleRounded, deployed: RocketLaunchRounded, waiting: PauseCircleRounded,
  repair: BuildRounded, attention: WarningAmberRounded, closed: CheckCircleRounded, cancelled: CheckCircleRounded,
}

const toneColor = (tone: StationTone): "text.disabled" | "primary.main" | "success.main" | "warning.main" | "error.main" => ({
  neutral: "text.disabled", active: "primary.main", success: "success.main", warning: "warning.main", danger: "error.main",
}[tone])

const EMPTY_FILTERS: FiltrosMapa = { busca: "", status: [], projetoId: "", prioridade: "", origemProjetoId: "" }

// Pílula discreta para estatísticas de cabeçalho (token-only, funciona em tema claro/escuro).
const StatPill = ({ children, tone = "neutral" }: { children: React.ReactNode; tone?: "neutral" | "active" }) => (
  <Box sx={{ display: "inline-flex", alignItems: "center", px: 1.25, py: 0.25, borderRadius: 999, border: 1, borderColor: tone === "active" ? "primary.light" : "divider", bgcolor: "background.paper" }}>
    <Typography variant="caption" color="text.secondary" component="span" sx={{ whiteSpace: "nowrap", lineHeight: 1.4 }}>{children}</Typography>
  </Box>
)

// Conector sutil entre estações (setas discretas, aria-hidden preservado para os testes).
const StationConnector = () => (
  <Box sx={{ display: "flex", alignItems: "center", color: "text.disabled", fontSize: 15, flexShrink: 0, '@media (prefers-reduced-motion: reduce)': { opacity: 0.9 } }} aria-hidden="true">→</Box>
)

export interface OperationMapCanvasProps {
  tarefas: FlowTask[]
  /**
   * Funcionalidades (tarefa 1221): derivam os quadros dinâmicos 'func-<id>'
   * entre Concluídas e Deployadas para tarefas concluídas aguardando deploy.
   * Sem a prop (ou sem funcionalidade elegível), o mapa é o estático de antes.
   */
  funcionalidades?: TipoFuncionalidadeResumo[]
  selectedTaskId: number | ""
  projetos: Array<{ id: number; nome: string }>
  motorActivities?: MotorActivity[]
  filtros?: FiltrosMapa
  onFiltrosChange?: (filters: FiltrosMapa) => void
  onSelectTask: (id: number) => void
}

export default function OperationMapCanvas({ tarefas, funcionalidades = [], selectedTaskId, projetos, motorActivities = [], filtros: externalFilters, onFiltrosChange, onSelectTask }: OperationMapCanvasProps) {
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

  const Marker = ({ task, station }: { task: FlowTask; station: Station }) => {
    const selected = task.id === selectedTaskId
    const priority = deriveTaskPriority(task.status)
    const priorityColor: Record<Prioridade, "error.main" | "warning.main" | "success.main"> = { alta: "error.main", media: "warning.main", baixa: "success.main" }
    const label = `#${task.id}`
    return <Tooltip title={<Box><Typography variant="caption" display="block" fontWeight={700}>#{task.id} {task.titulo}</Typography><Typography variant="caption" display="block">{station.label} · Projeto {task.projetoNome ?? task.projetoId}</Typography>{task.capacityWait && <Typography variant="caption" display="block" fontWeight={700} data-testid={`operation-map-task-capacity-wait-tooltip-${task.id}`}>{capacityWaitMessage(task.capacityWait)}</Typography>}</Box>} arrow>
      <IconButton ref={(element: HTMLButtonElement | null) => {
        if (!element) return
        markerElementsRef.current.set(task.id, element)
        markerRectsRef.current.set(task.id, element.getBoundingClientRect())
      }} size="small" onClick={() => onSelectTask(task.id)} aria-label={`Abrir tarefa ${task.id}: ${task.titulo}`} data-testid={`operation-map-task-${task.id}`} data-selection-border-width={selected ? 4 : 0} data-selection-border-color={selected ? "secondary.main" : undefined} sx={{ p: 0, color: priorityColor[priority], border: selected ? 4 : 0, borderColor: "secondary.main", borderRadius: "50%", outline: task.capacityWait ? "2px dashed" : undefined, outlineColor: task.capacityWait ? "warning.main" : undefined, '&:hover': { bgcolor: "action.hover" } }}>
        <Box sx={{ width: 30, height: 30, borderRadius: "50%", bgcolor: "currentColor", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: station.tone === "active" ? "0 0 0 3px color-mix(in srgb, currentColor 18%, transparent)" : undefined }}>
          {/* Aguardando capacidade: ampulheta + número convivem — o marcador nunca perde o identificador (tarefa 1039). */}
          {task.capacityWait ? (
            <Box component="span" data-testid={`operation-map-task-capacity-wait-${task.id}`} aria-label="Aguardando capacidade" sx={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 0.125 }}>
              <HourglassBottomRounded sx={{ fontSize: 11, color: "white" }} />
              <Typography component="span" sx={{ fontSize: 8.5, fontWeight: 700, lineHeight: 1, color: "white", userSelect: "none", whiteSpace: "nowrap" }}>{label}</Typography>
            </Box>
          ) : <Typography component="span" sx={{ fontSize: 10, fontWeight: 700, lineHeight: 1, color: "white", userSelect: "none", whiteSpace: "nowrap" }}>{label}</Typography>}
        </Box>
      </IconButton>
    </Tooltip>
  }

  const StationNode = ({ station }: { station: Station }) => {
    const stationTasks = byStation(station)
    const allStationTasks = tarefas.filter(task => estacaoInclui(station, task))
    const isExpanded = expanded.has(station.id)
    const visible = isExpanded ? stationTasks : stationTasks.slice(0, 5)
    const Icon = station.id.startsWith("func-") ? HourglassBottomRounded : ICONS[station.id]
    return <Paper variant="outlined" data-testid={`operation-station-${station.id}`} sx={{ minWidth: { xs: 170, md: 190 }, flex: "1 1 0", display: "flex", flexDirection: "column", p: 1.5, borderRadius: 2, borderTop: 2, borderTopColor: toneColor(station.tone), borderColor: "divider", bgcolor: "background.paper", opacity: stationTasks.length ? 1 : 0.75, transition: "border-color 180ms ease, opacity 180ms ease", '@media (prefers-reduced-motion: reduce)': { transition: "none" } }}>
      <Stack direction="row" spacing={1} alignItems="flex-start"><Box sx={{ display: "flex", alignItems: "center", pt: 0.25 }}><Icon sx={{ color: toneColor(station.tone), fontSize: 20 }} /></Box><Box sx={{ minWidth: 0, flex: 1 }}><Typography variant="caption" component="div" fontWeight={800} textTransform="uppercase" letterSpacing=".06em" noWrap>{station.label}</Typography><Typography variant="caption" color="text.secondary" component="div" sx={{ lineHeight: 1.5, mt: 0.25 }} noWrap>{station.description}</Typography></Box><Typography variant="h6" fontWeight={800} lineHeight={1.1} sx={{ minWidth: "1.5ch", textAlign: "right" }} data-testid={`operation-count-${station.id}`}>{allStationTasks.length}</Typography></Stack>
      <Box sx={{ flex: 1, minHeight: 31, mt: 1.25, display: "flex", gap: .5, alignItems: "center", alignContent: "center", flexWrap: "wrap" }}>{visible.map(task => <Marker key={task.id} task={task} station={station} />)}{!stationTasks.length && <Typography variant="caption" color="text.disabled">vazio</Typography>}{stationTasks.length > 5 && <Button size="small" onClick={() => setExpanded(old => { const next = new Set(old); if (isExpanded) next.delete(station.id); else next.add(station.id); return next })} sx={{ minWidth: 0, p: 0, ml: "auto", color: "text.secondary", fontSize: 11 }}>+{isExpanded ? " recolher" : ` ${stationTasks.length - 5}`}</Button>}</Box>
    </Paper>
  }

  return <Paper ref={mapContainerRef} variant="outlined" data-testid="operation-map-canvas" sx={{ overflow: "hidden" }}>
    <Stack spacing={1.5} sx={{ p: { xs: 1.5, md: 2 } }}>
      <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" alignItems={{ xs: "stretch", md: "center" }} spacing={1}>
        <Stack direction="row" spacing={1} alignItems="center"><AccountTreeRounded color="primary" /><Box><Typography variant="h6" fontWeight={800}>Mapa da operação</Typography><Typography variant="body2" color="text.secondary">Fluxo vivo de tarefas e intervenções</Typography></Box></Stack>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap><StatPill><Box component="span" sx={{ fontWeight: 700, color: "text.primary" }}>{filtered.length}</Box> de {tarefas.length} tarefas</StatPill><StatPill tone={activityCount ? "active" : "neutral"}><Box component="span" sx={{ color: activityCount ? "primary.main" : "text.disabled", mr: .5 }}>●</Box><Box component="span" sx={{ fontWeight: 700, color: activityCount ? "text.primary" : "text.secondary" }}>{activityCount}</Box> em atividade</StatPill><Button size="small" startIcon={<FilterAltRounded />} onClick={() => setFiltersOpen(open => !open)}>{activeFilters ? "Filtros ativos" : "Filtros"}</Button></Stack>
      </Stack>
      <Collapse in={filtersOpen}><Stack direction={{ xs: "column", md: "row" }} spacing={1} alignItems={{ xs: "stretch", md: "center" }}>
        <TextField size="small" fullWidth placeholder="Buscar tarefa…" value={filters.busca} onChange={event => updateFilters({ busca: event.target.value })} InputProps={{ startAdornment: <SearchRounded fontSize="small" sx={{ mr: .75, color: "text.secondary" }} /> }} inputProps={{ "aria-label": "Buscar tarefa" }} />
        <FormControl size="small" sx={{ minWidth: 180 }}><InputLabel>Projeto</InputLabel><Select label="Projeto" value={filters.projetoId} onChange={event => updateFilters({ projetoId: event.target.value as number | "" })}><MenuItem value="">Todos os projetos</MenuItem>{projetos.map(project => <MenuItem key={project.id} value={project.id}>{project.nome}</MenuItem>)}</Select></FormControl>
        <FormControl size="small" sx={{ minWidth: 200 }}><InputLabel>Projeto de origem</InputLabel><Select label="Projeto de origem" value={filters.origemProjetoId ?? ""} onChange={event => updateFilters({ origemProjetoId: event.target.value as number | "" })} data-testid="map-filter-origem-projeto"><MenuItem value="">Todas as origens</MenuItem>{projetos.map(project => <MenuItem key={project.id} value={project.id}>{project.nome}</MenuItem>)}</Select></FormControl>
        <Stack direction="row" spacing={.5} flexWrap="wrap" useFlexGap>{STATUS_FILTERS.map(item => <Chip key={item.value} size="small" label={item.label} clickable color={filters.status.includes(item.value) ? "primary" : "default"} variant={filters.status.includes(item.value) ? "filled" : "outlined"} onClick={() => toggleStatus(item.value)} />)}{(["alta", "media", "baixa"] as Prioridade[]).map(level => <Chip key={level} size="small" label={`Prioridade ${level}`} clickable color={filters.prioridade === level ? "primary" : "default"} variant={filters.prioridade === level ? "filled" : "outlined"} onClick={() => updateFilters({ prioridade: filters.prioridade === level ? "" : level })} />)}</Stack>
      </Stack></Collapse>
      <Stack direction="row" justifyContent="space-between" alignItems="center"><Tabs value={view} onChange={(_, value) => setView(value)} aria-label="Visualização da operação"><Tab value="map" label="Mapa da operação" /><Tab value="list" label="Lista" /></Tabs>{activeFilters && <Button size="small" onClick={() => setFilters(EMPTY_FILTERS)}>Limpar filtros</Button>}</Stack>
      {view === "map" ? <Stack spacing={2} sx={{ pb: .5 }}><Stack direction="row" alignItems="stretch" sx={{ flexWrap: "wrap", gap: { xs: 1, md: 1.5 } }}>{mainStations.map((station, index) => <React.Fragment key={station.id}><Box sx={{ display: "flex", alignItems: "stretch", gap: 0.75, flex: "1 1 190px", minWidth: 0 }}><StationNode station={station} />{index < mainStations.length - 1 && <StationConnector />}</Box></React.Fragment>)}</Stack><Stack direction="row" spacing={1.5} alignItems="center" sx={{ flexWrap: "wrap" }}><Typography variant="overline" color="text.secondary" sx={{ letterSpacing: ".12em" }}>Exceções / intervenções</Typography><Box sx={{ height: 1, bgcolor: "divider", flex: 1, minWidth: 100 }} /></Stack><Stack direction="row" alignItems="stretch" sx={{ flexWrap: "wrap", gap: { xs: 1, md: 1.5 } }}>{EXCEPTION_STATIONS.map((station, index) => <React.Fragment key={station.id}><Box sx={{ display: "flex", alignItems: "stretch", gap: 0.75, flex: "1 1 190px", minWidth: 0 }}><StationNode station={station} />{index < EXCEPTION_STATIONS.length - 1 && <StationConnector />}</Box></React.Fragment>)}</Stack></Stack> : <Stack spacing={.5}>{filtered.map(task => <Button key={task.id} onClick={() => onSelectTask(task.id)} sx={{ justifyContent: "flex-start", textTransform: "none", color: "text.primary", borderBottom: 1, borderColor: "divider", borderRadius: 0, py: .75 }}><Box sx={{ width: 9, height: 9, borderRadius: "50%", bgcolor: "primary.main", mr: 1 }} /><Typography variant="body2" noWrap sx={{ flex: 1, textAlign: "left" }}>#{task.id} {task.titulo}</Typography><Chip size="small" label={taskStation(task).label} /></Button>)}{!filtered.length && <Typography color="text.secondary" sx={{ py: 3, textAlign: "center" }}>Nenhuma tarefa corresponde aos filtros.</Typography>}</Stack>}
    </Stack>
  </Paper>
}
