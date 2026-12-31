/**
 * operation-map-tokens.ts — tokens de design do "cockpit de operação"
 * (Mapa de Agentes 2), fonte ÚNICA do desenho do cockpit. A maquete
 * (`OperationMapV2Screen`) foi removida na subtarefa 7 (fechamento); hoje
 * apenas a tela real consome estes tokens.
 *
 * Camada 1 da tarefa "Mapa de Agentes 2" (cockpit-v2-migracao-1): extrai o
 * desenho do cockpit dos dois lugares onde ele hoje vive:
 *   - `OperationMapV2.css` — superfícies, orbs, radar, scrollbar e o subsetor
 *     de preflight escopado em `.om2-root`;
 *   - `operation-map-v2-data.ts` (`STAGE_STYLES`) — paleta semântica por
 *     estágio (dev/analysis/monitor/alert/draft/deployada/encerrada/cancelada).
 *
 * Como cada consumidor usa:
 *   - a tela REAL (`OperationMapScreen`, rota `mapa-agentes`) consome os
 *     valores CSS concretos (hex/rgba/gradientes) e os helpers de `sx`
 *     (`cockpitOrbSx`, `cockpitDotSx`, `cockpitPillSx`, `cockpitBadgeSx`,
 *     `cockpitProgressBarSx`) — sem Tailwind e sem Lucide em runtime;
 *   - o campo `tailwind` de cada estágio permanece apenas como registro
 *     histórico das classes da maquete removida (nenhum consumidor em runtime).
 *
 * O CSS compartilhado (preflight escopado, keyframes, `.orb-*`, `.dot-live`,
 * `.surface-card*`) vive em `operation-map-tokens.css`, sempre sob `.om2-root`
 * para não vazar estilos para as demais telas do app.
 *
 * Nenhuma regra de negócio: só valores visuais.
 */

export type StageKey =
  | "dev"
  | "analysis"
  | "monitor"
  | "alert"
  | "draft"
  | "deployada"
  | "encerrada"
  | "cancelada"

/**
 * Objeto de estilo compatível com o `sx` do MUI (CSS-in-JS): valores planos
 * mais seletores aninhados (`&:hover`, por exemplo).
 */
export type CockpitSx = { [key: string]: string | number | CockpitSx | undefined }

/** Classes Tailwind equivalentes (só a maquete com Play CDN usa isto). */
export interface CockpitStageClasses {
  orbBg: string
  orbAnim: string
  dot: string
  pill: string
  badge: string
  bar: string
  label: string
}

/** Paleta semântica viva por estágio, em valores CSS concretos. */
export interface CockpitStageToken {
  label: string
  /** Cor-base sólida do estágio (dots, legendas, títulos de grupo). */
  color: string
  /** Cor do texto/ícone sobre o orb (contraste do HTML-fonte). */
  orbTextColor: string
  /** `background` do orb (gradiente do estágio ou cor sólida com alpha). */
  orbBackground: string
  /** `background` no hover do orb, quando o HTML-fonte tem hover próprio. */
  orbBackgroundHover?: string
  /** Nome do `@keyframes` do pulso (null nos estágios estáticos). */
  orbAnimationName: string | null
  /** Shorthand CSS de `animation` do pulso (null nos estágios estáticos). */
  orbAnimation: string | null
  /** Classe de animação escopada em `operation-map-tokens.css` ("" = estático). */
  orbAnimationClass: string
  /** Cor do dot de atividade/status. */
  dotColor: string
  /** Brilho do dot (box-shadow) — só nos estágios vivos. */
  dotGlow?: string
  pillBg: string
  pillBorder: string
  pillText: string
  pillHoverBg: string
  badgeBg: string
  badgeBorder: string
  badgeText: string
  /** `background` da barra de progresso (gradiente ou cor sólida). */
  barBackground: string
  /** Classes Tailwind do HTML-fonte (maquete). */
  tailwind: CockpitStageClasses
}

/* ==========================================================================
   Superfícies / tipografia (OperationMapV2.css + classes do HTML-fonte)
   ========================================================================== */

export const COCKPIT_SURFACE = {
  /** Fundo base do cockpit (`#070A12`). */
  background: "#070A12",
  /** Brilhos radiais do topo do `body` do HTML-fonte. */
  backgroundImage:
    "radial-gradient(ellipse 80% 45% at 50% -10%, rgba(56, 189, 248, 0.10), transparent 70%), " +
    "radial-gradient(ellipse 60% 40% at 85% -5%, rgba(168, 85, 247, 0.08), transparent 65%)",
  text: "#F1F5F9",
  textStrong: "#FFFFFF",
  textMuted: "#94A3B8",
  textSubtle: "#64748B",
  textSecondary: "#E2E8F0",
  fontSans: "'Inter', system-ui, sans-serif",
  fontMono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
  selectionBackground: "rgba(14, 165, 233, 0.30)",
  selectionText: "#E0F2FE",
  scrollbarSize: 6,
  scrollbarThumb: "rgba(148, 163, 184, 0.22)",
  scrollbarThumbHover: "rgba(148, 163, 184, 0.38)",
  /** Painéis (header, radar aside). */
  panel: "#0B101E",
  /** Rail de ícones e barra de abas do palco. */
  panelDeep: "#0A0F1D",
  /** Faixa das 3 abas do radar. */
  panelInset: "#080C16",
  /** `.surface-card` (OperationMapV2.css). */
  card: "#0F1524",
  cardBorder: "rgba(148, 163, 184, 0.16)",
  /** `.surface-card-elevated` / chips elevados. */
  cardElevated: "#151E32",
  cardElevatedBorder: "rgba(148, 163, 184, 0.20)",
  divider: "rgba(148, 163, 184, 0.15)",
  dividerSoft: "rgba(148, 163, 184, 0.10)",
  /** Tooltips flutuantes. */
  overlay: "rgba(15, 21, 36, 0.95)",
  overlayBorder: "rgba(148, 163, 184, 0.25)",
  /** Fundo do painel secundário no modo split. */
  scrim: "rgba(8, 12, 22, 0.70)",
  /** Fundo do cockpit com o MOTOR pausado (task-p2-1397 subtarefa 5) —
   * vermelho escuro com contraste AA ≥4.5:1 para o texto branco do banner. */
  motorParadoBackground: "#b91c1c",
  /** Cor do texto do banner '(MOTOR PARADO)' (mesma do textStrong). */
  motorParadoTexto: "#FFFFFF",
  /** Sombra do banner pausado para leitura sobre qualquer fundo. */
  motorParadoBannerSombra: "0 2px 6px rgba(0, 0, 0, 0.5)",
  radius: { sm: 8, md: 12, lg: 16, pill: 9999 },
} as const

/* ==========================================================================
   Layout (medidas do HTML-fonte: rail 56px, radar 360px, orbs 40/56px…)
   ========================================================================== */

export const COCKPIT_LAYOUT = {
  /** Rail de ícones (w-14). */
  railWidth: 56,
  /** Radar de operação (w-[360px]). */
  radarWidth: 360,
  /** Linha 1 do header (h-12). */
  telemetryBarHeight: 48,
  /** Linha 2 do header, pills de workers paralelos (h-10). */
  workersBarHeight: 40,
  /** Barra de abas do palco + botão split (h-11). */
  stageTabsHeight: 44,
  /** Padding do conteúdo do radar (p-3.5). */
  radarPadding: 14,
  /** Padding padrão dos painéis do palco (p-5 / sm:p-6). */
  panePadding: 20,
  /** Largura máxima do conteúdo do editor/detalhe (max-w-3xl). */
  paneContentMaxWidth: 768,
  orb: { sm: 40, lg: 56, badge: 20 },
  /** Dot de atividade (w-1.5 = 6px em pills; w-2 = 8px na telemetria). */
  dot: { sm: 6, md: 8 },
  /** Barra de progresso (h-1 = 4px). */
  progressBarHeight: 4,
  /** Largura máxima do título na aba do palco (max-w-[140px]). */
  tabTitleMaxWidth: 140,
  tooltipWidth: 256,
  toastOffset: 16,
  /** Faixa de contexto do header (faixa das pills de workers). */
  headerPaddingX: 12,
} as const

/* ==========================================================================
   Telemetria (barra superior do cockpit)
   ========================================================================== */

export const COCKPIT_TELEMETRY = {
  barBackground: "rgba(11, 16, 30, 0.95)",
  barBorder: "rgba(148, 163, 184, 0.15)",
  barDivider: "rgba(148, 163, 184, 0.10)",
  workersBarBackground: "rgba(8, 12, 22, 0.90)",
  workersLabel: "#94A3B8",
  countersText: "#E2E8F0",
  logo: {
    size: 28,
    radius: 8,
    background: "linear-gradient(135deg, #38BDF8 0%, #3B82F6 50%, #8B5CF6 100%)",
    color: "#FFFFFF",
    shadow: "0 10px 15px -3px rgba(14, 165, 233, 0.20)",
  },
  motorOnline: { dot: "#34D399", text: "#6EE7B7", dotGlow: "0 0 8px #34D399" },
  motorPaused: { dot: "#FBBF24", text: "#FDE68A" },
  dotLiveAnimation: "dot-soft 1.6s ease-in-out infinite",
  /**
   * Contadores semânticos da barra (proposta do "Mapa de agentes"):
   * ativas em paralelo, elegíveis p/ recuperação e bloqueios. Antes eram hex
   * soltos dentro de CockpitTelemetryBar; agora vêm daqui (paleta única).
   */
  counters: {
    ativas: "#7DD3FC",
    recovery: "#A78BFA",
    bloqueadas: "#FDA4AF",
  },
  /** Tag de conexão realtime no canto direito da barra (open/connecting/closed). */
  realtime: {
    connectedDot: "#34D399",
    downDot: "#F87171",
    connectedBackground: "rgba(52, 211, 153, 0.12)",
    connectedBorder: "1px solid rgba(52, 211, 153, 0.35)",
    waitingBackground: "rgba(251, 191, 36, 0.12)",
    waitingBorder: "1px solid rgba(251, 191, 36, 0.35)",
  },
  motorToggle: {
    background: "#151E32",
    hoverBackground: "#1C2742",
    border: "1px solid rgba(148, 163, 184, 0.20)",
    text: "#E2E8F0",
    icon: "#38BDF8",
  },
  alertButton: {
    background: "linear-gradient(90deg, rgba(245, 158, 11, 0.20) 0%, rgba(244, 63, 94, 0.20) 100%)",
    hoverBackground: "linear-gradient(90deg, rgba(245, 158, 11, 0.30) 0%, rgba(244, 63, 94, 0.30) 100%)",
    border: "1px solid rgba(251, 191, 36, 0.40)",
    text: "#FDE68A",
    icon: "#FBBF24",
  },
  newTaskButton: {
    background: "linear-gradient(90deg, #0EA5E9 0%, #3B82F6 50%, #7C3AED 100%)",
    hoverBackground: "linear-gradient(90deg, #38BDF8 0%, #7C3AED 100%)",
    text: "#FFFFFF",
    shadow: "0 4px 6px -1px rgba(37, 99, 235, 0.25)",
  },
  rail: {
    background: "#0A0F1D",
    border: "rgba(148, 163, 184, 0.15)",
    itemText: "#94A3B8",
    itemHoverBackground: "#151E32",
    activeBackground: "rgba(14, 165, 233, 0.15)",
    activeBorder: "rgba(56, 189, 248, 0.40)",
    activeText: "#7DD3FC",
    activeShadow: "0 0 15px rgba(56, 189, 248, 0.20)",
  },
  toast: {
    background: "#151E32",
    border: "1px solid rgba(56, 189, 248, 0.40)",
    text: "#FFFFFF",
  },
} as const

/* ==========================================================================
   Painel de agentes (AgentStatusStrip) — proposta do "Mapa de agentes"
   ==========================================================================
   A proposta em HTML/CSS puro traz uma paleta própria (--bg-page #0b1120,
   --bg-surface #111827, --bg-card #161f33, --bg-pill #1e293b, --border-subtle
   #27344d, --radius-lg 14, --radius-md 10, --radius-full 9999). ELES NÃO SÃO
   DUPLICADOS AQUI: os valores foram mapeados para os tokens existentes do
   cockpit/tema, que já cobrem a mesma função visual:
     --bg-page        → COCKPIT_SURFACE.background         (#070A12)
     --bg-surface     → COCKPIT_SURFACE.panel / theme background.paper
     --bg-card        → COCKPIT_SURFACE.card               (#0F1524)
     --bg-pill        → COCKPIT_SURFACE.cardElevated       (#151E32)
     --border-subtle  → COCKPIT_SURFACE.divider (rgba(148, 163, 184, 0.15))
     --text-primary   → COCKPIT_SURFACE.text               (#F1F5F9)
     --text-secondary → COCKPIT_SURFACE.textMuted          (#94A3B8)
     --accent-blue    → theme.palette.primary.main (claro #6366f1 / escuro #818cf8)
     --accent-green   → theme.palette.success.main
     --radius-md 10   → COCKPIT_SURFACE.radius.md          (12)
     --radius-lg 14   → COCKPIT_SURFACE.radius.lg          (16)
     --radius-full    → COCKPIT_SURFACE.radius.pill        (9999)
   ========================================================================== */

export const COCKPIT_AGENT_PANEL = {
  /** Sombra discreta do Paper do painel de agentes. */
  panelShadow: "0 2px 4px rgba(0, 0, 0, 0.04)",
  /** Raio do painel (`--radius-lg` da proposta → token lg). */
  panelRadius: COCKPIT_SURFACE.radius.lg,
  /** Raio dos cards de agente (`--radius-md` da proposta → token md). */
  cardRadius: COCKPIT_SURFACE.radius.md,
  /** Raio dos chips/pílulas (slug de deploy, `--radius-full`). */
  pillRadius: COCKPIT_SURFACE.radius.pill,
  /** Largura de quebra da proposta: em ≤900px os cards viram coluna única. */
  narrowBreakpointPx: 900,
  /**
   * Card Pós Deploy — estado 'waiting_motor' (motor trabalhando + verificação
   * pendente): cor chamativa para dar visibilidade à próxima tarefa retida.
   * Âmbar forte sobre fundo âmbar suave; contraste preserva a leitura da
   * fonte branca/primária do cockpit (tarefa task-p2-1397/2491).
   */
  postDeployWaiting: {
    color: "#FFB300",
    background: "rgba(255, 179, 0, 0.16)",
    border: "#FFB300",
    dot: "#FF8F00",
  },
} as const

/* ==========================================================================
   Detalhe da tarefa (detalhe largo): abas, chat, log, resultado de subtarefa
   ==========================================================================
   Cores que estavam soltas em OperationMapScreen.tsx (hex inline em sx). Todas
   mapeiam a paleta Tailwind já usada no cockpit; nada de hex solto na tela.
   ========================================================================== */

export const COCKPIT_TASK_DETAIL = {
  /** Gradiente das mensagens do operador no chat da tarefa. */
  chatGradientUser: "linear-gradient(90deg, rgba(14,165,233,0.25), rgba(37,99,235,0.25))",
  /** Estados de entrega (tarefa_chat_entregas). */
  delivery: {
    delivered: "#6EE7B7",
    pending: "#7DD3FC",
    failed: "#FCA5A5",
    cancelled: "#FCD34D",
    neutral: "#94A3B8",
  },
  /** Sub-abas do painel secundário. */
  subtabs: {
    indicator: "#38BDF8",
    selected: "#FFFFFF",
  },
  /** Caixa de resultado da subtarefa (texto longo do agente). */
  subtaskResult: {
    color: "#FFFFFF",
    background: "rgba(255, 255, 255, 0.08)",
    border: "1px solid rgba(255, 255, 255, 0.24)",
    fontFamily: '"Inter", "Roboto", "Helvetica Neue", Arial, sans-serif',
  },
  /** Histórico do chat da tarefa. */
  chatHistory: {
    background: "rgba(7, 10, 18, 0.60)",
    border: "1px solid rgba(148, 163, 184, 0.15)",
  },
  /** Bolhas de mensagem: agente (esq.) x operador (dir.). */
  chatBubbleAgent: {
    background: "#151E32",
    border: "1px solid rgba(148, 163, 184, 0.20)",
    color: "#E2E8F0",
    meta: "#94A3B8",
  },
  chatBubbleUser: {
    border: "1px solid rgba(56, 189, 248, 0.40)",
    color: "#FFFFFF",
    meta: "rgba(186, 230, 253, 0.85)",
  },
  /** Linhas do log de execução. */
  log: {
    rowBorder: "1px solid rgba(148, 163, 184, 0.10)",
    eventBorder: "1px solid rgba(148, 163, 184, 0.08)",
    timestamp: "#94A3B8",
  },
  logChip: {
    background: "#151E32",
    color: "#7DD3FC",
  },
} as const

/* ==========================================================================
   Radar de operação (coluna esquerda: abas, grupos, orbs, legendas)
   ========================================================================== */

export const COCKPIT_RADAR = {
  viewToggleBackground: "#070A12",
  viewToggleBorder: "rgba(148, 163, 184, 0.15)",
  viewToggleActiveBackground: "rgba(14, 165, 233, 0.20)",
  viewToggleActiveText: "#7DD3FC",
  viewToggleText: "#94A3B8",
  tabStripBackground: "#080C16",
  tabStripBorder: "rgba(148, 163, 184, 0.15)",
  tabActiveBackground: "#151E32",
  tabActiveBorder: "rgba(148, 163, 184, 0.15)",
  tabActiveText: "#FFFFFF",
  tabInactiveText: "#94A3B8",
  tabBadges: {
    live: { background: "rgba(14, 165, 233, 0.25)", text: "#7DD3FC" },
    drafts: { background: "rgba(59, 130, 246, 0.20)", text: "#93C5FD" },
  },
  /** Cor do título de cada grupo de estágio no radar (`text-*-300`). */
  groupTitles: {
    alert: "#FDA4AF",
    dev: "#7DD3FC",
    analysis: "#C4B5FD",
    monitor: "#6EE7B7",
  },
  /** Cluster de contagem (deployadas/encerradas/canceladas). */
  clusterCount: { deployada: "#34D399", neutral: "#94A3B8", cancelada: "#FDA4AF" },
  /** Molduras "+N" dos clusters compactos. */
  clusterPills: {
    deployada: { background: "rgba(16, 185, 129, 0.10)", hoverBackground: "rgba(16, 185, 129, 0.20)", border: "rgba(52, 211, 153, 0.30)", text: "#6EE7B7" },
    encerrada: { background: "rgba(51, 65, 85, 0.40)", hoverBackground: "rgba(51, 65, 85, 0.40)", border: "transparent", text: "#CBD5E1" },
    cancelada: { background: "rgba(244, 63, 94, 0.15)", hoverBackground: "rgba(244, 63, 94, 0.15)", border: "transparent", text: "#FDA4AF" },
  },
  /** Item da lista (visualização "Lista" do radar). */
  listItem: {
    background: "#0F1524",
    backgroundSelected: "#151E32",
    border: "rgba(148, 163, 184, 0.15)",
    borderSelected: "rgba(56, 189, 248, 0.50)",
    hoverBackground: "#151E32",
  },
  /** Anel de seleção do orb (ring-2 ring-white). */
  orbSelectedRing: "0 0 0 2px #FFFFFF",
  orbSelectedRingOffset: "#0F1524",
  /** Legenda de cores do radar (bolinhas + rótulos de 10px). */
  legend: [
    { key: "dev", color: "#38BDF8", label: "Dev (D)" },
    { key: "analysis", color: "#A78BFA", label: "Analista (A)" },
    { key: "monitor", color: "#34D399", label: "Monitor (M)" },
    { key: "alert", color: "#FB7185", label: "Alerta" },
  ],
} as const

/* ==========================================================================
   Painéis split (palco de foco + palco secundário)
   ========================================================================== */

export const COCKPIT_SPLIT_PANEL = {
  /** `divide-x divide-slate-400/15` entre os dois painéis. */
  divider: "1px solid rgba(148, 163, 184, 0.15)",
  primaryBackground: "transparent",
  secondaryBackground: "rgba(8, 12, 22, 0.70)",
  secondaryBarBackground: "#0F1524",
  secondaryBarBorder: "rgba(148, 163, 184, 0.15)",
  secondaryBarLabel: "#7DD3FC",
  secondarySelect: {
    background: "#070A12",
    border: "1px solid rgba(148, 163, 184, 0.20)",
    text: "#E2E8F0",
  },
  /** Botão "Modo Split" / "Sair do Split". */
  splitButtonActive: {
    background: "rgba(14, 165, 233, 0.20)",
    border: "1px solid rgba(56, 189, 248, 0.50)",
    text: "#BAE6FD",
  },
  splitButtonIdle: {
    background: "#151E32",
    hoverBackground: "#1D2842",
    border: "1px solid rgba(148, 163, 184, 0.20)",
    text: "#E2E8F0",
  },
  /** Abas de tarefa abertas no palco. */
  tab: {
    background: "rgba(15, 21, 36, 0.70)",
    border: "rgba(148, 163, 184, 0.10)",
    text: "#94A3B8",
    hoverText: "#E2E8F0",
    activeBackground: "#151E32",
    activeBorder: "rgba(56, 189, 248, 0.40)",
    activeText: "#FFFFFF",
  },
  emptyStateTitle: "#CBD5E1",
  emptyStateText: "#64748B",
} as const

/* ==========================================================================
   Paleta semântica por estágio (STAGE_STYLES do HTML-fonte, linhas ~462-533)
   ========================================================================== */

export const COCKPIT_STAGE_TOKENS: Record<StageKey, CockpitStageToken> = {
  dev: {
    label: "Desenvolvedor",
    color: "#38BDF8",
    orbTextColor: "#FFFFFF",
    orbBackground: "linear-gradient(135deg, #38BDF8 0%, #2563EB 100%)",
    orbAnimationName: "orb-pulse-sky",
    orbAnimation: "orb-pulse-sky 2.2s infinite",
    orbAnimationClass: "orb-dev",
    dotColor: "#38BDF8",
    dotGlow: "0 0 8px #38BDF8",
    pillBg: "rgba(14, 165, 233, 0.15)",
    pillBorder: "rgba(56, 189, 248, 0.40)",
    pillText: "#BAE6FD",
    pillHoverBg: "rgba(14, 165, 233, 0.25)",
    badgeBg: "rgba(14, 165, 233, 0.20)",
    badgeBorder: "rgba(56, 189, 248, 0.40)",
    badgeText: "#7DD3FC",
    barBackground: "linear-gradient(90deg, #38BDF8 0%, #3B82F6 100%)",
    tailwind: {
      orbBg: "bg-gradient-to-br from-sky-400 to-blue-600 text-white",
      orbAnim: "orb-dev",
      dot: "bg-sky-400 shadow-[0_0_8px_#38BDF8]",
      pill: "bg-sky-500/15 border-sky-400/40 text-sky-200 hover:bg-sky-500/25",
      badge: "bg-sky-500/20 text-sky-300 border-sky-400/40",
      bar: "bg-gradient-to-r from-sky-400 to-blue-500",
      label: "Desenvolvedor",
    },
  },
  analysis: {
    label: "Analista",
    color: "#A78BFA",
    orbTextColor: "#FFFFFF",
    orbBackground: "linear-gradient(135deg, #A78BFA 0%, #9333EA 100%)",
    orbAnimationName: "orb-pulse-violet",
    orbAnimation: "orb-pulse-violet 2.2s infinite",
    orbAnimationClass: "orb-analysis",
    dotColor: "#A78BFA",
    dotGlow: "0 0 8px #A855F7",
    pillBg: "rgba(139, 92, 246, 0.15)",
    pillBorder: "rgba(167, 139, 250, 0.40)",
    pillText: "#DDD6FE",
    pillHoverBg: "rgba(139, 92, 246, 0.25)",
    badgeBg: "rgba(139, 92, 246, 0.20)",
    badgeBorder: "rgba(167, 139, 250, 0.40)",
    badgeText: "#C4B5FD",
    barBackground: "linear-gradient(90deg, #A78BFA 0%, #A855F7 100%)",
    tailwind: {
      orbBg: "bg-gradient-to-br from-violet-400 to-purple-600 text-white",
      orbAnim: "orb-analysis",
      dot: "bg-violet-400 shadow-[0_0_8px_#A855F7]",
      pill: "bg-violet-500/15 border-violet-400/40 text-violet-200 hover:bg-violet-500/25",
      badge: "bg-violet-500/20 text-violet-300 border-violet-400/40",
      bar: "bg-gradient-to-r from-violet-400 to-purple-500",
      label: "Analista",
    },
  },
  monitor: {
    label: "Monitor",
    color: "#34D399",
    orbTextColor: "#020617",
    orbBackground: "linear-gradient(135deg, #2DD4BF 0%, #059669 100%)",
    orbAnimationName: "orb-pulse-emerald",
    orbAnimation: "orb-pulse-emerald 2.2s infinite",
    orbAnimationClass: "orb-monitor",
    dotColor: "#34D399",
    dotGlow: "0 0 8px #10B981",
    pillBg: "rgba(16, 185, 129, 0.15)",
    pillBorder: "rgba(52, 211, 153, 0.40)",
    pillText: "#A7F3D0",
    pillHoverBg: "rgba(16, 185, 129, 0.25)",
    badgeBg: "rgba(16, 185, 129, 0.20)",
    badgeBorder: "rgba(52, 211, 153, 0.40)",
    badgeText: "#6EE7B7",
    barBackground: "linear-gradient(90deg, #2DD4BF 0%, #10B981 100%)",
    tailwind: {
      orbBg: "bg-gradient-to-br from-teal-400 to-emerald-600 text-slate-950",
      orbAnim: "orb-monitor",
      dot: "bg-emerald-400 shadow-[0_0_8px_#10B981]",
      pill: "bg-emerald-500/15 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/25",
      badge: "bg-emerald-500/20 text-emerald-300 border-emerald-400/40",
      bar: "bg-gradient-to-r from-teal-400 to-emerald-500",
      label: "Monitor",
    },
  },
  alert: {
    label: "Precisa de Atenção",
    color: "#FB7185",
    orbTextColor: "#FFFFFF",
    orbBackground: "linear-gradient(135deg, #FBBF24 0%, #E11D48 100%)",
    orbAnimationName: "orb-pulse-alert",
    orbAnimation: "orb-pulse-alert 1.5s infinite",
    orbAnimationClass: "orb-alert",
    dotColor: "#FB7185",
    dotGlow: "0 0 8px #F43F5E",
    pillBg: "rgba(244, 63, 94, 0.20)",
    pillBorder: "rgba(251, 113, 133, 0.50)",
    pillText: "#FECDD3",
    pillHoverBg: "rgba(244, 63, 94, 0.30)",
    badgeBg: "rgba(244, 63, 94, 0.20)",
    badgeBorder: "rgba(251, 113, 133, 0.50)",
    badgeText: "#FDA4AF",
    barBackground: "linear-gradient(90deg, #FBBF24 0%, #F43F5E 100%)",
    tailwind: {
      orbBg: "bg-gradient-to-br from-amber-400 to-rose-600 text-white",
      orbAnim: "orb-alert",
      dot: "bg-rose-400 shadow-[0_0_8px_#F43F5E]",
      pill: "bg-rose-500/20 border-rose-400/50 text-rose-200 hover:bg-rose-500/30",
      badge: "bg-rose-500/20 text-rose-300 border-rose-400/50",
      bar: "bg-gradient-to-r from-amber-400 to-rose-500",
      label: "Precisa de Atenção",
    },
  },
  draft: {
    label: "Rascunho",
    color: "#60A5FA",
    orbTextColor: "#FFFFFF",
    orbBackground:
      "linear-gradient(135deg, rgba(96, 165, 250, 0.90) 0%, rgba(99, 102, 241, 0.90) 100%)",
    orbAnimationName: null,
    orbAnimation: null,
    orbAnimationClass: "",
    dotColor: "#60A5FA",
    pillBg: "rgba(59, 130, 246, 0.15)",
    pillBorder: "rgba(96, 165, 250, 0.35)",
    pillText: "#BFDBFE",
    pillHoverBg: "rgba(59, 130, 246, 0.15)",
    badgeBg: "rgba(59, 130, 246, 0.20)",
    badgeBorder: "rgba(96, 165, 250, 0.40)",
    badgeText: "#93C5FD",
    barBackground: "#60A5FA",
    tailwind: {
      orbBg: "bg-gradient-to-br from-blue-400/90 to-indigo-500/90 text-white",
      orbAnim: "",
      dot: "bg-blue-400",
      pill: "bg-blue-500/15 border-blue-400/35 text-blue-200",
      badge: "bg-blue-500/20 text-blue-300 border-blue-400/40",
      bar: "bg-blue-400",
      label: "Rascunho",
    },
  },
  deployada: {
    label: "Deployada",
    color: "#34D399",
    orbTextColor: "#020617",
    orbBackground: "rgba(16, 185, 129, 0.90)",
    orbBackgroundHover: "#34D399",
    orbAnimationName: null,
    orbAnimation: null,
    orbAnimationClass: "",
    dotColor: "#34D399",
    pillBg: "rgba(16, 185, 129, 0.15)",
    pillBorder: "rgba(52, 211, 153, 0.30)",
    pillText: "#6EE7B7",
    pillHoverBg: "rgba(16, 185, 129, 0.15)",
    badgeBg: "rgba(16, 185, 129, 0.20)",
    badgeBorder: "rgba(52, 211, 153, 0.40)",
    badgeText: "#6EE7B7",
    barBackground: "#10B981",
    tailwind: {
      orbBg: "bg-emerald-500/90 hover:bg-emerald-400 text-slate-950",
      orbAnim: "",
      dot: "bg-emerald-400",
      pill: "bg-emerald-500/15 border-emerald-400/30 text-emerald-300",
      badge: "bg-emerald-500/20 text-emerald-300 border-emerald-400/40",
      bar: "bg-emerald-500",
      label: "Deployada",
    },
  },
  encerrada: {
    label: "Encerrada",
    color: "#94A3B8",
    orbTextColor: "#FFFFFF",
    orbBackground: "rgba(71, 85, 105, 0.90)",
    orbBackgroundHover: "#64748B",
    orbAnimationName: null,
    orbAnimation: null,
    orbAnimationClass: "",
    dotColor: "#94A3B8",
    pillBg: "rgba(51, 65, 85, 0.40)",
    pillBorder: "rgba(100, 116, 139, 0.40)",
    pillText: "#CBD5E1",
    pillHoverBg: "rgba(51, 65, 85, 0.40)",
    badgeBg: "rgba(51, 65, 85, 0.50)",
    badgeBorder: "rgba(100, 116, 139, 0.40)",
    badgeText: "#CBD5E1",
    barBackground: "#64748B",
    tailwind: {
      orbBg: "bg-slate-600/90 hover:bg-slate-500 text-white",
      orbAnim: "",
      dot: "bg-slate-400",
      pill: "bg-slate-700/40 border-slate-500/40 text-slate-300",
      badge: "bg-slate-700/50 text-slate-300 border-slate-500/40",
      bar: "bg-slate-500",
      label: "Encerrada",
    },
  },
  cancelada: {
    label: "Cancelada",
    color: "#FB7185",
    orbTextColor: "#FFFFFF",
    orbBackground: "rgba(244, 63, 94, 0.80)",
    orbBackgroundHover: "#FB7185",
    orbAnimationName: null,
    orbAnimation: null,
    orbAnimationClass: "",
    dotColor: "#FB7185",
    pillBg: "rgba(244, 63, 94, 0.15)",
    pillBorder: "rgba(251, 113, 133, 0.35)",
    pillText: "#FDA4AF",
    pillHoverBg: "rgba(244, 63, 94, 0.15)",
    badgeBg: "rgba(244, 63, 94, 0.20)",
    badgeBorder: "rgba(251, 113, 133, 0.50)",
    badgeText: "#FDA4AF",
    barBackground: "#F43F5E",
    tailwind: {
      orbBg: "bg-rose-500/80 hover:bg-rose-400 text-white",
      orbAnim: "",
      dot: "bg-rose-400",
      pill: "bg-rose-500/15 border-rose-400/35 text-rose-300",
      badge: "bg-rose-500/20 text-rose-300 border-rose-400/50",
      bar: "bg-rose-500",
      label: "Cancelada",
    },
  },
}

/* ==========================================================================
   Helpers (consumo pela tela real via MUI `sx` / estilo inline)
   ========================================================================== */

/** Token do estágio com fallback para `draft` (mesma regra da maquete). */
export function cockpitStageToken(stage?: StageKey | null): CockpitStageToken {
  return (stage && COCKPIT_STAGE_TOKENS[stage]) || COCKPIT_STAGE_TOKENS.draft
}

/** Anel de seleção do orb (equivalente a `ring-2 ring-white ring-offset-2`). */
export function cockpitOrbSelectedSx(): CockpitSx {
  return {
    boxShadow: `${COCKPIT_RADAR.orbSelectedRing}, 0 0 0 4px ${COCKPIT_RADAR.orbSelectedRingOffset}`,
    transform: "scale(1.05)",
  }
}

/**
 * Estilo do orb (bolinha) do radar.
 * `size="lg"` = nó ativo (56px, pulsa); `size="sm"` = cluster compacto (40px).
 */
export function cockpitOrbSx(stage?: StageKey | null, size: "sm" | "lg" = "lg"): CockpitSx {
  const token = cockpitStageToken(stage)
  const dimension = COCKPIT_LAYOUT.orb[size]
  return {
    width: dimension,
    height: dimension,
    minWidth: dimension,
    borderRadius: COCKPIT_SURFACE.radius.pill,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    border: "none",
    cursor: "pointer",
    color: token.orbTextColor,
    background: token.orbBackground,
    fontFamily: COCKPIT_SURFACE.fontMono,
    fontWeight: 700,
    fontSize: size === "lg" ? 12 : 10,
    lineHeight: 1,
    transition: "transform 150ms ease, background-color 150ms ease",
    animation: token.orbAnimation ?? undefined,
    "&:hover": {
      background: token.orbBackgroundHover ?? token.orbBackground,
    },
  }
}

/** Estilo do dot de atividade/status (6px em pills, 8px na telemetria/legenda). */
export function cockpitDotSx(
  stage?: StageKey | null,
  options: { size?: "sm" | "md"; live?: boolean; dimmed?: boolean } = {},
): CockpitSx {
  const token = cockpitStageToken(stage)
  const dimension = COCKPIT_LAYOUT.dot[options.size ?? "sm"]
  return {
    width: dimension,
    height: dimension,
    minWidth: dimension,
    borderRadius: COCKPIT_SURFACE.radius.pill,
    background: token.dotColor,
    boxShadow: token.dotGlow,
    animation: options.live ? COCKPIT_TELEMETRY.dotLiveAnimation : undefined,
    opacity: options.dimmed ? 0.4 : 1,
    flexShrink: 0,
  }
}

/** Estilo da pill de worker paralelo (barra superior) ou chip de estágio. */
export function cockpitPillSx(
  stage?: StageKey | null,
  options: { selected?: boolean } = {},
): CockpitSx {
  const token = cockpitStageToken(stage)
  return {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "4px 10px",
    borderRadius: COCKPIT_SURFACE.radius.pill,
    border: `1px solid ${token.pillBorder}`,
    background: token.pillBg,
    color: token.pillText,
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
    whiteSpace: "nowrap",
    flexShrink: 0,
    transition: "background-color 150ms ease",
    boxShadow: options.selected ? "0 0 0 2px rgba(255, 255, 255, 0.70)" : undefined,
    "&:hover": { background: token.pillHoverBg },
  }
}

/** Estilo do badge textual de estágio (ex.: papel do agente no tooltip/header). */
export function cockpitBadgeSx(stage?: StageKey | null): CockpitSx {
  const token = cockpitStageToken(stage)
  return {
    display: "inline-flex",
    alignItems: "center",
    padding: "2px 8px",
    borderRadius: COCKPIT_SURFACE.radius.pill,
    border: `1px solid ${token.badgeBorder}`,
    background: token.badgeBg,
    color: token.badgeText,
    fontSize: 10,
    fontWeight: 600,
    whiteSpace: "nowrap",
  }
}

/** Estilo do trilho (`track`) da barra de progresso do card/lista. */
export function cockpitProgressTrackSx(): CockpitSx {
  return {
    width: "100%",
    height: COCKPIT_LAYOUT.progressBarHeight,
    borderRadius: COCKPIT_SURFACE.radius.pill,
    background: COCKPIT_SURFACE.background,
    overflow: "hidden",
  }
}

/** Estilo do preenchimento (`bar`) da barra de progresso por estágio. */
export function cockpitProgressBarSx(stage?: StageKey | null, progress = 50): CockpitSx {
  const token = cockpitStageToken(stage)
  return {
    height: "100%",
    width: `${progress}%`,
    borderRadius: COCKPIT_SURFACE.radius.pill,
    background: token.barBackground,
    transition: "width 300ms ease",
  }
}

/**
 * `sx` da raiz do cockpit (`.om2-root.om2-surface` do CSS compartilhado):
 * superfície escura + brilhos radiais + tipografia do HTML-fonte. Aplica-se
 * no container da tela para que o preflight escopado de `operation-map-tokens.css`
 * (`.om2-root *`) passe a valer só dentro dela.
 */
export function cockpitRootSx(): CockpitSx {
  return {
    backgroundColor: COCKPIT_SURFACE.background,
    backgroundImage: COCKPIT_SURFACE.backgroundImage,
    color: COCKPIT_SURFACE.text,
    fontFamily: COCKPIT_SURFACE.fontSans,
  }
}
