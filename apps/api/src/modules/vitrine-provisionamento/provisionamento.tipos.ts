/**
 * Tipos da bridge do OpenClaw Console (Vitrine IA — macro #10, posição
 * 7/11 — subtarefa 1). REQ-F-016, REQ-I-002, REQ-NF-001, REQ-NF-003.
 *
 * A interface `OpenClawConsoleTransporte` isola o transporte HTTP do
 * serviço: testes unitários injetam stub (nenhuma rede real), e o módulo
 * produz `HttpOpenClawConsoleTransporte` como implementação de produção
 * (mesmo padrão de `PERSONALIDADE_TRANSPORTE` / `forjador.bridge.ts`). O
 * transporte move JSON: entradas tipadas pelo espelho de contratos
 * (`provisionamento.contratos.ts`), respostas brutas (`unknown`) para a
 * barreira do serviço decidir a forma.
 *
 * A classificação da falha é do transporte: `OpenClawConsoleError` tipado
 * com `classe` "transitoria" (rede/timeout/5xx — o chamador pode retry)
 * vs "permanente" (4xx, INVALID_WORKSPACE_PATH — falha limpa + alerta).
 * Sem swallow, sem fallback silencioso.
 */
import type { ArquivosContexto, CriarAgenteRequest } from "./provisionamento.contratos"

/** Token de DI do transporte — permite trocar a implementação sem tocar no serviço. */
export const OPENCLAW_CONSOLE_TRANSPORTE = Symbol("VITRINE_OPENCLAW_CONSOLE_TRANSPORTE")

/** Classificação da falha: "transitoria" (vale retry) vs "permanente" (retry não corrige). */
export type OpenClawConsoleClasse = "transitoria" | "permanente"

/** Causa da falha. `contrato` = rejeição local antes do HTTP (entrada fora do contrato). */
export type OpenClawConsoleMotivo = "http" | "rede" | "timeout" | "contrato"

/**
 * Erro tipado da bridge do console. `classe` é o que o chamador usa para
 * decidir retry vs falha limpa + alerta à Global (REQ-NF-001/003).
 * `codigo` preserva o código de erro do console (ex.:
 * `INVALID_WORKSPACE_PATH` — permanente mesmo com HTTP 500).
 * `mensagemConsole` preserva a mensagem do corpo `{ error: { code,
 * message } }` — é ela que distingue «unknown agent id» (recuperável por
 * recriação — subtarefa 2/1271) de outras rejeições do mesmo código.
 */
export class OpenClawConsoleError extends Error {
  readonly classe: OpenClawConsoleClasse
  readonly motivo: OpenClawConsoleMotivo
  readonly status?: number
  readonly codigo?: string
  readonly mensagemConsole?: string

  constructor(params: {
    classe: OpenClawConsoleClasse
    motivo: OpenClawConsoleMotivo
    mensagem: string
    status?: number
    codigo?: string
    mensagemConsole?: string
    causa?: unknown
  }) {
    super(params.mensagem, { cause: params.causa })
    this.name = "OpenClawConsoleError"
    this.classe = params.classe
    this.motivo = params.motivo
    if (params.status !== undefined) {
      this.status = params.status
    }
    if (params.codigo !== undefined) {
      this.codigo = params.codigo
    }
    if (params.mensagemConsole !== undefined) {
      this.mensagemConsole = params.mensagemConsole
    }
  }
}

/**
 * O agente apontado não existe (mais) no console. Fontes reais observadas:
 * gateway responde `INVALID_REQUEST` + «unknown agent id» / «agent "x" not
 * found» (o console repassa como HTTP 500 com o código no corpo) e
 * NOT_FOUND → HTTP 404 nas rotas de agente. A detecção é conservadora:
 * só `motivo: "http"` conta; rejeição de contrato local ou rede nunca
 * disparam recriação. INVALID_REQUEST genérico (ex.:
 * `unsupported file "X"`) só é ausente de agente quando a mensagem do
 * corpo confirma — sem mensagem, não.
 */
const AGENTE_AUSENTE_MENSAGEM = /unknown agent id|\bagent\b.{0,64}\bnot found\b/i

export function erroAgenteAusenteNoConsole(erro: unknown): boolean {
  if (!(erro instanceof OpenClawConsoleError)) return false
  if (erro.motivo !== "http") return false
  if (erro.status === 404) return true
  if (erro.codigo === "NOT_FOUND" || erro.codigo === "AGENT_NOT_FOUND") return true
  return (
    typeof erro.mensagemConsole === "string" && AGENTE_AUSENTE_MENSAGEM.test(erro.mensagemConsole)
  )
}

/**
 * Transporte do OpenClaw Console — uma operação por chamada, request/response
 * JSON, sem sessão. As respostas são brutas (`unknown`): a barreira de
 * contratos (`provisionamento.contratos.ts`) no serviço decide a forma.
 * Falha de rede, timeout, HTTP 5xx (ou 4xx) vira `OpenClawConsoleError`
 * tipado — nunca retorno vazio nem fallback silencioso.
 */
export interface OpenClawConsoleTransporte {
  /** GET /api/agents — listagem para a deduplicação por nome exato. */
  listarAgentes(): Promise<unknown>
  /** POST /api/agents — body é o CreateAgentRequestSchema exato do console. */
  criarAgente(body: CriarAgenteRequest): Promise<unknown>
  /** PUT /api/agents/:agentId/files — body é `{ files }` (a rota injeta o agentId). */
  escreverArquivosContexto(agentId: string, files: ArquivosContexto): Promise<unknown>
  /**
   * GET /api/agents/:agentId/files — leitura dos arquivos de contexto COM
   * conteúdo (tarefa 1268/S6 — R5). É a operação que torna a suspensão por
   * inadimplência IDEMPOTENTE e REVERSÍVEL: o ciclo consulta o estado real
   * do agente antes de escrever (nunco duplica suspensão/reativação) e o
   * restore recompoõe os arquivos a partir das fontes do projeto.
   * Nenhuma operação de exclusão (agente ou dados) existe nesta interface —
   * por decisão de escopo (R5: suspender JAMAIS excluir).
   */
  lerArquivosContexto(agentId: string): Promise<unknown>
}
