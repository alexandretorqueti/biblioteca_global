/**
 * OrquestradorArranque — consumidor do worker no bootstrap (macro #11,
 * subtarefa: ligar a esteira).
 *
 * O header do OrquestradorModule sempre disse que "o worker é criado pelo
 * consumidor" — este arquivo É esse consumidor. Sem ele, jobs nascem em
 * `fila` e nunca são reclamados: nada em tempo de execução chamava
 * `paraProjeto` / `registrarPipelines` / `start`.
 *
 * Contrato:
 * - Gate: `ORQUESTRADOR_WORKER_ENABLED === "true"` (string exata). Ausente,
 *   vazio ou qualquer outro valor → no-op total, sem erro no boot. Default
 *   OFF por design (duplo consumo de fila entre slots blue/green é decisão
 *   de deploy: a flag decide quem consome).
 * - Descoberta: projetos `ativo = TRUE` no banco CORE; para cada um, o banco
 *   do projeto (PROJECT_DB_FACTORY, pool já cacheado pela factory) responde
 *   se existe job `status='fila'`. `retry_agendado` da especificação É
 *   `fila` com `next_retry_at` no futuro (estados em common/fila/tipos.ts),
 *   então entra na varredura e o poll do worker aguarda a janela vencerr.
 * - Costura na ordem exata, sem reimplementar nada:
 *   `paraProjeto(id)` → `registrarPipelines(worker)` → `worker.start()`.
 * - Falha em um projeto (DB fora, schema não provisionado, start com erro)
 *   vira warn e não impede os demais projetos nem o boot da API.
 * - Observabilidade: exatamente 1 log por worker ativo
 *   (`[orquestrador] worker ativo projeto=<id>`); nada de log por tick.
 * - Lifecycle: nenhum mecanismo próprio de shutdown — os workers ficam
 *   registrados SOMENTE no `OrquestradorWorkerService`, cujo
 *   `onModuleDestroy` já os para.
 */
import { Inject, Injectable, Logger, OnApplicationBootstrap, Optional } from "@nestjs/common"

import { CORE_DB } from "../../database/database.module"
import { executorDoDb } from "../cofre/cofre-repositorio"
import { PROJECT_DB_FACTORY } from "../crud/project-db.factory"
import { GeracaoService } from "./geracao.service"
import { OrquestradorWorkerService } from "./orquestrador-worker"
import { ENV_ORQUESTRADOR_WORKER_ENABLED } from "./env-worker"

/** Token opcional para injetar env em teste (default: process.env). */
export const ORQUESTRADOR_ARRANQUE_ENV = Symbol("ORQUESTRADOR_ARRANQUE_ENV")

// Env canônica movida para ./env-worker (fonte única compartilhada com o
// liga-worker sob demanda do enqueue). Re-export p/ compat: specs e
// consumidores importam este símbolo daqui.
export { ENV_ORQUESTRADOR_WORKER_ENABLED }

const SQL_PROJETOS_ATIVOS = `SELECT id FROM projetos WHERE ativo = TRUE ORDER BY id`

/**
 * `fila` cobre também o "retry_agendado" (retry volta o job para `fila` com
 * `next_retry_at` futuro — ver FilaRepositorio.reagendarRetry).
 */
const SQL_JOB_EM_FILA = `SELECT id FROM jobs WHERE status = 'fila' LIMIT 1`

function mensagemErro(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

@Injectable()
export class OrquestradorArranqueService implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrquestradorArranqueService.name)

  constructor(
    @Inject(CORE_DB) private readonly coreDb: unknown,
    @Inject(PROJECT_DB_FACTORY)
    private readonly factory: { obter(projeto: { id: number }): Promise<unknown> },
    private readonly workers: OrquestradorWorkerService,
    private readonly geracao: GeracaoService,
    @Optional()
    @Inject(ORQUESTRADOR_ARRANQUE_ENV)
    private readonly env?: Record<string, string | undefined>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const origem = this.env ?? process.env
    if (origem[ENV_ORQUESTRADOR_WORKER_ENABLED] !== "true") return

    let projetos: number[]
    try {
      projetos = await this.projetosAtivos()
    } catch (erro) {
      // Core indisponível: a esteira não liga, mas a API sobe (boot intacto).
      this.logger.warn(
        `[orquestrador] arranque sem workers: projetos indisponíveis (${mensagemErro(erro)})`,
      )
      return
    }

    for (const projetoId of projetos) {
      try {
        if (!(await this.temJobEmFila(projetoId))) continue
        const worker = await this.workers.paraProjeto(projetoId)
        this.geracao.registrarPipelines(worker)
        await worker.start()
        this.logger.log(`[orquestrador] worker ativo projeto=${projetoId}`)
      } catch (erro) {
        // Um projeto quebrado nunca bloqueia os demais nem o boot.
        this.logger.warn(
          `[orquestrador] worker projeto=${projetoId} não iniciado (${mensagemErro(erro)})`,
        )
      }
    }
  }

  /** Ids dos projetos ativos no banco CORE (mesmo padrão de projeto-fixo.service). */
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

  /** Há job `fila` (inclui retry agendado) no banco do projeto? */
  private async temJobEmFila(projetoId: number): Promise<boolean> {
    const db = await this.factory.obter({ id: projetoId })
    const executor = executorDoDb(db)
    const [linhas] = await executor.execute(SQL_JOB_EM_FILA)
    return Array.isArray(linhas) && linhas.length > 0
  }
}
