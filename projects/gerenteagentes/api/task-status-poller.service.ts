import { Injectable, Logger, Optional, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { request as httpRequest, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { RealtimeService } from '../../../apps/api/src/modules/realtime/realtime.service';
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from '../../../apps/api/src/modules/crud/project-db.factory';
import { RealtimeMutationBoundaryService } from './realtime-mutation-boundary.service';

/** Task do motor (subconjunto usado pelo cache do poller). */
interface MotorTask {
  id: string;
  agentId?: string;
  title?: string;
  status?: string;
  projectSlug?: string | null;
}

/** Entrada honesta da fila (subtarefa running classificada pelo motor). */
export interface RunningStateEntrySnapshot {
  taskId: number | string;
  externalId?: string | null;
  subtaskId?: number;
  hasActiveSession?: boolean;
  hasLiveLease?: boolean;
  state?: 'running' | 'ownerless' | 'queue_wait';
  reason?: string | null;
}

/** Contagens tri-estado das subtarefas running no motor. */
export interface RunningStateCountsSnapshot {
  running: number;
  ownerless: number;
  queueWait: number;
}

/** Snapshot do último poll dos campos de honestidade da fila (task-p2-1422/2773).
 * Vazio quando o motor não os envia (formato legado) — nunca derruba o cache. */
export interface OrphanRunningSnapshot {
  orphanRunningQueue: RunningStateEntrySnapshot[];
  orphanRunningCount: number;
  runningStateQueue: RunningStateEntrySnapshot[];
  runningStateCounts: RunningStateCountsSnapshot | null;
}

const SNAPSHOT_VAZIO = (): OrphanRunningSnapshot => ({
  orphanRunningQueue: [],
  orphanRunningCount: 0,
  runningStateQueue: [],
  runningStateCounts: { running: 0, ownerless: 0, queueWait: 0 },
});

/** Resposta de /api/tasks/by-status do motor (contrato REAL v3: `executions`; o poller
 * normaliza para `tasks`/`count` antes das validações — ver poll()). */
interface ByStatusResponse {
  /** Presente no contrato LEGADO; ausente quando o motor v3 envia só `executions`. */
  tasks?: Record<string, MotorTask[]>;
  timestamp: string;
  /** Presente no contrato LEGADO ou após normalização interna pelo poller. */
  count?: number;
  executions?: Array<MotorTask & { taskId?: string }>;
  // task-p2-1422 (subtarefa 2): honestidade da fila — opcionais para manter
  // compatibilidade com respostas legadas que não trazem esses campos.
  capacityWaitQueue?: unknown[];
  capacityWaitVisible?: boolean;
  orphanRunningQueue?: RunningStateEntrySnapshot[];
  orphanRunningCount?: number;
  runningStateQueue?: RunningStateEntrySnapshot[];
  runningStateCounts?: RunningStateCountsSnapshot | null;
}

// B10 (task-p2-1298/2215): teto do cache de status anteriores do poller.
// Política: eviction LRU (o registro visto em um poll é reposicionado para o fim;
// ao estourar o teto, remove-se o menos recentemente visto). Um id evictado é
// tratado como primeira visão no próximo poll (grava o status sem publicar),
// nunca gerando falso evento de mudança. Prune por ausência não é seguro: o
// endpoint usa `since=`, então ausência no response ≠ tarefa removida/terminal.
const LIMITE_STATUS_ANTERIORES = 10_000;

/**
 * TaskStatusPoller — consulta o endpoint de status do motor
 * para detectar mudanças de status.
 *
 * ATENÇÃO: Este poller agora é um mecanismo de FALLBACK/RECONCILIAÇÃO.
 * O caminho principal de atualização do Mapa de Agentes é o WebSocket
 * via eventos publicados pelo RealtimeService.
 *
 * O poller mantém um cache local e publica eventos realtime quando
 * detecta mudanças, servindo como reconciliador para casos onde
 * eventos possam ter sido perdidos.
 *
 * No v1, o motor roda no container `openclaw` e é exposto via proxy NPM.
 * No v2, o motor roda junto da API na porta MOTOR_API_PORT e deve ser
 * acessado diretamente por loopback, sem Host header de proxy.
 *
 * Configuração (env):
 *   MOTOR_DEV_URL   — base URL do motor (default: http://192.168.1.16, via proxy NPM)
 *   MOTOR_URL_HOST  — Host header p/ roteamento no proxy (default: api.tarefas.localhost)
 *                     Vazio/omitido quando MOTOR_DEV_URL já é a URL direta do motor.
 */
@Injectable()
export class TaskStatusPollerService {
  private readonly logger = new Logger(TaskStatusPollerService.name);
  private readonly motorVersao: string;
  private readonly motorHttpUrl: string;
  private lastTimestamp: string | null = null;
  private cache: Record<string, MotorTask[]> = {};
  // task-p2-1422 (subtarefa 2): snapshot dos campos de honestidade da fila do último poll OK.
  private orphanRunningSnapshot: OrphanRunningSnapshot = SNAPSHOT_VAZIO();
  private pollInterval: NodeJS.Timeout | null = null;
  private readonly previousStatusByTaskId = new Map<string, string>();

  constructor(
    private readonly configService: ConfigService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
    @Optional() @Inject(PROJECT_DB_FACTORY) private readonly factory?: ProjectDbFactory,
    @Optional() private readonly boundary?: RealtimeMutationBoundaryService,
  ) {
    this.motorVersao = this.configService.get<string>('MOTOR_VERSION') || 'v3';
    const motorPorta = this.configService.get<string>('MOTOR_API_PORT') || '3010';
    this.motorHttpUrl = `http://127.0.0.1:${motorPorta}`;
    this.logger.log(
      `TaskStatusPoller inicializado → motor: ${this.motorHttpUrl} (versão: ${this.motorVersao})`,
    );
    this.logger.log(
      'TaskStatusPoller atuando como fallback de reconciliação (caminho principal: WebSocket)',
    );
  }

  /**
   * Inicia o polling automático (chamado no onModuleInit do módulo).
   */
  startPolling(intervalMs = 5000) {
    if (this.pollInterval) {
      this.logger.warn('Polling já está ativo');
      return;
    }
    this.pollInterval = setInterval(() => void this.poll(), intervalMs);
    this.logger.log(`Polling iniciado (intervalo: ${intervalMs}ms)`);
    // Primeira consulta imediata
    void this.poll();
  }

  /**
   * Para o polling automático.
   */
  stopPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
      this.logger.log('Polling parado');
    }
  }

  /**
   * GET na API do motor respeitando o Host header do proxy (quando configurado).
   */
  private motorGet(path: string): Promise<{ ok: boolean; status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const url = new URL(`${this.motorHttpUrl}${path}`);
      const isHttps = url.protocol === 'https:';
      const options: RequestOptions = {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          Accept: 'application/json',

        },
        timeout: 5000,
      };
      const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () =>
          resolve({ ok: res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode ?? 0, body }),
        );
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
  }

  /**
   * Consulta o motor e atualiza o cache.
   */
  async poll(): Promise<void> {
    try {
      const prefixo = '/api/motor/tasks/by-status';
      const path = this.lastTimestamp
        ? `${prefixo}?since=${encodeURIComponent(this.lastTimestamp)}`
        : prefixo;

      const response = await this.motorGet(path);
      if (!response.ok) {
        this.logger.error(`Polling falhou: ${response.status} ${response.body.slice(0, 120)}`);
        return;
      }

      const data = JSON.parse(response.body) as ByStatusResponse;
      // task-p2-1422 (subtarefa 2): captura os campos aditivos de honestidade da
      // fila ANTES da normalização. Formato legado (sem os campos) mantém o
      // snapshot anterior intacto — nunca limpa nem lança exceção.
      if (
        Array.isArray(data.orphanRunningQueue)
        && typeof data.orphanRunningCount === 'number'
        && Array.isArray(data.runningStateQueue)
      ) {
        this.orphanRunningSnapshot = {
          orphanRunningQueue: data.orphanRunningQueue,
          orphanRunningCount: data.orphanRunningCount,
          runningStateQueue: data.runningStateQueue,
          runningStateCounts:
            data.runningStateCounts != null && typeof data.runningStateCounts === 'object'
              ? { ...data.runningStateCounts }
              : null,
        };
      }
      // O v3 retorna execuções ativas em lista, enquanto o contrato legado
      // agrupava tarefas por status. Normalize os dois formatos no cache.
      if (Array.isArray(data.executions)) {
        const tasks: Record<string, MotorTask[]> = {};
        for (const execution of data.executions) {
          const status = execution.status || 'running';
          const task = { ...execution, id: execution.id || execution.taskId || '' };
          if (!tasks[status]) tasks[status] = [];
          tasks[status].push(task);
        }
        data.tasks = tasks;
        data.count = data.executions.length;
        data.timestamp = data.timestamp || new Date().toISOString();
      }

      // Guarda defensiva pós-normalização: nem `tasks` legado nem `executions`
      // produziram um shape utilizável → descarta o poll sem tocar no cache.
      if (!data.tasks || typeof data.count !== 'number') {
        this.logger.error(`Polling falhou: resposta sem tasks/count (${response.body.slice(0, 120)})`);
        return;
      }

      if (data.count > 0) {
        // Atualiza cache com tarefas modificadas e publica eventos realtime
        // para mudanças de status detectadas (reconciliação)
        for (const [status, tasks] of Object.entries(data.tasks)) {
          if (!this.cache[status]) {
            this.cache[status] = [];
          }
          // Substitui tarefas existentes ou adiciona novas
          for (const task of tasks) {
            const idx = this.cache[status].findIndex((t) => t.id === task.id);
            const previousStatus = this.previousStatusByTaskId.get(task.id);
            if (idx >= 0) {
              this.cache[status][idx] = task;
            } else {
              this.cache[status].push(task);
            }
            // Publica evento realtime se o status mudou (reconciliação)
            if (previousStatus && previousStatus !== status) {
              this.registrarStatusAnterior(task.id, status);
              this.logger.debug(
                `Reconciliação: tarefa ${task.id} mudou de ${previousStatus} para ${status}`,
              );
              // O reconciliador não publica diretamente: a fronteira relê o
              // estado canônico e grava o evento no outbox antes do despacho.
              const numericId = Number(task.id);
              if (this.factory && this.boundary && Number.isSafeInteger(numericId)) {
                try {
                  const db = await this.factory.obter({ id: 640 });
                  await this.boundary.executar(db, numericId, async () => undefined, {
                    force: true,
                    previousStatus,
                  });
                } catch (error: unknown) {
                  this.logger.error(`Falha ao reconciliar tarefa ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
                }
              }
            } else {
              // B10: primeira visão (sem previous) grava; re-vista sem mudança
              // reposiciona no LRU — tarefas ativas ficam no fim e as órfãs,
              // evitadas primeiro. Nenhuma publicação em ambos os casos.
              this.registrarStatusAnterior(task.id, status);
            }
          }
        }
        this.lastTimestamp = data.timestamp;
        this.logger.debug(`Polling (reconciliação): ${data.count} tarefa(s) atualizada(s)`);
      }
    } catch (error) {
      this.logger.error(`Erro no polling: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Retorna o cache atual de tarefas agrupadas por status.
   */
  getTasksByStatus(): Record<string, MotorTask[]> {
    return this.cache;
  }

  /**
   * task-p2-1422 (subtarefa 2): snapshot do último poll dos campos de honestidade
   * da fila (orphanRunningQueue/orphanRunningCount/runningStateQueue/
   * runningStateCounts). Vazio quando o motor ainda não enviou esses campos.
   */
  getOrphanRunningSnapshot(): OrphanRunningSnapshot {
    return this.orphanRunningSnapshot;
  }

  /**
   * Retorna apenas tarefas de um status específico.
   */
  getTasksByStatusFilter(status: string): MotorTask[] {
    return this.cache[status] || [];
  }

  /**
   * Retorna o timestamp da última atualização.
   */
  getLastTimestamp(): string | null {
    return this.lastTimestamp;
  }

  /**
   * B10: grava o status anterior com teto LRU — o id é reposicionado para o fim
   * e, acima do limite, o registro menos recentemente visto é descartado.
   */
  private registrarStatusAnterior(taskId: string, status: string): void {
    this.previousStatusByTaskId.delete(taskId);
    this.previousStatusByTaskId.set(taskId, status);
    while (this.previousStatusByTaskId.size > LIMITE_STATUS_ANTERIORES) {
      const maisAntigo = this.previousStatusByTaskId.keys().next().value;
      if (maisAntigo === undefined) break;
      this.previousStatusByTaskId.delete(maisAntigo);
    }
  }
}
