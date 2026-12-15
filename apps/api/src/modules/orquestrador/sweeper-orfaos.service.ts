/**
 * OrquestradorSweeper — varredura periódica de jobs órfãos (task 12-14,
 * subtarefa 2).
 *
 * Problema (evidência viva 2026-12-14, projeto 8709 / job 9 / peça 4): um job
 * `gerando` cujo worker morreu fica preso para sempre — o arranque de boot só
 * liga projeto COM job em `fila` no instante do bootstrap
 * (`arranque.service.ts`, filtro `temJobEmFila`), e `worker.start()` só
 * acontece com esse arranque. Sem este sweeper, órfão nunca se recupera
 * sozinho.
 *
 * Contrato:
 * - Gate: `ORQUESTRADOR_WORKER_ENABLED === "true"` (string exata,
 *   `env-worker.ts` — mesma env do arranque e do liga-worker do enqueue).
 *   OFF/ausente → nenhum timer, `varrer()` é no-op.
 * - Periodicidade: timer do módulo (`OnApplicationBootstrap` →
 *   `setInterval` unref'd; `OnModuleDestroy` → `clearInterval`). Intervalo
 *   `ORQUESTRADOR_SWEEP_INTERVAL_MS` (default 30s). Uma varredura por vez
 *   (reentrância pulada). O timer NUNCA lança: cada varredura é catch-e-warn.
 * - Timeout de lease: `ORQUESTRADOR_ORFAO_TIMEOUT_MS`, default 60_000 ms —
 *   coerente com `leaseDuracaoMs` do `common/fila`. O heartbeat do worker
 *   (lease/3 ≈ 20s) mantém job vivo fresco, então job saudável NUNCA é
 *   tomado (predicado de lease é o MESMO de `reencaminharOrfaos`, e o UPDATE
 *   de falha re-confere o lease atomicamente).
 * - Dois ramos por órfão (attempt = execuções iniciadas no claim; max =
 *   `max_attempts` de retries EXTRAS — mesma política de `tratarFalha` do
 *   FilaWorker):
 *   (a) `attempt <= max` → volta para `fila` via `repo.reencaminharOrfaos`
 *       (attempt preservado; o próximo claim incrementa) e o worker do
 *       projeto é garantido ativo (mesmo trios `paraProjeto →
 *       registrarPipelines → start` do liga-worker da subtarefa 1 — todos
 *       idempotentes) para consumir SEM restart;
 *   (b) `attempt > max` → `repo.marcarFalhoOrfao` (sem guard `locked_by`) +
 *       SINCRONIZA a peça (`transicionarPeca` de `fila|gerando` → `falho` com
 *       `metadados.falha`, mesmo shape de `tratarFalhaArte` do pipeline) +
 *       notifica o Admin (`ORQUESTRADOR_NOTIFICADOR`, o mesmo port do
 *       worker). `rev` antiga nunca é sobrescrita: só o status acompanha o
 *       job.
 * - Descoberta: projetos `ativo = TRUE` no banco CORE (mesmo
 *   `SQL_PROJETOS_ATIVOS` do arranque). Falha de DB/projeto é warn isolado —
 *   um projeto quebrado nunca trava a varredura dos demais nem a fila
 *   (Regras AGENTS.md).
 * - Não conflita com o lease/heartbeat existente: nenhum outro timer opera
 *   sobre `jobs` (ver comentário em `fila-worker.ts` — o sweep de `start()`
 *   é por worker; aqui é a rede para projetos SEM worker).
 */
import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from "@nestjs/common"

import { CORE_DB } from "../../database/database.module"
import type { FilaRepositorio, JobFila } from "../../common/fila"
import { ehErroSchemaAusente } from "../../common/erros"
import { executorDoDb } from "../cofre/cofre-repositorio"
import { PROJECT_DB_FACTORY } from "../crud/project-db.factory"
import { ENV_ORQUESTRADOR_WORKER_ENABLED, ligaWorkerHabilitada } from "./env-worker"
import {
  ORQUESTRADOR_FILA_RESOLVEDOR,
  type ResolvedorDeFilas,
} from "./fila-resolvedor"
import { GeracaoService } from "./geracao.service"
import {
  ORQUESTRADOR_JOBS_RESOLVEDOR,
  type ResolvedorDeJobsOrquestrador,
} from "./jobs-orquestrador.repositorio"
import {
  ORQUESTRADOR_ARTE_RESOLVEDOR,
  type ResolvedorDeRepositorioArte,
} from "./pipelines/arte.repositorio"
import { CHAVE_META_PIPELINE, lerMetaPipelineArte } from "./pipelines/arte"
import {
  ORQUESTRADOR_NOTIFICADOR,
  type NotificadorFalha,
} from "./notificador-falha"
import { OrquestradorWorkerService } from "./orquestrador-worker"

/** Token opcional para injetar env em teste (default: process.env). */
export const ORQUESTRADOR_SWEEPER_ENV = Symbol("ORQUESTRADOR_SWEEPER_ENV")

/** Lease do sweeper: igual ao `leaseDuracaoMs` default do common/fila. */
export const ORFAO_TIMEOUT_PADRAO_MS = 60_000

/** Frequência da varredura (intervalo do timer do módulo). */
export const SWEEP_INTERVALO_PADRAO_MS = 30_000
const SWEEP_INTERVALO_MINIMO_MS = 1_000

/**
 * Cache negativo de schema ausente: projeto sem `jobs` (ER_NO_SUCH_TABLE
 * 1146) ou sem database (ER_BAD_DB_ERROR 1049) não pode virar warn por
 * tick (evidência viva 2026-12-15: ~8 projetos 8497/8498/8499/8509…
 * spammando o log a cada 30s). Primeira ocorrência → debug único; dentro
 * do TTL (`ORQUESTRADOR_SWEEP_SCHEMA_TTL_MS`, default 10 min) → silêncio;
 * após o TTL → re-tenta (projeto recém-provisionado volta a ser varrido
 * sem restart). Erros que NÃO são schema ausente seguem warn normal.
 */
export const SWEEP_SCHEMA_TTL_PADRAO_MS = 600_000

/** Mesmo SQL do arranque (`arranque.service.ts`) — projetos ativos no CORE. */
const SQL_PROJETOS_ATIVOS = `SELECT id FROM projetos WHERE ativo = TRUE ORDER BY id`

function mensagemErro(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

function lerMs(env: Record<string, string | undefined>, chave: string, padrao: number): number {
  const bruto = env[chave]
  if (!bruto) return padrao
  const n = Number(bruto)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : padrao
}

/**
 * `pecaId` da peça vinculada ao job. Caminho canônico: meta do pipeline de
 * arte em `logs.entrada` (`lerMetaPipelineArte`, mesmo leitor do worker).
 * Fallback genérico: qualquer meta de pipeline (carrossel/vídeo) com
 * `pecaId` inteiro positivo — órfão de qualquer formato sincroniza a peça.
 */
export function lerPecaIdDaEntrada(
  entrada: Record<string, unknown> | null | undefined,
): number | null {
  const metaArte = lerMetaPipelineArte(entrada)
  if (metaArte) return metaArte.pecaId
  const bruto = entrada?.[CHAVE_META_PIPELINE]
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null
  const pecaId = (bruto as Record<string, unknown>).pecaId
  return typeof pecaId === "number" && Number.isSafeInteger(pecaId) && pecaId > 0
    ? pecaId
    : null
}

export interface ResumoSweep {
  /** True quando o gate está desligado e nada foi feito. */
  pulado: boolean
  projetosVarridos: number
  /** Órfãos com attempt ≤ max devolvidos para `fila` (ramo a). */
  reencaminhados: number
  /** Órfãos com attempt > max marcados `falho` + peça + notificação (ramo b). */
  falhos: number
}

function resumoVazio(pulado = false): ResumoSweep {
  return { pulado, projetosVarridos: 0, reencaminhados: 0, falhos: 0 }
}

@Injectable()
export class OrquestradorSweeperService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(OrquestradorSweeperService.name)
  private timer: ReturnType<typeof setInterval> | null = null
  private varredura: Promise<ResumoSweep> | null = null
  /** projetoId → timestamp (Date.now) de expiração do cache negativo de schema. */
  private readonly schemaAusenteAte = new Map<number, number>()
  /** Identidade do "dono" nas notificações — distingue sweep de worker vivo. */
  private readonly workerId = `sweeper-${process.pid}`

  constructor(
    @Inject(CORE_DB) private readonly coreDb: unknown,
    @Inject(ORQUESTRADOR_FILA_RESOLVEDOR) private readonly filas: ResolvedorDeFilas,
    @Inject(ORQUESTRADOR_JOBS_RESOLVEDOR) private readonly jobs: ResolvedorDeJobsOrquestrador,
    @Inject(ORQUESTRADOR_ARTE_RESOLVEDOR) private readonly arte: ResolvedorDeRepositorioArte,
    @Inject(ORQUESTRADOR_NOTIFICADOR) private readonly notificador: NotificadorFalha,
    private readonly workers: OrquestradorWorkerService,
    private readonly geracao: GeracaoService,
    @Optional()
    @Inject(ORQUESTRADOR_SWEEPER_ENV)
    private readonly env?: Record<string, string | undefined>,
  ) {}

  onApplicationBootstrap(): void {
    const origem = this.env ?? process.env
    if (!ligaWorkerHabilitada(origem)) return
    const intervalo = Math.max(
      lerMs(origem, "ORQUESTRADOR_SWEEP_INTERVAL_MS", SWEEP_INTERVALO_PADRAO_MS),
      SWEEP_INTERVALO_MINIMO_MS,
    )
    this.timer = setInterval(() => {
      // Nunca lança: varrer() captura tudo; o catch aqui é cinto de segurança
      // para falhas do próprio microtask (timer jamais derruba o processo).
      void this.varrer().catch((erro) =>
        this.logger.warn(`[orquestrador] sweeper erro no tick: ${mensagemErro(erro)}`),
      )
    }, intervalo)
    this.timer.unref?.()
    // Primeira varredura imediata no boot: é o que trata o órfão histórico
    // (caso real 8709/job 9) assim que a task é aplicada, sem esperar o
    // primeiro intervalo.
    void this.varrer().catch(() => undefined)
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * Uma varredura completa (melhor esforço). Reentrância: uma varredura em
   * curso é reaproveitada (o timer nunca empilha duas passadas).
   */
  async varrer(args: { agora?: Date } = {}): Promise<ResumoSweep> {
    const origem = this.env ?? process.env
    if (!ligaWorkerHabilitada(origem)) return resumoVazio(true)
    if (this.varredura) return this.varredura
    const corrida = this.varrerInterno(origem, args.agora ?? new Date())
    this.varredura = corrida
    try {
      return await corrida
    } finally {
      if (this.varredura === corrida) this.varredura = null
    }
  }

  private async varrerInterno(
    origem: Record<string, string | undefined>,
    agora: Date,
  ): Promise<ResumoSweep> {
    const timeout = lerMs(origem, "ORQUESTRADOR_ORFAO_TIMEOUT_MS", ORFAO_TIMEOUT_PADRAO_MS)
    let projetos: number[]
    try {
      projetos = await this.projetosAtivos()
    } catch (erro) {
      // Core indisponível: sem varredura neste tick; o próximo tenta de novo.
      this.logger.warn(
        `[orquestrador] sweeper sem projetos: ${mensagemErro(erro)}`,
      )
      return resumoVazio()
    }

    const schemaTtl = lerMs(
      origem,
      "ORQUESTRADOR_SWEEP_SCHEMA_TTL_MS",
      SWEEP_SCHEMA_TTL_PADRAO_MS,
    )
    const resumo = resumoVazio()
    for (const projetoId of projetos) {
      resumo.projetosVarridos += 1
      try {
        const r = await this.varrerProjeto(projetoId, agora, timeout)
        resumo.reencaminhados += r.reencaminhados
        resumo.falhos += r.falhos
        // Projeto voltou a responder: qualquer cache negativo residual é
        // descartado (re-provisionamento é detectado no tick seguinte).
        this.schemaAusenteAte.delete(projetoId)
      } catch (erro) {
        // Um projeto quebrado (DB fora, schema ausente) nunca trava a fila
        // dos demais nem o timer (AGENTS.md).
        if (ehErroSchemaAusente(erro)) {
          const agoraMs = Date.now()
          const expiraEm = this.schemaAusenteAte.get(projetoId) ?? 0
          if (expiraEm > agoraMs) {
            // Dentro do TTL do cache negativo: silêncio (sem warn por tick).
            continue
          }
          // Primeira ocorrência (ou TTL expirado → re-tentativa): debug
          // único por projeto; o próximo tick dentro do TTL é silenciado.
          this.schemaAusenteAte.set(projetoId, agoraMs + schemaTtl)
          this.logger.debug(
            `[orquestrador] sweeper projeto=${projetoId} sem schema — ` +
              `silenciando por ${schemaTtl}ms: ${mensagemErro(erro)}`,
          )
          continue
        }
        this.logger.warn(
          `[orquestrador] sweeper projeto=${projetoId} falhou: ${mensagemErro(erro)}`,
        )
      }
    }
    return resumo
  }

  private async varrerProjeto(
    projetoId: number,
    agora: Date,
    timeoutMs: number,
  ): Promise<Pick<ResumoSweep, "reencaminhados" | "falhos">> {
    const fila = await this.filas.paraProjeto(projetoId)
    const orfaos = await fila.listarGerandoOrfaos({ agora, leaseDuracaoMs: timeoutMs })
    const saida = { reencaminhados: 0, falhos: 0 }
    if (orfaos.length === 0) return saida

    // (b) tentativas esgotadas → falho + peça falho + notificação. Primeiro,
    // para o bulk do ramo (a) não devolver à fila um job sem budget.
    const recuperaveis: JobFila[] = []
    for (const job of orfaos) {
      const attempt = job.attempt ?? 0
      const max = job.maxAttempts ?? 2
      if (attempt <= max) {
        recuperaveis.push(job)
        continue
      }
      const motivo =
        `lock órfão expirado (worker morto) com tentativas esgotadas ` +
        `(attempt ${attempt}/${max})`
      const marcado = await fila.marcarFalhoOrfao({
        jobId: job.id,
        agora,
        leaseDuracaoMs: timeoutMs,
        motivo,
      })
      // false = lease foi renovado entre a listagem e o UPDATE (dono vivo) —
      // nada é escrito, nada é notificado.
      if (!marcado) continue
      saida.falhos += 1
      await this.sincronizarPecaFalha(projetoId, job, motivo).catch((erro) =>
        this.logger.warn(
          `[orquestrador] sweeper projeto=${projetoId} job=${job.id}: sync de peça falhou: ${mensagemErro(erro)}`,
        ),
      )
      await this.notificarFalha(projetoId, job, motivo).catch((erro) =>
        this.logger.warn(
          `[orquestrador] sweeper projeto=${projetoId} job=${job.id}: notificação falhou: ${mensagemErro(erro)}`,
        ),
      )
      this.logger.log(
        `[orquestrador] sweeper projeto=${projetoId}: job=${job.id} (${job.tipo}) falho — ${motivo}`,
      )
    }

    // (a) budget disponível → volta para fila (attempt preservado) e liga o
    // worker do projeto para consumir sem restart (idempotente: Map memoizado
    // + register-once + guard `rodando`).
    if (recuperaveis.length > 0) {
      const devolvidos = await fila.reencaminharOrfaos({ agora, leaseDuracaoMs: timeoutMs })
      if (devolvidos > 0) {
        saida.reencaminhados += devolvidos
        this.logger.log(
          `[orquestrador] sweeper projeto=${projetoId}: ${devolvidos} órfão(s) de volta para fila`,
        )
      }
      await this.garantirWorkerDoProjeto(projetoId)
    }
    return saida
  }

  /**
   * Peça do job acompanha a falha definitiva: `fila|gerando → falho` com
   * `metadados.falha` no mesmo shape de `tratarFalhaArte` (pipelines/arte).
   * `transicionarPeca` é condicional por status — peça já resolvida
   * (`pronta`, `falho` de recusa etc.) não é tocada.
   */
  private async sincronizarPecaFalha(
    projetoId: number,
    job: JobFila,
    motivo: string,
  ): Promise<void> {
    const repoJobs = await this.jobs.paraProjeto(projetoId)
    const detalhe = await repoJobs.obterDetalhe(job.id)
    const pecaId = lerPecaIdDaEntrada(detalhe?.entrada)
    if (pecaId == null) return // job sem meta de pipeline — nada a sincronizar
    const repoArte = await this.arte.paraProjeto(projetoId)
    const mudou = await repoArte.transicionarPeca(pecaId, {
      de: ["fila", "gerando"],
      para: "falho",
      metadadosPatch: {
        falha: {
          motivo,
          attempt: job.attempt ?? 0,
          definitiva: true,
          em: new Date().toISOString(),
        },
      },
    })
    if (!mudou) {
      this.logger.warn(
        `[orquestrador] sweeper projeto=${projetoId}: peça ${pecaId} (job ${job.id}) já resolvida — sync omitido`,
      )
    }
  }

  private async notificarFalha(
    projetoId: number,
    job: JobFila,
    motivo: string,
  ): Promise<void> {
    await this.notificador.notificarFalha({
      projetoId,
      jobId: job.id,
      tipo: job.tipo ?? null,
      rev: job.rev ?? null,
      attempt: job.attempt ?? 0,
      motivo,
      workerId: this.workerId,
    })
  }

  /**
   * Liga-worker do sweeper (mesma sequência da subtarefa 1 — helpers do
   * enqueue): `paraProjeto → registrarPipelines → start`. Nunca lança: se a
   * liga falhar, os jobs já voltaram para `fila` e o arranque de boot segue
   * como rede de segurança (NFR-03).
   */
  private async garantirWorkerDoProjeto(projetoId: number): Promise<void> {
    try {
      const worker = await this.workers.paraProjeto(projetoId)
      this.geracao.registrarPipelines(worker)
      await worker.start()
    } catch (erro) {
      this.logger.warn(
        `[orquestrador] sweeper: liga-worker falhou projeto=${projetoId}: ${mensagemErro(erro)}`,
      )
    }
  }

  /** Ids dos projetos ativos no banco CORE (mesmo padrão do arranque). */
  private async projetosAtivos(): Promise<number[]> {
    const executor = executorDoDb(this.coreDb)
    const [linhas] = await executor.execute(SQL_PROJETOS_ATIVOS)
    const ids: number[] = []
    for (const linha of linhas as Record<string, unknown>[]) {
      const id = Number(linha?.id)
      if (Number.isSafeInteger(id) && id > 0) ids.push(id)
    }
    return ids
  }

  /** Visibilidade para specs/observadores: o timer do módulo está ativo? */
  get timerAtivo(): boolean {
    return this.timer !== null
  }

  /** Fila resolvida do projeto (exposto só para asserts de spec). */
  async filaDoProjeto(projetoId: number): Promise<FilaRepositorio> {
    return this.filas.paraProjeto(projetoId)
  }
}
