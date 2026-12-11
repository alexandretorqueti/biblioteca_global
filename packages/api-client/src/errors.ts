/**
 * Erro padronizado do cliente — espelha o contrato ApiError do back.
 */
export class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = "ApiClientError"
  }

  static fromResponse(status: number, body: unknown): ApiClientError {
    if (body && typeof body === "object" && "code" in body) {
      const erro = body as {
        code: string
        message?: string
        details?: unknown
      }
      return new ApiClientError(
        status,
        erro.code,
        erro.message ?? "Erro",
        erro.details,
      )
    }
    // Corpo sem `code` (ex.: 403 {status:"suspenso"} do tenants.controller,
    // que bypassa o filtro de exceções): preserva o body em `details` para o
    // cliente poder discriminar o estado sem parsing de mensagem.
    return new ApiClientError(status, `HTTP_${status}`, "Erro inesperado", body)
  }
}

/**
 * Type guard estrutural para `ApiClientError` — imune à duplicação do módulo
 * entre chunks do bundle (duas cópias da classe quebram `instanceof` e fazem
 * um 4xx/5xx do servidor cair no ramo de «falha de transporte»). Marca
 * reconhecida: `instanceof` da própria classe OU `Error` com
 * `name === "ApiClientError"` e `status` numérico (mesma marca que o
 * construtor grava, portanto serializável entre cópias).
 */
export function isApiClientError(erro: unknown): erro is ApiClientError {
  if (erro instanceof ApiClientError) return true
  return (
    erro instanceof Error &&
    erro.name === "ApiClientError" &&
    typeof (erro as { status?: unknown }).status === "number"
  )
}
