/**
 * CockpitTelemetryBar — Camada 2d da tarefa cockpit-v2-migracao-1.
 *
 * Barra de telemetria superior do cockpit ("Mapa de Agentes") montada com os
 * tokens compartilhados (`operation-map-tokens.ts` + `operation-map-tokens.css`,
 * seção COCKPIT_TELEMETRY). Cada widget é rastreável a um campo JÁ EXPOSTO pela
 * API do motor ou ao estado de conexão já mantido em OperationMapScreen:
 *
 * | Widget                    | Fonte (sem endpoint novo)                                          | Atualização realtime                          |
 * |---------------------------|--------------------------------------------------------------------|-----------------------------------------------|
 * | Motor online/pausado      | GET /motor-state + GET /motor-activity (estado `motorActive`)      | evento `motor.activity.updated`               |
 * | Contadores N tarefas ·    | coleção `tarefas-com-status` + eventos task.* (mesma fonte dos     | eventos `task.created/updated/status.changed` |
 * | X ativas · Y bloqueadas   | orbs do radar e das estações)                                      | e `map_snapshot`                              |
 * | Z subtarefas              |                                                                    |                                               |
 * | Aguardando capacidade N   | campo `capacityWait` por tarefa no payload de tarefas/snapshot     | mesmo canal map                               |
 * | Elegíveis p/ recuperação  | campo `recoveryEligibility.state === "eligible"` por tarefa        | mesmo canal map                               |
 * | Conectado/… (tag à dir.)  | estado de conexão RealtimeClient (`realtime`)                      | callbacks onOpen/onClose/onError do cliente   |
 *
 * O que a maquete mostra e o backend NÃO expõe hoje (simular alerta, resolver
 * alerta, rascunhos promovidos ao motor, contagem histórica de
 * deployada/encerrada/cancelada da base) fica FORA desta barra — vai para o
 * inventário da Camada 3 / subtask 6. Os ÚNICOS controles de ação da barra
 * são os dois interruptores do operador (motor e monitor), um botão por
 * serviço com ação contextual (pausar quando ativo / ativar quando pausado),
 * ligados aos handlers `bulk('pause-all'|'resume-all')` e
 * `bulkMonitor('pause'|'resume')` da tela. "Nova tarefa" continua no cabeçalho.
 */
import React from "react"
import { Box, Button, Divider, Stack, Tooltip, Typography, useMediaQuery, useTheme } from "@mui/material"
import { COCKPIT_LAYOUT, COCKPIT_SURFACE, COCKPIT_TELEMETRY } from "./operation-map-tokens"

export interface CockpitTelemetryBarProps {
  /** Estado persistido do Motor (GET /motor-state + payload de motor.activity.updated). */
  motorActive: boolean
  /** Conexão realtime mantida pelo OperationMapScreen ("connecting"|"open"|"closed"). */
  connection: "connecting" | "open" | "closed"
  /** Total de tarefas na coleção carregada (`tarefas-com-status` + eventos/snapshot). */
  totalTarefas: number
  /** Tarefas com status em execução (running|analyzing|motor_fix) — mesma régua do header V1. */
  ativasParalelo: number
  /** Tarefas bloqueadas (status blocked) — mesmo critério dos orbs/alertas do radar. */
  bloqueadas: number
  /** Soma de `subtaskCount` das tarefas carregadas. */
  totalSubtarefas: number
  /** Tarefas cujo campo `capacityWait` está presente agora. */
  aguardandoCapacidade: number
  /** Rodando sem dono (runningHonesty.state === 'ownerless') — sai das ativas e é sinalizado à parte. Opcional p/ retrocompatibilidade. */
  ownerless?: number
  /** Tarefas cujo `recoveryEligibility.state === "eligible"` agora. */
  elegiveisRecuperacao: number
  /** Estado persistido do Monitor (GET /motor-state → monitorActive). */
  monitorActive?: boolean
  /** Ação em curso do operador (pausar/ativar motor ou monitor); desabilita os 2 botões. */
  bulkAction?: string | null
  /** POST /gerenteagentes/tarefas/pause-all */
  onPauseMotor?: () => void
  /** POST /gerenteagentes/tarefas/resume-all */
  onResumeMotor?: () => void
  /** POST /gerenteagentes/motor-monitor/pause */
  onPauseMonitor?: () => void
  /** POST /gerenteagentes/motor-monitor/resume */
  onResumeMonitor?: () => void
}

/** Formatador único da barra: separador de milhar pt-BR ("1.484"). */
const numeroPtBr = new Intl.NumberFormat("pt-BR")

/** Número com separador de milhar pt-BR (ex.: 1484 → "1.484"). */
export function formatarNumero(valor: number): string {
  return numeroPtBr.format(valor)
}

/** Pluralização natural pt-BR: 1 → singular; 0 e 2+ → plural. */
export function pluralizarPtBr(valor: number, singular: string, plural: string): string {
  return valor === 1 ? singular : plural
}

/** Gap fixo (5px) entre ícone, número e rótulo de TODAS as métricas da barra.
 * Em string CSS explícita para garantir o piso de legibilidade do par
 * valor×rótulo (≥4px, critério task-p2-1375) independentemente da escala do
 * tema ou do font-size raiz — o número puro 0.625 podia renderizar abaixo disso. */
const METRIC_GAP = "5px"

/** Estilo único dos 2 botões de controle da barra (pílula compacta, mesma linguagem dos chips). */
const CONTROL_BUTTON_SX = {
  borderRadius: `${COCKPIT_SURFACE.radius.pill}px`,
  textTransform: "none",
  fontSize: 11,
  lineHeight: 1.4,
  px: 1.25,
  py: 0.25,
  minHeight: 0,
  whiteSpace: "nowrap",
} as const

/**
 * Divisor vertical entre grupos da barra. Em ≤900px (quebra controlada da
 * proposta) os divisores somem: o status-pill deixa de ter borda divisória e a
 * barra se organiza só por wrap.
 */
function separador(narrow: boolean): React.JSX.Element | null {
  if (narrow) return null
  return <Box aria-hidden data-testid="telemetry-separator" sx={{ width: "1px", height: COCKPIT_LAYOUT.dot.md, bgcolor: COCKPIT_TELEMETRY.barDivider }} />
}

export default function CockpitTelemetryBar(props: CockpitTelemetryBarProps): React.JSX.Element {
  const theme = useTheme()
  // Quebra da proposta (≤900px): separadores saem, grupo de controles ocupa a
  // linha inteira e a barra se reorganiza por flex-wrap (sem overflow).
  const narrow = useMediaQuery(theme.breakpoints.down("md"))
  const { motorActive, connection, totalTarefas, ativasParalelo, bloqueadas, totalSubtarefas, aguardandoCapacidade, ownerless = 0, elegiveisRecuperacao, monitorActive = true, bulkAction = null, onPauseMotor, onResumeMotor, onPauseMonitor, onResumeMonitor } = props
  // Motor ativo exige confirmação do canal map (connection === "open");
  // motorActive === null (GET /motor-state pendente/falhou) é estado separado de
  // pausado: sem sinal confirmado não se anuncia pausado nem online.
  const online = motorActive == null || connection !== "open" ? null : motorActive
  const dotColor = online === false ? COCKPIT_TELEMETRY.motorPaused.dot : COCKPIT_TELEMETRY.motorOnline.dot
  const textColor = online === false ? COCKPIT_TELEMETRY.motorPaused.text : COCKPIT_TELEMETRY.motorOnline.text
  const label = online == null
    ? (motorActive == null ? "Aguardando estado do Motor…" : connection === "connecting" ? "Conectando…" : "Sinal do Motor indisponível")
    : online ? "Motor online" : "Motor pausado"

  return (
    <Stack
      direction="row"
      alignItems="center"
      flexWrap="wrap"
      useFlexGap
      role="status"
      aria-label="Telemetria do cockpit de operação"
      data-testid="cockpit-telemetry-bar"
      data-narrow={narrow ? "true" : "false"}
      sx={{
        px: `${COCKPIT_LAYOUT.headerPaddingX}px`,
        // Espaço horizontal reduzido entre grupos/métricas (era spacing 1.25 = 10px):
        // dá folga para o cluster de controles (Pausar motor/Pausar monitor/Conectado)
        // permanecer na linha superior com o painel lateral aberto; flex-wrap segue
        // como fallback gracioso — quebra só em largura extrema, sempre alinhada.
        gap: "8px",
        py: 0.75,
        borderRadius: 2,
        border: `1px solid ${COCKPIT_TELEMETRY.barBorder}`,
        background: COCKPIT_TELEMETRY.barBackground,
        color: COCKPIT_TELEMETRY.countersText,
      }}
    >
      {/* Dot + rótulo do motor (cores dos tokens; pulso só quando realmente online). */}
      <Box sx={{ display: "flex", alignItems: "center", gap: METRIC_GAP }}>
        <Box
          component="span"
          className={online === true ? "dot-live" : undefined}
          data-testid="telemetry-motor-dot"
          data-state={online == null ? "unknown" : online ? "online" : "paused"}
          sx={{ width: COCKPIT_LAYOUT.dot.md, height: COCKPIT_LAYOUT.dot.md, borderRadius: `${COCKPIT_SURFACE.radius.pill}px`, bgcolor: dotColor, boxShadow: online === true ? COCKPIT_TELEMETRY.motorOnline.dotGlow : undefined, flexShrink: 0 }}
        />
        <Typography variant="caption" fontWeight={600} noWrap sx={{ color: textColor }} data-testid="telemetry-motor-label">
          {label}
        </Typography>
      </Box>

      {separador(narrow)}

      {/* Contadores mono — mesma formatação da telemetria viva do cockpit. */}
      <Tooltip title="Total de tarefas carregadas pelo mapa (tarefas-com-status + eventos realtime/map_snapshot)">
        <Typography variant="caption" fontFamily={COCKPIT_SURFACE.fontMono} fontSize={12} noWrap sx={{ color: COCKPIT_TELEMETRY.countersText }} data-testid="telemetry-counters-tarefas">
          {`${formatarNumero(totalTarefas)} ${pluralizarPtBr(totalTarefas, "tarefa", "tarefas")}`}
        </Typography>
      </Tooltip>
      <Tooltip title={`Tarefas em execução agora (running/analyzing/motor_fix)${ownerless > 0 ? ` — excluindo ${ownerless} sem dono (runningHonesty.state='ownerless')` : ""}, via payload de motor.activity.updated e eventos task.*`}>
        <span style={{ display: "inline-flex", alignItems: "center" }}>
          <Typography variant="caption" fontFamily={COCKPIT_SURFACE.fontMono} fontSize={12} noWrap sx={{ color: COCKPIT_TELEMETRY.counters.ativas }} data-testid="telemetry-counters-ativas">
            {`${formatarNumero(ativasParalelo)} ${pluralizarPtBr(ativasParalelo, "ativa em paralelo", "ativas em paralelo")}${ownerless > 0 ? ` · ${ownerless} sem dono` : ""}`}
          </Typography>
        </span>
      </Tooltip>

      {separador(narrow)}

      {/* Espera de capacidade — campo capacityWait por tarefa (payloads já expostos). */}
      <Tooltip title="Tarefas com projeção de espera de capacidade (capacityWait) no payload atual do mapa">
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: METRIC_GAP }} data-testid={`telemetry-capacity-wait-${aguardandoCapacidade}`}>
          <Typography component="span" variant="caption" aria-hidden sx={{ color: aguardandoCapacidade > 0 ? COCKPIT_TELEMETRY.motorPaused.text : COCKPIT_TELEMETRY.workersLabel, fontSize: 12, lineHeight: 1 }}>⏳</Typography>
          <Typography component="span" variant="caption" fontWeight={600} sx={{ color: aguardandoCapacidade > 0 ? COCKPIT_TELEMETRY.motorPaused.text : COCKPIT_TELEMETRY.workersLabel }} data-testid="telemetry-capacity-wait-value">
            {formatarNumero(aguardandoCapacidade)}
          </Typography>
          <Typography component="span" variant="caption" sx={{ color: COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }}>aguardando capacidade</Typography>
        </Box>
      </Tooltip>

      {/* Elegibilidade de recuperação — campo recoveryEligibility.state === 'eligible'. */}
      <Tooltip title="Tarefas bloqueadas marcadas como elegíveis para retomada automática (recoveryEligibility.state = eligible)">
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: METRIC_GAP }} data-testid={`telemetry-recovery-eligible-${elegiveisRecuperacao}`}>
          <Typography component="span" variant="caption" aria-hidden sx={{ color: elegiveisRecuperacao > 0 ? COCKPIT_TELEMETRY.counters.recovery : COCKPIT_TELEMETRY.workersLabel, fontSize: 12, lineHeight: 1 }}>↻</Typography>
          <Typography component="span" variant="caption" fontWeight={600} sx={{ color: elegiveisRecuperacao > 0 ? COCKPIT_TELEMETRY.counters.recovery : COCKPIT_TELEMETRY.workersLabel }} data-testid="telemetry-recovery-eligible-value">
            {formatarNumero(elegiveisRecuperacao)}
          </Typography>
          <Typography component="span" variant="caption" sx={{ color: COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }}>{pluralizarPtBr(elegiveisRecuperacao, "elegível p/ recuperação", "elegíveis p/ recuperação")}</Typography>
        </Box>
      </Tooltip>

      {separador(narrow)}

      {/* Bloqueios + subtarefas — contagens derivadas da mesma coleção carregada. */}
      <Stack direction="row" spacing={1} alignItems="baseline" flexWrap="wrap" useFlexGap>
        <Tooltip title="Tarefas com status blocked no mapa atual">
          <span style={{ display: "inline-flex", alignItems: "baseline", gap: METRIC_GAP }}>
            <Typography variant="caption" fontFamily={COCKPIT_SURFACE.fontMono} fontSize={12} sx={{ color: bloqueadas > 0 ? COCKPIT_TELEMETRY.counters.bloqueadas : COCKPIT_TELEMETRY.countersText }} data-testid="telemetry-counters-bloqueadas">{formatarNumero(bloqueadas)}</Typography>
            <Typography variant="caption" sx={{ color: COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }}>{pluralizarPtBr(bloqueadas, "bloqueio", "bloqueios")}</Typography>
          </span>
        </Tooltip>
        <Divider orientation="vertical" flexItem sx={{ my: 0.25, borderColor: COCKPIT_TELEMETRY.barDivider }} />
        <Tooltip title="Soma de subtaskCount das tarefas carregadas (contadores do payload/map_snapshot)">
          <span style={{ display: "inline-flex", alignItems: "baseline", gap: METRIC_GAP }}>
            <Typography variant="caption" fontFamily={COCKPIT_SURFACE.fontMono} fontSize={12} sx={{ color: COCKPIT_TELEMETRY.countersText }} data-testid="telemetry-counters-subtarefas">{formatarNumero(totalSubtarefas)}</Typography>
            <Typography variant="caption" sx={{ color: COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }}>{pluralizarPtBr(totalSubtarefas, "subtarefa", "subtarefas")}</Typography>
          </span>
        </Tooltip>
      </Stack>

      {separador(narrow)}

      {/* Controles do operador — UM botão por serviço, com ação contextual
          (⏸ pausar quando ativo / ▶ ativar quando pausado). Mesmos handlers,
          rotas e tooltips de antes; apenas agrupados na barra de métricas. */}
      <Box
        data-testid="telemetry-controls-group"
        sx={{ ml: narrow ? 0 : "auto", width: narrow ? "100%" : undefined, display: "inline-flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}
      >
        <Tooltip title={motorActive ? "Impede novas atividades sem interromper o que já está em execução" : "Reativa o despacho de novas atividades"}>
          <span>
            <Button
              size="small"
              variant="outlined"
              data-testid={motorActive ? "btn-motor-pause" : "btn-motor-resume"}
              data-state={motorActive ? "active" : "paused"}
              aria-label={motorActive ? "Pausar motor" : "Ativar motor"}
              disabled={bulkAction != null || (motorActive ? !onPauseMotor : !onResumeMotor)}
              onClick={() => void (motorActive ? onPauseMotor?.() : onResumeMotor?.())}
              sx={CONTROL_BUTTON_SX}
            >
              {`${motorActive ? "⏸" : "▶"} ${motorActive ? "Pausar motor" : "Ativar motor"}`}
            </Button>
          </span>
        </Tooltip>
        <Tooltip title={monitorActive ? "Impede novas missões do monitor-resolvedor de bloqueios sem interromper as em andamento" : "Reativa o despacho de missões do monitor-resolvedor"}>
          <span>
            <Button
              size="small"
              variant="outlined"
              data-testid={monitorActive ? "btn-monitor-pause" : "btn-monitor-resume"}
              data-state={monitorActive ? "active" : "paused"}
              aria-label={monitorActive ? "Pausar monitor" : "Ativar monitor"}
              disabled={bulkAction != null || (monitorActive ? !onPauseMonitor : !onResumeMonitor)}
              onClick={() => void (monitorActive ? onPauseMonitor?.() : onResumeMonitor?.())}
              sx={CONTROL_BUTTON_SX}
            >
              {`${monitorActive ? "⏸" : "▶"} ${monitorActive ? "Pausar monitor" : "Ativar monitor"}`}
            </Button>
          </span>
        </Tooltip>

        {/* Conexão realtime — tag no canto direito; estado já mantido pelo cliente WebSocket da tela. */}
        <Box
          sx={{
            display: "inline-flex",
          alignItems: "center",
          gap: 0.625,
          px: 1,
          py: 0.25,
          borderRadius: `${COCKPIT_SURFACE.radius.pill}px`,
          ...(connection === "open"
            ? { background: COCKPIT_TELEMETRY.realtime.connectedBackground, border: COCKPIT_TELEMETRY.realtime.connectedBorder, color: COCKPIT_TELEMETRY.motorOnline.text }
            : { background: COCKPIT_TELEMETRY.realtime.waitingBackground, border: COCKPIT_TELEMETRY.realtime.waitingBorder, color: COCKPIT_TELEMETRY.motorPaused.text }),
        }}
          data-testid="telemetry-realtime-tag"
          aria-label={`Tempo real ${connection === "open" ? "conectado" : connection === "connecting" ? "conectando" : "desconectado"}`}
        >
          <Box component="span" className={connection === "open" ? "dot-live" : undefined} data-testid="telemetry-realtime-dot" data-state={connection} sx={{ width: COCKPIT_LAYOUT.dot.sm, height: COCKPIT_LAYOUT.dot.sm, borderRadius: `${COCKPIT_SURFACE.radius.pill}px`, bgcolor: connection === "open" ? COCKPIT_TELEMETRY.realtime.connectedDot : connection === "connecting" ? COCKPIT_TELEMETRY.motorPaused.dot : COCKPIT_TELEMETRY.realtime.downDot, flexShrink: 0 }} />
          <Typography variant="caption" fontWeight={600} noWrap sx={{ color: "inherit", fontSize: 11 }} data-testid="telemetry-realtime-label">
            {connection === "open" ? "Conectado" : connection === "connecting" ? "Conectando…" : "Reconectando…"}
          </Typography>
        </Box>
      </Box>
    </Stack>
  )
}
