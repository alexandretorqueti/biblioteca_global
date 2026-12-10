/**
 * WidgetIsaVendas — iframe da ISA de vendas na página pública da vitrine
 * (macro #10, fase 2, posição 11/11 — subtarefa 2; REQ-F-003/012/014).
 *
 * Materializa o gate de fase: o id do agente vem de
 * `GET /api/vitrine/conteudo` (`isaVendasAgenteId`, env
 * `VITRINE_ISA_VENDAS_AGENT_ID`). Vazio ⇒ nada é montado e o caminho
 * assistido fica desligado (autoatendimento intacto — REQ-F-014).
 *
 * Fechar/reabrir (macro "ISA na tela de venda" — subtarefa 1): o iframe vive
 * num contêiner fixo no canto inferior direito com botão de fechar
 * (`widget-isa-fechar`) sobreposto ao canto superior direito da janela e
 * bolha de reabertura (`widget-isa-abrir`) no mesmo canto. Fechar apenas
 * oculta o iframe (`display:none`) — o elemento NUNCA é desmontado,
 * preservando a conversa e a ponte postMessage (subtarefa 1/macro #10).
 * Estado local `aberto` (default aberto; sem persistência — recarregar a
 * página reabre a janela).
 *
 * Geometria espelha `montarScriptEmbed`
 * (apps/api/src/modules/vitrine-provisionamento/provisionamento.contexto.ts):
 * janela 370×540 com `maxWidth: calc(100vw - 32px)`, sem borda, cantos 12px,
 * sombra e fundo branco a 16px do canto inferior direito; `zIndex` 1200 da
 * janela e da bolha fica abaixo dos overlays do MUI (menu/dialog em 1300)
 * para nunca cobrir interações do formulário. O `src` é de mesma origem,
 * apontando para a rota pública `/vitrine-ia/agente/<agenteId>` (a página do
 * agente embute o chat com a ponte ISA da subtarefa 1, que postMessage ao
 * host).
 */
import { useState, type ReactNode } from "react"
import { Box, IconButton } from "@mui/material"
import ChatIcon from "@mui/icons-material/Chat"
import CloseIcon from "@mui/icons-material/Close"

/** URL do iframe (mesma origem): rota pública da conversa com o agente. */
export function srcWidgetIsa(agentId: string): string {
  return `/vitrine-ia/agente/${encodeURIComponent(agentId.trim())}`
}

export interface WidgetIsaVendasProps {
  /** Id publicado no conteúdo; `""` (ou só espaços) ⇒ gate fechado, sem iframe. */
  agenteId: string
}

export function WidgetIsaVendas({ agenteId }: WidgetIsaVendasProps): ReactNode {
  const id = agenteId.trim()
  const [aberto, setAberto] = useState(true)
  // Gate de fase intocado: sem agente publicado não há iframe, botão ou bolha.
  if (id === "") return null
  return (
    <>
      <Box
        sx={{ position: "fixed", right: 16, bottom: 16, zIndex: 1200 }}
        data-testid="widget-isa-janela"
      >
        <iframe
          data-testid="widget-isa-vendas"
          title="Atendente Virtual — compras"
          src={srcWidgetIsa(id)}
          loading="lazy"
          style={{
            // Fechar oculta sem desmontar: conversa e ponte postMessage vivas.
            display: aberto ? "block" : "none",
            width: 370,
            height: 540,
            maxWidth: "calc(100vw - 32px)",
            border: 0,
            borderRadius: 12,
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.18)",
            background: "#ffffff",
          }}
        />
        {aberto && (
          <IconButton
            data-testid="widget-isa-fechar"
            aria-label="Fechar conversa com a atendente"
            size="small"
            onClick={() => setAberto(false)}
            sx={{
              position: "absolute",
              top: 6,
              right: 6,
              color: "#ffffff",
              bgcolor: "rgba(0, 0, 0, 0.45)",
              "&:hover": { bgcolor: "rgba(0, 0, 0, 0.6)" },
            }}
          >
            <CloseIcon fontSize="small" />
          </IconButton>
        )}
      </Box>
      {!aberto && (
        <IconButton
          data-testid="widget-isa-abrir"
          aria-label="Abrir conversa com a atendente"
          onClick={() => setAberto(true)}
          sx={{
            position: "fixed",
            right: 16,
            bottom: 16,
            zIndex: 1200,
            width: 56,
            height: 56,
            borderRadius: "50%",
            color: "#ffffff",
            bgcolor: "primary.main",
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.18)",
            "&:hover": { bgcolor: "primary.dark" },
          }}
        >
          <ChatIcon />
        </IconButton>
      )}
    </>
  )
}
