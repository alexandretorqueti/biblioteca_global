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
 * | Tempo real conectado/…    | estado de conexão RealtimeClient (`realtime`)                      | callbacks onOpen/onClose/onError do cliente   |
 *
 * O que a maquete mostra e o backend NÃO expõe hoje (simular alerta, resolver
 * alerta, toggle do motor, rascunhos promovidos ao motor, contagem histórica de
 * deployada/encerrada/cancelada da base) fica FORA desta barra — vai para o
 * inventário da Camada 3 / subtask 6. Nenhum botão de ação é renderizado aqui:
 * as ações reais (pausar/retomar motor, nova tarefa) permanecem nos controles
 * existentes da tela.
 */
import React from "react"
import { Box, Divider, Stack, Tooltip, Typography } from "@mui/material"
import { COCKPIT_LAYOUT, COCKPIT_TELEMETRY } from "./operation-map-tokens"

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
  /** Tarefas cujo `recoveryEligibility.state === "eligible"` agora. */
  elegiveisRecuperacao: number
}

function separador(): React.JSX.Element {
  return <Box aria-hidden sx={{ width: "1px", height: COCKPIT_LAYOUT.dot.md, bgcolor: COCKPIT_TELEMETRY.barDivider }} />
}

export default function CockpitTelemetryBar(props: CockpitTelemetryBarProps): React.JSX.Element {
  const { motorActive, connection, totalTarefas, ativasParalelo, bloqueadas, totalSubtarefas, aguardandoCapacidade, elegiveisRecuperacao } = props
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
      spacing={1.25}
      flexWrap="wrap"
      useFlexGap
      role="status"
      aria-label="Telemetria do cockpit de operação"
      data-testid="cockpit-telemetry-bar"
      sx={{
        px: `${COCKPIT_LAYOUT.headerPaddingX}px`,
        py: 0.75,
        borderRadius: 2,
        border: `1px solid ${COCKPIT_TELEMETRY.barBorder}`,
        background: COCKPIT_TELEMETRY.barBackground,
        color: COCKPIT_TELEMETRY.countersText,
      }}
    >
      {/* Dot + rótulo do motor (cores dos tokens; pulso só quando realmente online). */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <Box
          component="span"
          className={online === true ? "dot-live" : undefined}
          data-testid="telemetry-motor-dot"
          data-state={online == null ? "unknown" : online ? "online" : "paused"}
          sx={{ width: COCKPIT_LAYOUT.dot.md, height: COCKPIT_LAYOUT.dot.md, borderRadius: "9999px", bgcolor: dotColor, boxShadow: online === true ? COCKPIT_TELEMETRY.motorOnline.dotGlow : undefined, flexShrink: 0 }}
        />
        <Typography variant="caption" fontWeight={600} noWrap sx={{ color: textColor }} data-testid="telemetry-motor-label">
          {label}
        </Typography>
      </Box>

      {separador()}

      {/* Contadores mono — mesma formatação da telemetria viva do cockpit. */}
      <Tooltip title="Total de tarefas carregadas pelo mapa (tarefas-com-status + eventos realtime/map_snapshot)">
        <Typography variant="caption" fontFamily="'JetBrains Mono', ui-monospace, monospace" fontSize={12} noWrap sx={{ color: COCKPIT_TELEMETRY.countersText }} data-testid="telemetry-counters-tarefas">
          {`${totalTarefas} ${totalTarefas === 1 ? "tarefa" : "tarefas"}`}
        </Typography>
      </Tooltip>
      <Tooltip title="Tarefas em execução agora (running/analyzing/motor_fix), via payload de motor.activity.updated e eventos task.*">
        <span style={{ display: "inline-flex", alignItems: "center" }}>
          <Typography variant="caption" fontFamily="'JetBrains Mono', ui-monospace, monospace" fontSize={12} noWrap sx={{ color: "#7DD3FC" }} data-testid="telemetry-counters-ativas">
            {`${ativasParalelo} ativas em paralelo`}
          </Typography>
        </span>
      </Tooltip>

      {separador()}

      {/* Espera de capacidade — campo capacityWait por tarefa (payloads já expostos). */}
      <Tooltip title="Tarefas com projeção de espera de capacidade (capacityWait) no payload atual do mapa">
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: .5 }} data-testid={`telemetry-capacity-wait-${aguardandoCapacidade}`}>
          <Typography variant="caption" fontWeight={600} sx={{ color: aguardandoCapacidade > 0 ? COCKPIT_TELEMETRY.motorPaused.text : COCKPIT_TELEMETRY.workersLabel }} data-testid="telemetry-capacity-wait-value">
            ⏳ {aguardandoCapacidade}
          </Typography>
          <Typography variant="caption" sx={{ color: COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }}>aguardando capacidade</Typography>
        </Box>
      </Tooltip>

      {/* Elegibilidade de recuperação — campo recoveryEligibility.state === 'eligible'. */}
      <Tooltip title="Tarefas bloqueadas marcadas como elegíveis para retomada automática (recoveryEligibility.state = eligible)">
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: .5 }} data-testid={`telemetry-recovery-eligible-${elegiveisRecuperacao}`}>
          <Typography variant="caption" fontWeight={600} sx={{ color: elegiveisRecuperacao > 0 ? "#A78BFA" : COCKPIT_TELEMETRY.workersLabel }} data-testid="telemetry-recovery-eligible-value">
            ↻ {elegiveisRecuperacao}
          </Typography>
          <Typography variant="caption" sx={{ color: COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }}>elegível(is) p/ recuperação</Typography>
        </Box>
      </Tooltip>

      {separador()}

      {/* Bloqueios + subtarefas — contagens derivadas da mesma coleção carregada. */}
      <Stack direction="row" spacing={1} alignItems="baseline" flexWrap="wrap" useFlexGap>
        <Tooltip title="Tarefas com status blocked no mapa atual">
          <span style={{ display: "inline-flex", alignItems: "baseline", gap: .375 }}>
            <Typography variant="caption" fontFamily="'JetBrains Mono', ui-monospace, monospace" fontSize={12} sx={{ color: bloqueadas > 0 ? "#FDA4AF" : COCKPIT_TELEMETRY.countersText }} data-testid="telemetry-counters-bloqueadas">{bloqueadas}</Typography>
            <Typography variant="caption" sx={{ color: COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }}>bloqueio(s)</Typography>
          </span>
        </Tooltip>
        <Divider orientation="vertical" flexItem sx={{ my: 0.25, borderColor: COCKPIT_TELEMETRY.barDivider }} />
        <Tooltip title="Soma de subtaskCount das tarefas carregadas (contadores do payload/map_snapshot)">
          <span style={{ display: "inline-flex", alignItems: "baseline", gap: .375 }}>
            <Typography variant="caption" fontFamily="'JetBrains Mono', ui-monospace, monospace" fontSize={12} sx={{ color: COCKPIT_TELEMETRY.countersText }} data-testid="telemetry-counters-subtarefas">{totalSubtarefas}</Typography>
            <Typography variant="caption" sx={{ color: COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }}>subtarefa(s)</Typography>
          </span>
        </Tooltip>
      </Stack>

      {/* Conexão realtime — estado já mantido pelo cliente WebSocket da tela. */}
      <Box sx={{ ml: "auto", display: "flex", alignItems: "center", gap: .625 }} aria-label={`Tempo real ${connection === "open" ? "conectado" : connection === "connecting" ? "conectando" : "desconectado"}`}>
        <Box component="span" className={connection === "open" ? "dot-live" : undefined} data-testid="telemetry-realtime-dot" data-state={connection} sx={{ width: COCKPIT_LAYOUT.dot.sm, height: COCKPIT_LAYOUT.dot.sm, borderRadius: "9999px", bgcolor: connection === "open" ? "#34D399" : connection === "connecting" ? COCKPIT_TELEMETRY.motorPaused.dot : "#F87171", flexShrink: 0 }} />
        <Typography variant="caption" noWrap sx={{ color: connection === "open" ? "#6EE7B7" : COCKPIT_TELEMETRY.workersLabel, fontSize: 11 }} data-testid="telemetry-realtime-label">
          {connection === "open" ? "Tempo real conectado" : connection === "connecting" ? "Conectando…" : "Reconectando…"}
        </Typography>
      </Box>
    </Stack>
  )
}
