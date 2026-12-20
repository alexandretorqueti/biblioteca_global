/**
 * Contratos do transporte HTTP (PoC §6.1 — packages/api-client).
 * O escopo vem do token: nenhum body carrega projetoId.
 */

/** Guarda os tokens da sessão (memória/localStorage — apps/web decide). */
export interface TokenStore {
  getAccessToken(): string | null
  getRefreshToken(): string | null
  setAccessToken(token: string | null): void
  setRefreshToken(token: string | null): void
}

/**
 * Chamado quando uma rota autenticada recebe 401: a aplicação tenta
 * renovar a sessão (refresh + select-project) e devolve true se conseguiu
 * (a chamada original é repetida UMA vez) ou false para assumir o 401.
 */
export type SessionRecovery = () => Promise<boolean>

/** Assinatura mínima de fetch — aceita o fetch nativo ou fakes de teste. */
export type FetchFn = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    /**
     * `string` = JSON serializado pelo ApiHttpClient; `FormData` = multipart
     * (upload público da vitrine) — o browser define `Content-Type` com o
     * boundary; o cliente NUNCA define esse header manualmente.
     */
    body?: string | FormData
    signal?: AbortSignal
  },
) => Promise<{
  status: number
  json(): Promise<unknown>
  text?(): Promise<string>
  /**
   * Opcional: leitura dos bytes crus (F-UI-2 — stream de artefato da peça
   * via `GET /geracao/pecas/:id/artefato`). Fakes de teste podem não ter
   * `blob()`; o cliente cai no fallback `text()` nesse caso.
   */
  blob?(): Promise<Blob>
}>

export interface ApiClientOptions {
  /** ex.: "http://localhost:3001/api" */
  baseUrl: string
  tokens: TokenStore
  fetchImpl?: FetchFn
}

export interface RealtimeClientOptions {
  /** URL do WebSocket (ex.: wss://biblioteca-api.webconnect.com.br/api/realtime/ws). */
  url: string
  /** URL base da API para solicitar ticket (ex.: https://biblioteca-api.webconnect.com.br/api). */
  baseUrl: string
  /** Canal de inscrição após abrir a conexão. Padrão: "task" (canal por tarefa). */
  channel?: "task" | "project-feed" | "map" | "helpdesk" | "notifications"
  /** Obrigatório no canal "task"; ignorado nos canais "project-feed" e "map". */
  taskId?: number
  /** Obrigatório no canal helpdesk; a autorização real vem do JWT. */
  sessaoId?: number
  lastSequence?: number
  /** Retorna o access token atual (necessário para solicitar ticket). */
  getAccessToken(): string | null
  onMessage(message: import("@biblioteca-global/shared").RealtimeServerMessage): void
  onError?(error: Event): void
  onStatusChange?(status: "connecting" | "open" | "closed"): void
  /**
   * Chamado quando o servidor reporta uma sequência MENOR que a última
   * conhecida (evidência de restart do servidor: a sequência do tenant
   * regrediu). O cursor interno já foi resetado para `currentSequence`; o
   * consumidor deve reconciliar seu estado (ex.: recarregar o detalhe ou o
   * snapshot via REST) porque o estado local pode estar desatualizado.
   */
  onServerRestart?(): void
  webSocketFactory?: (url: string) => WebSocket
  /** Override de fetch para testes. */
  fetchImpl?: typeof fetch
  /**
   * C2 (heartbeat hb:*): intervalo entre os "hb:ping" enviados após a conexão
   * abrir. Padrão interno: 30s (dentro da janela exigida pela spec, 25–30s).
   * O socket é considerado meio-morto quando dois intervalos consecutivos sem
   * resposta "hb:pong" se acumulam; nesse caso o cliente fecha o socket e
   * força a reconexão. Use 0 para desativar o heartbeat.
   */
  heartbeatIntervalMs?: number
}
