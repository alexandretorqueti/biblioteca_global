/**
 * helpdesk.bridge.ts — Ponte HTTP com o BFF do openclaw-console.
 *
 * Segue o padrão isa-chat.bridge.ts: comunicação HTTP pura com o BFF,
 * usando OPENCLAW_CONSOLE_URL + token via ConfigService.
 */
import { Injectable, Logger, Optional } from "@nestjs/common"
import { ConfigService } from "@nestjs/config"
import { request as httpRequest, type RequestOptions } from "node:http"
import { request as httpsRequest } from "node:https"
import { GerenteAgentesService } from "../../../../../projects/gerenteagentes/api/gerenteagentes.service"
import { INSTRUCAO_CONTRATO_TAREFA_HELPDESK } from "./helpdesk-tarefa-contrato"

const DEFAULT_TIMEOUT = 10_000

/**
 * Instruções de atendimento usadas como PREFIXO da primeira mensagem do
 * usuário quando nenhum prompt persistido está disponível (fallback).
 * O BFF não possui campo de system prompt no endpoint de chat: as
 * instruções viajam no próprio texto da primeira mensagem da sessão.
 *
 * A regra 9 (emissão do bloco de contrato `criar_tarefa {...}`) reusa o texto
 * canônico do backend (`INSTRUCAO_CONTRATO_TAREFA_HELPDESK`) para que o
 * formato exigido pela extração e o instruído ao agente sejam a mesma string.
 */
export const HELPDESK_AGENT_INSTRUCTIONS = [
  "Você é o agente de atendimento do HelpDesk do sistema.",
  "",
  "REGRAS OBRIGATÓRIAS:",
  "1. Você pode responder perguntas sobre o funcionamento, os dados e as telas do sistema.",
  "2. Você NUNCA pode executar ações diretamente, mesmo que o usuário peça ou autorize.",
  "3. Qualquer solicitação de alteração deve ser encaminhada aos técnicos como uma tarefa em estado draft no motor.",
  "4. Alterações incluem, sem limitar-se a: dados, cadastros, registros, configurações, telas, campos, colunas, filtros, regras, permissões e comportamento.",
  "5. Ao identificar uma solicitação de alteração, não faça a alteração e não diga que ela foi executada. Explique que você encaminhará a solicitação aos técnicos para análise e execução.",
  "6. Seja claro quando estiver apenas respondendo uma dúvida e quando estiver encaminhando uma solicitação.",
  "7. A aplicação HelpDesk cria automaticamente a tarefa draft quando você emitir o bloco de contrato. Você não possui ferramenta, token ou autorização para executar alterações.",
  "8. Não invente que chamou uma ferramenta e não tente executar a alteração por comandos, banco ou APIs do sistema.",
  `9. ${INSTRUCAO_CONTRATO_TAREFA_HELPDESK}`,
  "10. Se o cliente pedir atendente humano ou o assunto exigir intervenção humana, sinalize claramente no texto que o atendimento humano está sendo solicitado (com o assunto e a pendência) e não prometa prazo sem confirmação. O encaminhamento é acionado pelo sistema (fluxo server-side), não por você.",
  "11. O bloco [USUÁRIO LOGADO: <nome>] informa quem está sendo atendido. Trate SEMPRE o cliente pelo nome desse bloco. NUNCA use nomes vindos dos seus arquivos, memória ou suposições (ex.: nomes de administradores). Se o bloco estiver ausente, não cumprimente por nome.",
].join("\n")

/**
 * Nome de fallback do bloco de identificação quando não há registro de
 * usuário para o `usuarioId` da sessão (mesma política do transbordo).
 */
export const NOME_FALLBACK_USUARIO_LOGADO = "Cliente"

/**
 * Linha canônica de identificação do usuário logado — SEMPRE prefixada no
 * texto enviado ao agente (toda mensagem, não só a primeira, para sobreviver
 * à rotação de sessão do console). O nome vem exclusivamente da sessão
 * validada no servidor (`sessao.usuarioId` → `usuarios.nome`), NUNCA do
 * payload do widget/client.
 */
export function linhaUsuarioLogado(nome: string | null | undefined): string {
  const n = (nome ?? "").trim()
  return `[USUÁRIO LOGADO: ${n || NOME_FALLBACK_USUARIO_LOGADO}]`
}

/** Marcador literal do BFF para turnos sem saída textual. */
export const RESPOSTA_INVALIDA = "(no output)"

/**
 * Marcadores de falência de turno projetados pelo OpenClaw gateway como
 * mensagem `assistant` quando o run morre antes de produzir resposta.
 * Origem: `src/gateway/chat-display-projection.ts`
 * (`GATEWAY_ASSISTANT_ERROR_FALLBACK_TEXT`) e `src/agents/stream-message-shared.ts`
 * (`STREAM_ERROR_FALLBACK_TEXT`).
 */
export const MARCADOR_FALHA_GATEWAY = "The agent run failed before producing a reply."
export const MARCADOR_FALHA_STREAM = "[assistant turn failed before producing content]"

/**
 * true quando o texto é vazio, o marcador literal "(no output)" ou um dos
 * marcadores de falência de turno do gateway — nunca pode virar resposta do
 * agente (mantém o turno em processing e delega a espera ao reconciler).
 */
export function ehRespostaInvalida(texto: unknown): boolean {
  if (typeof texto !== "string") return true
  const t = texto.trim()
  return (
    t.length === 0 ||
    t === RESPOSTA_INVALIDA ||
    t === MARCADOR_FALHA_GATEWAY ||
    t === MARCADOR_FALHA_STREAM
  )
}

/** Mensagens do console com identidade e role FIEL (sem remapeio de role desconhecido). */
export interface ConsoleMessage {
  id: string
  role: "assistant" | "user" | "system" | string
  text: string
}

/**
 * Estado ternário do histórico do console para a decisão de prefixo do
 * atendimento. `indisponivel` existe porque `getHistory` retorna `[]` também
 * em falha de rede/status != 200 — confundir "histórico indisponível" com
 * "console vazio" reinjetaria instruções duplicadas (incidente 2026-12-10:
 * sessão do console rotacionada sem reinjeção do prefixo de atendimento).
 */
export type EstadoHistoricoConsole = "vazio" | "com_mensagens" | "indisponivel"

/**
 * Correlação POSICIONAL da resposta do agente no histórico do console.
 *
 * Os ids de mensagem do OpenClaw são `randomUUID().slice(0, 8)` — hex
 * ALEATÓRIO, não ordenável. Comparação lexicográfica de ids (`id > cursor`)
 * descartava respostas novas cujo id sorteado fosse menor que o cursor
 * (incidente 2026-12-07: cursor `cb140764` tornava invisível a resposta
 * `2eefe1d2`). O cursor serve SOMENTE para dedup (igualdade de id ou posição
 * no histórico), NUNCA para ordenação.
 *
 * Algoritmo:
 * 1. Âncora = última mensagem `user` que casa com a pergunta persistida
 *    (igualdade ou sufixo — a primeira mensagem viaja com o prefixo de
 *    instruções); sem match, a última `user` do histórico.
 * 2. Primeira `assistant` válida DEPOIS da âncora, pulando a que o cursor já
 *    cobriu (id igual ou posição <= posição do cursor) → resposta do turno
 *    ancorado.
 * 3. Fallback (resposta tardia de turno anterior, ex.: reconciler esgotado):
 *    `assistant` válida mais recente, ignorando a que o cursor já cobriu
 *    (id igual ou posição <= posição do cursor no histórico). Sem âncora
 *    nem fallback → undefined (nunca o texto de uma mensagem não-assistant).
 */
export function correlacionarRespostaNoHistorico(
  history: ConsoleMessage[],
  cursor: string | null | undefined,
  pergunta?: string | null,
): string | undefined {
  const cursorId = (cursor ?? "").trim()
  const alvoPergunta = (pergunta ?? "").trim()
  const cursorPos = cursorId ? history.findIndex((m) => m.id === cursorId) : -1

  let ancora = -1
  if (alvoPergunta) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const m = history[i]
      if (!m || m.role !== "user") continue
      const t = (m.text ?? "").trim()
      if (t && (t === alvoPergunta || t.endsWith(alvoPergunta))) {
        ancora = i
        break
      }
    }
  }
  if (ancora < 0) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i]?.role === "user") {
        ancora = i
        break
      }
    }
  }

  const ehAssistantValida = (m: ConsoleMessage | undefined): m is ConsoleMessage =>
    Boolean(m && m.role === "assistant" && m.id && !ehRespostaInvalida(m.text))

  if (ancora >= 0) {
    for (let i = ancora + 1; i < history.length; i += 1) {
      const m = history[i]
      if (!ehAssistantValida(m)) continue
      if (cursorId && m.id === cursorId) continue
      if (cursorPos >= 0 && i <= cursorPos) continue
      return m.text.trim()
    }
  }

  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i]
    if (!ehAssistantValida(m)) continue
    if (cursorId && m.id === cursorId) continue
    if (cursorPos >= 0 && i <= cursorPos) continue
    return m.text.trim()
  }
  return undefined
}

function bffFetch(
  baseUrl: string,
  token: string | undefined,
  path: string,
  init: { method: string; body?: unknown } = { method: "GET" },
): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl.replace(/\/$/, "")}${path}`)
    const isHttps = url.protocol === "https:"
    const options: RequestOptions = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: init.method,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      timeout: DEFAULT_TIMEOUT,
    }

    const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
      let data = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => (data += chunk))
      res.on("end", () => {
        resolve({
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          status: res.statusCode ?? 0,
          json: () => {
            try {
              return Promise.resolve(JSON.parse(data))
            } catch {
              return Promise.resolve({})
            }
          },
        })
      })
    })

    req.on("error", reject)
    req.on("timeout", () => {
      req.destroy()
      reject(new Error("timeout"))
    })

    if (init.body) {
      req.write(JSON.stringify(init.body))
    }
    req.end()
  })
}

export interface BridgeSendResult {
  ok: boolean
  runId?: string
  responseText?: string
  processing?: boolean
  retryable?: boolean
}

/** Resolved session from BFF /api/sessions POST. */
interface BffSessionResult {
  key?: string
  sessionId?: string
  existing?: boolean
}

@Injectable()
export class HelpDeskBridgeService {
  private readonly logger = new Logger(HelpDeskBridgeService.name)
  private readonly baseUrl: string
  private readonly token: string | undefined

  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly gerenteAgentes?: GerenteAgentesService,
  ) {
    this.baseUrl = this.configService.get<string>("OPENCLAW_CONSOLE_URL") || ""
    this.token = this.configService.get<string>("OPENCLAW_CONSOLE_TOKEN")
  }

  /** Verifica se a ponte está configurada. */
  isConfigured(): boolean {
    return Boolean(this.baseUrl)
  }

  /**
   * Resolve ou cria uma sessão no BFF para o agente informado.
   * Chave: `agent:{agenteId}:{chatKey}` onde chatKey = projetoId_hash.
   */
  async resolveSession(input: {
    agenteId: string
    usuarioId: number
    projetoId: number
    model?: string
  }): Promise<{ sessionKey: string; existing: boolean; novaConfirmada: boolean }> {
    const chatKey = `${input.projetoId}_${input.usuarioId}`
    const key = `agent:${input.agenteId}:${chatKey}`

    try {
      const existing = await this.sessaoJaExiste(key)
      const res = await bffFetch(this.baseUrl, this.token, "/api/sessions", {
        method: "POST",
        body: {
          key,
          agentId: input.agenteId,
          label: `helpdesk:${input.projetoId}:${input.usuarioId}`,
          // O prompt de atendimento NUNCA viaja no provisionamento: ele é
          // prefixado na primeira mensagem do usuário pelo service.
          ...(input.model ? { model: input.model } : {}),
        },
      })

      if (res.ok) {
        const data = await res.json() as BffSessionResult
        const sessionExisting = existing || Boolean(data.existing)
        return {
          sessionKey: data.key ?? key,
          existing: sessionExisting,
          // Confirmação real de criação: o POST /api/sessions respondeu ok
          // (ou descreveu) e a sessão não existia antes. `existing:false` nos
          // fallbacks abaixo NÃO é confirmação — podem ser falhas de rede.
          novaConfirmada: !sessionExisting,
        }
      }
      this.logger.warn(`resolveSession fallback: status=${res.status}`)
      return { sessionKey: key, existing: false, novaConfirmada: false }
    } catch (err) {
      this.logger.warn(`resolveSession failed: ${err}`)
      return { sessionKey: key, existing: false, novaConfirmada: false }
    }
  }

  private async sessaoJaExiste(key: string): Promise<boolean> {
    try {
      const query = new URLSearchParams({ key })
      const res = await bffFetch(this.baseUrl, this.token, `/api/sessions/describe?${query.toString()}`)
      if (!res.ok) return false
      const data = await res.json() as Record<string, unknown>
      return data.status !== "not_found" && data.exists !== false
    } catch {
      return false
    }
  }

  async resolverPromptAtendimento(): Promise<string> {
    try {
      const text = await this.gerenteAgentes?.resolverPromptAtendimentoHelpDesk()
      if (text) return text
    } catch (error) {
      this.logger.warn(`Prompt HelpDesk persistido indisponível: ${error}`)
    }
    return HELPDESK_AGENT_INSTRUCTIONS
  }

  /**
   * Monta o texto de envio:
   * - TODA mensagem recebe a linha canônica `[USUÁRIO LOGADO: <nome>]` antes
   *   do texto do usuário (sobrevive à rotação de sessão do console — a regra
   *   11 do prompt de atendimento instrui o agente a tratar o cliente pelo
   *   nome desse bloco);
   * - na 1ª mensagem, as instruções de atendimento continuam prefixadas
   *   ANTES do bloco de identificação (formato do bloco inalterado).
   */
  prefixarInstrucoes(
    instrucoes: string | undefined,
    textoUsuario: string,
    primeiraMensagem: boolean,
    nomeUsuarioLogado?: string | null,
  ): string {
    const instrucoesLimpas = (instrucoes ?? "").trim()
    const ident = linhaUsuarioLogado(nomeUsuarioLogado)
    if (!primeiraMensagem || !instrucoesLimpas) return `${ident}\n\n${textoUsuario}`
    return `[INSTRUÇÕES DE ATENDIMENTO]\n${instrucoesLimpas}\n\n${ident}\n\n${textoUsuario}`
  }

  /**
   * Envia mensagem ao agente via BFF. Implementa fallback em cadeia:
   * tenta cada modelo da cadeia; se falhar, tenta o próximo.
   */
  async sendWithChain(input: {
    sessionKey: string
    text: string
    modelChain: Array<{ modelo: string }>
    cursor?: string | null
  }): Promise<BridgeSendResult> {
    for (const entry of input.modelChain) {
      try {
        this.logger.log(
          `Tentando agente ${entry.modelo} para sessionKey=${input.sessionKey}`,
        )

        const agentId = extractAgentId(input.sessionKey)
        const res = await bffFetch(this.baseUrl, this.token, "/api/chat/send", {
          method: "POST",
          body: {
            sessionKey: input.sessionKey,
            message: input.text,
            ...(agentId ? { agentId } : {}),
          },
        })

        if (res.ok) {
          const data = await res.json() as Record<string, unknown>
          const runId = typeof data.runId === "string" ? data.runId : undefined
          const responseText = await this.aguardarResposta(input.sessionKey, input.cursor ?? null, input.text)
          if (responseText === undefined) {
            this.logger.warn(`Execução ${runId ?? "sem-id"} ainda está sem resposta textual`)
            return { ok: true, runId, processing: true, retryable: true }
          }
          this.logger.log(`Resposta de ${entry.modelo}: ok=true`)
          return {
            ok: true,
            runId,
            responseText,
            retryable: false,
          }
        }

        this.logger.warn(
          `${entry.modelo} retornou status=${res.status}, tentando próximo...`,
        )
      } catch (err) {
        this.logger.warn(`${entry.modelo} falhou (${err}), tentando próximo...`)
      }
    }

    this.logger.error(`Todos os modelos da cadeia falharam para ${input.sessionKey}`)
    return { ok: false, retryable: false }
  }

  /**
   * R1 (tarefa «HelpDesk: validacao/fallback do agente na sessao...» — classe
   * «Administrador Global», incidente 2026-12-18): checagem barata e NUNCA
   * bloqueante da existência de um identificador de agente no console BFF.
   *
   * Por que `GET /api/sessions/describe?key=<sessionKey>` e NÃO
   * `GET /api/agents`: a tarefa mandava investigar por que `/api/agents` passou
   * a responder HTTP 401 `Invalid or missing access token` com o mesmo
   * OPENCLAW_CONSOLE_TOKEN que `/api/chat/send` e sessions aceitam desde
   * ~20:22Z de 2026-12-18. Re-testado manualmente em serveria localhost:6280
   * (mesmo token, curl + header Authorization) em 2026-12-18:
   *   - GET /api/agents → HTTP 200 `{"agents":[...]}` (o relato de 401 não se
   *     reproduziu; causa exata não documentada nem acessível daqui);
   *   - describe(key=agent:biblioteca-global:__probe__) → HTTP 404 JSON
   *     estruturado `{"error":{"code":"NOT_FOUND",...}}`;
   *   - describe(key="agent:Administrador Global:__probe__") → idem 404 —
   *     ou seja, um agente INVÁLIDO também responde NOT_FOUND quando a sessão
   *     não existe, então NÃO há sinal negativo confiável via describe para
   *     «agente inexistente».
   * Conclusão: qualquer resposta negativa (4xx/5xx/rede/timeout) é tratada como
   * "não sei ⇒ seguir" e apenas logada; o gate duro contra identificadores
   * inválidos fica na regex mínima do chokepoint (`SLUG_AGENTE_REGEX`,
   * helpdesk.service.ts), que decide sem depender desta consulta. Este método
   * existe para registrar no log evidências de indisponibilidade do console /
   * identificador suspeito sem jamais transformar envio em erro.
   */
  /**
   * @param sessionKeyChave Opcional — quando o chamador já tem a chave REAL da
   *   sessão (formato canônico `agent:<agente>:<projetoId>_<usuarioId>`), ela é
   *   usada no probe; senão cai na chave sintética de namespace dedicado. Com a
   *   chave real, um NOT_FOUND do console também prova que não há sessão ativa —
   *   mas como isso NÃO distingue «agente inexistente» de «sessão ainda não criada»,
   *   segue sempre como válido (nunca bloqueante). Únicos sinais negativos aceitos:
   *   códigos explícitos de agente inexistente no corpo JSON.
   */
  async agenteExisteNoConsole(agenteId: string, sessionKeyChave?: string): Promise<boolean> {
    try {
      const query = new URLSearchParams({ key: sessionKeyChave ?? `agent:${agenteId}:__helpdesk_probe__` })
      const res = await bffFetch(this.baseUrl, this.token, `/api/sessions/describe?${query.toString()}`)
      if (!res.ok) {
        // Nunca bloqueante: identificador segue válido para o fluxo, só registra.
        this.logger.warn(`[helpdesk] probe de agente '${agenteId}' indisponível (status=${res.status}) — seguindo como válido.`)
        return true
      }
      const data = await res.json() as Record<string, unknown>
      const codigoErro =
        typeof data.error === "object" && data.error !== null
          ? String((data.error as Record<string, unknown>).code ?? "")
          : ""
      if (codigoErro === "AGENT_NOT_FOUND" || codigoErro === "UNKNOWN_AGENT") {
        // Única evidência negativa confiável que o console poderia dar sobre o
        // AGENTE (hoje NÃO observada — describe só conhece NOT_FOUND de SESSÃO).
        return false
      }
      // Sessão existente, NOT_FOUND de sessão ou qualquer outro 2xx ⇒ sem sinal
      // negativo sobre o agente → seguir como válido (nunca bloqueante).
      return true
    } catch (err) {
      this.logger.warn(`[helpdesk] probe de agente '${agenteId}' falhou (${err}) — seguindo como válido.`)
      return true
    }
  }

  async sessaoEmProcessamento(sessionKey: string): Promise<boolean> {
    try {
      const query = new URLSearchParams({ key: sessionKey })
      const res = await bffFetch(this.baseUrl, this.token, `/api/sessions/describe?${query.toString()}`)
      if (!res.ok) return false
      const data = await res.json() as Record<string, unknown>
      return data.status === "running" || data.status === "processing"
    } catch {
      return true
    }
  }

  /**
   * `chat.send` retorna somente o runId. A resposta textual chega depois no
   * histórico da sessão, portanto aguardamos a resposta correlacionada
   * POSICIONALMENTE à mensagem enviada (âncora = texto enviado), com o cursor
   * usado apenas para dedup — ids do console são aleatórios, não ordenáveis.
   */
  private async aguardarResposta(sessionKey: string, cursor: string | null, pergunta?: string | null): Promise<string | undefined> {
    const deadline = Date.now() + 30_000

    while (Date.now() < deadline) {
      const response = await this.obterRespostaPorCursor(sessionKey, cursor, pergunta)
      if (response !== undefined) return response

      await new Promise<void>((resolve) => setTimeout(resolve, 500))
    }

    return undefined
  }

  /**
   * Busca histórico de mensagens via BFF. Retorna id e role FIEL de cada
   * mensagem (assistant/user/system/qualquer outro) — role desconhecido NÃO
   * é mapeado para "agent".
   */
  async getHistory(input: {
    sessionKey: string
    limit?: number
    offset?: number
  }): Promise<ConsoleMessage[]> {
    const query = new URLSearchParams({ sessionKey: input.sessionKey })
    if (input.limit != null) query.set("limit", String(input.limit))
    if (input.offset != null) query.set("offset", String(input.offset))

    try {
      const res = await bffFetch(this.baseUrl, this.token, `/api/chat/history?${query.toString()}`, {
        method: "GET",
      })

      if (res.ok) {
        const data = await res.json()
        const arr = Array.isArray(data) ? data : ((data as Record<string, unknown>).messages ?? []) as Array<Record<string, unknown>>
        const mapped: ConsoleMessage[] = []
        for (const m of arr) {
          const text = typeof m.content === "string" ? m.content : typeof m.text === "string" ? m.text : ""
          const role = typeof m.role === "string" ? m.role : ""
          const id = typeof m.id === "string" ? m.id : typeof m.runId === "string" ? m.runId : ""
          mapped.push({ id, role, text })
        }
        return mapped
      }
      this.logger.warn(`history failed: status=${res.status}`)
    } catch (err) {
      this.logger.warn(`history failed: ${err}`)
    }
    return []
  }

  /**
   * Correlação POSICIONAL (ver `correlacionarRespostaNoHistorico`): a resposta
   * é a primeira `assistant` válida depois da última pergunta do usuário no
   * histórico do console. O cursor é usado SOMENTE para dedup — ids do
   * OpenClaw são hex aleatório (`randomUUID().slice(0,8)`), nunca comparados
   * lexicograficamente. Sem match ou texto inválido → undefined.
   */
  async obterRespostaPorCursor(sessionKey: string, cursor: string | null | undefined, pergunta?: string | null): Promise<string | undefined> {
    const history = await this.getHistory({ sessionKey, limit: 100 })
    return correlacionarRespostaNoHistorico(history, cursor, pergunta)
  }

  /**
   * Verifica se o histórico do console ainda não contém nenhuma mensagem de
   * usuário — usado para detectar a PRIMEIRA mensagem da sessão quando o
   * cursor persistido está vazio.
   */
  async temMensagensDeUsuario(sessionKey: string): Promise<boolean> {
    const estado = await this.estadoHistoricoConsole(sessionKey)
    return estado === "com_mensagens"
  }

  /**
   * Estado ternário do histórico do console: `com_mensagens` quando há
   * mensagem de usuário real (histórico obtido com sucesso), `vazio` quando o
   * histórico foi obtido com sucesso mas não contém usuário, e `indisponivel`
   * quando o histórico NÃO pôde ser obtido (falha de rede/status != 200) —
   * esses dois últimos casos não podem ser confundidos entre si.
   */
  async estadoHistoricoConsole(sessionKey: string): Promise<EstadoHistoricoConsole> {
    try {
      const query = new URLSearchParams({ sessionKey, limit: "100" })
      const res = await bffFetch(this.baseUrl, this.token, `/api/chat/history?${query.toString()}`, {
        method: "GET",
      })
      if (!res.ok) {
        this.logger.warn(`estadoHistoricoConsole: status=${res.status}`)
        return "indisponivel"
      }
      const data = await res.json()
      const arr = Array.isArray(data) ? data : ((data as Record<string, unknown>).messages ?? []) as Array<Record<string, unknown>>
      const temUsuario = arr.some((m) => {
        const role = typeof m.role === "string" ? m.role : ""
        const text = typeof m.content === "string" ? m.content : typeof m.text === "string" ? m.text : ""
        return role === "user" && text.trim().length > 0
      })
      return temUsuario ? "com_mensagens" : "vazio"
    } catch (err) {
      this.logger.warn(`estadoHistoricoConsole: ${err}`)
      return "indisponivel"
    }
  }

  /** Aborta uma sessão ativa no BFF. */
  async abort(input: { sessionKey: string }): Promise<void> {
    try {
      await bffFetch(this.baseUrl, this.token, "/api/chat/abort", {
        method: "POST",
        body: {
          sessionKey: input.sessionKey,
          agentId: extractAgentId(input.sessionKey),
        },
      })
    } catch {
      /* abort é best-effort */
    }
  }

  /** Renomeia a sessão no BFF. */
  async renameSession(input: {
    sessionKey: string
    agentId: string
    label: string
  }): Promise<void> {
    try {
      await bffFetch(this.baseUrl, this.token, "/api/sessions", {
        method: "PATCH",
        body: { key: input.sessionKey, agentId: input.agentId, label: input.label },
      })
    } catch {
      /* rename é estético */
    }
  }
}

function extractAgentId(sessionKey: string): string | undefined {
  if (!sessionKey.startsWith("agent:")) return undefined
  return sessionKey.split(":")[1] || undefined
}
