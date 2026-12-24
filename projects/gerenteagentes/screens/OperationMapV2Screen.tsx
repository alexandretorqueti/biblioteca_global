/**
 * OperationMapV2Screen — "Mapa de Agentes 2" (cockpit de operação).
 *
 * Port 1:1 do HTML-fonte fornecido pelo Alexandre
 * (docs/gerente_agentes_cockpit_de_opera_o_orquestra_o_paralela_mapa_de_n_s.html,
 * 1399 linhas): estrutura, classes Tailwind, textos, IDs, <style> inline e as
 * interações do <script> (estado, renderTopTelemetryAndPills, renderRadar,
 * renderOrb, renderStageTabs, renderStagePanes, renderPaneContent, setRadarView,
 * switchRadarTab, openTaskTab/closeTaskTab, toggleSplitMode, toggleMotor,
 * toggleTaskPause, cancelLiveTask, createNewDraft/saveDraft/promoteDraftToMotor,
 * toggleSimulateAlert/resolveAlertAuto/resolveAlertManual, tooltip, toast e chat).
 *
 * Decisões de portabilidade (documentadas no resultado da subtarefa):
 *
 * 1) Tailwind CDN + Lucide NÃO entram no build do app. São injetados como
 *    <script> apenas enquanto a tela está montada (efeito de mount), com
 *    `lucide.createIcons()` após cada commit do React e cleanup completo no
 *    unmount (remove scripts, links de fontes e os <style> gerados pelo
 *    Play CDN). Não há vazamento global depois da saída da tela.
 *
 *    ⚠️ FALLBACK EXCLUSIVO DA MAQUETE (tarefa cockpit-v2-migracao-1): estes
 *    scripts existem só para a tela "Mapa de Agentes 2" continuar idêntica ao
 *    HTML-fonte enquanto ela existir. A tela REAL (OperationMapScreen, rota
 *    mapa-agentes) NÃO injeta Tailwind nem Lucide: consome os tokens/CSS
 *    compartilhados de `operation-map-tokens.ts` + `operation-map-tokens.css`
 *    (mesma paleta por estágio, orbs, radar, painéis e telemetria).
 *
 * 2) O config injetado acrescenta `corePlugins: { preflight: false }` ao
 *    `tailwind.config` do HTML-fonte: o preflight do Play CDN reescreveria
 *    estilos GLOBAIS (bordas, box-sizing, fontes) do shell MUI do app que fica
 *    visível ao redor da tela. Para manter a aparência idêntica dentro do
 *    cockpit, o subsetor de preflight de que o design depende foi portado para
 *    OperationMapV2.css em escopo `.om2-root` (sem tocar no restante do app).
 *
 * 3) O HTML-fonte renderiza via innerHTML imperativo. Aqui o estado vive em
 *    refs mutáveis (espelho exato do objeto `state`/`tasks` do <script>) e um
 *    `rerender()` (bump de tick) reproduz o `renderAll()`. Isso preserva o
 *    comportamento 1:1 sem reescrever a máquina de renderização.
 *
 * 4) Os ícones `<i data-lucide>` são montados dentro de um wrapper com
 *    `dangerouslySetInnerHTML` (classe `.om2-ico`, display:contents) porque o
 *    `lucide.createIcons()` substitui o nó `<i>` por `<svg>` — sem o wrapper,
 *    essa mutação externa quebraria a reconciliação do React.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from "react"
import "./OperationMapV2.css"
import {
  STAGE_STYLES,
  createInitialTasks,
  createSimulatedAlertTask,
  type TaskData,
} from "./operation-map-v2-data"

export const componentId = "gerenteagentes-operation-map-v2"

/* ==========================================================================
   Tipos internos (espelho do <script> do HTML-fonte)
   ========================================================================== */

type RadarView = "orbs" | "list"
type RadarTab = "live" | "drafts" | "history"
type PaneKey = "primary" | "secondary"
type SubTab = "execucao" | "logs" | "chat"

interface CockpitState {
  motorActive: boolean
  radarView: RadarView
  radarTab: RadarTab
  historySearch: string
  historyFilter: string
  openTabs: string[]
  activeTabId: string | null
  splitMode: boolean
  secondaryTabId: string | null
  nextTaskId: number
  paneSubTab: Record<PaneKey, SubTab>
  cleanLogs: Record<PaneKey, boolean>
  baseCounts: { deployada: number; encerrada: number; cancelada: number }
}

function initialState(): CockpitState {
  return {
    motorActive: true,
    radarView: "orbs", // 'orbs' (padrão) | 'list'
    radarTab: "live", // 'live' | 'drafts' | 'history'
    historySearch: "",
    historyFilter: "all",
    openTabs: ["1287", "1286"],
    activeTabId: "1287",
    splitMode: false,
    secondaryTabId: "1286",
    nextTaskId: 1293,
    paneSubTab: { primary: "execucao", secondary: "execucao" },
    cleanLogs: { primary: true, secondary: true },
    baseCounts: { deployada: 426, encerrada: 12, cancelada: 14 },
  }
}

declare global {
  interface Window {
    tailwind?: { config?: unknown }
    lucide?: { createIcons?: () => void }
  }
}

/* ==========================================================================
   Ícone Lucide (equivalente ao <i data-lucide> do HTML-fonte)
   ========================================================================== */

function Icon({ name, className, id }: { name: string; className?: string; id?: string }) {
  const html = `<i${id ? ` id="${id}"` : ""} data-lucide="${name}" class="${className ?? ""}"></i>`
  return <span className="om2-ico" dangerouslySetInnerHTML={{ __html: html }} />
}

/* ==========================================================================
   Componente principal
   ========================================================================== */

export default function OperationMapV2Screen() {
  // ---- Estado (refs mutáveis + tick = `renderAll()` do HTML-fonte) ----------
  const stateRef = useRef<CockpitState>(initialState())
  const tasksRef = useRef<Record<string, TaskData>>(createInitialTasks())
  const [, setTick] = useState(0)
  const mountedRef = useRef(true)
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const rerender = () => setTick((t) => t + 1)

  // ---- Toast (equivalente a showToast) --------------------------------------
  const [toast, setToast] = useState<{ msg: string; visible: boolean }>({ msg: "", visible: false })

  const showToast = (msg: string) => {
    setToast({ msg, visible: true })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => {
      setToast((prev) => ({ ...prev, visible: false }))
    }, 3000)
  }

  // ---- Tooltip das bolinhas --------------------------------------------------
  const [tooltipTaskId, setTooltipTaskId] = useState<string | null>(null)
  const tooltipRef = useRef<HTMLDivElement | null>(null)
  const tooltipPosRef = useRef<{ x: number; y: number } | null>(null)

  const orbTooltipPosition = (clientX: number, clientY: number) => ({
    x: Math.min(clientX + 14, window.innerWidth - 270),
    y: Math.min(clientY + 14, window.innerHeight - 150),
  })

  const applyTooltipPosition = () => {
    const tip = tooltipRef.current
    const pos = tooltipPosRef.current
    if (!tip || !pos) return
    tip.style.left = `${pos.x}px`
    tip.style.top = `${pos.y}px`
  }

  const showOrbTooltip = (e: React.MouseEvent, taskId: string) => {
    const t = tasksRef.current[taskId]
    if (!t) return
    tooltipPosRef.current = orbTooltipPosition(e.clientX, e.clientY)
    setTooltipTaskId(taskId)
  }

  const moveOrbTooltip = (e: React.MouseEvent) => {
    // eq. moveOrbTooltip: ignora quando o tooltip está oculto
    if (!tooltipRef.current || tooltipRef.current.classList.contains("hidden")) return
    tooltipPosRef.current = orbTooltipPosition(e.clientX, e.clientY)
    applyTooltipPosition()
  }

  const hideOrbTooltip = () => {
    setTooltipTaskId(null)
  }

  useLayoutEffect(() => {
    if (tooltipTaskId) applyTooltipPosition()
  }, [tooltipTaskId])

  // ---- Helpers de contagem (getLiveTasks / getDraftTasks) -------------------
  const getLiveTasks = (): TaskData[] =>
    Object.values(tasksRef.current).filter((t) => ["alert", "dev", "analysis", "monitor"].includes(t.stage))

  const getDraftTasks = (): TaskData[] => Object.values(tasksRef.current).filter((t) => t.stage === "draft")

  // ---- Ações do <script> -----------------------------------------------------
  const openTaskTab = (taskId: string) => {
    const tasks = tasksRef.current
    if (!tasks[taskId]) return
    hideOrbTooltip()
    const st = stateRef.current
    if (!st.openTabs.includes(taskId)) st.openTabs.push(taskId)
    st.activeTabId = taskId
    rerender()
  }

  const closeTaskTab = (e: React.MouseEvent, taskId: string) => {
    e.stopPropagation()
    const st = stateRef.current
    st.openTabs = st.openTabs.filter((id) => id !== taskId)
    if (st.activeTabId === taskId) st.activeTabId = st.openTabs[st.openTabs.length - 1] ?? null
    if (st.secondaryTabId === taskId) {
      st.secondaryTabId = st.openTabs.find((id) => id !== st.activeTabId) ?? st.activeTabId
    }
    rerender()
  }

  const toggleSplitMode = () => {
    const st = stateRef.current
    st.splitMode = !st.splitMode
    if (st.splitMode && (!st.secondaryTabId || st.secondaryTabId === st.activeTabId)) {
      st.secondaryTabId =
        st.openTabs.find((id) => id !== st.activeTabId) ??
        Object.keys(tasksRef.current).find((id) => id !== st.activeTabId) ??
        null
    }
    rerender()
  }

  const toggleMotor = () => {
    const st = stateRef.current
    st.motorActive = !st.motorActive
    showToast(st.motorActive ? "Motor v3 ativado." : "Motor v3 pausado.")
    rerender()
  }

  const toggleTaskPause = (taskId: string) => {
    const t = tasksRef.current[taskId]
    if (!t) return
    t.paused = !t.paused
    showToast(t.paused ? `Tarefa #${taskId} pausada.` : `Tarefa #${taskId} retomada.`)
    rerender()
  }

  const cancelLiveTask = (taskId: string) => {
    const tasks = tasksRef.current
    const t = tasks[taskId]
    if (!t) return
    t.stage = "cancelada"
    t.roleLabel = "Cancelada"
    t.roleBadge = "×"
    t.statusText = "cancelada pelo operador"
    t.updated = "Agora"
    stateRef.current.baseCounts.cancelada++
    showToast(`Tarefa #${taskId} movida para Canceladas.`)
    rerender()
  }

  const createNewDraft = () => {
    const st = stateRef.current
    const id = String(st.nextTaskId++)
    tasksRef.current[id] = {
      id,
      title: "Nova tarefa em rascunho",
      stage: "draft",
      roleLabel: "Rascunho",
      roleBadge: "R",
      statusText: "em edição",
      worker: "—",
      repo: "gerenteagentes",
      branch: "base-desenvolvimento",
      priority: "Média",
      briefing: "Descreva o objetivo técnico, arquivos no escopo e critérios de aceite...",
    }
    st.radarTab = "drafts"
    openTaskTab(id)
    showToast(`Rascunho #${id} criado.`)
  }

  const byId = <T extends HTMLElement>(id: string): T | null =>
    rootRef.current?.querySelector<T>(`#${id}`) ?? null

  const saveDraft = (taskId: string, paneKey: PaneKey) => {
    const t = tasksRef.current[taskId]
    if (!t) return
    const titleEl = byId<HTMLInputElement>(`draft-title-${paneKey}-${taskId}`)
    const repoEl = byId<HTMLSelectElement>(`draft-repo-${paneKey}-${taskId}`)
    const prioEl = byId<HTMLSelectElement>(`draft-priority-${paneKey}-${taskId}`)
    const briefEl = byId<HTMLTextAreaElement>(`draft-briefing-${paneKey}-${taskId}`)
    if (titleEl) t.title = titleEl.value.trim() || t.title
    if (repoEl) t.repo = repoEl.value
    if (prioEl) t.priority = prioEl.value
    if (briefEl) t.briefing = briefEl.value
    showToast(`Rascunho #${taskId} salvo.`)
    rerender()
  }

  const promoteDraftToMotor = (taskId: string, paneKey: PaneKey) => {
    saveDraft(taskId, paneKey)
    const t = tasksRef.current[taskId]
    if (!t) return
    t.stage = "analysis"
    t.roleLabel = "Analista"
    t.roleBadge = "A"
    t.statusText = "iniciando análise de escopo"
    t.progress = 15
    t.worker = "qwen4-35b-a3b"
    t.paused = false
    t.diagnosis = t.briefing
    t.files = [{ path: `${t.repo}/src/ (mapeando...)`, tag: "READ" }]
    t.checklist = [
      { status: "progress", text: "Ler briefing e mapear arquivos impactados." },
      { status: "pending", text: "Gerar subtarefas e critérios de aceite." },
    ]
    t.liveOutput = `[agora] Motor v3 alocou Analista (qwen4-35b-a3b) para #${taskId}...`
    t.logs = [
      { time: "Agora", actor: "Analista", type: "info", text: "Análise iniciada a partir do rascunho." },
      { time: "Agora", actor: "Motor v3", type: "raw", text: `motor.activity.updated { taskId: ${taskId}, stage: "analysis" }` },
    ]
    t.chat = [{ sender: "agent", time: "Agora", text: `Recebi o briefing da #${taskId}. Iniciando análise em ${t.repo}.` }]
    stateRef.current.radarTab = "live"
    rerender()
    showToast(`#${taskId} enviada para o Motor! Novo nó violeta em Análise.`)
  }

  const toggleSimulateAlert = () => {
    const tasks = tasksRef.current
    const st = stateRef.current
    const exists = Boolean(tasks["1288"] && tasks["1288"]?.stage === "alert")
    if (exists) {
      delete tasks["1288"]
      st.openTabs = st.openTabs.filter((id) => id !== "1288")
      if (st.activeTabId === "1288") st.activeTabId = st.openTabs[0] ?? "1287"
      showToast("Alerta simulado removido.")
    } else {
      tasks["1288"] = createSimulatedAlertTask()
      st.radarTab = "live"
      openTaskTab("1288")
      showToast("Alerta: #1288 precisa da sua atenção!")
    }
    rerender()
  }

  const resolveAlertAuto = () => {
    const t = tasksRef.current["1288"]
    if (!t) return
    t.stage = "dev"
    t.roleLabel = "Dev"
    t.roleBadge = "D"
    t.statusText = "merge automático aplicado (0138_audit_index.sql)"
    t.files = [{ path: "migrations/0138_audit_index.sql", tag: "NEW" }]
    if (t.checklist && t.checklist[1]) t.checklist[1].status = "done"
    t.liveOutput =
      "[agora] Merge automático aprovado. Migration renomeada para 0138_audit_index.sql.\n[agora] Retomando testes..."
    t.logs?.unshift({ time: "Agora", actor: "Dev", type: "success", text: "Merge automático aprovado pelo operador." })
    showToast("Alerta #1288 resolvido! Dev retomou automaticamente.")
    rerender()
  }

  const resolveAlertManual = () => {
    const t = tasksRef.current["1288"]
    if (!t) return
    t.stage = "dev"
    t.roleLabel = "Dev"
    t.roleBadge = "D"
    t.paused = true
    t.statusText = "pausada para ajuste manual"
    t.logs?.unshift({ time: "Agora", actor: "Operador", type: "info", text: "Tarefa pausada para intervenção manual." })
    showToast("#1288 pausada para você assumir manualmente.")
    rerender()
  }

  const sendTaskChat = (e: React.FormEvent, taskId: string, paneKey: PaneKey) => {
    e.preventDefault()
    const t = tasksRef.current[taskId]
    if (!t) return
    const input = byId<HTMLInputElement>(`chat-input-${paneKey}-${taskId}`)
    const text = (input?.value ?? "").trim()
    if (!text) return
    const now = new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
    t.chat = t.chat ?? []
    t.chat.push({ sender: "user", time: now, text })
    if (input) input.value = ""
    rerender()

    const timer = setTimeout(() => {
      timersRef.current.delete(timer)
      if (!mountedRef.current) return
      t.chat?.push({
        sender: "agent",
        time: now,
        text: `Recebido! Vou aplicar essa orientação na tarefa #${taskId} (${t.roleLabel}) imediatamente.`,
      })
      rerender()
    }, 600)
    timersRef.current.add(timer)
  }

  const setRadarView = (view: RadarView) => {
    stateRef.current.radarView = view
    rerender()
  }

  const switchRadarTab = (tab: RadarTab) => {
    stateRef.current.radarTab = tab
    rerender()
  }

  // ---- Injeção runtime de Tailwind CDN + Lucide + fontes (mount/unmount) ----
  // ⚠️ SOMENTE MAQUETE ("Mapa de Agentes 2"): fallback até a maquete ser
  // removida. A tela real (mapa-agentes) usa operation-map-tokens.ts/.css e
  // não injeta nenhum script/CDN em runtime.
  useEffect(() => {
    mountedRef.current = true
    const hadTailwind = Boolean(window.tailwind)
    const hadLucide = Boolean(window.lucide)
    const injected: HTMLElement[] = []

    const addScript = (src: string, onLoad?: () => void): HTMLScriptElement => {
      const s = document.createElement("script")
      s.src = src
      if (onLoad) s.onload = () => onLoad()
      document.head.appendChild(s)
      injected.push(s)
      return s
    }

    const addLink = (rel: string, href: string, crossOrigin?: string): HTMLLinkElement => {
      const l = document.createElement("link")
      l.rel = rel
      l.href = href
      if (crossOrigin) l.crossOrigin = "anonymous"
      document.head.appendChild(l)
      injected.push(l)
      return l
    }

    // Fontes: Inter + JetBrains Mono (linhas 10-12 do HTML-fonte)
    addLink("preconnect", "https://fonts.googleapis.com")
    addLink("preconnect", "https://fonts.gstatic.com", "anonymous")
    addLink(
      "stylesheet",
      "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600;700&display=swap",
    )

    // Tailwind Play CDN + config inline (linhas 15-27), com preflight
    // desativado para não vazar estilos globais ao shell do app.
    addScript("https://cdn.tailwindcss.com", () => {
      if (window.tailwind) {
        window.tailwind.config = {
          darkMode: "class",
          corePlugins: { preflight: false },
          theme: {
            extend: {
              fontFamily: {
                sans: ["Inter", "system-ui", "sans-serif"],
                mono: ["JetBrains Mono", "monospace"],
              },
            },
          },
        }
      }
      rerender()
    })

    // Lucide (linha 30); icons recriados após cada render no efeito abaixo.
    addScript("https://unpkg.com/lucide@latest", () => {
      window.lucide?.createIcons?.()
    })

    return () => {
      mountedRef.current = false
      for (const node of injected) node.remove()
      // Remove os <style> que o Play CDN injetou no head (assinatura própria).
      for (const el of Array.from(document.head.querySelectorAll("style"))) {
        if (/tailwindcss|--tw-/i.test(el.textContent ?? "")) el.remove()
      }
      if (!hadTailwind) delete window.tailwind
      if (!hadLucide) delete window.lucide
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      for (const timer of timersRef.current) clearTimeout(timer)
      timersRef.current.clear()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // lucide.createIcons() após cada render de conteúdo dinâmico (eq. renderAll)
  useEffect(() => {
    window.lucide?.createIcons?.()
  })

  // ===== RENDER (equivalente a renderAll): valores derivados ==================
  const state = stateRef.current
  const tasks = tasksRef.current
  const live = getLiveTasks()
  const drafts = getDraftTasks()
  const total =
    state.baseCounts.deployada + state.baseCounts.encerrada + state.baseCounts.cancelada + live.length + drafts.length
  const hasAlert = Boolean(tasks["1288"] && tasks["1288"]?.stage === "alert")

  // ===== renderTopTelemetryAndPills → pills ==================================
  const renderWorkerPills = () =>
    live.length > 0 ? (
      live.map((t) => {
        const st = STAGE_STYLES[t.stage]
        const isFocused = state.activeTabId === t.id || (state.splitMode && state.secondaryTabId === t.id)
        const activeRing = isFocused ? "ring-2 ring-white/70" : ""
        return (
          <button
            key={t.id}
            onClick={() => openTaskTab(t.id)}
            className={`px-2.5 py-1 rounded-full border text-[11px] font-semibold flex items-center gap-1.5 shrink-0 transition ${st.pill} ${activeRing}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${st.dot} ${!t.paused && state.motorActive ? "dot-live" : "opacity-40"}`}></span>
            <span>{t.roleLabel}</span>
            <span className="font-mono text-white">#{t.id}</span>
            {t.paused ? <span className="text-[9px] text-amber-300 uppercase">Pausado</span> : null}
          </button>
        )
      })
    ) : (
      <span className="text-[11px] text-slate-500">Nenhum worker em execução.</span>
    )

  // ===== renderOrb ============================================================
  const renderOrb = (t: TaskData, size: "sm" | "lg" = "lg") => {
    const st = STAGE_STYLES[t.stage] ?? STAGE_STYLES.draft
    const isSelected = state.activeTabId === t.id || (state.splitMode && state.secondaryTabId === t.id)
    const selectedRing = isSelected ? "ring-2 ring-white ring-offset-2 ring-offset-[#0F1524] scale-105" : "hover:scale-105"
    const anim = !t.paused && state.motorActive ? st.orbAnim : ""
    const hoverProps = {
      onMouseEnter: (e: React.MouseEvent) => showOrbTooltip(e, t.id),
      onMouseMove: moveOrbTooltip,
      onMouseLeave: hideOrbTooltip,
    }
    if (size === "sm") {
      return (
        <button
          key={t.id}
          onClick={() => openTaskTab(t.id)}
          {...hoverProps}
          className={`w-10 h-10 rounded-full font-mono text-[10px] font-bold flex items-center justify-center transition ${st.orbBg} ${selectedRing}`}
        >
          #{t.id}
        </button>
      )
    }
    return (
      <button
        key={t.id}
        onClick={() => openTaskTab(t.id)}
        {...hoverProps}
        className={`relative w-14 h-14 rounded-full font-mono text-xs font-bold flex items-center justify-center transition ${st.orbBg} ${anim} ${selectedRing}`}
      >
        <span>#{t.id}</span>
        <span className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-[#070A12] border border-slate-400/30 text-[10px] font-sans font-bold text-white flex items-center justify-center shadow">
          {t.roleBadge}
        </span>
      </button>
    )
  }

  // ===== renderRadar ==========================================================
  const renderRadarContent = () => {
    // ---- ABA AO VIVO ----
    if (state.radarTab === "live") {
      const groups = [
        { key: "alert", title: "Precisa de Atenção", items: Object.values(tasks).filter((t) => t.stage === "alert"), color: "text-rose-300" },
        { key: "dev", title: "Em Desenvolvimento", items: Object.values(tasks).filter((t) => t.stage === "dev"), color: "text-sky-300" },
        { key: "analysis", title: "Em Análise", items: Object.values(tasks).filter((t) => t.stage === "analysis"), color: "text-violet-300" },
        { key: "monitor", title: "No Monitor (Pós-deploy)", items: Object.values(tasks).filter((t) => t.stage === "monitor"), color: "text-emerald-300" },
      ].filter((g) => g.items.length > 0)

      if (state.radarView === "orbs") {
        const deployed = Object.values(tasks).filter((t) => t.stage === "deployada")
        const closed = Object.values(tasks).filter((t) => t.stage === "encerrada")
        const canceled = Object.values(tasks).filter((t) => t.stage === "cancelada")

        return (
          <>
            {/* Fluxo Vivo de Nós Ativos */}
            <div className="space-y-3">
              {groups.map((g) => (
                <div key={g.key} className="surface-card rounded-2xl p-3.5">
                  <div className="flex items-center justify-between mb-3">
                    <span className={`text-[11px] font-semibold uppercase tracking-wider ${g.color}`}>{g.title}</span>
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded-full bg-[#070A12] text-slate-300 border border-slate-400/15">{g.items.length}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-3.5">{g.items.map((t) => renderOrb(t, "lg"))}</div>
                </div>
              ))}
            </div>

            {/* Clusters Compactos (Deployadas, Encerradas, Canceladas) */}
            <div className="surface-card rounded-2xl p-3.5 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">Deployadas</span>
                <span className="font-mono text-[11px] text-emerald-400 font-semibold">{state.baseCounts.deployada}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {deployed.map((t) => renderOrb(t, "sm"))}
                <button
                  onClick={() => switchRadarTab("history")}
                  className="h-10 px-2.5 rounded-full bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-400/30 font-mono text-[11px] text-emerald-300 font-semibold transition"
                >
                  +{state.baseCounts.deployada - deployed.length}
                </button>
              </div>

              <div className="border-t border-slate-400/10 pt-2.5 grid grid-cols-2 gap-3">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Encerradas</span>
                    <span className="font-mono text-[10px] text-slate-400">{state.baseCounts.encerrada}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {closed.slice(0, 2).map((t) => renderOrb(t, "sm"))}
                    <button
                      onClick={() => switchRadarTab("history")}
                      className="h-10 px-2 rounded-full bg-slate-700/40 text-[10px] font-mono text-slate-300"
                    >
                      +{state.baseCounts.encerrada - 2}
                    </button>
                  </div>
                </div>
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-rose-300">Canceladas</span>
                    <span className="font-mono text-[10px] text-rose-300">{state.baseCounts.cancelada}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {canceled.slice(0, 2).map((t) => renderOrb(t, "sm"))}
                    <button
                      onClick={() => switchRadarTab("history")}
                      className="h-10 px-2 rounded-full bg-rose-500/15 text-[10px] font-mono text-rose-300"
                    >
                      +{state.baseCounts.cancelada - 2}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Legenda de Cores */}
            <div className="px-1 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[10px] text-slate-400">
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-sky-400"></span>Dev (D)</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-violet-400"></span>Analista (A)</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-emerald-400"></span>Monitor (M)</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-rose-400"></span>Alerta</span>
            </div>
          </>
        )
      }

      // Visualização em Lista
      return (
        <>
          {groups.map((g) => (
            <div key={g.key} className="space-y-2">
              <div className="flex items-center justify-between px-1">
                <span className={`text-[11px] font-semibold uppercase tracking-wider ${g.color}`}>{g.title}</span>
                <span className="font-mono text-[10px] text-slate-400">{g.items.length}</span>
              </div>
              {g.items.map((t) => {
                const st = STAGE_STYLES[t.stage]
                const isSel = state.activeTabId === t.id
                return (
                  <button
                    key={t.id}
                    onClick={() => openTaskTab(t.id)}
                    className={`w-full text-left p-3 rounded-xl border transition ${isSel ? "bg-[#151E32] border-sky-400/50" : "bg-[#0F1524] border-slate-400/15 hover:bg-[#151E32]"}`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-mono text-xs font-bold text-white">#{t.id}</span>
                      <span className="font-mono text-[10px] text-slate-400">{t.worker}</span>
                    </div>
                    <p className="text-xs font-semibold text-slate-100 leading-snug mb-2 line-clamp-2">{t.title}</p>
                    <div className="w-full h-1 rounded-full bg-[#070A12] overflow-hidden mb-1.5">
                      <div className={`h-full rounded-full ${st.bar}`} style={{ width: `${t.progress || 50}%` }}></div>
                    </div>
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${st.dot}`}></span>
                      <span className="truncate">{t.paused ? "Pausada" : t.statusText}</span>
                    </div>
                  </button>
                )
              })}
            </div>
          ))}
        </>
      )
    }

    // ---- ABA RASCUNHOS ----
    if (state.radarTab === "drafts") {
      const draftList = getDraftTasks()
      return (
        <>
          <button
            onClick={createNewDraft}
            className="w-full py-2.5 px-3 rounded-xl bg-gradient-to-r from-sky-500/20 to-violet-500/20 hover:from-sky-500/30 hover:to-violet-500/30 border border-sky-400/40 text-sky-200 text-xs font-semibold flex items-center justify-center gap-1.5 transition"
          >
            <Icon name="plus" className="w-3.5 h-3.5" />
            <span>Novo Rascunho</span>
          </button>

          {state.radarView === "orbs" ? (
            <div className="surface-card rounded-2xl p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-blue-300 mb-3">
                Nós em Rascunho ({draftList.length})
              </div>
              <div className="flex flex-wrap gap-3.5">
                {draftList.length > 0
                  ? draftList.map((t) => renderOrb(t, "lg"))
                  : <p className="text-xs text-slate-500">Nenhum rascunho.</p>}
              </div>
            </div>
          ) : null}

          <div className="space-y-2">
            {draftList.map((t) => (
              <button
                key={t.id}
                onClick={() => openTaskTab(t.id)}
                className={`w-full text-left p-3 rounded-xl border transition ${state.activeTabId === t.id ? "bg-[#151E32] border-blue-400/50" : "bg-[#0F1524] border-slate-400/15 hover:bg-[#151E32]"}`}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="font-mono text-xs font-bold text-blue-300">#{t.id}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-300 font-medium">{t.priority}</span>
                </div>
                <p className="text-xs font-semibold text-white mb-1">{t.title}</p>
                <p className="text-[11px] text-slate-400 line-clamp-2">{t.briefing}</p>
              </button>
            ))}
          </div>
        </>
      )
    }

    // ---- ABA HISTÓRICO ----
    const historyItems = Object.values(tasks)
      .filter((t) => ["deployada", "encerrada", "cancelada"].includes(t.stage))
      .filter((t) => {
        const matchF = state.historyFilter === "all" || t.stage === state.historyFilter
        const q = state.historySearch.toLowerCase()
        return matchF && (!q || t.id.includes(q) || t.title.toLowerCase().includes(q))
      })

    return (
      <>
        <input
          type="text"
          value={state.historySearch}
          onChange={(e) => {
            state.historySearch = e.target.value
            rerender()
          }}
          placeholder="Buscar #ID ou título..."
          className="w-full px-3 py-2 rounded-xl bg-[#0F1524] border border-slate-400/20 focus:border-sky-400 focus:outline-none text-xs text-white placeholder-slate-500"
        />
        <div className="flex flex-wrap gap-1.5">
          {[
            { k: "all", l: "Todas" },
            { k: "deployada", l: `Deployadas ${state.baseCounts.deployada}` },
            { k: "encerrada", l: `Encerradas ${state.baseCounts.encerrada}` },
            { k: "cancelada", l: `Canceladas ${state.baseCounts.cancelada}` },
          ].map((f) => (
            <button
              key={f.k}
              onClick={() => {
                state.historyFilter = f.k
                rerender()
              }}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-semibold border transition ${state.historyFilter === f.k ? "bg-sky-500/20 text-sky-200 border-sky-400/40" : "bg-[#0F1524] text-slate-400 border-slate-400/15 hover:text-slate-200"}`}
            >
              {f.l}
            </button>
          ))}
        </div>

        {state.radarView === "orbs" ? (
          <div className="surface-card rounded-2xl p-3.5 flex flex-wrap gap-2">
            {historyItems.length > 0
              ? historyItems.map((t) => renderOrb(t, "sm"))
              : <p className="text-xs text-slate-500">Nenhum resultado.</p>}
          </div>
        ) : (
          <div className="space-y-2">
            {historyItems.map((t) => (
              <button
                key={t.id}
                onClick={() => openTaskTab(t.id)}
                className="w-full text-left p-3 rounded-xl bg-[#0F1524] hover:bg-[#151E32] border border-slate-400/15 transition"
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="font-mono text-xs font-bold text-white">#{t.id}</span>
                  <span className="text-[10px] font-mono text-slate-400">{t.updated || ""}</span>
                </div>
                <p className="text-xs font-medium text-slate-200">{t.title}</p>
              </button>
            ))}
          </div>
        )}
      </>
    )
  }

  // ===== renderStageTabs ======================================================
  const renderStageTabsBar = () =>
    state.openTabs.map((id) => {
      const t = tasks[id]
      if (!t) return null
      const st = STAGE_STYLES[t.stage] ?? STAGE_STYLES.draft
      const active = state.activeTabId === id
      return (
        <div
          key={id}
          onClick={() => openTaskTab(id)}
          className={`cursor-pointer px-3 py-1.5 rounded-lg border text-xs flex items-center gap-2 shrink-0 transition ${active ? "bg-[#151E32] border-sky-400/40 text-white font-semibold shadow-sm" : "bg-[#0F1524]/70 border-slate-400/10 text-slate-400 hover:text-slate-200"}`}
        >
          <span className={`w-2 h-2 rounded-full ${st.dot}`}></span>
          <span className="font-mono text-[11px]">#{t.id}</span>
          <span className="max-w-[140px] truncate">{t.title}</span>
          <button onClick={(e) => closeTaskTab(e, id)} className="ml-1 text-slate-500 hover:text-white rounded px-1">
            ×
          </button>
        </div>
      )
    })

  // ===== renderPaneContent (palco de foco / modo split) =======================
  const renderPaneContent = (paneKey: PaneKey) => {
    const taskId = paneKey === "primary" ? state.activeTabId : state.secondaryTabId
    const t = taskId ? tasks[taskId] : undefined

    if (!t) {
      return (
        <div
          key={`${paneKey}-none`}
          className="flex-1 flex flex-col items-center justify-center text-slate-500 p-8 text-center"
        >
          <p className="text-sm font-semibold text-slate-300 mb-1">Nenhuma tarefa aberta</p>
          <p className="text-xs">Clique em qualquer bolinha no Radar ou nos pills do topo.</p>
        </div>
      )
    }

    const st = STAGE_STYLES[t.stage] ?? STAGE_STYLES.draft
    // key por tarefa: recria o painel a cada troca (equivalente ao innerHTML do fonte,
    // que descartava inputs não salvos ao re-renderizar o pane)
    const paneKeyStr = `${paneKey}-${t.id}`

    const splitBar =
      paneKey === "secondary" ? (
        <div className="px-4 py-2 bg-[#0F1524] border-b border-slate-400/15 flex items-center justify-between gap-2 shrink-0">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-sky-300">Painel Split</span>
          <select
            value={t.id}
            onChange={(e) => {
              state.secondaryTabId = e.target.value
              rerender()
            }}
            className="bg-[#070A12] border border-slate-400/20 rounded-lg px-2 py-1 text-[11px] text-slate-200 focus:outline-none"
          >
            {Object.values(tasks).map((item) => (
              <option key={item.id} value={item.id}>
                {`#${item.id} — ${item.title.slice(0, 34)}`}
              </option>
            ))}
          </select>
        </div>
      ) : null

    // ===== EDITOR DE RASCUNHO =====
    if (t.stage === "draft") {
      return (
        <React.Fragment key={paneKeyStr}>
          {splitBar}
          <div className="flex-1 overflow-y-auto p-5 sm:p-6">
            <div className="max-w-3xl mx-auto space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-400/15">
                <div className="flex items-center gap-3">
                  <div className={`w-11 h-11 rounded-full ${st.orbBg} font-mono text-xs font-bold flex items-center justify-center shadow-lg`}>
                    #{t.id}
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-blue-300">Editor de Rascunho</span>
                    <h2 className="text-base font-semibold text-white">Preparar Briefing para o Motor</h2>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => saveDraft(t.id, paneKey)}
                    className="px-3 py-1.5 rounded-lg bg-[#151E32] hover:bg-[#1E2A45] border border-slate-400/20 text-slate-200 text-xs font-medium transition"
                  >
                    Salvar
                  </button>
                  <button
                    onClick={() => promoteDraftToMotor(t.id, paneKey)}
                    className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-violet-500 to-sky-500 hover:from-violet-400 hover:to-sky-400 text-white text-xs font-semibold transition shadow-lg shadow-violet-600/25"
                  >
                    Enviar para o Motor (Iniciar Análise) →
                  </button>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                    Título da Tarefa
                  </label>
                  <input
                    id={`draft-title-${paneKey}-${t.id}`}
                    type="text"
                    defaultValue={t.title}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0F1524] border border-slate-400/20 focus:border-sky-400 focus:outline-none text-sm font-medium text-white"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                      Repositório / Escopo
                    </label>
                    <select
                      id={`draft-repo-${paneKey}-${t.id}`}
                      defaultValue={t.repo}
                      className="w-full px-3 py-2.5 rounded-xl bg-[#0F1524] border border-slate-400/20 focus:border-sky-400 focus:outline-none text-xs text-white"
                    >
                      <option value="gerenteagentes">gerenteagentes (base-desenvolvimento)</option>
                      <option value="motor-v3">motor-v3 (base-desenvolvimento)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                      Prioridade
                    </label>
                    <select
                      id={`draft-priority-${paneKey}-${t.id}`}
                      defaultValue={t.priority}
                      className="w-full px-3 py-2.5 rounded-xl bg-[#0F1524] border border-slate-400/20 focus:border-sky-400 focus:outline-none text-xs text-white"
                    >
                      <option value="Alta">Alta</option>
                      <option value="Média">Média</option>
                      <option value="Baixa">Baixa</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                    Briefing Técnico
                  </label>
                  <textarea
                    id={`draft-briefing-${paneKey}-${t.id}`}
                    rows={8}
                    defaultValue={t.briefing || ""}
                    className="w-full px-3.5 py-3 rounded-xl bg-[#0F1524] border border-slate-400/20 focus:border-sky-400 focus:outline-none text-sm text-slate-200 leading-relaxed"
                  />
                </div>
              </div>
            </div>
          </div>
        </React.Fragment>
      )
    }

    // ===== VIEW DE TAREFA ATIVA / ALERTA / HISTÓRICO =====
    const subTab = state.paneSubTab[paneKey] || "execucao"
    const cleanLogs = state.cleanLogs[paneKey] !== false
    const isLive = ["alert", "dev", "analysis", "monitor"].includes(t.stage)

    const alertBanner =
      t.stage === "alert" ? (
        <div className="rounded-2xl bg-gradient-to-r from-amber-500/15 to-rose-500/15 border border-rose-400/40 p-4 mb-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                Intervenção Humana Necessária
              </span>
              <h3 className="text-sm font-semibold text-white mt-0.5">
                Conflito na migration <code className="font-mono text-amber-200">0137_*.sql</code>
              </h3>
              <p className="text-xs text-slate-200/90 mt-1 leading-relaxed">
                Colisão detectada com a tarefa paralela <span className="font-mono text-sky-300">#1287</span>.
                Escolha como o Desenvolvedor deve prosseguir:
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                onClick={resolveAlertAuto}
                className="px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-amber-400 to-rose-500 hover:from-amber-300 hover:to-rose-400 text-slate-950 text-xs font-bold transition shadow"
              >
                Aprovar merge automático
              </button>
              <button
                onClick={resolveAlertManual}
                className="px-3 py-1.5 rounded-lg bg-[#151E32] hover:bg-[#1E2A45] border border-rose-400/40 text-rose-200 text-xs font-semibold transition"
              >
                Pausar e assumir manual
              </button>
            </div>
          </div>
        </div>
      ) : null

    let body: React.ReactNode = null
    if (subTab === "execucao") {
      body = (
        <div className="space-y-4">
          {alertBanner}
          <div className="surface-card rounded-2xl p-4">
            <h4 className="text-[11px] font-semibold uppercase tracking-wider text-sky-300 mb-2">Diagnóstico Confirmado</h4>
            <p className="text-xs sm:text-sm text-slate-200 leading-relaxed">{t.diagnosis || ""}</p>
          </div>

          {t.files && t.files.length > 0 ? (
            <div className="surface-card rounded-2xl p-4">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2.5">Arquivos no Escopo</h4>
              <div className="flex flex-wrap gap-2">
                {t.files.map((f) => (
                  <button
                    key={f.path}
                    onClick={() => showToast(`Abrindo ${f.path}`)}
                    className="px-2.5 py-1.5 rounded-lg bg-[#070A12] hover:bg-[#151E32] border border-slate-400/20 font-mono text-[11px] text-sky-300 flex items-center gap-2 transition"
                  >
                    <span>{f.path}</span>
                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">{f.tag}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {t.checklist && t.checklist.length > 0 ? (
            <div className="surface-card rounded-2xl p-4">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3">
                Checklist de Implementação
              </h4>
              <ul className="space-y-2.5">
                {t.checklist.map((c, i) => (
                  <li key={i} className="flex items-start gap-2.5 text-xs text-slate-200 leading-relaxed">
                    {c.status === "done" ? (
                      <span className="w-4 h-4 rounded-full bg-emerald-500/25 text-emerald-300 flex items-center justify-center text-[10px] font-bold shrink-0">
                        ✓
                      </span>
                    ) : c.status === "progress" ? (
                      <span className="w-4 h-4 rounded-full bg-sky-500/25 text-sky-300 flex items-center justify-center text-[10px] shrink-0 dot-live">
                        ●
                      </span>
                    ) : (
                      <span className="w-4 h-4 rounded-full bg-[#070A12] border border-slate-600 shrink-0"></span>
                    )}
                    <span>{c.text}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="rounded-2xl bg-[#070A12] border border-slate-400/20 overflow-hidden">
            <div className="px-3.5 py-2 border-b border-slate-400/15 bg-[#0F1524] flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Saída do Worker em Tempo Real
              </span>
              <span className="font-mono text-[10px] text-sky-300">{t.worker}</span>
            </div>
            <pre className="p-3.5 text-[11px] font-mono text-emerald-300/95 overflow-x-auto leading-relaxed">
              {t.liveOutput || ""}
            </pre>
          </div>
        </div>
      )
    } else if (subTab === "logs") {
      const visibleLogs = (t.logs || []).filter((l) => !cleanLogs || l.type !== "raw")
      body = (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-slate-400">Eventos filtrados para leitura operacional limpa.</span>
            <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-200 bg-[#0F1524] border border-slate-400/20 px-3 py-1.5 rounded-lg">
              <input
                type="checkbox"
                checked={cleanLogs}
                onChange={(e) => {
                  state.cleanLogs[paneKey] = e.target.checked
                  rerender()
                }}
                className="accent-sky-400"
              />
              <span>
                Limpar ruído de eventos (<span className="font-mono text-[10px] text-slate-400">motor.activity.updated</span>)
              </span>
            </label>
          </div>
          <div className="surface-card rounded-2xl divide-y divide-slate-400/10">
            {visibleLogs.length > 0 ? (
              visibleLogs.map((l, i) => (
                <div
                  key={i}
                  className={`px-4 py-2.5 flex items-start gap-3 text-xs ${l.type === "raw" ? "opacity-60 bg-[#070A12]/60" : ""}`}
                >
                  <span className="font-mono text-[11px] text-slate-500 shrink-0">{l.time}</span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#151E32] text-sky-300 shrink-0">{l.actor}</span>
                  <span className={l.type === "raw" ? "font-mono text-[11px] text-slate-400" : "text-slate-200"}>{l.text}</span>
                </div>
              ))
            ) : (
              <p className="p-4 text-xs text-slate-500">Sem registros.</p>
            )}
          </div>
        </div>
      )
    } else if (subTab === "chat") {
      const chatItems = t.chat || []
      body = (
        <div className="flex flex-col h-[420px] surface-card rounded-2xl overflow-hidden">
          <div className="flex-1 p-4 space-y-3 overflow-y-auto">
            {chatItems.length > 0 ? (
              chatItems.map((m, i) =>
                m.sender === "user" ? (
                  <div key={i} className="flex justify-end">
                    <div className="rounded-2xl rounded-tr-none bg-gradient-to-r from-sky-500/25 to-blue-600/25 border border-sky-400/40 px-3.5 py-2 max-w-md text-xs text-white">
                      <p>{m.text}</p>
                      <span className="block text-[10px] text-sky-300/80 font-mono text-right mt-1">{m.time} • Você</span>
                    </div>
                  </div>
                ) : (
                  <div key={i} className="flex justify-start">
                    <div className="rounded-2xl rounded-tl-none bg-[#151E32] border border-slate-400/20 px-3.5 py-2 max-w-md text-xs text-slate-200">
                      <p>{m.text}</p>
                      <span className="block text-[10px] text-slate-400 font-mono mt-1">
                        {m.time} • {t.roleLabel} ({t.worker})
                      </span>
                    </div>
                  </div>
                ),
              )
            ) : (
              <p className="text-xs text-slate-500 text-center py-6">Envie uma instrução direta para o agente.</p>
            )}
          </div>
          <form
            onSubmit={(e) => sendTaskChat(e, t.id, paneKey)}
            className="p-2.5 border-t border-slate-400/15 bg-[#070A12] flex items-center gap-2"
          >
            <input
              id={`chat-input-${paneKey}-${t.id}`}
              type="text"
              placeholder={`Enviar instrução para o agente da #${t.id}...`}
              className="flex-1 px-3 py-2 rounded-xl bg-[#0F1524] border border-slate-400/20 focus:border-sky-400 focus:outline-none text-xs text-white placeholder-slate-500"
            />
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-gradient-to-r from-sky-500 to-blue-600 hover:from-sky-400 hover:to-blue-500 text-white text-xs font-semibold transition"
            >
              Enviar
            </button>
          </form>
        </div>
      )
    }

    return (
      <React.Fragment key={paneKeyStr}>
        {splitBar}
        <div className="flex-1 overflow-y-auto p-5">
          {/* Cabeçalho Rico da Tarefa */}
          <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-slate-400/15">
            <div className="flex items-start gap-3.5 min-w-0">
              <div
                className={`w-12 h-12 rounded-full ${st.orbBg} ${!t.paused && state.motorActive ? st.orbAnim : ""} font-mono text-xs font-bold flex items-center justify-center shrink-0`}
              >
                #{t.id}
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 mb-1">
                  <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${st.badge}`}>{t.roleLabel}</span>
                  <span className="font-mono text-[11px] text-slate-300 bg-[#151E32] border border-slate-400/15 px-2 py-0.5 rounded-md">
                    {t.worker}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">
                    {t.repo} · {t.branch}
                  </span>
                </div>
                <h2 className="text-base sm:text-lg font-semibold text-white tracking-tight">{t.title}</h2>
                {t.subtask ? <p className="text-xs text-slate-400 mt-0.5">{t.subtask}</p> : null}
              </div>
            </div>

            {isLive ? (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  onClick={() => toggleTaskPause(t.id)}
                  className="px-2.5 py-1.5 rounded-lg bg-[#151E32] hover:bg-[#1E2A45] border border-slate-400/20 text-slate-200 text-xs font-medium transition"
                >
                  {t.paused ? "Retomar" : "Pausar"}
                </button>
                <button
                  onClick={() => showToast(`Abrindo diff do worktree #${t.id}`)}
                  className="px-2.5 py-1.5 rounded-lg bg-[#151E32] hover:bg-[#1E2A45] border border-slate-400/20 text-sky-300 text-xs font-medium transition"
                >
                  Ver Código
                </button>
                <button
                  onClick={() => cancelLiveTask(t.id)}
                  className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/35 text-rose-300 text-xs font-medium transition"
                >
                  Cancelar
                </button>
              </div>
            ) : null}
          </div>

          {/* Sub-abas */}
          <div className="flex items-center gap-1 border-b border-slate-400/15 mt-2 mb-4">
            {(
              [
                { k: "execucao", l: "Execução" },
                { k: "logs", l: "Atividade & Logs" },
                { k: "chat", l: "Chat com Agente" },
              ] as Array<{ k: SubTab; l: string }>
            ).map((stTab) => (
              <button
                key={stTab.k}
                onClick={() => {
                  state.paneSubTab[paneKey] = stTab.k
                  rerender()
                }}
                className={`px-3.5 py-2 text-xs border-b-2 transition ${subTab === stTab.k ? "border-sky-400 text-white font-semibold" : "border-transparent text-slate-400 hover:text-slate-200"}`}
              >
                {stTab.l}
              </button>
            ))}
          </div>

          {body}
        </div>
      </React.Fragment>
    )
  }

  // ===== Tooltip (conteúdo do showOrbTooltip) =================================
  const tooltipTask = tooltipTaskId ? tasks[tooltipTaskId] : undefined
  const tooltipSt = tooltipTask ? STAGE_STYLES[tooltipTask.stage] ?? STAGE_STYLES.draft : null

  // ===== JSX raiz (estrutura 1:1 do <body> do HTML-fonte) =====================
  return (
    <div
      ref={rootRef}
      className="om2-root om2-surface h-screen w-screen overflow-hidden flex flex-col selection:bg-sky-500/30 selection:text-sky-100"
    >
      {/* ==================== 1. BARRA SUPERIOR FIXA: TELEMETRIA & WORKERS PARALELOS ==================== */}
      <header className="shrink-0 bg-[#0B101E]/95 backdrop-blur border-b border-slate-400/15 z-30">
        {/* Linha 1: Status + Contadores + Ações */}
        <div className="h-12 px-3 sm:px-4 flex items-center justify-between gap-3 border-b border-slate-400/10">
          {/* Esquerda */}
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex items-center gap-2 shrink-0">
              <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-sky-400 via-blue-500 to-violet-500 flex items-center justify-center text-white font-bold text-xs shadow-lg shadow-sky-500/20">
                GA
              </div>
              <span className="text-sm font-semibold text-white tracking-tight hidden sm:inline">Gerente Agentes</span>
            </div>

            <div className="h-4 w-px bg-slate-700/80 hidden sm:block"></div>

            {/* Telemetria viva */}
            <div className="flex items-center gap-2 text-xs min-w-0">
              <span
                id="motor-live-dot"
                className={`w-2 h-2 rounded-full shrink-0 ${state.motorActive ? "bg-emerald-400 dot-live shadow-[0_0_8px_#34D399]" : "bg-amber-400"}`}
              ></span>
              <span
                id="motor-live-label"
                className={`font-medium hidden md:inline ${state.motorActive ? "text-emerald-300" : "text-amber-300"}`}
              >
                {state.motorActive ? "Motor online" : "Motor pausado"}
              </span>
              <span className="text-slate-600 hidden md:inline">·</span>
              <span id="telemetry-counters" className="font-mono text-[11px] text-slate-200 truncate">
                {`${total} tarefas · ${live.length} ativas em paralelo`}
              </span>
            </div>
          </div>

          {/* Direita: Ações */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              id="btn-motor-toggle"
              onClick={toggleMotor}
              className="px-2.5 py-1.5 rounded-lg bg-[#151E32] hover:bg-[#1C2742] border border-slate-400/20 text-slate-200 text-xs font-medium flex items-center gap-1.5 transition"
            >
              <Icon id="motor-icon" name="pause" className="w-3.5 h-3.5 text-sky-400" />
              <span id="motor-btn-text" className="hidden sm:inline">
                {state.motorActive ? "Pausar Motor" : "Ativar Motor"}
              </span>
            </button>

            <button
              id="btn-simulate-alert"
              onClick={toggleSimulateAlert}
              className="px-2.5 py-1.5 rounded-lg bg-gradient-to-r from-amber-500/20 to-rose-500/20 hover:from-amber-500/30 hover:to-rose-500/30 border border-amber-400/40 text-amber-200 text-xs font-semibold flex items-center gap-1.5 transition shadow-sm shadow-rose-950/30"
            >
              <Icon name="alert-triangle" className="w-3.5 h-3.5 text-amber-400" />
              <span id="btn-simulate-alert-label">{hasAlert ? "Remover Alerta" : "Simular Alerta"}</span>
            </button>

            <button
              onClick={createNewDraft}
              className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-sky-500 via-blue-500 to-violet-600 hover:from-sky-400 hover:to-violet-500 text-white text-xs font-semibold flex items-center gap-1.5 transition shadow-md shadow-blue-600/25"
            >
              <Icon name="plus" className="w-3.5 h-3.5" />
              <span>Nova Tarefa</span>
            </button>
          </div>
        </div>

        {/* Linha 2: Pills Dinâmicos de Workers Paralelos */}
        <div className="h-10 px-3 sm:px-4 flex items-center gap-2 overflow-x-auto bg-[#080C16]/90">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 shrink-0 mr-1 flex items-center gap-1.5">
            <Icon name="cpu" className="w-3 h-3 text-sky-400" />
            Em paralelo:
          </span>
          <div id="active-worker-pills" className="flex items-center gap-2">
            {renderWorkerPills()}
          </div>
        </div>
      </header>

      {/* ==================== 2. CORPO PRINCIPAL (RAIL + RADAR + PALCO IDE) ==================== */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* SLIM ICON RAIL (56px) */}
        <nav aria-label="Navegação principal" className="w-14 shrink-0 bg-[#0A0F1D] border-r border-slate-400/15 flex flex-col items-center py-3 justify-between z-20">
          <div className="flex flex-col items-center gap-1.5">
            <button onClick={() => showToast("Dashboard Geral")} className="w-10 h-10 rounded-xl text-slate-400 hover:text-white hover:bg-[#151E32] flex items-center justify-center transition" title="Dashboard">
              <Icon name="layout-dashboard" className="w-4 h-4" />
            </button>
            <button onClick={() => showToast("Mapa de Agentes — Cockpit Ativo")} className="relative w-10 h-10 rounded-xl bg-sky-500/15 border border-sky-400/40 text-sky-300 flex items-center justify-center shadow-[0_0_15px_rgba(56,189,248,0.2)] transition" title="Mapa de Agentes (Ativo)">
              <span className="absolute -left-2 w-1 h-5 rounded-r-full bg-gradient-to-b from-sky-400 to-violet-400"></span>
              <Icon name="orbit" className="w-4 h-4" />
            </button>
            <button onClick={() => showToast("Conversar com a Isa — Assistente Operacional")} className="w-10 h-10 rounded-xl text-slate-400 hover:text-violet-300 hover:bg-[#151E32] flex items-center justify-center transition" title="Conversar com a Isa">
              <Icon name="sparkles" className="w-4 h-4" />
            </button>
            <button onClick={() => showToast("Agentes: 4 workers qwen4-35b-a3b ativos")} className="w-10 h-10 rounded-xl text-slate-400 hover:text-white hover:bg-[#151E32] flex items-center justify-center transition" title="Agentes">
              <Icon name="bot" className="w-4 h-4" />
            </button>
            <button onClick={() => showToast("Projetos: gerenteagentes · motor-v3")} className="w-10 h-10 rounded-xl text-slate-400 hover:text-white hover:bg-[#151E32] flex items-center justify-center transition" title="Projetos">
              <Icon name="folder-git-2" className="w-4 h-4" />
            </button>
            <button onClick={() => showToast("Prompts: 58 versões ativas no banco")} className="w-10 h-10 rounded-xl text-slate-400 hover:text-white hover:bg-[#151E32] flex items-center justify-center transition" title="Prompts">
              <Icon name="terminal" className="w-4 h-4" />
            </button>
            <button onClick={() => showToast("Regras & Observabilidade: Guards ::DONE:: ativos")} className="w-10 h-10 rounded-xl text-slate-400 hover:text-emerald-300 hover:bg-[#151E32] flex items-center justify-center transition" title="Regras & Observabilidade">
              <Icon name="shield-check" className="w-4 h-4" />
            </button>
            <button onClick={() => showToast("Relatórios & Calibração de Modelos")} className="w-10 h-10 rounded-xl text-slate-400 hover:text-white hover:bg-[#151E32] flex items-center justify-center transition" title="Relatórios">
              <Icon name="bar-chart-3" className="w-4 h-4" />
            </button>
          </div>
          <button onClick={() => showToast("Configurações do Motor v3")} className="w-10 h-10 rounded-xl text-slate-400 hover:text-white hover:bg-[#151E32] flex items-center justify-center transition" title="Configurações">
            <Icon name="settings" className="w-4 h-4" />
          </button>
        </nav>

        {/* COLUNA ESQUERDA — RADAR DE OPERAÇÃO (360px) */}
        <aside className="w-[360px] shrink-0 bg-[#0B101E] border-r border-slate-400/15 flex flex-col min-h-0">
          {/* Cabeçalho do Radar: Título + Toggle Bolinhas vs Lista */}
          <div className="px-3.5 py-2.5 border-b border-slate-400/10 flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-white tracking-tight">Radar de Operação</span>
            </div>

            {/* Toggle Bolinhas (Nós) vs Lista */}
            <div className="flex items-center bg-[#070A12] border border-slate-400/15 rounded-lg p-0.5">
              <button
                id="view-btn-orbs"
                onClick={() => setRadarView("orbs")}
                className={
                  state.radarView === "orbs"
                    ? "px-2 py-1 rounded-md text-[11px] font-semibold bg-sky-500/20 text-sky-300 flex items-center gap-1 transition"
                    : "px-2 py-1 rounded-md text-[11px] font-medium text-slate-400 hover:text-slate-200 flex items-center gap-1 transition"
                }
                title="Visualização em Bolinhas (Nós)"
              >
                <Icon name="circle-dot" className="w-3 h-3" />
                <span>Nós</span>
              </button>
              <button
                id="view-btn-list"
                onClick={() => setRadarView("list")}
                className={
                  state.radarView === "list"
                    ? "px-2 py-1 rounded-md text-[11px] font-semibold bg-sky-500/20 text-sky-300 flex items-center gap-1 transition"
                    : "px-2 py-1 rounded-md text-[11px] font-medium text-slate-400 hover:text-slate-200 flex items-center gap-1 transition"
                }
                title="Visualização em Lista"
              >
                <Icon name="list" className="w-3 h-3" />
                <span>Lista</span>
              </button>
            </div>
          </div>

          {/* 3 Abas Rápidas */}
          <div className="grid grid-cols-3 border-b border-slate-400/15 bg-[#080C16] p-1.5 gap-1 shrink-0">
            <button
              onClick={() => switchRadarTab("live")}
              id="radar-tab-live"
              className={
                state.radarTab === "live"
                  ? "py-1.5 px-2 rounded-lg text-xs font-semibold bg-[#151E32] text-white flex items-center justify-center gap-1.5 border border-slate-400/15 transition"
                  : "py-1.5 px-2 rounded-lg text-xs font-medium text-slate-400 hover:text-slate-200 flex items-center justify-center gap-1.5 border border-transparent transition"
              }
            >
              <span>Ao vivo</span>
              <span id="radar-badge-live" className="font-mono text-[10px] px-1.5 rounded-full bg-sky-500/25 text-sky-300">
                {live.length}
              </span>
            </button>
            <button
              onClick={() => switchRadarTab("drafts")}
              id="radar-tab-drafts"
              className={
                state.radarTab === "drafts"
                  ? "py-1.5 px-2 rounded-lg text-xs font-semibold bg-[#151E32] text-white flex items-center justify-center gap-1.5 border border-slate-400/15 transition"
                  : "py-1.5 px-2 rounded-lg text-xs font-medium text-slate-400 hover:text-slate-200 flex items-center justify-center gap-1.5 border border-transparent transition"
              }
            >
              <span>Rascunhos</span>
              <span id="radar-badge-drafts" className="font-mono text-[10px] px-1.5 rounded-full bg-blue-500/20 text-blue-300">
                {drafts.length}
              </span>
            </button>
            <button
              onClick={() => switchRadarTab("history")}
              id="radar-tab-history"
              className={
                state.radarTab === "history"
                  ? "py-1.5 px-2 rounded-lg text-xs font-semibold bg-[#151E32] text-white flex items-center justify-center gap-1.5 border border-slate-400/15 transition"
                  : "py-1.5 px-2 rounded-lg text-xs font-medium text-slate-400 hover:text-slate-200 flex items-center justify-center gap-1.5 border border-transparent transition"
              }
            >
              <span>Histórico</span>
            </button>
          </div>

          {/* Conteúdo rolável do Radar */}
          <div id="radar-content" className="flex-1 overflow-y-auto p-3.5 space-y-4">
            {renderRadarContent()}
          </div>
        </aside>

        {/* ÁREA PRINCIPAL — PALCO DE FOCO (ESTILO IDE + MODO SPLIT) */}
        <main className="flex-1 min-w-0 flex flex-col min-h-0">
          {/* Barra de Abas + Modo Split */}
          <div className="h-11 shrink-0 bg-[#0A0F1D] border-b border-slate-400/15 flex items-center justify-between px-2.5 gap-2">
            <div id="stage-tabs-bar" className="flex items-center gap-1.5 overflow-x-auto min-w-0 py-1">
              {renderStageTabsBar()}
            </div>

            <button
              id="btn-split-mode"
              onClick={toggleSplitMode}
              className={
                state.splitMode
                  ? "shrink-0 px-2.5 py-1.5 rounded-lg bg-sky-500/20 border border-sky-400/50 text-sky-200 text-xs font-semibold flex items-center gap-1.5 transition"
                  : "shrink-0 px-2.5 py-1.5 rounded-lg bg-[#151E32] hover:bg-[#1D2842] border border-slate-400/20 text-slate-200 text-xs font-medium flex items-center gap-1.5 transition"
              }
              title="Visualizar duas tarefas lado a lado"
            >
              <Icon name="columns-2" className="w-3.5 h-3.5 text-sky-400" />
              <span id="btn-split-label">{state.splitMode ? "Sair do Split" : "Modo Split"}</span>
            </button>
          </div>

          {/* Painéis do Palco */}
          <div id="stage-panes-container" className="flex-1 flex min-h-0 overflow-hidden divide-x divide-slate-400/15">
            <section id="pane-primary" className="flex-1 min-w-0 flex flex-col min-h-0 overflow-hidden">
              {renderPaneContent("primary")}
            </section>
            <section
              id="pane-secondary"
              className={`${state.splitMode ? "" : "hidden "}flex-1 min-w-0 flex flex-col min-h-0 overflow-hidden bg-[#080C16]/70`}
            >
              {state.splitMode ? renderPaneContent("secondary") : null}
            </section>
          </div>
        </main>
      </div>

      {/* Tooltip Rico Flutuante para Bolinhas (Nós) */}
      <div
        ref={tooltipRef}
        id="orb-tooltip"
        className={`${tooltipTask ? "" : "hidden "}fixed z-50 pointer-events-none w-64 rounded-xl bg-[#0F1524]/95 backdrop-blur border border-slate-400/25 p-3 shadow-2xl shadow-black/60`}
      >
        {tooltipTask && tooltipSt ? (
          <>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <span className="font-mono text-xs font-bold text-white">#{tooltipTask.id}</span>
              <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${tooltipSt.badge}`}>
                {tooltipTask.roleLabel}
              </span>
            </div>
            <p className="text-xs font-semibold text-slate-100 leading-snug mb-2">{tooltipTask.title}</p>
            <div className="space-y-1 text-[11px] text-slate-400 border-t border-slate-700/60 pt-2">
              <div className="flex items-center justify-between">
                <span>Modelo:</span>
                <span className="font-mono text-slate-200">{tooltipTask.worker}</span>
              </div>
              <div className="flex items-start gap-1.5 text-sky-300/90 pt-0.5">
                <span className={`w-1.5 h-1.5 rounded-full mt-1 shrink-0 ${tooltipSt.dot}`}></span>
                <span className="leading-tight">{tooltipTask.paused ? "Execução pausada" : tooltipTask.statusText}</span>
              </div>
            </div>
          </>
        ) : null}
      </div>

      {/* Toast discreto */}
      <div
        id="toast"
        className={`${toast.visible ? "" : "hidden "}fixed bottom-4 right-4 z-50 px-3.5 py-2.5 rounded-xl bg-[#151E32] border border-sky-400/40 text-xs text-white shadow-2xl flex items-center gap-2`}
      >
        <span className="w-2 h-2 rounded-full bg-sky-400 shadow-[0_0_8px_#38BDF8]"></span>
        <span id="toast-msg">{toast.msg}</span>
      </div>
    </div>
  )
}
