/**
 * VitrineProvisionamentoWorker — orquestração pós-pagamento da Vitrine IA
 * (macro #10, posição 7/11 — subtarefa 2). REQ-F-016, REQ-F-017, REQ-F-020,
 * REQ-I-002, REQ-NF-001, REQ-NF-003.
 *
 * Fluxo por pedido (`processarPedido`, nunca lança):
 * 1. claim IDEMPOTENTE por UPDATE condicional 'pago' → 'provisionando'
 *    (affectedRows=0 → outro worker/redelivery já levou a vez → skip);
 *    retomada: pedido em 'provisionando' entra direto (worker reiniciado).
 * 2. linha única em `agentes_provisionados` (UNIQUE pedido_id; INSERT
 *    tolerante a ER_DUP_ENTRY); `tentativas++` a cada tentativa real.
 * 3. conhecimento: `VitrineIngestService.processarPedido` (nunca lança;
 *    falha por arquivo NÃO bloqueia a entrega — provisiona com o que foi
 *    extraído, logando).
 * 4. personalidade: `VitrinePersonalidadeService.gerarPersonalidade` —
 *    erros de contrato/transporte PROPAGAM para o handler de retry do
 *    worker (ZodError fica só em `cause`, nunca vaza crua).
 * 5. agente: bridge da subtarefa 1 com nome determinístico
 *    (`vitrine-pedido-<id>`; dedupe por nome no console) e `openclawAgenteId`
 *    persistido IMEDIATAMENTE após a criação, ANTES dos arquivos — crash
 *    entre criar e gravar arquivos não duplica agente.
 * 6. arquivos de contexto SEGREGADOS por cliente (`provisionamento.contexto`).
 * 7. sucesso: agente `ativo` + personalidade/linkAcesso/scriptEmbed, e
 *    pedido `entregue` + linkAgente/scriptEmbed (UPDATE condicional).
 *
 * Falha: `ultimoErro` gravado; retry com backoff exponencial em memória
 * (gate da reconciliação; MAX tentativas = env) enquanto
 * `tentativas < max`; esgotado → pedido `falha` + agente `falha` + alerta à
 * Global persistido em `alertas_falha` (REQ-NF-002) ANTES da notificação
 * efêmera via `BILLING_ALERT_SENDER` (Telegram do BillingModule, resolvido
 * lazy por `ModuleRef` — mesmo padrão de `VITRINE_INGEST_DB`, sem importar
 * BillingModule e sem ciclo de grafo). Falha do sender nunca perde o registro.
 *
 * Reconciliação periódica: `setInterval` com `unref` (padrão
 * `ProvisionamentoWorker` do módulo vendas — referência, não modificado),
 * varrendo pedidos 'pago' e 'provisionando' retomáveis; um ciclo por vez
 * (flag `rodando`), sem sobreposição.
 *
 * Banco: resolvido 100% server-side via `VitrinePublicaService.obterDbProjeto()`
 * (proxy lazy `PROVISIONAMENTO_DB`) — o database nunca vem de payload.
 */
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common"
import { and, eq, isNull } from "drizzle-orm"
import {
  VITRINE_PERSONALIDADE_CORRELATION_ID_MAX,
  type PersonalidadeResponseV1,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  alertasFalhas,
  documentos,
  pedidos,
  planos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../config/env.service"
import { AUTH_REPOSITORY, type AuthRepository } from "../auth/auth.repository"
import { isValidEmail } from "../auth/verification"
import { USUARIOS_REPOSITORY, type UsuariosRepository } from "../usuarios/usuarios.repository"
import type { ProjetoDb } from "../crud/project-db.factory"
import type { BillingAlertSender } from "../billing/billing-reconciler"
import { VitrineIngestService } from "../vitrine-ingest/vitrine-ingest.service"
import { VitrinePersonalidadeService } from "../vitrine-personalidade/personalidade.service"
import { VitrineProvisionamentoService } from "./provisionamento.service"
import { VitrinePedidosEmailService } from "../vitrine-publica/vitrine-pedidos-email.service"
import {
  comporArquivosContexto,
  comporArquivosPersonalidade,
  comporDescricaoNegocio,
  extrairTextoLivre,
  montarLinkAcesso,
  montarScriptEmbed,
  nomeAgenteDoPedido,
  subcaminhoDoPedido,
  type DocumentoParaContexto,
  type PedidoParaContexto,
} from "./provisionamento.contexto"

/**
 * Token do resolvedor de banco — o default (módulo) é proxy LAZY para
 * `VitrinePublicaService.obterDbProjeto()` (padrão `VITRINE_INGEST_DB`):
 * mantém a direção do grafo sem importar `VitrinePublicaModule`.
 */
export const PROVISIONAMENTO_DB = Symbol("VITRINE_PROVISIONAMENTO_DB")

export interface ProvisionamentoDb {
  obterDbProjeto(): Promise<ProjetoDb>
  /**
   * Id do projeto da vitrine resolvido no core (slug canônico
   * `SLUG_VITRINE_IA` — mesma resolução cacheada de `VitrinePublicaService`).
   * Opcional: construções de spec anteriores seguem válidas; sem ele, a
   * etapa de cadastro do cliente (task-p16-1262) é pulada com log.
   */
  obterProjetoId?: () => Promise<number>
}

/** Token do sender de alertas à Global (proxy lazy do `BILLING_ALERT_SENDER`). */
export const PROVISIONAMENTO_ALERTAS = Symbol("VITRINE_PROVISIONAMENTO_ALERTAS")

export interface ProvisionamentoWorkerOptions {
  intervalMs?: number
  maxTentativas?: number
  batchSize?: number
  now?: () => Date
}

type StatusPedido = "criado" | "aguardando_pagamento" | "pago" | "provisionando" | "entregue" | "falha"

interface LinhaPedido {
  id: number
  status: StatusPedido
  nomeNegocio: string
  nomeContato: string
  email: string
  telefone: string
  informacoesNegocio: string | null
  ciclo: "mensal" | "anual"
  planoId: number
  tokenAcompanhamento: string
  /** Nome escolhido pelo cliente (task-p16-1254; `null` = pedido legado). */
  nomeAgente: string | null
}

interface LinhaAgente {
  id: number
  status: "pendente" | "provisionando" | "ativo" | "falha"
  openclawAgenteId: string | null
  nome: string | null
  personalidade: PersonalidadeResponseV1 | null
  linkAcesso: string | null
  scriptEmbed: string | null
  tentativas: number
  ultimoErro: string | null
}

/** Teto do backoff exponencial entre tentativas (cinturão para ambientes com intervalo alto). */
const BACKOFF_MAXIMO_MS = 30 * 60_000

function resumoDoErro(erro: unknown): string {
  if (erro instanceof Error) {
    // Causa encadeada (um nível basta): em falhas de rede o undici esconde o
    // motivo real (ENOTFOUND/ECONNREFUSED...) em `error.cause` sob um
    // "fetch failed" seco — sem isso o alerta-Global fica sem diagnóstico.
    const causa = (erro as Error & { cause?: unknown }).cause
    const textoDaCausa = causa instanceof Error ? causa.message : typeof causa === "string" ? causa : undefined
    const base = textoDaCausa && !erro.message.includes(textoDaCausa)
      ? `${erro.name}: ${erro.message}: ${textoDaCausa}`
      : `${erro.name}: ${erro.message}`
    return base.slice(0, 2000)
  }
  return String(erro).slice(0, 2000)
}

function affectedRowsDe(resultado: unknown): number {
  const bruto = resultado as { affectedRows?: number } | undefined
  return Number(bruto?.affectedRows ?? 0)
}

@Injectable()
export class VitrineProvisionamentoWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VitrineProvisionamentoWorker.name)
  private timer: NodeJS.Timeout | null = null
  private rodando = false
  /** Pedidos com pipeline em execução NESTE processo (kick ∥ reconciliação). */
  private readonly emExecucao = new Set<number>()
  /** pedidoId → timestamp a partir do qual a reconciliação pode retentar. */
  private readonly backoff = new Map<number, number>()
  private readonly options: Required<ProvisionamentoWorkerOptions>

  constructor(
    @Inject(EnvService) private readonly env: EnvService,
    @Inject(PROVISIONAMENTO_DB) private readonly resolutorDb: ProvisionamentoDb,
    @Inject(VitrineProvisionamentoService) private readonly consoleBridge: VitrineProvisionamentoService,
    @Inject(VitrinePersonalidadeService) private readonly personalidade: VitrinePersonalidadeService,
    @Inject(VitrineIngestService) private readonly ingest: VitrineIngestService,
    @Inject(PROVISIONAMENTO_ALERTAS) private readonly alertas: BillingAlertSender,
    // E-mails de pedido (tarefa 1158) — @Optional mantém as construções de
    // spec anteriores (sem o módulo de e-mail); em runtime o provider vem
    // do VitrinePedidosEmailModule importado por este módulo.
    @Optional() @Inject(VitrinePedidosEmailService)
    private readonly emails?: VitrinePedidosEmailService,
    @Optional() optionsInput: ProvisionamentoWorkerOptions = {},
    // Cadastro do cliente na entrega (task-p16-1262): repositórios do core.
    // @Optional mantém as construções posicionais anteriores (specs e
    // funcionais) íntegras; em runtime os tokens vêm de AuthModule/
    // UsuariosModule importados pelo módulo. Falha/ausência é log-only (R3).
    @Optional() @Inject(AUTH_REPOSITORY)
    private readonly authRepo?: AuthRepository,
    @Optional() @Inject(USUARIOS_REPOSITORY)
    private readonly usuariosRepo?: UsuariosRepository,
  ) {
    this.options = {
      intervalMs: optionsInput.intervalMs ?? env.vitrineProvisionamentoIntervaloMs,
      maxTentativas: optionsInput.maxTentativas ?? env.vitrineProvisionamentoMaxTentativas,
      batchSize: optionsInput.batchSize ?? 25,
      now: optionsInput.now ?? (() => new Date()),
    }
  }

  // ==========================================================================
  // Ciclo de vida (padrão ProvisionamentoWorker do módulo vendas)
  // ==========================================================================

  onModuleInit(): void {
    if (this.timer) return
    void this.reconciliar()
    this.timer = setInterval(() => {
      void this.reconciliar()
    }, this.options.intervalMs)
    this.timer.unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Varre pedidos 'pago' e 'provisionando' retomáveis e processa um a um. */
  async reconciliar(): Promise<void> {
    if (this.rodando) return
    this.rodando = true
    try {
      const db = await this.resolutorDb.obterDbProjeto()
      const ids = await this.listarRetomaveis(db)
      for (const pedidoId of ids) {
        const ate = this.backoff.get(pedidoId)
        if (ate !== undefined && ate > this.options.now().getTime()) continue
        await this.processarPedido(pedidoId)
      }
    } catch (erro) {
      this.logger.error(`falha no ciclo de reconciliação do provisionamento: ${resumoDoErro(erro)}`)
    } finally {
      this.rodando = false
    }
  }

  private async listarRetomaveis(db: ProjetoDb): Promise<number[]> {
    const pagos = await db
      .select({ id: pedidos.id })
      .from(pedidos)
      .where(eq(pedidos.status, "pago"))
      .limit(this.options.batchSize)
    const provisionando = await db
      .select({ id: pedidos.id })
      .from(pedidos)
      .where(eq(pedidos.status, "provisionando"))
      .limit(this.options.batchSize)
    const ids = new Set<number>()
    for (const linha of [...pagos, ...provisionando]) ids.add(Number(linha.id))
    return [...ids]
  }

  // ==========================================================================
  // Pipeline por pedido (nunca lança — fire-and-forget seguro no webhook)
  // ==========================================================================

  async processarPedido(pedidoId: number): Promise<void> {
    if (!Number.isInteger(pedidoId) || pedidoId <= 0) {
      this.logger.error(`Provisionamento ignorado: pedidoId inválido (${String(pedidoId)})`)
      return
    }
    if (this.emExecucao.has(pedidoId)) {
      this.logger.log(`Provisionamento do pedido ${pedidoId} já em execução neste processo — skip`)
      return
    }
    this.emExecucao.add(pedidoId)
    try {
      const db = await this.resolutorDb.obterDbProjeto()
      await this.tentarPedido(db, pedidoId)
    } catch (erro) {
      await this.registrarFalha(pedidoId, erro)
    } finally {
      this.emExecucao.delete(pedidoId)
    }
  }

  private async tentarPedido(db: ProjetoDb, pedidoId: number): Promise<void> {
    const pedido = await this.carregarPedido(db, pedidoId)
    if (!pedido) {
      this.logger.warn(`Provisionamento pulado: pedido ${pedidoId} inexistente`)
      return
    }
    if (pedido.status === "entregue" || pedido.status === "falha") return
    if (pedido.status !== "pago" && pedido.status !== "provisionando") {
      this.logger.warn(`Provisionamento pulado: pedido ${pedidoId} em status '${pedido.status}'`)
      return
    }

    // Claim idempotente: só 'pago' → 'provisionando' por UPDATE condicional.
    // affectedRows=0 (redelivery, corrida concorrente, worker duplicado) → skip.
    if (pedido.status === "pago") {
      const [resultado] = await db
        .update(pedidos)
        .set({ status: "provisionando" })
        .where(and(eq(pedidos.id, pedidoId), eq(pedidos.status, "pago")))
      if (affectedRowsDe(resultado) === 0) {
        this.logger.log(`Pedido ${pedidoId} já reivindicado por outra corrida — skip`)
        return
      }
      // E-mail de 'em processamento' (tarefa 1158): SOMENTE quando este
      // processo fez a transição real pago→provisionando (affectedRows=1) —
      // redelivery/corrida não reenvia. Fire-and-forget, nunca lança (R3).
      void this.enviarMudancaStatusEmail(pedidoId, "provisionando")
    }

    const nome = nomeAgenteDoPedido(pedidoId)
    const agente = await this.garantirLinhaAgente(db, pedidoId, nome)

    // Falha final persistida em corrida anterior (crash entre os UPDATEs):
    // conclui o pedido sem nova tentativa e sem re-disparar alerta.
    if (agente.status === "falha") {
      await this.migrarPedido(db, pedidoId, "provisionando", "falha")
      return
    }
    if (agente.tentativas >= this.options.maxTentativas) {
      await this.finalizarFalha(db, pedidoId, agente.ultimoErro ?? "limite de tentativas atingido", agente.id)
      return
    }

    // Retomada pós-crash do passo de sucesso: agente já ativo → só falta o pedido.
    if (
      agente.status === "ativo" &&
      agente.openclawAgenteId &&
      agente.linkAcesso &&
      agente.scriptEmbed
    ) {
      await this.concluirEntrega(db, pedidoId, agente.openclawAgenteId, agente.linkAcesso, agente.scriptEmbed)
      this.logger.log(`Pedido ${pedidoId} concluído na retomada (agente ${agente.openclawAgenteId} já ativo)`)
      return
    }

    // Contagem da tentativa (antes do trabalho — crash conta como tentativa).
    const tentativas = agente.tentativas + 1
    await db
      .update(agentesProvisionados)
      .set({ tentativas, status: "provisionando" })
      .where(eq(agentesProvisionados.pedidoId, pedidoId))

    // 1) Conhecimento: nunca bloqueia a entrega (processarPedido não lança;
    //    o catch é cinto para falha de infraestrutura do próprio ingest).
    try {
      await this.ingest.processarPedido(pedidoId)
    } catch (erro) {
      this.logger.error(
        `Ingest do pedido ${pedidoId} falhou ao iniciar — provisionando com o que foi extraído: ${resumoDoErro(erro)}`,
      )
    }

    const documentosDoPedido = await this.carregarDocumentos(db, pedidoId)
    const planoNome = await this.carregarPlanoNome(db, pedido.planoId)
    const pedidoContexto: PedidoParaContexto = {
      id: pedidoId,
      nomeNegocio: pedido.nomeNegocio,
      nomeContato: pedido.nomeContato,
      email: pedido.email,
      telefone: pedido.telefone,
      informacoesNegocio: pedido.informacoesNegocio,
      ciclo: pedido.ciclo,
      planoNome,
      nomeAgente: pedido.nomeAgente,
    }

    // 2) Personalidade via contrato v1 (falha propaga → retry/backoff do worker).
    const personalidade = await this.personalidade.gerarPersonalidade({
      nomeNegocio: pedidoContexto.nomeNegocio,
      // task-p16-1254: nome escolhido orienta o provedor (quando informado).
      ...(pedidoContexto.nomeAgente ? { nomeAgente: pedidoContexto.nomeAgente } : {}),
      descricaoNegocio: comporDescricaoNegocio(pedidoContexto),
      ...this.textoLivreDoPedido(documentosDoPedido),
      ...this.arquivosDoPedido(documentosDoPedido),
      correlationId: `vitrine-provisionamento:pedido-${pedidoId}`.slice(
        0,
        VITRINE_PERSONALIDADE_CORRELATION_ID_MAX,
      ),
    })

    // 3) Agente no console (dedupe por nome na bridge da subtarefa 1).
    //    agentId persistido IMEDIATAMENTE — antes dos arquivos.
    let agentId = agente.openclawAgenteId?.trim() || ""
    if (!agentId) {
      const criado = await this.consoleBridge.criarAgente({
        nome,
        subcaminho: subcaminhoDoPedido(pedidoId),
      })
      agentId = criado.agentId
      await db
        .update(agentesProvisionados)
        .set({ openclawAgenteId: agentId, nome })
        .where(eq(agentesProvisionados.pedidoId, pedidoId))
    }

    // 4) Arquivos de contexto segregados por cliente.
    const { arquivos, truncados } = comporArquivosContexto({
      personalidade,
      pedido: pedidoContexto,
      documentos: documentosDoPedido,
    })
    for (const nomeArquivo of truncados) {
      this.logger.warn(
        `Arquivo ${nomeArquivo} do agente do pedido ${pedidoId} truncado ao limite do console (${String(1_000_000)} caracteres)`,
      )
    }
    await this.consoleBridge.escreverArquivosContexto({
      agentId,
      arquivos,
      // Auto-cura (subtarefa 2/1271): agente sumiu do console → recria pelo
      // nome canônico (idempotente) e re-tenta o PUT uma vez; id novo vai
      // para a coluna com update guardado (só ela, só se ainda está velha).
      recriacao: {
        nome,
        subcaminho: subcaminhoDoPedido(pedidoId),
        aoRecriar: async (novoAgentId) => {
          await db
            .update(agentesProvisionados)
            .set({ openclawAgenteId: novoAgentId })
            .where(
              and(
                eq(agentesProvisionados.pedidoId, pedidoId),
                eq(agentesProvisionados.openclawAgenteId, agentId),
              ),
            )
        },
      },
    })

    // 5) Sucesso: agente ativo (com personalidade e entregas) e pedido entregue.
    const link = montarLinkAcesso(this.env.vitrineWebBaseUrl, agentId)
    const script = montarScriptEmbed(link)
    await db
      .update(agentesProvisionados)
      .set({ status: "ativo", nome, personalidade, linkAcesso: link, scriptEmbed: script })
      .where(eq(agentesProvisionados.pedidoId, pedidoId))
    await this.concluirEntrega(db, pedidoId, agentId, link, script)
    this.backoff.delete(pedidoId)
    this.logger.log(`Pedido ${pedidoId} provisionado → agente ${agentId} entregue`)
  }

  private textoLivreDoPedido(documentosDoPedido: DocumentoParaContexto[]): {
    textoLivre?: string
  } {
    const textoLivre = extrairTextoLivre(documentosDoPedido)
    return textoLivre ? { textoLivre } : {}
  }

  private arquivosDoPedido(documentosDoPedido: DocumentoParaContexto[]): {
    arquivos?: Array<{ nome: string; conteudo: string }>
  } {
    const arquivos = comporArquivosPersonalidade(documentosDoPedido)
    return arquivos.length ? { arquivos } : {}
  }

  // ==========================================================================
  // Falha: ultimoErro + retry com backoff; esgotado → 'falha' + alerta
  // ==========================================================================

  private async registrarFalha(pedidoId: number, erro: unknown): Promise<void> {
    const mensagem = resumoDoErro(erro)
    try {
      const db = await this.resolutorDb.obterDbProjeto()
      const agente = await this.carregarAgente(db, pedidoId)
      await db
        .update(agentesProvisionados)
        .set({ ultimoErro: mensagem })
        .where(eq(agentesProvisionados.pedidoId, pedidoId))

      const tentativas = agente?.tentativas ?? this.options.maxTentativas
      if (tentativas < this.options.maxTentativas) {
        const atraso = Math.min(
          this.options.intervalMs * 2 ** Math.max(0, tentativas - 1),
          BACKOFF_MAXIMO_MS,
        )
        this.backoff.set(pedidoId, this.options.now().getTime() + atraso)
        this.logger.warn(
          `Provisionamento do pedido ${pedidoId} falhou (tentativa ${tentativas}/${String(this.options.maxTentativas)}): ${mensagem} — nova tentativa em ${String(atraso)}ms`,
        )
        return
      }
      await this.finalizarFalha(db, pedidoId, mensagem, agente?.id ?? null)
    } catch (falhaRegistro) {
      this.logger.error(
        `Falha ao registrar erro de provisionamento do pedido ${pedidoId}: ${resumoDoErro(falhaRegistro)} (erro original: ${mensagem})`,
      )
    }
  }

  private async finalizarFalha(
    db: ProjetoDb,
    pedidoId: number,
    mensagem: string,
    agenteId: number | null,
  ): Promise<void> {
    const alterou = await this.migrarPedido(db, pedidoId, "provisionando", "falha")
    await db
      .update(agentesProvisionados)
      .set({ status: "falha", ultimoErro: mensagem })
      .where(eq(agentesProvisionados.pedidoId, pedidoId))
    this.backoff.delete(pedidoId)

    // Alerta à Global EXATAMENTE uma vez por pedido: só quando este processo
    // fez a transição real para 'falha' no pedido (reentregas não repetem).
    if (alterou) {
      this.logger.error(
        `Provisionamento do pedido ${pedidoId} esgotou as tentativas — pedido marcado como 'falha'`,
      )
      // Persistir ANTES do send (REQ-NF-002): se o Telegram cair, a
      // evidência fica no banco. Falha da própria gravação é só logada —
      // jamais bloqueia a notificação nem o fluxo de falha limpa.
      try {
        await db.insert(alertasFalhas).values({
          pedidoId,
          agenteId,
          origem: "provisionamento",
          classe: "permanente",
          mensagem,
          resolvido: false,
        })
      } catch (erroPersistencia) {
        this.logger.error(
          `Falha ao persistir alerta do pedido ${pedidoId}: ${resumoDoErro(erroPersistencia)}`,
        )
      }
      try {
        await this.alertas.send(
          `🚨 Provisionamento da Vitrine IA FALHOU definitivamente: pedido ${pedidoId}, ` +
            `tentativas=${String(this.options.maxTentativas)}. Motivo: ${mensagem}`,
        )
      } catch (erroAlerta) {
        this.logger.error(`Falha ao alertar a Global sobre o pedido ${pedidoId}: ${resumoDoErro(erroAlerta)}`)
      }
    }
  }

  // ==========================================================================
  // Acesso ao banco do projeto (drizzle do `obterDbProjeto()` canônico)
  // ==========================================================================

  /** UPDATE condicional de status do pedido; true quando este processo moveu a linha. */
  private async migrarPedido(
    db: ProjetoDb,
    pedidoId: number,
    de: StatusPedido,
    para: StatusPedido,
    extras: { linkAgente?: string; scriptEmbed?: string } = {},
  ): Promise<boolean> {
    const [resultado] = await db
      .update(pedidos)
      .set({ status: para, ...extras })
      .where(and(eq(pedidos.id, pedidoId), eq(pedidos.status, de)))
    return affectedRowsDe(resultado) > 0
  }

  private async concluirEntrega(
    db: ProjetoDb,
    pedidoId: number,
    agentId: string,
    link: string,
    script: string,
  ): Promise<void> {
    const alterou = await this.migrarPedido(db, pedidoId, "provisionando", "entregue", {
      linkAgente: link,
      scriptEmbed: script,
    })
    // Cadastro do cliente no core (task-p16-1262): SOMENTE na transição real
    // provisionando→entregue — reprocessamento não reexecuta, e a própria
    // etapa é idempotente (usuário existente reaproveitado, vínculo upsert,
    // pedido atualizado só quando usuario_id é NULL). Nunca lança (R3): fica
    // AGUARDADA antes do e-mail para o e-mail já refletir o acesso habilitado.
    if (alterou) {
      await this.registrarClienteDaEntrega(db, pedidoId)
      void this.enviarMudancaStatusEmail(pedidoId, "entregue")
    }
  }

  /**
   * Cadastro do cliente na entrega do pedido (task-p16-1262, subtarefa 2):
   * usuário SEM senha no core (primeiro acesso por código — auth única, mesmo
   * padrão de `ProvisionService.provisionProject`, a referência canônica) +
   * vínculo `visualizador` no projeto da vitrine (slug canônico resolvido no
   * core — nenhum projeto novo) + persistência de `pedidos.usuario_id` quando
   * NULL (o matching lazy por e-mail de `VitrineClienteService.listarMeusPedidos`
   * permanece como fallback; vínculo existente vence).
   *
   * Idempotente e NUNCA lançável (padrão R3 do próprio worker): falha em
   * qualquer passo termina em log e a entrega segue íntegra.
   */
  private async registrarClienteDaEntrega(db: ProjetoDb, pedidoId: number): Promise<void> {
    try {
      if (!this.authRepo || !this.usuariosRepo) {
        this.logger.warn(
          `Cadastro do cliente do pedido ${pedidoId} pulado: repositórios do core indisponíveis`,
        )
        return
      }
      const pedido = await this.carregarPedido(db, pedidoId)
      if (!pedido) return
      const email = pedido.email.trim().toLowerCase()
      if (!isValidEmail(email)) {
        this.logger.warn(
          `Cadastro do cliente do pedido ${pedidoId} pulado: e-mail do pedido inválido`,
        )
        return
      }

      // 1) Usuário no core: reaproveita o existente; cria sem senha quando não há.
      const existente = await this.authRepo.findUsuarioByIdentifier("email", email)
      let usuarioId: number
      if (existente) {
        usuarioId = Number(existente.id)
      } else {
        const nome =
          (pedido.nomeContato.trim() || pedido.nomeNegocio.trim()) || email.split("@")[0] || email
        usuarioId = Number(
          await this.usuariosRepo.criarUsuario({ nome, email, passwordHash: null }),
        )
      }
      if (!Number.isInteger(usuarioId) || usuarioId <= 0) {
        throw new Error(`id de usuário inválido após cadastro no core (pedido ${pedidoId})`)
      }

      // 2) Vínculo 'visualizador' no projeto da vitrine (upsert idempotente).
      const projetoId = await this.resolutorDb.obterProjetoId?.()
      if (!projetoId) {
        this.logger.warn(
          `Cadastro do cliente do pedido ${pedidoId} incompleto: projeto da vitrine não resolvido no core`,
        )
        return
      }
      await this.usuariosRepo.criarVinculo(usuarioId, Number(projetoId), "visualizador")

      // 3) Pedido vinculado — só quando ainda sem vínculo (nunca sobrescreve).
      await db
        .update(pedidos)
        .set({ usuarioId })
        .where(and(eq(pedidos.id, pedidoId), isNull(pedidos.usuarioId)))

      this.logger.log(
        `Cliente do pedido ${pedidoId} cadastrado no core (usuário ${usuarioId}, visualizador do projeto ${String(projetoId)})`,
      )
    } catch (erro) {
      // R3: cadastro é etapa acessória da entrega — nunca altera o status do
      // pedido nem derruba o pipeline do provisionamento.
      this.logger.error(
        `Cadastro do cliente do pedido ${pedidoId} falhou (sem efeito na entrega): ${resumoDoErro(erro)}`,
      )
    }
  }

  /**
   * Disparo do e-mail de mudança de status (tarefa 1158): lê o e-mail do
   * cliente do pedido (a `carregarPedido` já traz `email`) e dispara a
   * notificação — NUNCA lança (R3): qualquer falha termina em log e o
   * fluxo do pedido segue. `falha` não gera e-mail ao cliente (decisão
   * registrada — alerta interno já existe via alertasFalhas/Telegram).
   */
  private async enviarMudancaStatusEmail(
    pedidoId: number,
    novoStatus: StatusPedido,
  ): Promise<void> {
    if (novoStatus === "falha") return
    try {
      if (!this.emails) return
      const db = await this.resolutorDb.obterDbProjeto()
      const pedido = await this.carregarPedido(db, pedidoId)
      if (!pedido) return
      await this.emails.enviarMudancaStatus({
        nomeContato: pedido.nomeContato,
        email: pedido.email,
        planoNome: await this.planoNomeDoPedido(pedido.planoId),
        novoStatus,
        token: pedido.tokenAcompanhamento,
        baseWeb: this.env.vitrineWebBaseUrl,
      })
    } catch (erro) {
      this.logger.error(
        `E-mail de ${novoStatus} do pedido ${pedidoId} falhou (sem efeito no fluxo): ${resumoDoErro(erro)}`,
      )
    }
  }

  /** Nome do plano do pedido (resumo dos e-mails de status) — falha vira "". */
  private async planoNomeDoPedido(planoId: number): Promise<string> {
    try {
      const db = await this.resolutorDb.obterDbProjeto()
      return await this.carregarPlanoNome(db, planoId)
    } catch {
      return ""
    }
  }

  private async carregarPedido(db: ProjetoDb, pedidoId: number): Promise<LinhaPedido | null> {
    const linhas = await db
      .select({
        id: pedidos.id,
        status: pedidos.status,
        nomeNegocio: pedidos.nomeNegocio,
        nomeContato: pedidos.nomeContato,
        email: pedidos.email,
        telefone: pedidos.telefone,
        informacoesNegocio: pedidos.informacoesNegocio,
        ciclo: pedidos.ciclo,
        planoId: pedidos.planoId,
        nomeAgente: pedidos.nomeAgente,
        tokenAcompanhamento: pedidos.tokenAcompanhamento,
      })
      .from(pedidos)
      .where(eq(pedidos.id, pedidoId))
      .limit(1)
    const linha = linhas[0]
    if (!linha) return null
    return {
      id: Number(linha.id),
      status: linha.status as StatusPedido,
      nomeNegocio: String(linha.nomeNegocio),
      nomeContato: String(linha.nomeContato),
      email: String(linha.email),
      telefone: String(linha.telefone),
      informacoesNegocio: linha.informacoesNegocio == null ? null : String(linha.informacoesNegocio),
      ciclo: linha.ciclo as "mensal" | "anual",
      planoId: Number(linha.planoId),
      nomeAgente: linha.nomeAgente == null ? null : String(linha.nomeAgente),
      tokenAcompanhamento: String(linha.tokenAcompanhamento ?? ""),
    }
  }

  private async carregarAgente(db: ProjetoDb, pedidoId: number): Promise<LinhaAgente | null> {
    const linhas = await db
      .select({
        id: agentesProvisionados.id,
        status: agentesProvisionados.status,
        openclawAgenteId: agentesProvisionados.openclawAgenteId,
        nome: agentesProvisionados.nome,
        personalidade: agentesProvisionados.personalidade,
        linkAcesso: agentesProvisionados.linkAcesso,
        scriptEmbed: agentesProvisionados.scriptEmbed,
        tentativas: agentesProvisionados.tentativas,
        ultimoErro: agentesProvisionados.ultimoErro,
      })
      .from(agentesProvisionados)
      .where(eq(agentesProvisionados.pedidoId, pedidoId))
      .limit(1)
    const linha = linhas[0]
    if (!linha) return null
    return {
      id: Number(linha.id),
      status: linha.status as LinhaAgente["status"],
      openclawAgenteId: linha.openclawAgenteId == null ? null : String(linha.openclawAgenteId),
      nome: linha.nome == null ? null : String(linha.nome),
      personalidade: (linha.personalidade as PersonalidadeResponseV1 | null) ?? null,
      linkAcesso: linha.linkAcesso == null ? null : String(linha.linkAcesso),
      scriptEmbed: linha.scriptEmbed == null ? null : String(linha.scriptEmbed),
      tentativas: Number(linha.tentativas ?? 0),
      ultimoErro: linha.ultimoErro == null ? null : String(linha.ultimoErro),
    }
  }

  /**
   * `garantirLinhaAgente` — UNIQUE pedido_id torna a garantia idempotente:
   * linha existente é reaproveitada; corrida paralela que colide no INSERT
   * (ER_DUP_ENTRY) relê a linha alheia (nunca duplica agente).
   */
  private async garantirLinhaAgente(db: ProjetoDb, pedidoId: number, nome: string): Promise<LinhaAgente> {
    const existente = await this.carregarAgente(db, pedidoId)
    if (existente) return existente
    try {
      await db
        .insert(agentesProvisionados)
        .values({ pedidoId, nome, status: "pendente" })
    } catch (erro) {
      if ((erro as { code?: string } | null)?.code !== "ER_DUP_ENTRY") throw erro
    }
    const linha = await this.carregarAgente(db, pedidoId)
    if (!linha) {
      throw new Error(`linha de agentes_provisionados ausente após garantia (pedido ${pedidoId})`)
    }
    return linha
  }

  private async carregarDocumentos(db: ProjetoDb, pedidoId: number): Promise<DocumentoParaContexto[]> {
    const linhas = await db
      .select({
        id: documentos.id,
        nomeOriginal: documentos.nomeOriginal,
        tipoConteudo: documentos.tipoConteudo,
        textoExtraido: documentos.textoExtraido,
      })
      .from(documentos)
      .where(eq(documentos.pedidoId, pedidoId))
    return linhas.map((linha) => ({
      id: Number(linha.id),
      nomeOriginal: linha.nomeOriginal == null ? null : String(linha.nomeOriginal),
      tipoConteudo: linha.tipoConteudo as DocumentoParaContexto["tipoConteudo"],
      textoExtraido: linha.textoExtraido == null ? null : String(linha.textoExtraido),
    }))
  }

  private async carregarPlanoNome(db: ProjetoDb, planoId: number): Promise<string> {
    const linhas = await db
      .select({ nome: planos.nome })
      .from(planos)
      .where(eq(planos.id, planoId))
      .limit(1)
    return linhas[0]?.nome ? String(linhas[0].nome) : `plano ${planoId}`
  }
}
