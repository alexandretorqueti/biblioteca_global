/**
 * WidgetIsaVendas — iframe da ISA de vendas na página pública da vitrine
 * (macro #10, fase 2, posição 11/11 — subtarefa 2; REQ-F-003/012/014).
 *
 * Materializa o gate de fase: o id do agente vem de
 * `GET /api/vitrine/conteudo` (`isaVendasAgenteId`, env
 * `VITRINE_ISA_VENDAS_AGENT_ID`). Vazio ⇒ nada é montado e o caminho
 * assistido fica desligado (autoatendimento intacto — REQ-F-014).
 *
 * Geometria espelha `montarScriptEmbed`
 * (apps/api/src/modules/vitrine-provisionamento/provisionamento.contexto.ts):
 * iframe fixo no canto inferior direito, 370×540, `maxWidth: calc(100vw -
 * 32px)`, sem borda, cantos 12px, sombra e fundo branco — aqui como
 * componente React da MESMA aplicação, com `src` de mesma origem apontando
 * para a rota pública `/vitrine-ia/agente/<agenteId>` (a página do agente
 * embute o chat com a ponte ISA da subtarefa 1, que postMessage ao host).
 * O `zIndex` 1200 fica abaixo dos overlays do MUI (menu/dialog em 1300)
 * para nunca cobrir interações do formulário.
 */
import type { ReactNode } from "react"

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
  if (id === "") return null
  return (
    <iframe
      data-testid="widget-isa-vendas"
      title="Atendente Virtual — compras"
      src={srcWidgetIsa(id)}
      loading="lazy"
      style={{
        position: "fixed",
        right: 16,
        bottom: 16,
        width: 370,
        height: 540,
        maxWidth: "calc(100vw - 32px)",
        border: 0,
        borderRadius: 12,
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.18)",
        background: "#ffffff",
        zIndex: 1200,
      }}
    />
  )
}
