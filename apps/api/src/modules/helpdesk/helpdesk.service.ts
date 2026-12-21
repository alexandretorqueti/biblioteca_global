/**
 * helpdesk.service.ts — Lógica de negócio do HelpDesk.
 *
 * Orquestra persistência (core db via ProjectDbFactory), resolução de agente
 * do projeto (projetosCaptados.agenteId + project_model_selection) e ponte com o
 * BFF OpenClaw (HelpDeskBridgeService).
 */
import { Injectable, Inject, Logger, Optional, type OnModuleInit } from "@nestjs/common"
import { eq, desc, asc, and, or, like, sql } from "drizzle-orm"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import * as coreSchema from "../../../../../database/schema"
import { agentes, projetosCaptados, tarefas, tarefaEventos, taskRuntimeFacts, subtarefas } from "../../../../../projects/gerenteagentes/schema"
import { HelpDeskBridgeService, linhaUsuarioLogado } from "./helpdesk.bridge"
import { RealtimeService } from "../realtime/realtime.service"
import { type CasoConformidadeContrato } from "@biblioteca-global/shared"
import { EnvService } from "../../config/env.service"
import { GerenteAgentesService } from "../../../../../projects/gerenteagentes/api/gerenteagentes.service"
import { TransbordoNotifier, type TransbordoResumo } from "../transbordo/transbordo.notifier"
import { TransbordoService } from "../transbordo/transbordo.service"
import { ehRespostaInvalida } from "./helpdesk.bridge"
import {
  extrairContratoTarefa,
  TEXTO_FALHA_TAREFA_DRAFT,
  textoConfirmacaoTarefa,
  MOTIVO_TAREFA_DRAFT_PROJETO_NAO_CADASTRADO,
  textoReutilizacaoTarefa,
  normalizarTituloTarefa,
  PROMPT_RETRY_CONTRATO_TAREFA,
  tituloFallbackTarefa,
  SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE,
  type ContratoTarefaHelpDesk,
} from "./helpdesk-tarefa-contrato"
import { ehSolicitacaoAlteracao } from "./helpdesk-intencao-alteracao"
import { classificarIntencaoAlteracaoLlm, type VereditoClassificadorIntencao } from "./helpdesk-classificador-intencao"

/**
 * Assinatura do vereditor de intenção por LLM pequeno (tarefa
 * helpdesk-classifier-intencao-llm-1, subtarefa 2; ampliado pela tarefa
 * helpdesk-classificador-desligado-1 com o valor interno `desligado`):
 * recebe a pergunta âncora e devolve `sim` | `nao` | `indisponivel` |
 * `desligado` — NUNCA lança (contrato de `classificarIntencaoAlteracaoLlm`).
 * Injetável via construtor (mesmo
 * padrão do `reconcilerConfig`) para as specs mockarem sem LLM real.
 */
export type ClassificadorIntencaoFn = (texto: string) => Promise<VereditoClassificadorIntencao>

const { helpdeskSessoes: helpDeskSessionTable, helpdeskMensagens: helpDeskMessageTable, projetos: projectTable, usuarios: userTable } = coreSchema
/** O catálogo de agentes/modelos do GerenteAgentes vive em projeto_640. */
const GERENTE_AGENTES_PROJECT_ID = 640

/** Intervalo do reconciler server-side (ms). */
const RECONCILER_INTERVAL_MS = 5_000
/** Teto do reconciler server-side (ms). */
const RECONCILER_TETO_MS = 5 * 60_000
/** Intervalo do polling no MODO ESTENDIDO (console em execução — corridas longas). */
const RECONCILER_EXTENDED_INTERVAL_MS = 12_500
/** Teto ABSOLUTO de wall-clock do modo estendido (default 30min — nunca roda indefinidamente). */
const RECONCILER_TETO_ABSOLUTO_MS = 30 * 60_000

/** Configuração injetável do reconciler (tests e produção via construtor). */
export type ReconcilerConfig = {
  intervalMs: number
  tetoMs: number
  extendedIntervalMs?: number
  tetoAbsolutoMs?: number
}

/**
 * Defaults de produção: teto-base de 5min (contagem) + modo estendido até
 * teto ABSOLUTO de 30min enquanto o console reportar execução em andamento
 * (incidente 2026-12-10: corrida de ~15min estourou o teto-base e a resposta
 * só entrou via re-ingestão do /status).
 */
export const RECONCILER_DEFAULTS: Required<ReconcilerConfig> = {
  intervalMs: RECONCILER_INTERVAL_MS,
  tetoMs: RECONCILER_TETO_MS,
  extendedIntervalMs: RECONCILER_EXTENDED_INTERVAL_MS,
  tetoAbsolutoMs: RECONCILER_TETO_ABSOLUTO_MS,
}

/**
 * Janela da reidratação de reconcilers no boot: só sessões cuja última
 * mensagem `user` no core chegou há menos que isso são reidratadas (cobre
 * deploy/restart no meio do processamento sem ressuscitar sessões antigas).
 * Janela ampliada para 35min (> teto absoluto de corridas longas ~30min) para
 * que deploy/restart no meio de uma corrida longa não orfe a sessão.
 */
export const REIDRATACAO_JANELA_MS = 35 * 60_000

/**
 * Mensagem de sistema inserida imediatamente antes de uma resposta ingerida
 * que pertence a um TURNO ANTERIOR ao da última pergunta do usuário — evita
 * presentation de resposta antiga como resposta da pergunta atual.
 */
export const TEXTO_MENSAGEM_REPROCESSAMENTO =
  "Reprocessamento: a resposta registrada abaixo foi gerada em um turno anterior ao da sua última mensagem e chegou após o encerramento daquele turno. Ela não é uma resposta da sua última pergunta."

/** Escapa curingas do LIKE (MySQL usa backslash como escape default). */
function likePrefixEscape(texto: string): string {
  return texto.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")
}

/**
 * Critério MÍNIMO de slug válido de agente OpenClaw (tarefa R1 — classe
 * «Administrador Global», incidente 2026-12-18): nomes com espaço ou maiúscula
 * são SEMPRE inválidos — o console BFF normaliza a key (`agent:<nome>` →
 * `agent:<slug>`) e rejeita sessões cujo agentId não bate:
 * `POST /api/sessions` devolve HTTP 500 `"sessions.create key agent (...) does
 * not match agentId (...)"`, travando TODA a cadeia de modelos sem resposta.
 * Regex idêntica à da especificação da tarefa.
 */
export const SLUG_AGENTE_REGEX = /^[a-z0-9][a-z0-9._-]*$/

@Injectable()
export class HelpDeskService implements OnModuleInit {
  private readonly logger = new Logger(HelpDeskService.name)
  private readonly defaultAgentId = "biblioteca-global"
  /** Guarda contra reconcilers duplicados por sessão. */
  private readonly reconcilersAtivos = new Set<number>()

  constructor(
    @Inject(PROJECT_DB_FACTORY) private readonly factory: ProjectDbFactory,
    @Inject(CORE_DB) private readonly coreDb: CoreDb,
    private readonly bridge: HelpDeskBridgeService,
    @Optional() private readonly gerenteAgentes?: GerenteAgentesService,
    @Optional() private readonly realtime?: RealtimeService,
    @Optional() private readonly transbordo?: TransbordoService,
    @Optional() private readonly transbordoNotifier?: TransbordoNotifier,
    @Optional() reconcilerConfig?: ReconcilerConfig,
    // Vereditor de intenção por LLM pequeno (subtarefa 2 — tarefa 1258):
    // parâmetro OPCIONAL no final (mesmo padrão do `reconcilerConfig`) — a
    // ordem posicional dos argumentos anteriores fica INTACTA para as specs
    // existentes. Quando ausente, o default é a chamada real via `EnvService`
    // (@Inject opcional — specs que não o passam ficam com `undefined` e o
    // default produz `desligado` SEM HTTP (URL vazia/ausente ⇒ sem nenhuma
    // chamada), tratado pelo comportamento pré-1258: só o regex cria draft.
    // `classificarIntencaoAlteracaoLlm` NUNCA lança.
    // (Resolução de conflito do rebase sobre a base 2026-12-10: o tipo
    // posicional do `reconcilerConfig` era literal inline nesta branch e
    // passou a `ReconcilerConfig` nomeado na base — estruturalmente idêntico.)
    @Optional() @Inject(EnvService) private readonly env?: EnvService,
    @Optional() private readonly classificadorIntencao?: ClassificadorIntencaoFn,
  ) {
    this._reconcilerConfig = reconcilerConfig
    this.realtime?.setHelpDeskSnapshotProvider(async ({ sessionId, userId, projectId }) => {
      const history = await this.obterHistorico(sessionId, userId)
      if (history.sessao.usuarioId !== userId || history.sessao.projetoId !== projectId) return null
      return {
        sessaoId: sessionId,
        usuarioId: userId,
        projetoId: projectId,
        mensagens: history.mensagens,
      }
    })
  }

  private async getCoreDb(): Promise<CoreDb> {
    return this.coreDb
  }

  private _reconcilerConfig?: ReconcilerConfig
  private get reconcilerConfigValue(): Required<ReconcilerConfig> {
    const base = this._reconcilerConfig ?? RECONCILER_DEFAULTS
    return {
      intervalMs: base.intervalMs,
      tetoMs: base.tetoMs,
      extendedIntervalMs: base.extendedIntervalMs ?? RECONCILER_EXTENDED_INTERVAL_MS,
      tetoAbsolutoMs: base.tetoAbsolutoMs ?? RECONCILER_TETO_ABSOLUTO_MS,
    }
  }

  /**
   * Resolve o vereditor de intenção (subtarefa 2 — tarefa 1258): o injetado
   * (specs) tem precedência; senão o default é a chamada real
   * `classificarIntencaoAlteracaoLlm` com os valores do `EnvService`
   * (getters opcionais com defaults seguros — nunca quebram o boot; URL
   * vazia gera `desligado` SEM HTTP — tarefa helpdesk-classificador-
   * desligado-1). Env ausente (construção sem injeção fora do runtime Nest)
   * ⇒ também `desligado`: comportamento pré-1258, só o regex cria draft;
   * falhas transientes continuam em `indisponivel` (caminho conservador).
   */
  private resolverClassificadorIntencao(): ClassificadorIntencaoFn {
    if (this.classificadorIntencao) return this.classificadorIntencao
    const env = this.env
    return (texto: string) =>
      classificarIntencaoAlteracaoLlm(texto, {
        url: env?.helpdeskClassifierUrl ?? "",
        model: env?.helpdeskClassifierModel ?? "helpdesk-classifier-intencao-llm-1",
        timeoutMs: env?.helpdeskClassifierTimeoutMs ?? 3000,
        // Uma linha de DEBUG por chamada (latência + veredito) — tarefa
        // pós-deploy c906da0f: o mecanismo `onResultado` do classificador é
        // anti-throw e dispara em TODOS os vereditos, inclusive `desligado`
        // (latência ~0, sem HTTP — observável exatamente do estado atual do
        // deploy). Formato curto e estável para grep nos logs do container.
        onResultado: ({ veredito, latenciaMs }) =>
          this.logger.debug(`classificador_intencao veredito=${veredito} latenciaMs=${latenciaMs}`),
      })
  }

  // ===========================================================================
  // SESSÃO
  // ===========================================================================

  /** Cria ou retoma sessão: retorna sessaoId + agenteId do projeto. */
  async criarOuRetomarSessao(input: {
    usuarioId: number
    projetoId: number
  }): Promise<{ ok: true; sessaoId: number; agenteId: string }> {
    const db = await this.getCoreDb()

    const [existing] = await db
      .select()
      .from(helpDeskSessionTable)
      .where(and(
        eq(helpDeskSessionTable.usuarioId, input.usuarioId),
        eq(helpDeskSessionTable.projetoId, input.projetoId),
      ))
      .orderBy(desc(helpDeskSessionTable.updatedAt))
      .limit(1)

    if (existing && existing.status === "active") {
      return { ok: true, sessaoId: existing.id, agenteId: existing.agenteId }
    }

    const agenteId = await this.resolverAgenteDoProjeto(input.projetoId)

    const [inserted] = await db
      .insert(helpDeskSessionTable)
      .values({
        usuarioId: input.usuarioId,
        projetoId: input.projetoId,
        agenteId,
        status: "active",
      })
      .$returningId()

    if (!inserted) throw new Error("Falha ao criar sessão HelpDesk")

    this.logger.log(`Sessão HelpDesk criada u=${input.usuarioId} p=${input.projetoId} agente=${agenteId}`)
    return { ok: true, sessaoId: inserted.id, agenteId }
  }

  /** Obtém a sessão ativa (para verificação rápida). */
  async obterSessaoAtiva(input: { usuarioId: number; projetoId: number }): Promise<
    | { ok: true; sessaoId: number; agenteId: string; projetoId: number }
    | { ok: false; reason: "not_found" }
  > {
    const db = await this.getCoreDb()

    const [existing] = await db
      .select({
        id: helpDeskSessionTable.id,
        agenteId: helpDeskSessionTable.agenteId,
        projetoId: helpDeskSessionTable.projetoId,
        status: helpDeskSessionTable.status,
      })
      .from(helpDeskSessionTable)
      .where(and(
        eq(helpDeskSessionTable.usuarioId, input.usuarioId),
        eq(helpDeskSessionTable.projetoId, input.projetoId),
      ))
      .orderBy(desc(helpDeskSessionTable.updatedAt))
      .limit(1)

    if (!existing || existing.status !== "active") {
      return { ok: false, reason: "not_found" }
    }
    return { ok: true, sessaoId: existing.id, agenteId: existing.agenteId, projetoId: existing.projetoId }
  }

  // ===========================================================================
  // ENVIO DE MENSAGEM
  // ===========================================================================

  /** Envia mensagem ao agente do projeto e persiste resposta. */
  async enviarMensagem(input: {
    sessaoId: number
    text: string
    usuarioId: number
    projetoId: number
  }): Promise<{ ok: boolean; messageId?: string; processing?: boolean; reason?: "offline" | "session_not_found" | "chat_closed"; retryable?: boolean }> {
    const db = await this.getCoreDb()

    const [sessao] = await db
      .select()
      .from(helpDeskSessionTable)
      .where(eq(helpDeskSessionTable.id, input.sessaoId))
      .limit(1)

    if (!sessao || sessao.status !== "active") {
      return { ok: false, reason: "session_not_found" }
    }

    if (sessao.usuarioId !== input.usuarioId || sessao.projetoId !== input.projetoId) {
      return { ok: false, reason: "session_not_found" }
    }

    if (await this.sessaoEmTransbordo(input.sessaoId)) {
      return { ok: false, reason: "chat_closed" }
    }

    // Persiste mensagem do usuário ANTES de enviar ao agente
    const [userMessage] = await db.insert(helpDeskMessageTable).values({
      sessaoId: input.sessaoId,
      role: "user",
      text: input.text.trim(),
    }).$returningId()
    if (userMessage) this.publicarMensagem(sessao.projetoId, input.usuarioId, input.sessaoId, userMessage.id, "user", input.text.trim())

    if (!this.bridge.isConfigured()) {
      return { ok: false, reason: "offline" }
    }

    // projetoId opcional no chokepoint (R1): entra apenas no WARN de fallback,
    // nunca na decisão — chamada com 1 argumento permanece válida para specs.
    const agenteId = await this.resolverIdentificadorOpenClaw(sessao.agenteId, sessao.projetoId)
    const modelChain = await this.obterCadeiaModelos(sessao.projetoId, "analysis")
    if (modelChain.length === 0) {
      return { ok: false, reason: "offline" }
    }

    // Resolve/cria sessão no BFF
    const resolved = await this.bridge.resolveSession({
      agenteId,
      usuarioId: input.usuarioId,
      projetoId: sessao.projetoId,
      model: modelChain[0]?.modelo,
    })

    // Detecção da PRIMEIRA mensagem — INDEPENDENTE do cursor do core.
    // Cursor velho de uma sessão anterior (incidente 2026-12-10: helpdesk 9,
    // projeto 8509, cursor `59d119b3`) impedia a reinjeção do prefixo quando a
    // sessão do console era ROTACIONADA: o console novo não tinha nenhuma
    // mensagem de usuário, mas `!cursorAtual` tornava a conjunção falsa e o
    // agente atendia sem as [INSTRUÇÕES DE ATENDIMENTO]. Regra:
    // - prefixa quando o histórico REAL do console está CONFIRMADAMENTE vazio
    //   (sessão rotacionada/nova) OU quando o resolveSession confirma criação
    //   da sessão (`novaConfirmada` — só no caminho res.ok);
    // - NÃO prefixa quando o histórico tem mensagens de usuário confirmadas
    //   (continuidade) nem quando está `indisponivel` com cursor preenchido
    //   (comportamento conservador anti-duplicidade).
    const cursorAtual = (sessao.ultimoConsoleMessageId ?? "").trim()
    const estadoHistorico = await this.bridge.estadoHistoricoConsole(resolved.sessionKey)
    const primeiraMensagem =
      estadoHistorico === "vazio" ||
      (resolved.novaConfirmada === true && estadoHistorico !== "com_mensagens")
    const textoParaEnviar = this.bridge.prefixarInstrucoes(
      await this.bridge.resolverPromptAtendimento(),
      input.text.trim(),
      primeiraMensagem,
      // Identidade server-side: nome do usuário da sessão validada (NUNCA do
      // payload do widget/client). Fallback 'Cliente' sem registro.
      await this.obterNomeUsuarioLogado(sessao.usuarioId),
    )

    // Fallback em cadeia de modelos
    const sendResult = await this.bridge.sendWithChain({
      sessionKey: resolved.sessionKey,
      text: textoParaEnviar,
      modelChain,
      cursor: cursorAtual || null,
    })

    if (sendResult.ok) {
      if (sendResult.processing) {
        this.realtime?.publicarHelpDesk({ projectId: sessao.projetoId, userId: input.usuarioId, sessionId: input.sessaoId, type: "helpdesk.processing.changed", payload: { processing: true, responded: false } })
        // Reconciler server-side: persiste + publica MESMO com widget fechado.
        this.agendarReconciler({ id: sessao.id, projetoId: sessao.projetoId, usuarioId: sessao.usuarioId }, input.usuarioId, resolved.sessionKey, cursorAtual || null)
        return { ok: true, messageId: sendResult.runId, processing: true }
      }
      const persistida = await this.persistirRespostaAgente({
        sessaoId: input.sessaoId,
        sessionKey: resolved.sessionKey,
        cursor: cursorAtual || null,
        usuarioId: input.usuarioId,
      })
      if (!persistida.ok) {
        // Resposta inválida/ausente: mantém processing para o reconciler.
        this.realtime?.publicarHelpDesk({ projectId: sessao.projetoId, userId: input.usuarioId, sessionId: input.sessaoId, type: "helpdesk.processing.changed", payload: { processing: true, responded: false } })
        this.agendarReconciler({ id: sessao.id, projetoId: sessao.projetoId, usuarioId: sessao.usuarioId }, input.usuarioId, resolved.sessionKey, cursorAtual || null)
        return { ok: true, messageId: sendResult.runId, processing: true }
      }
      return { ok: true, messageId: sendResult.runId }
    }

    // R2 (feedback de indisponibilidade): a cadeia inteira falhou (ex.: 500 do
    // console BFF em TODOS os modelos — incidente 6241 «Administrador Global»).
    // Sinal explícito via realtime para o widget sair do estado pendurado;
    // `motivo` é ADITIVO no payload de processing.changed e o evento novo só é
    // reconhecido por consumidores atualizados (default do discriminatedUnion).
    this.publicarAtendimentoIndisponivel(sessao.projetoId, input.usuarioId, input.sessaoId)
    return { ok: false, reason: "offline", retryable: false }
  }

  /**
   * R2: publica os DOIS sinais de indisponibilidade do atendimento:
   * - `helpdesk.processing.changed` com `{ processing:false, responded:false }`
   *   + campo ADITIVO `motivo` (payload antigo sem o campo continua válido);
   * - evento novo `helpdesk.atendimento_indisponivel` (consumidor antigo cai no
   *   default do discriminatedUnion e ignora; produtor antigo nunca o emite).
   *
   * Nunca lança: falha de publish não pode quebrar o fluxo principal.
   */
  private publicarAtendimentoIndisponivel(
    projetoId: number,
    usuarioId: number,
    sessaoId: number,
    motivo?: string,
  ): void {
    try {
      this.realtime?.publicarHelpDesk({
        projectId: projetoId,
        userId: usuarioId,
        sessionId: sessaoId,
        type: "helpdesk.processing.changed",
        payload: { processing: false, responded: false, ...(motivo ? { motivo } : {}) },
      })
      const eventPayload = { sessaoId, projetoId, timestamp: new Date().toISOString(), ...(motivo ? { motivo } : {}) }
      this.realtime?.publicarHelpDesk({ projectId: projetoId, userId: usuarioId, sessionId: sessaoId, type: "helpdesk.atendimento_indisponivel", payload: eventPayload })
    } catch (err) {
      this.logger.warn(`Falha ao publicar indisponibilidade do atendimento (sessao=${sessaoId}): ${String(err)}`)
    }
  }


  // ===========================================================================
  // PERSISTÊNCIA ÚNICA DA RESPOSTA DO AGENTE (síncrono, reconciler, /status)
  // ===========================================================================

  /**
   * ÚNICO ponto de persistência da resposta do agente:
   * - resolve por correlação POSICIONAL (resposta após a última pergunta
   *   persistida; cursor só para dedup — ids do console são aleatórios);
   * - filtra resposta vazia / "(no output)";
   * - evita dupla persistência da mesma resposta;
   * - atualiza o cursor da sessão;
   * - publica realtime (`helpdesk.message.created` + `helpdesk.processing.changed`).
   *
   * Retorna `{ ok: false }` quando não há resposta válida disponível.
   */
  async persistirRespostaAgente(input: {
    sessaoId: number
    sessionKey: string
    cursor: string | null
    usuarioId: number
  }): Promise<{ ok: boolean; messageId?: number; resposta?: string; reprocessada?: boolean; tarefa?: { id: number; externalId: string; status: string } | null }> {
    const db = await this.getCoreDb()

    const [sessao] = await db
      .select()
      .from(helpDeskSessionTable)
      .where(eq(helpDeskSessionTable.id, input.sessaoId))
      .limit(1)
    if (!sessao) return { ok: false }

    // Âncora da correlação posicional: a última pergunta persistida no core.
    // O console pode conter várias mensagens user; a resposta procurada é a
    // que sucede a pergunta que o usuário efetivamente fez (igualdade ou
    // sufixo — a primeira mensagem viaja com o prefixo de instruções).
    const [ultimaPerguntaCore] = await db
      .select({ text: helpDeskMessageTable.text })
      .from(helpDeskMessageTable)
      .where(and(
        eq(helpDeskMessageTable.sessaoId, input.sessaoId),
        eq(helpDeskMessageTable.role, "user"),
      ))
      .orderBy(desc(helpDeskMessageTable.id))
      .limit(1)
    const perguntaAncora = typeof ultimaPerguntaCore?.text === "string" ? ultimaPerguntaCore.text.trim() : ""

    const respostaBruta = await this.bridge.obterRespostaPorCursor(input.sessionKey, input.cursor, perguntaAncora || null)
    if (respostaBruta === undefined || ehRespostaInvalida(respostaBruta)) return { ok: false }

    // Reingestão de resposta tardia (subtarefa 1): se a última mensagem do
    // usuário no core JÁ é posterior à mensagem user do console correlacionada
    // à resposta, ou se o cursor persistido já cobria esse turno, ela pertence
    // a um TURNO ANTERIOR (chegou depois do encerramento daquele turno).
    // Persistimos normalmente, mas com indicação explícita de reprocessamento
    // — nunca como resposta da pergunta atual.
    const reprocessada = await this.ehTurnoAnterior(input.sessaoId, input.cursor, input.sessionKey, respostaBruta)

    // Ponto único de extração do bloco de contrato emitido pelo agente
    // (`criar_tarefa {...}`): vale para o caminho síncrono, reconciler e /status.
    const { textoVisivel, contrato, tokenPresente } = extrairContratoTarefa(respostaBruta)
    if (!textoVisivel) return { ok: false }

    // Guarda de idempotência por PREFIXO (LIKE), avaliada ANTES do contrato:
    // uma resposta já persistida (com ou sem sufixo de confirmação de tarefa /
    // prefixo de reprocessamento) nunca reavalia o contrato nem recria a tarefa
    // draft. O prefixo buscado é o texto visível puro — que antecede qualquer
    // sufixo no texto persistido — e a variante reprocessada em paralelo.
    const [jaPersistida] = await db
      .select({ id: helpDeskMessageTable.id, text: helpDeskMessageTable.text })
      .from(helpDeskMessageTable)
      .where(and(
        eq(helpDeskMessageTable.sessaoId, input.sessaoId),
        eq(helpDeskMessageTable.role, "agent"),
        or(
          like(helpDeskMessageTable.text, `${likePrefixEscape(textoVisivel)}%`),
          like(
            helpDeskMessageTable.text,
            `${likePrefixEscape(`${TEXTO_MENSAGEM_REPROCESSAMENTO}\n\n${textoVisivel}`)}%`,
          ),
        ),
      ))
      .limit(1)

    if (jaPersistida) {
      return { ok: true, messageId: jaPersistida.id, resposta: jaPersistida.text, reprocessada, tarefa: null }
    }

    // ── Vereditor de intenção por LLM pequeno (subtarefa 2 — tarefa
    // helpdesk-classifier-intencao-llm-1): UMA ÚNICA chamada por resposta
    // persistida, logo após o parse do contrato e ANTES do bloco de retry.
    // Consultado SOMENTE quando o regex trip-wire NÃO capturou
    // (`!ehSolicitacaoAlteracao`) e as guardas de sempre valem (sem contrato,
    // sem token, não reprocessada) — regex true NUNCA chama o classificador;
    // contrato válido NUNCA chama. Memorizado em `vereditoClassificador`
    // (mesma chamada alimenta o gate de retry, o fallback sem perda e a
    // métrica — sem dupla consulta entre eles).
    const regexIntencao = ehSolicitacaoAlteracao(perguntaAncora)
    let vereditoClassificador: VereditoClassificadorIntencao | null = null
    if (!contrato && !tokenPresente && !reprocessada && !regexIntencao) {
      vereditoClassificador = await this.resolverClassificadorIntencao()(perguntaAncora)
    }

    // Retry corretivo (subtarefa 3 — task helpdesk-contrato-garantias): quando
    // a resposta não contém NENHUM token de contrato e a pergunta é solicitação
    // clara de alteração, pede UMA única vez ao mesmo agente (mesma sessionKey)
    // que reemita a resposta final com a linha canônica. Guardas: máximo 1 retry
    // por resposta persistida (sem recursão — o resultado do retry nunca
    // re-dispara retry); não re-perguntar em turno encerrado (resposta
    // reprocessada); token presente mesmo inválido pertence a outro caso (o do
    // retry não dispara). O eco do retry NUNCA é persistido nem enviado ao core:
    // apenas o contrato recuperado alimenta o caminho canônico abaixo, e o
    // texto visível permanece o da resposta original. Sem contrato recuperado,
    // o fluxo segue exatamente como antes (entrada do fallback sem perda).
    //
    // Gate estendido (tarefa 1258, subtarefa 2): regex OU veredito === 'sim'.
    // Os vereditos `indisponivel` e `desligado` NÃO disparam retry:
    // indisponivel segue pelo caminho conservador (draft + métrica
    // classifier_indisponivel); desligado (URL não configurada) fica no
    // comportamento pré-1258 — sem draft nem retry; retry em massa a cada
    // consulta com o classificador fora do ar/desligado seria o custo evitado
    // por estas decisões (documentadas).
    let contratoRecuperado: ContratoTarefaHelpDesk | null = null
    if (!contrato && !tokenPresente && !reprocessada && (regexIntencao || vereditoClassificador === "sim")) {
      contratoRecuperado = await this.tentarRetryContrato(input.sessaoId, input.usuarioId, input.sessionKey, input.cursor, sessao.projetoId)
    }
    const contratoEfetivo = contrato ?? contratoRecuperado

    // Cria a tarefa draft ANTES de persistir: se falhar, a resposta é
    // persistida com um SUFIXO explícito de falha (TEXTO_FALHA_TAREFA_DRAFT)
    // — nunca em silêncio — e o usuário não perde o texto. A falha também
    // gera um evento consultável (helpdesk.tarefa_draft_falhou, subtarefa 3)
    // — hoje a perda da solicitação só aparece no log do container.
    //
    // Fallback sem perda (subtarefa 4 — task helpdesk-contrato-garantias):
    // persistindo sem contrato válido do agente (parser tolerante + retry
    // corretivo não recuperaram nada — incluindo o caso token-presente,
    // onde o retry não se aplica), a solicitação NUNCA pode se perder: se o
    // detector classifica a pergunta como solicitação de alteração, a tarefa
    // draft é criada pelo MESMO caminho canônico (criarTarefaDraft →
    // gerenteAgentes.criarTarefa) com titulo = primeira frase da pergunta
    // (`tituloFallbackTarefa`), descricao = só a pergunta original (texto da
    // tarefa; o texto visível NÃO entra — ajuste Helpdesk 2026-12-15), ator
    // `helpdesk:<projetoId>` e confirmação sufixada
    // com "(registrada automaticamente)". A guarda anti-duplicidade
    // (`localizarTarefaDraftExistente`) roda dentro de `criarTarefaDraft`
    // e cobre o fallback. Resposta reprocessada (turno anterior) NÃO cria:
    // a âncora não é a pergunta daquela resposta. Detector negativo (consulta
    // pura) → comportamento atual, nenhuma tarefa. Falha na criação → mesmo
    // comportamento 1177 (aviso + evento tarefa_draft_falhou).
    //
    // Gate estendido (tarefa 1258, subtarefa 2): `regex OU veredito sim OU
    // indisponivel` — o veredito do classificador LLM pequeno fecha a rede
    // sem furos do trip-wire regex (incidente 2026-12-10: «bug na tela...»
    // sem verbo imperativo escapou do regex). `indisponivel` entra pelo
    // caminho CONSERVADOR (draft criado como suspeito — falso-positivo é
    // apagável; falso-negativo, perder solicitação, não é) mas NÃO dispara
    // retry (ver comentário do gate acima).
    //
    // Refinamento (tarefa helpdesk-classificador-desligado-1): `desligado`
    // (URL vazia/ausente ⇒ SEM HTTP) NÃO entra no fallback — comportamento
    // pré-1258 restaurado para configuração não intencional: só o regex
    // `ehSolicitacaoAlteracao` cria draft. Era exatamente a task farm do
    // incidente 2026-12-18 («oi» → draft em projeto_640 com o deploy green
    // sem HELPDESK_CLASSIFIER_URL).
    let tarefa: { id: number; externalId: string; status: string } | null = null
    let textoConfirmacao = ""
    let falhaTarefaDraft = false
    const usaFallbackSemPerda = !contratoEfetivo && !reprocessada &&
      (regexIntencao || vereditoClassificador === "sim" || vereditoClassificador === "indisponivel")
    if (contratoEfetivo || usaFallbackSemPerda) {
      const resultado = contratoEfetivo
        ? await this.criarTarefaDraft(sessao.projetoId, contratoEfetivo.titulo, contratoEfetivo.descricao)
        : await this.criarTarefaDraft(
            sessao.projetoId,
            tituloFallbackTarefa(perguntaAncora, textoVisivel),
            perguntaAncora,
            SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE,
          )
      if ("motivoFalha" in resultado) {
        falhaTarefaDraft = true
        this.logger.warn(contratoEfetivo
          ? `Contrato de tarefa presente mas draft não foi criado; resposta persistida com aviso de falha (sessao=${input.sessaoId})`
          : `Fallback sem perda não conseguiu criar a tarefa draft; resposta persistida com aviso de falha (sessao=${input.sessaoId})`)
        this.publicarFalhaTarefaDraft(sessao, input.sessaoId, resultado.motivoFalha)
      } else {
        tarefa = resultado.tarefa
        textoConfirmacao = resultado.textoConfirmacao
      }
    }
    const sufixo = falhaTarefaDraft ? TEXTO_FALHA_TAREFA_DRAFT : textoConfirmacao
    const textoFinal = reprocessada
      ? `${TEXTO_MENSAGEM_REPROCESSAMENTO}\n\n${textoVisivel}${sufixo ? `\n\n${sufixo}` : ""}`
      : `${textoVisivel}${sufixo ? `\n\n${sufixo}` : ""}`
    const resposta = textoFinal.length > 10_000 ? textoFinal.slice(0, 10_000) : textoFinal

    const agentMessage = await db
      .insert(helpDeskMessageTable)
      .values({ sessaoId: input.sessaoId, role: "agent", text: resposta })
      .$returningId()
    const idMensagem = Array.isArray(agentMessage) ? agentMessage[0]?.id : (agentMessage as { id?: number } | null)?.id ?? null
    if (idMensagem) this.publicarMensagem(sessao.projetoId, input.usuarioId, input.sessaoId, idMensagem, "agent", resposta)

    // Atualiza o cursor: última id assistant já processada.
    const history = await this.bridge.getHistory({ sessionKey: input.sessionKey, limit: 100 })
    const ultimoId = [...history].reverse().find((m) => m.id)?.id ?? (input.cursor ?? "")
    if (ultimoId && ultimoId !== (sessao.ultimoConsoleMessageId ?? "")) {
      await db
        .update(helpDeskSessionTable)
        .set({ ultimoConsoleMessageId: ultimoId })
        .where(eq(helpDeskSessionTable.id, input.sessaoId))
    }

    this.realtime?.publicarHelpDesk({
      projectId: sessao.projetoId,
      userId: input.usuarioId,
      sessionId: input.sessaoId,
      type: "helpdesk.processing.changed",
      payload: { processing: false, responded: true },
    })

    // Métrica de conformidade do contrato (subtarefa 2 — task
    // helpdesk-contrato-garantias): UM evento por resposta efetivamente
    // persistida (a guarda de idempotência acima impede contagem dupla na
    // reingestão). Mede o CONTRATO emitido pelo agente — é independente de
    // `helpdesk.tarefa_draft_falhou`, que segue medindo a criação da tarefa.
    //
    // Extensão (tarefa 1258, subtarefa 2): no último ramo — sem contrato e sem
    // token (caso que antes era `contrato_ausente_intencao_alteracao` quando o
    // regex capturava, `null` quando não capturava) — o veredito do
    // classificador mapeia para os novos casos: `sim` → `classifier_sim`,
    // `nao` → `classifier_nao`, `indisponivel` → `classifier_indisponivel`,
    // `desligado` → `classifier_desligado`
    // (tarefa helpdesk-classificador-desligado-1),
    // `null` (classificador não consultado: contrato presente, tokenPresente
    // ou reprocessada) preserva o comportamento atual. Regex true mantém
    // prioridade sobre o mapeamento (comportamento idêntico ao atual —
    // `contrato_ausente_intencao_alteracao`; e regex true nunca consulta o
    // classificador, logo o mapeamento é inatingível nesse ramo).
    const casoConformidade: CasoConformidadeContrato | null = contrato
      ? "contrato_valido"
      : tokenPresente
        ? "contrato_tenant_rejeitado"
        : regexIntencao
          ? "contrato_ausente_intencao_alteracao"
          : vereditoClassificador === "sim"
            ? "classifier_sim"
            : vereditoClassificador === "nao"
              ? "classifier_nao"
              : vereditoClassificador === "indisponivel"
                ? "classifier_indisponivel"
                : vereditoClassificador === "desligado"
                  ? "classifier_desligado"
                  : null
    if (casoConformidade) this.publicarConformidadeContrato(sessao, input.sessaoId, casoConformidade)

    return { ok: true, messageId: idMensagem ?? undefined, resposta, reprocessada, tarefa }
  }

  /**
   * Retry corretivo (subtarefa 3 — task helpdesk-contrato-garantias): UMA
   * única re-chamada ao mesmo agente/sessionKey via `bridge.sendWithChain`,
   * com o prompt curto canônico (`PROMPT_RETRY_CONTRATO_TAREFA`, que cita
   * `INSTRUCAO_CONTRATO_TAREFA_HELPDESK`), pedindo apenas a reemissão da
   * resposta final com a linha de contrato — sem re-argumentar o conteúdo.
   * Sem timeout próprio: usa o padrão do bridge (`sendWithChain` →
   * `aguardarResposta`, correlação posicional pela âncora do prompt enviado).
   * Nunca persiste nem reencaminha o eco: devolve o contrato recuperado pelo
   * parser tolerante ou `null` (!ok, processing, sem resposta textual, sem
   * contrato válido no eco ou qualquer falha — fluxo segue para o fallback).
   * O resultado nunca re-dispara retry (chamada única, sem recursão).
   */
  private async tentarRetryContrato(
    sessaoId: number,
    usuarioId: number,
    sessionKey: string,
    cursor: string | null,
    projetoId: number,
  ): Promise<ContratoTarefaHelpDesk | null> {
    try {
      if (!this.bridge.isConfigured()) return null
      const modelChain = await this.obterCadeiaModelos(projetoId, "analysis")
      if (modelChain.length === 0) return null

      // O retry recomposicao o texto no mesmo turno: inclui a linha de
      // identificação do usuário logado (server-side) para o agente manter o
      // tratamento pelo nome em TODA mensagem enviada.
      const nomeUsuarioLogado = await this.obterNomeUsuarioLogado(usuarioId)
      const enviado = await this.bridge.sendWithChain({
        sessionKey,
        text: `${linhaUsuarioLogado(nomeUsuarioLogado)}\n\n${PROMPT_RETRY_CONTRATO_TAREFA}`,
        modelChain,
        cursor,
      })
      if (!enviado.ok || enviado.processing || typeof enviado.responseText !== "string") {
        this.logger.warn(`Retry corretivo sem resposta textual útil (sessao=${sessaoId}); seguindo sem contrato do agente`)
        return null
      }

      const recuperado = extrairContratoTarefa(enviado.responseText)
      if (!recuperado.contrato) {
        this.logger.warn(`Retry corretivo não emitiu contrato válido (sessao=${sessaoId}, tokenPresente=${recuperado.tokenPresente})`)
        return null
      }
      this.logger.log(`Contrato de tarefa recuperado por retry corretivo (sessao=${sessaoId})`)
      return recuperado.contrato
    } catch (err: unknown) {
      this.logger.warn(`Retry corretivo falhou (sessao=${sessaoId}): ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  /**
   * Detecta se a resposta que está sendo ingerida pertence a um TURNO
   * ANTERIOR ao da última pergunta do usuário. Dois sinais independentes
   * (qualquer um basta):
   *  (a) o cursor persistido já cobria a mensagem user do console
   *      correlacionada à resposta (turno já encerrado — ex. placeholder de
   *      falha consumido antes da resposta real chegar atrasada);
   *  (b) a última mensagem do usuário no core está POSTERIOR à mensagem user
   *      do console correlacionada à resposta (o usuário já perguntou de novo
   *      e a resposta ingerida é de antes).
   *
   * A resposta é localizada no histórico por POSIÇÃO (varredura do fim para o
   * início, assistant válida não coberta pelo cursor) + igualdade de texto,
   * garantindo que a
   * análise de turno recai sobre a mensagem efetivamente ingerida. Qualquer
   * falha na leitura trata como turno atual (false) — a persistência segue,
   * apenas sem o indicador de reprocessamento.
   */
  private async ehTurnoAnterior(
    sessaoId: number,
    cursor: string | null,
    sessionKey: string,
    respostaBruta: string,
  ): Promise<boolean> {
    try {
      const history = await this.bridge.getHistory({ sessionKey, limit: 100 })
      if (history.length === 0) return false

      const cursorId = (cursor ?? "").trim()
      const alvo = respostaBruta.trim()
      // Posição do cursor no histórico (ids do console são aleatórios —
      // comparação lexicográfica de ids é proibida; só igualdade/posição).
      const cursorPos = cursorId ? history.findIndex((m) => m.id === cursorId) : -1

      // Localização da resposta ingerida: assistant válida mais recente DO FIM
      // para o início, ignorando o que o cursor já cobriu (id igual ou posição
      // anterior à do cursor) + igualdade de texto.
      let indexResposta = -1
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const m = history[i]
        if (!m || m.role !== "assistant" || !m.id) continue
        if (cursorId && m.id === cursorId) continue
        if (cursorPos >= 0 && i <= cursorPos) continue
        if (ehRespostaInvalida(m.text)) continue
        indexResposta = m.text.trim() === alvo ? i : -1
        break
      }
      if (indexResposta < 0) return false

      // Mensagem user do console correlacionada: a última `user` ANTES da
      // resposta — a pergunta que o agente efetivamente respondeu.
      let indexUserAssoc = -1
      for (let i = indexResposta - 1; i >= 0; i -= 1) {
        const m = history[i]
        if (m && m.role === "user" && m.id) {
          indexUserAssoc = i
          break
        }
      }
      if (indexUserAssoc < 0) return false

      // (a) Cursor persistido já cobria esse turno: a posição do cursor no
      // histórico está em ou depois da pergunta correlacionada → resposta de
      // turno encerrado. Cursor fora do histórico (transcript resetado) não
      // avalia este sinal — o sinal (b) segue.
      if (cursorPos >= 0 && cursorPos >= indexUserAssoc) return true

      // (b) Última mensagem do usuário no core posterior à user correlacionada:
      // procuramos, no console após essa user, uma mensagem `user` que
      // corresponda à última pergunta persistida no core (igualdade ou sufixo —
      // a primeira mensagem viaja com o prefixo de instruções).
      const db = await this.getCoreDb()
      const [ultimaUserCore] = await db
        .select({ id: helpDeskMessageTable.id, text: helpDeskMessageTable.text })
        .from(helpDeskMessageTable)
        .where(and(
          eq(helpDeskMessageTable.sessaoId, sessaoId),
          eq(helpDeskMessageTable.role, "user"),
        ))
        .orderBy(desc(helpDeskMessageTable.id))
        .limit(1)
      const textoCore = typeof ultimaUserCore?.text === "string" ? ultimaUserCore.text.trim() : ""
      if (!textoCore) return false

      for (let i = indexUserAssoc + 1; i < history.length; i += 1) {
        const m = history[i]
        if (!m || m.role !== "user") continue
        const t = (m.text ?? "").trim()
        if (t && (t === textoCore || t.endsWith(textoCore))) return true
      }
      return false
    } catch (err) {
      this.logger.warn(`Detecção de turno anterior falhou (sessao=${sessaoId}): ${err}`)
      return false
    }
  }

  // ===========================================================================
  // RECONCILER SERVER-SIDE (widget fechado)
  // ===========================================================================

  /**
   * Agenda polling no servidor: a cada `intervalMs` (teto-base `tetoMs`) consulta
   * o histórico do console pelo cursor e, ao encontrar a resposta, persiste
   * em core.helpdesk_mensagens e publica realtime — mesmo com o widget fechado.
   * Tolerante a corridas longas do console (R4): ao esgotar o teto-base por
   * contagem, NÃO desiste se `bridge.sessaoEmProcessamento` reportar execução
   * em andamento — estende o polling com intervalo maior (`extendedIntervalMs`)
   * até (i) a resposta ser persistida, (ii) o console reportar não-running, ou
   * (iii) o teto ABSOLUTO de wall-clock (`tetoAbsolutoMs`, default 30min).
   * Guarda em memória por sessaoId evita reconcilers duplicados concorrentes.
   */
  private agendarReconciler(
    sessao: { id: number; projetoId: number; usuarioId: number },
    usuarioId: number,
    sessionKey: string,
    cursorInicial: string | null,
  ): void {
    if (this.reconcilersAtivos.has(sessao.id)) return
    this.reconcilersAtivos.add(sessao.id)

    let tentativas = 0
    const cfg = this.reconcilerConfigValue
    const maxTentativas = Math.max(1, Math.ceil(cfg.tetoMs / cfg.intervalMs))
    const inicio = Date.now()
    // Modo estendido: ativado quando o teto-base de contagem esgota MAS o
    // console ainda reporta execução (corrida longa de forja/agente).
    let modoEstendido = false
    let extensaoLogada = false
    const rodar = async (): Promise<void> => {
      while (true) {
        tentativas += 1
        try {
          const resultado = await this.persistirRespostaAgente({
            sessaoId: sessao.id,
            sessionKey,
            cursor: cursorInicial,
            usuarioId,
          })
          if (resultado.ok) {
            if (modoEstendido) {
              this.logger.warn(
                `Reconciler helpdesk sessao=${sessao.id} (modo estendido): resposta persistida apos ${tentativas} tentativas e ${Date.now() - inicio}ms decorridos`,
              )
            }
            this.reconcilersAtivos.delete(sessao.id)
            return
          }
        } catch (err) {
          this.logger.warn(`Reconciler helpdesk sessao=${sessao.id}: ${err}`)
          this.reconcilersAtivos.delete(sessao.id)
          return
        }
        const decorridoMs = Date.now() - inicio
        if (modoEstendido) {
          // Teto ABSOLUTO de wall-clock — nunca roda indefinidamente.
          if (decorridoMs >= cfg.tetoAbsolutoMs) {
            this.reconcilersAtivos.delete(sessao.id)
            this.logger.warn(
              `Reconciler helpdesk sessao=${sessao.id} atingiu o teto ABSOLUTO de corridas longas (${cfg.tetoAbsolutoMs}ms, ${tentativas} tentativas, ${decorridoMs}ms decorridos) sem resposta`,
            )
            return
          }
          await new Promise<void>((resolve) => setTimeout(resolve, cfg.extendedIntervalMs))
          continue
        }
        if (tentativas < maxTentativas) {
          await new Promise<void>((resolve) => setTimeout(resolve, cfg.intervalMs))
          continue
        }
        // Teto-base de contagem esgotado: estende somente se o console
        // reportar execução em andamento (falha de consulta = não estende).
        let processando = false
        try {
          processando = await this.bridge.sessaoEmProcessamento(sessionKey)
        } catch (err) {
          this.logger.warn(`Reconciler helpdesk sessao=${sessao.id}: falha ao consultar sessaoEmProcessamento: ${err}`)
        }
        if (processando) {
          modoEstendido = true
          if (!extensaoLogada) {
            extensaoLogada = true
            this.logger.warn(
              `Reconciler helpdesk sessao=${sessao.id}: teto-base de ${maxTentativas} tentativas (${cfg.tetoMs}ms) atingido com console EM PROCESSAMENTO — estendendo para corridas longas (intervalo ${cfg.extendedIntervalMs}ms, teto absoluto ${cfg.tetoAbsolutoMs}ms, tempo decorrido ${decorridoMs}ms)`,
            )
          }
          await new Promise<void>((resolve) => setTimeout(resolve, cfg.extendedIntervalMs))
          continue
        }
        // Console não está rodando: encerra como antes (teto-base por contagem).
        this.reconcilersAtivos.delete(sessao.id)
        this.logger.warn(
          `Reconciler helpdesk sessao=${sessao.id} atingiu o teto sem resposta (${tentativas} tentativas, console nao em processamento)`,
        )
        // R2: cadeia de modelos esgotada sem resposta — sinal explícito para o
        // widget sair do estado pendurado (caso do incidente: envio aceito com
        // processing:true e todos os modelos retornaram 500 no console BFF).
        this.publicarAtendimentoIndisponivel(sessao.projetoId, usuarioId, sessao.id, "falha na cadeia de modelos do agente (nenhum modelo respondeu)")
        return
      }
    }
    rodar().catch(() => {
      this.reconcilersAtivos.delete(sessao.id)
    })
  }

  // ===========================================================================
  // REIDRATAÇÃO NO BOOT (deploy/restart não pode matar resposta pendente)
  // ===========================================================================

  async onModuleInit(): Promise<void> {
    try {
      await this.reidratarReconcilersPendentes()
    } catch (err) {
      this.logger.warn(`Reidratação de reconcilers helpdesk no boot falhou: ${err}`)
    }
  }

  /**
   * O reconciler vive só em memória — um deploy/restart no meio do
   * processamento matava o loop e a resposta nunca era ingerida (incidente
   * 2026-12-07, deploy blue→green ~14:05Z). No boot, re-agenda o reconciler
   * das sessões `active` cuja última mensagem no core é `user` (pergunta sem
   * resposta) dentro da janela de reidratação. A guarda de idempotência por
   * prefixo em `persistirRespostaAgente` impede duplicidade.
   */
  private async reidratarReconcilersPendentes(): Promise<void> {
    if (!this.bridge.isConfigured()) return
    const db = await this.getCoreDb()
    const sessoes = await db
      .select()
      .from(helpDeskSessionTable)
      .where(eq(helpDeskSessionTable.status, "active"))
    let reidratados = 0
    for (const sessao of sessoes) {
      try {
        const [ultima] = await db
          .select({ role: helpDeskMessageTable.role, createdAt: helpDeskMessageTable.createdAt })
          .from(helpDeskMessageTable)
          .where(eq(helpDeskMessageTable.sessaoId, sessao.id))
          .orderBy(desc(helpDeskMessageTable.id))
          .limit(1)
        if (!ultima || ultima.role !== "user") continue
        const idadeMs = Date.now() - new Date(ultima.createdAt).getTime()
        if (!Number.isFinite(idadeMs) || idadeMs > REIDRATACAO_JANELA_MS) continue
        const agenteId = await this.resolverIdentificadorOpenClaw(sessao.agenteId, sessao.projetoId)
        // Mesmo formato de chave do HelpDeskBridgeService.resolveSession
        // (`agent:{agenteId}:{projetoId}_{usuarioId}`) — sem POST no console:
        // a sessão já existe (a pergunta foi enviada por ela).
        const sessionKey = `agent:${agenteId}:${sessao.projetoId}_${sessao.usuarioId}`
        this.agendarReconciler(
          { id: sessao.id, projetoId: sessao.projetoId, usuarioId: sessao.usuarioId },
          sessao.usuarioId,
          sessionKey,
          (sessao.ultimoConsoleMessageId ?? "").trim() || null,
        )
        reidratados += 1
      } catch (err) {
        this.logger.warn(`Reidratação de reconciler helpdesk falhou (sessao=${sessao.id}): ${err}`)
      }
    }
    if (reidratados > 0) {
      this.logger.log(`Reconcilers helpdesk reidratados no boot: ${reidratados} sessão(ões) com pergunta pendente`)
    }
  }

  /** Tool server-side: consulta tenant, destino e janela no fuso configurado. */
  async verificarTransbordoPossivel(input: { sessaoId: number; agora?: Date }) {
    const sessao = await this.obterSessaoPorId(input.sessaoId)
    if (!sessao || !this.transbordo) return { possivel: false, motivo: "sessao_nao_encontrada" as const }
    const tenant = await this.tenantDoProjeto(sessao.projetoId)
    if (!tenant) return { possivel: false, motivo: "tenant_nao_encontrado" as const }
    return this.transbordo.verificarPossivel({ tenantSlug: tenant, agora: input.agora })
  }

  /** Nome canônico da tool exposta ao catálogo de capacidades. */
  verificar_transbordo_possivel(input: { sessaoId: number; agora?: Date }) {
    return this.verificarTransbordoPossivel(input)
  }

  /** Tool server-side: grava a pausa antes de tentar qualquer notificação. */
  async transbordarParaHumano(input: { sessaoId: number; assunto: string; pendencia: string; coletado?: string[]; historicoUrl?: string; liberacaoUrl?: string }) {
    if (!this.transbordo || !this.transbordoNotifier) return { ok: false, reason: "indisponivel" as const }
    const sessao = await this.obterSessaoPorId(input.sessaoId)
    if (!sessao) return { ok: false, reason: "sessao_nao_encontrada" as const }
    const tenant = await this.tenantDoProjeto(sessao.projetoId)
    if (!tenant) return { ok: false, reason: "tenant_nao_encontrado" as const }
    const disponibilidade = await this.transbordo.verificarPossivel({ tenantSlug: tenant })
    if (!disponibilidade.possivel || !disponibilidade.config) return { ok: false, reason: disponibilidade.motivo ?? "indisponivel" }
    const historico = await this.obterHistorico(input.sessaoId, sessao.usuarioId, sessao.projetoId)
    const [usuario] = await this.coreDb.select({ nome: userTable.nome }).from(userTable).where(eq(userTable.id, sessao.usuarioId)).limit(1)
    const registro = await this.transbordo.criarRegistro({ tenantSlug: tenant, sessaoId: input.sessaoId })
    if (registro.jaExistente) return { ok: true, transbordoId: registro.id, pausado: true, jaExistente: true }
    const baseUrl = input.historicoUrl ?? `/helpdesk/${input.sessaoId}/history`
    const releaseUrl = input.liberacaoUrl ?? `/api/transbordo/liberar/${registro.tokenLiberacao}`
    const resumo: TransbordoResumo = {
      nome: usuario?.nome ?? "Cliente não identificado",
      assunto: input.assunto.trim() || historico.mensagens.find((m) => m.role === "user")?.text || "Não informado",
      coletado: input.coletado ?? historico.mensagens.filter((m) => m.role === "user").map((m) => m.text).slice(-10),
      pendencia: input.pendencia.trim() || "Aguardando atendimento humano",
      historicoUrl: baseUrl,
      liberacaoUrl: releaseUrl,
    }
    const [systemMessage] = await this.coreDb.insert(helpDeskMessageTable).values({ sessaoId: input.sessaoId, role: "system", text: "Seu atendimento foi encaminhado para um atendente humano. A agente ficará pausada até a liberação." }).$returningId()
    if (systemMessage) this.publicarMensagem(sessao.projetoId, sessao.usuarioId, input.sessaoId, systemMessage.id, "system", "Seu atendimento foi encaminhado para um atendente humano. A agente ficará pausada até a liberação.")
    const entrega = registro.tokenLiberacao ? await this.transbordoNotifier.enviar({ tipo: disponibilidade.config.destino.tipo, destino: disponibilidade.config.destino.valor, atendenteNome: disponibilidade.config.destino.nomeAtendente, resumo }) : { ok: false as const, reason: "send_failed" as const, detail: "transbordo já ativo" }
    await this.transbordo.registrarNotificacao({ id: registro.id, sucesso: entrega.ok, erro: entrega.ok ? undefined : entrega.reason })
    return { ok: true, transbordoId: registro.id, pausado: true, notificacao: entrega }
  }

  /** Nome canônico da tool exposta ao catálogo de capacidades. */
  transbordar_para_humano(input: { sessaoId: number; assunto: string; pendencia: string; coletado?: string[]; historicoUrl?: string; liberacaoUrl?: string }) {
    return this.transbordarParaHumano(input)
  }

  async liberarTransbordo(input: { sessaoId: number; tenantSlug: string; ator: string }): Promise<{ ok: boolean }> {
    if (!this.transbordo) return { ok: false }
    const result = await this.transbordo.liberarPorOperador(input)
    if (!result.ok) return result
    await this.inserirMensagemSistemica(input.sessaoId, `Atendimento liberado por ${input.ator}. A agente pode retomar a conversa.`)
    return result
  }

  async liberarTransbordoPorToken(token: string): Promise<{ ok: boolean }> {
    if (!this.transbordo) return { ok: false }
    const result = await this.transbordo.liberarPorTokenDetalhes(token)
    if (result.ok && result.sessaoId) await this.inserirMensagemSistemica(result.sessaoId, "Atendimento humano encerrado. A agente pode retomar a conversa.")
    return { ok: result.ok }
  }

  private async sessaoEmTransbordo(sessaoId: number): Promise<boolean> {
    const [row] = await this.coreDb.select({ id: coreSchema.transbordos.id }).from(coreSchema.transbordos).where(and(eq(coreSchema.transbordos.sessaoId, sessaoId), eq(coreSchema.transbordos.estado, "active"))).limit(1)
    return Boolean(row)
  }

  /**
   * Nome do usuário logado a partir da SESSÃO validada no servidor
   * (`sessao.usuarioId` → `usuarios.nome` no core). O nome NUNCA vem do
   * payload do widget/client. Sem registro de usuário → fallback 'Cliente'
   * (mesma política do resumo de transbordo). Consulta tolerante a falha:
   * erro de banco não derruba o envio — cai no fallback.
   */
  private async obterNomeUsuarioLogado(usuarioId: number): Promise<string> {
    try {
      const db = await this.getCoreDb()
      const [usuario] = await db
        .select({ nome: userTable.nome })
        .from(userTable)
        .where(eq(userTable.id, usuarioId))
        .limit(1)
      const nome = (usuario?.nome ?? "").trim()
      return nome || "Cliente"
    } catch {
      return "Cliente"
    }
  }

  private async obterSessaoPorId(sessaoId: number) {
    const [row] = await this.coreDb.select().from(helpDeskSessionTable).where(eq(helpDeskSessionTable.id, sessaoId)).limit(1)
    return row
  }

  private async tenantDoProjeto(projetoId: number): Promise<string | undefined> {
    const [row] = await this.coreDb.select({ slug: projectTable.slug }).from(projectTable).where(eq(projectTable.id, projetoId)).limit(1)
    return row?.slug
  }

  private async inserirMensagemSistemica(sessaoId: number, text: string): Promise<void> {
    const [sessao] = await this.coreDb.select({ projetoId: helpDeskSessionTable.projetoId, usuarioId: helpDeskSessionTable.usuarioId }).from(helpDeskSessionTable).where(eq(helpDeskSessionTable.id, sessaoId)).limit(1)
    const [message] = await this.coreDb.insert(helpDeskMessageTable).values({ sessaoId, role: "system", text }).$returningId()
    if (sessao && message) this.publicarMensagem(sessao.projetoId, sessao.usuarioId, sessaoId, message.id, "system", text)
  }

  async consultarProcessamento(input: { sessaoId: number; usuarioId: number; projetoId: number }): Promise<{
    ok: true
    processing: boolean
    responded: boolean
  } | { ok: false; reason: "session_not_found" }> {
    const db = await this.getCoreDb()
    const [sessao] = await db
      .select()
      .from(helpDeskSessionTable)
      .where(eq(helpDeskSessionTable.id, input.sessaoId))
      .limit(1)

    if (!sessao || sessao.usuarioId !== input.usuarioId || sessao.projetoId !== input.projetoId) {
      return { ok: false, reason: "session_not_found" }
    }

    const [ultimaMensagem] = await db
      .select({ id: helpDeskMessageTable.id, text: helpDeskMessageTable.text })
      .from(helpDeskMessageTable)
      .where(and(
        eq(helpDeskMessageTable.sessaoId, input.sessaoId),
        eq(helpDeskMessageTable.role, "user"),
      ))
      .orderBy(desc(helpDeskMessageTable.id))
      .limit(1)

    if (!ultimaMensagem) return { ok: true, processing: false, responded: false }

    const agenteId = await this.resolverIdentificadorOpenClaw(sessao.agenteId, sessao.projetoId)
    const resolved = await this.bridge.resolveSession({
      agenteId,
      usuarioId: input.usuarioId,
      projetoId: sessao.projetoId,
    })
    const cursor = (sessao.ultimoConsoleMessageId ?? "").trim() || null

    // Convergência: mesmo ponto de persistência usado pelo caminho síncrono
    // e pelo reconciler (evita dupla persistência da mesma resposta).
    const resultado = await this.persistirRespostaAgente({
      sessaoId: input.sessaoId,
      sessionKey: resolved.sessionKey,
      cursor,
      usuarioId: input.usuarioId,
    })

    if (resultado.ok) {
      return { ok: true, processing: false, responded: true }
    }

    const processing = await this.bridge.sessaoEmProcessamento(resolved.sessionKey)
    this.realtime?.publicarHelpDesk({ projectId: sessao.projetoId, userId: input.usuarioId, sessionId: input.sessaoId, type: "helpdesk.processing.changed", payload: { processing, responded: false } })
    return {
      ok: true,
      processing,
      responded: false,
    }
  }

  private publicarMensagem(projetoId: number, usuarioId: number, sessaoId: number, id: number, role: "user" | "agent" | "system", text: string): void {
    this.realtime?.publicarHelpDesk({
      projectId: projetoId,
      userId: usuarioId,
      sessionId: sessaoId,
      type: "helpdesk.message.created",
      payload: { id, sessaoId, role, text, createdAt: new Date().toISOString() },
    })
  }

  // ===========================================================================
  // HISTÓRICO
  // ===========================================================================

  async obterHistorico(sessaoId: number, usuarioId: number, projetoId?: number): Promise<{
    sessao: {
      id: number
      usuarioId: number
      projetoId: number
      agenteId: string
      status: "active" | "closed"
      createdAt: string
      updatedAt: string
    }
    mensagens: Array<{
      id: number
      sessaoId: number
      role: "agent" | "user" | "system"
      text: string
      createdAt: string
    }>
  }> {
    const db = await this.getCoreDb()

    const [sessao] = await db
      .select()
      .from(helpDeskSessionTable)
      .where(eq(helpDeskSessionTable.id, sessaoId))
      .limit(1)

    if (!sessao || sessao.usuarioId !== usuarioId || (projetoId !== undefined && sessao.projetoId !== projetoId)) {
      return {
        sessao: { id: sessaoId, usuarioId: 0, projetoId: 0, agenteId: "", status: "closed", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        mensagens: [],
      }
    }

    // Reingestão de resposta tardia (subtarefa 1): antes de montar a lista,
    // tenta persistir qualquer resposta assistant válida que chegou no console
    // depois do cursor persistido (reconciler esgotado / falha de turno / widget
    // fechado). O histórico exibe a resposta no próximo contato do widget.
    if (sessao.status === "active" && this.bridge.isConfigured()) {
      try {
        const agenteId = await this.resolverIdentificadorOpenClaw(sessao.agenteId, sessao.projetoId)
        const resolved = await this.bridge.resolveSession({
          agenteId,
          usuarioId: sessao.usuarioId,
          projetoId: sessao.projetoId,
        })
        const cursor = (sessao.ultimoConsoleMessageId ?? "").trim() || null
        await this.persistirRespostaAgente({
          sessaoId: sessao.id,
          sessionKey: resolved.sessionKey,
          cursor,
          usuarioId: sessao.usuarioId,
        })
      } catch (err) {
        this.logger.warn(`Reingestão no /history falhou (sessao=${sessaoId}): ${err}`)
      }
    }

    const msgs = await db
      .select()
      .from(helpDeskMessageTable)
      .where(eq(helpDeskMessageTable.sessaoId, sessaoId))
      .orderBy(asc(helpDeskMessageTable.createdAt), asc(helpDeskMessageTable.id))

    return {
      sessao: {
        id: sessao.id,
        usuarioId: sessao.usuarioId,
        projetoId: sessao.projetoId,
        agenteId: String(sessao.agenteId),
        status: sessao.status,
        createdAt: sessao.createdAt instanceof Date ? sessao.createdAt.toISOString() : String(sessao.createdAt),
        updatedAt: sessao.updatedAt instanceof Date ? sessao.updatedAt.toISOString() : String(sessao.updatedAt),
      },
      mensagens: msgs.map((m) => ({
        id: m.id,
        sessaoId: m.sessaoId,
        role: m.role,
        text: m.text,
        createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
      })),
    }
  }

  // ===========================================================================
  // RESOLUÇÃO DE AGENTE (projetosCaptados + project_model_selection)
  // ===========================================================================

  private async obterProjetoCaptado(projetoId: number) {
    const catalogoDb = await this.factory.obter({ id: GERENTE_AGENTES_PROJECT_ID })
    const [projeto] = await catalogoDb
      .select({ id: projetosCaptados.id, slug: projetosCaptados.slug, agenteId: projetosCaptados.agenteId })
      .from(projetosCaptados)
      .where(eq(projetosCaptados.plataformaProjetoId, projetoId))
      .limit(1)
    return projeto
  }

  private async resolverAgenteDoProjeto(projetoId: number): Promise<string> {
    const projeto = await this.obterProjetoCaptado(projetoId)

    if (projeto?.agenteId) {
      // R1: projetoId entra só no WARN de fallback do chokepoint.
      return this.resolverIdentificadorOpenClaw(String(projeto.agenteId), projetoId)
    }

    this.logger.log(`Projeto ${projetoId} sem agente configurado → default: ${this.defaultAgentId}`)
    return this.defaultAgentId
  }

  /** O catálogo usa o ID numérico; o console usa o identificador OpenClaw. */
  private async resolverIdentificadorOpenClaw(
    agenteId: string,
    projetoId?: number | null,
  ): Promise<string> {
    // Trava estrutural do atendimento (incidente 2026-12-10): com
    // HELPDESK_OPENCLAW_AGENT_ID definido, toda sessão de atendimento passa a
    // rodar no agente dedicado (sem ferramentas de escrita), para QUALQUER
    // entrada — id numérico do catálogo, nome ou default. Leitura por chamada
    // (padrão ORQUESTRADOR_ADMIN_USUARIO_ID). Sem env (ausente/vazia), a
    // cadeia abaixo permanece idêntica ao comportamento anterior.
    const agenteRestrito = (process.env.HELPDESK_OPENCLAW_AGENT_ID ?? "").trim()
    if (agenteRestrito) return agenteRestrito

    let resolvido = agenteId
    if (/^\d+$/.test(agenteId)) {

    const catalogoDb = await this.factory.obter({ id: GERENTE_AGENTES_PROJECT_ID })
    const [agente] = await catalogoDb
      .select({ nome: agentes.nome })
      .from(agentes)
      .where(eq(agentes.id, Number(agenteId)))
      .limit(1)

    resolvido = agente?.nome ?? this.defaultAgentId
    }

    // R1 (classe «Administrador Global», incidente 2026-12-18): o identificador
    // que sairia daqui vira `agent:<id>` na sessionKey; se não for slug válido,
    // o console BFF rejeita TODA a cadeia com HTTP 500 (`sessions.create key
    // agent (...) does not match agentId`) e o usuário fica sem resposta —
    // exatamente o que aconteceu no projeto 6241 ('Administrador Global' com
    // espaço/maiúscula persistido em projeto_640.agentes). Slug inválido ⇒
    // fallback para a cadeia default da plataforma + WARN com diagnóstico.
    if (!SLUG_AGENTE_REGEX.test(resolvido)) {
      const envFallback = (process.env.HELPDESK_OPENCLAW_AGENT_ID ?? "").trim()
      const finalIdentificador = envFallback || this.defaultAgentId
      this.logger.warn(
        `[helpdesk] Identificador de agente inválido: '${resolvido}' (projetoId=${projetoId ?? "desconhecido"}) → fallback '${finalIdentificador}'. Causa provável: nome de exibição no catálogo em vez do slug do gateway.`,
      )
      return finalIdentificador
    }

    return resolvido
  }

  private async obterCadeiaModelos(projetoId: number, fase: string): Promise<Array<{ modelo: string }>> {
    const catalogoDb = await this.factory.obter({ id: GERENTE_AGENTES_PROJECT_ID })
    const projeto = await this.obterProjetoCaptado(projetoId)

    if (!projeto) return [{ modelo: "biblioteca-global" }]

    const tipo = fase === "analysis" ? "ANALYST" : fase.toUpperCase()
    const [result] = await catalogoDb.execute(sql`
      SELECT model AS modelo
        FROM project_model_selection
       WHERE project_slug = ${projeto.slug}
         AND tipo = ${tipo}
         AND enabled = 1
       ORDER BY ordem
    `)
    const rows = result as unknown as Array<{ modelo: string }>

    if (rows.length > 0) {
      this.logger.log(`Cadeia para projeto ${projetoId} [${fase}]: ${rows.map(r => r.modelo).join(", ")}`)
      return rows
    }

    return [{ modelo: "biblioteca-global" }]
  }

  // ===========================================================================
  // CRIAÇÃO DE TAREFA NO PROJETO (draft) — acoplada via contrato do agente
  // (extração do bloco `criar_tarefa {...}` em `persistirRespostaAgente`)
  // ===========================================================================

  /**
   * Cria (ou reutiliza) a tarefa draft no motor. `titulo`/`descricao` são o
   * texto da tarefa em si — contrato `criar_tarefa` emitido pelo agente ou,
   * no fallback sem perda, a solicitação original do usuário. O texto visível
   * da resposta ao usuário NÃO compõe a descrição (ajuste Helpdesk,
   * tarefa-p16-1293, 2026-12-15: a resposta de atendimento poluia a
   * descrição analisada pelos técnicos).
   */
  private async criarTarefaDraft(
    projetoId: number,
    titulo: string,
    descricao: string,
    sufixoConfirmacao?: string,
  ): Promise<{ tarefa: { id: number; externalId: string; status: string }; textoConfirmacao: string } | { motivoFalha: string }> {
    try {
      const projetoCaptado = await this.obterProjetoCaptado(projetoId)
      if (!projetoCaptado) {
        this.logger.warn(`Não foi possível criar tarefa draft: projeto ${projetoId} não está cadastrado em projetos_captados`)
        return { motivoFalha: `${MOTIVO_TAREFA_DRAFT_PROJETO_NAO_CADASTRADO} (projeto ${projetoId})` }
      }

      // `projetoId` é o ID do projeto da plataforma (ex.: TaQui = 6611),
      // enquanto tarefas e projetos_captados vivem no database do Gerente de
      // Agentes (projeto_640). Usar projetoId aqui tentaria inserir em
      // projeto_6611, que não possui a tabela operacional `tarefas`.
      if (!this.gerenteAgentes) throw new Error("GerenteAgentes indisponível")

      // Guarda anti-duplicidade (subtarefa 2): antes de criar, procura tarefas
      // em draft/planned no MESMO projeto gerenciado, com mesmo título
      // normalizado e mesmo ator `helpdesk:<projetoId>`. Se existir, reutiliza
      // (não cria nova). Falha na consulta → comportamento atual preservado.
      const existente = await this.localizarTarefaDraftExistente(projetoId, projetoCaptado.id, titulo)
      if (existente) {
        this.logger.log(`Tarefa draft equivalente já existe (${existente.externalId}); reutilizando em vez de criar (projeto ${projetoId})`)
        return {
          tarefa: { id: existente.id, externalId: existente.externalId, status: existente.status },
          textoConfirmacao: textoReutilizacaoTarefa(existente),
        }
      }

      const tarefa = await this.gerenteAgentes.criarTarefa(
        { id: projetoId, nome: "HelpDesk", slug: "helpdesk", perfil: "admin" },
        {
          managedProjectId: projetoCaptado.id,
          titulo: titulo.substring(0, 100),
          descricao,
          tipo: "desenvolvimento",
          status: "draft",
          autoStart: false,
          ator: `helpdesk:${projetoId}`,
          databaseProjectId: GERENTE_AGENTES_PROJECT_ID,
        },
      ) as { id: number; externalId?: string; status?: string }
      this.logger.log(`Tarefa draft criada no projeto ${projetoId}: "${titulo.substring(0, 80)}..."`)
      return {
        tarefa: { id: Number(tarefa.id), externalId: tarefa.externalId ?? `task-${tarefa.id}`, status: tarefa.status ?? "draft" },
        textoConfirmacao: textoConfirmacaoTarefa(
          { id: Number(tarefa.id), externalId: tarefa.externalId ?? `task-${tarefa.id}`, status: tarefa.status ?? "draft" },
          sufixoConfirmacao,
        ),
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      this.logger.warn(`Não foi possível criar tarefa no projeto ${projetoId}: ${msg}`)
      return { motivoFalha: msg }
    }
  }

  /**
   * Publica o evento consultável `helpdesk.tarefa_draft_falhou` (subtarefa 3)
   * quando um contrato válido (`criar_tarefa`) não gera tarefa draft. Reaproveita
   * o padrão existente `publicarHelpDesk` (buffer de replay + broadcast ao
   * canal helpdesk — consultável pelo mesmo canal que as mensagens da sessão).
   * Falha no publish NUNCA interrompe a persistência da resposta (try/catch).
   * Payload: { sessaoId, projetoId, motivo, timestamp }.
   */
  private publicarFalhaTarefaDraft(sessao: { projetoId: number; usuarioId: number }, sessaoId: number, motivo?: string): void {
    try {
      this.realtime?.publicarHelpDesk({
        projectId: sessao.projetoId,
        userId: sessao.usuarioId,
        sessionId: sessaoId,
        type: "helpdesk.tarefa_draft_falhou",
        payload: {
          sessaoId,
          projetoId: sessao.projetoId,
          motivo: motivo ?? "tarefa draft não foi criada",
          timestamp: new Date().toISOString(),
        },
      })
    } catch (err: unknown) {
      this.logger.warn(`Falha ao publicar evento helpdesk.tarefa_draft_falhou (sessao=${sessaoId}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Publica o evento de conformidade `helpdesk.conformidade_contrato`
   * (subtarefa 2 — task helpdesk-contrato-garantias) na MESMA base de
   * `helpdesk.tarefa_draft_falhou` (`publicarHelpDesk`: buffer de replay +
   * broadcast ao canal helpdesk). Todo caso publicado acompanha uma linha de
   * log estruturado — `log` para o caso saudável (`contrato_valido`) e `warn`
   * para os casos anômalos (`contrato_tenant_rejeitado`,
   * `contrato_ausente_intencao_alteracao`) — para que a métrica fique visível
   * mesmo se o publish falhar. Falha no publish NUNCA interrompe a persistência
   * da resposta (try/catch, padrão publicarFalhaTarefaDraft).
   * Payload: { sessaoId, projetoId, caso, timestamp }.
   */
  private publicarConformidadeContrato(sessao: { projetoId: number; usuarioId: number }, sessaoId: number, caso: CasoConformidadeContrato): void {
    const registro = `helpdesk.conformidade_contrato caso=${caso} sessao=${sessaoId} projeto=${sessao.projetoId}`
    if (caso === "contrato_valido") this.logger.log(registro)
    else this.logger.warn(registro)
    try {
      this.realtime?.publicarHelpDesk({
        projectId: sessao.projetoId,
        userId: sessao.usuarioId,
        sessionId: sessaoId,
        type: "helpdesk.conformidade_contrato",
        payload: {
          sessaoId,
          projetoId: sessao.projetoId,
          caso,
          timestamp: new Date().toISOString(),
        },
      })
    } catch (err: unknown) {
      this.logger.warn(`Falha ao publicar evento helpdesk.conformidade_contrato (sessao=${sessaoId}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Localiza uma tarefa draft/planned equivalente no database do motor
   * (projeto_640): mesmo projeto gerenciado (projetos_captados), mesmo título
   * normalizado (trim + lower + colapso de espaços) e mesmo ator
   * `helpdesk:<projetoId>` (verificado no evento `created` da tabela
   * `tarefa_eventos`). Retorna null quando não existe (guarda não dispara) ou
   * quando a consulta falha (comportamento atual preservado — tenta criar
   * normalmente).
   *
   * `tarefas.status` não é mais materializada (status derivado via motor);
   * a condição "draft/planned" é verificada pelos fatos: sem terminal_status
   * em `task_runtime_facts` e sem subtarefas (tarefa recém-criada, pausada).
   */
  private async localizarTarefaDraftExistente(
    projetoId: number,
    managedProjectId: number,
    titulo: string,
  ): Promise<{ id: number; externalId: string; status: string } | null> {
    try {
      const db = await this.factory.obter({ id: GERENTE_AGENTES_PROJECT_ID })
      const tituloNormalizado = normalizarTituloTarefa(titulo)
      const candidatas = await db
        .select({ id: tarefas.id, externalId: tarefas.externalId })
        .from(tarefas)
        .where(
          and(
            eq(tarefas.projetoId, managedProjectId),
            sql`TRIM(LOWER(${tarefas.titulo})) = ${tituloNormalizado}`,
          ),
        )
        .limit(50)

      for (const cand of candidatas) {
        const [evento] = await db
          .select({ ator: tarefaEventos.ator })
          .from(tarefaEventos)
          .where(and(eq(tarefaEventos.tarefaId, cand.id), eq(tarefaEventos.evento, "created")))
          .orderBy(desc(tarefaEventos.id))
          .limit(1)
        if (evento?.ator !== `helpdesk:${projetoId}`) continue

        // draft/planned: sem terminal status e sem subtarefas.
        const [fato] = await db
          .select({ terminalStatus: taskRuntimeFacts.terminalStatus })
          .from(taskRuntimeFacts)
          .where(eq(taskRuntimeFacts.tarefaId, cand.id))
          .limit(1)
        const [sub] = await db
          .select({ id: subtarefas.id })
          .from(subtarefas)
          .where(eq(subtarefas.tarefaId, cand.id))
          .limit(1)
        if (fato?.terminalStatus) continue
        if (sub) continue

        return { id: cand.id, externalId: cand.externalId ?? `task-${cand.id}`, status: "draft" }
      }
      return null
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      this.logger.warn(`Falha na consulta de tarefa draft existente (projeto ${projetoId}): ${msg} — seguindo fluxo normal de criação`)
      return null
    }
  }
}
