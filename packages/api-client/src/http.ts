/**
 * Núcleo do transporte HTTP: injeção automática de token, erro padronizado
 * e recuperação de sessão em 401 (PoC §5.3/§7.4).
 * Regra de ouro: projetoId JAMAIS sai do cliente — o escopo vem do token.
 */
import { ApiClientError } from "./errors"
import type {
  ApiClientOptions,
  FetchFn,
  SessionRecovery,
} from "./types"

export type AuthMode = "access" | "refresh" | "none"

export interface RequestOptions {
  /**
   * Body da requisição: objeto é serializado como JSON com
   * `Content-Type: application/json`; `FormData` é enviado cru como
   * multipart — o browser define o header com o boundary, portanto NENHUM
   * `Content-Type` manual é aplicado (upload público da vitrine, macro #10).
   */
  body?: unknown
  signal?: AbortSignal
  query?: Record<string, string | number | boolean | undefined>
  auth?: AuthMode
  /** Headers adicionais (ex.: Authorization com token de serviço). */
  headers?: Record<string, string>
  responseType?: "json" | "text" | "blob"
}

/** Defesa em profundidade: nenhum body pode carregar projetoId. */
export function assertSemProjetoId(body: unknown): void {
  if (
    body &&
    typeof body === "object" &&
    "projetoId" in (body as Record<string, unknown>)
  ) {
    throw new Error(
      "projetoId jamais deve ser enviado pelo cliente — o escopo vem do token",
    )
  }
}

function montarQuery(
  query: Record<string, string | number | boolean | undefined> | undefined,
): string {
  if (!query) return ""
  const partes: string[] = []
  for (const [chave, valor] of Object.entries(query)) {
    if (valor === undefined) continue
    partes.push(`${encodeURIComponent(chave)}=${encodeURIComponent(String(valor))}`)
  }
  return partes.length > 0 ? `?${partes.join("&")}` : ""
}

export class ApiHttpClient {
  private recovery: SessionRecovery | undefined
  private readonly fetchImpl: FetchFn

  constructor(private readonly options: ApiClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) =>
      fetch(url, init).then((r) => ({
        status: r.status,
        json: () => r.json() as Promise<unknown>,
        text: () => r.text(),
        blob: () => r.blob(),
      }))
    )
  }

  /** Registra a estratégia de renovação de sessão (apps/web, Etapa 9). */
  setSessionRecovery(recovery: SessionRecovery): void {
    this.recovery = recovery
  }

  request<T>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<T> {
    return this.executar<T>(method, path, opts, true)
  }

  private async executar<T>(
    method: string,
    path: string,
    opts: RequestOptions,
    podeRecuperar: boolean,
  ): Promise<T> {
    const headers: Record<string, string> = {}
    const auth: AuthMode = opts.auth ?? "access"
    const corpoEhFormData = opts.body instanceof FormData
    // Regra de ouro: com token de acesso (operações no escopo do projeto),
    // projetoId jamais sai do cliente. Única exceção legítima: o fluxo de
    // seleção de projeto (PoC §5.1), que usa o refresh token.
    // FormData não é um payload inspecionável por chave — a barreira de
    // contrato do endpoint (strict) é quem garante a ausência de campos.
    if (opts.body !== undefined && auth === "access" && !corpoEhFormData) {
      assertSemProjetoId(opts.body)
    }
    if (opts.body !== undefined && !corpoEhFormData) {
      headers["Content-Type"] = "application/json"
    }
    if (opts.headers) {
      for (const [chave, valor] of Object.entries(opts.headers)) {
        headers[chave] = valor
      }
    }
    if (auth === "access") {
      const token = this.options.tokens.getAccessToken()
      if (token) headers.Authorization = `Bearer ${token}`
    } else if (auth === "refresh") {
      const token = this.options.tokens.getRefreshToken()
      if (token) headers.Authorization = `Bearer ${token}`
    }

    const url = `${this.options.baseUrl}${path}${montarQuery(opts.query)}`
    const resposta = await this.fetchImpl(url, {
      method,
      headers,
      body:
        opts.body === undefined
          ? undefined
          : corpoEhFormData
            ? (opts.body as FormData)
            : JSON.stringify(opts.body),
      signal: opts.signal,
    })

    if (
      resposta.status === 401 &&
      auth === "access" &&
      podeRecuperar &&
      this.recovery
    ) {
      const recuperou = await this.recovery()
      if (recuperou) {
        return this.executar<T>(method, path, opts, false)
      }
    }

    // F-UI-2: `blob` entrega os bytes crus da resposta (stream de artefato
    // da peça) sem passar por JSON/text. Fakes sem `blob()` caem no `text()`.
    const dados: unknown =
      opts.responseType === "blob"
        ? resposta.blob
          ? await resposta.blob()
          : await resposta.text?.().catch(() => "")
        : opts.responseType === "text" && resposta.text
          ? await resposta.text().catch(() => "")
          : await resposta.json().catch(() => undefined)
    if (resposta.status >= 200 && resposta.status < 300) {
      return dados as T
    }
    throw ApiClientError.fromResponse(resposta.status, dados)
  }
}
