/**
 * Notificação de falha de job ao Admin (macro #11, subtarefa 3 — FR-02.3:
 * "depois [dos retries], status `falho` + notificação; fila não trava").
 *
 * Ordem de entrega (best-effort, NUNCA lança):
 * 1. infra de notificação/realtime disponível no monorepo —
 *    `RealtimeService.publicarNotificacoes` (canal `notification.created`,
 *    escopo projeto+usuário). O Admin-alvo vem de
 *    `ORQUESTRADOR_ADMIN_USUARIO_ID` (env; sem ele, cai no fallback);
 * 2. fallback: evento em `audit_log` do banco do projeto
 *    (`ator='orquestrador'`, `acao='job.falho'`);
 * 3. sem os dois: log de erro. A fila segue em qualquer caminho.
 */
import { Logger } from "@nestjs/common"
import type { RepositorioJobsOrquestrador, ResolvedorDeJobsOrquestrador } from "./jobs-orquestrador.repositorio"

export const ORQUESTRADOR_NOTIFICADOR = Symbol("ORQUESTRADOR_NOTIFICADOR")

export interface NotificacaoFalhaArgs {
  projetoId: number
  jobId: number
  tipo: string | null
  rev: number | null
  /** Execuções iniciadas quando o job morreu (1 + retries usados). */
  attempt: number
  motivo: string
  workerId?: string
}

/** Port de notificação — o spec injeta um spy; nada aqui trava a fila. */
export interface NotificadorFalha {
  notificarFalha(args: NotificacaoFalhaArgs): Promise<void> | void
}

/** Superfície estrutural mínima do RealtimeService usada aqui. */
export interface RealtimeNotificacoesPort {
  publicarNotificacoes(input: {
    projectId: number
    usuarioId: number
    type: "notification.created"
    payload: { notification: Record<string, unknown> }
  }): void
}

export interface NotificadorFalhaAdminDeps {
  realtime?: RealtimeNotificacoesPort | null
  /** Admin-alvo do push; null/indisponível → fallback audit_log. */
  usuarioAdminId?: number | null | (() => number | null | Promise<number | null>)
  resolvedorJobs?: ResolvedorDeJobsOrquestrador | null
  logger?: Pick<Logger, "error" | "warn">
}

export class NotificadorFalhaAdmin implements NotificadorFalha {
  private readonly logger = new Logger(NotificadorFalhaAdmin.name)

  constructor(private readonly deps: NotificadorFalhaAdminDeps = {}) {}

  async notificarFalha(args: NotificacaoFalhaArgs): Promise<void> {
    const log = this.deps.logger ?? this.logger
    const notification = {
      titulo: `Job ${args.tipo ?? "desconhecido"} falhou (id ${args.jobId})`,
      corpo: `${args.motivo} — tentativas: ${args.attempt}`,
      entidade: "jobs",
      entidadeId: args.jobId,
      projetoId: args.projetoId,
      tipo: args.tipo,
      rev: args.rev,
      attempt: args.attempt,
      motivo: args.motivo,
    }

    // 1) infra realtime disponível no monorepo
    try {
      const usuarioId = await this.resolverAdmin()
      if (this.deps.realtime && usuarioId != null) {
        this.deps.realtime.publicarNotificacoes({
          projectId: args.projetoId,
          usuarioId,
          type: "notification.created",
          payload: { notification },
        })
        return
      }
    } catch (erro) {
      log.warn(`push realtime de falha indisponível (job ${args.jobId}): ${mensagem(erro)}`)
    }

    // 2) fallback: evento em audit_log (banco do projeto)
    try {
      const jobs: RepositorioJobsOrquestrador | null =
        (await this.deps.resolvedorJobs?.paraProjeto(args.projetoId)) ?? null
      if (jobs) {
        await jobs.registrarAudit({
          ator: "orquestrador",
          acao: "job.falho",
          entidade: "jobs",
          entidadeId: args.jobId,
          payload: { ...notification, workerId: args.workerId ?? null },
        })
        return
      }
    } catch (erro) {
      log.error(`audit_log de falha indisponível (job ${args.jobId}): ${mensagem(erro)}`)
    }

    // 3) última linha de defesa: log local — a fila nunca depende daqui.
    log.error(
      `job ${args.jobId} falhou sem canal de notificação: ${args.motivo} (attempt ${args.attempt})`,
    )
  }

  private async resolverAdmin(): Promise<number | null> {
    const alvo = this.deps.usuarioAdminId
    const valor = typeof alvo === "function" ? await alvo() : alvo
    return Number.isSafeInteger(valor) && (valor as number) > 0 ? (valor as number) : null
  }
}

/** Sem canal configurado: só loga (mantém o contrato "nunca lança"). */
export class NotificadorFalhaNulo implements NotificadorFalha {
  private readonly logger = new Logger(NotificadorFalhaNulo.name)

  notificarFalha(args: NotificacaoFalhaArgs): void {
    this.logger.error(
      `job ${args.jobId} (${args.tipo}) falho: ${args.motivo} [attempt ${args.attempt}]`,
    )
  }
}

function mensagem(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

/** Admin-alvo do push: env `ORQUESTRADOR_ADMIN_USUARIO_ID` (null = fallback audit). */
export function resolverAdminUsuarioIdEnv(): number | null {
  const bruto = process.env.ORQUESTRADOR_ADMIN_USUARIO_ID
  if (!bruto) return null
  const n = Number(bruto)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}
