/**
 * AgendadorPublicacaoService — o "na hora" da publicação (macro #11,
 * "Agenda editorial", subtarefa 3 — fecha o caminho UC-04 até o pack pendente).
 *
 * `onModuleInit` → `setInterval(...).unref()` com primeiro tick imediato
 * (mesmo padrão de `billing/billing-reconciler.ts`). Intervalo via env
 * `AGENDA_PUBLICACAO_INTERVALO_MS` (default 60s). `tick()` é determinístico
 * para testes: relógio injetável (`options.now`) e execução sequencial com
 * guarda anti-sobreposição — nenhum teste depende de timer real.
 *
 * A cada tick, para cada projeto marketingglobal (listagem no core pelo slug;
 * o MESMO resolvedor de bancos do st1 seleciona o banco do projeto):
 *  1. seleciona publicações `status='agendada'` com `agendado_para <= agora`
 *     (lote limitado, ordem determinística);
 *  2. gera o ManualPack via `PackService.gerarPack` (st2 — idempotente por
 *     chave canônica do pack);
 *  3. grava `publicacao.status='manual_pendente'` com UPDATE CONDICIONADO a
 *     `status='agendada'`: só quem ganhou a corrida notifica — dois ticks
 *     seguidos com a mesma vencida não produzem dois packs/notificações;
 *  4. notifica o admin in-app via `RealtimeService.publicarNotificacoes`
 *     (`type: 'notification.created'`; o serviço interno publica no canal
 *     `notifications:{projetoId}:{usuarioId}`; admin de
 *     `ORQUESTRADOR_ADMIN_USUARIO_ID`) seguindo a ORDEM do contrato
 *     `orquestrador/notificador-falha.ts`: push → fallback `audit_log` →
 *     log de erro. Notificação nunca trava o tick nem reverte o pack.
 *
 * Erro transitório (storage/banco/validação): `tentativas++` em coluna já
 * existente e nova varredura no próximo tick (backoff natural do intervalo —
 * nenhuma mudança de schema). Esgotadas `maxTentativas` (3), a publicação vai
 * a `status='falha_publish'` com alerta pela MESMA via de notificação
 * (FR-05.5). Uma falha nunca derruba o timer: o tick captura por varredura,
 * por projeto e por publicação.
 *
 * O worker NÃO publica nada (v1 manual): nenhuma escrita em `pecas`, nenhum
 * status `publicando`/`publicada`, nenhuma chamada a provider de publicação.
 * Os únicos INSERTs de `audit_log` feitos aqui são os de NOTIFICAÇÃO
 * (fallback do push) — nunca audit de "publicação realizada".
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from "@nestjs/common"
import { and, eq } from "drizzle-orm"

import { projetos } from "../../../../../database/schema"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { EnvService } from "../../config/env.service"
import { SLUG_PROJETO_GUARDRAILS } from "../guardrails/tipos"
import {
  resolverAdminUsuarioIdEnv,
  type RealtimeNotificacoesPort,
} from "../orquestrador/notificador-falha"
import { RealtimeService } from "../realtime/realtime.service"
import {
  AGENDA_REPOSITORIO_RESOLVEDOR,
  ENTIDADE_PUBLICACOES,
  type PublicacaoVencida,
  type RepositorioAgenda,
  type ResolvedorDeRepositorioAgenda,
} from "./agenda.repositorio"
import { PackService, type ResultadoPack } from "./pack.service"

// ============================================================================
// Tokens e constantes
// ============================================================================

/** Port: ids dos projetos cuja agenda este worker varre (slug marketingglobal). */
export const AGENDA_PROJETOS_LISTEIRO = Symbol("AGENDA_PROJETOS_LISTEIRO")

/** Tentativas por publicação vencida antes do `falha_publish` + alerta. */
export const TENTATIVAS_AGENDADOR_MAX = 3
/** Publicações processadas por projeto por tick (lote do `LIMIT`). */
export const LOTE_PUBLICACOES_VENCIDAS = 50
/** Fallback literal do intervalo quando não há EnvService (specs). */
export const INTERVALO_AGENDADOR_PADRAO_MS = 60_000

/** `ator` das linhas de auditoria geradas por este worker. */
export const ATOR_AGENDADOR_PUBLICACAO = "agendador_publicacao"
export const ACAO_NOTIFICACAO_MANUAL_PENDENTE = "notificacao_manual_pendente"
export const ACAO_NOTIFICACAO_FALHA_PUBLISH = "notificacao_falha_publish"

// ============================================================================
// Listador de projetos (produção: core pelo slug marketingglobal)
// ============================================================================

export interface ListadorDeProjetosAgenda {
  /** Ids ativos dos projetos de agenda; erro = tick captura, loga e segue. */
  listaProjetos(): Promise<number[]>
}

/** Core DB (drizzle) — mesma fonte/porta usada pelos demais workers. */
export class ListadorProjetosAgendaCoreDb implements ListadorDeProjetosAgenda {
  constructor(
    private readonly coreDb: CoreDb,
    private readonly slug: string = SLUG_PROJETO_GUARDRAILS,
  ) {}

  async listaProjetos(): Promise<number[]> {
    const linhas = await this.coreDb
      .select({ id: projetos.id })
      .from(projetos)
      .where(and(eq(projetos.slug, this.slug), eq(projetos.ativo, true)))
      .limit(10)
    return linhas
      .map((linha) => Number(linha.id))
      .filter((id) => Number.isSafeInteger(id) && id > 0)
  }
}

export function criarListadorProjetosAgendaPadrao(
  coreDb: CoreDb,
): ListadorDeProjetosAgenda {
  return new ListadorProjetosAgendaCoreDb(coreDb)
}

// ============================================================================
// Notificações (builders puros — assertáveis no spec)
// ============================================================================

export interface NotificacaoAgendador {
  titulo: string
  corpo: string
  entidade: string
  entidadeId: number
  projetoId: number
  tipo: "manualpack_pendente" | "publicacao_falha_publish"
  [chave: string]: unknown
}

/** Conteúdo da notificação de pack pronto (v1: humanos publicam). */
export function notificacaoManualPendente(args: {
  projetoId: number
  publicacaoId: number
  pack: Pick<
    ResultadoPack,
    "pecaId" | "rev" | "canalId" | "downloadUrl" | "nomeArquivo" | "shortlink" | "chave"
  >
}): NotificacaoAgendador {
  const { pack } = args
  return {
    titulo: `ManualPack pronto — publicação ${String(args.publicacaoId)}`,
    corpo:
      `Peça ${String(pack.pecaId)} (rev ${String(pack.rev)}): baixe "${String(pack.nomeArquivo)}" ` +
      `e suba no canal ${String(pack.canalId)}; cole a URL quando publicar. ${String(pack.downloadUrl)}`,
    entidade: ENTIDADE_PUBLICACOES,
    entidadeId: args.publicacaoId,
    projetoId: args.projetoId,
    tipo: "manualpack_pendente",
    status: "manual_pendente",
    pecaId: pack.pecaId,
    rev: pack.rev,
    canalId: pack.canalId,
    chave: pack.chave,
    downloadUrl: pack.downloadUrl,
    shortlink: pack.shortlink,
  }
}

/** Alerta FR-05.5: tentativas esgotadas → `falha_publish`. */
export function notificacaoFalhaPublish(args: {
  projetoId: number
  publicacaoId: number
  pecaId: number
  tentativas: number
  motivo: string
}): NotificacaoAgendador {
  return {
    titulo: `Publicação ${String(args.publicacaoId)} em falha_publish (${String(args.tentativas)} tentativas)`,
    corpo: args.motivo,
    entidade: ENTIDADE_PUBLICACOES,
    entidadeId: args.publicacaoId,
    projetoId: args.projetoId,
    tipo: "publicacao_falha_publish",
    status: "falha_publish",
    pecaId: args.pecaId,
    tentativas: args.tentativas,
    motivo: args.motivo,
  }
}

const ACAO_AUDIT_POR_TIPO: Record<NotificacaoAgendador["tipo"], string> = {
  manualpack_pendente: ACAO_NOTIFICACAO_MANUAL_PENDENTE,
  publicacao_falha_publish: ACAO_NOTIFICACAO_FALHA_PUBLISH,
}

// ============================================================================
// Worker
// ============================================================================

export interface AgendadorPublicacaoOptions {
  intervalMs?: number
  maxTentativas?: number
  batchSize?: number
  /** Relógio determinístico para testes. */
  now?: () => Date
}

@Injectable()
export class AgendadorPublicacaoService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgendadorPublicacaoService.name)
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly options: Required<AgendadorPublicacaoOptions>

  constructor(
    @Inject(AGENDA_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioAgenda,
    @Inject(PackService)
    private readonly pack: PackService,
    @Inject(AGENDA_PROJETOS_LISTEIRO)
    private readonly listeiro: ListadorDeProjetosAgenda,
    @Optional() @Inject(RealtimeService)
    private readonly realtime?: RealtimeNotificacoesPort | null,
    @Optional() @Inject(EnvService)
    private readonly env?: EnvService | null,
    @Optional() optionsInput: AgendadorPublicacaoOptions = {},
  ) {
    // env @Optional: specs constroem direto sem ConfigModule; em produção o
    // EnvService (@Global) resolve e o env define o intervalo.
    this.options = {
      intervalMs:
        optionsInput.intervalMs ??
        this.env?.agendaPublicacaoIntervaloMs ??
        INTERVALO_AGENDADOR_PADRAO_MS,
      maxTentativas: optionsInput.maxTentativas ?? TENTATIVAS_AGENDADOR_MAX,
      batchSize: optionsInput.batchSize ?? LOTE_PUBLICACOES_VENCIDAS,
      now: optionsInput.now ?? (() => new Date()),
    }
  }

  onModuleInit(): void {
    if (this.timer) return
    void this.tick()
    this.timer = setInterval(() => {
      void this.tick()
    }, this.options.intervalMs)
    this.timer.unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Ciclo completo do agendador. Nunca rejeita: falha de listagem, de banco
   * por projeto ou por publicação fica logada e o próximo tick retoma
   * (uma falha nunca derruba o timer).
   */
  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const agora = this.options.now()
      let projetoIds: number[]
      try {
        projetoIds = await this.listeiro.listaProjetos()
      } catch (erro) {
        this.logger.error(
          `agendador de publicação: falha ao listar projetos: ${mensagemErro(erro)}`,
        )
        return
      }
      for (const projetoId of projetoIds) {
        try {
          await this.tickProjeto(projetoId, agora)
        } catch (erro) {
          this.logger.error(
            `agendador de publicação: projeto ${String(projetoId)} falhou: ${mensagemErro(erro)}`,
          )
        }
      }
    } finally {
      this.running = false
    }
  }

  private async tickProjeto(projetoId: number, agora: Date): Promise<void> {
    const repo = await this.resolvedor.paraProjeto(projetoId)
    const vencidas = await repo.listarPublicacoesVencidas(
      agora,
      this.options.maxTentativas,
      this.options.batchSize,
    )
    for (const publicacao of vencidas) {
      try {
        const pack = await this.pack.gerarPack({
          projetoId,
          publicacaoId: publicacao.id,
        })
        const gravado = await repo.marcarManualPendente(publicacao.id)
        if (!gravado) {
          // Claim concorrente (outro tick/processo moveu a publicação): o
          // pack é idempotente, mas a notificação é só de quem venceu.
          this.logger.debug(
            `publicação ${String(publicacao.id)}: estado mudou em paralelo — sem notificação`,
          )
          continue
        }
        await this.entregarNotificacao(
          repo,
          notificacaoManualPendente({
            projetoId,
            publicacaoId: publicacao.id,
            pack,
          }),
        )
      } catch (erro) {
        try {
          await this.tratarFalhaPublicacao(repo, projetoId, publicacao, erro)
        } catch (erroGestao) {
          // Falha na própria gestão de falha (ex.: banco do projeto caiu):
          // nada travou; o próximo tick revarre e reintenta naturalmente.
          this.logger.error(
            `agendador de publicação: falha ao registrar tentativa da publicação ` +
              `${String(publicacao.id)}: ${mensagemErro(erroGestao)}`,
          )
        }
      }
    }
  }

  /**
   * Erro transitório: `tentativas++` (coluna existente; backoff = próximo
   * tick). Esgotado o limite, o repositório faz o flip `falha_publish` na
   * mesma transação e o alerta segue pela mesma via de notificação.
   */
  private async tratarFalhaPublicacao(
    repo: RepositorioAgenda,
    projetoId: number,
    publicacao: PublicacaoVencida,
    erro: unknown,
  ): Promise<void> {
    const resultado = await repo.registrarTentativaFalha(
      publicacao.id,
      this.options.maxTentativas,
    )
    const motivo = mensagemErro(erro)
    if (!resultado.gravado) {
      this.logger.warn(
        `publicação ${String(publicacao.id)} mudou de estado em paralelo; ` +
          `tentativa não registrada (${motivo})`,
      )
      return
    }
    if (!resultado.esgotada) {
      this.logger.warn(
        `ManualPack da publicação ${String(publicacao.id)} falhou ` +
          `(tentativa ${String(resultado.tentativas)}/${String(this.options.maxTentativas)}): ${motivo}`,
      )
      return
    }
    this.logger.error(
      `publicação ${String(publicacao.id)} em falha_publish após ` +
        `${String(resultado.tentativas)} tentativas: ${motivo}`,
    )
    await this.entregarNotificacao(
      repo,
      notificacaoFalhaPublish({
        projetoId,
        publicacaoId: publicacao.id,
        pecaId: publicacao.pecaId,
        tentativas: resultado.tentativas ?? this.options.maxTentativas,
        motivo,
      }),
    )
  }

  /**
   * Ordem de entrega do contrato `orquestrador/notificador-falha.ts`:
   * push in-app pro admin (`ORQUESTRADOR_ADMIN_USUARIO_ID`) → fallback
   * `audit_log` → log de erro. Nunca lança: notificação não trava o tick.
   */
  private async entregarNotificacao(
    repo: RepositorioAgenda,
    notificacao: NotificacaoAgendador,
  ): Promise<"realtime" | "audit" | "log"> {
    try {
      const adminId = resolverAdminUsuarioIdEnv()
      if (this.realtime && adminId !== null) {
        this.realtime.publicarNotificacoes({
          projectId: notificacao.projetoId,
          usuarioId: adminId,
          type: "notification.created",
          payload: { notification: { ...notificacao } },
        })
        return "realtime"
      }
    } catch (erro) {
      this.logger.warn(
        `push in-app indisponível (publicação ${String(notificacao.entidadeId)}): ` +
          `${mensagemErro(erro)}; fallback audit_log`,
      )
    }
    try {
      await repo.registrarAudit({
        ator: ATOR_AGENDADOR_PUBLICACAO,
        acao: ACAO_AUDIT_POR_TIPO[notificacao.tipo],
        entidade: notificacao.entidade,
        entidadeId: notificacao.entidadeId,
        payload: { ...notificacao },
      })
      return "audit"
    } catch (erro) {
      this.logger.error(
        `audit_log de notificação indisponível (${mensagemErro(erro)}); ` +
          `notificação perdida: ${notificacao.titulo}`,
      )
      return "log"
    }
  }
}

function mensagemErro(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}
