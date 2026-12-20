/**
 * @biblioteca-global/api-client — única camada do front que fala HTTP
 * (PoC §3/§7.4). Token injetado automaticamente; projetoId nunca sai do
 * cliente.
 */
export { ApiClientError, isApiClientError } from "./errors"
export {
  ApiHttpClient,
  assertSemProjetoId,
  type AuthMode,
  type RequestOptions,
} from "./http"
export { AuthClient } from "./auth-client"
export { RestEntityClient, resolverPrefixoResource } from "./entity-client"
export { ActionExecutor } from "./action-executor"
export type {
  ActionPayload,
  ActionResult,
  ExecuteActionOptions,
} from "./action-executor"
export { createDataSource } from "./data-source"
export { ExternalApiClient } from "./external-client"
export type {
  ApiClientOptions,
  FetchFn,
  SessionRecovery,
  TokenStore,
} from "./types"
export { RealtimeClient, HEARTBEAT_PING_EVENT, HEARTBEAT_PONG_TYPE } from "./realtime"
export type { RealtimeServerMessage } from "./realtime"
export type { RealtimeClientOptions } from "./types"
export { createAgentChatClient } from "./agent-chat-client"
export type {
  AgentChatClientOptions,
  AgentChatDriver,
  AgentChatEndpointConfig,
  AgentChatOutboxEntry,
} from "./agent-chat-client"
export { createHelpDeskClient } from "./helpdesk-client"
export type {
  HelpDeskClientOptions,
  HelpDeskDriver,
  HelpDeskSendResult,
  HelpDeskSessionInfo,
  HelpDeskRealtimeSubscription,
} from "./helpdesk-client"
export { LogsLoginClient, createLogsLoginClient } from "./logs-login-client"
export { PainelTenantClient, createPainelTenantClient } from "./painel-tenant"
export { GlobalUsersClient, ProjectsClient } from "./global-users-client"
export {
  TenantsChatClient,
  createTenantsChatClient,
  type TenantChatConfigResult,
  type TenantChatConfigOptions,
  type TenantSuspensoResult,
  type TenantNaoEncontradoResult,
  type TenantChatConfigErroResult,
} from "./tenants"
export type { CreateGlobalUserInput, GlobalUser, GlobalUserDetail, GlobalUserLink, GlobalUserLinkChanges, UpdateGlobalUserInput } from "./global-users-client"
export { WhatsappChannelsClient, createWhatsappChannelsClient } from "./whatsapp-client"
export {
  VitrinePublicaClient,
  createVitrinePublicaClient,
  buscarIdentidadeAgentePublica,
} from "./vitrine-publica-client"
export type { VitrinePedidoCriacaoInput } from "./vitrine-publica-client"
export { PlanosProdutoAdminClient, createPlanosProdutoAdminClient } from "./planos-produto-admin-client"
// Tela admin de assinaturas (tarefa 1268/S8 — R7)
export {
  VitrineAssinaturasAdminClient,
  createVitrineAssinaturasAdminClient,
  type ListarAssinaturasQuery,
} from "./vitrine-assinaturas-admin-client"
export {
  VitrineClienteTreinamentoClient,
  createVitrineClienteTreinamentoClient,
} from "./vitrine-cliente-treinamento-client"
// Área do dono de cupons (tarefa 1269/S4)
export {
  VitrineClienteCuponsClient,
  createVitrineClienteCuponsClient,
  type VitrineClienteCuponsExtratoParams,
} from "./vitrine-cliente-cupons-client"
// Fila de resgates e usos de cupons pelo admin (tarefa 1269/S5)
export {
  VitrineCuponsAdminClient,
  createVitrineCuponsAdminClient,
  type VitrineCuponsAdminFilaParams,
  type VitrineCuponsAdminUsosParams,
} from "./vitrine-cupons-admin-client"
// Busca automática de endereço por CEP (tarefa task-p18-1315/S1 — ViaCEP)
export {
  CepClient,
  createCepClient,
  buscarEnderecoPorCep,
  normalizarCep,
} from "./cep-client"
export type { CepClientOptions, EnderecoCep } from "./cep-client"
export {
  vitrineClienteWhatsappConsultar,
  vitrineClienteWhatsappDefinirAlcance,
  vitrineClienteWhatsappGerarQr,
} from "./vitrine-cliente-whatsapp-client"
