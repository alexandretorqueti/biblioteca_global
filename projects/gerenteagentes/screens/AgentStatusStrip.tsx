/**
 * Faixa de status dos agentes — representação visual animada dos quatro
 * papéis da operação (Analista, Desenvolvedor, Monitor e Pós Deploy) no
 * Mapa de agentes.
 *
 * Contrato (GET /gerenteagentes/motor-activity → motor-v3 /api/motor/stats):
 *   motor: { isActive, isRunning, activity: { kind, message, taskIds[] } | null }
 *   workers: Array<{ role, active, model, taskId, subtaskId, phase }> — com
 *   campos ADITIVOS opcionais lastActivityAt/budgetResumeCount/
 *   lastFailureSignature (tarefa task-p2-panel-badge), usados apenas para o
 *   badge informativo "Sem atividade há Xmin" na faixa de agentes.
 *
 * Cada agente (Analista, Desenvolvedor, Monitor) exibe o código da tarefa em
 * tratamento (#taskId) e da subtarefa (·SsubtaskId) quando ativo. A seção do
 * Motor exibe os códigos de todas as tarefas da leva de deploy (taskIds).
 */
import React, { useMemo } from "react"
import {
  AccountCircleRounded, CodeRounded, SupervisedUserCircleRounded,
  PlayArrowRounded, PauseRounded, ModelTrainingRounded, RocketLaunchRounded
} from "@mui/icons-material"
import {
  Box, Chip, Paper, Stack, Typography, useMediaQuery, useTheme
} from "@mui/material"
// Selector puro do badge F2 da tarefa task-p2-panel-badge (subtarefa 2) —
// mesma pasta screens/; nenhum cálculo novo aqui só a apresentação.
import {
  derivarBadgeSemAtividade,
  descreverAssinaturaFalha,
  montarTextoCompleto,
} from "./sem-atividade-badge"
// Raio e sombra do painel/cards vêm dos tokens do cockpit (subtarefa 2391) —
// nada de borderRadius/boxShadow soltos aqui.
import { COCKPIT_AGENT_PANEL } from "./operation-map-tokens"

/** Descrição de atividade do motor (kind + taskIds da leva). */
export interface MotorActivityInfo {
  kind: "testing" | "worktree" | "git" | "deploying" | "executing"
  message: string
  taskIds: string[]
}

export interface WorkerInfo {
  role: "analyst" | "developer" | "manager"
  active: boolean
  model?: string | null
  taskId?: string | null
  subtaskId?: number | null
  phase?: string | null
  /**
   * Campos ADITIVOS vindos de motor_agent_sessions via payload de workers
   * (WorkerActivity.ts / subtarefa 1). Opcionais: payloads antigos ou sem
   * sessão ativa não os trazem e o badge simplesmente não aparece (estado
   * normal preservado).
   */
  lastActivityAt?: number | null
  budgetResumeCount?: number | null
  lastFailureSignature?: string | null
}

/**
 * Estado do pós-deploy para o card dedicado da faixa (task-p2-1397/2491).
 *
 * Espelha ADITIVAMENTE `PostDeployActivity` do motor-v3 (`src/status/
 * WorkerActivity.ts`, subtarefa 2): os estados são derivados SEMPRE de fatos
 * persistidos no servidor (lease postdeploy_monitor + verificações pendentes)
 * e chegam pelo bloco `postDeploy` do GET /gerenteagentes/motor-activity e do
 * payload realtime `motor.activity.updated`. O frontend não mantém estado
 * local que envelheça — cada render reflete o último payload recebido.
 */
export interface PostDeployStatusInfo {
  state: "working" | "waiting_motor" | "idle"
  taskId?: string | null
  batchId?: string | null
  titulo?: string | null
}

/** Item derivado do badge informativo renderizado na faixa. */
interface BadgeSemAtividadeItem {
  role: WorkerInfo["role"]
  textoCompleto: string
  descricaoAcessibilidade: string
}

export interface AgentStatus {
  id: string
  name: string
  role: string
  icon: React.ComponentType<{ sx?: object }>
  model?: string | null
  status: "idle" | "working" | "deploying"
  taskId?: string | null
  subtaskId?: number | null
}

export interface AgentStatusStripProps {
  motorActive: boolean
  motorIsRunning?: boolean
  motorActivity?: MotorActivityInfo | null
  workers?: WorkerInfo[]
  /** Bloco aditivo pós-deploy (task-p2-1397/2491); ausente = card em repouso. */
  postDeploy?: PostDeployStatusInfo | null
}

function activityLabel(kind: MotorActivityInfo["kind"]): string {
  if (kind === "deploying") return "Realizando deploy"
  if (kind === "worktree") return "Criando worktree"
  if (kind === "git") return "Realizando operações git"
  if (kind === "testing") return "Testando trabalho do desenvolvedor"
  return "Executando tarefa"
}

/** Frase EXATA exigida no estado de espera pelo repouso do motor. */
const POS_DEPLOY_AGUARDANDO_MOTOR = "aguardando repouso do motor"

/** Dizeres do card Pós Deploy sem verificações pendentes. */
const POS_DEPLOY_SEM_TAREFAS = "sem tarefas pendentes"

/** Rótulo acessível extra por estado do card Pós Deploy (aria-label). */
function posDeployAriaLabel(info: PostDeployStatusInfo): string {
  if (info.state === "working") return `Pós Deploy — verificando tarefa ${info.taskId ?? ""}`.trim()
  if (info.state === "waiting_motor") {
    const alvo = info.taskId ? `, próxima verificação da tarefa ${info.taskId}` : ""
    return `Pós Deploy — parado com verificação pendente${alvo}; ${POS_DEPLOY_AGUARDANDO_MOTOR}`
  }
  return `Pós Deploy — em repouso; ${POS_DEPLOY_SEM_TAREFAS}`
}

function getAgentStatus(agentId: string, workers: WorkerInfo[]): AgentStatus {
  const worker = workers.find(w => w.role === agentId)
  let status: AgentStatus["status"] = "idle"
  let taskId: string | null = null
  let subtaskId: number | null = null
  const model = worker?.model ?? null

  if (worker?.active) {
    status = worker.phase?.toLowerCase().includes('deploy') ? "deploying" : "working"
    taskId = worker.taskId ?? null
    subtaskId = worker.subtaskId ?? null
  }

  return {
    id: agentId,
    name: agentId === "analyst" ? "Analista" : agentId === "developer" ? "Desenvolvedor" : "Monitor",
    role: agentId === "analyst" ? "Analista" : agentId === "developer" ? "Desenvolvedor" : "Gerente",
    icon: agentId === "analyst" ? AccountCircleRounded : agentId === "developer" ? CodeRounded : SupervisedUserCircleRounded,
    status,
    taskId,
    subtaskId,
    model
  }
}

export default function AgentStatusStrip({ motorActive, motorIsRunning = false, motorActivity = null, workers = [], postDeploy = null }: AgentStatusStripProps) {
  const theme = useTheme()
  const isXs = useMediaQuery(theme.breakpoints.down("sm"))
  const isSm = useMediaQuery(theme.breakpoints.down("md"))

  // Determinar estado do motor (ícone e texto)
  const motorState = useMemo(() => {
    if (!motorActive) {
      return { icon: PauseRounded, text: "Motor pausado", color: "text.secondary" }
    }
    if (motorActivity) {
      return {
        icon: ModelTrainingRounded,
        text: activityLabel(motorActivity.kind),
        color: "primary.main",
      }
    }
    if (motorIsRunning) {
      return { icon: PlayArrowRounded, text: "Operando", color: "success.main" }
    }
    return { icon: PlayArrowRounded, text: "Aguardando atividade", color: "text.secondary" }
  }, [motorActive, motorIsRunning, motorActivity])

  // Os três agentes: Analista e Desenvolvedor dos workers; Monitor do worker 'manager'
  const agents: AgentStatus[] = useMemo(() => {
    return [
      getAgentStatus("analyst", workers),
      getAgentStatus("developer", workers),
      getAgentStatus("manager", workers),
    ]
  }, [workers])

  // Badge F2 da tarefa task-p2-panel-badge: deriva por worker ativo (lease
  // vivo) quando last_activity_at está parado acima do limiar. Worker ausente
  // ou inativo no payload ⇒ sem badge (a execução drenou); dados insuficientes
  // (sem lastActivityAt) também não disparam — estado normal intocado.
  const badgesSemAtividade = useMemo<BadgeSemAtividadeItem[]>(() => {
    return workers.flatMap(worker => {
      if (!worker.active) return []
      const derivado = derivarBadgeSemAtividade({
        hasActiveExecutionWithLease: true,
        lastActivityAt: worker.lastActivityAt,
        budgetResumeCount: worker.budgetResumeCount,
        lastFailureSignature: worker.lastFailureSignature,
      })
      if (!derivado) return []
      const textoCompleto = montarTextoCompleto(derivado.minutosParado, derivado.retomada)
      const partesAcessibilidade = [`Execução ativa (${worker.role}) ${textoCompleto}`]
      const assinatura = descreverAssinaturaFalha(worker.lastFailureSignature)
      if (assinatura) partesAcessibilidade.push(assinatura)
      return [{ role: worker.role, textoCompleto, descricaoAcessibilidade: partesAcessibilidade.join(" · ") }]
    })
  }, [workers])

  // Os ids acompanham qualquer atividade operacional do motor, inclusive
  // operações git, testes e deploys em leva.
  const activityTaskIds = motorActivity?.taskIds ?? []
  // Deploy em leva tem faixa própria abaixo dos cards (nome COMPLETO das
  // tarefas). Nos demais kinds os chips seguem inline no motor-state-box.
  const isDeploying = motorActivity?.kind === "deploying"

  return (
    <Paper
      variant="outlined"
      data-testid="agent-status-strip"
      sx={{
        // 20px de padding interno consistente + overflow hidden: o ripple/pulso
        // verde dos agentes ativos (inset -4 + scale 2.5) fica contido na borda
        // do painel e nunca vaza para fora.
        p: 2.5,
        overflow: "hidden",
        borderRadius: `${COCKPIT_AGENT_PANEL.panelRadius}px`,
        border: "1px solid",
        borderColor: "divider",
        bgcolor: "background.paper",
        boxShadow: COCKPIT_AGENT_PANEL.panelShadow
      }}
    >
      <Stack
        // ≤900px (down("md")): os cards de agente viram COLUNA ÚNICA e o
        // estado do motor vai para a linha de baixo — antes o painel tentava
        // manter 3 cards + motor na mesma linha e estourava a largura.
        direction={isSm ? "column" : "row"}
        justifyContent="space-between"
        alignItems={isSm ? "stretch" : "center"}
        spacing={isSm ? 1 : 2}
        data-testid="agent-status-row"
        data-layout={isSm ? "column" : "row"}
        sx={{ flexWrap: "wrap", useFlexGap: true }}
      >
        {/* Agentes */}
        {agents.map((agent) => (
          <AgentStatusItem key={agent.id} agent={agent} compact={isXs || isSm} stacked={isSm} />
        ))}

        {/* Card Pós Deploy (task-p2-1397/2491): mesmo layout/padrão dos cards
            acima; o estado vem SEMPRE do payload postDeploy do motor — sem
            estado local que envelheça. Ausente (payload antigo ou erro de
            rede) degrada para idle, exibindo 'sem tarefas pendentes'. */}
        <PostDeployCard info={postDeploy ?? null} compact={isXs || isSm} stacked={isSm} />

        {/* Badge informativo "Sem atividade há Xmin (retomada n/2)" — tarefa
            task-p2-panel-badge, subtarefa 3. Render SOMENTE quando algum worker
            ativo COM lease vivo tem a última atividade persistida parada acima
            do limiar; some sozinho ao drenar a execução ou voltar atividade.
            No estado normal este bloco não existe no DOM (diff visual zero). */}
        {badgesSemAtividade.length > 0 && (
          <Box data-testid="badge-sem-atividade" sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
            {badgesSemAtividade.map(badge => (
              <Chip
                key={`sem-atividade-${badge.role}`}
                size="small"
                color="warning"
                variant="outlined"
                label={badge.textoCompleto}
                title={badge.descricaoAcessibilidade}
                aria-label={badge.descricaoAcessibilidade}
                data-testid={`badge-sem-atividade-${badge.role}`}
              />
            ))}
          </Box>
        )}

        {/* Estado do motor */}
        <Box
          data-testid="motor-state-box"
          sx={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 0.75,
            px: 1.5,
            py: 0.5,
            width: isSm ? "100%" : undefined,
            borderRadius: 1,
            bgcolor: motorActive ? "action.hover" : "action.disabledBackground",
            border: "1px solid",
            borderColor: motorActive ? "divider" : "transparent"
          }}
        >
          <motorState.icon sx={{ fontSize: 18, color: motorState.color }} />
          <Typography variant="caption" fontWeight={700} sx={{ color: motorState.color, whiteSpace: "nowrap" }}>
            {motorState.text}
          </Typography>
          {/* Em deploying os ids (nome completo do slug) vão para a faixa de
              deploy abaixo dos cards — sem duplicar chip aqui. */}
          {!isDeploying && activityTaskIds.map((id) => (
            <Chip
              key={`motor-${id}`}
              size="small"
              label={`#${id}`}
              variant="outlined"
              sx={{ ml: 0.25 }}
              data-testid={`motor-${motorActivity?.kind ?? "activity"}-task-${id}`}
            />
          ))}
          {motorActivity && !isDeploying && (
            <Typography
              variant="caption"
              data-testid="motor-activity-message"
              sx={{ width: "100%", color: "text.secondary" }}
            >
              {motorActivity.message}
            </Typography>
          )}
        </Box>
      </Stack>

      {/* Faixa de deploy (abaixo dos cards): nome COMPLETO da(s) tarefa(s) em
          deploy — slug monoespaçado, sem truncamento — + descrição legível. */}
      {isDeploying && activityTaskIds.length > 0 && (
        <Box
          data-testid="agent-deploy-banner"
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 1,
            flexWrap: "wrap",
            useFlexGap: true,
            mt: 1.5,
            pt: 1.5,
            borderTop: "1px solid",
            borderColor: "divider"
          }}
        >
          <Typography
            variant="caption"
            fontWeight={700}
            color="primary.main"
            sx={{ whiteSpace: "nowrap" }}
          >
            ↻ Realizando deploy
          </Typography>
          {activityTaskIds.map((id) => (
            <Box
              component="span"
              key={`motor-deploy-${id}`}
              data-testid={`motor-deploy-task-${id}`}
              title={`#${id}`}
              sx={{
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: "0.8rem",
                color: "text.primary",
                bgcolor: "action.hover",
                border: "1px solid",
                borderColor: "divider",
                borderRadius: 999,
                px: 1,
                py: 0.25,
                // Nome completo, sem ellipsis: pode quebrar linha se preciso.
                whiteSpace: "normal",
                overflowWrap: "anywhere",
                wordBreak: "break-word"
              }}
            >
              #{id}
            </Box>
          ))}
          <Typography
            variant="caption"
            color="text.secondary"
            data-testid="agent-deploy-description"
          >
            Fazendo deploy das tarefas {activityTaskIds.join(", ")}
          </Typography>
        </Box>
      )}
    </Paper>
  )
}

/**
 * Card dedicado do Pós Deploy na faixa de status (task-p2-1397/2491).
 *
 * Mesmo layout/padrão dos cards de agente (`COCKPIT_AGENT_PANEL`), com três
 * estados visuais derivados EXCLUSIVAMENTE do bloco `postDeploy` do payload
 * do motor (polling `/motor-activity` e realtime `motor.activity.updated`):
 *   - working: mostra a tarefa corrente em verificação (estado normal);
 *   - idle: sem verificações pendentes → 'sem tarefas pendentes' (normal);
 *   - waiting_motor: motor trabalhando + verificação pendente → COR CHAMATIVA
 *     mostrando a próxima tarefa + a frase exata 'aguardando repouso do motor'.
 */
/** Estados visuais renderizados pelo card Pós Deploy. */
type PosDeployVisualStateLike = "idle" | "working" | "waiting_motor"

export function PostDeployCard({ info, compact, stacked = false }: {
  info: PostDeployStatusInfo | null
  compact: boolean
  stacked?: boolean
}) {
  const theme = useTheme()
  const isXs = useMediaQuery(theme.breakpoints.down("sm"))

  // Payload ausente ou estado desconhecido degrada para o vazio normal —
  // nenhuma suposição local sobre o que o pós-deploy está fazendo.
  const state: PosDeployVisualStateLike = info?.state === "working" || info?.state === "waiting_motor"
    ? info!.state
    : "idle"
  const taskCode = state !== "idle" && info?.taskId ? `#${info.taskId}` : null
  const waiting = state === "waiting_motor"
  const working = state === "working"
  const ativo = working || waiting

  return (
    <Box
      data-testid="agent-status-postdeploy"
      data-state={state}
      sx={{
        display: "flex",
        alignItems: "center",
        gap: compact ? 0.75 : 1,
        px: compact ? 1 : 1.25,
        py: 0.5,
        width: stacked ? "100%" : undefined,
        borderRadius: `${COCKPIT_AGENT_PANEL.cardRadius}px`,
        minWidth: 0,
        maxWidth: "100%",
        border: "1px solid",
        borderColor: waiting ? COCKPIT_AGENT_PANEL.postDeployWaiting.border : "divider",
        bgcolor: waiting ? COCKPIT_AGENT_PANEL.postDeployWaiting.background : (ativo ? "action.hover" : "background.default"),
        transition: "all 0.2s ease"
      }}
      aria-label={`Pós Deploy — ${posDeployAriaLabel(info ?? { state: "idle" })}`}
    >
      {/* Ícone do pós-deploy com animação quando há atividade */}
      <Box
        sx={{
          position: "relative",
          width: 32,
          height: 32,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          borderRadius: "50%",
          bgcolor: ativo
            ? (waiting ? COCKPIT_AGENT_PANEL.postDeployWaiting.dot : "success.main")
            : "action.disabledBackground",
          color: ativo && !waiting ? "white" : (waiting ? theme.palette.getContrastText(COCKPIT_AGENT_PANEL.postDeployWaiting.dot) : "text.disabled")
        }}
      >
        <RocketLaunchRounded sx={{ fontSize: isXs ? 16 : 20 }} />
        {working && (
          <Box
            sx={{
              position: "absolute",
              inset: -4,
              borderRadius: "50%",
              border: `2px solid ${theme.palette.success.main}`,
              opacity: 0.4,
              animation: "ripple 2s cubic-bezier(0.25, 0.46, 0.45, 0.94) infinite"
            }}
          />
        )}
      </Box>

      {/* Texto do card */}
      <Stack direction="column" spacing={0.25} sx={{ minWidth: 0, flex: 1 }}>
        <Typography
          variant="caption"
          fontWeight={700}
          data-testid="postdeploy-name"
          sx={{
            lineHeight: 1.2,
            color: waiting ? COCKPIT_AGENT_PANEL.postDeployWaiting.color : "text.primary",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis"
          }}
        >
          Pós Deploy
        </Typography>
        {(waiting || working) && taskCode && (
          <Typography
            variant="caption"
            data-testid={`agent-task-code-postdeploy`}
            title={taskCode}
            sx={{
              fontSize: 10,
              lineHeight: 1.1,
              color: waiting ? COCKPIT_AGENT_PANEL.postDeployWaiting.color : "primary.main",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              fontWeight: 600,
              display: "block",
              minWidth: 0,
              maxWidth: compact ? 120 : 180
            }}
          >
            {taskCode}
          </Typography>
        )}
        {/* Frase EXATA do estado de espera (critério de aceite). */}
        {waiting && (
          <Typography
            variant="caption"
            data-testid="postdeploy-waiting-message"
            sx={{
              fontSize: 10,
              lineHeight: 1.1,
              fontWeight: 700,
              color: COCKPIT_AGENT_PANEL.postDeployWaiting.color,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis"
            }}
          >
            {POS_DEPLOY_AGUARDANDO_MOTOR}
          </Typography>
        )}
        {!ativo && (
          <Typography
            variant="caption"
            data-testid="postdeploy-idle-message"
            sx={{ fontSize: 10, lineHeight: 1.1, color: "text.disabled" }}
          >
            {POS_DEPLOY_SEM_TAREFAS}
          </Typography>
        )}
      </Stack>

      {/* Indicador de atividade — âmbar forte no estado de espera */}
      <Box
        sx={{
          width: 8,
          height: 8,
          borderRadius: "50%",
          bgcolor: waiting ? COCKPIT_AGENT_PANEL.postDeployWaiting.dot : (working ? "success.main" : "text.disabled"),
          flexShrink: 0
        }}
        aria-hidden="true"
      />
    </Box>
  )
}

interface AgentStatusItemProps {
  agent: AgentStatus
  compact: boolean
  /** ≤900px: card em coluna única (largura total do painel). */
  stacked?: boolean
}

function AgentStatusItem({ agent, compact, stacked = false }: AgentStatusItemProps) {
  const theme = useTheme()
  const isXs = useMediaQuery(theme.breakpoints.down("sm"))

  const isWorking = agent.status === "working" || agent.status === "deploying"
  const statusColor = isWorking ? "success.main" : "text.disabled"
  const taskCode = agent.taskId ? `#${agent.taskId}${agent.subtaskId != null ? ` · S${agent.subtaskId}` : ""}` : null

  return (
    <Box
      data-testid={`agent-status-${agent.id}`}
      sx={{
        display: "flex",
        alignItems: "center",
        gap: compact ? 0.75 : 1,
        px: compact ? 1 : 1.25,
        py: 0.5,
        // Coluna única em ≤900px: o card ocupa a linha inteira do painel.
        width: stacked ? "100%" : undefined,
        borderRadius: `${COCKPIT_AGENT_PANEL.cardRadius}px`,
        // minWidth: 0 no flex permite o truncamento por ellipsis do nome da
        // tarefa (slug longo) sem estourar o alinhamento horizontal do painel.
        minWidth: 0,
        maxWidth: "100%",
        border: "1px solid",
        borderColor: "divider",
        bgcolor: isWorking ? "action.hover" : "background.default",
        transition: "all 0.2s ease"
      }}
      aria-label={`${agent.name} — ${agent.role}`}
    >
      {/* Ícone do agente com animação quando ativo */}
      <Box
        sx={{
          position: "relative",
          width: 32,
          height: 32,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          borderRadius: "50%",
          bgcolor: isWorking ? "success.main" : "action.disabledBackground",
          color: isWorking ? "white" : "text.disabled"
        }}
      >
        <agent.icon sx={{ fontSize: isXs ? 16 : 20 }} />
        {isWorking && (
          <Box
            sx={{
              position: "absolute",
              inset: -4,
              borderRadius: "50%",
              border: `2px solid ${theme.palette.success.main}`,
              opacity: 0.4,
              animation: "ripple 2s cubic-bezier(0.25, 0.46, 0.45, 0.94) infinite"
            }}
          />
        )}
      </Box>

      {/* Texto do agente */}
      <Stack direction="column" spacing={0.25} sx={{ minWidth: 0, flex: 1 }}>
        <Typography
          variant="caption"
          fontWeight={700}
          sx={{
            lineHeight: 1.2,
            color: "text.primary",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis"
          }}
        >
          {agent.name}
        </Typography>
        {isWorking && taskCode && (
          <Typography
            variant="caption"
            data-testid={`agent-task-code-${agent.id}`}
            title={taskCode}
            sx={{
              fontSize: 10,
              lineHeight: 1.1,
              color: "primary.main",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              fontWeight: 600,
              display: "block",
              minWidth: 0,
              maxWidth: compact ? 120 : 180
            }}
          >
            {taskCode}
          </Typography>
        )}
        {isWorking && agent.model && (
          <Typography
            variant="caption"
            data-testid={`agent-model-${agent.id}`}
            title={agent.model}
            sx={{
              fontSize: 10,
              lineHeight: 1.1,
              color: "text.secondary",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis"
            }}
          >
            {agent.model}
          </Typography>
        )}
        {!isWorking && agent.model && (
          <Typography
            variant="caption"
            title={agent.model}
            sx={{
              fontSize: 10,
              lineHeight: 1.1,
              color: "text.secondary",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis"
            }}
          >
            {agent.model}
          </Typography>
        )}
        {!agent.model && !isWorking && (
          <Typography variant="caption" sx={{ fontSize: 10, color: "text.disabled" }}>
            Inativo
          </Typography>
        )}
      </Stack>

      {/* Indicador de atividade */}
      <Box
        sx={{
          width: 8,
          height: 8,
          borderRadius: "50%",
          bgcolor: statusColor,
          flexShrink: 0
        }}
        aria-hidden="true"
      />
    </Box>
  )
}

// Keyframes para animação de pulse/ripple
const KEYFRAMES_CSS = `
@keyframes ripple {
  0% {
    transform: scale(1);
    opacity: 0.6;
  }
  /* Opção (b) da especificação: expansão máxima do pulso reduzida de
     scale(2.5) para scale(2), equivalente à sugestão "spread 8px→5–6px" do
     pedido original (~-40% na extensão radial além da base; raio visual vai de
     ~50px para ~40px a partir do centro do dot com inset -4). A opacidade faz
     fade linear até zero exatamente no frame final, então o excedente residual
     sobre a borda superior fica na cauda já quase invisível da curva — o halo
     o halo deixa de ultrapassar a borda superior conforme reportado. Dot central intacto,
     animação contínua e suave preservadas; nada muda em nomes/testids/lógica.
     Tarefa task-p2-1375 / subtarefa 3 (halo verde dos agentes Analista/Monitor). */
  100% {
    transform: scale(2);
    opacity: 0;
  }
}
`

let keyframesInjected = false
function ensureKeyframes() {
  if (keyframesInjected || typeof document === "undefined") return
  const style = document.createElement("style")
  style.setAttribute("data-testid", "agent-status-strip-keyframes")
  style.textContent = KEYFRAMES_CSS
  document.head.appendChild(style)
  keyframesInjected = true
}

if (typeof document !== "undefined") {
  ensureKeyframes()
}
