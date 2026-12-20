/**
 * HelpDeskWidget — botão flutuante + chat estilo MSN para suporte ao sistema.
 *
 * Fluxo:
 *   1. Usuário clica no robô → abre painel de chat (320×480).
 *   2. Ao abrir, tenta criar/retomar sessão HelpDesk via driver injetado.
 *   3. Mensagens fluem pelo backend (bridge BFF com fallback em cadeia de agentes).
 *   4. Se a bridge retornar offline: exibe "Suporte indisponível no momento — tente novamente mais tarde".
 *
 * O robô é arrastável: a posição {right, bottom} pode ser movida pelo mouse/touch
 * e é persistida em localStorage (sobrevive a recargas). O painel de chat abre
 * ancorado junto ao robô, no quadrante em que ele estiver.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import type { DragEvent as ReactDragEvent, FormEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react"
import { Box, IconButton, Paper, Stack, TextField, Typography, CircularProgress, Alert, Avatar } from "@mui/material"
import CloseIcon from "@mui/icons-material/Close"
import SendIcon from "@mui/icons-material/Send"
import type { HelpDeskDriver } from "@biblioteca-global/api-client"
import type { RealtimeServerMessage } from "@biblioteca-global/shared"

/** SVG inline do robô animado — sem dependência de asset pipeline. */
const ROBOT_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <style>
    .antena-pulse { animation: antenaPulse 1.5s ease-in-out infinite; }
    .olho-esq { animation: piscarEsq 3s ease-in-out infinite; }
    .olho-dir { animation: piscarDir 3s ease-in-out infinite; }
    @keyframes antenaPulse {
      0%, 100% { opacity: 1; r: 4; }
      50% { opacity: 0.4; r: 2.5; }
    }
    @keyframes piscarEsq {
      0%, 42%, 48%, 100% { opacity: 1; }
      45% { opacity: 0; }
    }
    @keyframes piscarDir {
      0%, 43%, 49%, 100% { opacity: 1; }
      46% { opacity: 0; }
    }
  </style>
  <line x1="32" y1="8" x2="32" y2="16" stroke="#5a67d8" stroke-width="2.5" stroke-linecap="round"/>
  <circle class="antena-pulse" cx="32" cy="6" r="4" fill="#9f7aea"/>
  <rect x="14" y="16" width="36" height="28" rx="6" fill="#4c51bf" stroke="#2d3748" stroke-width="1.5"/>
  <circle class="olho-esq" cx="26" cy="29" r="4" fill="#fff"/>
  <circle cx="26" cy="29" r="2" fill="#2d3748"/>
  <circle class="olho-dir" cx="42" cy="29" r="4" fill="#fff"/>
  <circle cx="42" cy="29" r="2" fill="#2d3748"/>
  <rect x="24" y="36" width="16" height="4" rx="2" fill="#e2e8f0"/>
  <rect x="18" y="46" width="28" height="14" rx="4" fill="#4c51bf" stroke="#2d3748" stroke-width="1.5"/>
  <circle cx="32" cy="53" r="3" fill="#9f7aea"/>
  <rect x="6" y="48" width="10" height="6" rx="3" fill="#718096"/>
  <rect x="48" y="48" width="10" height="6" rx="3" fill="#718096"/>
  <text x="52" y="18" font-size="10" fill="#f6ad55" font-weight="bold">?</text>
</svg>`;

export interface HelpDeskWidgetProps {
  /** Cliente HelpDesk injetado pelo provedor (apps/web monta o driver com http + credenciais). */
  client: HelpDeskDriver
  children?: ReactNode
}

// ── Estados do chat ────────────────────────────────────────────────────

type ChatState = "conectando" | "online" | "offline"

/** Bolha de mensagem na UI (lado cliente). */
interface UIMessage {
  id: string
  role: "user" | "agent"
  text: string
  createdAt: string
}

type HelpDeskMessagePayload = { id: number; role: "agent" | "user" | "system"; text: string; createdAt: string }
/**
 * Payload de `helpdesk.processing.changed`. O campo `motivo` é ADITIVO
 * (R2 — tarefa helpdesk-classe-agente-invalido-1): payloads antigos sem o
 * campo continuam válidos e são tratados como indisponibilidade genérica.
 */
type HelpDeskProcessingPayload = { processing: boolean; responded: boolean; motivo?: string }
/** Payload do evento novo `helpdesk.atendimento_indisponivel` (ADITIVO, R2). */
type HelpDeskAtendimentoIndisponivelPayload = {
  sessaoId: number
  projetoId: number
  timestamp: string
  motivo?: string
}

const POLL_INTERVAL_MS = 1_000
const POLL_RETRY_INTERVAL_MS = 3_000

// ── Posição persistente do robô (arrastável) ─────────────────────────

/** Chave de localStorage da posição do robô (exportável para personalização/testes). */
export const HELPDESK_POSICAO_STORAGE_KEY = "bibliotecaglobal:helpdesk:posicao"

/** Offset padrão (px) do canto inferior direito — coincide com o valor histórico hardcoded. */
const BOTAO_OFFSET_PADRAO = 24
const BOTAO_ALTURA = 64
/** Margem mínima que o robô mantém visível dentro do viewport. */
const BOTAO_MARGEM_MINIMA = 8
/** Distância mínima (px) para distinguir arrasto de clique. */
const LIMIAR_ARRASTO_PX = 5

/** Dimensões fixas do painel de chat — ancorado junto ao robô. */
const CHAT_LARGURA = 320
const CHAT_ALTURA = 480
const CHAT_MARGEM = 16
/** Espaço entre o topo do robô e o painel quando o chat abre ACIMA dele. */
const CHAT_GAP_ACIMA = 8
/** Espaço entre a base do robô e o painel quando o chat abre ABAIXO dele. */

interface PosicaoBotao {
  right: number
  bottom: number
}

function posicaoPadrao(): PosicaoBotao {
  return { right: BOTAO_OFFSET_PADRAO, bottom: BOTAO_OFFSET_PADRAO }
}

/** Garante que {right, bottom} mantenham o robô inteiro dentro do viewport (com margem mínima). */
function clampPosicaoBotao(pos: PosicaoBotao, largura: number, altura: number): PosicaoBotao {
  const margemMaxima = Math.max(BOTAO_MARGEM_MINIMA, largura - BOTAO_MARGEM_MINIMA - 1)
  const margemMaximaY = Math.max(BOTAO_MARGEM_MINIMA, altura - BOTAO_MARGEM_MINIMA - 1)
  const right = Math.min(Math.max(pos.right, BOTAO_MARGEM_MINIMA), margemMaxima)
  const bottom = Math.min(Math.max(pos.bottom, BOTAO_MARGEM_MINIMA), margemMaximaY)
  if (!Number.isFinite(right) || !Number.isFinite(bottom)) return posicaoPadrao()
  return { right, bottom }
}

/** Posição inicial: lazy do localStorage (JSON validado + clamp ao viewport); fallback = padrão. */
function posicaoInicial(): PosicaoBotao {
  try {
    const bruto = globalThis.localStorage?.getItem(HELPDESK_POSICAO_STORAGE_KEY)
    if (!bruto) return posicaoPadrao()
    const dado: unknown = JSON.parse(bruto)
    if (typeof dado !== "object" || dado === null) return posicaoPadrao()
    const registro = dado as Record<string, unknown>
    const { right, bottom } = registro
    if (typeof right !== "number" || typeof bottom !== "number") return posicaoPadrao()
    if (!Number.isFinite(right) || !Number.isFinite(bottom)) return posicaoPadrao()
    return clampPosicaoBotao(
      { right, bottom },
      globalThis.innerWidth || 0,
      globalThis.innerHeight || 0,
    )
  } catch {
    // localStorage indisponível (SSR, modo privado) — usa o padrão.
    return posicaoPadrao()
  }
}

/** Persiste a posição ao final do arrasto; silencioso se localStorage não estiver disponível. */
function salvarPosicao(pos: PosicaoBotao): void {
  try {
    globalThis.localStorage?.setItem(HELPDESK_POSICAO_STORAGE_KEY, JSON.stringify(pos))
  } catch {
    // Sem persistência disponível — o arrasto continua funcionando na sessão.
  }
}

/** Estilo do painel de chat ancorado ao robô no quadrante atual (clampado ao viewport). */
function estiloChatPainel(pos: PosicaoBotao): {
  bottom: number
  right: number
  width: number
  height: number
} {
  const viewportLargura = globalThis.innerWidth || 0
  const viewportAltura = globalThis.innerHeight || 0
  const largura = Math.min(CHAT_LARGURA, Math.max(0, viewportLargura - CHAT_MARGEM * 2))
  const altura = Math.min(CHAT_ALTURA, Math.max(0, viewportAltura - CHAT_MARGEM * 2))
  const robotTop = pos.bottom + BOTAO_ALTURA
  // Quadrante vertical: acima do robô quando há espaço entre o topo do robô e
  // a borda superior; caso contrário (robô no topo), abaixo — com clamp.
  const cabeAcima = CHAT_GAP_ACIMA + altura <= robotTop
  const bottom = cabeAcima
    ? robotTop + CHAT_GAP_ACIMA
    : Math.min(CHAT_MARGEM, Math.max(0, viewportAltura - altura))
  // Quadrante horizontal: alinhado à borda direita do robô, estendendo-se para
  // a esquerda; clampado para caber no viewport.
  const right = Math.min(
    Math.max(pos.right - largura, CHAT_MARGEM),
    Math.max(CHAT_MARGEM, viewportLargura - CHAT_MARGEM - largura),
  )
  return { bottom, right, width: largura, height: altura }
}

export default function HelpDeskWidget({
  client,
}: HelpDeskWidgetProps) {
  const [open, setOpen] = useState(false)
  const [chatState, setChatState] = useState<ChatState>("conectando")
  const [messages, setMessages] = useState<UIMessage[]>([])
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const [waitingForAgent, setWaitingForAgent] = useState(false)
  const [offlineMessage, setOfflineMessage] = useState<string | null>(null)
  const [agentName, setAgentName] = useState<string>("")
  const chatBottomRef = useRef<HTMLDivElement>(null)
  const realtimeRef = useRef<{ close(): void } | null>(null)
  const replayReconciledRef = useRef(false)
  const sessionIdRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const pollingRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; generation: number; inFlight: boolean; controller: AbortController | null }>({
    timer: null,
    generation: 0,
    inFlight: false,
    controller: null,
  })

  // ---- posição arrastável do robô (persistida em localStorage) ----

  const [posicao, setPosicao] = useState<PosicaoBotao>(posicaoInicial)
  const [arrastando, setArrastando] = useState(false)
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; posicaoInicial: PosicaoBotao; moved: boolean } | null>(null)
  // Marca arrasto concluído: o click que segue o pointerup do browser NÃO deve abrir o chat.
  // Consomida (resetada) no handleToggle e no início de cada novo gesture.
  const arrastoConcluidoRef = useRef(false)

  // Re-clampa quando a janela muda de tamanho (robô e painel sempre visíveis).
  useEffect(() => {
    const aoRedimensionar = () => {
      setPosicao((atual) => clampPosicaoBotao(atual, window.innerWidth, window.innerHeight))
    }
    window.addEventListener("resize", aoRedimensionar)
    return () => window.removeEventListener("resize", aoRedimensionar)
  }, [])

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    arrastoConcluidoRef.current = false
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      posicaoInicial: posicao,
      moved: false,
    }
  }, [posicao])

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) <= LIMIAR_ARRASTO_PX) return
    drag.moved = true
    setArrastando(true)
    setPosicao(
      clampPosicaoBotao(
        { right: drag.posicaoInicial.right - dx, bottom: drag.posicaoInicial.bottom - dy },
        window.innerWidth,
        window.innerHeight,
      ),
    )
  }, [])

  const finalizarArrasto = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    if (drag.moved) {
      // O click subsequente (browser real) não pode abrir o chat.
      arrastoConcluidoRef.current = true
      // Persiste somente ao final de um arrasto real — clique simples não grava.
      setPosicao((atual) => {
        salvarPosicao(atual)
        return atual
      })
    }
    setArrastando(false)
  }, [])

  const cancelarArrasto = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setArrastando(false)
  }, [])

  const stopPolling = useCallback(() => {
    const polling = pollingRef.current
    polling.generation += 1
    polling.inFlight = false
    polling.controller?.abort()
    polling.controller = null
    if (polling.timer !== null) clearTimeout(polling.timer)
    polling.timer = null
  }, [])

  const applyHistory = useCallback((history: Awaited<ReturnType<HelpDeskDriver["obterHistorico"]>>) => {
    const persisted = history.mensagens.map((item) => ({
      id: `server-${item.id}`,
      role: item.role === "user" ? "user" as const : "agent" as const,
      text: item.text,
      createdAt: item.createdAt,
    }))
    setMessages((previous) => {
      // O histórico é a fonte autoritativa. A remoção dos locais também
      // reconcilia a mensagem otimista com o ID persistido, sem duplicá-la.
      const persistedTexts = new Set(persisted.filter((item) => item.role === "user").map((item) => item.text))
      const locals = previous.filter((item) => item.id.startsWith("local-") && !persistedTexts.has(item.text))
      return [...persisted, ...locals]
    })
  }, [])

  const reconcileResponse = useCallback(async (sessaoId: number, generation: number) => {
    try {
      const history = await client.obterHistorico(sessaoId)
      if (!mountedRef.current || pollingRef.current.generation !== generation) return
      applyHistory(history)
      setWaitingForAgent(false)
      setSending(false)
      stopPolling()
    } catch {
      // O polling seguinte tentará novamente; a resposta realtime continua
      // sendo o caminho primário e não deve ser apagada por uma falha REST.
    }
  }, [applyHistory, client, stopPolling])

  const pollStatus = useCallback(async (sessaoId: number, generation: number): Promise<void> => {
    const polling = pollingRef.current
    if (!mountedRef.current || polling.generation !== generation || polling.inFlight) return
    polling.inFlight = true
    const controller = new AbortController()
    polling.controller = controller
    let delay = POLL_INTERVAL_MS
    try {
      const status = await client.consultarStatus(sessaoId, controller.signal)
      if (!mountedRef.current || polling.generation !== generation) return
      if (status.sessionInvalid) {
        setWaitingForAgent(false)
        setSending(false)
        stopPolling()
        return
      }
      if (status.responded) {
        await reconcileResponse(sessaoId, generation)
        return
      }
    } catch {
      // Indisponibilidade temporária não encerra a espera; reagenda a consulta.
      delay = POLL_RETRY_INTERVAL_MS
    } finally {
      polling.inFlight = false
      if (polling.controller === controller) polling.controller = null
    }
    if (mountedRef.current && pollingRef.current.generation === generation && pollingRef.current.timer === null) {
      pollingRef.current.timer = setTimeout(() => {
        pollingRef.current.timer = null
        void pollStatus(sessaoId, generation)
      }, delay)
    }
  }, [client, reconcileResponse, stopPolling])

  const startPolling = useCallback((sessaoId: number) => {
    const polling = pollingRef.current
    if (polling.inFlight || polling.timer !== null) return
    const generation = polling.generation
    void pollStatus(sessaoId, generation)
  }, [pollStatus])

  // Auto-scroll para a última mensagem
  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages])

  // ---- inicialização da sessão (lazy, só ao abrir) ----

  const initSession = useCallback(async () => {
    setChatState("conectando")
    stopPolling()
    sessionIdRef.current = null
    replayReconciledRef.current = false
    realtimeRef.current?.close()
    realtimeRef.current = null

    try {
      const sessao = await client.obterSessao()
      if (!sessao) {
        throw new Error("Sessão HelpDesk indisponível")
      } else {
        // Carrega histórico da sessão existente.
        const history = await client.obterHistorico(sessao.sessaoId)
        setAgentName(sessao.agenteId)
        sessionIdRef.current = sessao.sessaoId
        applyHistory(history)
        const onRealtimeMessage = (message: RealtimeServerMessage): void => {
          if (message.type === "helpdesk_snapshot") {
            setMessages(message.snapshot.mensagens.map((item) => ({
              id: `server-${item.id}`,
              role: item.role === "user" ? "user" : "agent",
              text: item.text,
              createdAt: item.createdAt,
            })))
            return
          }
          if (message.type === "helpdesk_replay_unavailable") {
            if (replayReconciledRef.current) return
            replayReconciledRef.current = true
            void client.obterHistorico(sessao.sessaoId).then((reconciled) => {
              setMessages(reconciled.mensagens.map((item) => ({
                id: `server-${item.id}`,
                role: item.role === "user" ? "user" : "agent",
                text: item.text,
                createdAt: item.createdAt,
              })))
            }).catch(() => undefined)
            return
          }
          if (message.type !== "event") return
          // R2 (feedback de indisponibilidade): sinal explícito quando a cadeia
          // inteira de modelos falhou (ex.: 500 do console BFF — incidente 6241).
          // Sai do estado pendurado («Aguardando a resposta…») para o banner de
          // indisponibilidade. Consumidor antigo que não conheça este tipo cai no
          // default do discriminatedUnion e ignora com segurança.
          if ((message.event as { type?: unknown }).type === "helpdesk.atendimento_indisponivel") {
            const payload = message.event.payload as unknown as HelpDeskAtendimentoIndisponivelPayload
            setWaitingForAgent(false)
            setSending(false)
            stopPolling()
            setOfflineMessage(payload.motivo ? `Suporte indisponível no momento (${payload.motivo})` : "Suporte indisponível no momento — tente novamente mais tarde")
            return
          }
          if (message.event.type === "helpdesk.message.created") {
            const item = message.event.payload as unknown as HelpDeskMessagePayload
            setMessages((previous) => previous.some((entry) => entry.id === `server-${item.id}`)
              ? previous
              : [...previous.filter((entry) => !(item.role === "user" && entry.id.startsWith("local-") && entry.text === item.text)), {
                id: `server-${item.id}`,
                role: item.role === "user" ? "user" : "agent",
                text: item.text,
                createdAt: item.createdAt,
              }])
          } else if (message.event.type === "helpdesk.processing.changed") {
            const state = message.event.payload as unknown as HelpDeskProcessingPayload
            if (state.responded) {
              void reconcileResponse(sessao.sessaoId, pollingRef.current.generation)
            } else {
              setWaitingForAgent(state.processing)
              if (!state.processing) setSending(false)
            }
          }
        }
        realtimeRef.current = client.assinarRealtime?.({
          sessaoId: sessao.sessaoId,
          onMessage: onRealtimeMessage,
          onStatusChange: (status) => {
            if (status === "closed" && chatState !== "offline") {
              // Preserva mensagem existente (ex.: indisponibilidade permanente) —
              // o aviso de queda só entra quando não há nada exibido.
              setOfflineMessage((atual) => atual ?? "A conexão realtime foi interrompida; tentando reconectar…")
            } else if (status === "open") {
              // Reconexão concluída: limpa o aviso transitório de interrupção.
              // Estados permanentes de indisponibilidade e 'sending' preservam
              // sua semântica — a limpeza só remove o aviso de queda do socket.
              setOfflineMessage((atual) => (
                atual === "A conexão realtime foi interrompida; tentando reconectar…" ? null : atual
              ))
            }
          },
        }) ?? null
      }
      setChatState("online")
    } catch {
      setChatState("offline")
      setOfflineMessage("Suporte indisponível no momento — tente novamente mais tarde")
    }
  }, [applyHistory, client, reconcileResponse, stopPolling])

  useEffect(() => {
    if (waitingForAgent && sessionIdRef.current !== null) startPolling(sessionIdRef.current)
    if (!waitingForAgent) stopPolling()
  }, [startPolling, stopPolling, waitingForAgent])

  useEffect(() => () => {
    mountedRef.current = false
    stopPolling()
    realtimeRef.current?.close()
    realtimeRef.current = null
    sessionIdRef.current = null
  }, [client])

  // ---- ao abrir o painel, inicializa a sessão ----

  const handleToggle = useCallback(() => {
    // Após um arrasto real, o click subsequente NÃO deve abrir/fechar o chat.
    // A guarda é consumida uma única vez: o próximo clique simples abre normalmente.
    if (arrastoConcluidoRef.current) {
      arrastoConcluidoRef.current = false
      return
    }
    if (!open) {
      initSession()
    } else {
      stopPolling()
      realtimeRef.current?.close()
      realtimeRef.current = null
      sessionIdRef.current = null
      setWaitingForAgent(false)
      setSending(false)
    }
    setOpen((v) => !v)
  }, [open, initSession, stopPolling])

  // ---- envio de mensagem ----

  const send = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault()
      const text = draft.trim()
      if (!text || sending || waitingForAgent || chatState !== "online") return

      const optimistic: UIMessage = {
        id: `local-${Date.now()}`,
        role: "user",
        text,
        createdAt: new Date().toISOString(),
      }
      setMessages((prev) => [...prev, optimistic])
      setDraft("")
      setSending(true)
      setWaitingForAgent(false)
      setOfflineMessage(null)

      const sessaoId = client.sessaoId
      if (!sessaoId) {
        setSending(false)
        return
      }

      const result = await client.enviarMensagem({ sessaoId, text })

      if (!result.ok) {
        // Offline permanente: marca o estado e exibe mensagem.
        if (result.reason === "offline" || result.retryable === false) {
          setChatState("offline")
          setOfflineMessage("Suporte indisponível no momento — tente novamente mais tarde")
        } else {
          setOfflineMessage("Falha ao enviar a mensagem.")
        }
      } else {
        setWaitingForAgent(result.processing === true)
        setOfflineMessage(null)
      }

      setSending(false)
    },
    [draft, sending, waitingForAgent, chatState, client],
  )

  // ---- renderização do widget flutuante (botão) ----

  const floatingBtn = (
    <Box
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finalizarArrasto}
      onPointerCancel={cancelarArrasto}
      sx={{
        position: "fixed",
        right: posicao.right,
        bottom: posicao.bottom,
        zIndex: 1400,
        cursor: arrastando ? "grabbing" : "grab",
        transition: arrastando ? "none" : "transform 0.2s",
        filter: open ? "brightness(0.8)" : "none",
        touchAction: "none",
        userSelect: arrastando ? "none" : undefined,
        "&:hover": arrastando ? undefined : { transform: "scale(1.15)" },
      }}
      onClick={handleToggle}
      role="button"
      aria-label="Abrir HelpDesk"
    >
      <Box
        component="img"
        src={`data:image/svg+xml,${encodeURIComponent(ROBOT_SVG)}`}
        width={64}
        height={64}
        alt=""
        draggable={false}
        onDragStart={(event: ReactDragEvent<HTMLImageElement>) => event.preventDefault()}
        sx={{ display: "block", userSelect: "none" }}
      />
    </Box>
  )

  // ---- renderização do chat MSN-style ----

  if (!open) return floatingBtn

  function formatTime(value?: string): string {
    if (!value) return ""
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
  }

  const chatPainel = (
    <Box
      sx={{
        position: "fixed",
        ...estiloChatPainel(posicao),
        zIndex: 1500,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <Paper
        elevation={8}
        sx={{
          display: "flex",
          flexDirection: "column",
          height: "100%",
          overflow: "hidden",
          border: 1,
          borderColor: "divider",
        }}
        data-testid="helpdesk-chat"
      >
        {/* Header estilo MSN */}
        <Stack
          direction="row"
          alignItems="center"
          spacing={1.5}
          sx={{ p: 1.5, borderBottom: 1, borderColor: "divider", bgcolor: "background.paper" }}
        >
          <Avatar sx={{ width: 36, height: 36, bgcolor: "#9f7aea" }}>🤖</Avatar>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="subtitle2" fontWeight={600}>HelpDesk</Typography>
            <Typography variant="caption" color="text.secondary">
              {chatState === "conectando" && "Conectando..."}
              {chatState === "online" && `Agente: ${agentName}`}
              {chatState === "offline" && "Offline"}
            </Typography>
          </Box>
          <IconButton size="small" onClick={() => setOpen(false)} aria-label="Fechar chat">
            <CloseIcon fontSize="small" />
          </IconButton>
        </Stack>

        {/* Área de mensagens */}
        <Box sx={{ flex: 1, overflow: "auto", p: 2, display: "flex", flexDirection: "column", gap: 1 }}>
          {chatState === "conectando" ? (
            <Box sx={{ py: 6, textAlign: "center" }}>
              <CircularProgress size={24} />
            </Box>
          ) : (
            <>
              {waitingForAgent && (
                <Alert severity="info" sx={{ mt: 1 }}>
                  Aguardando a resposta do agente… o envio está bloqueado.
                </Alert>
              )}
              {(offlineMessage || chatState === "offline") && (
                <Alert severity="error" sx={{ mt: 1 }} onClose={chatState === "online" ? () => setOfflineMessage(null) : undefined}>
                  {/* Banner de indisponibilidade explícito (R2): substitui a mensagem
                      «pendurada» quando não há texto específico para exibir. */}
                  {offlineMessage ?? "Atendimento indisponível no momento."}
                </Alert>
              )}
              {!offlineMessage && chatState !== "offline" && messages.length === 0 && (
                <Typography variant="body2" color="text.secondary" align="center" sx={{ mt: 4 }}>
                  Olá! Sou o assistente do sistema. Como posso ajudar?
                </Typography>
              )}
              {(!offlineMessage && chatState !== "offline") ? (
                <>
              {messages.map((msg) => {
                const isUser = msg.role === "user"
                return (
                  <Box
                    key={msg.id}
                    sx={{ display: "flex", justifyContent: isUser ? "flex-end" : "flex-start" }}
                  >
                    <Box sx={{ maxWidth: "78%" }}>
                      <Paper
                        elevation={0}
                        sx={{
                          px: 2,
                          py: 1,
                          bgcolor: isUser ? "primary.main" : "background.paper",
                          color: isUser ? "primary.contrastText" : "text.primary",
                          border: isUser ? 0 : 1,
                          borderColor: "divider",
                          whiteSpace: "pre-wrap",
                        }}
                      >
                        <Typography variant="body2">{msg.text}</Typography>
                      </Paper>
                      {msg.createdAt && (
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ display: "block", mt: 0.25, textAlign: isUser ? "right" : "left" }}
                        >
                          {formatTime(msg.createdAt)}
                        </Typography>
                      )}
                    </Box>
                  </Box>
                )
              })}
              <div ref={chatBottomRef} />
                </>
              ) : null}
            </>
          )}
        </Box>

        {/* Input + botão enviar — desabilitado também em estado offline explícito (R2). */}
        {chatState === "online" && (
          <Box component="form" onSubmit={(e) => void send(e)} sx={{ p: 1.5, borderTop: 1, borderColor: "divider" }}>
            <Stack direction="row" spacing={1}>
              <TextField
                fullWidth
                size="small"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Digite sua mensagem..."
                disabled={sending || waitingForAgent}
                inputProps={{ "aria-label": "Mensagem" }}
              />
              <IconButton aria-label="Enviar" type="submit" color="primary" disabled={sending || waitingForAgent || !draft.trim()}>
                {sending ? <CircularProgress size={20} /> : <SendIcon />}
              </IconButton>
            </Stack>
          </Box>
        )}
      </Paper>
    </Box>
  )

  return (
    <>
      {floatingBtn}
      {chatPainel}
    </>
  )
}
