/**
 * Tipos, constantes e erros do módulo YouTube OAuth2 (macro #11, posição
 * 13/14, subtarefa 1 — REQ-F-022/REQ-F-024/REQ-I-001).
 *
 * Contém apenas código PURE (sem Nest, sem fetch): o contrato do transporte
 * injetável (padrão `vitrine-integracoes/execucao-tipos.ts` — testes simulam
 * googleapis.com com mocks, nenhuma chamada real na suíte), o shape do
 * payload OAuth cifrado no cofre e os erros de domínio com mensagens
 * ESTÁTICAS (nunca ecoam token, code, corpo ou causa — padrão do cofre).
 *
 * Invariantes de segurança:
 * - access/refresh token jamais aparecem em resposta HTTP, log ou auditoria;
 *   vivem SOMENTE cifrados no cofre (chave canônica `conta/<id>/oauth`,
 *   REQ-I-006) e são resolvidos server-side por `YoutubeOAuthService`.
 * - `state` do authorize é assinado (HMAC-SHA256, domínio separado do JWT) e
 *   carrega o vínculo conta/projeto + expiração — CSRF do callback público.
 * - Escopos conforme a spec da macro: upload + analytics readonly + readonly.
 */

// ───────────────────────────── transporte ───────────────────────────────

/** Token de DI do transporte HTTP OAuth — testes injetam fake (zero rede). */
export const YOUTUBE_TRANSPORTE = Symbol("YOUTUBE_TRANSPORTE")

/** Resposta normalizada do transporte (status + corpo JSON ou `{ texto }`). */
export interface RespostaHttpYouTube {
  status: number
  corpo: unknown
  /**
   * Cabeçalhos da resposta com nomes normalizados em minúsculas (aditivo,
   * subtarefa 2 — teste de conexão): é daqui que saem as medidas de quota da
   * Data API (`x-youtube-used-tokens`/`x-youtube-quota-remaining`). Fake de
   * teste antigo que devolve só `{ status, corpo }` continua válido.
   */
  headers?: Record<string, string>
}

/**
 * Camada fetch injetável do fluxo OAuth (googleapis.com). A implementação de
 * produção usa `fetch` global com timeout; os specs injetam um fake
 * roteador — `googleapis.com` nunca é contatado nos testes.
 */
export interface TransporteHttpYouTube {
  /** POST form-urlencoded (troca de code e refresh no endpoint de token). */
  postForm(url: string, form: Record<string, string>): Promise<RespostaHttpYouTube>
  /** GET JSON autenticado (resolução best-effort do channel_id). */
  getJson(url: string, headers: Record<string, string>): Promise<RespostaHttpYouTube>
}

// ─────────────────────── endpoints e escopos ────────────────────────────

/** Endpoint de consentimento do Google (OAuth2 web server flow). */
export const OAUTH_URL_AUTORIZACAO = "https://accounts.google.com/o/oauth2/v2/auth"

/** Endpoint de token (troca de code e refresh) — googleapis.com. */
export const OAUTH_URL_TOKEN = "https://oauth2.googleapis.com/token"

/**
 * Chave CANÔNICA do client_secret no cofre (migração herança 14/12, 3b):
 * o cofre é a fonte de verdade do segredo; `YOUTUBE_CLIENT_SECRET` (env)
 * fica como fallback de compatibilidade para projetos sem migração. A chave
 * não é segredo (é o NOME do segredo); o valor nunca sai do cofre.
 */
export const COFRE_CHAVE_CLIENT_SECRET = "youtube/oauth/client_secret"

/**
 * Leitura do canal autenticado (channel_id no payload persistido). Best-
 * effort: falha aqui NÃO invalida a conexão — `channel_id` vai null.
 */
export const API_URL_CANAL_PROPRIO =
  "https://www.googleapis.com/youtube/v3/channels?part=id&mine=true"

/**
 * Leitura completa do canal para o teste de conexão (subtarefa 2, UC-08):
 * valida os escopos concedidos e devolve id/título/avatar do canal
 * (`snippet`) e a playlist de uploads (`contentDetails`).
 */
export const API_URL_CANAL_TESTE_CONEXAO =
  "https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&mine=true"

/** Cabeçalho de medida de quota consumida pela chamada (minúsculo-canônico). */
export const HEADER_QUOTA_USADA = "x-youtube-used-tokens"
/** Cabeçalho de quota diária restante (minúsculo-canônico). */
export const HEADER_QUOTA_RESTANTE = "x-youtube-quota-remaining"

/**
 * Custo de `videos.insert` na Data API v3 (1600 unidades) — limiar do aviso
 * "sem quota hoje" no teste de conexão: quota restante abaixo disso significa
 * que não há espaço para publicar hoje (conectividade NÃO é afetada).
 */
export const CUSTO_UPLOAD_YOUTUBE = 1600

/** Escopos da macro #13: upload + analytics readonly + readonly. */
export const ESCOPOS_OAUTH_YOUTUBE = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.analytics.readonly",
  "https://www.googleapis.com/auth/youtube.readonly",
] as const

// ─────────────────────────── janelas fixas ──────────────────────────────

/** Validade do `state` assinado (10 min) — expirado é CSRF recusado. */
export const STATE_TTL_MS = 10 * 60_000

/**
 * Margem do refresh PREVENTIVO: token que expira nos próximos 60s já é
 * renovado antes de virar falha no meio do upload (subtarefa 2 consome).
 */
export const MARGEM_REFRESH_MS = 60_000

/** Timeout duro por chamada do transporte de produção (ms). */
export const TRANSPORTE_TIMEOUT_MS = 15_000

// ─────────────────────────── payload no cofre ───────────────────────────

/**
 * Conteúdo JSON cifrado na chave `conta/<id>/oauth` do cofre. Nomes de campo
 * canônicos da subtarefa 1 (acessíveis só server-side; a redação global já
 * mascara `accesstoken`/`refreshtoken` por nome — `common/logs/redacao.ts`).
 */
export interface PayloadOAuthYouTube {
  access_token: string
  /** null quando o Google não rotacionou/não emitiu (v1 manual). */
  refresh_token: string | null
  /** Epoch ms de expiração do access_token (carimbado na chegada). */
  expires_at: number
  /** Scope devolvido pelo Google (null quando ausente na resposta). */
  scope: string | null
  /** Canal autenticado (null quando a leitura best-effort falhou). */
  channel_id: string | null
}

/** Resultado público do callback — metadados apenas, NUNCA tokens. */
export interface ResultadoConexaoOAuth {
  contaId: number
  projetoId: number
  statusCredencial: string
  credencialRef: string
  verificadoEm: Date
  channel_id: string | null
  temRefreshToken: boolean
}

// ───────────────────────────── erros domínio ────────────────────────────
// Mensagens estáticas: nenhum eco de corpo, code, token ou causa interna
// (padrão cofre/contas). O consumidor HTTP mapeia para 400/404/409.

/** `state` ausente, adulterado, com assinatura inválida ou expirado. */
export class ErroEstadoInvalido extends Error {
  constructor() {
    super("Estado de autorização (state) inválido ou expirado; conexão não concluída")
    this.name = "ErroEstadoInvalido"
  }
}

/** Code do callback inválido/usado, ou troca recusada pelo Google. */
export class ErroTrocaCode extends Error {
  constructor() {
    super("Código de autorização inválido, expirado ou já utilizado; nenhum token foi gravado")
    this.name = "ErroTrocaCode"
  }
}

/** O usuário recusou o consentimento no Google (query `error`). */
export class ErroConsentimentoRecusado extends Error {
  constructor() {
    super("Autorização recusada no consentimento do Google; conexão não concluída")
    this.name = "ErroConsentimentoRecusado"
  }
}

/** A conta existe, mas não é do canal `youtube` (vocabulário de tipos). */
export class ErroContaNaoYoutube extends Error {
  constructor() {
    super("A conexão OAuth automática é exclusiva de contas do canal youtube")
    this.name = "ErroContaNaoYoutube"
  }
}

/** Conta sem credencial OAuth utilizável no cofre (nunca conectada). */
export class ErroSemConexaoYoutube extends Error {
  constructor() {
    super("A conta não possui conexão OAuth do YouTube autorizada")
    this.name = "ErroSemConexaoYoutube"
  }
}

/**
 * Refresh mapeado: HTTP 400 / `invalid_grant` do Google — refresh_token
 * revogado ou morto. A conta vai para `statusCredencial='expirada'` e o
 * fluxo de upload falha com erro CLARO e tipado (a fila nunca trava: quem
 * consome trata a exceção, subtarefa 2).
 */
export class ErroCredencialExpirada extends Error {
  constructor() {
    super("Credencial do YouTube expirada; reconecte a conta no fluxo OAuth (re-autorização)")
    this.name = "ErroCredencialExpirada"
  }
}

/** Falha de rede/timeout/5xx do Google — transitória, status intocado. */
export class ErroTransporteYoutube extends Error {
  constructor() {
    super("O serviço OAuth do Google não pôde ser contatado; tente novamente")
    this.name = "ErroTransporteYoutube"
  }
}

/**
 * Migração herança 14/12 (3b): client_secret ausente nas DUAS fontes no
 * momento do USO (cofre sem a chave canônica `youtube/oauth/client_secret`
 * E env sem YOUTUBE_CLIENT_SECRET). Erro estático, disparado só no fluxo
 * OAuth/consumo — nunca no boot (boot não lê segredos de OAuth).
 */
export class ErroClientSecretAusente extends Error {
  constructor() {
    super(
      "Client secret do YouTube não configurado: grave a chave youtube/oauth/client_secret no cofre ou defina YOUTUBE_CLIENT_SECRET",
    )
    this.name = "ErroClientSecretAusente"
  }
}

// ───────────────────────────── helpers pure ─────────────────────────────

/** `expires_in` (segundos) do Google tolerante: inválido → 3600. */
export function normalizaExpiraEm(bruto: unknown): number {
  const n =
    typeof bruto === "number" ? bruto : typeof bruto === "string" ? Number(bruto) : NaN
  if (!Number.isFinite(n) || n <= 0) return 3600
  return Math.min(Math.trunc(n), 24 * 3600)
}

/** String limpa não-vazia ou null (campos opcionais de resposta OAuth). */
export function textoOuNulo(bruto: unknown, maxLen = 2048): string | null {
  if (typeof bruto !== "string") return null
  const t = bruto.trim()
  return t.length > 0 && t.length <= maxLen ? t : null
}
