/**
 * ponte-isa — emissor da ponte ISA→formulário no conteúdo do iframe
 * (macro #10, fase 2, posição 11/11 — subtarefa 1; REQ-F-013/014, RF-13/RF-15).
 *
 * Envolve o `AgentChatDriver` criado por `createAgentChatClient` (o padrão
 * de composição já usado em `AgentePublica.tsx`) SEM tocar a API pública de
 * `packages/ui` nem de `packages/api-client`: após `loadHistory` e após um
 * `sendMessage` bem-sucedido, extrai os blocos ```vitrine-isa``` das
 * mensagens do assistente com `extrairBlocosIsa` (shared), remove-os do
 * texto renderizado e envia cada payload validado por
 * `vitrineIsaMensagemSchema` ao host via
 * `window.parent.postMessage(mensagem, window.location.origin)` — apenas
 * quando a página roda em iframe (`window.parent !== window`).
 *
 * Garantias: blocos inválidos são descartados com `console.warn` dentro de
 * `extrairBlocosIsa` e nunca travam o chat; falha na releitura de histórico
 * após o envio é engolida (o `AgentChat` já re-carrega sozinho); cada
 * (mensagem, payload) é emitido UMA única vez, para a conferência periódica
 * de histórico não inundar o host com preenchimentos repetidos.
 */
import type { AgentChatDriver } from "@biblioteca-global/api-client"
import { extrairBlocosIsa, type ChatMessage, type VitrineIsaMensagem } from "@biblioteca-global/shared"

export interface PonteIsaOpcoes {
  /**
   * Substitui o canal de emissão (testes/host custom). Padrão:
   * postMessage ao pai da janela, quando houver pai (iframe).
   */
  emitir?: (mensagem: VitrineIsaMensagem) => void
}

/** Emissor padrão do protocolo: só faz sentido dentro de um iframe. */
function emitirAoPai(mensagem: VitrineIsaMensagem): void {
  if (typeof window === "undefined") return
  if (window.parent === window) return // Página no topo: nada a comunicar.
  window.parent.postMessage(mensagem, window.location.origin)
}

/**
 * Devolve um `AgentChatDriver` transparente ao `AgentChat` com a ponte ISA
 * acoplada: delega sessão/envio/visita/outbox ao cliente base e usa os
 * textos do histórico (e do re-carregamento pós-envio) como fonte dos
 * blocos de protocolo.
 */
export function criarClienteComPonteIsa(
  base: AgentChatDriver,
  opcoes: PonteIsaOpcoes = {},
): AgentChatDriver {
  const emitir = opcoes.emitir ?? emitirAoPai
  /** Chaves (messageId + payload) já comunicadas ao host. */
  const processadas = new Set<string>()

  function processarMensagens(mensagens: ChatMessage[]): ChatMessage[] {
    return mensagens.map((mensagem) => {
      if (mensagem.role !== "agent") return mensagem
      const { mensagens: blocos, resto } = extrairBlocosIsa(mensagem.text)
      if (blocos.length === 0 && resto === mensagem.text) return mensagem
      for (const bloco of blocos) {
        const chave = `${mensagem.id}::${JSON.stringify(bloco)}`
        if (processadas.has(chave)) continue
        processadas.add(chave)
        emitir(bloco)
      }
      return { ...mensagem, text: resto }
    })
  }

  const cliente: AgentChatDriver = {
    get chatId() {
      return base.chatId
    },
    get visitorKey() {
      return base.visitorKey
    },
    get outbox() {
      return base.outbox
    },
    startSession: () => base.startSession(),
    recordVisit: (pageUrl) => base.recordVisit(pageUrl),
    flushOutbox: () => base.flushOutbox(),
    async loadHistory() {
      const historico = await base.loadHistory()
      return {
        ...historico,
        messages: processarMensagens(historico.messages),
      }
    },
    async sendMessage(texto, anexos) {
      const resultado = await base.sendMessage(texto, anexos)
      if (resultado.ok) {
        // A resposta do agente pode ter chegado junto com o envio: tenta
        // extrair os blocos imediatamente; um fracasso de leitura jamais
        // deve travar o chat (o AgentChat re-carrega o histórico sozinho).
        await cliente.loadHistory().catch(() => undefined)
      }
      return resultado
    },
  }
  return cliente
}
