/**
 * Limites de upload do formulário público da vitrine (vitrine-ia —
 * macro #10, posição 3/11 — subtarefa 1), no padrão de
 * `gestao-tarefas-global-anexos/anexos.constantes.ts`.
 *
 * O `FilesInterceptor` é avaliado no DECORATOR da classe (sem DI —
 * `this.env` é `undefined`); por isso o `limits.fileSize` do multer lê
 * `process.env.VITRINE_UPLOAD_MAX_BYTES` diretamente, com o mesmo default do
 * `EnvService.vitrineUploadMaxBytes` (10MB). A validação CANÔNICA de tamanho
 * continua no service (via EnvService) — o limite do multer é a defesa de
 * memória (rejeita streams gigantes antes do buffer completo).
 */
export const VITRINE_UPLOAD_MAX_BYTES_PADRAO = 10485760

/** Limite efetivo usado pelo multer (env `VITRINE_UPLOAD_MAX_BYTES`, default 10MB). */
export function limiteUploadVitrineBytes(): number {
  const valor = Number(
    process.env.VITRINE_UPLOAD_MAX_BYTES ?? VITRINE_UPLOAD_MAX_BYTES_PADRAO,
  )
  return Number.isInteger(valor) && valor > 0 ? valor : VITRINE_UPLOAD_MAX_BYTES_PADRAO
}

/** Máximo de arquivos por pedido (defesa do multer — `maxCount`). */
export const VITRINE_MAX_ARQUIVOS_POR_PEDIDO = 10

/**
 * Valida a base pública da vitrine para o checkout hospedado do Mercado Pago
 * (bug D2 do teste E2E 2026-12-07): com `auto_return: "approved"`, o MP exige
 * HTTPS nas `back_urls` — uma base `http://`, localhost/127.0.0.1 ou IP nu
 * faz o checkout falhar com 400 opaco (`invalid_auto_return`). A guarda falha
 * ANTES de tocar o gateway, com mensagem citando `VITRINE_WEB_BASE_URL`
 * (precedente: Error em provisionamento.contexto.ts `montarLinkAcesso`).
 */
export function validarBaseUrlCheckoutVitrine(baseUrl: string): void {
  const raiz = baseUrl.trim().replace(/\/+$/, "")
  let url: URL
  try {
    url = new URL(raiz)
  } catch {
    throw new Error(
      `VITRINE_WEB_BASE_URL inválida ("${baseUrl}") — o checkout do Mercado Pago exige uma URL absoluta https:// (back_urls com auto_return=approved rejeitam http://localhost/IP com invalid_auto_return).`,
    )
  }
  if (url.protocol !== "https:") {
    throw new Error(
      `VITRINE_WEB_BASE_URL deve usar https:// para o checkout do Mercado Pago (back_urls com auto_return=approved exigem HTTPS — hoje: "${raiz}"; ajuste VITRINE_WEB_BASE_URL no .env).`,
    )
  }
  const host = url.hostname.toLowerCase()
  if (host === "localhost" || host === "127.0.0.1" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    throw new Error(
      `VITRINE_WEB_BASE_URL não pode apontar para localhost/IP nu no checkout do Mercado Pago (back_urls com auto_return=approved exigem domínio público https:// — hoje: "${raiz}"; ajuste VITRINE_WEB_BASE_URL no .env).`,
    )
  }
}
