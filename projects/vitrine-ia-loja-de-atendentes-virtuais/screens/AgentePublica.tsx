/**
 * AgentePublica — link definitivo do agente provisionado (macro #10,
 * posição 7/11 — subtarefa 3; REQ-F-016/REQ-F-017/REQ-F-020, RF-17/RF-20).
 *
 * Rota pública `/vitrine-ia/agente/:agenteId`: monta o `AgentChat`
 * (`@biblioteca-global/ui`, reutilizado sem fork) dirigido pelo `agenteId`
 * da URL — o mesmo id gravado no link entregue pelo provisionamento
 * (`provisionamento.contexto.ts::montarLinkAcesso`). O transporte é todo
 * do api-client: `createAgentChatClient` sobre o `ApiHttpClient` do bundle
 * (cada chamada sai com `auth: "none"` — a página funciona sem login),
 * apontando para os endpoints públicos do runtime isa-chat já em produção
 * (`POST /api/session`, `POST /api/chat/send`, `GET /api/chat/:id/history`,
 * `POST /api/site-visit`). Wiring espelhado em
 * `projects/alpha-chat/src/App.tsx` (evidência funcional), com `agentId`
 * dinâmico vindo da rota no corpo de sessão e de envio — dois clientes em
 * URLs diferentes falam com agentes diferentes sem nenhum outro estado.
 *
 * O visitante anônimo recebe um `visitorKey` estável por agente
 * (localStorage com fallback de geração) — é o `chatKey` aceito pelo
 * runtime; sem ele a API rejeita a sessão. A veracidade da conversa vem
 * sempre do servidor; a UI não inventa mensagens.
 *
 * Fase 2 (REQ-F-013/014, posição 11/11): o driver é embrulhado por
 * `criarClienteComPonteIsa`, que extrai blocos ```vitrine-isa``` das
 * respostas do agente e os comunica ao host do iframe via postMessage —
 * transparente quando a página roda no topo (autoatendimento preservado).
 *
 * Identidade ("Melhorias no chat do atendente virtual", subtarefa 5): ao
 * montar, a tela busca `GET /vitrine/agente/:id/identidade` via
 * `buscarIdentidadeAgentePublica` (bundle.http, auth "none") e só então
 * monta o `AgentChat` com `agent={{ id, name: nome ?? ROTULO, avatarUrl:
 * fotoDataUrl }}` — o header e a saudação padrão do componente
 * ("Olá! Eu sou ${agent.name}…") passam a usar o nome/escolha do cliente.
 * Fallbacks: endpoint indisponível, erro ou `nome: null` → rótulo genérico
 * sem foto, chat intacto; nunca se inventa dado no cliente.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useParams } from "react-router-dom"
import { Box, CircularProgress, Container, Typography } from "@mui/material"
import { AgentChat } from "@biblioteca-global/ui"
import {
  buscarIdentidadeAgentePublica,
  createAgentChatClient,
} from "@biblioteca-global/api-client"
import type { AgenteIdentidadePublica } from "@biblioteca-global/shared"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { criarClienteComPonteIsa } from "./ponte-isa"

/** Rótulo genérico do chat — usado enquanto (ou se) não houver nome escolhido. */
export const ROTULO_AGENTE_PUBLICO = "Atendente Virtual"

/** UUID sem dependências (crypto quando disponível; senão PRNG local). */
function gerarIdentificador(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * VisitorKey estável por (navegador, agente) — espelha o padrão do
 * alpha-chat (`alpha.chatId`), mas isolado por agente para que a mesma
 * pessoa converse com dois atendentes sem mistura de chats.
 */
export function obterVisitorKey(agenteId: string): string {
  const storageKey = `vitrine.agente.${agenteId}.visitorKey`
  try {
    const atual = window.localStorage.getItem(storageKey)
    if (atual) return atual
    const gerado = `visitor-${gerarIdentificador()}`
    window.localStorage.setItem(storageKey, gerado)
    return gerado
  } catch {
    // localStorage indisponível (modo privado/SSR): identidade da visita.
    return `visitor-${gerarIdentificador()}`
  }
}

export default function AgentePublica(): ReactNode {
  const { agenteId } = useParams<{ agenteId: string }>()
  const bundle = useApi()

  // Identidade pública (nome/foto) carregada uma vez por agente; null =
  // "não configurado ou endpoint indisponível" → fallbacks do componente.
  const [identidade, setIdentidade] = useState<AgenteIdentidadePublica | null>(null)
  const [identidadeCarregada, setIdentidadeCarregada] = useState(false)

  useEffect(() => {
    if (!agenteId || !bundle) return
    let vigente = true
    setIdentidade(null)
    setIdentidadeCarregada(false)
    void buscarIdentidadeAgentePublica(bundle.http, agenteId)
      .then((dados) => {
        if (vigente) setIdentidade(dados)
      })
      .catch(() => {
        // Fallback silencioso: sem identidade confirmada o chat segue com o
        // rótulo genérico — a página pública nunca fica quebrada por isso.
        if (vigente) setIdentidade(null)
      })
      .finally(() => {
        if (vigente) setIdentidadeCarregada(true)
      })
    return () => {
      vigente = false
    }
  }, [agenteId, bundle])

  const client = useMemo(() => {
    if (!agenteId || !bundle) return undefined
    const visitorKey = obterVisitorKey(agenteId)
    return criarClienteComPonteIsa(
      createAgentChatClient({
        http: bundle.http,
        agentId: agenteId,
        visitorKey,
        endpoints: {
          // Endpoints públicos do runtime isa-chat (prefijo "/api" já vem da
          // baseUrl do bundle) — mesmos caminhos que o alpha-chat exercita.
          sessionPath: "/session",
          sendPath: "/chat/send",
          historyPath: (chatId) => `/chat/${encodeURIComponent(chatId)}/history`,
          visitPath: "/site-visit",
          // O runtime espera `chatKey` (não `visitorKey`) e o agentId no body.
          buildSessionBody: ({ visitorKey: key, agentId: id }) => ({ chatKey: key, agentId: id }),
          buildSendBody: ({ chatId, text, attachments }) => ({
            chatId,
            text,
            agentId: agenteId,
            ...(attachments && attachments.length > 0 ? { attachments } : {}),
          }),
        },
      }),
    )
  }, [agenteId, bundle])

  if (!agenteId || !client) {
    return (
      <Container maxWidth="sm" sx={{ py: 6 }}>
        <Box data-testid="agente-invalido">
          <Typography variant="h6" sx={{ fontWeight: 800, mb: 1 }}>
            Link inválido
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Este link de atendente não é válido. Confira o endereço recebido
            junto à Global Tecnologia.
          </Typography>
        </Box>
      </Container>
    )
  }

  // Estado de loading mínimo: o AgentChat só monta após a identidade ser
  // resolvida (com sucesso ou fallback), para a saudação nascer com o nome
  // certo e o header nunca "corrigir" o nome depois de exibido.
  if (!identidadeCarregada) {
    return (
      <Box
        data-testid="agente-carregando"
        sx={{ height: "100dvh", display: "flex", alignItems: "center", justifyContent: "center" }}
      >
        <CircularProgress aria-label="Carregando atendente" />
      </Box>
    )
  }

  return (
    <Box
      data-testid="pagina-agente"
      sx={{
        height: "100dvh",
        p: { xs: 1, sm: 2 },
        mx: "auto",
        maxWidth: 560,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <AgentChat
        agent={{
          id: agenteId,
          name: identidade?.nome ?? ROTULO_AGENTE_PUBLICO,
          ...(identidade?.fotoDataUrl ? { avatarUrl: identidade.fotoDataUrl } : {}),
        }}
        client={client}
        placeholder="Digite sua mensagem..."
        historyRefreshIntervalMs={5_000}
      />
    </Box>
  )
}
