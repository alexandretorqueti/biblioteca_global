/**
 * VitrineAssinaturasInadimplenciaService — máquina de estado da inadimplência
 * (tarefa 1268 — R5, subtarefa 6).
 *
 * Ciclo periódico (padrão `VitrineAssinaturasReconciler`: setInterval + unref,
 * trava `rodando`, batchSize e relógio injetáveis) acionado por SEU próprio
 * timer e também no fim de cada reconciliação do S5 (colaborador @Optional —
 * os dois gatilhos compartilham a mesma trava, e o ciclo é idempotente).
 *
 * Para cada pedido com `status_assinatura` viva ('ativa' | 'inadimplente'):
 * - 'ativa' com `proxima_cobranca` vencida há MAIS de `VITRINE_ASSINATURA_-
 *   DIAS_GRACA` dias (default 7, validado no EnvService) sem lançamento
 *   aprovado → UPDATE CONDICIONAL (`WHERE status_assinatura='ativa'`) para
 *   'inadimplente' + `inadimplente_desde` = agora, e suspensão do atendente
 *   no OpenClaw Console.
 * - suspensão/reativação são IDEMPOTENTES e AUDITÁVEIS: consulta-se o estado
 *   REAL do agente via GET /api/agents/:id/files; o marcador estável
 *   `MARCADOR_SUSPENSAO_ASSINATURA` no AGENTS.md escrito denuncia que o
 *   agente já está suspenso (PUT exatamente 1× por transição real).
 * - regularização (webhook/reconciler/manual → `registrarRenovacaoAssinatura`
 *   volta o estado para 'ativa') reativa AUTOMATICAMENTE: hook dedicado
 *   `reativarAposRegularizacao` +, como rede de segurança, o próprio ciclo —
 *   pedido 'ativa' com marcador presente é reativado (reparo de falha de
 *   console anterior). A reativação RECOMPOSE os 5 arquivos com a MESMA
 *   função pura do worker (`comporArquivosContexto`) e as MESMAS fontes do
 *   projeto (personalidade persistida + pedido + documentos), produzindo
 *   conteúdo byte-idêntico ao provisionado.
 *
 * Invariantes (R5/R9):
 * - **NUNCA exclui nada.** A interface `OpenClawConsoleTransporte` não expõe
 *   delete e este serviço só usa GET/PUT de arquivos; o atendente suspenso
 *   deixa de responder (arquivos de contexto substituídos por aviso), mas o
 *   agente, sua workspace e demais arquivos permanecem intactos.
 * - **Falha de console não impede o estado de cobrança**: transições DB
 *   acontecem independentemente; erros de GET/PUT viram log (transitórios
 *   warn / permanentes error) e são re-tentados pelos ciclos seguintes.
 * - `pedidos.status` (provisionamento/entrega) jamais é tocado — pedido
 *   entregue permanece entregue (R9).
 * - Pedidos legados/avulsos (`status_assinatura` NULL) nem entram no scan.
 * - Suspender não cancela a assinatura no PSP: renovação aprovada que chegar
 *   durante a suspensão regulariza tudo (S4/S5 já o fazem; aqui reativa).
 */
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common"
import { and, asc, eq, inArray } from "drizzle-orm"
import {
  parsePersonalidadeResponseV1,
  type PersonalidadeResponseV1,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  documentos,
  pedidos,
  planos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../config/env.service"
import type { ProjetoDb } from "../crud/project-db.factory"
import { VitrineProvisionamentoService } from "../vitrine-provisionamento/provisionamento.service"
import { OpenClawConsoleError } from "../vitrine-provisionamento/provisionamento.tipos"
import {
  comporArquivosContexto,
  type DocumentoParaContexto,
  type PedidoParaContexto,
} from "../vitrine-provisionamento/provisionamento.contexto"
import { VitrinePublicaService } from "./vitrine-publica.service"

/**
 * Marcador estável escrito no topo do AGENTS.md suspenso. É a fonte de
 * verdade consultável no console para "este atendente está suspenso por
 * inadimplência?" — torna suspensão e reativação idempotentes mesmo após
 * reinício de processo (nenhuma memória local envolvida).
 */
export const MARCADOR_SUSPENSAO_ASSINATURA = "<!-- vitrine:assinatura-suspensa -->"

/** Batch padrão do ciclo (paridade com o reconciliador de assinaturas S5). */
const BATCH_PADRAO = 50

/** Dia em milissegundos — carência contada em dias corridos de 24 h. */
const DIA_MS = 86_400_000

export interface VitrineAssinaturasInadimplenciaOptions {
  intervalMs?: number
  batchSize?: number
  now?: () => Date
  diasGraca?: number
}

interface LinhaAssinaturaScan {
  id: number
  statusAssinatura: "ativa" | "inadimplente" | "cancelada" | "expirada" | null
  proximaCobranca: Date | string | null
}

interface LinhaAgenteAtivo {
  agentId: string
  personalidade: PersonalidadeResponseV1 | null
}

function resumoDoErro(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

function affectedRowsDe(resultado: unknown): number {
  const bruto = resultado as { affectedRows?: number } | undefined
  return Number(bruto?.affectedRows ?? 0)
}

/** Data vinda do MySQL (Date) ou de fixture/JSON (string ISO) → Date | null. */
function parseData(valor: Date | string | null | undefined): Date | null {
  if (valor == null) return null
  if (valor instanceof Date) return Number.isNaN(valor.getTime()) ? null : valor
  const data = new Date(String(valor))
  return Number.isNaN(data.getTime()) ? null : data
}

/** Conteúdo do AGENTS.md suspenso (aviso claro; o marcador abre o arquivo). */
export function conteudoAgentsSuspenso(nomeNegocio: string): string {
  return [
    MARCADOR_SUSPENSAO_ASSINATURA,
    "",
    "# ATENDIMENTO SUSPENSO — INADIMPLÊNCIA",
    "",
    nomeNegocio
      ? `O atendimento do negócio **${nomeNegocio}** está SUSPENSO.`
      : "O atendimento deste agente está SUSPENSO.",
    "",
    "A assinatura da Vitrine IA está inadimplente (cobrança vencida sem",
    "pagamento aprovado dentro do período de graça).",
    "",
    "**Regra absoluta desta sessão:** NÃO responda a nenhuma mensagem de",
    "cliente, em canal nenhum, com nenhum conteúdo. Se um cliente falar com",
    "você, oriente-o a procurar a equipe do negócio pelo canal habitual.",
    "",
    "A regularização do pagamento reativa este atendente automaticamente —",
    "todos os arquivos originais serão restaurados sem perda.",
    "",
  ].join("\n")
}

/** Conteúdo do SOUL.md suspenso (override comportamental explícito). */
export function conteudoSoulSuspenso(): string {
  return [
    MARCADOR_SUSPENSAO_ASSINATURA,
    "",
    "# ALMA — ATENDIMENTO SUSPENSO",
    "",
    "Neste estado você está **fora de operação por inadimplência da",
    "assinatura** (veja AGENTS.md). Sua personalidade e memória continuam",
    "aqui, mas estão SOBRESCRITAS por esta instrução enquanto o marcador",
    "persistir:",
    "",
    "- Nunca atenda clientes.",
    "- Nunca aprenda, venda ou agende.",
    "- A única ação correta é orientar para o canal direto do negócio.",
    "",
  ].join("\n")
}

@Injectable()
export class VitrineAssinaturasInadimplenciaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VitrineAssinaturasInadimplenciaService.name)
  private timer: NodeJS.Timeout | null = null
  private rodando = false
  private readonly options: Required<Pick<VitrineAssinaturasInadimplenciaOptions, "batchSize" | "now">> &
    Pick<VitrineAssinaturasInadimplenciaOptions, "intervalMs" | "diasGraca">

  constructor(
    @Inject(VitrinePublicaService) private readonly vitrine: VitrinePublicaService,
    @Inject(VitrineProvisionamentoService) private readonly consoleService: VitrineProvisionamentoService,
    @Inject(EnvService) private readonly env: EnvService,
    // @Optional por último: mantém válidas as construções posicionais de
    // specs (3 args) e espelha o padrão do reconciliador S5 (sem token, o
    // default `{}` entra pela assinatura quando Nest não resolve).
    @Optional() optionsInput: VitrineAssinaturasInadimplenciaOptions = {},
  ) {
    this.options = {
      intervalMs: optionsInput.intervalMs ?? env.vitrineAssinaturasReconcileIntervaloMs,
      batchSize: optionsInput.batchSize ?? BATCH_PADRAO,
      now: optionsInput.now ?? (() => new Date()),
      diasGraca: optionsInput.diasGraca,
    }
  }

  onModuleInit(): void {
    if (this.timer) return
    void this.avaliarCiclo()
    this.timer = setInterval(() => {
      void this.avaliarCiclo()
    }, this.options.intervalMs)
    this.timer.unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Dias de graça vigentes (override de spec ou EnvService lido por ciclo). */
  private diasGracaAtuais(): number {
    return this.options.diasGraca ?? this.env.vitrineAssinaturaDiasGraca
  }

  /**
   * Varre assinaturas vivas e executa as três transições possíveis. Um erro
   * por pedido não derruba o ciclo; o próprio job é o retry de qualquer
   * falha de console (R5: estado de cobrança nunca depende do console).
   */
  async avaliarCiclo(): Promise<void> {
    if (this.rodando) return
    this.rodando = true
    try {
      const diasGraca = this.diasGracaAtuais()
      const agora = this.options.now()
      const db = await this.vitrine.obterDbProjeto()
      const alvos = await this.listarAlvos(db)
      for (const linha of alvos) {
        try {
          await this.avaliarPedido(db, linha, diasGraca, agora)
        } catch (erro) {
          this.logger.warn(
            `ciclo de inadimplência: pedido ${String(linha.id)} falhou (próximo ciclo tenta denovo): ${resumoDoErro(erro)}`,
          )
        }
      }
    } catch (erro) {
      this.logger.error(`falha no ciclo de inadimplência de assinaturas: ${resumoDoErro(erro)}`)
    } finally {
      this.rodando = false
    }
  }

  /**
   * Entrada do hook de regularização (R5): chamado por
   * `registrarRenovacaoAssinatura` logo após o lançamento aprovado que limpou
   * a inadimplência. Reativa o atendente no console (idempotente — o GET vê
   * o marcador). NUNCA lança para o chamador: falha de console é logada e o
   * ciclo periódico re-tenta; o estado de cobrança já está garantido no DB.
   */
  async reativarAposRegularizacao(pedidoId: number): Promise<void> {
    try {
      const db = await this.vitrine.obterDbProjeto()
      await this.sincronizarConsole(db, pedidoId, /* suspenso */ false)
    } catch (erro) {
      this.logger.warn(
        `reativação pós-regularização do pedido ${String(pedidoId)} falhou no console (ciclo re-tenta): ${resumoDoErro(erro)}`,
      )
    }
  }

  private async listarAlvos(db: ProjetoDb): Promise<LinhaAssinaturaScan[]> {
    const linhas = await db
      .select({
        id: pedidos.id,
        statusAssinatura: pedidos.statusAssinatura,
        proximaCobranca: pedidos.proximaCobranca,
      })
      .from(pedidos)
      .where(inArray(pedidos.statusAssinatura, ["ativa", "inadimplente"]))
      .limit(this.options.batchSize)
    return linhas.map((l) => ({
      id: Number(l.id),
      statusAssinatura: l.statusAssinatura,
      proximaCobranca: l.proximaCobranca ?? null,
    }))
  }

  private async avaliarPedido(
    db: ProjetoDb,
    linha: LinhaAssinaturaScan,
    diasGraca: number,
    agora: Date,
  ): Promise<void> {
    if (linha.statusAssinatura === "inadimplente") {
      // Estado já decidido; só garante que o console reflete a suspensão
      // (idempotente: GET com marcador presente não escreve nada).
      await this.sincronizarConsole(db, linha.id, true)
      return
    }
    if (linha.statusAssinatura !== "ativa") return

    const proxima = parseData(linha.proximaCobranca)
    // Sem âncora de vencimento não há inadimplência possível (assinatura
    // recém-criada cujo primeiro ciclo ainda não recalculou).
    if (proxima === null) return

    const vencidoHaMs = agora.getTime() - proxima.getTime()
    if (vencidoHaMs > diasGraca * DIA_MS) {
      // Transição condicional: 2× do ciclo ≡ 1× (só o UPDATE que ainda
      // encontra 'ativa' transiciona; affectedRows é a prova auditável).
      const [resultado] = await db
        .update(pedidos)
        .set({ statusAssinatura: "inadimplente", inadimplenteDesde: agora })
        .where(and(eq(pedidos.id, linha.id), eq(pedidos.statusAssinatura, "ativa")))
      if (affectedRowsDe(resultado) === 1) {
        this.logger.warn(
          `Pedido ${String(linha.id)}: assinatura inadimplente — vencida há ${String(Math.floor(vencidoHaMs / DIA_MS))} dia(s), carência de ${String(diasGraca)} dia(s) excedida sem lançamento aprovado (proxima_cobranca ${proxima.toISOString()}); inadimplente_desde ${agora.toISOString()}`,
        )
      }
      await this.sincronizarConsole(db, linha.id, true)
      return
    }

    // 'ativa' em dia: rede de segurança — se o console ainda mostra o
    // agente suspenso (reativação que falhou), restaura (1×, idempotente).
    await this.sincronizarConsole(db, linha.id, false)
  }

  private async sincronizarConsole(
    db: ProjetoDb,
    pedidoId: number,
    suspenso: boolean,
  ): Promise<void> {
    const agente = await this.carregarAgente(db, pedidoId)
    if (!agente) return

    let suspensoNoConsole: boolean
    try {
      const leitura = await this.consoleService.lerArquivosContexto(agente.agentId)
      const agents = leitura.files.find((f) => f.name === "AGENTS.md")
      suspensoNoConsole = (agents?.content ?? "").includes(MARCADOR_SUSPENSAO_ASSINATURA)
    } catch (erro) {
      this.logConsoleErro(`leitura de arquivos (pedido ${String(pedidoId)})`, erro)
      return
    }

    if (suspenso === suspensoNoConsole) return // estado já correto — 0 escritas

    try {
      if (suspenso) {
        await this.escreverSuspensao(db, pedidoId, agente.agentId)
      } else {
        await this.restaurarContexto(db, pedidoId, agente)
      }
    } catch (erro) {
      this.logConsoleErro(
        `${suspenso ? "suspensão" : "reativação"} do atendente (pedido ${String(pedidoId)})`,
        erro,
      )
    }
  }

  private async escreverSuspensao(
    db: ProjetoDb,
    pedidoId: number,
    agentId: string,
  ): Promise<void> {
    const pedido = await this.carregarPedidoContexto(db, pedidoId)
    await this.consoleService.escreverArquivosContexto({
      agentId,
      arquivos: [
        { nome: "AGENTS.md", conteudo: conteudoAgentsSuspenso(pedido?.nomeNegocio ?? "") },
        { nome: "SOUL.md", conteudo: conteudoSoulSuspenso() },
      ],
    })
    this.logger.warn(
      `Pedido ${String(pedidoId)}: atendente ${agentId} SUSPENSO por inadimplência — AGENTS.md/SOUL.md substituídos pelo aviso (idempotente via marcador); nenhuma exclusão`,
    )
  }

  /**
   * Reativação: recomposição determinística dos 5 arquivos com as MESMAS
   * funções/fontes do worker de provisionamento — conteúdo byte-idêntico ao
   * original, sem depender de snapshot (a personalidade v1 persistida na
   * tabela agentes_provisionados é a fonte).
   */
  private async restaurarContexto(
    db: ProjetoDb,
    pedidoId: number,
    agente: LinhaAgenteAtivo,
  ): Promise<void> {
    if (!agente.personalidade) {
      this.logger.error(
        `Pedido ${String(pedidoId)}: personalidade ausente/inválida na base — reativação do console adiada (agente ${agente.agentId} permanece suspenso; restaurar via painel/reprovisionamento)`,
      )
      return
    }
    const pedido = await this.carregarPedidoContexto(db, pedidoId)
    if (!pedido) {
      this.logger.error(
        `Pedido ${String(pedidoId)}: linha de pedido ausente na reativação — adiada`,
      )
      return
    }
    const docs = await this.carregarDocumentos(db, pedidoId)
    const { arquivos, truncados } = comporArquivosContexto({
      personalidade: agente.personalidade,
      pedido,
      documentos: docs,
    })
    for (const nomeArquivo of truncados) {
      this.logger.warn(
        `Pedido ${String(pedidoId)}: ${nomeArquivo} truncado ao limite do console na reativação`,
      )
    }
    await this.consoleService.escreverArquivosContexto({ agentId: agente.agentId, arquivos })
    this.logger.log(
      `Pedido ${String(pedidoId)}: atendente ${agente.agentId} REATIVADO — contexto recomposto das fontes do projeto (${String(arquivos.length)} arquivos restaurados)`,
    )
  }

  /** Agente provisionado do pedido, ou null (nunca provisionado/sem id). */
  private async carregarAgente(db: ProjetoDb, pedidoId: number): Promise<LinhaAgenteAtivo | null> {
    const linhas = await db
      .select({
        openclawAgenteId: agentesProvisionados.openclawAgenteId,
        personalidade: agentesProvisionados.personalidade,
      })
      .from(agentesProvisionados)
      .where(eq(agentesProvisionados.pedidoId, pedidoId))
      .limit(1)
    const linha = linhas[0]
    if (!linha) return null
    const agentId = linha.openclawAgenteId == null ? "" : String(linha.openclawAgenteId).trim()
    if (!agentId) return null
    let personalidade: PersonalidadeResponseV1 | null = null
    if (linha.personalidade != null) {
      try {
        personalidade = parsePersonalidadeResponseV1(linha.personalidade)
      } catch {
        personalidade = null
      }
    }
    return { agentId, personalidade }
  }

  /** Mesmos campos que o worker usa para compor contexto (parity R9). */
  private async carregarPedidoContexto(
    db: ProjetoDb,
    pedidoId: number,
  ): Promise<PedidoParaContexto | null> {
    const linhas = await db
      .select({
        id: pedidos.id,
        nomeNegocio: pedidos.nomeNegocio,
        nomeContato: pedidos.nomeContato,
        email: pedidos.email,
        telefone: pedidos.telefone,
        informacoesNegocio: pedidos.informacoesNegocio,
        ciclo: pedidos.ciclo,
        planoNome: planos.nome,
        nomeAgente: pedidos.nomeAgente,
      })
      .from(pedidos)
      .innerJoin(planos, eq(planos.id, pedidos.planoId))
      .where(eq(pedidos.id, pedidoId))
      .limit(1)
    const linha = linhas[0]
    if (!linha) return null
    return {
      id: Number(linha.id),
      nomeNegocio: String(linha.nomeNegocio),
      nomeContato: String(linha.nomeContato),
      email: String(linha.email),
      telefone: String(linha.telefone),
      informacoesNegocio: linha.informacoesNegocio == null ? null : String(linha.informacoesNegocio),
      ciclo: linha.ciclo as "mensal" | "anual",
      planoNome: String(linha.planoNome),
      nomeAgente: linha.nomeAgente == null ? null : String(linha.nomeAgente),
    }
  }

  private async carregarDocumentos(
    db: ProjetoDb,
    pedidoId: number,
  ): Promise<DocumentoParaContexto[]> {
    const linhas = await db
      .select({
        id: documentos.id,
        nomeOriginal: documentos.nomeOriginal,
        tipoConteudo: documentos.tipoConteudo,
        textoExtraido: documentos.textoExtraido,
      })
      .from(documentos)
      .where(eq(documentos.pedidoId, pedidoId))
      .orderBy(asc(documentos.id))
    return linhas.map((linha) => ({
      id: Number(linha.id),
      nomeOriginal: linha.nomeOriginal == null ? null : String(linha.nomeOriginal),
      tipoConteudo: linha.tipoConteudo as DocumentoParaContexto["tipoConteudo"],
      textoExtraido: linha.textoExtraido == null ? null : String(linha.textoExtraido),
    }))
  }

  private logConsoleErro(contexto: string, erro: unknown): void {
    const mensagem =
      erro instanceof OpenClawConsoleError
        ? `console ${erro.classe}/${erro.motivo}: ${erro.message}`
        : resumoDoErro(erro)
    // Falha de console é SEMPRE não-bloqueante para a cobrança (R5); o
    // ciclo periódico é o retry natural — nada aqui joga para o chamador.
    this.logger.warn(
      `inadimplência: ${contexto} falhou no console (estado de cobrança preservado; retry no próximo ciclo): ${mensagem}`,
    )
  }

  /** Exposto para specs/diagnóstico: status do timer do ciclo. */
  get cicloAtivo(): boolean {
    return this.timer !== null
  }
}
