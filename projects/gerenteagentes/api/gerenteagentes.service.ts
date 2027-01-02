import { Injectable, Inject, Logger, NotFoundException, BadRequestException, ConflictException, UnprocessableEntityException, ServiceUnavailableException, Optional } from '@nestjs/common';
import type { DerivedTaskStatus } from '../motor-v3/src/status/DerivedTaskStatus';

// Espelho fiel de motor-v3/src/status/DerivedTaskStatus.ts (a API roda CJS e
// não importa motor-v3 ESM em runtime). Paridade travada por teste.
export const DERIVED_TASK_STATUS_VALUES: readonly DerivedTaskStatus[] = [
  'draft',
  'planned',
  'analyzing',
  'awaiting_clarification',
  'awaiting_interaction',
  'ready',
  'running',
  'paused',
  'completed',
  'closed',
  'deployed',
  'blocked',
  'motor_fix',
  'failed',
  'cancelled',
];
const DERIVED_TASK_STATUS_SET = new Set<string>(DERIVED_TASK_STATUS_VALUES);
import { ConfigService } from '@nestjs/config';
import { eq, desc, and, asc, lt, or, isNull, isNotNull, ne, like, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import { request as httpRequest, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
// Catálogos de prompts/contratos do Motor: imports estáticos (sem sufixo .js)
// porque o runtime da API roda TypeScript direto via @swc-node/register (CJS).
// Imports dinâmicos com sufixo .js quebravam a resolução em runtime
// (MODULE_NOT_FOUND) e faziam o HelpDesk cair sempre no prompt de fallback.
import { AGENT_PROMPT_CATALOG } from '../src/prompts/prompt-catalog';
import { OUTPUT_CONTRACT_CATALOG } from '../src/prompts/output-contract-catalog';
import { markersIn, renderPromptTemplate, validatePromptTemplate } from '../src/prompts/PromptTemplateEngine';
import { composeDevelopmentPrompt } from '../src/prompts/PromptComposition';
import { limitesDoDiaCivilUTC, resolveTimezone } from '../src/shared/timezone';
import type {
  ProjetoResumo,
  ModelSelectionTipo,
  ModelSelectionEntry,
  AgentMapSnapshot,
  RealtimeIngressEvent,
} from '@biblioteca-global/shared';
import { ProjectModelSelectionSchema, CODIGO_ERRO_VALIDACAO } from '@biblioteca-global/shared';
import {
  GLOBAL_MODEL_SELECTION_TYPES,
  parseGlobalModelSelection,
  type GlobalModelSelection,
  type GlobalModelSelectionTipo,
} from '../src/shared/global-model-selection';
import { TASK_STATUS_FINAIS } from '../src/shared/task-statuses';
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from '../../../apps/api/src/modules/crud/project-db.factory';
import { SCHEMA_REGISTRY, type SchemaRegistry } from '../../../apps/api/src/modules/crud/schema-registry';
import {
  derivarMotivoVerificacao,
  montarConsistenciaPropagada,
  type EventoPosDeploy,
  type MotivoVerificacaoPosDeploy,
  type ConsistenciaPropagada,
} from './verificacao-posdeploy-motivo';
// task-p2-1429 (subtarefa 3): re-verificação oficial de setup. A rota reexecuta
// o fluxo canônico de conclusão (evidência + artefatos + gate ciente de
// standalone/deploy_kind) via ESPELHO FIEL de motor-v3/src/setup — a API roda
// CommonJS via @swc-node/register e NÃO importa motor-v3 (ESM) em runtime
// (incidente da 1ª tentativa: MODULE_NOT_FOUND derrubando o boot da API). A
// paridade do espelho é travada por api/__tests__/setup-reverify-paridade.spec.ts
// (mesmo padrão de deploy-bloco-motivos.ts / reversoes-registrada.service.ts).
import {
  SETUP_TASK_PREFIX,
  avaliarReverifySetup,
  type ProjectLayout as SetupProjectLayout,
} from './setup-reverify-espelho';
// task-p2-1450 caso 1420 (subtarefa 2): consumo da projeção do motor
// "aguardando tarefa urgente" (urgentDrainWaits do by-status). A regra é
// derivada NO MOTOR — aqui só normaliza o wire e cruza com a fila de retenção.
import {
  criarProjeccaoAguardandoUrgenteVazia,
  motivoAguardandoUrgenteParaTarefa,
  parsearProjeccaoAguardandoUrgente,
  type AwaitingUrgentTaskMotivo,
  type ProjeccaoAguardandoUrgente,
} from './awaiting-urgent-task-view';
import {
  tarefas,
  tarefaDependencias,
  subtarefas,
  tarefaChats,
  projetoChats,
  projetosCaptados,
  agentes,
  geracoesProjeto,
  contatos,
  promptsAgentes,
  promptsMascaras,
  promptsVersoes,
  promptsContratos,
  promptsContratosVersoes,
  motorAgentSessions,
  motorAgentSessionMessages,
  motorSubtaskReviews,
  bloqueios,
  motorConfiguracoes,
  taskRuntimeFacts,
  analystTaskSessions,
  analystTaskSessionMessages,
  analysisClarificationCheckpoints,
  tarefaEventos,
  tarefaChatEntregas,
  motorOutbox,
  realtimeEventOutbox,
  projetoMotorConfig,
  deployRequests,
  motorProviderLimits,
  lacunasBiblioteca,
  funcionalidades,
} from '../schema';
import {
  MOTOR_CONFIGURACOES,
  configuracaoPorChave,
  type MotorConfiguracaoResposta,
} from './motor-configuracoes.catalog';
import type { PromptPart } from '../src/prompts/PromptComposition';
import { ProvisionService } from '../../../apps/api/src/modules/provision/provision.service';
import { RealtimeService } from '../../../apps/api/src/modules/realtime/realtime.service';
import { GitInspectorService } from './git-inspector.service';
import {
  MOTOR_FEATURES_ENABLED_FLAG,
  avaliarAutorizacaoBloco,
  montarMensagemRecusaAutorizacao,
  parseFlagMotor,
  type MotivoRecusaAutorizacao,
} from './deploy-bloco-motivos';
import { ensureMotorConfigPadrao } from './projeto-motor-config-defaults';
import { RealtimeMutationBoundaryService, REALTIME_TENANT_PROJECT_ID } from './realtime-mutation-boundary.service';
import {
  validarPlanoMacro,
  ordenarTarefasMacro,
  normalizarCabecaMacroAutoStart,
  externalIdMacroTarefa,
  externalIdOrigemSlug,
  truncarTexto,
  montarDescricaoTarefaMacro,
  montarConteudoEspecCrud,
  type MacroPlanoValidado,
} from './macro-plan';
import {
  GenerationTelegramNotifier,
  type GenerationTransitionNotifier,
} from './generation-telegram-notifier';
import {
  dividirIntervalosPorGrupo,
  intervalSeconds,
  iso,
  limitarAoProximoInicio,
  mergeIntervals,
  subtractIntervals,
  type IntervaloComGrupo,
  type IntervaloDuracao,
} from './tarefa-duracoes';
import { calcularEstatisticasModelo } from './relatorios-medias-modelos';
import {
  CALIBRACAO_V8_SQL,
  montarItensCalibracao,
  type CalibracaoRow,
} from './calibracao-modelos';
import {
  CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL,
  CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL,
  montarItensCalibracaoRevisao,
  montarDistribuicaoRodadasRevisao,
  type CalibracaoRevisaoRow,
  type DistribuicaoRodadasRow,
} from './calibracao-revisao';
import {
  buildSubtaskVerificacaoQuery,
  montarSubtaskVerificacao,
  type SubtaskVerificacaoRow,
} from './subtask-verificacao';
import {
  montarRelatorioCalibracaoRevisaoPlano,
  montarSqlCalibracaoRevisaoPlano,
  normalizarPlanReviewResumo,
  resolverPeriodoCalibracaoPlano,
  sqlUltimoPlanReviewDaTarefa,
  type PeriodoResolvido,
  type TaskPlanReviewResumoDetalhe,
  type TaskPlanReviewRow,
} from './calibracao-revisao-plano';
import { normalizeModelName } from './model-name-normalizer';

/** Projeto de origem resolvido para listagem/detalhe de tarefas (subtarefa 3). */
interface OrigemProjetoResolvida {
  origemProjetoId: number | null;
  origemProjetoSlug: string | null;
  origemProjetoNome: string | null;
  /** true quando a tarefa vive em projeto diferente do de origem. */
  origemDivergente: boolean;
}

const DEFAULT_SESSION_PAGE_SIZE = 50;
const MAX_SESSION_PAGE_SIZE = 500;

/**
 * GF12 (subtarefa 5): resumo canônico de bloqueio ATIVO do BLOCO exposto à UI
 * (listagem/get de funcionalidades e detalhe de tarefa). Shape fixo —
 * `block_excerpt` nunca excede 500 caracteres.
 */
interface IBloqueioResumoBloco {
  block_reason: string | null;
  blocked_at: unknown;
  block_excerpt: string | null;
}

/**
 * Tarefa vinculada a uma funcionalidade exposta no shape de listagem/get
 * (campo aditivo `tarefas_vinculadas`). Shape fixo — id, titulo, se está
 * pausada (`paused_at` preenchido = pausada) e `codigo` aditivo
 * (= `tarefas.external_id`, null quando a tarefa não tem código externo).
 */
interface ITarefaVinculadaResumo {
  id: number;
  titulo: string;
  pausada: boolean;
  codigo: string | null;
}

function montarBloqueioResumoBloco(linha: Record<string, unknown>): IBloqueioResumoBloco {
  return {
    block_reason: linha.blockReason == null ? null : String(linha.blockReason),
    blocked_at: linha.blockedAt ?? null,
    block_excerpt: linha.blockExcerpt == null ? null : truncarTexto(String(linha.blockExcerpt), 500),
  };
}

/**
 * Status "ativos" da geração macro para idempotência do start
 * (docs/PROPOSTA-GERACAO-MACRO-TAREFAS.md §2): enquanto houver geração nestes
 * estados, iniciarGeracaoProjeto não cria outra.
 */
const STATUS_GERACAO_ATIVA = ['pending', 'running', 'awaiting_clarification', 'awaiting_approval'] as const;

type SessionMessagesQuery = {
  sessionKey?: string;
  cursor?: string;
  pageSize?: number;
};

type SessionCursor = { sequenceNumber: number; id: number };

type ConsoleChatMessage = {
  id?: string | number;
  role?: string;
  content?: unknown;
  createdAt?: string | number;
};

function normalizePageSize(value: number | undefined): number {
  if (!Number.isFinite(value) || value === undefined) return DEFAULT_SESSION_PAGE_SIZE;
  return Math.min(MAX_SESSION_PAGE_SIZE, Math.max(1, Math.floor(value)));
}

function decodeCursor(value: string | undefined): SessionCursor | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<SessionCursor>;
    // Os guards `typeof number` são necessários para o narrowing do TypeScript:
    // `Number.isSafeInteger` não é um type guard e `Partial<SessionCursor>` deixa
    // ambos os campos como `number | undefined`.
    if (
      typeof parsed.sequenceNumber === 'number' && Number.isSafeInteger(parsed.sequenceNumber) &&
      typeof parsed.id === 'number' && Number.isSafeInteger(parsed.id)
    ) {
      return { sequenceNumber: parsed.sequenceNumber, id: parsed.id };
    }
  } catch {
    throw new BadRequestException('Cursor de sessão inválido');
  }
  throw new BadRequestException('Cursor de sessão inválido');
}

function encodeCursor(cursor: SessionCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function makeMessagesPage<T extends {
  id: number;
  role: string;
  text: string;
  sequenceNumber: number;
  occurredAt: Date | null;
}>(rows: T[], pageSize: number) {
  const hasNextPage = rows.length > pageSize;
  const items = rows.slice(0, pageSize).map(({ role, text, sequenceNumber, occurredAt }) => ({
    role,
    text,
    sequenceNumber,
    occurredAt,
  }));
  const last = rows[pageSize - 1];
  return {
    items,
    nextCursor: hasNextPage && last ? encodeCursor({ sequenceNumber: last.sequenceNumber, id: last.id }) : null,
    hasNextPage,
  };
}

/**
 * Artefato verificado na detecção de estado do setup
 * (BRIEF-TAREFA-SETUP-IDEMPOTENTE-E-EVIDENCIA §A).
 */
export interface ArtefatoSetupEstado {
  nome: string;
  presente: boolean;
  detalhe: string | null;
}

/** Estado real do projeto no momento da montagem da missão de setup. */
export interface EstadoProjetoSetup {
  raizMonorepo: string | null;
  pastaProjeto: boolean;
  bancoExiste: boolean | null;
  migrationsAplicadas: boolean | null;
  artefatos: ArtefatoSetupEstado[];
  /** true quando qualquer parte do projeto já existe → missão em MODO VERIFICAÇÃO. */
  projetoExiste: boolean;
}

@Injectable()
export class GerenteAgentesService {
  private validarListaDependencias(ids: number[]): void {
    if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
      this.exigirEntradaValida('dependsOnTaskIds deve conter IDs positivos, inteiros e sem repetição');
    }
  }
  private readonly logger = new Logger(GerenteAgentesService.name);
  private readonly motorVersao: string;
  private readonly motorHttpUrl: string;
  private readonly consoleUrl: string;
  private readonly consoleToken: string;
  /**
   * Notificação Telegram das transições da Geração Macro (F2, task-p2-1057).
   * Best-effort: sem credencial → no-op com log; falha nunca bloqueia a transição.
   */
  private readonly geracaoNotifier: GenerationTransitionNotifier;

  private async registrarEvento(
    db: any,
    tarefa: { id: number; externalId?: string | null },
    evento: string,
    ator: string,
    origem: 'usuario' | 'motor',
    payload?: unknown,
  ): Promise<void> {
    // task-p2-1298/2212 (B6): projeção realtime `history.entry.created` a
    // partir do fato já persistido em `tarefa_eventos` (mesmo padrão A/B da
    // subtarefa 1 — fato + outbox, publicação só depois). Best-effort: falha
    // na projeção nunca reverte o fato. O id do evento é consultado logo
    // após o insert para derivar o eventId determinístico `hist:<id>`.
    // $returningId é opcional: mocks de teste podem não implementá-lo; sem o
    // id do fato não há como derivar o eventId determinístico → sem projeção
    // (o fato canônico permanece e a aba Histórico recarrega via REST).
    const linha = await db.insert(tarefaEventos).values({
      tarefaId: Number(tarefa.id),
      tarefaExternalId: tarefa.externalId ?? null,
      evento,
      ator,
      origem,
      payload: payload ?? null,
    }).$returningId?.().catch(() => null);
    if (linha?.id != null) {
      await this.projetarEventoHistorico({
        id: Number(linha.id),
        tarefaId: Number(tarefa.id),
        tarefaExternalId: tarefa.externalId ?? null,
        evento,
        ator,
        origem,
        payload: payload ?? null,
        createdAt: new Date().toISOString(),
      });
    }
  }

  /**
   * task-p2-1298/2212 (B6): projeção realtime de um fato de histórico já
   * persistido como `history.entry.created`, via outbox da fronteira da API
   * (mesmo padrão A/B da subtarefa 1). Best-effort: falha nunca reverte o
   * fato canônico. O eventId determinístico `hist:<id>` é derivado do id do
   * fato — reentrega/restart não duplica a entrada no front.
   */
  private async projetarEventoHistorico(fato: {
    id: number;
    tarefaId: number;
    tarefaExternalId: string | null;
    evento: string;
    ator: string;
    origem: 'usuario' | 'motor';
    payload: unknown;
    createdAt: string;
  }): Promise<void> {
    if (!this.realtimeBoundary) return;
    try {
      await this.realtimeBoundary.despacharHistorico(fato);
    } catch {
      // Best-effort: o fato canônico já está persistido; a projeção realtime
      // é recarregável via REST (aba Histórico) e por snapshot de detalhe.
    }
  }

  constructor(
    @Inject(PROJECT_DB_FACTORY) private readonly factory: ProjectDbFactory,
    @Inject(SCHEMA_REGISTRY) private readonly registry: SchemaRegistry,
    @Inject(ProvisionService) private readonly provisionService: ProvisionService,
    private readonly configService: ConfigService,
    @Optional() private readonly realtime?: RealtimeService,
    private readonly gitInspector?: GitInspectorService,
    private readonly realtimeBoundary?: RealtimeMutationBoundaryService,
  ) {
    // Motor: roda junto da API no mesmo container (entrypoint). Os endpoints
    // ficam em /api/motor/* na porta MOTOR_API_PORT — sem proxy, sem Host header.
    this.motorVersao = this.configService.get<string>('MOTOR_VERSION') || 'v3';
    const motorPorta = this.configService.get<string>('MOTOR_API_PORT') || '3010';
    this.motorHttpUrl = `http://127.0.0.1:${motorPorta}`;
    // Console OpenClaw (fonte de agentes — st-5)
    this.consoleUrl = this.configService.get<string>('OPENCLAW_CONSOLE_URL') || 'https://openclaw-api.webconnect.com.br';
    this.consoleToken = this.configService.get<string>('OPENCLAW_CONSOLE_TOKEN') || '';
    // Geração Macro F2: reuso de TELEGRAM_BOT_TOKEN do env da API; destino
    // TELEGRAM_GERACAO_CHAT_ID com fallback TELEGRAM_DLQ_CHAT_ID (padrão dos
    // alertas DLQ). Sem credencial → no-op com log explícito.
    this.geracaoNotifier = new GenerationTelegramNotifier(
      this.configService.get<string>('TELEGRAM_BOT_TOKEN'),
      this.configService.get<string>('TELEGRAM_GERACAO_CHAT_ID')
        || this.configService.get<string>('TELEGRAM_DLQ_CHAT_ID'),
    );
  }

  async listarConfiguracoesMotor(): Promise<MotorConfiguracaoResposta[]> {
    const db = await this.dbDoMotor();
    const rows = await db.select().from(motorConfiguracoes);
    const persisted = new Map(rows.map((row) => [row.chave, row]));
    return MOTOR_CONFIGURACOES.map((definition) => {
      const row = persisted.get(definition.chave);
      const value = row?.valor;
      return {
        chave: definition.chave,
        tipo: definition.tipo,
        valor: definition.validar(value) ? value as MotorConfiguracaoResposta['valor'] : definition.valorPadrao,
        valorPadrao: definition.valorPadrao,
        regraValidacao: definition.regraValidacao,
        descricao: definition.descricao,
        editavel: true,
        atualizadoEm: row?.updatedAt ?? null,
      };
    });
  }

  async atualizarConfiguracoesMotor(valores: unknown): Promise<MotorConfiguracaoResposta[]> {
    if (!valores || typeof valores !== 'object' || Array.isArray(valores)) {
      throw new BadRequestException('valores deve ser um objeto chave → valor');
    }
    const entries = Object.entries(valores as Record<string, unknown>);
    if (entries.length === 0) throw new BadRequestException('Informe ao menos uma configuração');
    const db = await this.dbDoMotor();
    for (const [chave, valor] of entries) {
      const definition = configuracaoPorChave(chave);
      if (!definition) throw new BadRequestException(`Configuração desconhecida: ${chave}`);
      if (!definition.validar(valor)) {
        throw new BadRequestException(`Valor inválido para ${chave}: ${definition.regraValidacao}`);
      }
      await db.insert(motorConfiguracoes).values({
        chave,
        tipo: definition.tipo,
        valor,
        valorPadrao: definition.valorPadrao,
        regraValidacao: definition.regraValidacao,
        descricao: definition.descricao,
      }).onDuplicateKeyUpdate({
        set: {
          tipo: definition.tipo,
          valor,
          valorPadrao: definition.valorPadrao,
          regraValidacao: definition.regraValidacao,
          descricao: definition.descricao,
          updatedAt: new Date(),
        },
      });
    }
    return this.listarConfiguracoesMotor();
  }

  /**
   * Retorna o fuso horário efetivo do sistema: valor persistido em
   * `motor_configuracoes` (chave `motor.timezone`) ou o padrão
   * `America/Sao_Paulo`. Leitura leve — uma única query filtrada por chave.
   */
  async obterTimezoneEfetivo(): Promise<{ timezone: string; persistido: boolean }> {
    const definition = configuracaoPorChave('motor.timezone');
    if (!definition) {
      // Impossível em runtime normal (catálogo estático), mas seguro contra regressão.
      return { timezone: 'America/Sao_Paulo', persistido: false };
    }
    const db = await this.dbDoMotor();
    const [row] = await db
      .select()
      .from(motorConfiguracoes)
      .where(eq(motorConfiguracoes.chave, 'motor.timezone'))
      .limit(1);
    if (row && definition.validar(row.valor)) {
      return { timezone: row.valor as string, persistido: true };
    }
    return { timezone: definition.valorPadrao as string, persistido: false };
  }

  /**
   * Consulta o histórico persistido da sessão da subtarefa. A consulta não
   * depende da sessão remota ainda existir após a aprovação.
   */
  async sessaoSubtarefa(
    projeto: ProjetoResumo,
    tarefaId: number,
    seq: number,
    options: SessionMessagesQuery = {},
  ) {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select({
        projetoId: tarefas.projetoId,
      })
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    // Nota: não validar tarefa.projetoId contra projeto.id — são namespaces diferentes
    // (tarefas.projetoId → projetos_captados.id; projeto.id → core.projetos da plataforma).
    // O banco já é tenant-scoped (dbDoMotor → projeto_640), então a existência da tarefa basta.
    const [subtarefa] = await db
      .select({ id: subtarefas.id })
      .from(subtarefas)
      .where(and(eq(subtarefas.tarefaId, tarefaId), eq(subtarefas.seq, seq)))
      .limit(1);
    if (!subtarefa) return { available: false, sessions: [] };
    const pageSize = await this.resolveSessionPageSize(db, options.pageSize);
    const sessions = await db
      .select({
        id: motorAgentSessions.id,
        model: motorAgentSessions.modelo,
        sessionKey: motorAgentSessions.sessionKey,
        status: motorAgentSessions.status,
        openedAt: motorAgentSessions.openedAt,
        closedAt: motorAgentSessions.closedAt,
        closeReason: motorAgentSessions.closeReason,
      })
      .from(motorAgentSessions)
      .where(eq(motorAgentSessions.subtarefaId, subtarefa.id))
      .orderBy(desc(motorAgentSessions.lastActivityAt), desc(motorAgentSessions.id));
    if (sessions.length === 0) return { available: false, sessions: [] };

    const selected = options.sessionKey
      ? sessions.find((session) => session.sessionKey === options.sessionKey)
      : undefined;
    if (options.sessionKey && !selected) throw new NotFoundException('Sessão não encontrada');
    const visibleSessions = selected ? [selected] : sessions;
    const result = await Promise.all(visibleSessions.map(async (session) => {
      const messages = await this.paginaMensagensMotor(db, session, { ...options, pageSize });
      return {
        id: session.id,
        model: session.model,
        sessionKey: session.sessionKey,
        status: session.status,
        openedAt: session.openedAt,
        closedAt: session.closedAt,
        closeReason: session.closeReason,
        messages,
        text: messages.items.map((message) => `[${message.role}]\n${message.text}`).join('\n\n'),
      };
    }));
    return { available: true, sessions: result };
  }

  /**
   * Rodadas/opiniões da revisão pós-subtarefa de UMA subtarefa — endpoint
   * GET tarefas/:id/subtarefas/:seq/verificacao (task-p2-1379, subtarefa 1;
   * correção pós-deploy: o módulo `api/subtask-verificacao.ts` era stub).
   *
   * Executa a SQL canônica parametrizada via `dbDoMotor()` (banco já
   * tenant-scoped — sem filtro de projeto) e normaliza com
   * `montarSubtaskVerificacao`. Semântica de vazio alinhada ao contrato da
   * UI: tarefa/subtarefa inexistente ou nunca verificada ⇒ array vazio com
   * 200 (a junção lógica `subtarefas.tarefa_id × seq` simplesmente não casa
   * linhas), nunca 404/500. Tabela ausente (banco pré-migration 0119) cai no
   * mesmo caminho vazio via `ehTabelaAusente`.
   */
  async verificacaoSubtarefa(
    _projeto: ProjetoResumo,
    tarefaId: number,
    seq: number,
  ) {
    const db = await this.dbDoMotor();
    try {
      const [resultado] = await db.execute(buildSubtaskVerificacaoQuery(tarefaId, seq));
      return montarSubtaskVerificacao(resultado as unknown as SubtaskVerificacaoRow[]);
    } catch (err) {
      if (GerenteAgentesService.ehTabelaAusente(err)) return [];
      throw err;
    }
  }

  /**
   * Consulta o histórico persistido das sessões do analista no nível da tarefa.
   * Retorna todas as sessões em ordem de execução (escalonamentos incluídos),
   * com o nome do modelo no início de cada registro. Funciona mesmo após a
   * sessão operacional ser apagada, pois os dados estão persistidos em banco.
   */
  async sessoesAnalistaTarefa(
    projeto: ProjetoResumo,
    tarefaId: number,
    options: SessionMessagesQuery = {},
  ) {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select({ projetoId: tarefas.projetoId })
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    if (tarefa.projetoId !== projeto.id) throw new NotFoundException('Tarefa não encontrada');

    const pageSize = await this.resolveSessionPageSize(db, options.pageSize);
    const sessions = await db
      .select({
        id: analystTaskSessions.id,
        sessionKey: analystTaskSessions.sessionKey,
        modelo: analystTaskSessions.modelo,
        executionOrder: analystTaskSessions.executionOrder,
        status: analystTaskSessions.status,
        openedAt: analystTaskSessions.openedAt,
        closedAt: analystTaskSessions.closedAt,
        closeReason: analystTaskSessions.closeReason,
      })
      .from(analystTaskSessions)
      .where(eq(analystTaskSessions.tarefaId, tarefaId))
      .orderBy(asc(analystTaskSessions.executionOrder));

    if (sessions.length === 0) {
      return { available: false, sessions: [] };
    }

    const selected = options.sessionKey
      ? sessions.find((session) => session.sessionKey === options.sessionKey)
      : undefined;
    if (options.sessionKey && !selected) throw new NotFoundException('Sessão não encontrada');
    const visibleSessions = selected ? [selected] : sessions;
    const result = await Promise.all(visibleSessions.map(async (session) => {
      const messages = await this.paginaMensagensAnalista(db, session, { ...options, pageSize });
      return {
        id: session.id,
        executionOrder: session.executionOrder,
        model: session.modelo,
        sessionKey: session.sessionKey,
        status: session.status,
        openedAt: session.openedAt,
        closedAt: session.closedAt,
        closeReason: session.closeReason,
        messages,
        text: messages.items.map((m) => `[${m.role}]\n${m.text}`).join('\n\n'),
      };
    }));

    return { available: true, sessions: result };
  }

  private async resolveSessionPageSize(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoMotor']>>,
    requested: number | undefined,
  ): Promise<number> {
    if (requested !== undefined) return normalizePageSize(requested);
    const [config] = await db.select({ valor: motorConfiguracoes.valor })
      .from(motorConfiguracoes)
      .where(eq(motorConfiguracoes.chave, 'motor.session_history_page_size'))
      .limit(1);
    const definition = configuracaoPorChave('motor.session_history_page_size');
    return definition?.validar(config?.valor)
      ? normalizePageSize(config!.valor as number)
      : DEFAULT_SESSION_PAGE_SIZE;
  }

  private async paginaMensagensMotor(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoMotor']>>,
    session: { id: number; sessionKey: string },
    options: SessionMessagesQuery,
  ) {
    const pageSize = normalizePageSize(options.pageSize);
    const cursor = decodeCursor(options.cursor);
    const where = cursor
      ? and(eq(motorAgentSessionMessages.sessionId, session.id), or(
        lt(motorAgentSessionMessages.sequenceNumber, cursor.sequenceNumber),
        and(eq(motorAgentSessionMessages.sequenceNumber, cursor.sequenceNumber), lt(motorAgentSessionMessages.id, cursor.id)),
      ))
      : eq(motorAgentSessionMessages.sessionId, session.id);
    const rows = await db.select({
      id: motorAgentSessionMessages.id,
      role: motorAgentSessionMessages.role,
      text: motorAgentSessionMessages.content,
      sequenceNumber: motorAgentSessionMessages.sequenceNumber,
      occurredAt: motorAgentSessionMessages.occurredAt,
    }).from(motorAgentSessionMessages).where(where)
      .orderBy(desc(motorAgentSessionMessages.sequenceNumber), desc(motorAgentSessionMessages.id))
      .limit(pageSize + 1);
    return makeMessagesPage(rows, pageSize);
  }

  private async paginaMensagensAnalista(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoMotor']>>,
    session: { id: number; sessionKey: string },
    options: SessionMessagesQuery,
  ) {
    const pageSize = normalizePageSize(options.pageSize);
    const cursor = decodeCursor(options.cursor);
    const where = cursor
      ? and(eq(analystTaskSessionMessages.sessionId, session.id), or(
        lt(analystTaskSessionMessages.sequenceNumber, cursor.sequenceNumber),
        and(eq(analystTaskSessionMessages.sequenceNumber, cursor.sequenceNumber), lt(analystTaskSessionMessages.id, cursor.id)),
      ))
      : eq(analystTaskSessionMessages.sessionId, session.id);
    const rows = await db.select({
      id: analystTaskSessionMessages.id,
      role: analystTaskSessionMessages.role,
      text: analystTaskSessionMessages.content,
      sequenceNumber: analystTaskSessionMessages.sequenceNumber,
      occurredAt: analystTaskSessionMessages.occurredAt,
    }).from(analystTaskSessionMessages).where(where)
      .orderBy(desc(analystTaskSessionMessages.sequenceNumber), desc(analystTaskSessionMessages.id))
      .limit(pageSize + 1);
    return makeMessagesPage(rows, pageSize);
  }

  /**
   * Lista agentes do console OpenClaw (proxy server-side — o token do
   * console nunca vai para o browser). Resposta: { agents: [...] } com
   * id string (ex.: "programador-senior") e name.
   */
  async listarAgentesConsole(): Promise<Array<{ id: string; name: string; model?: string; status?: string }>> {
    const url = new URL(`${this.consoleUrl}/api/agents`);
    const isHttps = url.protocol === 'https:';
    const options: RequestOptions = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(this.consoleToken ? { Authorization: `Bearer ${this.consoleToken}` } : {}),
      },
      timeout: 10000,
    };
    return new Promise((resolve, reject) => {
      const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new BadRequestException(`Console OpenClaw indisponível (${status})`));
            return;
          }
          try {
            const json = JSON.parse(data) as { agents?: Array<{ id?: string; name?: string; model?: string; status?: string }> };
            resolve(
              (json.agents ?? [])
                .filter((a) => typeof a.id === "string" && a.id.length > 0)
                .map((a) => ({
                  id: a.id!,
                  name: a.name ?? a.id!,
                  ...(a.model ? { model: a.model } : {}),
                  ...(a.status ? { status: a.status } : {}),
                })),
            );
          } catch (e) {
            reject(new BadRequestException(`Console OpenClaw: resposta inválida (${e instanceof Error ? e.message : String(e)})`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
  }
  /**
   * Lista modelos disponíveis no console OpenClaw (proxy server-side, mesmo
   * padrão de `listarAgentesConsole` — o token do console nunca vai para o
   * browser). GET `${OPENCLAW_CONSOLE_URL}/api/models` → normaliza cada entrada
   * para `{ id, name, provider, alias? }`. O console pode responder
   * `{ models: [...] }` ou um array direto; entradas sem `id` são descartadas.
   */
  async listarModelosConsole(): Promise<Array<{ id: string; name: string; provider: string; alias?: string }>> {
    const url = new URL(`${this.consoleUrl}/api/models`);
    const isHttps = url.protocol === 'https:';
    const options: RequestOptions = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(this.consoleToken ? { Authorization: `Bearer ${this.consoleToken}` } : {}),
      },
      timeout: 10000,
    };
    return new Promise((resolve, reject) => {
      const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new BadRequestException(`Console OpenClaw indisponível (${status})`));
            return;
          }
          try {
            const json = JSON.parse(data) as { models?: unknown } | unknown[];
            const raw = Array.isArray(json) ? json : (json.models ?? []);
            const lista = Array.isArray(raw) ? raw : [];
            resolve(
              lista
                .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
                .map((m) => ({
                  id: String(m.id ?? ''),
                  name: String(m.name ?? m.id ?? ''),
                  provider: String(m.provider ?? ''),
                  ...(m.alias ? { alias: String(m.alias) } : {}),
                }))
                .filter((m) => m.id.length > 0),
            );
          } catch (e) {
            reject(new BadRequestException(`Console OpenClaw: resposta inválida (${e instanceof Error ? e.message : String(e)})`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
  }

  /**
   * Providers distintos na ordem de aparição dos modelos do Console — a MESMA
   * fonte/derivação da tela de modelos (ConfiguracoesScreen `providersDe`),
   * que lista os providers do GET /modelos-console.
   */
  private providersDeModelosConsole(
    modelos: ReadonlyArray<{ provider: string }>,
  ): string[] {
    const vistos = new Set<string>();
    const ordenados: string[] = [];
    for (const m of modelos) {
      if (!m.provider || vistos.has(m.provider)) continue;
      vistos.add(m.provider);
      ordenados.push(m.provider);
    }
    return ordenados;
  }

  /**
   * Lista os limites de paralelismo por provider (aba PROVIDERS da tela
   * CONFIGURAÇÕES). Um item por provider exibido na tela de modelos do
   * projeto (mesma fonte: service.listarModelosConsole); limites null quando
   * não configurados. Persistência em motor_provider_limits (banco do Motor).
   */
  async listarLimitesProviders(): Promise<Array<{
    provider: string;
    limiteExecucaoTotal: number | null;
    limiteAnalises: number | null;
    limiteDesenvolvimento: number | null;
  }>> {
    const modelos = await this.listarModelosConsole();
    const providers = this.providersDeModelosConsole(modelos);
    const db = await this.dbDoMotor();
    const limites = new Map<string, { limiteExecucaoTotal: number | null; limiteAnalises: number | null; limiteDesenvolvimento: number | null }>();
    if (providers.length > 0) {
      const rows = await db
        .select({
          provider: motorProviderLimits.provider,
          limiteExecucaoTotal: motorProviderLimits.limiteExecucaoTotal,
          limiteAnalises: motorProviderLimits.limiteAnalises,
          limiteDesenvolvimento: motorProviderLimits.limiteDesenvolvimento,
        })
        .from(motorProviderLimits)
        .where(inArray(motorProviderLimits.provider, providers));
      for (const row of rows) {
        limites.set(row.provider, {
          limiteExecucaoTotal: row.limiteExecucaoTotal ?? null,
          limiteAnalises: row.limiteAnalises ?? null,
          limiteDesenvolvimento: row.limiteDesenvolvimento ?? null,
        });
      }
    }
    return providers.map((provider) => ({
      provider,
      limiteExecucaoTotal: limites.get(provider)?.limiteExecucaoTotal ?? null,
      limiteAnalises: limites.get(provider)?.limiteAnalises ?? null,
      limiteDesenvolvimento: limites.get(provider)?.limiteDesenvolvimento ?? null,
    }));
  }

  /**
   * Persiste os três limites de um provider. Validação espelha o padrão das
   * configurações do Motor: inteiro entre 1 e 100, NULL = sem restrição.
   * Provider fora da fonte (catálogo do Console) é rejeitado — mesma lista
   * exibida na tela de modelos.
   */
  async salvarLimiteProvider(provider: string, body: unknown): Promise<{
    provider: string;
    limiteExecucaoTotal: number | null;
    limiteAnalises: number | null;
    limiteDesenvolvimento: number | null;
  }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('Body inválido — esperado objeto com limiteExecucaoTotal, limiteAnalises e limiteDesenvolvimento');
    }
    const payload = body as Record<string, unknown>;
    const campos = ['limiteExecucaoTotal', 'limiteAnalises', 'limiteDesenvolvimento'] as const;
    for (const campo of campos) {
      if (!(campo in payload)) {
        throw new BadRequestException(`Campo ausente: ${campo} (use null para remover a restrição)`);
      }
    }
    const valores: Record<(typeof campos)[number], number | null> = {
      limiteExecucaoTotal: null,
      limiteAnalises: null,
      limiteDesenvolvimento: null,
    };
    for (const campo of campos) {
      const valor = payload[campo];
      if (valor === null) {
        valores[campo] = null;
        continue;
      }
      if (typeof valor !== 'number' || !Number.isInteger(valor) || valor < 1 || valor > 100) {
        throw new BadRequestException(`Valor inválido para ${campo}: inteiro entre 1 e 100, ou null para remover a restrição`);
      }
      valores[campo] = valor;
    }

    // O provider precisa existir na fonte da tela de modelos (catálogo do Console).
    const modelos = await this.listarModelosConsole();
    const providers = this.providersDeModelosConsole(modelos);
    if (!providers.includes(provider)) {
      throw new BadRequestException(`Provider desconhecido: ${provider}. Providers válidos: ${providers.join(', ')}`);
    }

    const db = await this.dbDoMotor();
    await db
      .insert(motorProviderLimits)
      .values({ provider, ...valores })
      .onDuplicateKeyUpdate({
        set: {
          limiteExecucaoTotal: valores.limiteExecucaoTotal,
          limiteAnalises: valores.limiteAnalises,
          limiteDesenvolvimento: valores.limiteDesenvolvimento,
          updatedAt: new Date(),
        },
      });

    return { provider, ...valores };
  }

  /**
   * Sincroniza agentes do OpenClaw com a tabela local.
   * Cria/atualiza registros na tabela agentes baseado nos agentes do OpenClaw.
   * Retorna estatísticas da sincronização (criados, atualizados, total).
   */
  async sincronizarAgentesOpenClaw(): Promise<{ criados: number; atualizados: number; total: number }> {
    const agentesOpenClaw = await this.listarAgentesConsole();
    const db = await this.dbDoMotor();
    const ids = new Set<string>();
    for (const agente of agentesOpenClaw) {
      if (ids.has(agente.id)) throw new BadRequestException(`Console OpenClaw retornou identificador duplicado: ${agente.id}`);
      ids.add(agente.id);
    }

    // Busca agentes existentes no banco
    const agentesExistentes = await db.select().from(agentes);
    const mapaExistentes = new Map<string, typeof agentesExistentes[number]>();
    for (const agente of agentesExistentes) {
      mapaExistentes.set(agente.nome, agente);
      if (agente.openclawAgentId) mapaExistentes.set(agente.openclawAgentId, agente);
    }

    let criados = 0;
    let atualizados = 0;

    for (const agenteOpenClaw of agentesOpenClaw) {
      const existente = mapaExistentes.get(agenteOpenClaw.id);
      if (!existente) {
        // Cria novo agente
        await db.insert(agentes).values({
          nome: agenteOpenClaw.id,
          openclawAgentId: agenteOpenClaw.id,
          modelo: agenteOpenClaw.model || 'unknown',
          descricao: agenteOpenClaw.name !== agenteOpenClaw.id ? agenteOpenClaw.name : null,
          ativo: true,
        });
        criados++;
      } else {
        // Atualiza agente existente (modelo e descrição)
        await db.update(agentes)
          .set({
            modelo: agenteOpenClaw.model || existente.modelo,
            openclawAgentId: agenteOpenClaw.id,
            descricao: agenteOpenClaw.name !== agenteOpenClaw.id ? agenteOpenClaw.name : existente.descricao,
          })
          .where(eq(agentes.id, existente.id));
        atualizados++;
      }
    }

    this.logger.log(`Sincronização de agentes: ${criados} criados, ${atualizados} atualizados, ${agentesOpenClaw.length} total`);
    return { criados, atualizados, total: agentesOpenClaw.length };
  }

  /** Confere o vínculo de uma linha local com o catálogo atual do OpenClaw. */
  async diagnosticarVinculoAgente(id: number) {
    const db = await this.dbDoMotor();
    const [local] = await db.select().from(agentes).where(eq(agentes.id, id)).limit(1);
    if (!local) throw new NotFoundException(`Agente local ${id} não encontrado`);
    const openclawId = local.openclawAgentId || local.nome;
    let remotos: Array<{ id: string; name: string; model?: string; status?: string }>;
    try {
      remotos = await this.listarAgentesConsole();
    } catch (error) {
      return { agenteId: id, openclawAgentId: openclawId, estado: 'indisponivel', inconsistencia: 'Não foi possível consultar o Console OpenClaw.', detalhe: error instanceof Error ? error.message : String(error) };
    }
    const remoto = remotos.find((agente) => agente.id === openclawId);
    if (!remoto) return { agenteId: id, openclawAgentId: openclawId, estado: 'nao_encontrado', inconsistencia: 'Identificador não encontrado no OpenClaw.' };
    const estado = remoto.status || 'desconhecido';
    const indisponivel = ['offline', 'unavailable', 'error', 'stopped'].includes(estado.toLowerCase());
    return { agenteId: id, openclawAgentId: openclawId, estado: indisponivel ? 'indisponivel' : estado, inconsistencia: indisponivel ? `Agente registrado, mas indisponível (${estado}).` : null, agenteOpenClaw: remoto };
  }

  /**
   * Cria ou atualiza agente local baseado no ID do OpenClaw.
   * Chamado pelo motor quando cria um novo agente no OpenClaw.
   */
  async criarOuAtualizarAgenteLocal(openclawAgentId: string, modelo?: string): Promise<void> {
    const db = await this.dbDoMotor();
    const { agentes } = await import('../schema.js');

    const existente = await db.select().from(agentes).where(eq(agentes.nome, openclawAgentId)).limit(1);
    if (existente.length === 0) {
      await db.insert(agentes).values({
        nome: openclawAgentId,
        modelo: modelo || 'unknown',
        ativo: true,
      });
      this.logger.log(`Agente local criado: ${openclawAgentId}`);
    } else {
      const agenteExistente = existente[0];
      if (!agenteExistente) return;
      await db.update(agentes)
        .set({ modelo: modelo || agenteExistente.modelo })
        .where(eq(agentes.id, agenteExistente.id));
      this.logger.log(`Agente local atualizado: ${openclawAgentId}`);
    }
  }

  private async dbDoProjeto(projeto: ProjetoResumo) {
    return await this.factory.obter({ id: projeto.id });
  }

  /**
   * Banco do motor (projeto_640 — GerenteAgentes).
   * O motor busca tarefas diretamente em projeto_640.tarefas (hardcoded).
   * Para manter consistência, todas as operações do motor (tarefas, subtarefas,
   * chats) devem usar este banco, independente do projetoId do token.
   */
  private async dbDoMotor() {
    return await this.factory.obter({ id: 640 });
  }

  // ==========================================================================
  // RE-VERIFICAÇÃO OFICIAL DE SETUP (task-p2-1429, subtarefa 3)
  // ==========================================================================

  /**
   * POST /gerenteagentes/projetos/:id/setup/reverify — rota oficial para sanar
   * estados 'failed' heredados sem SQL manual (caso painel/19 em 30/12/2026,
   * resolvido na época com UPDATE manual replicando o grandfathering do
   * consoleopenclaw — precedente). Reexecuta o fluxo canônico de conclusão via
   * `api/setup-reverify-espelho.ts` (espelho fiel de motor-v3/src/setup, com
   * paridade travada por teste — a API não importa motor-v3 em runtime), e
   * aplica o resultado IDEMPOTENTE:
   *
   * - já 'verified' ⇒ no-op auditado (guarda análoga ao
   *   skipped_already_verified de reconcileSetupCompletion) — re-verificação
   *   NUNCA rebaixa projeto verificado;
   * - aprovado ⇒ setup_status='verified' + setup_verified_at + setup_evidence
   *   (com procedência da rota) e libera as tarefas retidas pelo gate de setup
   *   com o MESMO mecanismo/critério de releaseProjectTasksAfterSetup
   *   (MySqlTaskCoordinatorRepository): só bloqueios 'setup_not_verified:%'
   *   resolvidos + TASK_RESUME_REQUESTED via motor_outbox (auto_start=1,
   *   external_id ≠ setup-<slug>);
   * - reprovado ⇒ permanece/volta a 'failed' com setup_error descritivo
   *   (inclui a orientação de schema smoke_test quando aplicável); repo
   *   inacessível vira razão explícita 'bind ausente no compose' (INFRA.md),
   *   nunca 500.
   *
   * Auditoria: evento setup_reverified/setup_reverify_failed em tarefa_eventos
   * (quem pediu, resultado, razões) + mensagem legível no chat da tarefa de
   * setup (best-effort; falha nunca reverte o fato). Resposta:
   * {setupStatus, reasons?, releasedTasks}.
   */
  async reverifyProjectSetup(
    projeto: ProjetoResumo,
    projetoId: number,
    ator: string,
  ): Promise<{ setupStatus: string; reasons?: string[]; releasedTasks: Array<{ taskId: number; externalId: string }> }> {
    // O escopo de acesso vem do token (JwtAuthGuard+ProjectScopeGuard+Roles);
    // o alvo é o :id da rota — mesmo padrão das administrativas irmãs
    // (sanearSessaoTarefa/desbloquearTarefa consultam o banco pelo id).
    void projeto;
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new BadRequestException('id do projeto inválido');
    }
    const db = await this.dbDoMotor();

    // (1) Projeto alvo na tabela canônica.
    const projetoRows = await db.select().from(projetosCaptados)
      .where(eq(projetosCaptados.id, Number(projetoId)))
      .limit(1);
    const projetoAtual = projetoRows[0] as
      | { id: number; slug: string | null; setupStatus: string | null; setupEvidence?: unknown }
      | undefined;
    if (!projetoAtual) {
      throw new NotFoundException(`Projeto ${projetoId} não encontrado`);
    }
    const slug = String(projetoAtual.slug ?? '');
    const externalIdSetup = `${SETUP_TASK_PREFIX}${slug}`;

    // (2) Tarefa canônica de setup (audita só existe quando id>0). Busca
    // SOMENTE por `tarefas.external_id` (coluna única), alinhada com o
    // reconciliador canônico motor-v3/src/setup/SetupCompletionConsumer.ts
    // (`WHERE t.external_id = ? LIMIT 1`). NÃO filtrar por projetoId:
    // as tarefas `setup-<slug>` são gravadas no executor `projeto_id=1`
    // (biblioteca-global — ver docs/SETUP-STANDALONE-FORA-BIBLIOTECA.md §5 e
    // a migração 0099 do contexto da task-p2-1429), nunca no projeto alvo;
    // com o filtro por projetoId a rota não encontrava a tarefa para nenhum
    // dos projetos reais em produção (postdeploy task-p2-1429).
    const tarefaSetupRows = await db.select({ id: tarefas.id })
      .from(tarefas)
      .where(eq(tarefas.externalId, externalIdSetup))
      .limit(1);
    const tarefaSetupDbId = Number(tarefaSetupRows[0]?.id ?? 0);

    // (3) Guarda de NÃO-REBAIXAMENTO (análoga ao skipped_already_verified da
    // reconciliação canônica): 'verified' só sai por nova execução da missão de
    // setup, nunca por re-verificação. No-op auditado.
    if (String(projetoAtual.setupStatus ?? '') === 'verified') {
      this.logger.log(`[setup-reverify] projeto '${slug}' já verified — no-op idempotente (pedido por ${ator})`);
      if (tarefaSetupDbId > 0) {
        await this.registrarEvento(
          db,
          { id: tarefaSetupDbId, externalId: externalIdSetup },
          'setup_reverify_skipped',
          ator,
          'usuario',
          { outcome: 'skipped_already_verified', slug },
        ).catch(() => undefined);
      }
      return { setupStatus: 'verified', releasedTasks: [] };
    }

    // (4) Config do motor: layout/deploy_kind/repo_path reais do projeto.
    const configRows = await db.select().from(projetoMotorConfig)
      .where(eq(projetoMotorConfig.projetoId, Number(projetoId)))
      .limit(1);
    const config = configRows[0] as
      | { projectLayout?: string | null; deployKind?: string | null; repoPath?: string | null }
      | undefined;
    const layoutRaw = String(config?.projectLayout ?? '').trim();
    const layout: SetupProjectLayout = layoutRaw === 'standalone' ? 'standalone' : 'monorepo';
    const deployKind = config?.deployKind != null ? String(config.deployKind) : null;
    const repoPathRaw = config?.repoPath != null ? String(config.repoPath).trim() : '';
    const repoPath = repoPathRaw === '' ? null : repoPathRaw;

    // (5) Evidências: subtarefas verified da tarefa setup (ordem id — mesma
    // regra do reconcile canônico).
    let resultados: Array<string | null> = [];
    if (tarefaSetupDbId > 0) {
      const resultadosRows = await db.select({ resultado: subtarefas.resultado })
        .from(subtarefas)
        .where(and(
          eq(subtarefas.tarefaId, tarefaSetupDbId),
          eq(subtarefas.status, 'verified'),
          sql`${subtarefas.resultado} IS NOT NULL`,
        ))
        .orderBy(asc(subtarefas.id));
      resultados = (resultadosRows as Array<{ resultado: string | null }>).map((r) => r.resultado);
    }

    // (6) Decisão canônica (espelho) — nunca lança: repo inacessível vira razão.
    const avaliacao = await avaliarReverifySetup({
      resultados,
      evidenciaPersistida: projetoAtual.setupEvidence,
      repoPath,
      slug,
      layout,
      deployKind,
    });
    if (tarefaSetupDbId <= 0 && !avaliacao.ok) {
      avaliacao.reasons.unshift(`tarefa setup canônica '${externalIdSetup}' não encontrada para o projeto ${projetoId}`);
      avaliacao.setupError = `Setup reprovado na re-verificação oficial (POST /gerenteagentes/projetos/:id/setup/reverify): ${avaliacao.reasons.join('; ')}`;
    }
    const aprovado = avaliacao.ok;
    const reasons = aprovado ? undefined : avaliacao.reasons;
    // Narrowing prévio da união discriminada (o closure da tx não preserva o
    // narrowing de `if (aprovado)`).
    const evidenciaAprovada = aprovado ? avaliacao.evidence : null;
    const setupErrorReprovado = aprovado ? null : avaliacao.setupError;

    // (7) Aplicação idempotente na MESMA transação (fato + eventos, padrão do
    // service): converge verified/failed e libera tarefas retidas.
    const releasedTasks: Array<{ taskId: number; externalId: string }> = [];
    await db.transaction(async (tx) => {
      if (aprovado) {
        await tx.update(projetosCaptados)
          .set({
            setupStatus: 'verified',
            setupError: null,
            setupVerifiedAt: new Date(),
            setupEvidence: evidenciaAprovada,
          })
          .where(eq(projetosCaptados.id, Number(projetoId)));

        // Liberação das retidas — critério exato de releaseProjectTasksAfterSetup:
        // auto_start=1, external_id não-nulo e ≠ setup-<slug>, bloqueio ABERTO
        // 'setup_not_verified:%'. Nunca resolve bloqueios de outros motivos.
        // AUDITORIA (postdeploy task-p2-1429): o filtro `tarefas.projeto_id = :
        // projetoAlvo` AQUI É CORRETO e NÃO é a mesma classe do bug da busca
        // canônica acima. As retidas são as TAREFAS DE TRABALHO DO PRÓPRIO
        // PROJETO ALVO (que vivem no banco `projeto_<id>` do alvo), gravadas com
        // projeto_id = id do projeto alvo; quem vive em outro executor é só a
        // tarefa `setup-<slug>`. Espelho textual: motor-v3/src/coordinator/
        // MySqlTaskCoordinatorRepository.ts `releaseProjectTasksAfterSetup`
        // (`WHERE t.projeto_id = ? AND ... block_reason LIKE 'setup_not_'
        // 'verified:%'`). Mudar este filtro sem evidência contrária quebraria a
        // liberação para todo projeto monorepo/legado.
        const retidasRows = await tx.select({ id: tarefas.id, externalId: tarefas.externalId })
          .from(tarefas)
          .where(and(
            eq(tarefas.projetoId, Number(projetoId)),
            eq(tarefas.autoStart, true),
            isNotNull(tarefas.externalId),
            ne(tarefas.externalId, externalIdSetup),
            sql`EXISTS (
              SELECT 1 FROM bloqueios b
               WHERE b.tarefa_id = tarefas.id AND b.resolved_at IS NULL
                 AND b.block_reason LIKE 'setup_not_verified:%'
            )`,
          ));
        for (const retida of retidasRows as Array<{ id: number; externalId: string | null }>) {
          await tx.update(bloqueios)
            .set({ resolvedAt: new Date() })
            .where(and(
              eq(bloqueios.tarefaId, Number(retida.id)),
              isNull(bloqueios.resolvedAt),
              like(bloqueios.blockReason, 'setup_not_verified:%'),
            ));
          // messageId/executionId determinísticos por (slug,tarefa): reexecução
          // da rota NÃO duplica comando (ON DUPLICATE é no-op — idempotência da
          // rota; o canônico usa random pois roda uma vez por evento).
          const outboxId = `setup-reverify-${slug}-${Number(retida.id)}`;
          await tx.insert(motorOutbox).values({
            messageId: outboxId,
            type: 'TASK_RESUME_REQUESTED',
            taskId: String(retida.externalId),
            executionId: outboxId,
            payloadJson: { reason: 'project_setup_verified', projectSlug: slug },
            timestamp: new Date(),
            correlationId: outboxId,
            causationId: `setup-reverify-${slug}`,
            status: 'pending',
            attempt: 0,
          }).onDuplicateKeyUpdate({ set: { messageId: sql`${motorOutbox.messageId}` } });
          releasedTasks.push({ taskId: Number(retida.id), externalId: String(retida.externalId) });
        }
      } else {
        await tx.update(projetosCaptados)
          .set({ setupStatus: 'failed', setupError: setupErrorReprovado })
          .where(eq(projetosCaptados.id, Number(projetoId)));
      }

      // Auditoria de quem pediu e do resultado (fato canônico em tarefa_eventos).
      if (tarefaSetupDbId > 0) {
        await this.registrarEvento(
          tx,
          { id: tarefaSetupDbId, externalId: externalIdSetup },
          aprovado ? 'setup_reverified' : 'setup_reverify_failed',
          ator,
          'usuario',
          {
            outcome: aprovado ? 'verified' : 'failed',
            slug,
            projetoId: Number(projetoId),
            ...(aprovado ? {} : { reasons }),
            releasedTasks: releasedTasks.length,
          },
        ).catch(() => undefined);
      } else {
        this.logger.warn(`[setup-reverify] tarefa '${externalIdSetup}' não encontrada para o projeto ${projetoId} — auditoria restrita ao log`);
      }
    });

    // Alerta legível no chat da tarefa de setup (best-effort; nunca reverte o fato).
    if (tarefaSetupDbId > 0) {
      const texto = aprovado
        ? `✅ **Setup re-verificado pela rota oficial** — projeto \`${slug}\` agora está **verified**.\nPedido por: ${ator}. Tarefas retidas liberadas: ${releasedTasks.length}.`
        : `🚨 **Re-verificação de setup REPROVADA** — projeto \`${slug}\` permanece/volta a **failed**.\nPedido por: ${ator}. Razões:\n${(reasons ?? []).map((r) => `- ${r}`).join('\n')}`;
      await db.insert(tarefaChats).values({
        tarefaId: tarefaSetupDbId,
        role: 'system',
        texto,
      }).catch(() => undefined);
    }

    this.logger.log(`[setup-reverify] projeto '${slug}' → ${aprovado ? 'verified' : 'failed'} (pedido por ${ator}; retidas liberadas: ${releasedTasks.length})`);
    return aprovado
      ? { setupStatus: 'verified', releasedTasks }
      : { setupStatus: 'failed', reasons, releasedTasks };
  }

  /** Consulta somente leitura das tabelas de configuração/observabilidade do Motor v3. */
  async listarTabelaMotorV3(tabela: string) {
    const tabelas: Record<string, string> = {
      events: 'motor_events',
      patterns: 'motor_patterns',
      primitives: 'motor_primitives',
      actions: 'motor_actions',
      reactions: 'motor_reactions',
      occurrences: 'motor_occurrences',
      promotionState: 'motor_promotion_state',
      proposals: 'motor_catalog_proposals',
      eventLog: 'motor_event_log',
      modelCooldown: 'motor_model_cooldown',
      testRuns: 'test_runs',
      testFailures: 'test_failures',
      testRecovery: 'test_recovery_attempts',
      errorSolutions: 'motor_error_solutions',
      solutionApplications: 'motor_solution_applications',
      deploy_batches: 'deploy_batches',
    };
    const nomeTabela = tabelas[tabela];
    if (!nomeTabela) throw new BadRequestException('Tabela do Motor v3 inválida');
    const db = await this.dbDoMotor();
    const [rows] = await db.execute(sql.raw(`SELECT * FROM \`${nomeTabela}\` ORDER BY id DESC LIMIT 200`));
    return { tabela, items: rows };
  }

  // ============================================================================
  // CATÁLOGO DE SOLUÇÕES DO MONITOR (task-p2-1180)
  // Leitura de `motor_error_solutions` / `motor_solution_applications`
  // (migration 0014 do motor-v3). Nunca SELECT *: as consultas listam colunas
  // explicitamente para não expor campos novos ou sensíveis por acidente.
  // ============================================================================

  /** Colunas públicas do catálogo de soluções (detalhe e listagem). */
  private static readonly SOLUCOES_COLUNAS =
    '`id`, `error_signature`, `error_summary`, `solution_summary`, `cause_detail`, `correction_detail`, ' +
    '`category`, `resolved_by_agent`, `resolved_by_model`, `source_task_id`, `source_subtask_id`, ' +
    '`block_reason`, `resolved_count`, `first_seen_at`, `last_resolved_at`, `created_at`, `updated_at`';

  /** Valida parâmetro de texto simples (q/agent/model): trim + limite de tamanho. */
  private validarParamTexto(valor: string | undefined, campo: string, maximo: number): string | null {
    if (valor === undefined || valor === null) return null;
    const texto = String(valor).trim();
    if (!texto) return null;
    if (texto.length > maximo) {
      throw new BadRequestException(`Parâmetro '${campo}' excede o limite de ${maximo} caracteres.`);
    }
    return texto;
  }

  /** Valida parâmetro de data no formato YYYY-MM-DD (calendário real). */
  private validarDataParam(valor: string | undefined, campo: string): string | null {
    if (valor === undefined || valor === null) return null;
    const texto = String(valor).trim();
    if (!texto) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(texto);
    if (!match) {
      throw new BadRequestException(`Parâmetro '${campo}' inválido: use o formato YYYY-MM-DD.`);
    }
    const ano = Number(match[1] ?? 0);
    const mes = Number(match[2] ?? 0);
    const dia = Number(match[3] ?? 0);
    const dt = new Date(Date.UTC(ano, mes - 1, dia));
    if (dt.getUTCFullYear() !== ano || dt.getUTCMonth() !== mes - 1 || dt.getUTCDate() !== dia) {
      throw new BadRequestException(`Parâmetro '${campo}' inválido: '${texto}' não é uma data real.`);
    }
    return texto;
  }

  /** Escapa curingas do LIKE (o valor segue como parâmetro vinculado). */
  private escaparLike(texto: string): string {
    return texto.replace(/[\\%_]/g, (caractere) => `\\${caractere}`);
  }

  /**
   * GET motor-v3/solucoes — lista paginada do catálogo erro→solução do Monitor.
   * Filtros: q (error_summary/solution_summary), agent, model, de/ate (dia civil
   * UTC sobre a data da última solução, com fallback para created_at).
   * Ordenação: last_resolved_at DESC (recorrências mais recentes primeiro).
   */
  async listarSolucoesMotor(filtros: {
    q?: string;
    agent?: string;
    model?: string;
    de?: string;
    ate?: string;
    page?: number;
    pageSize?: number;
  }) {
    const q = this.validarParamTexto(filtros.q, 'q', 300);
    const agent = this.validarParamTexto(filtros.agent, 'agent', 100);
    const model = this.validarParamTexto(filtros.model, 'model', 120);
    const de = this.validarDataParam(filtros.de, 'de');
    const ate = this.validarDataParam(filtros.ate, 'ate');
    if (de && ate && ate < de) {
      throw new BadRequestException("Parâmetros 'de' e 'ate' invertidos: 'de' deve ser anterior a 'ate'.");
    }
    const pagina = Number.isFinite(filtros.page) ? Math.trunc(filtros.page as number) : 1;
    const page = pagina >= 1 ? pagina : 1;
    const tamanho = Number.isFinite(filtros.pageSize) ? Math.trunc(filtros.pageSize as number) : 20;
    const pageSize = Math.min(Math.max(tamanho, 1), 100);

    const condicoes: SQL[] = [];
    if (q) {
      const padrao = `%${this.escaparLike(q)}%`;
      condicoes.push(sql`(error_summary LIKE ${padrao} OR solution_summary LIKE ${padrao})`);
    }
    if (agent) condicoes.push(sql`resolved_by_agent = ${agent}`);
    if (model) condicoes.push(sql`resolved_by_model = ${model}`);
    if (de) condicoes.push(sql`COALESCE(last_resolved_at, created_at) >= ${`${de} 00:00:00`}`);
    if (ate) condicoes.push(sql`COALESCE(last_resolved_at, created_at) <= ${`${ate} 23:59:59`}`);
    const where = condicoes.length > 0 ? sql`WHERE ${sql.join(condicoes, sql` AND `)}` : sql``;

    const db = await this.dbDoMotor();
    const colunas = sql.raw(GerenteAgentesService.SOLUCOES_COLUNAS);
    const [countRows] = await db.execute(sql`SELECT COUNT(*) AS total FROM motor_error_solutions ${where}`);
    const total = Number((countRows as unknown as Array<{ total?: number | string }>)[0]?.total ?? 0);
    const offset = (page - 1) * pageSize;
    const [rows] = await db.execute(
      sql`SELECT ${colunas} FROM motor_error_solutions ${where} ORDER BY last_resolved_at DESC, id DESC LIMIT ${pageSize} OFFSET ${offset}`,
    );
    return {
      items: rows as unknown as Array<Record<string, unknown>>,
      total,
      page,
      pageSize,
    };
  }

  /** GET motor-v3/solucoes/:id — detalhe + histórico de aplicações (tarefa/subtarefa). */
  async detalharSolucaoMotor(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException(`Parâmetro 'id' inválido: ${String(id)}.`);
    }
    const db = await this.dbDoMotor();
    const colunas = sql.raw(GerenteAgentesService.SOLUCOES_COLUNAS);
    const [rows] = await db.execute(sql`SELECT ${colunas} FROM motor_error_solutions WHERE id = ${id} LIMIT 1`);
    const item = (rows as unknown as Array<Record<string, unknown>>)[0];
    if (!item) throw new NotFoundException('Solução não encontrada');
    const [applications] = await db.execute(sql`
      SELECT id, solution_id, task_id, subtask_id, used_existing, agent_name, model, applied_at, note
        FROM motor_solution_applications
       WHERE solution_id = ${id}
       ORDER BY applied_at DESC, id DESC
       LIMIT 200
    `);
    return { item, applications: applications as unknown as Array<Record<string, unknown>> };
  }

  /**
   * GET motor-v3/tarefas/:taskId/solucoes — soluções aplicadas na tarefa ou nas
   * subtarefas dela, com resumo do par erro→solução (alimenta o detalhe do Mapa
   * de agentes). Tarefa sem registros retorna lista vazia (não é erro).
   *
   * Semântica do chip "já resolvia este problema N vezes" da tela (decisão
   * explícita da descrição da tarefa monitor-solucoes-contagem-reuso-1,
   * subtarefa 4): exibe SEMPRE as resoluções ANTERIORES desta classe,
   * EXCLUINDO a ocorrência atual que originou esta aplicação. O campo aditivo
   * `resolucoes_anteriores` materializa esse número por linha:
   * - reuso (`used_existing=1`): o catálogo já incrementou a linha no momento
   *   do reuso (subtarefa 2), logo `resolved_count` inclui a ocorrência atual;
   * - descoberta (`used_existing=0`): `resolved_count` conta só resoluções
   *   anteriores da classe.
   * A derivação vive num único lugar (SQL) para service e tela não divergirem.
   */
  async listarSolucoesDaTarefa(taskIdRaw: string) {
    const taskId = String(taskIdRaw ?? '').trim();
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(taskId)) {
      throw new BadRequestException('Parâmetro \'taskId\' inválido: use o id numérico da tarefa ou o external_id.');
    }
    const db = await this.dbDoMotor();
    // O catálogo grava task_id como external_id quando existente (motor-v3),
    // senão como o id numérico em string. Resolve o id numérico para também
    // casar aplicações registradas apenas por subtarefa.
    let tarefaNumero: number | null = /^\d{1,18}$/.test(taskId) ? Number(taskId) : null;
    if (tarefaNumero === null) {
      const [tarefaRows] = await db.execute(sql`SELECT id FROM tarefas WHERE external_id = ${taskId} LIMIT 1`);
      const resolvido = Number((tarefaRows as unknown as Array<{ id?: number | string }>)[0]?.id ?? 0);
      tarefaNumero = resolvido > 0 ? resolvido : null;
    }
    const condicoes: SQL[] = [sql`app.task_id = ${taskId}`];
    if (tarefaNumero !== null) {
      condicoes.push(sql`app.subtask_id IN (SELECT id FROM subtarefas WHERE tarefa_id = ${tarefaNumero})`);
    }
    const [rows] = await db.execute(sql`
      SELECT app.id, app.solution_id, app.task_id, app.subtask_id, app.used_existing,
             app.agent_name, app.model, app.applied_at,
             sol.error_summary, sol.solution_summary, sol.category,
             sol.resolved_by_agent, sol.resolved_by_model, sol.resolved_count, sol.last_resolved_at,
             GREATEST(sol.resolved_count - IF(app.used_existing = 1, 1, 0), 0) AS resolucoes_anteriores
        FROM motor_solution_applications app
        JOIN motor_error_solutions sol ON sol.id = app.solution_id
       WHERE ${sql.join(condicoes, sql` OR `)}
       ORDER BY app.applied_at DESC, app.id DESC
       LIMIT 200
    `);
    return { taskId, items: rows as unknown as Array<Record<string, unknown>> };
  }

  // ============================================================================
  // VERIFICAÇÕES PÓS-DEPLOY (tela-verificacoes-posdeploy-20261215, subtarefa 2198)
  // Leitura de `motor_postdeploy_verifications` (migrations 0082 + 0138 do
  // motor-v3) com LEFT JOIN em `deploy_batches` para auditoria. Somente SELECT.
  // Nunca SELECT *: as consultas listam colunas explicitamente para não expor
  // campos novos ou sensíveis por acidente (mesma política do catálogo de
  // soluções acima). O `verdict_json` (LONGTEXT) só é selecionado no detalhe —
  // na listagem ele não participa (o badge de parseabilidade vive no detalhe).
  // ============================================================================

  /**
   * Enum REAL de `motor_postdeploy_verifications.status` (migrations 0082 +
   * 0138). A descrição da tarefa listou apenas pending/running/consistent/
   * inconclusive/failed — omitiu 'incongruent' (o mapStatus do PostDeployVerifier
   * grava INCONGRUENTE→'incongruent'). Decisão documentada em
   * docs/VERIFICACOES-POS-DEPLOY-UI.md: o filtro valida contra o ENUM da tabela,
   * então 'incongruent' é aceito.
   */
  private static readonly VERIFICACOES_STATUS_ENUM = [
    'pending',
    'running',
    'consistent',
    'incongruent',
    'inconclusive',
    'failed',
    // Migration 0143 (zumbi running sem heartbeat) — já era aceito pelo ENUM real
    // da tabela mas faltava na validação de filtro.
    'stale',
    // Migration 0151 (R5 — limbo pending+parede+retries esgotados): terminal
    // NÃO-rodando com alerta humano.
    'awaiting_human',
  ] as const;

  /** Colunas da listagem (sem verdict_json — LONGTEXT pesado). */
  private static readonly VERIFICACOES_COLUNAS_LISTA =
    'pv.`id`, pv.`batch_id`, pv.`status`, pv.`retry_count`, pv.`created_at`, pv.`updated_at`, ' +
    'db.`status` AS batch_status, db.`started_at` AS batch_started_at, db.`finished_at` AS batch_finished_at, ' +
    'db.`base_branch`, db.`expected_commit`, ' +
    // Protocolo de claim com lease/sessão-por-intenção (tarefa
    // posdeploy-claim-lease-resiliencia-1, subtarefa 5 — observabilidade):
    // intenção persistida no claim (migration 0142) + lease viva correspondente
    // em motor_active_executions. Aditivo: campos opcionais para a UI (badge
    // 'sem sessão' na listagem e painel 'Retomada' no detalhe).
    'pv.`monitor_session_key`, pv.`session_key_expected`, pv.`claim_execution_id`, ' +
    'pv.`intent_lease_expires_at`, mae.`expires_at` AS lease_expires_at, ' +
    '(mae.`expires_at` IS NOT NULL AND mae.`expires_at` > NOW()) AS lease_active';

  /** Colunas do detalhe (listagem + verdict_json completo). */
  private static readonly VERIFICACOES_COLUNAS_DETALHE =
    GerenteAgentesService.VERIFICACOES_COLUNAS_LISTA + ', pv.`verdict_json`';

  /** FROM com LEFT JOIN do lote — compartilhado por listagem, contagem e detalhe. */
  private static readonly VERIFICACOES_FROM =
    'motor_postdeploy_verifications pv ' +
    'LEFT JOIN deploy_batches db ON db.`batch_id` = pv.`batch_id` ' +
    // Lease de INTENÇÃO (phase 'postdeploy_monitor') correlacionada pelo
    // execution_id determinístico do claim (migration 0142). LEFT JOIN: linhas
    // históricas sem intenção (claim_execution_id NULL) seguem sem lease.
    'LEFT JOIN motor_active_executions mae ' +
    'ON mae.`execution_id` = pv.`claim_execution_id` AND mae.`phase` = \'postdeploy_monitor\'';

  private static readonly VERIFICACOES_TAREFAS_COLUNAS =
    't.`id`, COALESCE(NULLIF(t.`external_id`, \'\'), CAST(t.`id` AS CHAR)) AS `external_id`, t.`titulo`';

  /**
   * Monta as condições WHERE da listagem/detalhe a partir dos filtros.
   * Valores sempre como parâmetros vinculados (nunca interpolação de texto).
   */
  private montarCondicoesVerificacoes(filtros: {
    status?: string;
    tarefa?: string;
    de?: string;
    ate?: string;
  }): SQL[] {
    const condicoes: SQL[] = [];
    if (filtros.status) {
      if (!(GerenteAgentesService.VERIFICACOES_STATUS_ENUM as readonly string[]).includes(filtros.status)) {
        throw new BadRequestException(
          `Parâmetro 'status' inválido: '${filtros.status}'. Valores aceitos: ${GerenteAgentesService.VERIFICACOES_STATUS_ENUM.join(', ')}.`,
        );
      }
      condicoes.push(sql`pv.status = ${filtros.status}`);
    }
    if (filtros.tarefa) {
      const tarefa = filtros.tarefa;
      const tarefaNumero = /^\d{1,18}$/.test(tarefa) ? Number(tarefa) : null;
      condicoes.push(sql`(EXISTS (SELECT 1 FROM deploy_requests dr JOIN tarefas t ON t.id = dr.tarefa_id WHERE dr.batch_id = pv.batch_id AND (t.id = ${tarefaNumero ?? tarefa} OR t.external_id = ${tarefa}))`);
    }
    if (filtros.de) condicoes.push(sql`pv.created_at >= ${`${filtros.de} 00:00:00`}`);
    if (filtros.ate) condicoes.push(sql`pv.created_at <= ${`${filtros.ate} 23:59:59`}`);
    return condicoes;
  }

  /**
   * Tarefas do(s) lote(s) (mesma fonte do BATCH_TASKS_SQL do PostDeployVerifier:
   * deploy_requests JOIN tarefas). Query complementar única com batch_id IN (...)
   * — as linhas da listagem não são multiplicadas; o array é agregado por
   * batch_id no JS. Lotes sem pedido de deploy retornam array vazio (LEFT JOIN).
   */
  private async tarefasPorBatchIds(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoMotor']>>,
    batchIds: string[],
  ): Promise<Record<string, Array<{ id: unknown; external_id: unknown; titulo: unknown }>>> {
    const agregado: Record<string, Array<{ id: unknown; external_id: unknown; titulo: unknown }>> = {};
    if (batchIds.length === 0) return agregado;
    const placeholders = batchIds.map((id) => sql`${id}`);
    const [rows] = await db.execute(sql`
      SELECT dr.batch_id, ${sql.raw(GerenteAgentesService.VERIFICACOES_TAREFAS_COLUNAS)}
        FROM deploy_requests dr
        JOIN tarefas t ON t.id = dr.tarefa_id
       WHERE dr.batch_id IN (${sql.join(placeholders, sql`, `)})
       ORDER BY dr.batch_id, t.id
    `);
    for (const row of rows as unknown as Array<{
      batch_id: unknown;
      id: unknown;
      external_id: unknown;
      titulo: unknown;
    }>) {
      const batchId = String(row.batch_id ?? '');
      if (!batchId) continue;
      (agregado[batchId] ??= []).push({ id: row.id, external_id: row.external_id, titulo: row.titulo });
    }
    return agregado;
  }

  /**
   * Verificação MANUAL (shape alternativo gravado pelo PostDeployVerifier:
   * {status:'MANUAL', manualVerificationRequired:true}) — sem raw/parseable;
   * o campo é exposto para que a UI não trate como JSON inválido.
   */
  private ehVerificacaoManual(verdict: Record<string, unknown> | null): boolean {
    return verdict !== null && verdict['status'] === 'MANUAL' && verdict['manualVerificationRequired'] === true;
  }

  /**
   * Consistência PROPAGADA pela cadeia de correções (tarefa revisão-da-
   * incongruente, subtarefa 3; migration 0149).
   *
   * Registro aditivo em `motor_postdeploy_propagacoes_consistencia`: linhas
   * gravadas pelo PostDeployVerifier quando uma tarefa corretiva foi julgada
   * CONSISTENTE, uma por ancestral (origem_task_id). Aqui a verificação é
   * ligada ao registro pelas TAREFAS DO SEU LOTE (deploy_requests → tarefas):
   * se alguma tarefa do lote aparece como `origem_task_id`, esta verificação
   * é de uma tarefa-origem que recebeu CONSISTENTE propagado.
   *
   * Somente SELECT; devolve `null` quando não há propagação (ou se a consulta
   * falhar por ambiente sem a tabela 0149 — fail-open, nunca derruba a rota).
   * NUNCA altera `status`/`verdict_json`: o INCONGRUENTE persiste como histórico.
   */
  private async consistenciaPropagadaDoBatch(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoMotor']>>,
    batchId: string,
  ): Promise<ConsistenciaPropagada | null> {
    if (!batchId) return null;
    try {
      const [rows] = await db.execute(sql`
        SELECT p.propagada_por_external_id,
               p.verificacao_batch_id,
               GROUP_CONCAT(p.origem_task_id ORDER BY p.id DESC) AS origem_task_ids
          FROM motor_postdeploy_propagacoes_consistencia p
          JOIN deploy_requests dr ON dr.tarefa_id = p.origem_task_id
         WHERE dr.batch_id = ${batchId}
         GROUP BY p.propagada_por_external_id, p.verificacao_batch_id
         ORDER BY MAX(p.id) DESC
         LIMIT 1`);
      const linha = (rows as unknown as Array<Record<string, unknown>>)[0];
      if (!linha) return null;
      const cadeia = String(linha['origem_task_ids'] ?? '')
        .split(',')
        .map((valor) => Number(valor))
        .filter((valor) => Number.isFinite(valor));
      return montarConsistenciaPropagada({
        propagadaPor: linha['propagada_por_external_id'],
        em: linha['verificacao_batch_id'],
        cadeia,
      });
    } catch {
      return null;
    }
  }

  /**
   * GET motor-v3/verificacoes-pos-deploy — listagem paginada das verificações
   * pós-deploy com filtros status/tarefa/janela temporal (de/ate sobre
   * pv.created_at). Nunca seleciona verdict_json (LONGTEXT pesado; o badge de
   * parseabilidade vive no detalhe). Ordenação: created_at DESC, id DESC.
   * Retorno: {items, total, page, pageSize}.
   */
  async listarVerificacoesPosDeploy(filtros: {
    status?: string;
    tarefa?: string;
    de?: string;
    ate?: string;
    page?: number;
    pageSize?: number;
  }) {
    const status = this.validarParamTexto(filtros.status, 'status', 30);
    const tarefa = this.validarParamTexto(filtros.tarefa, 'tarefa', 80);
    const de = this.validarDataParam(filtros.de, 'de');
    const ate = this.validarDataParam(filtros.ate, 'ate');
    if (de && ate && ate < de) {
      throw new BadRequestException("Parâmetros 'de' e 'ate' invertidos: 'de' deve ser anterior a 'ate'.");
    }
    const pagina = Number.isFinite(filtros.page) ? Math.trunc(filtros.page as number) : 1;
    const page = pagina >= 1 ? pagina : 1;
    const tamanho = Number.isFinite(filtros.pageSize) ? Math.trunc(filtros.pageSize as number) : 20;
    const pageSize = Math.min(Math.max(tamanho, 1), 100);

    const condicoes = this.montarCondicoesVerificacoes({ status: status ?? undefined, tarefa: tarefa ?? undefined, de: de ?? undefined, ate: ate ?? undefined });
    const where = condicoes.length > 0 ? sql`WHERE ${sql.join(condicoes, sql` AND `)}` : sql``;

    const db = await this.dbDoMotor();
    const colunas = sql.raw(GerenteAgentesService.VERIFICACOES_COLUNAS_LISTA);
    const from = sql.raw(GerenteAgentesService.VERIFICACOES_FROM);
    const [countRows] = await db.execute(sql`SELECT COUNT(*) AS total FROM ${from} ${where}`);
    const total = Number((countRows as unknown as Array<{ total?: number | string }>)[0]?.total ?? 0);
    const offset = (page - 1) * pageSize;
    const [rows] = await db.execute(
      sql`SELECT ${colunas} FROM ${from} ${where} ORDER BY pv.created_at DESC, pv.id DESC LIMIT ${pageSize} OFFSET ${offset}`,
    );
    const items = rows as unknown as Array<Record<string, unknown>>;
    const batchIds = items.map((item) => String(item.batch_id ?? '')).filter(Boolean);
    const tarefasPorLote = await this.tarefasPorBatchIds(db, batchIds);
    // Consistência propagada (subtarefa 3): ADITIVA, não altera status/veredito
    // persistido. Uma consulta por batch presente na página; sem propagação ⇒ null.
    const propagacoesPorLote: Record<string, ConsistenciaPropagada | null> = {};
    for (const batchId of batchIds) {
      propagacoesPorLote[batchId] = await this.consistenciaPropagadaDoBatch(db, batchId);
    }
    return {
      items: items.map((item) => ({
        ...item,
        tarefas: tarefasPorLote[String(item.batch_id ?? '')] ?? [],
        consistenciaPropagada: propagacoesPorLote[String(item.batch_id ?? '')] ?? null,
      })),
      total,
      page,
      pageSize,
    };
  }

  /**
   * GET motor-v3/verificacoes-pos-deploy/:id — detalhe com verdict_json
   * COMPLETO (raw com quebras preservadas, parseable, status, findings; healedNote
   * SOMENTE se existir no JSON — passthrough de compatibilidade futura, nunca
   * fabricado), auditoria do lote (deploy_batches + tarefas) e referências
   * best-effort (consoleSession/mission — hoje não persistidas, ver doc).
   *
   * Tolerâncias (sem derrubar a rota com 500):
   *  - verdict_json inválido (JSON malformado ou não-objeto) → verdict=null +
   *    verdictParseError=true (a UI exibe o badge 'não parseável');
   *  - shape de verificação manual {status:'MANUAL', manualVerificationRequired:true}
   *    (PostDeployVerifier) → exposto como persistido (verdict + manual=true),
   *    sem raw/parseable fabricados;
   *  - `tarefasCorretivas`: tarefas corretivas que o monitor criou para este
   *    lote — campo ADITIVO, sempre presente; verificações consistentes/
   *    inconclusivas/históricas recebem array vazio (nunca omitido com shape
   *    diferente).
   */
  async detalharVerificacaoPosDeploy(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException(`Parâmetro 'id' inválido: ${String(id)}.`);
    }
    const db = await this.dbDoMotor();
    const colunas = sql.raw(GerenteAgentesService.VERIFICACOES_COLUNAS_DETALHE);
    const from = sql.raw(GerenteAgentesService.VERIFICACOES_FROM);
    const [rows] = await db.execute(sql`SELECT ${colunas} FROM ${from} WHERE pv.id = ${id} LIMIT 1`);
    const row = (rows as unknown as Array<Record<string, unknown>>)[0];
    if (!row) throw new NotFoundException('Verificação pós-deploy não encontrada');

    const { verdict_json: verdictJsonRaw, ...auditoria } = row;

    // Parse tolerante: JSON inválido não derruba a rota (flag explícita).
    // Shape MANUAL (verificação manual do PostDeployVerifier) é tolerado sem
    // raw/parseable — exposto como persistido, sem fabricar campos.
    let verdict: Record<string, unknown> | null = null;
    let verdictParseError = false;
    if (verdictJsonRaw !== null && verdictJsonRaw !== undefined) {
      try {
        const parsed = JSON.parse(String(verdictJsonRaw)) as unknown;
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          verdict = parsed as Record<string, unknown>;
        } else {
          verdictParseError = true;
        }
      } catch {
        verdictParseError = true;
      }
    }
    const manual = this.ehVerificacaoManual(verdict);

    // consoleSession/mission: best-effort. Hoje NÃO são persistidos (a
    // referência à sessão do monitor 'analysis-monitor-<model>-<taskId>-b<executionId>'
    // contém timestamp não gravado em dado persistido; motor_agent_sessions é keyed
    // por subtarefa). Se um futuro gravador incluir a referência no verdict_json,
    // este passthrough a expõe automaticamente — sem schema novo.
    const consoleSession =
      verdict !== null && typeof verdict['consoleSession'] === 'string' ? verdict['consoleSession'] : null;
    const mission =
      verdict !== null && typeof verdict['mission'] === 'string' ? verdict['mission'] : null;

    const tarefasPorLote = await this.tarefasPorBatchIds(
      db,
      [String(row.batch_id ?? '')].filter(Boolean),
    );

    // Motivo estruturado (task-p2-1380, subtarefa 1): campo ADITIVO, apenas
    // para status failed/inconclusive, derivado de fontes PERSISTIDAS com
    // prioridade determinística evento → verdict_json → operation log.
    // Nenhuma fonte ⇒ null (fallback explícito na UI; nunca fabrica motivo).
    const motivo = await this.motivoVerificacaoPosDeploy(db, {
      status: String(row.status ?? ''),
      batchId: String(row.batch_id ?? ''),
      verdict,
      verdictParseError,
      manual,
    });

    return {
      ...auditoria,
      verdict,
      verdictParseError,
      manual,
      tarefas: tarefasPorLote[String(row.batch_id ?? '')] ?? [],
      tarefasCorretivas: await this.tarefasCorretivasDoBatch(db, String(row.batch_id ?? '')),
      // Consistência propagada (subtarefa 3): campo ADITIVO; o veredito
      // persistido (status/verdict_json) permanece INCONGRUENTE como histórico.
      consistenciaPropagada: await this.consistenciaPropagadaDoBatch(db, String(row.batch_id ?? '')),
      consoleSession,
      mission,
      motivo,
    };
  }

  /**
   * Motivo estruturado da verificação pós-deploy (failed/inconclusive).
   *
   * Fontes persistidas, em ordem de prioridade:
   *  1. `tarefa_eventos` do lote (`tarefa_external_id = 'batch:<batchId>'`) —
   *     eventos gravados por `PostDeployVerifier.safeRecord`;
   *  2. o próprio `verdict_json` (já parseado pelo chamador);
   *  3. última linha `phase='failed'` de `motor_operation_log` vinculada ao
   *     lote (o logger NÃO grava batch_id — a vinculação usa `tarefa_id` =
   *     batch_id ou o external_id de uma tarefa do lote, ambos indexados; o
   *     filtro `reason_code LIKE 'postdeploy%'` restringe à família pós-deploy).
   *
   * Somente SELECT; para status fora de failed/inconclusive nem consulta.
   */
  private async motivoVerificacaoPosDeploy(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoMotor']>>,
    entrada: {
      status: string;
      batchId: string;
      verdict: Record<string, unknown> | null;
      verdictParseError: boolean;
      manual: boolean;
    },
  ): Promise<MotivoVerificacaoPosDeploy | null> {
    if (entrada.status !== 'failed' && entrada.status !== 'inconclusive' && entrada.status !== 'awaiting_human') return null;
    const batchId = entrada.batchId;
    let eventos: EventoPosDeploy[] = [];
    let operacaoLog: Record<string, unknown> | null = null;
    if (batchId) {
      const [linhasEventos] = await db.execute(sql`
        SELECT evento, payload, created_at
          FROM tarefa_eventos
         WHERE tarefa_external_id = ${`batch:${batchId}`}
           AND evento LIKE 'postdeploy%'
         ORDER BY id DESC
         LIMIT 20`);
      eventos = (linhasEventos as unknown as EventoPosDeploy[]) ?? [];
      const [linhasLog] = await db.execute(sql`
        SELECT ol.id, ol.reason_code, ol.result_json, ol.input_json, ol.created_at
          FROM motor_operation_log ol
         WHERE ol.phase = 'failed'
           AND ol.reason_code LIKE 'postdeploy%'
           AND (ol.tarefa_id = ${batchId}
                OR ol.tarefa_id IN (
                  SELECT t.external_id FROM tarefas t
                    JOIN deploy_requests dr ON dr.tarefa_id = t.id
                   WHERE dr.batch_id = ${batchId} AND t.external_id IS NOT NULL))
         ORDER BY ol.id DESC
         LIMIT 1`);
      const linhaLog = (linhasLog as unknown as Array<Record<string, unknown>>)[0];
      operacaoLog = linhaLog ?? null;
    }
    return derivarMotivoVerificacao({
      status: entrada.status,
      verdict: entrada.verdict,
      verdictParseError: entrada.verdictParseError,
      manual: entrada.manual,
      eventos,
      operacaoLog,
    });
  }

  /**
   * Tarefas corretivas criadas pelo monitor pós-deploy para o lote da
   * verificação (campo `tarefasCorretivas` do detalhe — tarefa de informação
   * das corretivas na tela de verificação pós-deploy).
   *
   * Associação por DADO PERSISTIDO (external_id canônico): a corretiva é
   * inserida em `tarefas` por PostDeployVerifier.createCorrectionTask com o
   * external_id de `buildCorrectionExternalId`
   * (`postdeploy-{hash8(batch_id)}-{taskId}-{sev}-{ms}`; hash8 = sha256 hex do
   * batch_id nos 8 primeiros chars). O service recalcula o hash localmente e
   * casa por prefixo `postdeploy-<hash8>-%`, restrito ao lote — tarefas de
   * outros batches têm hash8 diferente e nunca vazam.
   *
   * NÃO depende de tarefa_eventos/motor_operation_log: os eventos
   * 'postdeploy_correction_task_created' são gravados via safeRecord com chave
   * `batch:<batchId>`; o TaskEventRecorder resolve a linha de `tarefas` com um
   * INSERT...SELECT que, sem correspondência no evento, grava 0 linhas — ou
   * seja, não há como voltar do evento à tarefa. O external_id é hoje a ÚNICA
   * fonte confiável da associação.
   */
  private async tarefasCorretivasDoBatch(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoMotor']>>,
    batchId: string,
  ): Promise<Array<{ id: unknown; external_id: unknown; titulo: unknown }>> {
    if (!batchId) return [];
    // Paridade deliberada com buildCorrectionExternalId (motor-v3):
    // createHash('sha256').update(batchId).digest('hex').slice(0, 8).
    const hash8 = createHash('sha256').update(batchId).digest('hex').slice(0, 8);
    // hex sha256 é [0-9a-f] puro — sem curingas LIKE para escapar.
    const prefixo = `postdeploy-${hash8}-%`;
    // O padrão LIKE entra como PARÂMETRO VINCULADO via interpolação direta no
    // template sql`` (drizzle cria um Param por valor interpolado); a lista de
    // colunas segue o precedente da query complementar (~linha 1285) com
    // ${sql.raw(...)} — sem crases literais dentro do template (evita parse
    // error) e sem SQL montado por concatenação de string.
    const [rows] = await db.execute(
      // A constante VERIFICACOES_TAREFAS_COLUNAS contém SOMENTE a lista de
      // colunas — o `SELECT` precisa vir do template (ausência dele gerava SQL
      // malformado e erro 500 em GET verificacoes-pos-deploy/:id).
      sql`SELECT ${sql.raw(GerenteAgentesService.VERIFICACOES_TAREFAS_COLUNAS)} FROM tarefas t WHERE t.external_id LIKE ${prefixo} ORDER BY t.created_at DESC, t.id DESC`,
    );
    return rows as unknown as Array<{ id: unknown; external_id: unknown; titulo: unknown }>;
  }

  // ============================================================================
  // REFAZER VERIFICAÇÃO PÓS-DEPLOY (refazer-verificacao-posdeploy-1, subtarefa 2383)
  // Único caminho MUTÁVEL das verificações pós-deploy: POST
  // motor-v3/verificacoes-pos-deploy/:id/refazer. A API roda CommonJS e NÃO
  // importa motor-v3 (ESM) em runtime — os espelhos locais abaixo
  // (fila/prefixo/limites) têm paridade garantida por testes em
  // motor-v3/test/postdeploy-human-redo-refazer-mysql.test.ts.
  // ============================================================================

  /**
   * Espelho de `resolvePostDeployQueueName()` do PostDeployVerifier (motor-v3):
   * env `MOTOR_POSTDEPLOY_QUEUE` → default 'motor.postdeploy'. API e motor
   * compartilham o processo/container, logo o mesmo env resolve a mesma fila.
   */
  private static filaPostDeploy(): string {
    const value = process.env.MOTOR_POSTDEPLOY_QUEUE;
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'motor.postdeploy';
  }

  /**
   * Espelho de `truncateIdUtf8`/`boundedPostdeployId` do motor-v3
   * (utf8Truncate.ts — limites de colunas MySQL são em BYTES, lição
   * 2026-12-07): preserva INÍCIO (prefixo semântico, usado pelo predicate
   * HUMAN_REDO_SQL) e CAUDA (unicidade), cortando o meio sem partir sequência
   * UTF-8. máx 200 bytes = varchar(200) de motor_outbox.execution_id.
   */
  private static truncarIdUtf8(valor: string, maxBytes: number): string {
    if (Buffer.byteLength(valor, 'utf8') <= maxBytes) return valor;
    const buf = Buffer.from(valor, 'utf8');
    const headBudget = Math.floor(maxBytes * 0.6);
    const tailBudget = maxBytes - headBudget;
    const isContinuation = (i: number): boolean =>
      i >= 0 && i < buf.length && (buf.readUInt8(i) & 0xc0) === 0x80;
    let headEnd = headBudget;
    while (headEnd > 0 && isContinuation(headEnd)) headEnd -= 1;
    let tailStart = buf.length - tailBudget;
    while (tailStart < buf.length && isContinuation(tailStart)) tailStart += 1;
    return `${buf.subarray(0, headEnd).toString('utf8')}${buf.subarray(tailStart).toString('utf8')}`;
  }

  /**
   * POST motor-v3/verificacoes-pos-deploy/:id/refazer — refazer humano de uma
   * verificação pós-deploy 'failed' OU 'inconclusive' (tela Verificações
   * pós-deploy: botão "refazer" nas linhas em falha ou inconclusivas —
   * ampliação a 'inconclusive' na task-p2-1362). Na MESMA transação (atomicidade
   * fato+evento, padrão criarTarefa):
   *
   *  1. tranca a linha (SELECT ... FOR UPDATE) — clique duplo concorrente: o
   *     segundo vê 'pending' e recebe 409, nenhum estado é escrito duas vezes;
   *  2. 404 se o id não existe; 409 se status não é 'failed' nem 'inconclusive'
   *     (sem alterar nada);
   *  3. failed/inconclusive→pending PRESERVANDO retry_count e verdict_json (retry_count é
   *     histórico — zerar enganaria o gate de exaustão; veredito antigo vive
   *     como trilha de auditoria e é sobrescrito pelo novo no persist final).
   *     Nenhum ENUM/coluna nova: nenhuma migration (decisão da subtarefa);
   *  4. publica a mensagem de retry no outbox COM destino explícito na fila
   *     dedicada (`motor.postdeploy`) — INSERT byte-idêntico ao canônico
   *     `insertOutboxMessage` do motor-v3 (ON DUPLICATE KEY message_id=
   *     message_id; timestamp NOW(); correlation_id = messageId), tipo
   *     'DEPLOY_BATCH_SUCCEEDED', payload {batchId, retry:true}, taskId canônico
   *     nunca vazio (mesma forma do SCAN_TASK_ID_SUBSQL: tarefa primária do
   *     lote via deploy_requests ORDER BY dr.id, fallback batchId — taskId
   *     vazio morre no QueueConsumer como 'invalid-message' → DLQ) e
   *     execution_id determinístico `postdeploy-refazer-<batchId>-<retryCount>`
   *     bounded ≤200 bytes (prefixo lido pelo predicate HUMAN_REDO_SQL);
   *  5. registra a ação humana em motor_operation_log (fase 'action',
   *     reason_code 'postdeploy_manual_refazer', ator + evidência da transição).
   *
   * Concorrência/retomada: o consumidor claima via CAS pending→running
   * (claimRetryVerification) — duplicatas da fila e reemissão do scan não
   * duplicam execução; se o processo morrer após o enfileiramento, a linha do
   * outbox sobrevive (o OutboxPublisher do pós-deploy publica 'pending' no
   * boot) e resumePendingRetries alcana a linha pelo predicate HUMAN_REDO_SQL
   * em ≤ MOTOR_POSTDEPLOY_RESUME_INTERVAL_MS sem espera da janela stale.
   *
   * Roles (decisão registrada em docs/VERIFICACOES-POS-DEPLOY-UI.md): apenas
   * 'admin' e 'gerente' podem refazer; 'operador' permanece somente-leitura.
   */
  async refazerVerificacaoPosDeploy(
    id: number,
    ator: { id: string; nome: string },
  ): Promise<{
    id: number;
    batch_id: string;
    status: 'pending';
    retry_count: number;
    mensagem: { messageId: string; executionId: string; fila: string; taskId: string };
    refeita_em: string;
  }> {
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException(`Parâmetro 'id' inválido: ${String(id)}.`);
    }
    const db = await this.dbDoMotor();
    return await db.transaction(async (tx: any) => {
      // 1) Tranca a linha — a leitura pós-lock é o estado definitivo para a
      //    decisão 409 (cliques concorrente se serializam aqui).
      const selRaw: unknown = await tx.execute(sql`
        SELECT pv.id, pv.batch_id, pv.status, pv.retry_count
          FROM motor_postdeploy_verifications pv
         WHERE pv.id = ${id}
         LIMIT 1
         FOR UPDATE
      `);
      // Normaliza o resultado bruto de execute(): mysql2/driver devolve a matriz inteira
      // (primeiro elemento = linhas); alguns mocks/devolvem só as linhas. Cobrir os dois
      // evita que um array vazio colapse em `undefined` silenciosamente (incidente 404).
      const selBruto = selRaw as unknown;
      let selLinhas: Record<string, unknown>[] = [];
      if (Array.isArray(selBruto)) {
        if (Array.isArray((selBruto as unknown[])[0])) {
          selLinhas = ((selBruto as unknown[][])[0] ?? []) as Record<string, unknown>[];
        } else {
          selLinhas = (selBruto as Record<string, unknown>[]).filter(
            (l): l is Record<string, unknown> => !!l && typeof l === 'object',
          );
        }
      }
      const row = selLinhas[0];
      if (!row) throw new NotFoundException('Verificação pós-deploy não encontrada');
      const statusAnterior = String(row.status ?? '');
      // task-p2-1362: 'inconclusive' passou a ser refazível junto com 'failed'
      // (botão "Refazer" também no inconclusivo). Veredito inconclusivo é por
      // definição não-terminativo — o refazer re-executa a verificação.
      // R5 (subtarefa 4 — migration 0151): 'awaiting_human' (limbo de parede
      // terminalizado) também é refazível — é exatamente o resgate HUMANO
      // consciente que o terminal previa (mudança de evidência; o marcador do
      // refazer no outbox exclui a linha do limbo automático enquanto pendente).
      if (statusAnterior !== 'failed' && statusAnterior !== 'inconclusive' && statusAnterior !== 'awaiting_human') {
        throw new ConflictException(
          `Só é possível refazer verificação com status 'failed', 'inconclusive' ou 'awaiting_human' (estado atual: '${statusAnterior}').`,
        );
      }
      const batchId = String(row.batch_id ?? '');
      if (!batchId) {
        throw new ConflictException('Verificação sem batch_id — não é possível re-enfileirar.');
      }
      const retryCount = Number(row.retry_count ?? 0);

      // 2) taskId canônico (mesma forma do SCAN_TASK_ID_SUBSQL do verifier);
      //    varchar(100) em motor_outbox.task_id — bounded em bytes.
      const [taskRows] = await tx.execute(sql`
        SELECT COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)) AS task_id
          FROM deploy_requests dr
          JOIN tarefas t ON t.id = dr.tarefa_id
         WHERE dr.batch_id = ${batchId}
         ORDER BY dr.id
         LIMIT 1
      `);
      const tarefaRow = (taskRows as unknown as Array<Record<string, unknown>>)[0];
      const taskRaw =
        String(tarefaRow?.task_id ?? '').trim() !== ''
          ? String(tarefaRow!.task_id).trim()
          : batchId;
      const taskId = GerenteAgentesService.truncarIdUtf8(taskRaw, 100);

      // 3) failed/inconclusive/awaiting_human→pending com guarda de estado no
      //    WHERE (defesa em profundidade contra qualquer corrida fora da
      //    tranca) — retry_count e verdict_json intencionalmente NÃO citados no
      //    SET: são preservados.
      const [upd] = await tx.execute(sql`
        UPDATE motor_postdeploy_verifications
           SET status = 'pending', updated_at = NOW()
         WHERE id = ${id}
           AND status IN ('failed', 'inconclusive', 'awaiting_human')
      `);
      const affected = Number(
        (upd as unknown as { affectedRows?: number } | undefined)?.affectedRows ?? 0,
      );
      if (affected !== 1) {
        throw new ConflictException(
          "Verificação já foi retomada por outra requisição — nenhum registro alterado.",
        );
      }

      // 4) Mensagem canônica de retry na fila dedicada (espelho byte-a-byte do
      //    INSERT de motor-v3/src/queue/outboxInsert.ts, com destination_queue
      //    explícito — sem ele a linha nasceria em 'motor.commands' e o
      //    consumidor do pós-deploy nunca a veria).
      const messageId = randomUUID();
      const executionId = GerenteAgentesService.truncarIdUtf8(
        `postdeploy-refazer-${batchId}-${retryCount}`,
        200,
      );
      const fila = GerenteAgentesService.filaPostDeploy();
      await tx.execute(sql`
        INSERT INTO motor_outbox
          (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp,
           correlation_id, causation_id, status, attempt)
        VALUES
          (${messageId}, 'DEPLOY_BATCH_SUCCEEDED', ${fila}, ${taskId}, ${executionId},
           ${JSON.stringify({ batchId, retry: true })}, NOW(),
           ${messageId}, NULL, 'pending', 0)
        ON DUPLICATE KEY UPDATE message_id = message_id
      `);

      // 5) Auditoria da ação humana (motor_operation_log — mesmos contratos de
      //    enum da migration 0054: phase 'action', outcome 'executed').
      await tx.execute(sql`
        INSERT INTO motor_operation_log
          (operation_id, sequence, phase, outcome, message_id, message_type, correlation_id,
           causation_id, tarefa_id, reason_code, input_json, result_json, created_at)
        VALUES
          (${randomUUID()}, 1, 'action', 'executed', ${messageId}, 'DEPLOY_BATCH_SUCCEEDED',
           ${messageId}, NULL, ${taskId}, 'postdeploy_manual_refazer',
           ${JSON.stringify({ verificationId: id, batchId, ator, acao: 'refazer' })},
           ${JSON.stringify({ statusAnterior, statusNovo: 'pending', retryCountPreservado: retryCount, fila })},
           NOW())
      `);

      return {
        id: Number(row.id),
        batch_id: batchId,
        status: 'pending' as const,
        retry_count: retryCount,
        mensagem: { messageId, executionId, fila, taskId },
        refeita_em: new Date().toISOString(),
      };
    });
  }

  private async catalogEntry(chave: string) {
    const entry = AGENT_PROMPT_CATALOG.find((item) => item.key === chave);
    if (!entry) throw new BadRequestException(`Prompt desconhecido: ${chave}`);
    return entry;
  }

  /** Sincroniza metadados canônicos sem sobrescrever textos editados. */
  private async sincronizarCatalogoPrompts() {
    const db = await this.dbDoMotor();
    const activeContracts = new Map<string, number>();
    for (const entry of OUTPUT_CONTRACT_CATALOG) {
      let [contract] = await db.select().from(promptsContratos).where(eq(promptsContratos.chave, entry.key)).limit(1);
      if (!contract) {
        const inserted = await db.insert(promptsContratos).values({ chave: entry.key, titulo: entry.title, descricao: entry.description, status: 'draft' });
        [contract] = await db.select().from(promptsContratos).where(eq(promptsContratos.id, Number(inserted[0].insertId))).limit(1);
      }
      if (!contract) continue;
      let activeVersionId = contract.versaoAtivaId;
      if (!activeVersionId) {
        const existingVersion = await db.select().from(promptsContratosVersoes).where(eq(promptsContratosVersoes.contratoId, contract.id)).orderBy(desc(promptsContratosVersoes.versao)).limit(1);
        if (existingVersion[0]) activeVersionId = existingVersion[0].id;
        else {
          const insertedVersion = await db.insert(promptsContratosVersoes).values({ contratoId: contract.id, versao: 1, schemaJson: entry.schema, exemploJson: entry.example, instrucoes: entry.instructions, motivo: 'Versão inicial do catálogo embarcado', autor: 'sistema' });
          activeVersionId = Number(insertedVersion[0].insertId);
        }
        await db.update(promptsContratos).set({ versaoAtivaId: activeVersionId, status: 'active' }).where(eq(promptsContratos.id, contract.id));
      }
      activeContracts.set(entry.key, Number(activeVersionId));
    }
    for (const entry of AGENT_PROMPT_CATALOG) {
      const existing = await db.select().from(promptsAgentes).where(eq(promptsAgentes.chave, entry.key)).limit(1);
      if (existing.length === 0) {
        const inserted = await db.insert(promptsAgentes).values({
          chave: entry.key,
          tipoAgente: entry.agentType,
          situacao: entry.situation,
          titulo: entry.key,
          descricao: `Compositor embarcado: ${entry.source}`,
          status: 'draft',
          conteudo: entry.prompt,
          origem: entry.source,
          marcadores: entry.markers,
          ativo: true,
        });
        if (entry.prompt.trim()) {
          const versionInsert = await db.insert(promptsVersoes).values({
            promptId: Number(inserted[0].insertId), versao: 1, texto: entry.prompt,
            contratoVersaoId: entry.contractKey ? activeContracts.get(entry.contractKey) : null,
            motivo: 'Versão inicial do catálogo embarcado', autor: 'sistema',
            validacao: validatePromptTemplate(entry.prompt, [...entry.markers, ...(entry.contractKey ? ['**CONTRATOSAIDA**'] : [])], entry.contractKey ? ['**CONTRATOSAIDA**'] : []),
          });
          await db.update(promptsAgentes).set({ versaoAtivaId: Number(versionInsert[0].insertId), status: 'active' }).where(eq(promptsAgentes.id, Number(inserted[0].insertId)));
        }
        continue;
      }

      // Detecção de mudança do texto do catálogo: comparar SOMENTE contra o
      // conteúdo de catálogo registrado (`prompts_agentes.conteudo`) — nunca
      // contra edições manuais de outras versões. Quando difere, grava nova
      // versão em prompts_versoes (com validação) e a ativa; se a validação
      // falha, preserva a versão ativa anterior (sem sobrescrever).
      const prompt = existing[0];
      if (prompt && entry.prompt.trim() && prompt.conteudo !== entry.prompt) {
        const validation = validatePromptTemplate(
          entry.prompt,
          [...entry.markers, ...(entry.contractKey ? ['**CONTRATOSAIDA**'] : [])],
          entry.contractKey ? ['**CONTRATOSAIDA**'] : [],
        );
        if (validation.ok) {
          // Busca a última versão (orderBy desc → primeira linha = maior versao)
          const allVersoes = await db.select().from(promptsVersoes).where(eq(promptsVersoes.promptId, prompt.id)).orderBy(desc(promptsVersoes.versao));
          const versao = (allVersoes[0]?.versao ?? 0) + 1;
          const versionInsert = await db.insert(promptsVersoes).values({
            promptId: prompt.id,
            versao,
            texto: entry.prompt,
            contratoVersaoId: entry.contractKey ? activeContracts.get(entry.contractKey) : null,
            motivo: 'Atualização do catálogo embarcado (texto do prompt divergiu)',
            autor: 'sistema',
            validacao: validation,
          });
          await db
            .update(promptsAgentes)
            .set({ conteudo: entry.prompt, versaoAtivaId: Number(versionInsert[0].insertId), status: 'active', updatedAt: new Date() })
            .where(eq(promptsAgentes.id, prompt.id));
        }
      }
      for (const marker of entry.markers) {
        const found = await db.select().from(promptsMascaras).where(eq(promptsMascaras.nome, marker)).limit(1);
        if (found.length === 0) {
          await db.insert(promptsMascaras).values({
            nome: marker,
            descricao: `Valor dinâmico utilizado por ${entry.key}`,
            origem: entry.source,
            obrigatoria: false,
          });
        }
      }
      if (entry.contractKey) {
        const contractMarker = '**CONTRATOSAIDA**';
        const found = await db.select().from(promptsMascaras).where(eq(promptsMascaras.nome, contractMarker)).limit(1);
        if (found.length === 0) await db.insert(promptsMascaras).values({ nome: contractMarker, descricao: 'Instruções da versão do contrato vinculada ao prompt', origem: 'Motor: contrato de saída versionado', obrigatoria: true });
      }
    }
  }

  async listarPrompts() {
    await this.sincronizarCatalogoPrompts();
    const db = await this.dbDoMotor();
    const prompts = await db.select().from(promptsAgentes).orderBy(promptsAgentes.tipoAgente, promptsAgentes.situacao);
    const masks = await db.select().from(promptsMascaras).where(eq(promptsMascaras.ativa, true)).orderBy(promptsMascaras.nome);
    const versions = await db.select().from(promptsVersoes).orderBy(desc(promptsVersoes.createdAt));
    const contracts = await db.select().from(promptsContratos).orderBy(promptsContratos.chave);
    const contractVersions = await db.select().from(promptsContratosVersoes).orderBy(desc(promptsContratosVersoes.createdAt));
    return {
      prompts: prompts.map((prompt) => {
        // Lookup tolerante (defeito confirmado pela verificação 1347): um único
        // registro em `prompts_agentes` fora do catálogo não pode derrubar o
        // GET inteiro. Chave desconhecida volta marcada com `foraDoCatalogo`
        // e sem marcadores; salvar rascunho/publicar versão continuam rígidos
        // (catalogEntry → BadRequestException 'Prompt desconhecido').
        const entry = AGENT_PROMPT_CATALOG.find((item) => item.key === prompt.chave);
        return {
          ...prompt,
          foraDoCatalogo: entry === undefined,
          allowedMarkers: entry
            ? [...entry.markers, ...(entry.contractKey ? ['**CONTRATOSAIDA**'] : [])]
            : [],
          versions: versions.filter((version) => version.promptId === prompt.id),
        };
      }),
      masks,
      contracts: contracts.map((contract) => ({ ...contract, versions: contractVersions.filter((version) => version.contratoId === contract.id) })),
    };
  }

  /** Resolve o prompt ativo do atendimento HelpDesk no catálogo persistido. */
  async resolverPromptAtendimentoHelpDesk(): Promise<string | null> {
    await this.sincronizarCatalogoPrompts();
    const db = await this.dbDoMotor();
    const [row] = await db
      .select({ texto: promptsVersoes.texto })
      .from(promptsAgentes)
      .innerJoin(promptsVersoes, eq(promptsVersoes.id, promptsAgentes.versaoAtivaId))
      .where(and(
        eq(promptsAgentes.chave, 'biblioteca-global.helpdesk_atendimento'),
        eq(promptsAgentes.status, 'active'),
      ))
      .limit(1);
    return row?.texto?.trim() || null;
  }

  async salvarRascunhoPrompt(id: number, texto: string, motivo: string | undefined, autor: string | undefined, contratoVersaoId?: number) {
    const db = await this.dbDoMotor();
    const [prompt] = await db.select().from(promptsAgentes).where(eq(promptsAgentes.id, id)).limit(1);
    if (!prompt) throw new NotFoundException('Prompt não encontrado');
    const entry = await this.catalogEntry(prompt.chave);
    const allowed = [...entry.markers, ...(entry.contractKey ? ['**CONTRATOSAIDA**'] : [])];
    const validation = validatePromptTemplate(texto, allowed, entry.contractKey ? ['**CONTRATOSAIDA**'] : []);
    if (!validation.ok) throw new BadRequestException({ message: 'Máscaras inválidas', validation });
    const previous = await db.select().from(promptsVersoes).where(eq(promptsVersoes.promptId, id)).orderBy(desc(promptsVersoes.versao)).limit(1);
    const versao = (previous[0]?.versao ?? 0) + 1;
    const result = await db.insert(promptsVersoes).values({ promptId: id, versao, texto, motivo, autor, contratoVersaoId: contratoVersaoId ?? null, validacao: validation });
    await db.update(promptsAgentes).set({ status: prompt.versaoAtivaId ? 'active' : 'draft' }).where(eq(promptsAgentes.id, id));
    return { id: Number(result[0].insertId), versao, validation };
  }

  async publicarVersaoPrompt(promptId: number, versionId: number) {
    const db = await this.dbDoMotor();
    const [version] = await db.select().from(promptsVersoes).where(and(eq(promptsVersoes.id, versionId), eq(promptsVersoes.promptId, promptId))).limit(1);
    if (!version) throw new NotFoundException('Versão não encontrada para este prompt');
    const [prompt] = await db.select().from(promptsAgentes).where(eq(promptsAgentes.id, promptId)).limit(1);
    if (!prompt) throw new NotFoundException('Prompt não encontrado');
    const entry = await this.catalogEntry(prompt.chave);
    const validation = validatePromptTemplate(version.texto, [...entry.markers, ...(entry.contractKey ? ['**CONTRATOSAIDA**'] : [])], entry.contractKey ? ['**CONTRATOSAIDA**'] : []);
    if (entry.contractKey && !version.contratoVersaoId) throw new BadRequestException('Selecione uma versão de contrato para publicar este prompt');
    if (!validation.ok) throw new BadRequestException({ message: 'Versão inválida', validation });
    await db.update(promptsAgentes).set({ versaoAtivaId: versionId, status: 'active' }).where(eq(promptsAgentes.id, promptId));
    return { ok: true, promptId, versionId };
  }

  async salvarRascunhoContrato(id: number, schemaJson: unknown, exemploJson: unknown, instrucoes: string, motivo: string | undefined, autor: string | undefined) {
    const db = await this.dbDoMotor();
    const [contract] = await db.select().from(promptsContratos).where(eq(promptsContratos.id, id)).limit(1);
    if (!contract) throw new NotFoundException('Contrato não encontrado');
    if (!schemaJson || typeof schemaJson !== 'object' || !instrucoes.trim()) throw new BadRequestException('Schema JSON e instruções são obrigatórios');
    const previous = await db.select().from(promptsContratosVersoes).where(eq(promptsContratosVersoes.contratoId, id)).orderBy(desc(promptsContratosVersoes.versao)).limit(1);
    const versao = (previous[0]?.versao ?? 0) + 1;
    const result = await db.insert(promptsContratosVersoes).values({ contratoId: id, versao, schemaJson, exemploJson, instrucoes, motivo, autor });
    return { id: Number(result[0].insertId), versao };
  }

  async publicarVersaoContrato(contratoId: number, versionId: number) {
    const db = await this.dbDoMotor();
    const [version] = await db.select().from(promptsContratosVersoes).where(and(eq(promptsContratosVersoes.id, versionId), eq(promptsContratosVersoes.contratoId, contratoId))).limit(1);
    if (!version) throw new NotFoundException('Versão não encontrada para este contrato');
    await db.update(promptsContratos).set({ versaoAtivaId: versionId, status: 'active' }).where(eq(promptsContratos.id, contratoId));
    return { ok: true, contratoId, versionId };
  }

  async preverPrompt(id: number, texto: string, values: Record<string, unknown>, contratoVersaoId?: number) {
    const db = await this.dbDoMotor();
    const [prompt] = await db.select().from(promptsAgentes).where(eq(promptsAgentes.id, id)).limit(1);
    if (!prompt) throw new NotFoundException('Prompt não encontrado');
    const entry = await this.catalogEntry(prompt.chave);
    const validation = validatePromptTemplate(texto, [...entry.markers, ...(entry.contractKey ? ['**CONTRATOSAIDA**'] : [])], entry.contractKey ? ['**CONTRATOSAIDA**'] : []);
    if (!validation.ok) return { validation, rendered: null };
    let contractInstructions = '';
    if (contratoVersaoId) {
      const [contractVersion] = await db.select().from(promptsContratosVersoes).where(eq(promptsContratosVersoes.id, contratoVersaoId)).limit(1);
      contractInstructions = contractVersion?.instrucoes ?? '';
    }
    const completeValues = Object.fromEntries(entry.markers.map((marker) => [marker, values[marker] ?? `<${marker.slice(2, -2)}>`]));
    const tableRendered = renderPromptTemplate(texto, { ...completeValues, '**CONTRATOSAIDA**': contractInstructions });
    const renderedWithContract = contractInstructions && !texto.includes('**CONTRATOSAIDA**')
      ? `${tableRendered}\n\nCONTRATO DE SAÍDA OBRIGATÓRIO:\n${contractInstructions}`
      : tableRendered;
    const workspace = String(completeValues['**WORKSPACE**'] ?? '<WORKSPACE>');
    const composition = entry.agentType === 'dev'
      ? composeDevelopmentPrompt(workspace, '<RAIZ_GIT_DO_WORKTREE>', renderedWithContract)
      : { finalText: renderedWithContract, parts: [{ source: 'table', label: 'Prompt publicado na tabela', text: renderedWithContract }] as PromptPart[] };
    if (contractInstructions) composition.parts.push({ source: 'contract', label: 'Contrato de saída vinculado', text: contractInstructions });
    return { validation, rendered: composition.finalText, parts: composition.parts, used: markersIn(texto) };
  }

  /**
   * Faz requisição HTTP para o motor de tarefas (GerenteAgentes).
   */
  private motorRequest(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    baseUrl?: string,
  ): Promise<{ ok: boolean; status: number; body: string }> {
    // baseUrl explícito ignora o Host header de proxy.
    const base = baseUrl ?? this.motorHttpUrl;
    const url = new URL(`${base}${path}`);
    const isHttps = url.protocol === 'https:';
    const timeoutMs = parseInt(
      this.configService.get<string>('MOTOR_REQUEST_TIMEOUT_MS') || '180000',
      10,
    );
    const options: RequestOptions = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + (url.search || ''),
      method,
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      timeout: timeoutMs,
    };
    return new Promise((resolve, reject) => {
      const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          resolve({ ok: status >= 200 && status < 300, status, body: data });
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => reject(new BadRequestException(`Motor request failed: ${e.message}`)));
      if (body) {
        req.write(JSON.stringify(body));
      }
      req.end();
    });
  }

  // ============================================================================
  // AÇÕES DE TAREFA
  // ============================================================================

  async criarTarefa(
    projeto: ProjetoResumo,
    input: {
      managedProjectId?: number;
      titulo?: string;
      descricao?: string | null;
      tipo?: 'desenvolvimento' | 'automacao' | 'verificacao';
      status?: string;
      dependsOnTaskId?: number | null;
      dependsOnTaskIds?: number[];
      autoStart?: boolean;
      /** Funcionalidade (bloco de deploy) opcional; NULL se ausente. */
      funcionalidadeId?: number | null;
      ator?: string;
      /** Banco operacional quando a chamada vem de um tenant externo (HelpDesk). */
      databaseProjectId?: number;
      /**
       * external_id customizado para idempotência do ingest por token de
       * serviço (task-p2-1267). Quando informado: repetição devolve a tarefa
       * existente com `created: false` (sem novo INSERT nem triggers); ausência
       * preserva a auto-geração `task-p<managedProjectId>-<id>`.
       */
      externalId?: string;
      /**
       * Modo urgente (task-p16, 2026-12-12): a tarefa pula a análise com
       * subtarefas e executa direto na branch base, segurando a trava única
       * de deploy durante toda a execução. Apenas UMA urgente por projeto
       * gerenciado, com a vaga RETIDA até o DEPLOY (task-p2-1278/2158):
       * 'completed' (verified) sem deploy bem-sucedido ainda OCUPA a vaga —
       * ela libera somente quando a urgente é deployada (deploy_request
       * 'succeeded') ou quando ela é cancelada/falha.
       */
      urgente?: boolean;
    },
  ) {
    // O token seleciona o banco/tenant. A FK abaixo seleciona um projeto
    // administrado dentro desse tenant; os IDs pertencem a namespaces distintos.
    const db = await this.factory.obter({ id: input.databaseProjectId ?? projeto.id });
    const managedProjectId = Number(input.managedProjectId);
    if (!Number.isSafeInteger(managedProjectId) || managedProjectId <= 0) {
      this.exigirEntradaValida(
        'managedProjectId inválido: informe o id de projetos_captados',
      );
    }
    const titulo = input.titulo?.trim() ?? '';
    if (!titulo) this.exigirEntradaValida('Título da tarefa é obrigatório');

    // Trava de urgência única (task-p16; vaga retida até o deploy na
    // task-p2-1278/2158): urgente demais é só mais um jeito de furar fila. A
    // serialização dura é o motor_deploy_lock (dono `urgente-<external_id>`)
    // durante a execução; a checagem da vaga é TRANSACIONAL (abaixo, no mesmo
    // tx do INSERT, sob lock `FOR UPDATE` da linha do projeto gerenciado),
    // então dois creates concorrentes nunca furam a slot. Uma urgente ocupa a
    // vaga enquanto não-terminal OU enquanto 'completed' aguardando deploy —
    // o slot libera apenas com deploy succeeded ('deployed') ou com
    // cancelamento/falha da urgente.
    if (input.urgente === true) {
      // Deploy de urgência passa pelo DeployConsumer, que só aceita tarefas
      // `tipo='desenvolvimento'` (getEligibleTask). Recusar na entrada é mais
      // honesto do que entregar uma urgente que verified e nunca deploya.
      if (input.tipo !== undefined && input.tipo !== null && input.tipo !== 'desenvolvimento') {
        this.exigirEntradaValida(
          'Tarefa urgente exige tipo "desenvolvimento" — o deploy de urgência só é elegível para tarefas de desenvolvimento.',
        );
      }
    }

    // Idempotência do ingest (task-p2-1267): rotas autenticadas nunca passam
    // por aqui (não enviam externalId). A consulta prévia ao INSERT garante que
    // repetição do mesmo external_id devolva a tarefa existente — sem duplicar
    // e sem re-disparar gatilhos — mesmo que o projeto gerenciado tenha
    // mudado de estado desde a criação original.
    const externalIdInformado =
      input.externalId != null ? String(input.externalId).trim() : '';
    if (input.externalId != null && !externalIdInformado) {
      this.exigirEntradaValida('external_id informado está vazio');
    }
    if (externalIdInformado.length > 64) {
      this.exigirEntradaValida('external_id deve ter no máximo 64 caracteres');
    }
    if (externalIdInformado) {
      const existente = await this.localizarTarefaPorExternalId(db, externalIdInformado);
      if (existente) return existente;
    }

    const [managedProject] = await db
      .select({
        id: projetosCaptados.id,
        slug: projetosCaptados.slug,
        ativo: projetosCaptados.ativo,
        agenteId: projetosCaptados.agenteId,
      })
      .from(projetosCaptados)
      .where(eq(projetosCaptados.id, managedProjectId))
      .limit(1);
    if (!managedProject) {
      this.exigirEntradaValida(
        `managedProjectId=${managedProjectId} não encontrado em projetos_captados`,
      );
    }
    if (!managedProject.ativo) {
      this.exigirEntradaValida(
        `Projeto gerenciado "${managedProject.slug}" está inativo`,
      );
    }
    if (!managedProject.agenteId) {
      this.exigirEntradaValida(
        `Projeto gerenciado "${managedProject.slug}" não tem agente vinculado`,
      );
    }

    if (input.status != null && input.status !== 'planned' && input.status !== 'draft') {
      this.exigirEntradaValida('Status inicial deve ser planned ou draft');
    }

    // Funcionalidade opcional: quando informada, valida a existência (espelhando
    // vincularTarefa) e pertencimento ao MESMO projeto gerenciado antes de abrir
    // a transação — nenhum INSERT acontece se a validação falhar.
    let funcionalidadeIdParaInserir: number | null = null;
    if (input.funcionalidadeId != null) {
      const funcionalidadeId = Number(input.funcionalidadeId);
      if (!Number.isSafeInteger(funcionalidadeId) || funcionalidadeId <= 0) {
        this.exigirEntradaValida('funcionalidadeId inválido');
      }
      const [funcionalidade] = await db
        .select()
        .from(funcionalidades)
        .where(eq(funcionalidades.id, funcionalidadeId))
        .limit(1);
      if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');
      if (funcionalidade.projectSlug !== managedProject.slug) {
        this.exigirEntradaValida(
          `Funcionalidade pertence ao projeto "${funcionalidade.projectSlug}", não a "${managedProject.slug}"`,
        );
      }
      funcionalidadeIdParaInserir = funcionalidadeId;
    }
    const dependencyIds = input.dependsOnTaskIds ??
      (input.dependsOnTaskId == null ? [] : [input.dependsOnTaskId]);
    this.validarListaDependencias(dependencyIds);
    const dependencies = dependencyIds.length === 0 ? [] : await db
      .select({ id: tarefas.id, projetoId: tarefas.projetoId })
      .from(tarefas)
      .where(inArray(tarefas.id, dependencyIds));
    if (dependencies.length !== dependencyIds.length || dependencies.some((d) => Number(d.projetoId) !== managedProjectId)) {
      this.exigirEntradaValida('Todas as tarefas de dependência devem existir no mesmo projeto gerenciado');
    }

    let realtimeEventId: string | undefined;
    const created = await db.transaction(async (tx: any) => {
      // Gate da vaga única de urgência (task-p2-1278/2158, item 6): checagem
      // atômica dentro do tx que fará o INSERT. O `FOR UPDATE` em
      // projetos_captados serializa criações de urgentes do MESMO projeto: o
      // segundo criador só lê o estado após o commit do primeiro. Ocupa a
      // vaga: urgente não-terminal (terminal_status IS NULL — análise ou
      // desenvolvimento em curso) OU urgente 'completed' SEM deploy_request
      // 'succeeded' (verified aguardando deploy — o furo de ~100min da janela
      // task-p2-1277). Demais terminal_status ('cancelled'/'failed'/'closed')
      // liberam a vaga por não casarem com o predicado.
      if (input.urgente === true) {
        await tx.execute(
          sql`SELECT id FROM projetos_captados WHERE id = ${managedProjectId} FOR UPDATE`,
        );
        const [urgenteAtiva] = await tx
          .select({ id: tarefas.id, externalId: tarefas.externalId, titulo: tarefas.titulo })
          .from(tarefas)
          .leftJoin(taskRuntimeFacts, eq(taskRuntimeFacts.tarefaId, tarefas.id))
          .where(
            and(
              eq(tarefas.projetoId, managedProjectId),
              eq(tarefas.urgente, true),
              sql`(${taskRuntimeFacts.terminalStatus} IS NULL
                   OR (${taskRuntimeFacts.terminalStatus} = 'completed'
                       AND NOT EXISTS (
                         SELECT 1 FROM deploy_requests dr
                          WHERE dr.tarefa_id = ${tarefas.id}
                            AND dr.status = 'succeeded')))`
            ),
          )
          .limit(1);
        if (urgenteAtiva) {
          throw new ConflictException(
            `Já existe uma tarefa urgente ocupando a vaga do projeto (id=${urgenteAtiva.id}, external_id=${urgenteAtiva.externalId}, "${urgenteAtiva.titulo.slice(0, 60)}"). ` +
              'A vaga libera apenas quando a urgente é deployada com sucesso ou quando ela é cancelada/falha.',
          );
        }
      }
      const result = await tx.insert(tarefas).values({
        projetoId: managedProjectId,
        titulo,
        descricao: input.descricao?.trim() || null,
        tipo: input.tipo ?? 'desenvolvimento',
        dependsOnTaskId: dependencyIds[0] ?? null,
        funcionalidadeId: funcionalidadeIdParaInserir,
        autoStart: input.autoStart ?? false,
        urgente: input.urgente === true,
        // Tarefas novas são criadas em PAUSA (paused_at definido).
        // O status derivado será 'planned', mas a tarefa não executa até ser retomada.
        pausedAt: new Date(),
      });
      const tarefaId = Number(result[0].insertId);
      if (dependencyIds.length > 0) {
        await tx.insert(tarefaDependencias).values(dependencyIds.map((dependeDeTarefaId) => ({ tarefaId, dependeDeTarefaId })));
      }
      // IDs numéricos mantêm o external_id dentro do limite de 64 caracteres e
      // deixam explícito que ambos pertencem ao namespace operacional.
      // Quando o ingest trouxe external_id próprio, ele prevalece (idempotência).
      const externalId =
        externalIdInformado || `task-p${managedProjectId}-${tarefaId}`;
      await tx
        .update(tarefas)
        .set({ externalId, updatedAt: new Date() })
        .where(eq(tarefas.id, tarefaId));

      const [tarefaCriada] = await tx
        .select()
        .from(tarefas)
        .where(eq(tarefas.id, tarefaId))
        .limit(1);
      if (!tarefaCriada) throw new BadRequestException('Falha ao criar tarefa');
      await this.registrarEvento(tx, tarefaCriada, 'created', input.ator ?? 'usuario', 'usuario', { tipo: tarefaCriada.tipo });

      // A tarefa nasce pausada, mas o Motor precisa conhecer sua existência.
      // A mensagem fica na mesma transação da tarefa: depois do commit, o
      // OutboxPublisher pode publicá-la mesmo que o RabbitMQ esteja indisponível.
      const messageId = randomUUID();
      await tx.insert(motorOutbox).values({
        messageId,
        type: 'TASK_CREATED',
        taskId: externalId,
        executionId: `exec-${externalId}-${messageId}`,
        payloadJson: {
          taskId: externalId,
          taskDatabaseId: tarefaId,
          managedProjectId,
          status: 'draft',
          paused: true,
        },
        timestamp: new Date(),
        correlationId: messageId,
        causationId: null,
        status: 'pending',
        attempt: 0,
      });
      realtimeEventId = randomUUID();
      await tx.insert(realtimeEventOutbox).values({
        eventId: realtimeEventId,
        taskId: tarefaId,
        sourceTaskId: externalId,
        // `projectId` roteia o WebSocket do tenant; o projeto gerenciado
        // continua explícito no payload como `managedProjectId`.
        projectId: Number(projeto.id),
        subtaskId: null,
        type: 'task.created',
        previousStatus: null,
        status: 'draft',
        payload: { title: tarefaCriada.titulo, descricao: tarefaCriada.descricao ?? null, status: 'draft', tipo: tarefaCriada.tipo, managedProjectId },
        perTaskSeq: 1,
        deliveryStatus: 'pending',
        attempts: 0,
      });
      return { ...tarefaCriada, dependsOnTaskIds: dependencyIds };
    }).catch(async (err: any) => {
      // Corrida no UNIQUE de tarefas.external_id (schema.ts:365): outra conexão
      // inseriu o mesmo external_id entre o pré-SELECT e o UPDATE dentro da
      // transação. A transação foi desfeita (nenhum evento publicado) — re-SELECT
      // e devolve a existente com created:false em vez de falhar/duplicar.
      if (externalIdInformado && this.isDuplicateEntryError(err)) {
        const existente = await this.localizarTarefaPorExternalId(db, externalIdInformado);
        if (existente) return existente;
      }
      throw err;
    });
    if (realtimeEventId && this.realtimeBoundary) await this.realtimeBoundary.despachar(db, Number(created.id), [realtimeEventId]);
    return created;
  }

  /**
   * Lookup de idempotência por external_id (task-p2-1267). Devolve a tarefa no
   * mesmo formato do retorno de criação, com `created: false` e as dependências
   * persistidas — somente leitura, nenhum evento/gatilho é disparado.
   */
  private async localizarTarefaPorExternalId(db: any, externalId: string) {
    const [row] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.externalId, externalId))
      .limit(1);
    if (!row) return null;
    const deps: Array<{ dependeDeTarefaId: number }> = await db
      .select({ dependeDeTarefaId: tarefaDependencias.dependeDeTarefaId })
      .from(tarefaDependencias)
      .where(eq(tarefaDependencias.tarefaId, Number(row.id)));
    return {
      ...row,
      dependsOnTaskIds: (deps ?? []).map((d) => Number(d.dependeDeTarefaId)),
      created: false,
    };
  }

  /**
   * task-p2-1267 subtarefa 3 — status somente-leitura para o ingest por token
   * de serviço (GET /api/gerenteagentes/motor/tarefas/:externalId).
   *
   * Resolve a tarefa por `tarefas.external_id` no banco operacional do
   * GerenteAgentes (mesmo tenant `dbDoMotor` da criação) e monta o status
   * calculado a partir de fatos: `task_runtime_facts.terminal_status` +
   * contagem de subtarefas agrupadas por status. Nenhum INSERT/UPDATE/
   * DELETE/transaction — a rota é de consulta pura.
   *
   * `null` quando o external_id não existe (a controller traduz em 404).
   */
  async obterStatusTarefaIngest(externalId: string): Promise<Record<string, unknown> | null> {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select({
        id: tarefas.id,
        externalId: tarefas.externalId,
        titulo: tarefas.titulo,
        tipo: tarefas.tipo,
        pausedAt: tarefas.pausedAt,
        createdAt: tarefas.createdAt,
      })
      .from(tarefas)
      .where(eq(tarefas.externalId, externalId))
      .limit(1);
    if (!tarefa) return null;

    const [fato] = await db
      .select({
        terminalStatus: taskRuntimeFacts.terminalStatus,
        terminalAt: taskRuntimeFacts.terminalAt,
        integrationConfirmedAt: taskRuntimeFacts.integrationConfirmedAt,
      })
      .from(taskRuntimeFacts)
      .where(eq(taskRuntimeFacts.tarefaId, Number(tarefa.id)))
      .limit(1);

    // Contagem de subtarefas por status — sempre SELECT (a suíte de testes
    // verifica que nenhum outro verbo chega aqui).
    const [linhasContagem] = await db.execute(sql`
      SELECT status, COUNT(*) AS total
        FROM subtarefas
       WHERE tarefa_id = ${Number(tarefa.id)}
       GROUP BY status
    `);
    const contagens = (linhasContagem ?? []) as unknown as Array<{
      status: string | null;
      total: number | string;
    }>;
    const subtarefasPorStatus: Record<string, number> = {};
    let totalSubtarefas = 0;
    for (const linha of contagens) {
      const status = String(linha.status ?? 'unknown');
      const total = Number(linha.total) || 0;
      subtarefasPorStatus[status] = (subtarefasPorStatus[status] ?? 0) + total;
      totalSubtarefas += total;
    }

    const terminalStatus = fato?.terminalStatus ?? null;
    return {
      id: Number(tarefa.id),
      externalId: tarefa.externalId,
      titulo: tarefa.titulo,
      tipo: tarefa.tipo,
      status: this.derivarStatusIngest({
        terminalStatus,
        pausedAt: tarefa.pausedAt,
        integrationConfirmedAt: fato?.integrationConfirmedAt ?? null,
        contagens: subtarefasPorStatus,
        totalSubtarefas,
      }),
      terminal_status: terminalStatus,
      terminal_at: fato?.terminalAt ?? null,
      integracao_confirmada: Boolean(fato?.integrationConfirmedAt),
      subtarefas_por_status: subtarefasPorStatus,
      total_subtarefas: totalSubtarefas,
      created_at: tarefa.createdAt,
    };
  }

  /**
   * Projeção simplificada de status para o ingest — NÃO replica o
   * DerivedTaskStatusResolver do motor (não considera bloqueios operacionais,
   * deploy_requests, interação humana nem monitor_fix). A fonte canônica de
   * status de negócio continua sendo o resolver/UI; aqui o consumidor
   * (IA via token) recebe uma leitura estável dos fatos disponíveis:
   *   1. terminal_status de task_runtime_facts vence (completed, closed,
   *      cancelled, failed, deployed…);
   *   2. tarefa pausada sem fato terminal → 'paused' (tarefas criadas pelo
   *      ingest nascem pausadas, exatamente como pela UI);
   *   3-5. há subtarefa failed → 'failed'; blocked → 'blocked';
   *      running/delivered/verifying → 'running';
   *   6. todas verified/superseded → 'completed' com integração confirmada,
   *      senão 'ready' (aguardando fatos de integração/terminal);
   *   7. há subtarefas pendentes → 'ready'; sem subtarefas → 'planned'.
   */
  private derivarStatusIngest(fatos: {
    terminalStatus: string | null;
    pausedAt: Date | string | null;
    integrationConfirmedAt: Date | string | null;
    contagens: Record<string, number>;
    totalSubtarefas: number;
  }): string {
    if (fatos.terminalStatus) return fatos.terminalStatus;
    if (fatos.pausedAt) return 'paused';
    const c = fatos.contagens;
    if ((c.failed ?? 0) > 0) return 'failed';
    if ((c.blocked ?? 0) > 0) return 'blocked';
    if ((c.running ?? 0) + (c.delivered ?? 0) + (c.verifying ?? 0) > 0) return 'running';
    if (fatos.totalSubtarefas > 0) {
      const aprovadas = (c.verified ?? 0) + (c.superseded ?? 0);
      if (aprovadas === fatos.totalSubtarefas) {
        return fatos.integrationConfirmedAt ? 'completed' : 'ready';
      }
      return 'ready';
    }
    return 'planned';
  }

  /** Colisão de UNIQUE no MySQL/Drizzle (ER_DUP_ENTRY / errno 1062). */
  private isDuplicateEntryError(err: any): boolean {
    return (
      err?.code === 'ER_DUP_ENTRY' ||
      err?.errno === 1062 ||
      err?.driverError?.code === 'ER_DUP_ENTRY' ||
      err?.cause?.code === 'ER_DUP_ENTRY'
    );
  }

  async atualizarStatusTarefa(_projeto: ProjetoResumo, _tarefaId: number, _status?: string) {
    throw new BadRequestException(
      'Status da tarefa é derivado dos fatos operacionais e não pode ser alterado diretamente.',
    );
  }

  /**
   * Lista tarefas com status calculado pelo motor (via fatos operacionais).
   * O status retornado não é o valor gravado em `tarefas.status`, mas sim o
   * status derivado de subtarefas, bloqueios, clarificação, etc.
   */
  async listarTarefasComStatusCalculado(
    projeto: ProjetoResumo,
    filtros?: { projetoId?: number; status?: string },
  ): Promise<Array<Record<string, unknown>>> {
    const statusFiltro = typeof filtros?.status === 'string' ? filtros.status.trim() : undefined;
    if (statusFiltro && !DERIVED_TASK_STATUS_SET.has(statusFiltro)) {
      throw new BadRequestException(
        `Status inválido: ${statusFiltro}. Valores aceitos: ${DERIVED_TASK_STATUS_VALUES.join(', ')}`,
      );
    }

    const db = await this.dbDoMotor();
    
    // Busca todas as tarefas (com filtros opcionais)
    const condicoes = [];
    if (filtros?.projetoId) {
      condicoes.push(eq(tarefas.projetoId, filtros.projetoId));
    }
    const onde = condicoes.length > 0 ? and(...condicoes) : undefined;
    
    const tarefasLista = await db
      .select()
      .from(tarefas)
      .where(onde)
      .orderBy(desc(tarefas.createdAt));

    // A lista do mapa precisa expor o mesmo contrato de dependências do CRUD:
    // vínculos novos em tarefaDependencias unidos ao campo legado singular.
    const idsTarefas = tarefasLista.map((tarefa) => Number(tarefa.id));
    const ligacoes = idsTarefas.length === 0
      ? []
      : await db
        .select({ tarefaId: tarefaDependencias.tarefaId, dependeDeTarefaId: tarefaDependencias.dependeDeTarefaId })
        .from(tarefaDependencias)
        .where(inArray(tarefaDependencias.tarefaId, idsTarefas));
    const dependenciasPorTarefa = new Map<number, number[]>();
    for (const ligacao of ligacoes) {
      const tarefaId = Number(ligacao.tarefaId);
      dependenciasPorTarefa.set(tarefaId, [
        ...(dependenciasPorTarefa.get(tarefaId) ?? []),
        Number(ligacao.dependeDeTarefaId),
      ]);
    }
    const anexarDependencias = (tarefa: typeof tarefasLista[number]) => {
      const legado = tarefa.dependsOnTaskId == null ? [] : [Number(tarefa.dependsOnTaskId)];
      const dependsOnTaskIds = [...new Set([
        ...(dependenciasPorTarefa.get(Number(tarefa.id)) ?? []),
        ...legado,
      ])];
      return { ...tarefa, dependsOnTaskIds, dependsOnTaskId: dependsOnTaskIds[0] ?? null };
    };

    // Projeto de origem (roteador-macro-executor, subtarefa 3): coluna
    // `origem_projeto_id` com fallback de slug via external_id
    // (macro-<slug>-<n> / setup-<slug>) para linhas históricas.
    const origemPorProjeto = await this.resolverOrigemProjetoPorIds(
      tarefasLista.map((tarefa) => ({
        projetoId: Number(tarefa.projetoId),
        origemProjetoId: tarefa.origemProjetoId,
        externalId: tarefa.externalId,
      })),
    );
    const origemPara = (tarefa: typeof tarefasLista[number]): OrigemProjetoResolvida =>
      origemPorProjeto.get(Number(tarefa.projetoId)) ?? {
        origemProjetoId: null,
        origemProjetoSlug: null,
        origemProjetoNome: null,
        origemDivergente: false,
      };
    
    // Métricas de contexto por tarefa (task-p2-1151, migration 0111): soma dos
    // chars de toolResults e maior preflight estimado das sessões DEV da tarefa.
    const metricasPorTarefa = await this.metricasContextoPorTarefa(idsTarefas);
    const contextoMetricsPara = (tarefaId: number) =>
      metricasPorTarefa.get(tarefaId) ?? { toolResultCharsTotal: null, estimatedPromptTokensMax: null };

    // task-p2-1450 caso 1420 (subtarefa 2): motivo "aguardando tarefa urgente"
    // lido da PROJEÇÃO DO MOTOR (by-status → urgentDrainWaits + capacityWaitQueue).
    // Uma única chamada por listagem (nada por tarefa); sem lock urgente vivo ou
    // com motor legado a projeção é vazia e cada tarefa recebe `null` —
    // level-triggered, o campo se limpa sozinho ao liberar o lock.
    const esperaUrgente = await this.projeccaoAguardandoUrgentePorTarefa();

    // Para cada tarefa, busca o status calculado pelo motor
    const tarefasComStatus = await Promise.all(
      tarefasLista.map(async (tarefa) => {
        const motorId = tarefa.externalId || String(tarefa.id);
        try {
          // Chama o endpoint do motor que retorna status calculado
          const resp = await this.motorRequest(
            'GET',
            `/api/motor/task/${encodeURIComponent(motorId)}`,
            null,
            this.motorHttpUrl,
          );
          if (resp.ok) {
            const motorTask = JSON.parse(resp.body) as { status?: string; subtasks?: unknown[]; recoveryEligibility?: unknown; capacityWait?: unknown; runningHonesty?: unknown };
            return {
              ...anexarDependencias(tarefa),
              // Os campos normalizados vêm DEPOIS do spread da linha crua para
              // que a coerção (bigint→number, ausente→neutro) vença o bruto.
              ...this.camposTarefaVisiveis(tarefa),
              ...origemPara(tarefa),
              status: motorTask.status || 'planned',
              subtaskCount: Array.isArray(motorTask.subtasks) ? motorTask.subtasks.length : 0,
              contextMetrics: contextoMetricsPara(Number(tarefa.id)),
              ...(motorTask.recoveryEligibility !== undefined ? { recoveryEligibility: motorTask.recoveryEligibility } : {}),
              ...(motorTask.capacityWait !== undefined ? { capacityWait: motorTask.capacityWait } : {}),
              // task-p2-1422 (subtarefa 2): honestidade da fila aditiva — quem deriva
              // `status` continua sendo o resolver do motor; aqui só se repassa a pior
              // classificação tri-estado das subtarefas running (ou null quando ausente).
              runningHonesty: motorTask.runningHonesty ?? null,
              awaitingUrgentTask: motivoAguardandoUrgenteParaTarefa(
                esperaUrgente,
                Number(tarefa.id),
                tarefa.externalId,
              ),
            };
          }
        } catch {
          // Se falhar, usa status padrão (fallback)
        }
        return { ...anexarDependencias(tarefa), ...this.camposTarefaVisiveis(tarefa), ...origemPara(tarefa), status: 'planned', subtaskCount: 0, contextMetrics: contextoMetricsPara(Number(tarefa.id)), recoveryEligibility: null, capacityWait: null, runningHonesty: null, awaitingUrgentTask: motivoAguardandoUrgenteParaTarefa(esperaUrgente, Number(tarefa.id), tarefa.externalId) };
      }),
    );
    
    if (statusFiltro) {
      return tarefasComStatus.filter((tarefa) => tarefa.status === statusFiltro);
    }

    return tarefasComStatus;
  }

  /**
   * Propriedades persistidas da tarefa que antes não eram exibidas em lugar
   * nenhum (pausada, auto-start, urgente, limites de rework/tempo e metadados)
   * normalizadas para o contrato camelCase consumido pelo mapa de agentes.
   *
   * `pausada` é DERIVADA de `paused_at != null` — fonte única do estado de
   * pausa (sem nova coluna/migration): `iniciarTarefa` limpa pausedAt e
   * `pausarTarefa` grava pausedAt; a listagem e o detalhe apenas expõem o
   * resultado. Aceita linha drizzle (camelCase) ou payload cru do motor
   * (`SELECT t.*`, snake_case). Campos ausentes viram valores neutros
   * (null/false) para manter os mocks dos testes existentes válidos.
   */
  private camposTarefaVisiveis(linha: Record<string, unknown>): {
    pausada: boolean;
    pausedAt: string | Date | null;
    autoStart: boolean;
    urgente: boolean;
    maxRework: number | null;
    hardTimeoutMs: number | null;
    externalId: string | null;
    funcionalidadeId: number | null;
    tipo: string | null;
    bootRetryCount: number | null;
    createdAt: Date | string | null;
    updatedAt: Date | string | null;
  } {
    const valor = (...chaves: string[]) => {
      for (const chave of chaves) {
        if (linha[chave] !== undefined && linha[chave] !== null) return linha[chave];
      }
      return null;
    };
    const numero = (v: unknown): number | null => {
      if (v == null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const pausedAt = valor('pausedAt', 'paused_at') as Date | string | null ?? null;
    return {
      pausada: pausedAt != null,
      pausedAt,
      autoStart: Boolean(valor('autoStart', 'auto_start')),
      urgente: Boolean(valor('urgente')),
      maxRework: numero(valor('maxRework', 'max_rework')),
      hardTimeoutMs: numero(valor('hardTimeoutMs', 'hard_timeout_ms')),
      externalId: (valor('externalId', 'external_id') as string | null) ?? null,
      funcionalidadeId: numero(valor('funcionalidadeId', 'funcionalidade_id')),
      tipo: (valor('tipo') as string | null) ?? null,
      bootRetryCount: numero(valor('bootRetryCount', 'boot_retry_count')) ?? 0,
      createdAt: (valor('createdAt', 'created_at') as Date | string | null) ?? null,
      updatedAt: (valor('updatedAt', 'updated_at') as Date | string | null) ?? null,
    };
  }

  /**
   * Projeto de origem de tarefas materializadas por plano macro/setup
   * (roteador-macro-executor-projeto-20261215, subtarefa 3; incidente
   * NicaPetShop). Retorna `origemProjetoId` + slug/nome da origem a partir da
   * coluna `tarefas.origem_projeto_id` (migration 0140); quando NULL (linhas
   * históricas), faz fallback derivando o slug do `external_id`
   * (`macro-<slug>-<n>` / `setup-<slug>`) e resolvendo o projeto por slug.
   * `null` quando não há vínculo de origem (tarefa criada direto no projeto).
   * `origemDivergente` = a tarefa vive em projeto diferente da origem — é o
   * sinal que a UI usa para exibir o “Projeto de origem”.
   */
  private async resolverOrigemProjetoPorIds(
    linhas: Array<{ projetoId: number | null; origemProjetoId?: number | string | null; externalId?: string | null }>,
  ): Promise<Map<number, OrigemProjetoResolvida>> {
    const resultado = new Map<number, OrigemProjetoResolvida>();
    const temOrigem = linhas.some(
      (linha) => linha.origemProjetoId != null || externalIdOrigemSlug(linha.externalId) !== null,
    );
    if (!temOrigem) return resultado;

    const db = await this.dbDoMotor();
    const origemIds = [...new Set(
      linhas
        .map((linha) => (linha.origemProjetoId == null ? null : Number(linha.origemProjetoId)))
        .filter((id): id is number => id != null && Number.isSafeInteger(id) && id > 0),
    )];
    const slugsPendentes = [...new Set(
      linhas
        .map((linha) => (linha.origemProjetoId == null ? externalIdOrigemSlug(linha.externalId) : null))
        .filter((slug): slug is string => slug != null),
    )];

    const projetosOrigem: Array<{ id: number; slug: string; nome: string }> = [];
    if (origemIds.length > 0) {
      const rows = await db
        .select({ id: projetosCaptados.id, slug: projetosCaptados.slug, nome: projetosCaptados.nome })
        .from(projetosCaptados)
        .where(inArray(projetosCaptados.id, origemIds));
      projetosOrigem.push(...rows);
    }
    if (slugsPendentes.length > 0) {
      const rows = await db
        .select({ id: projetosCaptados.id, slug: projetosCaptados.slug, nome: projetosCaptados.nome })
        .from(projetosCaptados)
        .where(inArray(projetosCaptados.slug, slugsPendentes));
      projetosOrigem.push(...rows);
    }
    const porId = new Map(projetosOrigem.map((p) => [Number(p.id), p]));
    const porSlug = new Map(projetosOrigem.map((p) => [String(p.slug), p]));

    for (const linha of linhas) {
      const projetoId = Number(linha.projetoId);
      if (!Number.isSafeInteger(projetoId) || projetoId <= 0) continue;
      const origemId = linha.origemProjetoId == null ? null : Number(linha.origemProjetoId);
      const projeto = origemId != null
        ? porId.get(origemId) ?? null
        : porSlug.get(externalIdOrigemSlug(linha.externalId) ?? '') ?? null;
      resultado.set(projetoId, {
        origemProjetoId: projeto ? Number(projeto.id) : origemId,
        origemProjetoSlug: projeto?.slug ?? null,
        origemProjetoNome: projeto?.nome ?? null,
        origemDivergente: projeto != null && Number(projeto.id) !== projetoId,
      });
    }
    return resultado;
  }

  /**
   * Métricas de contexto agregadas por tarefa (guardrail anti-releitura,
   * task-p2-1151): soma dos chars de toolResults e maior preflight estimado
   * entre todas as sessões de execução das subtarefas. Falha de consulta
   * degrada para mapa vazio (o endpoint não pode cair por métricas).
   */
  private async metricasContextoPorTarefa(
    ids: readonly number[],
  ): Promise<Map<number, { toolResultCharsTotal: number | null; estimatedPromptTokensMax: number | null }>> {
    const alvo = [...new Set(ids.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
    if (alvo.length === 0) return new Map();
    try {
      const db = await this.dbDoMotor();
      const [resultado] = await db.execute(sql`
        SELECT st.tarefa_id AS tarefaId,
               SUM(m.tool_result_chars_total) AS toolResultCharsTotal,
               MAX(m.estimated_prompt_tokens_max) AS estimatedPromptTokensMax
          FROM motor_agent_sessions m
          JOIN subtarefas st ON st.id = m.subtarefa_id
         WHERE st.tarefa_id IN (${sql.join(alvo.map((id) => sql`${id}`), sql`, `)})
         GROUP BY st.tarefa_id
      `);
      const rows = (resultado ?? []) as unknown as Array<{
        tarefaId: number | string;
        toolResultCharsTotal: number | string | null;
        estimatedPromptTokensMax: number | string | null;
      }>;
      const numero = (value: number | string | null): number | null => {
        if (value == null) return null;
        const parsed = typeof value === 'number' ? value : Number(value);
        return Number.isFinite(parsed) ? parsed : null;
      };
      return new Map(rows.map((row) => [Number(row.tarefaId), {
        toolResultCharsTotal: numero(row.toolResultCharsTotal),
        estimatedPromptTokensMax: numero(row.estimatedPromptTokensMax),
      }]));
    } catch {
      return new Map();
    }
  }

  /**
   * task-p2-1450 caso 1420 (subtarefa 2): projeção "aguardando tarefa urgente"
   * para as respostas da API. Lê `GET /api/motor/tasks/by-status` UMA vez (o
   * mesmo endpoint do poller) e delega toda a interpretação a
   * `parsearProjeccaoAguardandoUrgente` — a regra (lock `urgente-*` vivo ×
   * retenção por dreno) é derivada no motor, nunca re-derivada aqui.
   * Fail-open: motor offline, payload legado sem `urgentDrainWaits` ou shape
   * inesperado → projeção vazia (campo `null` por tarefa, shape anterior intacto).
   */
  private async projeccaoAguardandoUrgentePorTarefa(): Promise<ProjeccaoAguardandoUrgente> {
    try {
      const resp = await this.motorRequest('GET', '/api/motor/tasks/by-status', null, this.motorHttpUrl);
      if (!resp.ok) return criarProjeccaoAguardandoUrgenteVazia();
      return parsearProjeccaoAguardandoUrgente(JSON.parse(resp.body));
    } catch {
      return criarProjeccaoAguardandoUrgenteVazia();
    }
  }

  /**
   * Notifica o motor de que a resposta de clarificação chegou (a mensagem
   * já foi gravada no chat da tarefa aqui). O motor devolve a tarefa para
   * `planned` e reexecuta a análise com o histórico de perguntas/respostas.
   * Nota: o motor-v3 utiliza o outbox (TASK_RESUME_REQUESTED) para este
   * fluxo; este método permanece como caminho HTTP alternativo.
   */
  private async encaminharRespostaClarificacao(
    tarefa: { id: number; externalId?: string | null },
    texto: string,
  ): Promise<void> {
    const motorId = tarefa.externalId || String(tarefa.id);
    const resp = await this.motorRequest(
      'POST',
      `/api/motor/task/${encodeURIComponent(motorId)}/clarification`,
      { texto, jaPersistida: true },
      this.motorHttpUrl,
    );
    if (!resp.ok) {
      throw new BadRequestException(
        `Mensagem salva, mas o motor não retomou a análise (${resp.status}): ${resp.body.slice(0, 200)}`,
      );
    }
  }

  async iniciarTarefa(projeto: ProjetoResumo, tarefaId: number, ator = 'usuario') {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) {
      throw new NotFoundException('Tarefa não encontrada');
    }

    // Status é calculado dinamicamente pelo motor - não valida mais status materializado
    // O motor verifica fatos operacionais (subtarefas, bloqueios, paused_at, etc.)

    // ── Ponte com o motor de execução ────────────────────────────────────────
    // Play é uma ação única: para tarefa pausada, primeiro remove a pausa e
    // deixa o Motor retomar o ciclo; para as demais, enfileira normalmente.
    // Tarefa 1389 (irmão 3): id canônico numérico em vez do prefixo sintético `task-biblioteca-`.
    // O consumidor casa external_id ou CAST(id AS CHAR); o parâmetro cru nunca casaria com NULL de external_id.
    const motorId = tarefa.externalId || String(tarefa.id);
    const estavaPausada = Boolean(tarefa.pausedAt);
    const startPath = tarefa.pausedAt || this.motorVersao === 'v3'
      ? `/api/motor/task/${encodeURIComponent(motorId)}/resume`
      : `/api/motor/task/${encodeURIComponent(motorId)}/enqueue`;
    // A transição é confirmada e despachada antes do comando ao Motor. Assim,
    // o Mapa nunca observa o resume sem antes receber draft/paused -> planned.
    if (estavaPausada && this.motorVersao === 'v3' && this.realtimeBoundary) {
      await this.realtimeBoundary.executar(db, tarefaId, async (tx, atual) => {
        await tx.update(tarefas).set({ pausedAt: null, updatedAt: new Date() }).where(eq(tarefas.id, tarefaId));
        await this.registrarEvento(tx, atual, 'resumed', ator, 'usuario');
      });
    } else if (estavaPausada && this.motorVersao === 'v3') {
      await db.update(tarefas).set({ pausedAt: null, updatedAt: new Date() }).where(eq(tarefas.id, tarefaId));
    }
    const start = await this.motorRequest('POST', startPath, undefined, this.motorHttpUrl).catch((e: unknown) => {
      throw new BadRequestException(`Motor indisponível ao iniciar a tarefa: ${e instanceof Error ? e.message : String(e)}`);
    });
    if (!start.ok) {
      throw new BadRequestException(`Motor rejeitou o início (${start.status}): ${start.body.slice(0, 200)}`);
    }

    await this.registrarEvento(db, tarefa, estavaPausada ? 'resumed' : 'started', ator, 'usuario');
    return { id: tarefaId, message: estavaPausada ? 'Tarefa retomada no motor' : 'Tarefa iniciada no motor', motorId };
  }

  async pausarTarefa(projeto: ProjetoResumo, tarefaId: number, ator = 'usuario') {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) {
      throw new NotFoundException('Tarefa não encontrada');
    }

    if (tarefa.pausedAt) {
      throw new BadRequestException('Tarefa já está pausada');
    }

    // Verifica se a tarefa está em status final (não pode pausar tarefa finalizada)
    const [fact] = await db
      .select({ terminalStatus: taskRuntimeFacts.terminalStatus })
      .from(taskRuntimeFacts)
      .where(eq(taskRuntimeFacts.tarefaId, tarefaId))
      .limit(1);

    if (fact?.terminalStatus && TASK_STATUS_FINAIS.has(fact.terminalStatus)) {
      throw new BadRequestException(`Não é possível pausar tarefa em status final: ${fact.terminalStatus}`);
    }

    if (this.motorVersao === 'v2' || this.motorVersao === 'v3') {
      const motorId = tarefa.externalId || String(tarefa.id);
      const resp = await this.motorRequest(
        'POST',
        `/api/motor/task/${encodeURIComponent(motorId)}/pause`,
        undefined,
        this.motorHttpUrl,
      ).catch((e: unknown) => {
        throw new BadRequestException(`Motor indisponível ao pausar a tarefa: ${e instanceof Error ? e.message : String(e)}`);
      });
      if (!resp.ok) {
        throw new BadRequestException(`Motor rejeitou a pausa (${resp.status}): ${resp.body.slice(0, 200)}`);
      }
    }

    if (this.motorVersao === 'v3' && this.realtimeBoundary) {
      await this.realtimeBoundary.executar(db, tarefaId, async (tx, atual) => {
        await tx.update(tarefas).set({ pausedAt: new Date(), updatedAt: new Date() }).where(eq(tarefas.id, tarefaId));
        await this.registrarEvento(tx, atual, 'paused', ator, 'usuario');
      });
    } else {
      if (this.motorVersao === 'v3') await db.update(tarefas).set({ pausedAt: new Date(), updatedAt: new Date() }).where(eq(tarefas.id, tarefaId));
      await this.registrarEvento(db, tarefa, 'paused', ator, 'usuario');
    }
    return { id: tarefaId, paused: true, message: 'Tarefa pausada' };
  }

  async retomarTarefa(projeto: ProjetoResumo, tarefaId: number, ator = 'usuario') {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) {
      throw new NotFoundException('Tarefa não encontrada');
    }

    if (!tarefa.pausedAt) {
      throw new BadRequestException('Tarefa não está pausada');
    }

    if (this.motorVersao === 'v3' && this.realtimeBoundary) {
      await this.realtimeBoundary.executar(db, tarefaId, async (tx, atual) => {
        await tx.update(tarefas).set({ pausedAt: null, updatedAt: new Date() }).where(eq(tarefas.id, tarefaId));
        await this.registrarEvento(tx, atual, 'resumed', ator, 'usuario');
      });
    } else if (this.motorVersao === 'v3') {
      await db.update(tarefas).set({ pausedAt: null, updatedAt: new Date() }).where(eq(tarefas.id, tarefaId));
    }

    if (this.motorVersao === 'v2' || this.motorVersao === 'v3') {
      const motorId = tarefa.externalId || String(tarefa.id);
      const resp = await this.motorRequest(
        'POST',
        `/api/motor/task/${encodeURIComponent(motorId)}/resume`,
        undefined,
        this.motorHttpUrl,
      ).catch((e: unknown) => {
        throw new BadRequestException(`Motor indisponível ao retomar a tarefa: ${e instanceof Error ? e.message : String(e)}`);
      });
      if (!resp.ok) {
        throw new BadRequestException(`Motor rejeitou a retomada (${resp.status}): ${resp.body.slice(0, 200)}`);
      }
    }

    if (!(this.motorVersao === 'v3' && this.realtimeBoundary)) {
      await this.registrarEvento(db, tarefa, 'resumed', ator, 'usuario');
    }
    return { id: tarefaId, paused: false, message: 'Tarefa retomada' };
  }

  async cancelarTarefa(projeto: ProjetoResumo, tarefaId: number, ator = 'usuario', motivo?: string) {
    const db = await this.dbDoMotor();
    const [tarefa] = await db.select().from(tarefas).where(eq(tarefas.id, tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    const motorId = tarefa.externalId || String(tarefa.id);
    const motivoNormalizado = motivo?.trim() || null;
    const resp = await this.motorRequest(
      'POST',
      `/api/motor/task/${encodeURIComponent(motorId)}/cancel`,
      { ator, motivo: motivoNormalizado },
      this.motorHttpUrl,
    );
    if (!resp.ok) throw new BadRequestException(`Motor rejeitou o cancelamento (${resp.status}): ${resp.body.slice(0, 200)}`);
    if (this.motorVersao === 'v3') {
      // O motor responde 200 { alreadyTerminal: true } quando a tarefa já tem
      // terminal_status preenchido (tarefa 1029): nenhum comando foi enfileirado.
      // Resposta idempotente/explicativa — NÃO registrar cancel_requested,
      // que seria auditoria enganosa de uma solicitação que não existe.
      let motorCancel: { alreadyTerminal?: boolean; terminalStatus?: string | null; message?: string } = {};
      try {
        motorCancel = JSON.parse(resp.body) as typeof motorCancel;
      } catch {
        // Corpo não-JSON: mantém o fluxo assíncrono existente.
      }
      if (motorCancel.alreadyTerminal === true) {
        const terminalStatus = motorCancel.terminalStatus ?? null;
        return {
          id: tarefaId,
          cancelled: false,
          alreadyTerminal: true,
          terminalStatus,
          message: motorCancel.message
            ?? `Tarefa já está em estado terminal${terminalStatus ? ` (${terminalStatus})` : ''}; cancelamento não enfileirado`,
        };
      }
      // Motor v3: cancelamento é assíncrono (comando durável C04, 202 accepted).
      // A Biblioteca registra a solicitação; o fato 'cancelled' é registrado
      // pelo Motor em tarefa_eventos quando o TaskCancelConsumer persistir o
      // terminal_status (incidente 862, item 5 — trilha honesta).
      if (this.realtimeBoundary) {
        // cancel_requested é auditoria; não é status canônico do Mapa.
        await this.realtimeBoundary.executar(db, tarefaId, async (tx, atual) => {
          await this.registrarEvento(tx, atual, 'cancel_requested', ator, 'usuario', { motivo: motivoNormalizado });
        });
      } else {
        await this.registrarEvento(db, tarefa, 'cancel_requested', ator, 'usuario', { motivo: motivoNormalizado });
      }
      return { id: tarefaId, cancelled: true, message: 'Cancelamento solicitado ao motor' };
    }
    if (this.realtimeBoundary) {
      await this.realtimeBoundary.executar(db, tarefaId, async (tx, atual) => {
        await this.registrarEvento(tx, atual, 'cancelled', ator, 'usuario', { motivo: motivoNormalizado });
      });
    } else {
      await this.registrarEvento(db, tarefa, 'cancelled', ator, 'usuario', { motivo: motivoNormalizado });
    }
    return { id: tarefaId, cancelled: true };
  }

  async excluirTarefa(projeto: ProjetoResumo, tarefaId: number, ator = 'usuario') {
    const db = await this.dbDoMotor();
    const [tarefa] = await db.select().from(tarefas).where(eq(tarefas.id, tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    // task-p2-1298/2213 (B7): a exclusão é confirmada ANTES de qualquer
    // emissão. O motor valida (tarefa/subtarefa em execução → 400) e remove
    // os dados operacionais; só com resposta ok a API registra o fato
    // 'deleted' (sem FK — o evento é gravado após a remoção e preserva a
    // autoria) e emite `task.deleted` via outbox. Em rejeição do motor
    // nenhum evento é publicado: o front mantém a tarefa.
    const motorId = tarefa.externalId || String(tarefa.id);
    const resp = await this.motorRequest('DELETE', `/api/motor/task/${encodeURIComponent(motorId)}`, undefined, this.motorHttpUrl);
    if (!resp.ok) throw new BadRequestException(`Motor rejeitou a exclusão (${resp.status}): ${resp.body.slice(0, 200)}`);
    if (this.realtimeBoundary) {
      await this.realtimeBoundary.executar(db, tarefaId, async (tx, atual) => {
        await this.registrarEvento(tx, atual, 'deleted', ator, 'usuario');
      }, { type: 'task.deleted', force: true, payload: { actor: ator }, tarefaSnapshot: tarefa });
    } else {
      await this.registrarEvento(db, tarefa, 'deleted', ator, 'usuario');
    }
    return { id: tarefaId, deleted: true };
  }

  async listarEventosTarefa(projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoMotor();
    const rows = await db.select().from(tarefaEventos).where(eq(tarefaEventos.tarefaId, tarefaId)).orderBy(desc(tarefaEventos.createdAt));
    // Snapshot de contexto da tarefa (task-p2-1151): métricas agregadas das
    // sessões de execução junto com a linha do tempo de eventos.
    const metricas = await this.metricasContextoPorTarefa([tarefaId]);
    return {
      eventos: rows,
      contextMetrics: metricas.get(Number(tarefaId)) ?? { toolResultCharsTotal: null, estimatedPromptTokensMax: null },
    };
  }

  /**
   * Relatório Médias Modelos (tarefa 1100; duração via sessões + agregação
   * canônica reescritas na tarefa 1885, subtarefa 2, 2026-12-06; janela
   * temporal de 2 meses na subtarefa 1920, 2026-12-07): estatísticas de
   * duração por modelo a partir de subtarefas 'verified' concluídas no
   * período, associadas à sessão de desenvolvimento que as concluiu.
   *
   * Janela de seleção ('concluída no período'): o WHERE exige
   * COALESCE(st.finalizada_em, s.closed_at) >= DATE_SUB(NOW(), INTERVAL 2
   * MONTH) — consideram-se APENAS subtarefas concluídas nos últimos 2 meses
   * (calendário), usando o momento de conclusão: finalizada_em da subtarefa e,
   * quando NULL, o closed_at da sessão de desenvolvimento. NOW() é o relógio
   * do próprio MySQL. Atenção: isto NÃO é gate de timestamps como FONTE de
   * duração — o gate de duracao_segundos/iniciada_em continua removido (o
   * motor parou de gravar subtarefas.iniciada_em em ~2026-10-05 e
   * duracao_segundos nunca foi gravado), e eles seguem apenas como fallback.
   *
   * Fontes de duração (em ordem de prioridade):
   *   1. PRIMÁRIA: `closed_at - opened_at` da sessão de desenvolvimento
   *      escolhida. Seleção (inalterada): com mais de uma sessão da
   *      subtarefa, a fechada mais recente anterior/equivalente à
   *      finalização da subtarefa; sem essa sessão, a fechada mais recente;
   *      a última opção é a própria primeira linha. Sessão ativa (sem
   *      closed_at) nunca fornece duração — não contribui.
   *   2. FALLBACK: timestamps da própria subtarefa
   *      (COALESCE duracao_segundos, finalizada_em - iniciada_em), usados só
   *      quando a sessão não fornece duração válida (0/ausente/negativa).
   *
   * O JOIN exige `s.purpose = 'development'`, logo sessões 'baseline_fix' já
   * ficam fora do recorte (confirmado; não há outra origem de sessão aqui).
   *
   * Agregação: por nome CANÔNICO — `normalizeModelName` (espelho fiel de
   * motor-v3/src/shared/modelNameNormalizer.ts) aplica-se à leitura, então o
   * legado fragmentado (aliases com/sem provider, variantes de quantização)
   * agrega em uma única linha por modelo mesmo antes do backfill histórico
   * (subtarefa 4 da tarefa 1885).
   *
   * A média exclui outliers (> 2x a média simples); a flag e o maior desvio
   * informam as execuções excluídas. O cálculo estatístico vive em função
   * pura (`relatorios-medias-modelos.ts`) com teste unitário próprio, e o
   * shape da resposta { itens: [{modelo, media, temOutlier, maiorDesvio,
   * totalSubtarefas}] } é o contrato do front (RelatoriosModelosScreen).
   */
  async listarMediasModelos(_projeto: ProjetoResumo) {
    const db = await this.dbDoMotor();
    const [resultado] = await db.execute(sql`
      SELECT s.model AS modelo,
             s.subtarefa_id AS subtarefaId,
             s.opened_at AS sessaoAbertaEm,
             s.closed_at AS sessaoFechadaEm,
             COALESCE(st.duracao_segundos,
                      TIMESTAMPDIFF(SECOND, st.iniciada_em, st.finalizada_em)) AS duracaoSegundos,
             st.finalizada_em AS finalizadaEm
        FROM subtarefas st
        JOIN motor_agent_sessions s
          ON s.subtarefa_id = st.id AND s.purpose = 'development'
       WHERE st.status = 'verified'
         AND COALESCE(st.finalizada_em, s.closed_at) >= DATE_SUB(NOW(), INTERVAL 2 MONTH)
       ORDER BY s.subtarefa_id, s.closed_at DESC, s.id DESC
    `);
    const rows = resultado as unknown as Array<{
      modelo: string | null;
      subtarefaId: number;
      sessaoAbertaEm: string | number | Date | null;
      sessaoFechadaEm: string | number | Date | null;
      duracaoSegundos: number | string | null;
      finalizadaEm: string | number | Date | null;
    }>;

    // Quando há mais de uma sessão de desenvolvimento para a subtarefa, usa a
    // sessão fechada mais recente anterior/equivalente à finalização; sem
    // nenhuma sessão nesse recorte, usa a sessão fechada mais recente de todas.
    type Candidata = (typeof rows)[number];
    const porSubtarefa = new Map<number, Candidata[]>();
    for (const row of rows) {
      if (!row.modelo) continue;
      const lista = porSubtarefa.get(row.subtarefaId) ?? [];
      lista.push(row);
      porSubtarefa.set(row.subtarefaId, lista);
    }
    const momento = (value: string | number | Date | null): number | undefined =>
      value == null ? undefined : new Date(value).getTime();
    const duracoesPorModelo = new Map<string, number[]>();
    for (const [, candidatas] of porSubtarefa) {
      const primeira = candidatas[0];
      if (!primeira || !primeira.modelo) continue;
      const finalizadaEmMs = momento(primeira.finalizadaEm);
      const fechadas = candidatas.filter((c) => c.sessaoFechadaEm != null);
      const anterior = fechadas.find((c) => {
        const fechadaMs = momento(c.sessaoFechadaEm) ?? 0;
        return finalizadaEmMs == null || fechadaMs <= finalizadaEmMs;
      });
      const escolhida = anterior ?? fechadas[0] ?? primeira;
      // Duração PRIMÁRIA: closed_at - opened_at da sessão escolhida. Sessão
      // ativa (sem closed_at) não fornece duração — cai no fallback.
      const abertaMs = momento(escolhida.sessaoAbertaEm);
      const fechadaMs = momento(escolhida.sessaoFechadaEm);
      const duracaoSessao =
        abertaMs != null && fechadaMs != null ? (fechadaMs - abertaMs) / 1000 : NaN;
      // FALLBACK secundário: timestamps da própria subtarefa (duracao_segundos
      // ou finalizada_em - iniciada_em via COALESCE no SQL).
      const duracaoSubtarefa = Number(escolhida.duracaoSegundos);
      const duracao = Number.isFinite(duracaoSessao) && duracaoSessao > 0
        ? duracaoSessao
        : duracaoSubtarefa;
      if (!Number.isFinite(duracao) || duracao <= 0 || !escolhida.modelo) continue;
      const modelo = normalizeModelName(escolhida.modelo);
      const lista = duracoesPorModelo.get(modelo) ?? [];
      lista.push(duracao);
      duracoesPorModelo.set(modelo, lista);
    }

    const itens = [...duracoesPorModelo.entries()]
      .map(([modelo, duracoes]) => ({
        modelo,
        ...calcularEstatisticasModelo(duracoes),
      }))
      .sort((a, b) => a.modelo.localeCompare(b.modelo));
    return { itens };
  }

  /**
   * Relatório Calibração V8 (Tarefa 11, docs/REVISAO-ANALISTA-SUBTAREFAS.md §4):
   * "quando o modelo X disse 90%+, quantas vezes tinha razão?". Agrega
   * `motor_subtask_reviews` por modelo e faixa de dezena de confiança
   * (taxa de sobrevivência pós-merge + taxa de citações válidas).
   *
   * Mesma família de `listarMediasModelos`: SQL canônica vive no módulo puro
   * (`calibracao-modelos.ts`, paridade travada por teste), aqui só executa uma
   * vez por chamada e normaliza as linhas. Leitura pura: sem a tabela
   * (pré-wiring) ou sem dados, responde `itens: []`. v1 apenas expõe —
   * política automática (reordenar cadeia ANALYST) é futura (§9).
   */
  async listarCalibracaoModelos(_projeto: ProjetoResumo) {
    const db = await this.dbDoMotor();
    const [resultado] = await db.execute(sql.raw(CALIBRACAO_V8_SQL));
    const rows = resultado as unknown as CalibracaoRow[];
    return { itens: montarItensCalibracao(rows), geradoEm: new Date().toISOString() };
  }

  /**
   * Painel de Calibração da Revisão (task-p2-1237, subtarefa 2 —
   * docs/CALIBRACAO-REVISAO-METRICAS.md §4): agregados de
   * `motor_subtask_reviews` por funcionalidade (rodadas, taxas de veredito,
   * ocorrências/pontos das penalidades V6, confiança efetiva vs desfecho real
   * e fail-opens) + histograma de rodadas por tarefa.
   *
   * Mesma família de `listarCalibracaoModelos`: as SQLs canônicas vivem no
   * módulo puro (`calibracao-revisao.ts`, paridade doc↔SQL travada por teste);
   * aqui só executa as duas consultas por chamada (sem N+1, sem filtragem em
   * JS) e normaliza com `montarItensCalibracaoRevisao` /
   * `montarDistribuicaoRodadasRevisao`. Leitura pura: sem a tabela
   * (pré-wiring) ou sem dados, responde `itens: []` e `distribuicaoRodadas: []`.
   */
  async listarCalibracaoRevisao(_projeto: ProjetoResumo) {
    const db = await this.dbDoMotor();
    const [resultado] = await db.execute(sql.raw(CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL));
    const itens = montarItensCalibracaoRevisao(
      resultado as unknown as CalibracaoRevisaoRow[],
    );
    const [histograma] = await db.execute(
      sql.raw(CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL),
    );
    const distribuicaoRodadas = montarDistribuicaoRodadasRevisao(
      histograma as unknown as DistribuicaoRodadasRow[],
    );
    return { itens, distribuicaoRodadas, geradoEm: new Date().toISOString() };
  }

  /**
   * Contadores de calibração da REVISÃO DE PLANO (funcionalidade 9 —
   * revisao-de-plano-analista, task-p2-1402/2499): agrega `task_plan_reviews`
   * por período (`dias` OU `desde`/`ate`; sem parâmetros → todo o histórico).
   *
   * Mesma família de `listarCalibracaoRevisao`: a SQL canônica e a agregação
   * vivem no módulo puro (`calibracao-revisao-plano.ts`, paridade travada por
   * teste); aqui só resolve o período, executa uma consulta e monta o
   * relatório. Leitura pura: tabela ausente (banco pré-migration 0158) ou sem
   * dados responde estrutura zerada, nunca 500. Período inválido → 400 com
   * mensagem PT-BR.
   */
  async listarCalibracaoRevisaoPlano(
    _projeto: ProjetoResumo,
    query: { dias?: string; desde?: string; ate?: string } = {},
  ) {
    let periodo: PeriodoResolvido;
    try {
      periodo = resolverPeriodoCalibracaoPlano(query);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
    const db = await this.dbDoMotor();
    let rows: TaskPlanReviewRow[] = [];
    try {
      const [resultado] = await db.execute(sql.raw(montarSqlCalibracaoRevisaoPlano(periodo)));
      rows = resultado as unknown as TaskPlanReviewRow[];
    } catch (err) {
      if (GerenteAgentesService.ehTabelaAusente(err)) {
        // Banco pré-migration 0158: relatório zerado com o período ecoado.
        return montarRelatorioCalibracaoRevisaoPlano([], periodo);
      }
      throw err;
    }
    return montarRelatorioCalibracaoRevisaoPlano(rows, periodo);
  }

  /** MySQL: tabela inexistente (ER_NO_SUCH_TABLE / errno 1146) em qualquer wrapper do driver. */
  private static ehTabelaAusente(err: unknown): boolean {
    const e = err as {
      code?: string; errno?: number;
      driverError?: { code?: string; errno?: number };
      cause?: { code?: string; errno?: number };
    } | null;
    const code = e?.code ?? e?.driverError?.code ?? e?.cause?.code;
    const errno = e?.errno ?? e?.driverError?.errno ?? e?.cause?.errno;
    return code === 'ER_NO_SUCH_TABLE' || errno === 1146;
  }

  /** Agregação somente leitura das durações observadas pelo Motor. */
  async listarDuracoesTarefa(_projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoMotor();
    const [tarefa] = await db.select({ id: tarefas.id, createdAt: tarefas.createdAt }).from(tarefas).where(eq(tarefas.id, tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    const agora = new Date();
    const rows = async (query: ReturnType<typeof sql>) => {
      const [resultado] = await db.execute(query);
      return resultado as unknown as Array<Record<string, unknown>>;
    };
    const [analistas, subtarefasRows, sessoesDev, gates, deploys, eventos] = await Promise.all([
      rows(sql`SELECT opened_at AS openedAt, closed_at AS closedAt, last_activity_at AS lastActivityAt,
                      status, model AS modelo FROM analyst_task_sessions WHERE tarefa_id = ${tarefaId} ORDER BY opened_at`),
      rows(sql`SELECT seq, titulo, status, iniciada_em AS iniciadaEm, finalizada_em AS finalizadaEm,
                      duracao_segundos AS duracaoSegundos, updated_at AS updatedAt
                 FROM subtarefas WHERE tarefa_id = ${tarefaId} ORDER BY seq`),
      rows(sql`SELECT s.opened_at AS openedAt, s.closed_at AS closedAt, s.last_activity_at AS lastActivityAt,
                      s.updated_at AS updatedAt, s.status, s.model AS modelo, s.subtarefa_id AS subtarefaId,
                      st.seq, st.titulo
                 FROM motor_agent_sessions s JOIN subtarefas st ON st.id = s.subtarefa_id
                WHERE st.tarefa_id = ${tarefaId} AND s.purpose = 'development' ORDER BY s.opened_at`),
      rows(sql`SELECT started_at AS startedAt, finished_at AS finishedAt, phase
                 FROM test_gate_jobs WHERE tarefa_id = ${tarefaId} ORDER BY started_at`),
      rows(sql`SELECT requested_at AS requestedAt, started_at AS startedAt, finished_at AS finishedAt,
                      status FROM deploy_requests WHERE tarefa_id = ${tarefaId}`),
      rows(sql`SELECT evento, origem, created_at AS createdAt FROM tarefa_eventos
                WHERE tarefa_id = ${tarefaId} AND origem IN ('motor', 'usuario') ORDER BY created_at, id`),
    ]);

    const date = (value: unknown): Date | undefined => value == null ? undefined : new Date(value as string | number | Date);
    const aberto = (inicio: Date, fim: Date | undefined, fallback: Date | undefined, status: unknown): { fim: Date; estimado?: boolean; emAndamento?: boolean } => {
      if (fim) return { fim };
      if (status === 'active' || status === 'open' || status === 'running' || status === 'processing') return { fim: agora, emAndamento: true };
      return { fim: fallback ?? agora, estimado: true };
    };
    const analise: IntervaloDuracao[] = analistas.flatMap((row) => {
      const inicio = date(row.openedAt); if (!inicio) return [];
      const fim = aberto(inicio, date(row.closedAt), date(row.lastActivityAt), row.status);
      return [{ inicio, fim: fim.fim, detalhe: row.modelo ? `modelo ${String(row.modelo)}` : undefined, estimado: fim.estimado, emAndamento: fim.emAndamento }];
    });
    const desenvolvimento: Array<IntervaloComGrupo<number>> = [];
    const metaSubtarefa = new Map<number, { titulo: string | null; status: string | null }>();
    const modeloSubtarefa = new Map<number, string>();
    for (const row of subtarefasRows) {
      const seq = Number(row.seq);
      metaSubtarefa.set(seq, { titulo: row.titulo == null ? null : String(row.titulo), status: row.status == null ? null : String(row.status) });
      const inicio = date(row.iniciadaEm); if (!inicio) continue;
      const finalizada = date(row.finalizadaEm);
      const andamento = !finalizada && row.duracaoSegundos == null && row.status === 'running';
      const fim = finalizada ?? (andamento ? agora : row.duracaoSegundos != null ? new Date(inicio.getTime() + Number(row.duracaoSegundos) * 1000) : date(row.updatedAt) ?? agora);
      desenvolvimento.push({ grupo: seq, inicio, fim, detalhe: `subtarefa ${row.seq}${row.titulo ? ` — ${row.titulo}` : ''}`, estimado: !finalizada && !andamento && row.duracaoSegundos == null, emAndamento: andamento });
    }
    for (const row of sessoesDev) {
      const seq = Number(row.seq);
      if (row.modelo != null && !Number.isNaN(seq)) modeloSubtarefa.set(seq, String(row.modelo));
      const inicio = date(row.openedAt); if (!inicio) continue;
      const fim = aberto(inicio, date(row.closedAt), date(row.lastActivityAt) ?? date(row.updatedAt), row.status);
      desenvolvimento.push({ grupo: seq, inicio, fim: fim.fim, detalhe: `subtarefa ${row.seq}${row.titulo ? ` — ${row.titulo}` : ''}${row.modelo ? `; modelo ${row.modelo}` : ''}`, estimado: fim.estimado, emAndamento: fim.emAndamento });
    }
    const testes: IntervaloDuracao[] = gates.flatMap((row) => {
      const inicio = date(row.startedAt); if (!inicio) return [];
      const fim = date(row.finishedAt) ?? agora;
      return [{ inicio, fim, phase: row.phase == null ? undefined : String(row.phase), emAndamento: !row.finishedAt }];
    });
    const deploy: IntervaloDuracao[] = deploys.flatMap((row) => {
      const requested = date(row.requestedAt); if (!requested) return [];
      const started = date(row.startedAt); const finished = date(row.finishedAt);
      const result: IntervaloDuracao[] = [];
      if (started && started > requested) result.push({ inicio: requested, fim: started, detalhe: 'espera na fila' });
      if (started) result.push({ inicio: started, fim: finished ?? agora, detalhe: 'execução', emAndamento: !finished });
      else result.push({ inicio: requested, fim: agora, detalhe: 'espera na fila', emAndamento: true });
      return result;
    });
    const pausas: IntervaloDuracao[] = [];
    let pausaAberta: Date | undefined;
    for (const row of eventos) {
      const quando = date(row.createdAt); if (!quando) continue;
      if (row.evento === 'paused' && !pausaAberta) pausaAberta = quando;
      if (row.evento === 'resumed' && pausaAberta) {
        pausas.push({ inicio: pausaAberta, fim: quando, detalhe: `origem ${row.origem}` });
        pausaAberta = undefined;
      }
    }
    if (pausaAberta) pausas.push({ inicio: pausaAberta, fim: agora, detalhe: 'pausa pendente', emAndamento: true });

    const atividadeBruta = [analise, desenvolvimento, testes, deploy];
    const proximosInicios = testes.map((item) => item.inicio);
    const analiseLimitada = limitarAoProximoInicio(analise, proximosInicios);
    const processar = (items: IntervaloDuracao[]) => mergeIntervals(subtractIntervals(items, pausas), agora);
    const fila: IntervaloDuracao[] = [];
    const primeiros = atividadeBruta.flat().map((item) => item.inicio).sort((a, b) => a.getTime() - b.getTime());
    const primeiro = primeiros[0];
    if (primeiro && primeiro > tarefa.createdAt) fila.push({ inicio: tarefa.createdAt, fim: primeiro, detalhe: 'aguardando primeira atividade' });
    if (!primeiro && tarefa.createdAt < agora) fila.push({ inicio: tarefa.createdAt, fim: agora, detalhe: 'aguardando primeira atividade', emAndamento: true });
    let ultimaRetomada: Date | undefined;
    for (const row of eventos) {
      const quando = date(row.createdAt); if (!quando) continue;
      if (row.evento === 'resumed') ultimaRetomada = quando;
      if (ultimaRetomada && primeiro && primeiro > ultimaRetomada) { fila.push({ inicio: ultimaRetomada, fim: primeiro, detalhe: 'aguardando retomada' }); ultimaRetomada = undefined; }
    }
    // Duração individual por subtarefa (task-p2-1274): mesma deduplicação do bloco
    // — cada instante contado uma vez, pausas descontadas — então a soma dos
    // `segundos` coincide com o `segundos` de `desenvolvimento_ia`.
    const subtarefasDuracao = dividirIntervalosPorGrupo(desenvolvimento, pausas, agora)
      .sort((a, b) => a.grupo - b.grupo)
      .map((item) => {
        const meta = metaSubtarefa.get(item.grupo);
        const modelo = modeloSubtarefa.get(item.grupo);
        return {
          seq: item.grupo,
          titulo: meta?.titulo ?? null,
          status: meta?.status ?? null,
          segundos: item.segundos,
          inicio: item.inicio ? iso(item.inicio) : null,
          fim: item.fim ? iso(item.fim) : null,
          ...(item.emAndamento ? { emAndamento: true } : {}),
          ...(item.estimado ? { estimado: true } : {}),
          ...(modelo ? { modelo } : {}),
        };
      });
    const blocos: Array<{ tipo: string; rotulo: string; intervalos: IntervaloDuracao[]; subtarefas?: typeof subtarefasDuracao }> = [
      { tipo: 'analise_ia', rotulo: 'IA analisando', intervalos: processar(analiseLimitada) },
      { tipo: 'desenvolvimento_ia', rotulo: 'IA programando', intervalos: processar(desenvolvimento), subtarefas: subtarefasDuracao },
      { tipo: 'testes', rotulo: 'Testes', intervalos: processar(testes) },
      { tipo: 'deploy', rotulo: 'Deploy', intervalos: processar(deploy) },
      { tipo: 'fila', rotulo: 'Fila/espera', intervalos: processar(fila) },
      { tipo: 'pausa', rotulo: 'Pausada', intervalos: mergeIntervals(pausas, agora) },
    ];
    const atividades = blocos.map((bloco) => ({
      tipo: bloco.tipo,
      rotulo: bloco.rotulo,
      segundos: intervalSeconds(bloco.intervalos),
      intervalos: bloco.intervalos.map((item) => ({ inicio: iso(item.inicio), fim: iso(item.fim), ...(item.detalhe ? { detalhe: item.detalhe } : {}), ...(item.phase ? { phase: item.phase } : {}), ...(item.estimado ? { estimado: true } : {}), ...(item.emAndamento ? { emAndamento: true } : {}) })),
      ...(bloco.subtarefas ? { subtarefas: bloco.subtarefas } : {}),
    }));
    return { tarefaId, geradoEm: agora.toISOString(), atividades, totalSegundos: atividades.reduce((total, item) => total + item.segundos, 0) };
  }

  /** Timeline append-only das decisões/actions/primitivas do Motor v3. */
  async listarOperacoesMotorTarefa(_projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoMotor();
    const [rows] = await db.execute(sql`
      SELECT operation_id AS operationId, sequence, phase, outcome,
             message_id AS messageId, message_type AS messageType,
             correlation_id AS correlationId, command_code AS commandCode,
             policy_code AS policyCode, policy_version AS policyVersion,
             action_code AS actionCode, primitive_code AS primitiveCode,
             reason_code AS reasonCode, result_json AS resultJson,
             duration_ms AS durationMs, created_at AS createdAt
        FROM motor_operation_log
       -- task-p2-1363/subtarefa 2427: igualdade direta sargável.
       -- Envolver tarefa_id em conversão binária anulava o índice
       -- motor_operation_log_task_time_idx (EXPLAIN real em produção: type=ALL,
       -- rows≈653k + filesort sobre linhas largas com result_json) e estourava o sort
       -- buffer do MySQL (ER_OUT_OF_SORTMEMORY, errno 1038) via prepared statement.
       -- As duas colunas compartilham utf8mb4_unicode_ci; a forma atual mantém acesso
       -- ref ao índice. NÃO reintroduzir conversões no predicado.
        WHERE tarefa_id = COALESCE((SELECT external_id FROM tarefas WHERE id = ${tarefaId} LIMIT 1), ${String(tarefaId)})
       ORDER BY created_at DESC, sequence DESC
       LIMIT 500
    `);
    return rows;
  }

  async obterEstadoMotor(): Promise<{ active: boolean; monitorActive: boolean }> {
    const db = await this.dbDoMotor();
    const [motorRows, monitorRows] = await Promise.all([
      db.select({ valor: motorConfiguracoes.valor })
        .from(motorConfiguracoes)
        .where(eq(motorConfiguracoes.chave, 'motor.active'))
        .limit(1),
      db.select({ valor: motorConfiguracoes.valor })
        .from(motorConfiguracoes)
        .where(eq(motorConfiguracoes.chave, 'motor.monitor.active'))
        .limit(1),
    ]);
    return {
      active: typeof motorRows[0]?.valor === 'boolean' ? motorRows[0].valor : true,
      monitorActive: typeof monitorRows[0]?.valor === 'boolean' ? monitorRows[0].valor : true,
    };
  }

  /** Impede novas atividades sem alterar nem interromper tarefas em andamento. */
  async pausarTodasTarefas(): Promise<{ active: false }> {
    await this.definirMotorAtivo(false);
    this.logger.log('Motor pausado: novas atividades serão adiadas; execuções em andamento continuam');
    return { active: false };
  }

  /** Reabre o despacho de atividades adiadas pelo estado global do Motor. */
  async retomarTodasTarefas(): Promise<{ active: true }> {
    await this.definirMotorAtivo(true);
    this.logger.log('Motor ativado: atividades adiadas podem voltar a ser despachadas');
    return { active: true };
  }

  async pausarMonitor(): Promise<{ active: false }> {
    await this.definirConfiguracaoBoolean('motor.monitor.active', false);
    this.logger.log('Monitor pausado: novas missões serão adiadas; missões em andamento continuam');
    return { active: false };
  }

  async retomarMonitor(): Promise<{ active: true }> {
    await this.definirConfiguracaoBoolean('motor.monitor.active', true);
    this.logger.log('Monitor ativado: novas missões podem voltar a ser despachadas');
    return { active: true };
  }

  private async definirMotorAtivo(active: boolean): Promise<void> {
    await this.definirConfiguracaoBoolean('motor.active', active);
  }

  private async definirConfiguracaoBoolean(chave: string, active: boolean): Promise<void> {
    const db = await this.dbDoMotor();
    const definition = configuracaoPorChave(chave);
    if (!definition) throw new Error(`Configuração ${chave} ausente do catálogo`);
    await db.insert(motorConfiguracoes).values({
      chave: definition.chave,
      tipo: definition.tipo,
      valor: active,
      valorPadrao: definition.valorPadrao,
      regraValidacao: definition.regraValidacao,
      descricao: definition.descricao,
    }).onDuplicateKeyUpdate({ set: { valor: active } });
  }

  /**
   * Remove o bloqueio operacional de uma tarefa sem reabrir subtarefas que já
   * avançaram no fluxo. Somente subtarefas efetivamente bloqueadas voltam a
   * `pending`; a tarefa fica pronta quando há subtarefas e em rascunho quando
   * não há nenhuma.
   */
  async desbloquearTarefa(projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select({ id: tarefas.id })
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) {
      throw new NotFoundException('Tarefa não encontrada');
    }

    // Promoção bloqueada por checkout sujo é transitória e o Motor possui um
    // recuperador próprio. Desbloquear aqui removeria o único gate antes de o
    // merge real acontecer e poderia marcar a tarefa como concluída sem base.
    const bloqueiosAtivos = await db
      .select({ reason: bloqueios.blockReason, command: bloqueios.blockCommand, excerpt: bloqueios.blockExcerpt })
      .from(bloqueios)
      .where(and(eq(bloqueios.tarefaId, tarefaId), isNull(bloqueios.resolvedAt)));
    const aguardandoPromocao = bloqueiosAtivos.some((bloqueio) =>
      /Falha na promoção da branch da tarefa: repositório principal não está limpo para promoção:/i.test(bloqueio.excerpt ?? ''),
    );
    if (aguardandoPromocao) {
      throw new BadRequestException('A promoção está aguardando retentativa automática do Motor. Não desbloqueie esta tarefa.');
    }

    // Um bloqueio por limite de entregas é uma trava operacional, não uma
    // evidência que deva ser apagada. Ao liberar manualmente a tarefa, reinicie
    // somente o contador das subtarefas bloqueadas para que o Worker possa
    // executar novamente; `subtarefas_entregas` permanece como auditoria.
    const limiteDeEntregas = bloqueiosAtivos.some((bloqueio) =>
      /Limite de entregas atingido/i.test(bloqueio.excerpt ?? ''),
    );

    const existentes = await db
      .select({ id: subtarefas.id, status: subtarefas.status })
      .from(subtarefas)
      .where(eq(subtarefas.tarefaId, tarefaId));
    const bloqueadas = existentes.filter((subtarefa) => subtarefa.status === 'blocked').length;

    if (existentes.length > 0) {
      await db
        .update(subtarefas)
        .set({
          status: 'pending',
          ...(limiteDeEntregas ? { deliverCount: 0 } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(subtarefas.tarefaId, tarefaId), eq(subtarefas.status, 'blocked')));
    }
    await db
      .update(bloqueios)
      .set({ resolvedAt: new Date() })
      .where(and(eq(bloqueios.tarefaId, tarefaId), isNull(bloqueios.resolvedAt)));

    return {
      id: tarefaId,
      subtarefasDesbloqueadas: bloqueadas,
      contadorDeEntregasZerado: limiteDeEntregas,
      message: existentes.length > 0 ? 'Tarefa desbloqueada' : 'Bloqueio removido',
    };
  }

  /** Arquiva a sessão física sem apagar auditoria; não desbloqueia a tarefa. */
  async sanearSessaoTarefa(projeto: ProjetoResumo, tarefaId: number, ator = 'usuario') {
    const db = await this.dbDoMotor();
    const [tarefa] = await db.select().from(tarefas).where(eq(tarefas.id, tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    const motorId = tarefa.externalId || String(tarefa.id);
    const resp = await this.motorRequest('POST', `/api/motor/task/${encodeURIComponent(motorId)}/sanitize-session`, undefined, this.motorHttpUrl);
    if (!resp.ok) throw new BadRequestException(`Motor não conseguiu sanear a sessão (${resp.status}): ${resp.body.slice(0, 200)}`);
    const result = JSON.parse(resp.body) as { sessionsArchived?: number; nextGeneration?: number };
    await this.registrarEvento(db, tarefa, 'session_sanitized', ator, 'usuario', result);
    return { id: tarefaId, ...result, message: 'Sessão arquivada. Desbloqueie a tarefa para retomá-la com um contexto novo.' };
  }

  async fazerDeployTarefa(projeto: ProjetoResumo, tarefaId: number, ator = 'usuario') {
    const db = await this.dbDoMotor();
    const [tarefa] = await db.select().from(tarefas).where(eq(tarefas.id, tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    if (tarefa.tipo !== 'desenvolvimento') {
      throw new BadRequestException('Deploy manual disponível somente para tarefas de desenvolvimento');
    }
    // O Motor executa agora um gate `pre_deploy` novo no commit exato antes de
    // aceitar a solicitação. Uma consulta antecipada aqui usaria um run antigo
    // e impediria justamente a criação do gate autoritativo.
    const motorId = tarefa.externalId || String(tarefa.id);
    const resp = await this.motorRequest('POST', `/api/motor/task/${encodeURIComponent(motorId)}/deploy`, undefined, this.motorHttpUrl);
    if (!resp.ok) throw new BadRequestException(`Motor rejeitou o deploy (${resp.status}): ${resp.body.slice(0, 200)}`);
    await this.registrarEvento(db, tarefa, 'deploy_requested', ator, 'usuario');
    return { id: tarefaId, status: 'deploy_pending', message: 'Deploy agendado para quando o Motor ficar ocioso' };
  }

  /**
   * Registra que o deploy de uma tarefa concluída foi realizado fora do Motor.
   * A confirmação é deliberadamente distinta de `fazerDeployTarefa`: ela não
   * agenda nem executa deploy, apenas materializa o fato operacional que torna
   * o status derivado `deployed`.
   */
  async confirmarDeploy(projeto: ProjetoResumo, tarefaId: number, ator = 'usuario') {
    const db = await this.dbDoMotor();
    const [tarefa] = await db.select().from(tarefas).where(eq(tarefas.id, tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    if (tarefa.tipo !== 'desenvolvimento') {
      throw new BadRequestException('Confirmação de deploy disponível somente para tarefas de desenvolvimento');
    }

    const motorId = tarefa.externalId || String(tarefa.id);
    const statusResponse = await this.motorRequest(
      'GET',
      `/api/motor/task/${encodeURIComponent(motorId)}`,
      undefined,
      this.motorHttpUrl,
    ).catch((error: unknown) => {
      throw new BadRequestException(`Motor indisponível ao confirmar o deploy: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (!statusResponse.ok) {
      throw new BadRequestException(`Não foi possível validar o status da tarefa (${statusResponse.status}): ${statusResponse.body.slice(0, 200)}`);
    }

    let motorStatus: string | undefined;
    try {
      motorStatus = String((JSON.parse(statusResponse.body) as { status?: unknown }).status ?? '');
    } catch {
      throw new BadRequestException('Motor devolveu uma resposta inválida ao validar o status da tarefa');
    }
    if (motorStatus !== 'completed') {
      throw new BadRequestException(`Só é possível confirmar o deploy de tarefa concluída (status atual: ${motorStatus || 'desconhecido'})`);
    }

    // task-p2-1428 subtarefa 2 (Botão Confirmar Deploy): antes de promover,
    // verificar com o Motor se as entregas da tarefa já estão em produção
    // (GET /api/motor/task/:id/deploy-verification — hierarquia de evidências
    // R5 do TaskDeployVerification). Sem verificação positiva não há promoção:
    // emProducao=false recusa com resumo dos faltantes e nada é gravado;
    // falha do Motor gera erro honesto. Nenhum caminho promove por omissão.
    const verificacaoResponse = await this.motorRequest(
      'GET',
      `/api/motor/task/${encodeURIComponent(motorId)}/deploy-verification`,
      undefined,
      this.motorHttpUrl,
    ).catch((error: unknown) => {
      throw new BadRequestException(`Não foi possível verificar o deploy: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (!verificacaoResponse.ok) {
      let detalhe = verificacaoResponse.body.slice(0, 300);
      try {
        const parsed = JSON.parse(verificacaoResponse.body) as { error?: unknown; message?: unknown };
        if (typeof parsed?.error === 'string' && parsed.error.trim()) detalhe = parsed.error.trim();
        else if (typeof parsed?.message === 'string' && parsed.message.trim()) detalhe = parsed.message.trim();
      } catch { /* mantém trecho bruto do corpo */ }
      throw new BadRequestException(`Não foi possível verificar o deploy (${verificacaoResponse.status}): ${detalhe}`);
    }

    let verificacao: { emProducao?: unknown; evidencias?: unknown; faltantes?: unknown };
    try {
      verificacao = JSON.parse(verificacaoResponse.body) as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Não foi possível verificar o deploy: resposta inválida do motor');
    }
    if (typeof verificacao.emProducao !== 'boolean') {
      throw new BadRequestException('Não foi possível verificar o deploy: verificação sem conclusão do motor');
    }

    const evidencias = Array.isArray(verificacao.evidencias)
      ? (verificacao.evidencias as Array<{ tipo?: string; detalhe?: string }>)
          .filter(e => e && typeof e === 'object' && typeof e.tipo === 'string')
          .map(e => ({ tipo: e.tipo, detalhe: String(e.detalhe ?? '') }))
      : [];

    if (!verificacao.emProducao) {
      const faltantes = Array.isArray(verificacao.faltantes)
        ? (() => {
            // task-1447 subtarefa 1: deduplicar por arquivo|commit|motivo (primeira
            // ocorrência) ANTES do slice — o motor já deduplica desde cacca72d, mas a
            // API consome qualquer versão e a mensagem ficava repetida (incidente
            // confirm-deploy 4× "package.json: conteúdo diverge do ref de produção").
            const vistos = new Set<string>();
            return (verificacao.faltantes as Array<{ arquivo?: string; commit?: string; motivo?: string }>)
              .filter(f => f && typeof f === 'object' && typeof f.motivo === 'string')
              .filter(f => {
                const chave = `${f.arquivo ?? ''}|${f.commit ?? ''}|${f.motivo ?? ''}`;
                if (vistos.has(chave)) return false;
                vistos.add(chave);
                return true;
              })
              .slice(0, 12)
              .map(f => `${f.arquivo || f.commit || '-'}: ${String(f.motivo ?? '').trim()}`.replace(/\s+$/, ''));
          })()
        : [];
      const resumoFaltantes = faltantes.length > 0 ? ` — faltantes: ${faltantes.join('; ')}` : '';
      throw new BadRequestException(`Tarefa ainda não deployada${resumoFaltantes}`);
    }

    const [config] = await db
      .select({ repoPath: projetoMotorConfig.repoPath })
      .from(projetoMotorConfig)
      .where(eq(projetoMotorConfig.projetoId, tarefa.projetoId))
      .limit(1);
    if (!config?.repoPath) throw new BadRequestException('Projeto sem configuração de repositório para registrar o deploy');

    const batchId = `manual-confirm-${randomUUID()}`;
    const now = new Date();
    let realtimeEventId: string | null = null;
    await db.transaction(async (tx) => {
      const [existente] = await tx
        .select({ id: deployRequests.id, status: deployRequests.status })
        .from(deployRequests)
        .where(eq(deployRequests.tarefaId, tarefaId))
        .orderBy(desc(deployRequests.id))
        .limit(1);

      if (existente?.status !== 'succeeded') {
        if (existente) {
          await tx.update(deployRequests).set({
            status: 'succeeded',
            batchId,
            lastError: null,
            finishedAt: now,
            updatedAt: now,
          }).where(eq(deployRequests.id, existente.id));
        } else {
          await tx.insert(deployRequests).values({
            tarefaId,
            repoPath: config.repoPath,
            status: 'succeeded',
            batchId,
            requestedAt: now,
            finishedAt: now,
            updatedAt: now,
          });
        }
        await this.registrarEvento(tx, tarefa, 'deploy_confirmed', ator, 'usuario', { batchId, manual: true, verificacao: { emProducao: true, evidencias } });
      }

      // Publicação realtime no mesmo tx do fato (padrão de criarTarefa):
      // sem isto a bolinha do Mapa só se movia no tick do poller de fallback
      // (30s). O despachar ocorre após o commit, via realtimeBoundary.
      realtimeEventId = randomUUID();
      const [ultimoSeq] = await tx
        .select({ seq: realtimeEventOutbox.perTaskSeq })
        .from(realtimeEventOutbox)
        .where(eq(realtimeEventOutbox.taskId, tarefaId))
        .orderBy(desc(realtimeEventOutbox.perTaskSeq))
        .limit(1);
      await tx.insert(realtimeEventOutbox).values({
        eventId: realtimeEventId,
        taskId: tarefaId,
        sourceTaskId: tarefa.externalId ?? null,
        projectId: REALTIME_TENANT_PROJECT_ID,
        subtaskId: null,
        type: 'task.status.changed',
        previousStatus: 'completed',
        status: 'deployed',
        payload: {
          previousStatus: 'completed',
          status: 'deployed',
          managedProjectId: Number(tarefa.projetoId),
        },
        perTaskSeq: Number(ultimoSeq?.seq ?? 0) + 1,
        deliveryStatus: 'pending',
        attempts: 0,
      });
    });

    if (realtimeEventId && this.realtimeBoundary) {
      await this.realtimeBoundary.despachar(db, tarefaId, [realtimeEventId]);
    }

    return { id: tarefaId, status: 'deployed', batchId, verificacao: { emProducao: true, evidencias }, message: 'Deploy confirmado' };
  }

  /**
   * Solicita ajuste incremental em tarefa deployed/completed.
   * Proxy para o motor-v3 POST /api/motor/task/:id/adjustment.
   */
  async solicitarAjusteTarefa(projeto: ProjetoResumo, tarefaId: number, message: string | undefined) {
    if (!message || !message.trim()) {
      throw new BadRequestException('message é obrigatório');
    }
    const db = await this.dbDoMotor();
    const [tarefa] = await db.select().from(tarefas).where(eq(tarefas.id, tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    const motorId = tarefa.externalId || String(tarefa.id);
    const resp = await this.motorRequest(
      'POST',
      `/api/motor/task/${encodeURIComponent(motorId)}/adjustment`,
      { message: message.trim() },
      this.motorHttpUrl,
    );
    if (!resp.ok) {
      throw new BadRequestException(`Motor rejeitou o ajuste (${resp.status}): ${resp.body.slice(0, 200)}`);
    }
    try {
      return JSON.parse(resp.body) as { ok: boolean; accepted: boolean; generation: number; messageId: string };
    } catch {
      return { ok: true, accepted: true, generation: 0, messageId: '' };
    }
  }

  async atividadeMotor(projeto: ProjetoResumo) {
    const resp = await this.motorRequest('GET', '/api/motor/stats', undefined, this.motorHttpUrl);
    if (!resp.ok) throw new BadRequestException(`Motor indisponível (${resp.status}): ${resp.body.slice(0, 200)}`);
    const payload = JSON.parse(resp.body) as Record<string, unknown>;
    // O contrato histórico de /motor-activity era o retorno direto de /stats.
    // A atividade dos workers chega em um campo aditivo e é projetada no topo
    // para o Mapa, sem remover nem renomear nenhum dado legado.
    const workerActivity = payload.workerActivity;
    if (workerActivity && typeof workerActivity === 'object' && !Array.isArray(workerActivity)) {
      return { ...payload, ...(workerActivity as Record<string, unknown>) };
    }
    return payload;
  }

  async diagnosticoDeploy(projeto: ProjetoResumo) {
    const resp = await this.motorRequest('GET', '/api/motor/deploy-diagnostics', undefined, this.motorHttpUrl);
    // O Motor v3 ainda não expõe o diagnóstico legado de deploy. Isso não
    // deve transformar o carregamento do Mapa de agentes em erro HTTP.
    if (resp.status === 404) {
      return {
        canStart: false,
        pendingRequests: 0,
        reasons: ['Diagnóstico de deploy ainda não disponível no Motor v3.'],
      };
    }
    if (!resp.ok) throw new BadRequestException(`Diagnóstico de deploy indisponível (${resp.status}): ${resp.body.slice(0, 200)}`);
    return JSON.parse(resp.body) as unknown;
  }

  async listarHistoricoTestes(_projeto: ProjetoResumo, filtros: { projetoId?: number; tarefaId?: number; limit?: number; data?: string }) {
    const db = await this.dbDoMotor();
    const limit = Math.min(Math.max(Number(filtros.limit) || 100, 1), 500);
    const where: string[] = [];
    if (filtros.projetoId) where.push(`tr.projeto_id = ${Number(filtros.projetoId)}`);
    if (filtros.tarefaId) where.push(`tr.tarefa_id = ${Number(filtros.tarefaId)}`);
    // Validação estrita do parâmetro de data: aceita somente YYYY-MM-DD
    if (filtros.data !== undefined && filtros.data !== '') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(filtros.data)) {
        throw new BadRequestException(`Parâmetro 'data' inválido: '${filtros.data}'. Formato esperado: YYYY-MM-DD.`);
      }
      const partes = filtros.data.split('-');
      const ano = Number(partes[0]);
      const mes = Number(partes[1]);
      const dia = Number(partes[2]);
      // Validação de data real usando UTC (evita ambiguidade de fuso)
      const dt = new Date(Date.UTC(ano, mes - 1, dia));
      if (dt.getUTCFullYear() !== ano || dt.getUTCMonth() !== mes - 1 || dt.getUTCDate() !== dia) {
        throw new BadRequestException(`Parâmetro 'data' inválido: '${filtros.data}' não é uma data real.`);
      }
      // Converte o dia civil em limites UTC usando o fuso horário configurado.
      // Os timestamps do banco são persistidos em UTC; o filtro deve considerar
      // o dia civil no fuso escolhido pelo usuário.
      const tzInfo = await this.obterTimezoneEfetivo();
      const tz = resolveTimezone(tzInfo.timezone);
      const { inicio, fim } = limitesDoDiaCivilUTC(filtros.data, tz);
      where.push(`tr.started_at >= '${inicio}' AND tr.started_at < '${fim}'`);
    }
    const predicate = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [runs] = await db.execute(sql.raw(`
      SELECT tr.*, pc.nome AS projeto_nome, t.titulo AS tarefa_titulo,
             SUM(tf.classification = 'new') AS new_failure_count,
             SUM(tf.classification = 'pre_existing') AS pre_existing_failure_count,
             SUM(tf.classification = 'resolved') AS resolved_failure_count,
             COUNT(tf.id) AS failure_count
        FROM test_runs tr
        LEFT JOIN projetos_captados pc ON pc.id = tr.projeto_id
        LEFT JOIN tarefas t ON t.id = tr.tarefa_id
        LEFT JOIN test_failures tf ON tf.test_run_id = tr.id
        ${predicate}
       GROUP BY tr.id, pc.nome, t.titulo
       ORDER BY tr.started_at DESC, tr.id DESC
       LIMIT ${limit}
    `));
    // Contagem total sem LIMIT (respeitando os mesmos filtros)
    const [countRows] = await db.execute(sql.raw(`
      SELECT COUNT(*) AS total
        FROM (SELECT tr.id
                FROM test_runs tr
                ${predicate}
               GROUP BY tr.id) AS sub
    `));
    const total = Number((countRows as unknown as Array<{ total: number }>)[0]?.total ?? 0);
    const ids = (runs as unknown as Array<{ id: number }>).map(run => Number(run.id)).filter(Boolean);
    if (ids.length === 0) return { items: [], total };
    const [failures] = await db.execute(sql.raw(`
      SELECT * FROM test_failures WHERE test_run_id IN (${ids.join(',')}) ORDER BY test_run_id DESC, id ASC
    `));
    const byRun = new Map<number, unknown[]>();
    for (const failure of failures as unknown as Array<Record<string, unknown>>) {
      const runId = Number(failure.test_run_id);
      byRun.set(runId, [...(byRun.get(runId) ?? []), failure]);
    }
    return {
      items: (runs as unknown as Array<Record<string, unknown>>).map(run => ({ ...run, failures: byRun.get(Number(run.id)) ?? [] })),
      total,
    };
  }

  // ============================================================================
  // CHAT DA TAREFA
  // ============================================================================

  async listarChatTarefa(projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoMotor();
    
    // Verificar se a tarefa pertence ao projeto
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) {
      throw new NotFoundException('Tarefa não encontrada');
    }

    const mensagens = await db
      .select({
        id: tarefaChats.id,
        tarefaId: tarefaChats.tarefaId,
        role: tarefaChats.role,
        texto: tarefaChats.texto,
        createdAt: tarefaChats.createdAt,
        deliveryId: tarefaChatEntregas.id,
        deliveryState: tarefaChatEntregas.estado,
        deliveryError: tarefaChatEntregas.erro,
      })
      .from(tarefaChats)
      .leftJoin(tarefaChatEntregas, eq(tarefaChatEntregas.mensagemId, tarefaChats.id))
      .where(eq(tarefaChats.tarefaId, tarefaId))
      .orderBy(tarefaChats.createdAt);

    return mensagens.filter((mensagem) => mensagem.texto.trim() !== 'NO_REPLY');
  }

  async adicionarMensagemChatTarefa(
    projeto: ProjetoResumo,
    tarefaId: number,
    texto: string,
    modo: 'normal' | 'solicitar_pausa' = 'normal',
    ator: { id: string; nome: string } = { id: 'usuario', nome: 'usuario' },
  ) {
    // Guarda de tipo (task-p2-1409/2510): o corpo pode chegar sem `texto`
    // (POST com payload ausente). A validação precede qualquer dereferência
    // de `texto.replace` para que a falha seja HTTP 400, nunca TypeError/500.
    if (typeof texto !== 'string' || !texto.trim()) {
      throw new BadRequestException('A mensagem não pode ser vazia');
    }
    const db = await this.dbDoMotor();
    const normalizedText = texto.replace(/\r\n/g, '\n').trim();
    if (!normalizedText) {
      throw new BadRequestException('A mensagem não pode ser vazia');
    }
    if (Array.from(normalizedText).length > 8000) {
      throw new BadRequestException('A mensagem deve conter no máximo 8.000 caracteres');
    }
    if (modo !== 'normal' && modo !== 'solicitar_pausa') {
      throw new BadRequestException('Modo de chat inválido');
    }
    
    // Verificar se a tarefa pertence ao projeto
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) {
      throw new NotFoundException('Tarefa não encontrada');
    }

    const createdAt = new Date();
    const mensagem = await db.transaction(async (tx) => {
      // A resposta só retoma uma análise quando a última intervenção do
      // analista ainda está aguardando esclarecimentos. Esta leitura e a
      // criação do comando pertencem à mesma transação da mensagem do chat.
      const [ultima] = await tx
        .select({ id: tarefaChats.id, role: tarefaChats.role })
        .from(tarefaChats)
        .where(eq(tarefaChats.tarefaId, tarefaId))
        .orderBy(desc(tarefaChats.id))
        .limit(1);
      const [created] = await tx.insert(tarefaChats).values({
        tarefaId, role: 'user', texto: normalizedText, createdAt: new Date(),
      }).$returningId();
      if (!created) throw new BadRequestException('Falha ao criar mensagem');
      await tx.insert(tarefaChatEntregas).values({
        tarefaId, mensagemId: created.id, modo, atorId: ator.id, atorNome: ator.nome,
        estado: 'pending', tentativas: 0, createdAt: new Date(),
      });
      // Limpar o flag de clarificação pendente: a resposta do usuário resolve
      // qualquer pergunta em aberto do analista. O status awaiting_clarification
      // passa a depender exclusivamente de clarification_pending_at IS NOT NULL.
      await tx.update(taskRuntimeFacts)
        .set({ clarificationPendingAt: null, updatedAt: new Date() })
        .where(eq(taskRuntimeFacts.tarefaId, tarefaId));
      const motorId = tarefa.externalId || String(tarefa.id);
      if (ultima?.role === 'analyst') {
        const messageId = randomUUID();
        await tx.insert(motorOutbox).values({
          messageId,
          type: 'TASK_RESUME_REQUESTED',
          taskId: motorId,
          executionId: `clarification-${motorId}-${created.id}`,
          payloadJson: {
            reason: 'clarification_response',
            chatMessageId: created.id,
          },
          timestamp: new Date(),
          correlationId: messageId,
          causationId: `task-chat-${created.id}`,
          status: 'pending',
          attempt: 0,
        });
      }
      // task-p2-1298/2214 (B8): o evento do chat nasce no outbox DENTRO da
      // mesma transação da mensagem (padrão A/B da fronteira). Sem boundary
      // (testes unitários), mantém-se a publicação direta como fallback.
      const eventoId = this.realtimeBoundary
        ? await this.realtimeBoundary.agendarEvento(tx, {
            taskId: tarefaId,
            type: 'task.chat.message.created',
            payload: {
              id: created.id,
              tarefaId,
              role: 'user',
              texto: normalizedText,
              createdAt: createdAt.toISOString(),
              managedProjectId: Number(tarefa.projetoId),
            },
          })
        : null;
      return { ...created, resumeRequested: ultima?.role === 'analyst', eventoId };
    });

    if (!mensagem) {
      throw new BadRequestException('Falha ao criar mensagem');
    }

    if (mensagem.eventoId && this.realtimeBoundary) {
      // task-p2-1298/2214 (B8/B12): publicação em processo somente depois do
      // commit, com marca `published`. Queda entre commit e publicação → o
      // despachante do Motor recupera a linha `pending` (não é mais
      // fire-and-forget); restart da API não re-entrega evento já publicado.
      await this.realtimeBoundary.despachar(db, tarefaId, [mensagem.eventoId], 'gerenteagentes.chat');
    } else {
      try {
        this.realtime?.publicar({
          eventId: randomUUID(),
          occurredAt: createdAt.toISOString(),
          source: 'gerenteagentes.chat',
          // `projectId` roteia o WebSocket do tenant; o projeto gerenciado
          // continua explícito no payload como `managedProjectId`.
          projectId: REALTIME_TENANT_PROJECT_ID,
          taskId: tarefaId,
          type: 'task.chat.message.created',
          payload: {
            id: mensagem.id,
            tarefaId,
            role: 'user',
            texto: normalizedText,
            createdAt: createdAt.toISOString(),
            managedProjectId: Number(tarefa.projetoId),
          },
        });
      } catch (error) {
        this.logger.warn(`Falha ao publicar evento realtime do chat da tarefa ${tarefaId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // Entrega best-effort na sessão já aberta pelo analista. Fica fora do
    // request para uma falha do Console não impedir o registro da mensagem.
    void this.entregarMensagemAoAnalista(tarefa, mensagem.id, normalizedText).catch(async (error) => {
      const erro = String(error instanceof Error ? error.message : error).slice(0, 2000);
      const entregaDb = await this.dbDoMotor().catch(() => undefined);
      await entregaDb?.update(tarefaChatEntregas).set({ estado: 'failed', erro, updatedAt: new Date() })
        .where(eq(tarefaChatEntregas.mensagemId, mensagem.id)).catch(() => undefined);
      this.logger.warn(`Falha na entrega do chat da tarefa ${tarefaId}: ${error instanceof Error ? error.message : String(error)}`);
    });

    return { id: mensagem.id, tarefaId, role: 'user', texto: normalizedText, modo, estado: 'pending', resumeRequested: mensagem.resumeRequested, createdAt };
  }

  private async entregarMensagemAoAnalista(
    tarefa: typeof tarefas.$inferSelect,
    mensagemId: number,
    texto: string,
  ): Promise<void> {
    const db = await this.dbDoMotor();
    // Retomada incremental (task-p2-1040): quando há checkpoint de
    // clarificação pendente, o Motor é o dono da retomada — ele entrega a
    // resposta na mesma sessão do analista com o contrato de análise. A
    // entrega direta aqui concorreria com a retomada na mesma sessão.
    const [checkpointPendente] = await db.select({ id: analysisClarificationCheckpoints.id })
      .from(analysisClarificationCheckpoints)
      .where(and(
        eq(analysisClarificationCheckpoints.tarefaId, tarefa.id),
        eq(analysisClarificationCheckpoints.status, 'awaiting_response'),
      ))
      .limit(1);
    if (checkpointPendente) {
      await db.update(tarefaChatEntregas).set({
        estado: 'cancelled',
        erro: 'Entrega direta ignorada: retomada incremental gerenciada pelo Motor (checkpoint de clarificação pendente)',
        updatedAt: new Date(),
      }).where(eq(tarefaChatEntregas.mensagemId, mensagemId)).catch(() => undefined);
      return;
    }
    const [sessao] = await db.select({
      id: analystTaskSessions.id,
      sessionKey: analystTaskSessions.sessionKey,
      runtimeSessionId: analystTaskSessions.runtimeSessionId,
    }).from(analystTaskSessions)
      .where(eq(analystTaskSessions.tarefaId, tarefa.id))
      .orderBy(desc(analystTaskSessions.executionOrder), desc(analystTaskSessions.id)).limit(1);
    if (!sessao) return;

    const [projeto] = await db.select({ agenteId: projetosCaptados.agenteId })
      .from(projetosCaptados).where(eq(projetosCaptados.id, tarefa.projetoId)).limit(1);
    const [agente] = projeto?.agenteId
      ? await db.select({ openclawAgentId: agentes.openclawAgentId })
        .from(agentes).where(eq(agentes.id, projeto.agenteId)).limit(1)
      : [];
    const agentId = agente?.openclawAgentId;
    if (!agentId) throw new Error('Agente OpenClaw não encontrado para o projeto da tarefa');

    const historyQuery = { sessionKey: sessao.sessionKey, agentId };
    const describeQuery = { key: sessao.sessionKey, agentId };
    const antes = await this.consoleRequest<{ messages?: ConsoleChatMessage[] }>('/api/chat/history', 'GET', historyQuery);
    const sentAt = Date.now();
    await this.consoleRequest('/api/chat/send', 'POST', undefined, {
      sessionKey: sessao.sessionKey, agentId,
      ...(sessao.runtimeSessionId ? { sessionId: sessao.runtimeSessionId } : {}), message: texto,
    });
    await db.update(tarefaChatEntregas).set({
      estado: 'delivered', sessaoChave: sessao.sessionKey, deliveredAt: new Date(), updatedAt: new Date(), erro: null,
    }).where(eq(tarefaChatEntregas.mensagemId, mensagemId));

    const idsAntes = new Set((antes.messages ?? []).map((message) => String(message.id ?? '')));
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await this.consoleRequest('/api/sessions/describe', 'GET', describeQuery).catch(() => undefined);
      const historico = await this.consoleRequest<{ messages?: ConsoleChatMessage[] }>('/api/chat/history', 'GET', historyQuery);
      const resposta = [...(historico.messages ?? [])].reverse().find((message) => {
        if (String(message.role).toLowerCase() !== 'assistant') return false;
        const content = typeof message.content === 'string' ? message.content.trim() : '';
        if (!content || (message.id !== undefined && idsAntes.has(String(message.id)))) return false;
        if (message.id !== undefined) return true;
        const createdAt = typeof message.createdAt === 'number' ? message.createdAt : Date.parse(String(message.createdAt ?? ''));
        return Number.isFinite(createdAt) && createdAt >= sentAt;
      });
      if (resposta) {
        const respostaTexto = String(resposta.content).trim();
        // task-p2-1298/2214 (B8): resposta do analista e evento nascem juntos
        // na mesma transação; publicação em processo só após o commit, com
        // marca `published` (B12). Sem boundary → publicação direta legada.
        const criado = await db.transaction(async (tx) => {
          const [novo] = await tx.insert(tarefaChats).values({ tarefaId: tarefa.id, role: 'analyst', texto: respostaTexto, createdAt: new Date() }).$returningId();
          if (!novo) return null;
          const eventoId = this.realtimeBoundary
            ? await this.realtimeBoundary.agendarEvento(tx, {
                taskId: tarefa.id,
                type: 'task.chat.message.created',
                payload: { id: novo.id, tarefaId: tarefa.id, role: 'analyst', texto: respostaTexto, createdAt: new Date().toISOString(), managedProjectId: Number(tarefa.projetoId) },
              })
            : null;
          return { id: novo.id, eventoId };
        });
        if (criado) {
          if (criado.eventoId && this.realtimeBoundary) {
            await this.realtimeBoundary.despachar(db, tarefa.id, [criado.eventoId], 'gerenteagentes.chat');
          } else {
            const createdAt = new Date();
            try {
              this.realtime?.publicar({
                eventId: randomUUID(), occurredAt: createdAt.toISOString(), source: 'gerenteagentes.chat',
                // Roteamento pelo tenant da Biblioteca; projeto gerenciado no payload.
                projectId: REALTIME_TENANT_PROJECT_ID, taskId: tarefa.id, type: 'task.chat.message.created',
                payload: { id: criado.id, tarefaId: tarefa.id, role: 'analyst', texto: respostaTexto, createdAt: createdAt.toISOString(), managedProjectId: Number(tarefa.projetoId) },
              });
            } catch (error) {
              this.logger.warn(`Falha ao publicar evento realtime da resposta do analista na tarefa ${tarefa.id}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    this.logger.warn(`Timeout de 5 minutos aguardando resposta do analista na tarefa ${tarefa.id}`);
  }

  private consoleRequest<T = unknown>(path: string, method: 'GET' | 'POST', query?: Record<string, string>, body?: Record<string, unknown>): Promise<T> {
    const url = new URL(`${this.consoleUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    const isHttps = url.protocol === 'https:';
    const payload = body ? JSON.stringify(body) : undefined;
    const options: RequestOptions = {
      hostname: url.hostname, port: url.port || (isHttps ? 443 : 80), path: `${url.pathname}${url.search}`, method,
      headers: { Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...(this.consoleToken ? { Authorization: `Bearer ${this.consoleToken}` } : {}) }, timeout: 10000,
    };
    return new Promise((resolve, reject) => {
      const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
        let data = ''; res.setEncoding('utf8'); res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) return reject(new Error(`Console OpenClaw indisponível (${status})`));
          if (!data.trim()) return resolve(undefined as T);
          try { resolve(JSON.parse(data) as T); } catch (error) { reject(new Error(`Resposta inválida do Console: ${error instanceof Error ? error.message : String(error)}`)); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject);
      if (payload) req.write(payload); req.end();
    });
  }

  async retomarInteracaoTarefa(projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoMotor();
    const [tarefa] = await db.select().from(tarefas).where(eq(tarefas.id, tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    const motorId = tarefa.externalId || String(tarefa.id);
    const messageId = randomUUID();
    await db.insert(motorOutbox).values({
      messageId,
      type: 'TASK_RESUME_REQUESTED',
      taskId: motorId,
      executionId: `manual-resume-${motorId}-${messageId}`,
      payloadJson: { reason: 'clarification_response', requestedBy: 'user' },
      timestamp: new Date(),
      correlationId: messageId,
      causationId: null,
      status: 'pending',
      attempt: 0,
    });
    return { ok: true, tarefaId, status: 'ready_to_resume' };
  }

  // ============================================================================
  // CHAT DO PROJETO
  // ============================================================================

  async listarChatProjeto(projeto: ProjetoResumo, projetoCaptadoId: number) {
    const db = await this.dbDoProjeto(projeto);
    
    // Verificar se o projeto pertence ao escopo
    const [projetoCaptado] = await db
      .select()
      .from(projetosCaptados)
      .where(eq(projetosCaptados.id, projetoCaptadoId))
      .limit(1);

    if (!projetoCaptado) {
      throw new NotFoundException('Projeto não encontrado');
    }

    const mensagens = await db
      .select()
      .from(projetoChats)
      .where(eq(projetoChats.projetoId, projetoCaptadoId))
      .orderBy(projetoChats.createdAt);

    return mensagens;
  }

  async adicionarMensagemChatProjeto(
    projeto: ProjetoResumo,
    projetoCaptadoId: number,
    role: string,
    texto: string,
  ) {
    // Guarda de tipo no caminho irmão (task-p2-1409/2510): body incompleto
    // em POST projetos-captados/:id/chat deve responder 400, não estourar
    // TypeError ou erro de insert no banco.
    if (typeof role !== 'string' || !role.trim()) {
      throw new BadRequestException('O role da mensagem é obrigatório');
    }
    if (typeof texto !== 'string' || !texto.trim()) {
      throw new BadRequestException('A mensagem deve conter texto não vazio');
    }
    const db = await this.dbDoProjeto(projeto);
    
    // Verificar se o projeto pertence ao escopo
    const [projetoCaptado] = await db
      .select()
      .from(projetosCaptados)
      .where(eq(projetosCaptados.id, projetoCaptadoId))
      .limit(1);

    if (!projetoCaptado) {
      throw new NotFoundException('Projeto não encontrado');
    }

    const [mensagem] = await db
      .insert(projetoChats)
      .values({
        projetoId: projetoCaptadoId,
        role,
        texto,
        createdAt: new Date(),
      })
      .$returningId();

    if (!mensagem) {
      throw new BadRequestException('Falha ao criar mensagem');
    }

    // Clarificação interativa por projeto: resposta do dono/agente devolve a
    // geração mais recente para `pending`, de onde o fluxo de geração retoma.
    if (role === 'user') {
      const [geracao] = await db
        .select()
        .from(geracoesProjeto)
        .where(eq(geracoesProjeto.projetoId, projetoCaptadoId))
        .orderBy(desc(geracoesProjeto.createdAt))
        .limit(1);
      if (geracao && geracao.status === 'awaiting_clarification') {
        await db
          .update(geracoesProjeto)
          .set({ status: 'pending', updatedAt: new Date() })
          .where(eq(geracoesProjeto.id, geracao.id));
      }
    }

    return { id: mensagem.id, projetoId: projetoCaptadoId, role, texto, createdAt: new Date() };
  }

  /**
   * Clarificação interativa por projeto: registra as perguntas do analista no
   * chat do projeto e marca a geração mais recente como
   * `awaiting_clarification`. Quando a resposta chegar via chat (role user),
   * a geração volta para `pending` (ver adicionarMensagemChatProjeto).
   */
  async registrarClarificacaoProjeto(
    projeto: ProjetoResumo,
    projetoCaptadoId: number,
    resumo: string,
    perguntas: string[],
  ) {
    const db = await this.dbDoProjeto(projeto);

    const [projetoCaptado] = await db
      .select()
      .from(projetosCaptados)
      .where(eq(projetosCaptados.id, projetoCaptadoId))
      .limit(1);

    if (!projetoCaptado) {
      throw new NotFoundException('Projeto não encontrado');
    }

    const [geracao] = await db
      .select()
      .from(geracoesProjeto)
      .where(eq(geracoesProjeto.projetoId, projetoCaptadoId))
      .orderBy(desc(geracoesProjeto.createdAt))
      .limit(1);

    if (!geracao) {
      throw new NotFoundException('Nenhuma geração em andamento para este projeto');
    }

    const limpas = perguntas.map((p) => String(p).trim()).filter(Boolean);
    if (limpas.length === 0) {
      throw new BadRequestException('Lista de perguntas vazia');
    }

    const linhas: string[] = ['🤔 O analista precisa de esclarecimentos antes de gerar as tarefas.', ''];
    if (resumo && resumo.trim()) {
      linhas.push('Entendimento atual: ' + resumo.trim(), '');
    }
    limpas.forEach((pergunta, indice) => linhas.push(`${indice + 1}) ${pergunta}`));
    linhas.push('', 'Responda neste chat para continuar (ex.: "1: resposta; 2: resposta").');

    await db.insert(projetoChats).values({
      projetoId: projetoCaptadoId,
      role: 'analyst',
      texto: linhas.join('\n'),
      createdAt: new Date(),
    });

    await db
      .update(geracoesProjeto)
      .set({ status: 'awaiting_clarification', updatedAt: new Date() })
      .where(eq(geracoesProjeto.id, geracao.id));

    // Notificação Telegram da transição (Geração Macro F2, task-p2-1057):
    // best-effort — falha de rede/Telegram nunca reverte o awaiting_clarification.
    try {
      await this.geracaoNotifier.notifyAwaitingClarification({
        nome: String(projetoCaptado.nome ?? ''),
        slug: String(projetoCaptado.slug ?? ''),
        resumo,
        perguntas: limpas.length,
      });
    } catch (error) {
      this.logger.warn(
        `Notificação Telegram da clarificação (geração ${geracao.id}) falhou — transição mantida: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    return { ok: true, geracaoId: geracao.id, status: 'awaiting_clarification', perguntas: limpas };
  }

  // ============================================================================
  // GERAÇÃO MACRO (START DO PROJETO)
  // ============================================================================

  /**
   * Cria a geração macro inicial do projeto (trilho B da proposta §2).
   * Idempotente: se já existe geração ativa (pending | running |
   * awaiting_clarification | awaiting_approval), retorna a existente sem
   * duplicar — chamadas repetidas do botão "Executar projeto" ou do endpoint
   * /start não criam duas gerações.
   */
  async iniciarGeracaoProjeto(projeto: ProjetoResumo, projetoCaptadoId: number) {
    const db = await this.dbDoProjeto(projeto);
    
    // Verificar se o projeto pertence ao escopo
    const [projetoCaptado] = await db
      .select()
      .from(projetosCaptados)
      .where(eq(projetosCaptados.id, projetoCaptadoId))
      .limit(1);

    if (!projetoCaptado) {
      throw new NotFoundException('Projeto não encontrado');
    }

    // Idempotência: geração ativa existente é reutilizada.
    const [ativa] = await db
      .select({ id: geracoesProjeto.id, status: geracoesProjeto.status })
      .from(geracoesProjeto)
      .where(
        and(
          eq(geracoesProjeto.projetoId, projetoCaptadoId),
          inArray(geracoesProjeto.status, STATUS_GERACAO_ATIVA),
        ),
      )
      .orderBy(desc(geracoesProjeto.id))
      .limit(1);
    if (ativa) {
      return {
        geracaoId: ativa.id,
        status: ativa.status,
        nova: false,
        message: 'Já existe geração ativa para o projeto — nenhuma geração foi duplicada',
      };
    }

    // Criar registro de geração
    const [geracao] = await db
      .insert(geracoesProjeto)
      .values({
        projetoId: projetoCaptadoId,
        status: 'pending',
        briefing: `Gerar tarefas macro para o projeto: ${projetoCaptado.nome}`,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .$returningId();

    if (!geracao) {
      throw new BadRequestException('Falha ao criar geração');
    }

    return {
      geracaoId: geracao.id,
      status: 'pending',
      nova: true,
      message: 'Geração de tarefas iniciada',
    };
  }

  async listarGeracoesProjeto(projeto: ProjetoResumo, projetoCaptadoId: number) {
    const db = await this.dbDoProjeto(projeto);
    
    // Verificar se o projeto pertence ao escopo
    const [projetoCaptado] = await db
      .select()
      .from(projetosCaptados)
      .where(eq(projetosCaptados.id, projetoCaptadoId))
      .limit(1);

    if (!projetoCaptado) {
      throw new NotFoundException('Projeto não encontrado');
    }

    const geracoes = await db
      .select()
      .from(geracoesProjeto)
      .where(eq(geracoesProjeto.projetoId, projetoCaptadoId))
      .orderBy(desc(geracoesProjeto.createdAt));

    return geracoes;
  }

  /**
   * Aprovação humana do plano da Geração Macro
   * (docs/PROPOSTA-GERACAO-MACRO-TAREFAS.md §3.2/§4).
   *
   * Transação única por decisão:
   * - approve: valida o plano (planoEditado opcional — re-salvo em tasks),
   *   materializa as tarefas em ordem topológica linear com idempotência por
   *   external_id `macro-<slug>-<n>`, roteia por executor, grava ESPEC-CRUD.md,
   *   persiste lacunasBiblioteca (status='aberta'), generation → 'approved'
   *   com ids/títulos no json tasks, mensagem no chat do projeto e
   *   eventos/outbox por tarefa (feed operacional);
   * - reject: generation → 'rejected'; nenhuma tarefa é criada;
   * - revise: generation → 'running' com feedback gravado (migration 0098);
   *   sem worker/lease, o GenerationClaimReconciler a devolve para 'pending'
   *   e o ProjectGenerationWorker reprocessa com o feedback.
   */
  async aprovarGeracaoProjeto(
    projeto: ProjetoResumo,
    projetoCaptadoId: number,
    geracaoId: number,
    input: {
      decisao: 'approve' | 'reject' | 'revise';
      comentario?: string | null;
      planoEditado?: unknown;
      ator?: string;
    },
  ) {
    const decisoes: readonly string[] = ['approve', 'reject', 'revise'];
    const decisao = input?.decisao;
    if (!decisao || !decisoes.includes(decisao)) {
      throw new BadRequestException("decisao deve ser 'approve', 'reject' ou 'revise'");
    }
    const db = await this.dbDoProjeto(projeto);

    const [projetoCaptado] = await db
      .select()
      .from(projetosCaptados)
      .where(eq(projetosCaptados.id, projetoCaptadoId))
      .limit(1);
    if (!projetoCaptado) throw new NotFoundException('Projeto não encontrado');

    const [geracao] = await db
      .select()
      .from(geracoesProjeto)
      .where(and(eq(geracoesProjeto.id, geracaoId), eq(geracoesProjeto.projetoId, projetoCaptadoId)))
      .limit(1);
    if (!geracao) throw new NotFoundException('Geração não encontrada para este projeto');
    if (geracao.status !== 'awaiting_approval') {
      throw new ConflictException(
        `Geração ${geracaoId} não está aguardando aprovação (status='${geracao.status}')`,
      );
    }

    const ator = input.ator?.trim() || 'usuario';
    const comentario = (input.comentario ?? '').trim();
    const agora = new Date();

    if (decisao === 'revise') {
      if (!comentario) {
        throw new BadRequestException('decisao=revise exige comentario (feedback para a nova rodada do analista)');
      }
      await db.transaction(async (tx: any) => {
        await tx
          .update(geracoesProjeto)
          .set({
            status: 'running',
            feedback: comentario,
            // Claim liberado: sem worker/lease, o reconciliador devolve para
            // 'pending' e o worker roda a nova rodada com o feedback.
            workerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            updatedAt: agora,
          })
          .where(eq(geracoesProjeto.id, geracao.id));
        await tx.insert(projetoChats).values({
          projetoId: projetoCaptadoId,
          role: 'system',
          texto: `🔁 Revisão solicitada no plano da geração #${geracaoId} por ${ator}: ${comentario}`,
          createdAt: agora,
        });
      });
      return { ok: true, geracaoId, decisao, status: 'running', feedback: comentario };
    }

    if (decisao === 'reject') {
      await db.transaction(async (tx: any) => {
        await tx
          .update(geracoesProjeto)
          .set({
            status: 'rejected',
            workerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            ...(comentario ? { feedback: comentario } : {}),
            updatedAt: agora,
          })
          .where(eq(geracoesProjeto.id, geracao.id));
        await tx.insert(projetoChats).values({
          projetoId: projetoCaptadoId,
          role: 'system',
          texto: `❌ Plano da geração #${geracaoId} rejeitado por ${ator}.${comentario ? ` Motivo: ${comentario}` : ''} Nenhuma tarefa foi criada.`,
          createdAt: agora,
        });
      });
      return { ok: true, geracaoId, decisao, status: 'rejected', tarefasCriadas: 0 };
    }

    // ---- approve: validação do plano (§5) + materialização (§4) ----
    const planoBruto =
      input.planoEditado !== undefined && input.planoEditado !== null ? input.planoEditado : geracao.tasks;
    let plano: MacroPlanoValidado;
    try {
      plano = validarPlanoMacro(planoBruto);
    } catch (error) {
      const mensagem = error instanceof Error ? error.message.replace(/^plano_invalido:\s*/, '') : String(error);
      throw new UnprocessableEntityException(`Plano macro inválido: ${mensagem}`);
    }

    // Cabeça da cadeia nasce com auto_start=true (incidente 27/11/2026): plano
    // aprovado inicia sem intervenção manual; demais tarefas mantêm o plano.
    const ordenadas = normalizarCabecaMacroAutoStart(ordenarTarefasMacro(plano.tarefas));
    const slug = String(projetoCaptado.slug);
    const externalIds = ordenadas.map((_tarefa, indice) => externalIdMacroTarefa(slug, indice + 1));

    // Roteamento por executor (§4) — corrigido no incidente NicaPetShop
    // (2026-12-16): o plano materializa SEMPRE no projeto de origem
    // (projetoCaptadoId), independentemente do executor declarado. O lookup de
    // 'biblioteca-global' permanece apenas como VALIDAÇÃO DE EXISTÊNCIA do
    // executor (422 quando o plano cita um executor inexistente) — não
    // redireciona mais tarefas para outro projeto: o projeto de origem fica
    // cego quando seu plano vive em outro projeto (Mapa de agentes, limites de
    // capacidade e chat da tarefa no projeto errado). A origem explícita fica
    // gravada em tarefas.origem_projeto_id.
    const precisaBiblioteca = ordenadas.some((tarefa) => tarefa.executor === 'biblioteca-global');
    if (precisaBiblioteca) {
      const [biblioteca] = await db
        .select({ id: projetosCaptados.id, slug: projetosCaptados.slug, ativo: projetosCaptados.ativo })
        .from(projetosCaptados)
        .where(eq(projetosCaptados.slug, 'biblioteca-global'))
        .limit(1);
      if (!biblioteca) {
        throw new UnprocessableEntityException(
          'Projeto executor "biblioteca-global" não encontrado em projetos_captados — impossível materializar as tarefas do plano',
        );
      }
    }

    // Idempotência (§4): external_ids já existentes são reutilizados — uma
    // aprovação duplicada/retentada não duplica tarefas (unique em tarefas.external_id).
    const existentes = await db
      .select({
        id: tarefas.id,
        externalId: tarefas.externalId,
        projetoId: tarefas.projetoId,
        titulo: tarefas.titulo,
        // task-p2-1363 (subtarefa 3): necessário para o vínculo idempotente
        // (set-if-null) em tarefas reutilizadas por reaprovação.
        funcionalidadeId: tarefas.funcionalidadeId,
      })
      .from(tarefas)
      .where(inArray(tarefas.externalId, externalIds));
    const porExternalId = new Map(
      (existentes as any[]).map((row) => [String(row.externalId), row]),
    );

    const dirDocs = await this.resolverDirDocsProjetoCaptado(db, projetoCaptadoId, slug);

    const resultado = await db.transaction(async (tx: any) => {
      const materializadas: Array<Record<string, unknown>> = [];
      const despachosRealtime: Array<{ tarefaId: number; eventId: string }> = [];
      let anteriorId: number | null = null;
      let criadas = 0;
      let reutilizadas = 0;

      // task-p2-1363 (subtarefa 3): agrupamento opcional do plano em
      // funcionalidades (entidade GF1). Upsert idempotente ANTES do loop de
      // tarefas, na MESMA transação — falha no meio não deixa funcionalidade
      // órfã nem tarefa sem grupo. Plano legado sem funcionalidades não toca
      // na tabela (fluxo atual intacto, tarefas nascem avulsas).
      const funcsPlano = plano.funcionalidades ?? [];
      const funcionalidadeIdPorSlug = new Map<string, number>();
      const tarefasPorFuncionalidade = new Map<string, number>();
      if (funcsPlano.length > 0) {
        const existentesFunc = await tx
          .select({ id: funcionalidades.id, slug: funcionalidades.slug })
          .from(funcionalidades)
          .where(
            and(
              eq(funcionalidades.projectSlug, slug),
              inArray(funcionalidades.slug, funcsPlano.map((item) => item.slug)),
            ),
          );
        for (const row of existentesFunc as Array<Record<string, unknown>>) {
          funcionalidadeIdPorSlug.set(String(row.slug), Number(row.id));
        }
        for (const func of funcsPlano) {
          // Existente → reutilizar: não altera nome/descrição e não reseta
          // deployAutorizado/status (decisão humana — D10).
          if (funcionalidadeIdPorSlug.has(func.slug)) continue;
          const insertFunc: any = await tx.insert(funcionalidades).values({
            projectSlug: slug,
            slug: func.slug,
            nome: truncarTexto(func.nome, 200),
            descricao: func.descricao ?? null,
            baseBranch: 'base-desenvolvimento',
            status: 'em_andamento',
            // Autorização de deploy continua sendo decisão humana: a
            // materialização NUNCA a liga.
            deployAutorizado: false,
          });
          funcionalidadeIdPorSlug.set(func.slug, Number(insertFunc[0].insertId));
        }
        for (const tarefaPlano of ordenadas) {
          if (tarefaPlano.funcionalidade) {
            tarefasPorFuncionalidade.set(
              tarefaPlano.funcionalidade,
              (tarefasPorFuncionalidade.get(tarefaPlano.funcionalidade) ?? 0) + 1,
            );
          }
        }
      }

      for (let indice = 0; indice < ordenadas.length; indice += 1) {
        const tarefaPlano = ordenadas[indice]!;
        const externalId = externalIds[indice]!;
        // Toda tarefa do plano pertence ao projeto de origem — o executor
        // (inclusive 'biblioteca-global' no monorepo) apenas declara QUEM
        // executa, nunca PARA ONDE a tarefa é alocada.
        const projetoIdAlvo = projetoCaptadoId;
        const existente = porExternalId.get(externalId);
        if (existente) {
          reutilizadas += 1;
          anteriorId = Number(existente.id);
          // Reaprovação (task-p2-1363/2401): garante o vínculo da funcionalidade
          // em tarefas reutilizadas apenas quando ele ainda é NULL — vínculo
          // manual existente nunca é sobrescrito (a cláusula isNull protege a
          // race; o pré-check lido do banco torna o comportamento auditável).
          const funcIdVinculo = tarefaPlano.funcionalidade
            ? funcionalidadeIdPorSlug.get(tarefaPlano.funcionalidade)
            : undefined;
          if (funcIdVinculo != null && existente.funcionalidadeId == null) {
            await tx
              .update(tarefas)
              .set({ funcionalidadeId: funcIdVinculo })
              .where(and(eq(tarefas.id, anteriorId), isNull(tarefas.funcionalidadeId)));
          }
          materializadas.push({
            id: anteriorId,
            externalId,
            titulo: existente.titulo,
            executor: tarefaPlano.executor,
            projetoId: Number(existente.projetoId),
            criada: false,
          });
          continue;
        }
        const titulo = truncarTexto(tarefaPlano.titulo, 200);
        const descricao = montarDescricaoTarefaMacro({
          tarefa: tarefaPlano,
          posicao: indice + 1,
          total: ordenadas.length,
          slug,
          projetoNome: String(projetoCaptado.nome),
          geracaoId: geracao.id,
        });
        const insertResult: any = await tx.insert(tarefas).values({
          projetoId: projetoIdAlvo,
          // Projeto de origem explícito (migration 0139): preserva o vínculo
          // plano↔origem mesmo quando o executor é de outro projeto.
          origemProjetoId: projetoCaptadoId,
          titulo,
          descricao,
          tipo: 'desenvolvimento',
          externalId,
          // Cadeia topológica linear (§4/§7 risco 4): cada tarefa depende da
          // anterior na ordem materializada.
          dependsOnTaskId: anteriorId,
          autoStart: tarefaPlano.auto_start,
          // Plano aprovado = tarefas enfileiradas: não nascem pausadas; o gate
          // de setup (retenção de auto_start) e as dependências ordenam o despacho.
          pausedAt: null,
          // task-p2-1363 (subtarefa 3): vínculo com a funcionalidade do plano
          // (NULL em planos legados/avulsos — tarefa nasce avulsa).
          funcionalidadeId: tarefaPlano.funcionalidade
            ? funcionalidadeIdPorSlug.get(tarefaPlano.funcionalidade) ?? null
            : null,
          planCoverage: {
            geracaoId: geracao.id,
            seq: tarefaPlano.seq,
            executor: tarefaPlano.executor,
            risco: tarefaPlano.risco,
            requisitos: tarefaPlano.requisitos,
            // Auditoria (task-p2-1363/2401): slug da funcionalidade declarada.
            funcionalidade: tarefaPlano.funcionalidade ?? null,
          },
        });
        const tarefaId = Number(insertResult[0].insertId);
        if (anteriorId != null) {
          await tx.insert(tarefaDependencias).values({ tarefaId, dependeDeTarefaId: anteriorId });
        }
        await this.registrarEvento(tx, { id: tarefaId, externalId }, 'created', ator, 'usuario', {
          tipo: 'desenvolvimento',
          macro: true,
          geracaoId: geracao.id,
          executor: tarefaPlano.executor,
          // task-p2-1363 (subtarefa 3): o evento 'created' reflete o agrupamento.
          funcionalidade: tarefaPlano.funcionalidade ?? null,
        });

        // Padrão criarTarefa: TASK_CREATED no motor_outbox na mesma transação
        // (OutboxPublisher publica após o commit) + realtime outbox por tarefa.
        const messageId = randomUUID();
        await tx.insert(motorOutbox).values({
          messageId,
          type: 'TASK_CREATED',
          taskId: externalId,
          executionId: `exec-${externalId}-${messageId}`,
          payloadJson: {
            taskId: externalId,
            taskDatabaseId: tarefaId,
            managedProjectId: projetoIdAlvo,
            status: 'planned',
            paused: false,
            macro: true,
            geracaoId: geracao.id,
          },
          timestamp: agora,
          correlationId: messageId,
          causationId: null,
          status: 'pending',
          attempt: 0,
        });
        const realtimeEventId = randomUUID();
        await tx.insert(realtimeEventOutbox).values({
          eventId: realtimeEventId,
          taskId: tarefaId,
          sourceTaskId: externalId,
          projectId: Number(projeto.id),
          subtaskId: null,
          type: 'task.created',
          previousStatus: null,
          status: 'planned',
          payload: {
            title: titulo,
            descricao,
            status: 'planned',
            tipo: 'desenvolvimento',
            managedProjectId: projetoIdAlvo,
          },
          perTaskSeq: 1,
          deliveryStatus: 'pending',
          attempts: 0,
        });
        despachosRealtime.push({ tarefaId, eventId: realtimeEventId });
        anteriorId = tarefaId;
        criadas += 1;
        materializadas.push({
          id: tarefaId,
          externalId,
          titulo,
          executor: tarefaPlano.executor,
          projetoId: projetoIdAlvo,
          criada: true,
        });
      }

      // Lacunas da biblioteca (§4): histórico acumulativo, idempotente por geração.
      const [lacunaExistente] = await tx
        .select({ id: lacunasBiblioteca.id })
        .from(lacunasBiblioteca)
        .where(eq(lacunasBiblioteca.geracaoId, geracao.id))
        .limit(1);
      let lacunasRegistradas = 0;
      if (!lacunaExistente) {
        for (const lacuna of plano.lacunasBiblioteca) {
          await tx.insert(lacunasBiblioteca).values({
            projetoId: projetoCaptadoId,
            geracaoId: geracao.id,
            reqId: lacuna.req ? truncarTexto(lacuna.req, 50) : null,
            funcionalidade: truncarTexto(lacuna.funcionalidade, 300),
            contexto: lacuna.contexto ?? null,
            status: 'aberta',
          });
          lacunasRegistradas += 1;
        }
      }

      // ESPEC-CRUD.md (§4) — artefato melhor-esforço dentro da transação:
      // falha de fs não desfaz a materialização (pode ser regravado); o erro
      // fica no log e na resposta.
      let especCrud: { gravado: boolean; caminho: string | null; erro?: string } = {
        gravado: false,
        caminho: dirDocs ? `${dirDocs}/ESPEC-CRUD.md` : null,
      };
      if (dirDocs) {
        try {
          const { mkdir, writeFile } = await import('node:fs/promises');
          const conteudo = montarConteudoEspecCrud({
            projetoNome: String(projetoCaptado.nome),
            slug,
            geracaoId: geracao.id,
            plano,
            aprovadoEm: agora,
          });
          await mkdir(dirDocs, { recursive: true });
          await writeFile(`${dirDocs}/ESPEC-CRUD.md`, conteudo, 'utf-8');
          especCrud = { gravado: true, caminho: `${dirDocs}/ESPEC-CRUD.md` };
        } catch (error) {
          const mensagem = error instanceof Error ? error.message : String(error);
          this.logger.error(
            `Falha ao gravar ESPEC-CRUD.md do projeto ${slug} (geração ${geracao.id}): ${mensagem}`,
          );
          especCrud = { gravado: false, caminho: especCrud.caminho, erro: mensagem };
        }
      }

      // Geração → approved com a materialização (ids/títulos) no json tasks.
      await tx
        .update(geracoesProjeto)
        .set({
          status: 'approved',
          tasks: {
            ...plano,
            materializacao: {
              aprovadoEm: agora.toISOString(),
              aprovadoPor: ator,
              ...(comentario ? { comentario } : {}),
              tarefas: materializadas,
            },
          },
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          erro: null,
          updatedAt: agora,
        })
        .where(eq(geracoesProjeto.id, geracao.id));

      await tx.insert(projetoChats).values({
        projetoId: projetoCaptadoId,
        role: 'system',
        texto: [
          `✅ Plano aprovado (geração #${geracao.id}) — ${materializadas.length} tarefas macro materializadas (${criadas} criadas, ${reutilizadas} já existiam).`,
          ...materializadas.map((item) => `- ${item.externalId}: ${item.titulo} [${item.executor}]`),
          funcsPlano.length > 0
            ? `📦 Agrupamento: ${ordenadas.length} tarefas em ${funcsPlano.length} funcionalidades: ${funcsPlano
                .map((item) => `${item.slug} (${tarefasPorFuncionalidade.get(item.slug) ?? 0} tarefa(s))`)
                .join('; ')}.`
            : '',
          lacunasRegistradas > 0 ? `Lacunas da biblioteca registradas: ${lacunasRegistradas}.` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        createdAt: agora,
      });

      return { materializadas, despachosRealtime, criadas, reutilizadas, lacunasRegistradas, especCrud };
    });

    for (const despacho of resultado.despachosRealtime) {
      if (this.realtimeBoundary) {
        await this.realtimeBoundary.despachar(db, despacho.tarefaId, [despacho.eventId]);
      }
    }

    return {
      ok: true,
      geracaoId: geracao.id,
      decisao,
      status: 'approved',
      tarefasCriadas: resultado.criadas,
      tarefasReutilizadas: resultado.reutilizadas,
      tarefas: resultado.materializadas,
      lacunasRegistradas: resultado.lacunasRegistradas,
      especCrud: resultado.especCrud,
    };
  }

  /**
   * Diretório de documentação do projeto captado no monorepo
   * (projects/<slug>/docs). Prefere projeto_motor_config.repo_path — que
   * aponta para projects/<slug> (mesma convenção do loadProjectDocs do
   * ProjectGenerationWorker); na ausência, resolve a raiz do monorepo pelos
   * mesmos candidatos do loadCatalogoCapacidades.
   */
  private async resolverDirDocsProjetoCaptado(
    db: any,
    projetoCaptadoId: number,
    slug: string,
  ): Promise<string | null> {
    const { resolve } = await import('node:path');
    const [config] = await db
      .select({ repoPath: projetoMotorConfig.repoPath })
      .from(projetoMotorConfig)
      .where(eq(projetoMotorConfig.projetoId, projetoCaptadoId))
      .limit(1);
    if (config?.repoPath && String(config.repoPath).trim()) {
      return resolve(String(config.repoPath).trim(), 'docs');
    }
    const { existsSync } = await import('node:fs');
    const candidatos = [
      this.configService.get<string>('MOTOR_REPO_ROOT_CONTAINER'),
      process.env.MOTOR_REPO_ROOT_CONTAINER,
      process.env.REPO_PATH,
      '/data/workspace/projects/codigofonte/biblioteca-global',
      '/app',
    ].filter((candidato): candidato is string => Boolean(candidato && String(candidato).trim()));
    for (const candidato of candidatos) {
      if (existsSync(resolve(candidato, 'projects', slug))) {
        return resolve(candidato, 'projects', slug, 'docs');
      }
    }
    return candidatos.length > 0 ? resolve(candidatos[0]!, 'projects', slug, 'docs') : null;
  }

  // ============================================================================
  // SUBTAREFAS
  // ============================================================================

  /**
   * Detail da tarefa NO MOTOR (proxy): task + subtasks + events + currentSubTask.
   * O motor é a fonte da verdade da execução; a tabela `sub_task` do motor é
   * separada da tabela `subtarefas` da biblioteca (Fase 3 ainda não sincroniza).
   */
  async motorDetailTarefa(projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);
    if (!tarefa) {
      throw new NotFoundException('Tarefa não encontrada');
    }
    // Projeto de origem (roteador-macro-executor, subtarefa 3): coluna
    // `origem_projeto_id` com fallback de slug via external_id para linhas
    // históricas (setup-<slug> no projeto do executor, macro-<slug>-<n>).
    const origem = (await this.resolverOrigemProjetoPorIds([{
      projetoId: Number(tarefa.projetoId),
      origemProjetoId: tarefa.origemProjetoId,
      externalId: tarefa.externalId,
    }])).get(Number(tarefa.projetoId)) ?? {
      origemProjetoId: null,
      origemProjetoSlug: null,
      origemProjetoNome: null,
      origemDivergente: false,
    };
    // Dependências da tarefa para o resumo do mapa: vínculos N:N em
    // `tarefa_dependencias` unidos à coluna legada `tarefas.depends_on_task_id`,
    // deduplicados e sem auto-referência (mesmo padrão de
    // listarTarefasComStatusCalculado). Títulos via select em `tarefas`.
    // `tarefas.status` foi removida (migration 0030); o status do banco das
    // tarefas depende é a última transição em `tarefas_status_historico`.
    const ligacoesDependencia = await db
      .select({ dependeDeTarefaId: tarefaDependencias.dependeDeTarefaId })
      .from(tarefaDependencias)
      .where(eq(tarefaDependencias.tarefaId, tarefaId));
    const dependenciasIds = [...new Set([
      ...(tarefa.dependsOnTaskId == null ? [] : [Number(tarefa.dependsOnTaskId)]),
      ...ligacoesDependencia.map((l) => Number(l.dependeDeTarefaId)),
    ].filter((id) => Number.isSafeInteger(id) && id > 0 && id !== tarefaId))].sort((a, b) => a - b);
    let dependencias: Array<{ id: number; titulo: string; status: string }> = [];
    if (dependenciasIds.length > 0) {
      const dependenciasTarefas = await db
        .select({ id: tarefas.id, titulo: tarefas.titulo })
        .from(tarefas)
        .where(inArray(tarefas.id, dependenciasIds));
      const [statusDependencias] = await db.execute(sql`
        SELECT h.tarefa_id AS taskId, h.status_novo AS status
          FROM tarefas_status_historico h
         WHERE h.id = (SELECT MAX(h2.id) FROM tarefas_status_historico h2
                        WHERE h2.tarefa_id = h.tarefa_id)
           AND h.tarefa_id IN (${sql.join(dependenciasIds.map((id) => sql`${id}`), sql`, `)})
      `);
      const statusPorDependencia = new Map<number, string>(
        (statusDependencias as unknown as Array<{ taskId: number | string; status: string | null }>).map((linha) => [
          Number(linha.taskId),
          linha.status ?? 'planned',
        ]),
      );
      dependencias = dependenciasTarefas
        .sort((a, b) => Number(a.id) - Number(b.id))
        .map((t) => ({ id: Number(t.id), titulo: t.titulo, status: statusPorDependencia.get(Number(t.id)) ?? 'planned' }));
    }
    const motorId = tarefa.externalId || String(tarefa.id);
    try {
      const resp = await this.motorRequest(
        'GET',
        `/api/motor/task/${encodeURIComponent(motorId)}`,
        undefined,
        this.motorHttpUrl,
      );
      if (resp.status === 404) {
        return { motorId, exists: false, message: 'Tarefa ainda não foi enviada ao motor (clique em Iniciar).' };
      }
      if (!resp.ok) {
        throw new BadRequestException(`Motor retornou ${resp.status}: ${resp.body.slice(0, 200)}`);
      }
      const motorTask = JSON.parse(resp.body) as {
        id?: string;
        title?: string;
        status?: string;
        description?: string;
        errorMessage?: string;
        subtasks?: Array<{
          seq?: number;
          workspaceBranch?: string | null;
          workspaceCommitSha?: string | null;
          deliveryHistory?: Array<{
            id: number;
            deliverNumber: number;
            model: string | null;
            eventType: string;
            reason: string | null;
            createdAt: string;
          }>;
        }>;
        ultimoBloqueio?: {
          kind?: string;
          excerpt?: string;
          blockedAt?: string;
          subtaskId?: number | null;
        } | null;
        promotionConflictAnalysis?: {
          status: string;
          confidence: string | null;
          recommendation: string | null;
          report: string | null;
          errorMessage: string | null;
          conflictFiles: string[];
          attempts: number;
          updatedAt: string;
        } | null;
        recoveryEligibility?: unknown;
        capacityWait?: unknown;
      };
      
      // Busca subtarefas do banco de dados (mesma tabela projeto_640.subtarefas
      // que o motor usa; mantém IDs reais para edição na tela)
      const subtarefasList = await db
        .select({
          id: subtarefas.id,
          seq: subtarefas.seq,
          titulo: subtarefas.titulo,
          status: subtarefas.status,
          deliverCount: subtarefas.deliverCount,
          resultado: subtarefas.resultado,
          scope: subtarefas.scope,
          acceptanceCriteria: subtarefas.acceptanceCriteria,
          workspaceStatus: subtarefas.workspaceStatus,
          workspaceBranch: subtarefas.workspaceBranch,
          workspaceCommitSha: subtarefas.workspaceCommitSha,
          correctionForSubtaskId: subtarefas.correctionForSubtaskId,
          // Contador cumulativo de execuções (migration 0147) — exposto no
          // detalhe da tarefa / Mapa de agentes para o operador ver o total.
          tentativas: subtarefas.tentativas,
        })
        .from(subtarefas)
        .where(eq(subtarefas.tarefaId, tarefaId))
        .orderBy(subtarefas.seq);

      // `bloqueios` é a fonte canônica para bloqueios. Só os ainda ativos e
      // associados explicitamente a uma subtarefa devem aparecer no seu item;
      // bloqueios da tarefa (subtarefa_id NULL) não pertencem a nenhuma delas.
      const bloqueiosAtivos = await db
        .select({
          subtarefaId: bloqueios.subtarefaId,
          reason: bloqueios.blockReason,
          command: bloqueios.blockCommand,
          exitCode: bloqueios.blockExitCode,
          excerpt: bloqueios.blockExcerpt,
        })
        .from(bloqueios)
        .where(and(
          eq(bloqueios.tarefaId, tarefaId),
          isNull(bloqueios.resolvedAt),
        ))
        .orderBy(desc(bloqueios.blockedAt), desc(bloqueios.createdAt));
      const bloqueioAtivoPorSubtarefa = new Map<number, typeof bloqueiosAtivos[number]>();
      for (const bloqueio of bloqueiosAtivos) {
        if (bloqueio.subtarefaId != null && !bloqueioAtivoPorSubtarefa.has(bloqueio.subtarefaId)) {
          bloqueioAtivoPorSubtarefa.set(bloqueio.subtarefaId, bloqueio);
        }
      }
      
      // Monta mapa de deliveryHistory vindo do motor (pass-through por seq)
      const motorHistoryBySeq = new Map<number, Array<{
        id: number;
        deliverNumber: number;
        model: string | null;
        eventType: string;
        reason: string | null;
        createdAt: string;
      }>>();
      for (const ms of motorTask.subtasks ?? []) {
        if (ms.seq != null && Array.isArray(ms.deliveryHistory)) {
          motorHistoryBySeq.set(ms.seq, ms.deliveryHistory);
        }
      }

      // Sessões de execução por subtarefa (motor_agent_sessions) — fonte do
      // modelo atual e do histórico de modelos na aba Execução do front.
      // Consulta aditiva: o mecanismo deliveryHistory/subtarefas_entregas
      // permanece intacto (sem writer no motor-v3).
      const sessoesAgent = subtarefasList.length > 0
        ? await db
            .select({
              subtarefaId: motorAgentSessions.subtarefaId,
              id: motorAgentSessions.id,
              model: motorAgentSessions.modelo,
              purpose: motorAgentSessions.purpose,
              status: motorAgentSessions.status,
              openedAt: motorAgentSessions.openedAt,
              lastActivityAt: motorAgentSessions.lastActivityAt,
              closedAt: motorAgentSessions.closedAt,
            })
            .from(motorAgentSessions)
            .where(inArray(motorAgentSessions.subtarefaId, subtarefasList.map(s => s.id)))
            .orderBy(desc(motorAgentSessions.lastActivityAt), desc(motorAgentSessions.id))
        : [];
      const sessoesPorSubtarefa = new Map<number, typeof sessoesAgent[number][]>();
      for (const sessao of sessoesAgent) {
        const lista = sessoesPorSubtarefa.get(sessao.subtarefaId) ?? [];
        lista.push(sessao);
        sessoesPorSubtarefa.set(sessao.subtarefaId, lista);
      }

      // Contagem de revisões pós-subtarefa (`motor_subtask_reviews`) por
      // subtarefa — campo `reviewCount` que a UI usa para condicionar o botão
      // "resultado da verificação" (VERIFICACAO_VISIVEL_STATUS && reviewCount
      // > 0). Agregação ÚNICA com GROUP BY sobre os ids da tarefa (mesmo
      // padrão do bloco de sessões acima; sem N+1). Subtarefa sem reviews ⇒
      // 0 (nunca null). Não conta verificações pós-deploy — só
      // motor_subtask_reviews (escopo da revisão pós-subtarefa).
      const contagemReviews = subtarefasList.length > 0
        ? await db
            .select({
              subtarefaId: motorSubtaskReviews.subtarefaId,
              reviewCount: sql<number>`COUNT(*)`,
            })
            .from(motorSubtaskReviews)
            .where(inArray(motorSubtaskReviews.subtarefaId, subtarefasList.map(s => s.id)))
            .groupBy(motorSubtaskReviews.subtarefaId)
        : [];
      const reviewCountPorSubtarefa = new Map<number, number>(
        (contagemReviews as Array<{ subtarefaId: number | string; reviewCount: number | string }>)
          .map((r) => [Number(r.subtarefaId), Number(r.reviewCount)]),
      );

      // Converte para o formato esperado pelo front-end
      const subtasks = subtarefasList.map(s => {
        const bloqueio = bloqueioAtivoPorSubtarefa.get(s.id);
        // Sessão ativa = sessão mais recente ainda aberta (status 'active' e
        // closedAt NULL); a ordenação já é por last_activity_at desc, id desc.
        const sessoesDaSubtarefa = sessoesPorSubtarefa.get(s.id) ?? [];
        const sessaoAtiva = sessoesDaSubtarefa.find(x => x.status === 'active' && x.closedAt == null) ?? null;
        return {
        id: s.id,
        seq: s.seq,
        title: s.titulo,
        status: s.status,
        deliverCount: s.deliverCount,
        reviewCount: reviewCountPorSubtarefa.get(s.id) ?? 0,
        resultado: s.resultado ?? null,
        blockInfo: bloqueio ? {
          reason: bloqueio.reason ?? bloqueio.excerpt ?? 'Subtarefa bloqueada',
          command: bloqueio.command ?? undefined,
          exitCode: bloqueio.exitCode ?? null,
        } : null,
        scope: s.scope ?? null,
        acceptanceCriteria: s.acceptanceCriteria ?? null,
        workspaceStatus: s.workspaceStatus ?? null,
        workspaceBranch: s.workspaceBranch ?? null,
        workspaceCommitSha: s.workspaceCommitSha ?? null,
        correctionForSubtaskId: s.correctionForSubtaskId ?? null,
        tentativas: s.tentativas ?? 0,
        deliveryHistory: motorHistoryBySeq.get(s.seq) ?? [],
        currentModel: sessaoAtiva ? sessaoAtiva.model : null,
        modelHistory: sessoesDaSubtarefa.map(x => ({
          id: x.id,
          model: x.model,
          purpose: x.purpose,
          status: x.status,
          openedAt: x.openedAt,
          lastActivityAt: x.lastActivityAt,
          closedAt: x.closedAt,
        })),
        };
      });
      
      // Encontra subtarefa atual (running, verifying, etc)
      const currentSubTask = subtasks.find(s => 
        ['running', 'verifying', 'delivered', 'planning'].includes(s.status)
      ) || null;
      const [healthRows] = await db.execute(sql`
        SELECT tr.status, tr.phase, tr.comparison_status AS comparisonStatus,
               SUM(tf.classification IN ('new','worsened')) AS regressions,
               SUM(tf.classification = 'pre_existing') AS preExisting,
               (SELECT pr.status FROM test_runs pr WHERE pr.projeto_id=${tarefa.projetoId}
                 ORDER BY pr.finished_at DESC,pr.id DESC LIMIT 1) AS projectStatus,
               r.status AS recoveryStatus
          FROM test_runs tr
          LEFT JOIN test_failures tf ON tf.test_run_id=tr.id
          LEFT JOIN test_recovery_attempts r ON r.id=(
            SELECT rr.id FROM test_recovery_attempts rr
             WHERE rr.source_tarefa_id=${tarefaId} ORDER BY rr.created_at DESC,rr.id DESC LIMIT 1
          )
         WHERE tr.id=(SELECT x.id FROM test_runs x WHERE x.tarefa_id=${tarefaId} ORDER BY x.finished_at DESC,x.id DESC LIMIT 1)
         GROUP BY tr.id,r.status
      `);
      const testHealth = (healthRows as unknown as Array<{
        status: string; phase: string; comparisonStatus: string;
        regressions: number | string; preExisting: number | string; projectStatus: string | null; recoveryStatus: string | null;
      }>)[0];

      // GF12 (subtarefa 5): bloqueios de BLOCO (tarefa_id NULL, funcionalidade_id
      // da tarefa, resolved_at NULL) em campo SEPARADO — o mapa por subtarefa
      // (`subtasks[].blockInfo`) e o `task.blockInfo` legado não mudam. Só existe
      // quando a tarefa tem vínculo com funcionalidade; shape idêntico ao das
      // listagens de funcionalidades (bloqueios_ativos).
      const funcionalidadeIdDaTarefa =
        tarefa.funcionalidadeId == null ? null : Number(tarefa.funcionalidadeId);
      let bloqueiosFuncionalidadeAtivos: IBloqueioResumoBloco[] | undefined;
      if (funcionalidadeIdDaTarefa != null && Number.isSafeInteger(funcionalidadeIdDaTarefa) && funcionalidadeIdDaTarefa > 0) {
        const linhasBloco = await db
          .select({
            blockReason: bloqueios.blockReason,
            blockedAt: bloqueios.blockedAt,
            blockExcerpt: bloqueios.blockExcerpt,
          })
          .from(bloqueios)
          .where(and(
            eq(bloqueios.funcionalidadeId, funcionalidadeIdDaTarefa),
            isNull(bloqueios.tarefaId),
            isNull(bloqueios.resolvedAt),
          ))
          .orderBy(desc(bloqueios.blockedAt), desc(bloqueios.createdAt));
        bloqueiosFuncionalidadeAtivos = (linhasBloco as Array<Record<string, unknown>>).map(
          montarBloqueioResumoBloco,
        );
      }

      // Revisão de plano (funcionalidade 9, task-p2-1402/2499): resumo da
      // última linha de `task_plan_reviews` da tarefa para o badge
      // "plano revisado (n→m)" / "revisão pulada" no detalhe. Consulta
      // ADITIVA com degradação segura: sem tabela (pré-migration 0158), sem
      // registro ou falha de leitura → planReview = null (nunca 500 — a
      // revisão é opcional por design/fail-open).
      let planReview: TaskPlanReviewResumoDetalhe | null = null;
      try {
        const [linhasReview] = await db.execute(sql.raw(sqlUltimoPlanReviewDaTarefa(tarefaId)));
        const resumo = normalizarPlanReviewResumo(
          (linhasReview as unknown as TaskPlanReviewRow[])[0] ?? null,
        );
        planReview = resumo ?? null;
      } catch {
        planReview = null;
      }
      
      const esperaUrgente = await this.projeccaoAguardandoUrgentePorTarefa();
      return { 
        motorId, 
        exists: true, 
        task: {
          // Propriedades não exibidas da tarefa (pausada/auto-start/urgente/
          // limites) normalizadas para camelCase — mesma fonte da listagem.
          ...this.camposTarefaVisiveis({
            pausedAt: tarefa.pausedAt,
            autoStart: tarefa.autoStart,
            urgente: tarefa.urgente,
            maxRework: tarefa.maxRework,
            hardTimeoutMs: tarefa.hardTimeoutMs,
            externalId: tarefa.externalId,
            funcionalidadeId: tarefa.funcionalidadeId ?? (motorTask as Record<string, unknown>).funcionalidade_id,
            tipo: tarefa.tipo,
            bootRetryCount: tarefa.bootRetryCount,
            createdAt: tarefa.createdAt,
            updatedAt: tarefa.updatedAt,
          }),
          id: motorTask.id || String(tarefaId),
          title: motorTask.title || tarefa.titulo,
          // A descrição persistida em `tarefas.descricao` é a fonte canônica para a aba Resumo.
          descricao: tarefa.descricao ?? null,
          // O status calculado pelo motor (via fatos operacionais) é a fonte canônica.
          status: motorTask.status || 'pending',
          integrationBranch: `motor/${motorId}/integracao`,
          errorMessage: motorTask.errorMessage ?? undefined,
          blockInfo: motorTask.status === 'blocked' ? (motorTask.ultimoBloqueio ?? null) : null,
          promotionConflictAnalysis: motorTask.promotionConflictAnalysis ?? null,
          recoveryEligibility: motorTask.recoveryEligibility ?? null,
          capacityWait: motorTask.capacityWait ?? null,
          // task-p2-1450 caso 1420 (subtarefa 2): campo ADITIVO com o motivo
          // "aguardando tarefa urgente" da projeção do motor (by-status →
          // urgentDrainWaits × fila de retenção). null quando não há urgente
          // viva segurando dreno — some sozinho ao liberar o lock.
          awaitingUrgentTask: motivoAguardandoUrgenteParaTarefa(
            esperaUrgente,
            tarefaId,
            tarefa.externalId,
          ) as AwaitingUrgentTaskMotivo | null,
          dependsOnTaskIds: dependenciasIds,
          dependencias,
          // Última revisão de plano da tarefa (task_plan_reviews) — campo
          // aditivo para o badge do Mapa de agentes; null quando não há
          // revisão (ou banco pré-migration).
          planReview,
          // Projeto de origem da tarefa materializada por plano/setup (ver
          // resolverOrigemProjetoPorIds). A UI exibe “Projeto de origem”
          // quando origemDivergente (executor de outro projeto).
          origemProjetoId: origem.origemProjetoId,
          origemProjetoSlug: origem.origemProjetoSlug,
          origemProjetoNome: origem.origemProjetoNome,
          origemDivergente: origem.origemDivergente,
          testHealth: testHealth ? {
            delivery: motorTask.status === 'completed' || motorTask.status === 'deployed' ? 'completed' : motorTask.status,
            verification: Number(testHealth.regressions) === 0 ? 'verified_without_regression' : 'regression',
            projectHealth: testHealth.projectStatus === 'passed' ? 'tests_passing' : 'tests_failing',
            deploy: testHealth.phase === 'pre_deploy' && testHealth.status === 'passed' ? 'authorized' : 'blocked',
            recovery: testHealth.recoveryStatus ?? 'not_started',
            preExistingFailures: Number(testHealth.preExisting ?? 0),
            regressions: Number(testHealth.regressions ?? 0),
          } : null,
        },
        subtasks,
        currentSubTask,
        ...(bloqueiosFuncionalidadeAtivos !== undefined
          ? { bloqueios_funcionalidade_ativos: bloqueiosFuncionalidadeAtivos }
          : {}),
        events: [], // Motor não tem eventos detalhados ainda
        errors: [],
        models: [],
      };
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(`Motor indisponível: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * task-p2-1298/2212 (B5): snapshot de detalhe para o canal WS `task`
   * (`task_snapshot`, contrato §4.2). Reutiliza os builders REST existentes
   * (motorDetailTarefa/listarSubtarefas/listarChatTarefa/listarEventosTarefa/
   * listarOperacoesMotorTarefa/diagnosticoDeploy) — mesma fonte de verdade da
   * carga REST, mantendo o detalhe inicial coerente sem refresh manual.
   * `projectId` é o TENANT que roteia o canal (640); a identidade de projeto
   * da tarefa viaja em `managedProjectId` (convenção da subtarefa 1).
   * Retorna null quando a tarefa não pertence ao tenant (FORBIDDEN_SUBSCRIPTION).
   */
  async snapshotDetalheTarefa(projectId: number, tarefaId: number) {
    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(and(eq(tarefas.id, tarefaId), eq(tarefas.projetoId, projectId)))
      .limit(1);
    if (!tarefa) return null;
    const projeto: ProjetoResumo = { id: projectId, nome: '', slug: '', perfil: 'admin' as ProjetoResumo['perfil'] };
    const [detalhe, subtarefas, chat, eventos, operacoes, diagnostics] = await Promise.all([
      this.motorDetailTarefa(projeto, tarefaId).catch(() => null) as Promise<{ task?: Record<string, unknown> } | null>,
      this.listarSubtarefas(projeto, tarefaId).catch(() => []),
      this.listarChatTarefa(projeto, tarefaId).catch(() => []),
      this.listarEventosTarefa(projeto, tarefaId).catch(() => ({ eventos: [] })),
      this.listarOperacoesMotorTarefa(projeto, tarefaId).catch(() => []),
      this.diagnosticoDeploy(projeto).catch(() => null),
    ]);
    const history = Array.isArray(eventos?.eventos)
      ? eventos.eventos.map((evento: any) => ({
          id: Number(evento.id),
          at: evento.createdAt instanceof Date ? evento.createdAt.toISOString() : String(evento.createdAt ?? ''),
          type: String(evento.evento ?? ''),
          evento: evento.evento,
          ator: evento.ator,
          origem: evento.origem,
          payload: typeof evento.payload === 'object' && evento.payload !== null ? evento.payload : {},
        }))
      : [];
    const activities = Array.isArray(operacoes)
      ? operacoes.map((operacao: any) => ({
          operationId: operacao.operationId,
          phase: operacao.phase,
          outcome: operacao.outcome,
          createdAt: operacao.createdAt instanceof Date ? operacao.createdAt.toISOString() : String(operacao.createdAt ?? ''),
        }))
      : [];
    return {
      projectId,
      taskId: tarefaId,
      task: detalhe?.task ?? {},
      subtasks: Array.isArray(subtarefas) ? subtarefas : [],
      activities,
      diagnostics: diagnostics ? [diagnostics as Record<string, unknown>] : [],
      history,
      chat,
    };
  }

  async listarSubtarefas(projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoMotor();
    
    // Verificar se a tarefa pertence ao projeto
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) {
      throw new NotFoundException('Tarefa não encontrada');
    }

    const subtarefasList = await db
      .select()
      .from(subtarefas)
      .where(eq(subtarefas.tarefaId, tarefaId))
      .orderBy(subtarefas.seq);

    // `reviewCount` por subtarefa (correção pós-deploy task-p2-1379/2588):
    // mesma contagem do motor-detail — COUNT(*) GROUP BY subtarefa_id sobre
    // `motor_subtask_reviews` em consulta única (sem N+1); sem reviews ⇒ 0
    // (nunca null). Não conta verificações pós-deploy.
    const contagemReviews = subtarefasList.length > 0
      ? await db
          .select({
            subtarefaId: motorSubtaskReviews.subtarefaId,
            reviewCount: sql<number>`COUNT(*)`,
          })
          .from(motorSubtaskReviews)
          .where(inArray(motorSubtaskReviews.subtarefaId, subtarefasList.map((s) => s.id)))
          .groupBy(motorSubtaskReviews.subtarefaId)
      : [];
    const reviewCountPorSubtarefa = new Map<number, number>(
      (contagemReviews as Array<{ subtarefaId: number | string; reviewCount: number | string }>)
        .map((r) => [Number(r.subtarefaId), Number(r.reviewCount)]),
    );

    return subtarefasList.map((s) => ({
      ...s,
      reviewCount: reviewCountPorSubtarefa.get(s.id) ?? 0,
    }));
  }

  // ============================================================================
  // SELEÇÃO DE MODELOS (fonte operacional da Biblioteca)
  // ============================================================================

  /**
   * Lista a seleção persistida do projeto para o tipo informado. Esta é uma
   * configuração da Biblioteca; o Motor apenas a consome durante a execução.
   */
  async getModelSelection(
    projectKey: string,
    tipo: ModelSelectionTipo,
  ): Promise<{ projectKey: string; tipo: ModelSelectionTipo; entries: ModelSelectionEntry[] }> {
    const db = await this.dbDoMotor();
    const [rows] = await db.execute(sql`
      SELECT ordem, provider, model, enabled
      FROM project_model_selection
      WHERE project_slug = ${projectKey} AND tipo = ${tipo}
      ORDER BY ordem ASC
    `) as unknown as [Array<{ ordem: number | string; provider: string; model: string; enabled: number | boolean }>];
    return { projectKey, tipo, entries: rows.map((row) => ({ ordem: Number(row.ordem), provider: row.provider, model: row.model, enabled: Boolean(row.enabled) })) };
  }

  /**
   * Salva a seleção na Biblioteca. O Motor a lê como configuração de execução.
   */
  async saveModelSelection(
    projectKey: string,
    tipo: ModelSelectionTipo,
    entries: ModelSelectionEntry[],
  ): Promise<{ projectKey: string; tipo: ModelSelectionTipo; entries: ModelSelectionEntry[] }> {
    // Valida localmente contra o contrato shared (strict) antes de enviar ao motor
    const parsed = ProjectModelSelectionSchema.parse({ projectKey, tipo, entries }) as {
      projectKey: string;
      tipo: ModelSelectionTipo;
      entries: ModelSelectionEntry[];
    };

    const db = await this.dbDoMotor();
    await db.transaction(async (tx: any) => {
      await tx.execute(sql`DELETE FROM project_model_selection WHERE project_slug = ${parsed.projectKey} AND tipo = ${tipo}`);
      for (const entry of parsed.entries) {
        await tx.execute(sql`INSERT INTO project_model_selection (project_slug, tipo, ordem, provider, model, enabled)
          VALUES (${parsed.projectKey}, ${tipo}, ${entry.ordem}, ${entry.provider}, ${entry.model}, ${entry.enabled ? 1 : 0})`);
      }
    });
    return { projectKey: parsed.projectKey, tipo, entries: parsed.entries };
  }

  /**
   * Lê a configuração global de modelos da tabela global_model_selection.
   */
  async getGlobalModelSelection(): Promise<{ ok: boolean; configuracaoGlobal: GlobalModelSelection }> {
    const db = await this.dbDoMotor();
    const [rows] = await db.execute(sql`
      SELECT tipo, ordem, provider, model, enabled
      FROM global_model_selection
      ORDER BY tipo, ordem ASC
    `) as unknown as [Array<{ tipo: string; ordem: number | string; provider: string; model: string; enabled: number | boolean }>];
    const configuracaoGlobal: GlobalModelSelection = {
      DEV: [],
      ANALYST: [],
      MONITOR: [],
      // Migration 0146: fila global de pós-deploy (PostDeployVerifier). Vazio
      // quando ainda não configurada — o verifier cai no fallback MONITOR.
      POSTDEPLOY: [],
    };
    for (const row of rows) {
      const tipo = row.tipo as GlobalModelSelectionTipo;
      configuracaoGlobal[tipo].push({
        ordem: Number(row.ordem),
        provider: row.provider,
        model: row.model,
        enabled: Boolean(row.enabled),
      });
    }
    return { ok: true, configuracaoGlobal };
  }

  /**
   * Aplica a configuração global e propaga para todos os projetos ativos.
   */
  async saveGlobalModelSelection(input: unknown): Promise<{
    configuracaoGlobal: GlobalModelSelection;
    resultadoPropagacao: { sucesso: boolean; totalProjetos: number };
    projetosAplicados: Array<{ projectKey: string; tipos: GlobalModelSelectionTipo[] }>;
    errosPorProjeto: Array<{ projectKey: string; error: string }>;
    mensagem?: string;
  }> {
    const configuracaoGlobal = parseGlobalModelSelection(input);
    const db = await this.dbDoMotor();

    // Salva na tabela global
    await db.transaction(async (tx: any) => {
      await tx.execute(sql`DELETE FROM global_model_selection`);
      for (const tipo of GLOBAL_MODEL_SELECTION_TYPES) {
        for (const entry of configuracaoGlobal[tipo]) {
          await tx.execute(sql`
            INSERT INTO global_model_selection (tipo, ordem, provider, model, enabled)
            VALUES (${tipo}, ${entry.ordem}, ${entry.provider}, ${entry.model}, ${entry.enabled ? 1 : 0})
          `);
        }
      }
    });

    // Propaga para todos os projetos ativos
    const [projetos] = await db.execute(sql`
      SELECT slug FROM projetos_captados WHERE ativo = 1
    `) as unknown as [Array<{ slug: string }>];

    const projetosAplicados: Array<{ projectKey: string; tipos: GlobalModelSelectionTipo[] }> = [];
    const errosPorProjeto: Array<{ projectKey: string; error: string }> = [];
    // Propagação inclui POSTDEPLOY desde a migration 0146 — sobrescreve a
    // cadeia pós-deploy de cada projeto ativo via DELETE/INSERT, como nos
    // outros tipos (confirmado pelo Alexandre; a propagação é global).
    const tipos: GlobalModelSelectionTipo[] = [...GLOBAL_MODEL_SELECTION_TYPES];

    for (const projeto of projetos) {
      try {
        await db.transaction(async (tx: any) => {
          for (const tipo of tipos) {
            await tx.execute(sql`DELETE FROM project_model_selection WHERE project_slug = ${projeto.slug} AND tipo = ${tipo}`);
            for (const entry of configuracaoGlobal[tipo]) {
              await tx.execute(sql`
                INSERT INTO project_model_selection (project_slug, tipo, ordem, provider, model, enabled)
                VALUES (${projeto.slug}, ${tipo}, ${entry.ordem}, ${entry.provider}, ${entry.model}, ${entry.enabled ? 1 : 0})
              `);
            }
          }
        });
        projetosAplicados.push({ projectKey: projeto.slug, tipos: [...tipos] });
      } catch (e: unknown) {
        errosPorProjeto.push({ projectKey: projeto.slug, error: e instanceof Error ? e.message : String(e) });
      }
    }

    const resultado = {
      configuracaoGlobal,
      resultadoPropagacao: { sucesso: errosPorProjeto.length === 0, totalProjetos: projetos.length },
      projetosAplicados,
      errosPorProjeto,
    };
    if (errosPorProjeto.length > 0) {
      return {
        ...resultado,
        mensagem: `Configuração global salva, mas falhou em ${errosPorProjeto.length} projeto(s). Verifique errosPorProjeto e tente novamente.`,
      };
    }
    return resultado;
  }

  // ============================================================================
  // CONFIGURAÇÃO PÓS-DEPLOY (subtarefa 5)
  //
  // `projeto_motor_config.postdeploy_timeout_ms` (migration 0139, join via
  // projetos_captados.slug — mesmo caminho que o PostDeployVerifier lê).
  // null = o Motor cai no default de ambiente (MOTOR_POSTDEPLOY_TIMEOUT_MS,
  // hoje 900s). Validação: inteiro entre POSTDEPLOY_TIMEOUT_MIN_MS (60s) e o
  // teto configurável MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS (default 3.6M ms).
  // ============================================================================

  /** Piso do timeout por projeto da auditoria pós-deploy (60s). */
  private static readonly POSTDEPLOY_TIMEOUT_MIN_MS = 60_000;

  /**
   * Teto configurável do timeout pós-deploy — espelha o teto do verifier
   * (`MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS`, default 3.600.000 = 1h). Sem
   * acesso ao processo do motor aqui, o teto efetivo é lido do env da API;
   * valor inválido/ausente cai no default do verifier.
   */
  private static tetoTimeoutPostDeployMs(): number {
    const bruto = Number(process.env.MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS);
    return Number.isFinite(bruto) && bruto > 0 ? bruto : 3_600_000;
  }

  /**
   * Lê o timeout pós-deploy do projeto: valor persistido em
   * `projeto_motor_config.postdeploy_timeout_ms` ou null quando o Motor deve
   * usar o default de ambiente.
   */
  async getPostDeployConfig(projectKey: string): Promise<{ projectKey: string; timeoutMs: number | null }> {
    const db = await this.dbDoMotor();
    const [rows] = await db.execute(sql`
      SELECT pmc.postdeploy_timeout_ms
      FROM projetos_captados pc
      JOIN projeto_motor_config pmc ON pmc.projeto_id = pc.id
      WHERE pc.slug = ${projectKey}
      LIMIT 1
    `) as unknown as [Array<{ postdeploy_timeout_ms: number | string | null }>];
    const row = rows[0];
    if (!row || row.postdeploy_timeout_ms === null || row.postdeploy_timeout_ms === undefined) {
      return { projectKey, timeoutMs: null };
    }
    return { projectKey, timeoutMs: Number(row.postdeploy_timeout_ms) };
  }

  /**
   * Salva o timeout pós-deploy do projeto. `timeoutMs: null` restaura o
   * default (apaga o valor persistido). Inteiro fora da faixa [60s, teto]
   * é rejeitado com 400 (BadRequestException).
   */
  async setPostDeployConfig(
    projectKey: string,
    timeoutMs: unknown,
  ): Promise<{ projectKey: string; timeoutMs: number | null }> {
    if (timeoutMs !== null) {
      if (
        typeof timeoutMs !== 'number' ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < GerenteAgentesService.POSTDEPLOY_TIMEOUT_MIN_MS ||
        timeoutMs > GerenteAgentesService.tetoTimeoutPostDeployMs()
      ) {
        throw new BadRequestException(
          `timeoutMs inválido: '${String(timeoutMs)}' — esperado inteiro entre ` +
            `${GerenteAgentesService.POSTDEPLOY_TIMEOUT_MIN_MS} ms e ` +
            `${GerenteAgentesService.tetoTimeoutPostDeployMs()} ms (ou null para o default)`,
        );
      }
    }
    const db = await this.dbDoMotor();
    const [resultado] = await db.execute(sql`
      UPDATE projeto_motor_config pmc
      JOIN projetos_captados pc ON pc.id = pmc.projeto_id
      SET pmc.postdeploy_timeout_ms = ${timeoutMs ?? null}
      WHERE pc.slug = ${projectKey}
    `);
    const info = resultado as unknown as { affectedRows?: number };
    if (!info || info.affectedRows === 0) {
      // Linha ausente: cria o registro mínimo do projeto (INSERT idempotente).
      await db.execute(sql`
        INSERT INTO projeto_motor_config (projeto_id, postdeploy_timeout_ms)
        SELECT pc.id, ${timeoutMs ?? null}
        FROM projetos_captados pc
        WHERE pc.slug = ${projectKey}
          AND NOT EXISTS (SELECT 1 FROM projeto_motor_config pmc WHERE pmc.projeto_id = pc.id)
      `);
      const [verificacao] = await db.execute(sql`
        SELECT pmc.postdeploy_timeout_ms
        FROM projetos_captados pc
        JOIN projeto_motor_config pmc ON pmc.projeto_id = pc.id
        WHERE pc.slug = ${projectKey}
        LIMIT 1
      `) as unknown as [Array<{ postdeploy_timeout_ms: number | string | null }>];
      if (!verificacao[0]) {
        throw new NotFoundException(`Projeto sem configuração de motor: '${projectKey}'`);
      }
    }
    return { projectKey, timeoutMs: timeoutMs as number | null };
  }

  // ============================================================================
  // REVISÃO DE PLANO DO ANALISTA — FLAG POR PROJETO (funcionalidade 9,
  // task-p2-1403/2518)
  //
  // `projeto_motor_config.plan_review_enabled` (migration 0161): 0 = fluxo
  // pré-funcionalidade (materialização direta das subtarefas); 1 = o plano do
  // analista passa por um revisor antes da materialização. O Motor lê a flag
  // UMA vez por análise, sem cache — ligar/desligar vale para a próxima
  // análise, sem redeploy.
  // Nenhum modelo é hardcoded nem filtrado aqui: o revisor usa a cadeia de
  // modelos configurada para o MONITOR no projeto (decisão fechada com o
  // Alexandre — a escolha é 100% na tela de modelos).
  // Quando o projeto não tem linha em projeto_motor_config, vale o padrão
  // no-overwrite de `projeto-motor-config-defaults`: a linha nasce dos
  // defaults monorepo via `ensureMotorConfigPadrao` (idempotente, nunca
  // sobrescreve linha existente) e só então a flag é aplicada.
  // ============================================================================

  /**
   * Lê a flag de revisão de plano do projeto (join via projetos_captados.slug
   * — mesmo caminho que o Motor lê). Sem linha de config = false (o default
   * da migration 0161); nunca 404 na leitura, para a tela abrir o projeto e
   * mostrar o estado real.
   */
  async getPlanReviewConfig(projectKey: string): Promise<{ projectKey: string; planReviewEnabled: boolean }> {
    const db = await this.dbDoMotor();
    const [rows] = await db.execute(sql`
      SELECT pmc.plan_review_enabled
      FROM projetos_captados pc
      JOIN projeto_motor_config pmc ON pmc.projeto_id = pc.id
      WHERE pc.slug = ${projectKey}
      LIMIT 1
    `) as unknown as [Array<{ plan_review_enabled: number | string | null }>];
    const row = rows[0];
    // tinyint(1) pode chegar como número ou string do driver — normaliza.
    const enabled = row && row.plan_review_enabled !== null && row.plan_review_enabled !== undefined
      ? Number(row.plan_review_enabled) === 1
      : false;
    return { projectKey, planReviewEnabled: enabled };
  }

  /**
   * Grava a flag de revisão de plano do projeto. Contrato: body
   * `{ planReviewEnabled: boolean }` — qualquer outro tipo é rejeitado com
   * 400 (validação de tipo; sem coercão silenciosa de "1"/"true").
   * Persiste apenas a coluna `plan_review_enabled`; as demais colunas da
   * config permanecem intactas (padrão no-overwrite).
   */
  async setPlanReviewConfig(
    projectKey: string,
    enabled: unknown,
  ): Promise<{ projectKey: string; planReviewEnabled: boolean }> {
    if (typeof enabled !== 'boolean') {
      throw new BadRequestException(
        `planReviewEnabled inválido: '${String(enabled)}' — esperado boolean (true/false)`,
      );
    }
    const db = await this.dbDoMotor();
    const [projetos] = await db.execute(sql`
      SELECT pc.id FROM projetos_captados pc WHERE pc.slug = ${projectKey} LIMIT 1
    `) as unknown as [Array<{ id: number | string }>];
    const projetoId = Number(projetos[0]?.id);
    if (!Number.isInteger(projetoId) || projetoId <= 0) {
      throw new NotFoundException(`Projeto não encontrado: '${projectKey}'`);
    }
    // No-overwrite (projeto-motor-config-defaults): garante a linha com os
    // defaults monorepo quando ausente; nunca altera linha existente.
    await ensureMotorConfigPadrao(db, projetoId);
    await db.execute(sql`
      UPDATE projeto_motor_config
      SET plan_review_enabled = ${enabled ? 1 : 0}
      WHERE projeto_id = ${projetoId}
    `);
    return { projectKey, planReviewEnabled: enabled };
  }

  // ============================================================================
  // INICIAR DESENVOLVIMENTO (integração 1:1 com core)
  // ============================================================================

  async iniciarDesenvolvimento(
    projeto: ProjetoResumo,
    projetoCaptadoId: number,
    emailUsuarioLogado: string,
  ) {
    const db = await this.dbDoProjeto(projeto);
    
    // Verificar se o projeto pertence ao escopo
    const [projetoCaptado] = await db
      .select()
      .from(projetosCaptados)
      .where(eq(projetosCaptados.id, projetoCaptadoId))
      .limit(1);

    if (!projetoCaptado) {
      throw new NotFoundException('Projeto não encontrado');
    }

    // Email do CLIENTE (contato da captação) — dono do projeto na plataforma.
    // Fallback: email do usuário logado (projeto criado manualmente sem contato).
    let emailCliente = emailUsuarioLogado;
    let nomeCliente: string | undefined;
    if (projetoCaptado.contatoId) {
      const [contato] = await db
        .select()
        .from(contatos)
        .where(eq(contatos.id, projetoCaptado.contatoId))
        .limit(1);
      if (contato?.email) {
        emailCliente = contato.email;
        nomeCliente = contato.nome ?? undefined;
      }
    }

    // Se já tem plataformaProjetoId, retornar (idempotente)
    if (projetoCaptado.plataformaProjetoId) {
      // Provisionamento pode ter sido concluído antes de uma queda entre o
      // commit do projeto e a criação da missão. Reconciliar o setup aqui
      // mantém o caminho idempotente sem deixar projeto órfão.
      const missao = await this.dispararMissaoSetup(db, projetoCaptado, Number(projetoCaptado.plataformaProjetoId));
      // Trilhos A+B do mesmo clique (§3.2): a reconciliação também garante a
      // geração inicial — iniciarGeracaoProjeto é idempotente por geração ativa.
      const geracao = await this.iniciarGeracaoProjeto(projeto, projetoCaptadoId);
      return {
        projetoId: projetoCaptado.id,
        plataformaProjetoId: projetoCaptado.plataformaProjetoId,
        ...(missao ? { missao } : {}),
        geracao,
        message: 'Projeto já provisionado na plataforma',
      };
    }

    // Projetos standalone vivem fora do caminho da ISA e não precisam de
    // provisionamento no core (plataforma_projeto_id pode permanecer NULL).
    const [motorConfigLayout] = await db
      .select({ projectLayout: projetoMotorConfig.projectLayout })
      .from(projetoMotorConfig)
      .where(eq(projetoMotorConfig.projetoId, projetoCaptado.id))
      .limit(1);

    if (motorConfigLayout?.projectLayout === 'standalone') {
      const missao = await this.dispararMissaoSetup(db, projetoCaptado, 0);
      const geracao = await this.iniciarGeracaoProjeto(projeto, projetoCaptadoId);
      return {
        projetoId: projetoCaptado.id,
        plataformaProjetoId: null,
        ...(missao ? { missao } : {}),
        geracao,
        message: projetoCaptado.setupStatus === 'verified'
          ? 'Projeto standalone já verificado'
          : 'Desenvolvimento iniciado (standalone sem provisionamento na plataforma)',
      };
    }

    // Chamar ProvisionService para criar o projeto no core
    // (cliente dono + dono da plataforma como admin em todos os projetos)
    const ownerUserId = Number(this.configService.get<string>('PLATAFORMA_OWNER_USER_ID') ?? '1')
    const provisionResult = await this.provisionService.provisionProject({
      email: emailCliente,
      nome: nomeCliente,
      projetoNome: projetoCaptado.nome,
      projetoSlug: projetoCaptado.slug,
      extraAdminUserIds: Number.isInteger(ownerUserId) && ownerUserId > 0 ? [ownerUserId] : [],
    });

    // Atualizar o projeto_captado com o plataformaProjetoId
    await db
      .update(projetosCaptados)
      .set({
        plataformaProjetoId: provisionResult.projetoId,
        updatedAt: new Date(),
      })
      .where(eq(projetosCaptados.id, projetoCaptadoId));

    // Disparar a missão de setup no agente biblioteca-global (idempotente).
    const missao = await this.dispararMissaoSetup(db, projetoCaptado, provisionResult.projetoId);

    // Trilhos A+B do mesmo clique (§3.2): além do setup, cria a geração macro
    // inicial (pending) — idempotente por geração ativa.
    const geracao = await this.iniciarGeracaoProjeto(projeto, projetoCaptadoId);

    return {
      projetoId: projetoCaptado.id,
      plataformaProjetoId: provisionResult.projetoId,
      usuarioId: provisionResult.usuarioId,
      perfil: provisionResult.perfil,
      criado: provisionResult.criado,
      ...(missao ? { missao } : {}),
      geracao,
      message: 'Desenvolvimento iniciado - projeto provisionado na plataforma',
    };
  }

  /**
   * Cria e enfileira a tarefa de setup no executor do projeto. Projetos
   * monorepo preservam o executor biblioteca-global; projetos standalone usam
   * o próprio projeto e o agente já vinculado a ele.
   * Idempotente por externalId.
   */
  private async dispararMissaoSetup(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoProjeto']>>,
    projetoCaptado: typeof projetosCaptados.$inferSelect,
    plataformaProjetoId: number,
  ): Promise<{ tarefaId: number; motorId: string; nova: boolean } | null> {
    const motorId = `setup-${projetoCaptado.slug}`;
    const registrarFalha = async (mensagem: string): Promise<never> => {
      await db.update(projetosCaptados).set({
        setupStatus: 'failed',
        setupError: mensagem.slice(0, 2000),
        setupAttempts: sql`${projetosCaptados.setupAttempts} + 1`,
        setupLastAttemptAt: new Date(),
        updatedAt: new Date(),
      }).where(eq(projetosCaptados.id, projetoCaptado.id));
      throw new BadRequestException(`Setup do projeto ${projetoCaptado.slug} não foi enfileirado: ${mensagem}`);
    };

    if (projetoCaptado.setupStatus === 'verified') {
      const [verificada] = await db.select({ id: tarefas.id }).from(tarefas)
        .where(eq(tarefas.externalId, motorId)).limit(1);
      if (verificada) return { tarefaId: verificada.id, motorId, nova: false };
      return null;
    }

    await db.update(projetosCaptados).set({
      setupStatus: 'queued',
      setupError: null,
      setupAttempts: sql`${projetosCaptados.setupAttempts} + 1`,
      setupLastAttemptAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(projetosCaptados.id, projetoCaptado.id));

    // Safety net (2026-11-28, fim do bloqueio "repoPath vazio" — incidente 27/11,
    // tarefa 1138): garante a linha em projeto_motor_config ANTES de lê-la. Cobre
    // projetos criados antes do registro automático na Isa e re-setups.
    // Idempotente: nunca sobrescreve linha existente; falha aqui não impede a
    // montagem (o texto do preflight do Analista orienta o cadastro manual).
    try {
      await ensureMotorConfigPadrao(db, projetoCaptado.id);
    } catch (error) {
      this.logger.warn(
        `Falha no ensure de projeto_motor_config para o projeto ${projetoCaptado.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const [motorConfig] = await db
      .select({
        projectLayout: projetoMotorConfig.projectLayout,
        repoPath: projetoMotorConfig.repoPath,
        branchTrabalho: projetoMotorConfig.branchTrabalho,
        gitRemote: projetoMotorConfig.gitRemote,
        buildCommand: projetoMotorConfig.buildCommand,
        unitTestCommand: projetoMotorConfig.unitTestCommand,
        deployKind: projetoMotorConfig.deployKind,
      })
      .from(projetoMotorConfig)
      .where(eq(projetoMotorConfig.projetoId, projetoCaptado.id))
      .limit(1)

    const layout = motorConfig?.projectLayout ?? 'monorepo'
    const executor = layout === 'standalone'
      ? projetoCaptado
      : (await db
          .select()
          .from(projetosCaptados)
          .where(eq(projetosCaptados.slug, 'biblioteca-global'))
          .limit(1))[0]

    if (!executor) {
      return registrarFalha(layout === 'standalone'
        ? 'Projeto standalone não encontrado'
        : 'Projeto executor biblioteca-global não encontrado');
    }
    if (layout === 'standalone' && !projetoCaptado.agenteId) {
      return registrarFalha('Projeto standalone não possui agente vinculado (agente_id)');
    }

    // Idempotência: missão já criada anteriormente.
    const [existente] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.externalId, motorId))
      .limit(1);

    let tarefaId: number;
    let nova = false;

    // Estado real do projeto no momento da montagem (BRIEF-TAREFA-SETUP-
    // IDEMPOTENTE-E-EVIDENCIA §A): projetos existentes entram em MODO
    // VERIFICAÇÃO. Standalone já é "repo existente" por definição — não se aplica.
    const estadoProjeto = layout === 'standalone'
      ? null
      : await this.detectarEstadoProjetoSetup(db, projetoCaptado.slug, plataformaProjetoId, motorConfig?.repoPath ?? null);
    const configMissao = {
      layout,
      repoPath: motorConfig?.repoPath ?? null,
      branchTrabalho: motorConfig?.branchTrabalho ?? null,
      gitRemote: motorConfig?.gitRemote ?? null,
      buildCommand: motorConfig?.buildCommand ?? null,
      unitTestCommand: motorConfig?.unitTestCommand ?? null,
      deployKind: motorConfig?.deployKind ?? null,
    };

    if (existente) {
      tarefaId = existente.id;
      // Re-setup: atualiza a missão com o estado detectado AGORA (re-disparo
      // após failed não pode reaproveitar texto de projeto novo).
      const planoReparo = await this.buscarPlanoAprovadoSetup(db, projetoCaptado.id);
      const descricaoAtualizada = this.montarMissaoSetup(
        projetoCaptado,
        plataformaProjetoId,
        planoReparo,
        configMissao,
        estadoProjeto,
      );
      await db.update(tarefas).set({ descricao: descricaoAtualizada }).where(eq(tarefas.id, tarefaId));
    } else {
      // O setup MATERIALIZA o plano aprovado (§3.2): busca a geração approved
      // mais recente e revalida o json com as regras do contrato §5.
      const planoAprovado = await this.buscarPlanoAprovadoSetup(db, projetoCaptado.id);
      const descricao = this.montarMissaoSetup(projetoCaptado, plataformaProjetoId, planoAprovado, configMissao, estadoProjeto);
      let inserida: { id: number } | undefined;
      try {
        [inserida] = await db
          .insert(tarefas)
          .values({
            externalId: motorId,
            projetoId: executor.id,
            // Projeto de origem do setup (migration 0139): o setup permanece no
            // executor (projeto biblioteca-global no monorepo), mas o vínculo
            // com o projeto que o gerou fica gravado — re-aprovações idempotentes
            // nunca repontam projeto de tarefa já alocada.
            origemProjetoId: projetoCaptado.id,
            titulo: `Setup do projeto: ${projetoCaptado.nome}`,
            descricao,
          })
          .$returningId();
      } catch (error) {
        return registrarFalha(`Falha ao inserir tarefa de setup: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!inserida) {
        return registrarFalha('Falha ao inserir tarefa de setup');
      }
      tarefaId = inserida.id;
      nova = true;
    }

    // Enfileira no motor via /api/motor/task/:id/enqueue (v2 e v3).
    const enqueuePath = `/api/motor/task/${encodeURIComponent(motorId)}/enqueue`;
    const resp = await this.motorRequest('POST', enqueuePath, undefined, this.motorHttpUrl)
      .catch((e: unknown) => registrarFalha(`Motor indisponível: ${e instanceof Error ? e.message : String(e)}`));
    if (!resp.ok) return registrarFalha(`Motor rejeitou (${resp.status}): ${resp.body.slice(0, 500)}`);

    await db.update(projetosCaptados).set({ setupStatus: 'queued', updatedAt: new Date() })
      .where(eq(projetosCaptados.id, projetoCaptado.id));

    return { tarefaId, motorId, nova };
  }

  /**
   * Plano aprovado mais recente do projeto para materialização no setup
   * (docs/PROPOSTA-GERACAO-MACRO-TAREFAS.md §3.2). Revalida o json persistido
   * em geracoes_projeto.tasks com validarPlanoMacro (mesmas regras do contrato
   * §5); plano ausente ou inválido → null (a missão executa apenas a estrutura
   * mínima e declara que config/schema definitivos virão do plano).
   */
  private async buscarPlanoAprovadoSetup(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoProjeto']>>,
    projetoCaptadoId: number,
  ): Promise<{ geracaoId: number; plano: MacroPlanoValidado } | null> {
    const [geracao] = await db
      .select({ id: geracoesProjeto.id, tasks: geracoesProjeto.tasks })
      .from(geracoesProjeto)
      .where(
        and(
          eq(geracoesProjeto.projetoId, projetoCaptadoId),
          eq(geracoesProjeto.status, 'approved'),
        ),
      )
      .orderBy(desc(geracoesProjeto.id))
      .limit(1);
    if (!geracao?.tasks) return null;
    try {
      return { geracaoId: Number(geracao.id), plano: validarPlanoMacro(geracao.tasks) };
    } catch (error) {
      this.logger.warn(
        `Geração approved #${geracao.id} do projeto ${projetoCaptadoId} com plano inválido — setup seguirá com estrutura mínima: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /**
   * Detecta o estado real do projeto no momento da montagem da missão de setup
   * (BRIEF-TAREFA-SETUP-IDEMPOTENTE-E-EVIDENCIA §A): pasta, docs, registros e
   * banco. Melhor esforço: falhas de FS/DB nunca impedem a montagem — o
   * artefato é reportado como ausente/desconhecido.
   */
  private async detectarEstadoProjetoSetup(
    db: Awaited<ReturnType<GerenteAgentesService['dbDoProjeto']>>,
    slug: string,
    plataformaProjetoId: number,
    repoPath: string | null,
  ): Promise<EstadoProjetoSetup> {
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');

    // Raiz do monorepo: mesmos candidatos de resolverDirDocsProjetoCaptado.
    const candidatos: string[] = [];
    if (repoPath && String(repoPath).trim()) {
      const rp = String(repoPath).trim();
      candidatos.push(rp); // pode já ser a raiz
      candidatos.push(resolve(rp, '..', '..')); // convenção: repo_path = <raiz>/projects/<slug>
    }
    candidatos.push(
      this.configService.get<string>('MOTOR_REPO_ROOT_CONTAINER') ?? '',
      process.env.MOTOR_REPO_ROOT_CONTAINER ?? '',
      process.env.REPO_PATH ?? '',
      '/data/workspace/projects/codigofonte/biblioteca-global',
      '/app',
    );
    let raiz: string | null = null;
    for (const candidato of candidatos) {
      if (!candidato) continue;
      try {
        if (existsSync(resolve(candidato, 'apps')) && existsSync(resolve(candidato, 'projects'))) {
          raiz = resolve(candidato);
          break;
        }
      } catch { /* candidato inválido — segue */ }
    }

    const lerArquivo = (caminho: string): string | null => {
      try {
        return readFileSync(caminho, 'utf8');
      } catch {
        return null;
      }
    };
    const existe = (caminho: string): boolean => {
      try {
        return existsSync(caminho);
      } catch {
        return false;
      }
    };

    const dirProjeto = raiz ? resolve(raiz, 'projects', slug) : null;
    const pastaProjeto = Boolean(dirProjeto && existe(dirProjeto));
    const contextoAnalista = dirProjeto ? lerArquivo(resolve(dirProjeto, 'docs', 'CONTEXTO-ANALISTA.md')) : null;
    const contextoAlemDoBootstrap = contextoAnalista !== null && !contextoAnalista.includes('bootstrap pendente');
    const especificacaoExiste = Boolean(dirProjeto && existe(resolve(dirProjeto, 'docs', 'ESPECIFICACAO.md')));
    const schemaTsExiste = Boolean(dirProjeto && existe(resolve(dirProjeto, 'schema.ts')));
    const configTsExiste = Boolean(dirProjeto && existe(resolve(dirProjeto, 'config.ts')));
    const conteudoRegistry = raiz ? lerArquivo(resolve(raiz, 'apps', 'api', 'src', 'modules', 'crud', 'schema-registry.ts')) : null;
    const schemaRegistryRegistrado = Boolean(conteudoRegistry?.includes(`"${slug}"`));
    const conteudoFrontRegistry = raiz ? lerArquivo(resolve(raiz, 'apps', 'web', 'src', 'project', 'registry', 'projects.ts')) : null;
    const frontRegistryRegistrado = Boolean(conteudoFrontRegistry?.includes(`"${slug}"`));
    const conteudoDockerfileApi = raiz ? lerArquivo(resolve(raiz, 'apps', 'api', 'Dockerfile')) : null;
    const dockerfileApiComCopy = Boolean(conteudoDockerfileApi?.includes(`projects/${slug}/package.json`));

    // Banco projeto_<id> e migrations: melhor esforço via information_schema
    // (mesmo servidor MySQL hospeda core + projeto_*).
    const nomeBanco = `projeto_${plataformaProjetoId}`;
    let bancoExiste: boolean | null = null;
    let migrationsAplicadas: boolean | null = null;
    const extrairLinhas = (resultado: unknown): unknown[] => {
      const candidato = Array.isArray(resultado) ? resultado[0] : resultado;
      return Array.isArray(candidato) ? candidato : [];
    };
    try {
      const resultado = await db.execute(
        sql`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${nomeBanco}`,
      );
      bancoExiste = extrairLinhas(resultado).length > 0;
      if (bancoExiste) {
        const tabelas = await db.execute(
          sql`SELECT COUNT(*) AS total FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${nomeBanco}`,
        );
        const [linha] = extrairLinhas(tabelas) as Array<Record<string, unknown>>;
        migrationsAplicadas = Number(linha?.total ?? 0) > 0;
      }
    } catch (error) {
      this.logger.warn(
        `Detecção de banco do setup ${nomeBanco} indisponível (seguindo com estado parcial): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const artefatos: ArtefatoSetupEstado[] = [
      { nome: `pasta projects/${slug}/`, presente: pastaProjeto, detalhe: null },
      {
        nome: `projects/${slug}/docs/CONTEXTO-ANALISTA.md`,
        presente: contextoAnalista !== null,
        detalhe: contextoAnalista !== null
          ? contextoAlemDoBootstrap ? 'com conteúdo além do bootstrap — NÃO sobrescrever' : 'somente template bootstrap'
          : null,
      },
      { nome: `projects/${slug}/docs/ESPECIFICACAO.md`, presente: especificacaoExiste, detalhe: null },
      { nome: `projects/${slug}/schema.ts`, presente: schemaTsExiste, detalhe: null },
      { nome: `projects/${slug}/config.ts`, presente: configTsExiste, detalhe: null },
      { nome: 'registro 2.1 em apps/api schema-registry.ts', presente: schemaRegistryRegistrado, detalhe: null },
      { nome: 'registro 2.2 em apps/web registry projects.ts', presente: frontRegistryRegistrado, detalhe: null },
      { nome: 'registro 2.5 COPY em apps/api/Dockerfile', presente: dockerfileApiComCopy, detalhe: null },
      {
        nome: `banco ${nomeBanco}`,
        presente: bancoExiste === true,
        detalhe: bancoExiste === null ? 'desconhecido (information_schema indisponível)' : null,
      },
      {
        nome: `migrations aplicadas em ${nomeBanco}`,
        presente: migrationsAplicadas === true,
        detalhe: bancoExiste === true && migrationsAplicadas === null
          ? 'desconhecido'
          : migrationsAplicadas === null && bancoExiste !== true
            ? 'não verificado (banco ausente/desconhecido)'
            : null,
      },
    ];

    const projetoExiste =
      pastaProjeto ||
      bancoExiste === true ||
      artefatos.some((artefato) => artefato.presente);

    return {
      raizMonorepo: raiz,
      pastaProjeto,
      bancoExiste,
      migrationsAplicadas,
      artefatos,
      projetoExiste,
    };
  }

  /** Texto da missão de setup entregue ao executor selecionado pelo layout. */
  private montarMissaoSetup(
    projetoCaptado: typeof projetosCaptados.$inferSelect,
    plataformaProjetoId: number,
    planoAprovado: { geracaoId: number; plano: MacroPlanoValidado } | null,
    motorConfig: {
      layout: 'monorepo' | 'standalone'
      repoPath: string | null
      branchTrabalho: string | null
      gitRemote: string | null
      buildCommand?: string | null
      unitTestCommand?: string | null
      deployKind?: string | null
    } = { layout: 'monorepo', repoPath: null, branchTrabalho: null, gitRemote: null },
    estadoProjeto: EstadoProjetoSetup | null = null,
  ): string {
    const slug = projetoCaptado.slug;
    if (motorConfig.layout === 'standalone') {
      return this.montarMissaoSetupStandalone(projetoCaptado, plataformaProjetoId, motorConfig)
    }
    const modoVerificacao = Boolean(estadoProjeto?.projetoExiste);
    const blocoVerificacao: string[] = modoVerificacao && estadoProjeto
      ? [
          '',
          '⚠️  PROJETO JÁ EXISTENTE — MODO VERIFICAÇÃO',
          '',
          'Este setup é um RE-SETUP: o projeto (ou parte dele) já existe. Regras inegociáveis:',
          '- Verifique cada artefato desta missão; crie SOMENTE o que estiver faltando.',
          '- NUNCA sobrescreva, regenere ou "atualize a partir do modelo" um arquivo existente —',
          '  em especial docs/CONTEXTO-ANALISTA.md, docs/ESPECIFICACAO.md, registries e seeds.',
          '- Migrations são incrementais (drizzle): aplique apenas as pendentes. NUNCA resete,',
          `  drope ou recrie o banco projeto_${plataformaProjetoId} se ele já existir.`,
          '',
          'Estado real detectado no momento da montagem desta missão (não redescubra — confirme):',
          ...estadoProjeto.artefatos.map((artefato) =>
            `- ${artefato.nome}: ${artefato.presente ? 'EXISTE' + (artefato.detalhe ? ` (${artefato.detalhe})` : '') : 'AUSENTE'}`,
          ),
          '',
        ]
      : [];
    const especificacao = projetoCaptado.especificacao?.trim() || projetoCaptado.descricao?.trim() || '(sem especificação disponível)';
    const plano = planoAprovado?.plano;
    const materializacaoPlano = plano
      ? [
          `PLANO MACRO APROVADO (geracoes_projeto #${planoAprovado.geracaoId}):`,
          `- requerAgenteDedicado: ${plano.requerAgenteDedicado ? 'true' : 'false'}. Esta decisão é a única fonte para criar o agente do projeto; não reanalise telas ou a descrição.`,
          '- especificacaoCrud (fonte declarativa para o setup):',
          JSON.stringify(plano.especificacaoCrud, null, 2),
          '- Use exatamente esta especificacaoCrud e o artefato projects/' + slug + '/docs/ESPEC-CRUD.md para gerar config.ts e schema.ts; não reanalise a descrição.',
          '- REGRA DAS DUAS FONTES DE CONFIG (MEMORY.md 2026-09-24): qualquer campo, máscara ou validator alterado deve ser sincronizado em config.ts E config.json.',
        ]
      : [
          'NÃO HÁ PLANO MACRO APROVADO no momento da montagem.',
          'Execute somente a estrutura mínima, registros obrigatórios, provisionamento do banco e smoke test. Não crie agente dedicado e não finalize config/schema definitivos a partir da descrição.',
          'Config/schema definitivos serão materializados quando houver plano aprovado; o gate de execução segura as tarefas até setup_status=verified.',
        ];
    const passosAgente = plano?.requerAgenteDedicado
      ? [
          '=== PASSO 3: AGENTE DEDICADO DO PROJETO (somente porque requerAgenteDedicado=true no plano) ===',
          '',
          `3.1. Crie o agente do projeto no OpenClaw com id = "${slug}" e workspace`,
          `     /data/workspace/projects/agentes/${slug} (pasta com AGENTS.md, SOUL.md,`,
          '     IDENTITY.md, USER.md, TOOLS.md);',
          '',
          '3.2. REGISTRO NO GATEWAY (OBRIGATÓRIO — sem isso o motor não encontra o agente):',
          '     Execute o comando CLI para registrar o agente no gateway:',
          `     openclaw agents add ${slug} --workspace /data/workspace/projects/agentes/${slug} --model <modelo> --non-interactive`,
          '     Onde <modelo> é o modelo configurado para o agente (ex.: ollama/qwen3-coder:30b).',
          '     Verifique o registro com: openclaw agents list',
          '',
          '3.3. Delegue a configuração dos arquivos de personalidade ao agente',
          '     definicao-personalidade-agentes (Forjador), passando a especificação do',
          '     projeto, e AGUARDE ele terminar;',
          '',
          '3.4. Registre o agente na tabela projeto_640.agentes (espelho do OpenClaw):',
          `     nome, modelo e openclaw_agent_id = "${slug}" (o motor resolve o agente por`,
          '     COALESCE(openclaw_agent_id, nome));',
          '',
          '3.5. Vincule o projeto ao agente: UPDATE projeto_640.projetos_captados SET',
          `     agente_id = <id da linha de agentes> WHERE slug = "${slug}" — é esse vínculo`,
          '     que faz o motor executar as tarefas do projeto com o agente novo;',
          '',
        ]
      : [
          '=== PASSO 3: AGENTE DEDICADO ===',
          '',
          plano
            ? 'O plano aprovado define requerAgenteDedicado=false. Não crie, registre nem vincule agente dedicado; o projeto usa a plataforma e o agente biblioteca-global.'
            : 'Não há plano aprovado. Não crie, registre nem vincule agente dedicado nesta execução mínima; aguarde a materialização do plano.',
          '',
        ];
    const linhas = [
      `MISSÃO — Setup do projeto "${projetoCaptado.nome}" (slug: ${slug})`,
      '',
      'O projeto já foi provisionado na plataforma: core.projetos criado e usuários',
      `(cliente e dono da plataforma) vinculados como admin. plataformaProjetoId = ${plataformaProjetoId}.`,
      ...blocoVerificacao,
      '',
      'Descrição do projeto (redigida pela Isa na captação):',
      '---',
      projetoCaptado.descricao ?? '(sem descrição)',
      '---',
      '',
      'Especificação do projeto (fonte para projects/' + slug + '/docs/ESPECIFICACAO.md):',
      '---',
      especificacao,
      '---',
      '',
      ...materializacaoPlano,
      '',
      'Execute os passos abaixo, nesta ordem:',
      '',
      '=== PASSO 1: ESTRUTURA DO PROJETO ===',
      modoVerificacao
        ? `1.1. Verifique a pasta projects/${slug}: se já existir, NÃO a recrie nem limpe; crie somente se estiver ausente.`
        : `1.1. Crie a pasta do projeto em projects/${slug} neste monorepo.`,
      modoVerificacao
        ? '1.1.1. Verifique projects/' + slug + '/docs/CONTEXTO-ANALISTA.md: se existir, NÃO modifique — o arquivo é a memória transversal do Analista e sobrescrevê-lo apaga histórico. Crie a partir do modelo abaixo SOMENTE se o arquivo não existir (preencha só nome, slug e data; demais seções como bootstrap pendente).'
        : '1.1.1. Crie também projects/' + slug + '/docs/CONTEXTO-ANALISTA.md a partir do modelo abaixo. O arquivo é a memória transversal do Analista do projeto; não inclua segredos nem invente arquitetura. Preencha somente nome, slug e data; mantenha as demais seções como bootstrap pendente.',
      '     # Contexto do Analista — ' + projetoCaptado.nome,
      '     > Status: bootstrap pendente.',
      '     > Projeto: ' + slug,
      '     ## Identidade técnica\n     _A preencher após inspeção inicial._\n     ## Arquitetura e módulos\n     _A preencher após inspeção inicial._\n     ## Fontes de verdade\n     _A preencher após inspeção inicial._\n     ## Decisões vigentes\n     _Nenhuma registrada._\n     ## Limitações e riscos conhecidos\n     _Nenhum registrado._\n     ## Registro confirmado por tarefa\n     _Nenhuma tarefa concluída._',
      modoVerificacao
        ? '1.1.x. Verifique projects/' + slug + '/docs/ESPECIFICACAO.md: se existir, NÃO sobrescreva. Grave a especificação acima SOMENTE se o arquivo estiver ausente (fonte: projetos_captados.especificacao, com fallback para descricao).'
        : '1.1.x. Grave o conteúdo da especificação acima em projects/' + slug + '/docs/ESPECIFICACAO.md. Use projetos_captados.especificacao; o texto acima já aplica fallback para descricao quando especificacao estiver vazia.',
      ...(plano
        ? [
            '1.2. Gere config.ts a partir da especificacaoCrud do plano aprovado e do ESPEC-CRUD.md, sem reanalisar a descrição.',
            '1.3. Gere schema.ts a partir da especificacaoCrud do plano aprovado e do ESPEC-CRUD.md, sem reanalisar a descrição.',
            '1.3.1. REGRA DAS DUAS FONTES DE CONFIG (MEMORY.md 2026-09-24): mantenha config.ts E config.json sincronizados; qualquer mudança de campo, máscara ou validator deve ser aplicada nos dois arquivos.',
          ]
        : [
            '1.2. Prepare somente a estrutura mínima; não gere config.ts/schema.ts definitivos a partir da descrição enquanto não houver plano aprovado.',
            '1.3. Config/schema definitivos serão gerados posteriormente a partir da especificacaoCrud do plano aprovado.',
          ]),
      modoVerificacao
        ? `1.4. Verifique se o banco projeto_${plataformaProjetoId} já existe; se existir, NÃO o recrie — use-o como está.`
        : `1.4. Crie o banco projeto_${plataformaProjetoId} (convenção projeto_<id do core>).`,
      modoVerificacao
        ? '1.5. Aplique apenas as migrations PENDENTES (drizzle é incremental). Nunca resete, drope ou recrie o banco existente.'
        : '1.5. Execute as migrations.',
      '',
      '=== PASSO 2: CHECKLIST DE REGISTROS OBRIGATÓRIOS ===',
      '',
      ...(modoVerificacao
        ? [
            '⚠️ MODO VERIFICAÇÃO: em cada item 2.1–2.8, primeiro confira se o registro JÁ',
            `   EXISTE (grep por "${slug}" no arquivo-alvo); registre somente o que faltar —`,
            '   nunca duplique entradas.',
            '',
          ]
        : []),
      'Enquanto a plataforma não tiver autodescoberta automática de projetos,',
      'CADA registro abaixo é OBRIGATÓRIO para o projeto funcionar. O gate do',
      'motor vai validar a presença de cada um antes de declarar setup concluído.',
      '',
      '2.1. SCHEMA-REGISTRY DA API (backend):',
      '     Arquivo: apps/api/src/modules/crud/schema-registry.ts',
      `     - Importar o schema: import * as ${slug.replace(/-/g, '')}Schema from "../../../../../projects/${slug}/schema"`,
      `     - Adicionar no Map: ["${slug}", coletarTabelas(${slug.replace(/-/g, '')}Schema)]`,
      '',
      '2.2. REGISTRY DO FRONT (config):',
      '     Arquivo: apps/web/src/project/registry/projects.ts',
      `     - Importar a config: import { config as ${slug.replace(/-/g, '')}Config } from "../../../../../projects/${slug}/config"`,
      `     - Adicionar no projectConfigs: "${slug}": ${slug.replace(/-/g, '')}Config`,
      '',
      '2.3. TELAS CUSTOM DO FRONT (se houver telas com kind: "custom"):',
      '     Arquivo: apps/web/src/project/registry/customScreens.tsx',
      `     - Importar cada tela de projects/${slug}/screens/`,
      '     - Registrar em registrarTelasCustom() com o MESMO componentId do config.ts',
      '     ⚠️  componentId no config.ts DEVE BATER com o id registrado no registry',
      '',
      '2.4. SEED DO BANCO (se o projeto precisa de dados iniciais):',
      '     Arquivo: database/seed.ts (ou projects/${slug}/seed-*.ts)',
      '     - Inserir registros iniciais necessários para o projeto funcionar',
      '     - Exemplo: projetos/gerenteagentes/seed-agentes.ts',
      '',
      '2.5. DOCKERFILES (COPY dos package.json):',
      '     Arquivo: apps/api/Dockerfile',
      `     - Adicionar: COPY projects/${slug}/package.json projects/${slug}/package.json`,
      '     Arquivo: apps/web/Dockerfile (se existir)',
      `     - Adicionar COPY equivalente para o front`,
      '',
      '2.6. LOCKFILE DA RAIZ:',
      '     Arquivo: package-lock.json (na raiz do monorepo)',
      '     - Executar "npm install" na raiz para atualizar o lockfile',
      '     - O lockfile DEVE estar commitado (npm ci depende dele no Docker)',
      '',
      '2.7. PROJECT-DB.FACTORY (se o projeto tem banco próprio):',
      '     Arquivo: apps/api/src/modules/crud/project-db.factory.ts',
      '     - Verificar se o projeto está mapeado (geralmente automático via core.projetos)',
      '',
      '2.8. REGISTRO DO MOTOR (banco projeto_640.projeto_motor_config):',
      '     - Confirmar EXISTS linha com o projeto_id deste projeto',
      '       (SELECT id FROM projeto_motor_config WHERE projeto_id = <id>);',
      '     - Se ausente, inserir defaults monorepo espelhando o projeto 1',
      '       (biblioteca-global): repo_path, branch_trabalho, build_command,',
      '       unit_test_command, unit_test_exclude, deploy_kind,',
      '       default_max_rework, default_hard_timeout_ms;',
      '     - NUNCA sobrescrever linha existente (o registro automático da Isa já cria',
      '       a maioria; atualizações posteriores são explícitas, por missão/humano).',
      '',
      ...passosAgente,
      '',
      '=== PASSO 4: SMOKE TEST FUNCIONAL (OBRIGATÓRIO) ===',
      '',
      'A última subtarefa do setup DEVE ser o smoke test funcional. O motor',
      'reprova o setup sem evidência de que o projeto novo responde via HTTP.',
      '',
      '4.1. Execute uma chamada HTTP real (curl) a um endpoint CRUD do projeto',
      `     novo. Exemplo: curl -s http://localhost:3000/api/${slug}/`,
      '     (use a porta e o slug corretos do projeto).',
      '',
      '4.2. A resposta DEVE ser 2xx (sucesso). Se retornar 404/500/timeout,',
      '     o smoke test FALHA e o setup não pode ser concluído.',
      '',
      '4.3. Grave a evidência no resultado FINAL da última subtarefa EXATAMENTE neste',
      '     formato JSON de máquina (bloco único e parseável, sem cercas de código),',
      '     com checklist E smoke_test no MESMO objeto:',
      '     {"checklist":{"structure":true,"configSchemaMigrations":true,"registries":true,"repoPath":true},"smoke_test":{"url":"http://...","method":"GET","status":200,"response_body":"...","timestamp":"2026-..."}}',
      '',
      '     Regras do checklist (reflete os PASSOS 1-3; só marque true o que foi feito):',
      '     - structure: estrutura de pastas do projeto criada (PASSO 1);',
      '     - configSchemaMigrations: config.json/config.ts + schema + migrations (PASSO 1/3);',
      '     - registries: registros obrigatórios completos (PASSO 2);',
      '     - repoPath: projeto resolve no caminho projects/<slug> do monorepo.',
      '     Se o plano exigir agente dedicado no gateway, acrescente "agentLink":true',
      '     (se presente e false, o gate reprova). O gate do motor exige TODOS os itens',
      '     do checklist true + smoke_test 2xx — JSON só com smoke_test REPROVA.',
      '',
      '     O gate do motor VALIDA essa evidência antes de marcar como verified.',
      '     Sem o bloco JSON, a subtarefa é rejeitada e o setup não fecha.',
      '',
      '     ⚠️  Resultado em PROSA — mesmo com comandos curl, prints ou narrativa',
      '     detalhada do teste — REPROVA o setup e desperdiça a execução inteira.',
      '     O que vale é o JSON acima no resultado final; nada substitui o formato.',
      '',
      '4.4. ANTES de marcar ::DONE::, auto-cheque o formato do seu resultado final:',
      '     RESULTADO=\'<seu resultado final com o bloco JSON>\'',
      '     jq -e \'.checklist.structure and .checklist.configSchemaMigrations and .checklist.registries and .checklist.repoPath and (.smoke_test.status >= 200 and .smoke_test.status < 300)\' <<< "$RESULTADO"',
      '     (equivalente sem jq: node -e \'const e=JSON.parse(process.argv[1]);if(!(e.checklist&&e.checklist.structure&&e.checklist.configSchemaMigrations&&e.checklist.registries&&e.checklist.repoPath&&e.smoke_test&&e.smoke_test.status>=200&&e.smoke_test.status<300))process.exit(1)\' "$RESULTADO")',
      '     Se a auto-checagem falhar, corrija o resultado — nunca conclua com evidência inválida.',
      '',
      '=== PASSO 5: FINALIZAÇÃO ===',
      '',
      '5.1. Faça commit e push de TODAS as alterações.',
      '5.2. NÃO publique nada por projeto: apenas a própria biblioteca é publicada',
      '     (ela já seleciona o projeto do usuário logado).',
      '5.3. Registre no resultado:',
      '     - Lista de todos os registros criados (schema-registry, front registry,',
      '       seed, Dockerfiles, lockfile, agente no gateway)',
      '     - Confirme o agente dedicado criado e vinculado somente se o plano exigir (se aplicável)',
      '     - Qualquer bloqueio ou pendência',
      '',
      '⚠️  O gate do motor vai verificar cada item do checklist antes de aceitar',
      '    a tarefa como concluída. Itens faltantes = tarefa bloqueada.',
    ];
    return linhas.join('\n');
  }

  /** Brief de setup para repositório independente já existente. */
  /**
   * task-p2-1429 (subtarefa 2/2537): redação da missão de setup standalone —
   * PROCEDIMENTOS BÁSICOS, sem criar ambiente da biblioteca. Projetos fora do
   * monorepo (ex.: painel) nunca passam pelo scaffold blue-green; o setup deve
   * apenas: (1) verificar bind/repo e branch de trabalho; (2) garantir o artefato
   * docs/CONTEXTO-ANALISTA.md na raiz do repo (minuta mínima + commit na branch
   * de integração do setup quando ausente); (3) rodar build_command e
   * unit_test_command condicionais (omitir quando NULL, sem reprovar por isso);
   * (4) produzir evidência JSON no schema aceito pelo gate da subtarefa 1
   * (ProjectSetupGate.validateSetupCompletion com layout='standalone' e
   * deployKind) — smoke_test de ambiente só quando o standalone tem deploy
   * próprio (deploy_kind ≠ 'manual').
   */
  private montarMissaoSetupStandalone(
    projetoCaptado: typeof projetosCaptados.$inferSelect,
    plataformaProjetoId: number,
    motorConfig: {
      repoPath: string | null
      branchTrabalho: string | null
      gitRemote: string | null
      buildCommand?: string | null
      unitTestCommand?: string | null
      deployKind?: string | null
    },
  ): string {
    const repo = motorConfig.repoPath || '(repo_path não cadastrado — bloquear com repo_inacessivel)'
    const branch = motorConfig.branchTrabalho || '(branch_trabalho não cadastrada)'
    const remote = motorConfig.gitRemote || '(git_remote não cadastrado)'
    const buildCommand = String(motorConfig.buildCommand ?? '').trim()
    const unitTestCommand = String(motorConfig.unitTestCommand ?? '').trim()
    const deployKind = String(motorConfig.deployKind ?? '').trim()
    // Smoke só é exigido quando o gate não o dispensa: a dispensa canônica
    // (ProjectSetupGate.setupSmokeTestWaived) é exatamente standalone +
    // deploy_kind='manual'. Qualquer outro valor (inclusive ausente) mantém a
    // exigência — a missão nunca ensina evidência que o gate reprovaria.
    const exigeSmoke = deployKind !== 'manual'
    const passosBasicos: string[] = [
      '=== PROCEDIMENTO 1: REPO DE TRABALHO (bind + branch) ===',
      `1.1. Verifique se o repo_path ${repo} está acessível AO CONTAINER DO MOTOR (bind mount no compose).`,
      '     Se o diretório não existir/estiver inacessível no container, BLOQUEIE com a mensagem',
      "     'bind ausente no compose' apontando /data/workspace/INFRA.md (monte o repo_path como volume no container do Motor).",
      '     NÃO crie ambiente, NÃO clone o repo em outro lugar, NÃO altere compose.',
      `1.2. Valide a branch de trabalho: git -C <repo> rev-parse --verify ${branch}`,
      '     (branch inexistente = bloqueio explícito branch_trabalho_invalida, nunca continue).',
      '',
      '=== PROCEDIMENTO 2: ARTEFATO DE CONTEXTO (docs/CONTEXTO-ANALISTA.md NA RAIZ DO REPO) ===',
      '2.1. Se docs/CONTEXTO-ANALISTA.md já existe na raiz do repo standalone: NÃO sobrescreva — apenas confirme.',
      '2.2. Se ausente: inspecione package.json, src/, docs/ e testes e gere MINUTA MÍNIMA com:',
      '     - identidade e escopo do projeto (nome, slug, descrição captada);',
      `     - repo/branch/layout: repo_path ${repo} · branch_trabalho ${branch} · project_layout standalone;`,
      '     - arquitetura resumida real (módulos, portas, dependências — sem inventar estrutura);',
      '     - comandos de verificação do projeto (build/teste reais encontrados no package.json).',
      `2.3. Committe a minuta na branch de integração do setup (branch ${branch} do repo do projeto${motorConfig.gitRemote ? `; push para ${remote}` : ''}).`,
      '',
      '=== PROCEDIMENTO 3: GATES BÁSICOS (build + testes unitários, condicionais) ===',
      buildCommand
        ? `3.1. Execute o build_command do projeto_motor_config: \`${buildCommand}\` (working dir = raiz do repo).`
        : '3.1. build_command NÃO está cadastrado no projeto_motor_config — OMITA o gate de build (ausência não reprova o setup).',
      unitTestCommand
        ? `3.2. Execute o unit_test_command: \`${unitTestCommand}\` (working dir = raiz do repo).`
        : '3.2. unit_test_command NÃO está cadastrado no projeto_motor_config — OMITA o gate de teste (ausência não reprova o setup).',
      '3.3. Registre na evidência, para cada gate executado: exit_code numérico e saída resumida (últimas linhas, sem segredos).',
      '     Gate definido que falhou (exit_code ≠ 0) = setup NÃO verified — bloqueie com a razão e o log resumido.',
      '',
    ]
    const evidencia = exigeSmoke
      ? [
          'EVIDÊNCIA OBRIGATÓRIA no resultado da subtarefa, em JSON (schema aceito pelo gate):',
          '{"checklist":{"repoInspected":true,"analystContext":true,"commitPush":true},"gates":{"build":{"command":"...","exit_code":0,"resumo":"..."},"unit_test":{"command":"...","exit_code":0,"resumo":"..."}},"smoke_test":{"url":"http://...","method":"GET","status":200,"response_body":"...","timestamp":"2026-12-30T00:00:00.000Z"},"origem":"setup_standalone_com_deploy"}',
          'Este standalone não está em deploy_kind=\'manual\' (valor: ' + (deployKind || 'não cadastrado') + '): o gate exige smoke_test HTTP 2xx REAL do deploy PRÓPRIO do projeto, além do checklist e dos gates.',
        ]
      : [
          'EVIDÊNCIA OBRIGATÓRIA no resultado da subtarefa, em JSON (schema aceito pelo gate):',
          '{"checklist":{"repoInspected":true,"analystContext":true,"commitPush":true},"gates":{"build":{"command":"' + (buildCommand || 'npm run build') + '","exit_code":0,"resumo":"<últimas linhas>"},"unit_test":{"command":"' + (unitTestCommand || 'npm test') + '","exit_code":0,"resumo":"<últimas linhas>"}},"origem":"setup_standalone_sem_ambiente"}',
          '- checklist: os três itens devem ser true (repo inspecionado, artefato de contexto garantido, commit feito);',
          '- gates: inclua APENAS os comandos cadastrados (omitir build e/ou unit_test quando não cadastrados — ausência não reprova);',
          "- origem: use exatamente 'setup_standalone_sem_ambiente';",
          "- NÃO produza smoke_test: com deploy_kind='manual' não há ambiente da biblioteca para este projeto — o gate dispensa smoke e exige apenas checklist + artefato em disco.",
        ]
    const linhas = [
      `MISSÃO — Setup standalone do projeto "${projetoCaptado.nome}" (slug: ${projetoCaptado.slug})`,
      '',
      'O projeto JÁ EXISTE neste repositório independente, FORA da biblioteca-global. Este setup executa',
      'somente PROCEDIMENTOS BÁSICOS de verificação — NÃO cria ambiente, NÃO faz scaffold, NÃO faz deploy.',
      `plataformaProjetoId = ${plataformaProjetoId}.`,
      `REPO DO PROJETO (repo_path): ${repo}`,
      `BRANCH DE TRABALHO (branch_trabalho): ${branch}`,
      `REMOTE DO PROJETO (git_remote): ${remote}`,
      `DEPLOY KIND: ${deployKind || '(não cadastrado)'} · BUILD_COMMAND: ${buildCommand || '(não cadastrado)'} · UNIT_TEST_COMMAND: ${unitTestCommand || '(não cadastrado)'}`,
      '',
      'RESTRIÇÕES OBRIGATÓRIAS (procedimentos básicos — nada de ambiente):',
      '- NUNCA scaffoldar o projeto.',
      `- NUNCA criar projects/${projetoCaptado.slug} na biblioteca-global.`,
      '- NUNCA criar ou alterar qualquer arquivo na biblioteca-global/monorepo.',
      '- NUNCA executar passos de schema-registry, registry do front, banco projeto_<id>, lockfile da raiz ou Dockerfiles do monorepo.',
      '- NUNCA criar ambiente blue-green, deploy de ambiente da biblioteca, containers ou smoke_test de ambiente da Biblioteca Global' + (exigeSmoke ? ' (o smoke abaixo é contra o deploy PRÓPRIO do projeto, não o ambiente da biblioteca)' : ' (deploy_kind=manual: não existe ambiente deste projeto no stack da biblioteca)') + '.',

      '- NUNCA alterar compose.yaml/config do OpenClaw; se faltar bind, bloqueie e aponte /data/workspace/INFRA.md.',
      '',
      'Execute os procedimentos abaixo, nesta ordem:',
      '',
      ...passosBasicos,
      ...(exigeSmoke
        ? [
            '=== PROCEDIMENTO 4 (deploy_kind ≠ manual): SMOKE NO DEPLOY PRÓPRIO ===',
            '4.1. Execute o deploy do próprio projeto conforme a infraestrutura existente dele e faça smoke test HTTP',
            '     real contra o ambiente do projeto (resposta 2xx). NÃO use ambiente da biblioteca.',
            '',
          ]
        : []),
      ...evidencia,
      '',
      '⚠️ Resultado em PROSA — mesmo com comandos e prints — REPROVA o setup e desperdiça a execução: o que vale é o bloco JSON de evidência acima no resultado final.',
      `Antes de ::DONE::, auto-cheque o formato: ${exigeSmoke ? "jq -e '.checklist.repoInspected and .checklist.analystContext and .checklist.commitPush and (.smoke_test.status >= 200 and .smoke_test.status < 300)'" : "jq -e '.checklist.repoInspected and .checklist.analystContext and .checklist.commitPush and (.smoke_test == null)'"} <<< "$RESULTADO" (ou node -e equivalente com JSON.parse).`,
      '',
      'Não publique pela API da Biblioteca Global; este setup pertence exclusivamente ao repo do projeto standalone.',
    ]
    return linhas.join('\n')
  }

  // ============================================================================
  // GIT INSPECTION (ferramenta de resolução de conflitos)
  // ============================================================================

  /**
   * Resolve repoPath e branch de integração para uma tarefa.
   * A branch de integração segue a convenção: motor-v3-work/integration-<externalId>
   * Se externalId não estiver disponível, usa o ID numérico.
   * 
   * Resolve o repoPath para a raiz do repositório git e calcula o subdiretório
   * do projeto dentro do monorepo. Isso é necessário porque:
   * - O repoPath armazenado pode apontar para um subdiretório do projeto (ex: projects/gerenteagentes)
   * - Os comandos git precisam ser executados a partir da raiz do repositório
   * - A listagem de arquivos deve ser filtrada pelo subdiretório do projeto
   */
  private async resolverContextoGitTarefa(
    projeto: ProjetoResumo,
    tarefaId: number,
  ): Promise<{
    repoPath: string;
    integrationBranch: string;
    baseBranch: string;
    taskRef: string;
    branchExists: boolean;
    externalId: string | null;
    projectSubdir: string;
    integrationCommitSha: string | null;
    baseCommitSha: string | null;
    mergeCommitSha: string | null;
  }> {
    const db = await this.dbDoMotor();

    // Buscar tarefa com externalId e projetoId
    const [tarefa] = await db
      .select({
        projetoId: tarefas.projetoId,
        externalId: tarefas.externalId,
      })
      .from(tarefas)
      .where(eq(tarefas.id, tarefaId))
      .limit(1);

    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');

    // Buscar repoPath via projeto_motor_config
    const [config] = await db
      .select({ repoPath: projetoMotorConfig.repoPath })
      .from(projetoMotorConfig)
      .where(eq(projetoMotorConfig.projetoId, tarefa.projetoId))
      .limit(1);

    if (!config) {
      throw new NotFoundException('Configuração do motor não encontrada para o projeto da tarefa');
    }

    // Resolver repoPath para a raiz do repositório
    const { repoRoot, projectSubdir } = await this.resolverRepoRootESubdir(config.repoPath);

    // Branch de integração: convenção motor-v3-work/integration-<identificador canônico>.
    // Tarefa 1389 (irmão 3): fallback numérico em vez do prefixo sintético `task-` — o id canônico é sempre o numérico.
    const taskIdentifier = tarefa.externalId || String(tarefaId);
    const integrationBranch = `motor-v3-work/integration-${taskIdentifier}`;
    const baseBranch = 'base-desenvolvimento';

    const [facts] = await db
      .select({
        integrationCommitSha: taskRuntimeFacts.integrationCommitSha,
        baseCommitSha: taskRuntimeFacts.baseCommitSha,
        mergeCommitSha: taskRuntimeFacts.mergeCommitSha,
      })
      .from(taskRuntimeFacts)
      .where(eq(taskRuntimeFacts.tarefaId, tarefaId))
      .limit(1);

    const branchExists = this.gitInspector
      ? await this.gitInspector.branchExists(repoRoot, integrationBranch)
      : false;
    const integrationCommitSha = facts?.integrationCommitSha ?? null;
    const baseCommitSha = facts?.baseCommitSha ?? null;
    const mergeCommitSha = facts?.mergeCommitSha ?? null;

    // A branch temporária é preferida enquanto existe. Depois da limpeza,
    // o commit persistido é a referência permanente da tarefa.
    let taskRef = integrationBranch;
    if (!branchExists) {
      const evidenceExists = integrationCommitSha && this.gitInspector
        ? await this.gitInspector.commitExists(repoRoot, integrationCommitSha)
        : false;
      if (!evidenceExists) {
        throw new NotFoundException(
          `Branch de integração '${integrationBranch}' não encontrada e não há evidência de commit integrada para a tarefa`,
        );
      }
      taskRef = integrationCommitSha!;
    }

    return {
      repoPath: repoRoot,
      integrationBranch,
      baseBranch,
      taskRef,
      branchExists,
      externalId: tarefa.externalId,
      projectSubdir,
      integrationCommitSha,
      baseCommitSha,
      mergeCommitSha,
    };
  }

  /**
   * Resolve o caminho do repositório para a raiz do git e calcula o subdiretório.
   * Tenta primeiro o caminho original; se falhar, tenta o mapeamento host→container.
   */
  private async resolverRepoRootESubdir(repoPath: string): Promise<{ repoRoot: string; projectSubdir: string }> {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { resolve, relative } = await import('node:path');
    const execFileAsync = promisify(execFile);

    // Função auxiliar para tentar resolver a raiz do repo
    const tentarResolverRaiz = async (caminho: string): Promise<string | null> => {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
          cwd: caminho,
          timeout: 5000,
        });
        return stdout.trim();
      } catch {
        return null;
      }
    };

    // Tentar com o caminho original
    let repoRoot = await tentarResolverRaiz(repoPath);
    
    // Se falhou, tentar mapeamento host→container
    if (!repoRoot) {
      const hostPrefix = '/home/alexandre/codigofonte/';
      const containerPrefix = '/data/workspace/projects/codigofonte/';
      if (repoPath.startsWith(hostPrefix)) {
        const mappedPath = containerPrefix + repoPath.slice(hostPrefix.length);
        repoRoot = await tentarResolverRaiz(mappedPath);
        if (repoRoot) {
          this.logger.log(`repoPath original inacessível, usando mapeamento: ${repoPath} → ${repoRoot}`);
        }
      }
    }

    if (!repoRoot) {
      throw new BadRequestException(`Não foi possível resolver a raiz do repositório para: ${repoPath}`);
    }

    // Calcular o subdiretório relativo à raiz
    const absoluteRepoPath = resolve(repoPath.startsWith('/home/alexandre/') 
      ? '/data/workspace/projects/codigofonte/' + repoPath.slice('/home/alexandre/codigofonte/'.length)
      : repoPath);
    const projectSubdir = relative(repoRoot, absoluteRepoPath);
    
    // Se o subdiretório for vazio ou '.', o projeto está na raiz
    const normalizedSubdir = (!projectSubdir || projectSubdir === '.') ? '' : projectSubdir;

    return { repoRoot, projectSubdir: normalizedSubdir };
  }

  /**
   * Lista commits entre base-desenvolvimento e a branch de integração da tarefa.
   */
  async listarCommitsTarefa(projeto: ProjetoResumo, tarefaId: number) {
    if (!this.gitInspector) throw new BadRequestException('GitInspectorService não disponível');
    const ctx = await this.resolverContextoGitTarefa(projeto, tarefaId);

    const fromRef = ctx.branchExists ? ctx.baseBranch : (ctx.baseCommitSha ?? ctx.baseBranch);
    const commits = await this.gitInspector.listCommits(ctx.repoPath, fromRef, ctx.taskRef);
    return {
      taskId: tarefaId,
      integrationBranch: ctx.integrationBranch,
      baseBranch: ctx.baseBranch,
      ref: ctx.taskRef,
      integrationCommitSha: ctx.integrationCommitSha,
      baseCommitSha: ctx.baseCommitSha,
      mergeCommitSha: ctx.mergeCommitSha,
      projectSubdir: ctx.projectSubdir,
      commits,
    };
  }

  /**
   * Árvore de arquivos em um ref da tarefa.
   * Se ref não informado, usa a branch de integração.
   * Filtra pelo subdiretório do projeto para mostrar apenas arquivos relevantes.
   */
  async listarArvoreTarefa(projeto: ProjetoResumo, tarefaId: number, ref?: string) {
    if (!this.gitInspector) throw new BadRequestException('GitInspectorService não disponível');
    const ctx = await this.resolverContextoGitTarefa(projeto, tarefaId);

    const targetRef = ref || ctx.taskRef;
    const tree = await this.gitInspector.listTree(ctx.repoPath, targetRef, ctx.projectSubdir);
    return {
      taskId: tarefaId,
      ref: targetRef,
      integrationCommitSha: ctx.integrationCommitSha,
      baseCommitSha: ctx.baseCommitSha,
      mergeCommitSha: ctx.mergeCommitSha,
      projectSubdir: ctx.projectSubdir,
      tree,
    };
  }

  /**
   * Conteúdo de um arquivo em um ref específico.
   * O filePath é relativo ao subdiretório do projeto; constrói o path completo
   * relativo à raiz do repo antes de chamar getFileContent.
   */
  async conteudoArquivoTarefa(
    projeto: ProjetoResumo,
    tarefaId: number,
    ref: string,
    filePath: string,
  ) {
    if (!this.gitInspector) throw new BadRequestException('GitInspectorService não disponível');
    if (!ref) throw new BadRequestException('Parâmetro ref é obrigatório');
    if (!filePath) throw new BadRequestException('Parâmetro path é obrigatório');

    const ctx = await this.resolverContextoGitTarefa(projeto, tarefaId);
    // Construir o path relativo à raiz do repo: projectSubdir + filePath
    const fullPath = ctx.projectSubdir ? `${ctx.projectSubdir}/${filePath}` : filePath;
    const content = await this.gitInspector.getFileContent(ctx.repoPath, ref, fullPath);
    return {
      taskId: tarefaId,
      ref,
      integrationCommitSha: ctx.integrationCommitSha,
      baseCommitSha: ctx.baseCommitSha,
      mergeCommitSha: ctx.mergeCommitSha,
      path: filePath,
      fullPath,
      content,
    };
  }

  /**
   * Diff estruturado entre dois refs.
   */
  async diffTarefa(
    projeto: ProjetoResumo,
    tarefaId: number,
    from: string,
    to: string,
  ) {
    if (!this.gitInspector) throw new BadRequestException('GitInspectorService não disponível');
    if (!from) throw new BadRequestException('Parâmetro from é obrigatório');
    if (!to) throw new BadRequestException('Parâmetro to é obrigatório');

    const ctx = await this.resolverContextoGitTarefa(projeto, tarefaId);
    const files = await this.gitInspector.diff(ctx.repoPath, from, to);
    return {
      taskId: tarefaId,
      from,
      to,
      ref: ctx.taskRef,
      integrationCommitSha: ctx.integrationCommitSha,
      baseCommitSha: ctx.baseCommitSha,
      mergeCommitSha: ctx.mergeCommitSha,
      projectSubdir: ctx.projectSubdir,
      files,
    };
  }

  /**
   * Simulação de merge (dry-run) entre branch de integração e base-desenvolvimento.
   */
  async simularMergeTarefa(projeto: ProjetoResumo, tarefaId: number) {
    if (!this.gitInspector) throw new BadRequestException('GitInspectorService não disponível');
    const ctx = await this.resolverContextoGitTarefa(projeto, tarefaId);

    if (!ctx.branchExists) {
      const integrated = await this.gitInspector.isAncestor(
        ctx.repoPath,
        ctx.taskRef,
        ctx.baseBranch,
      );
      if (integrated) {
        return {
          taskId: tarefaId,
          projectSubdir: ctx.projectSubdir,
          status: 'already_integrated',
          message: `Tarefa já integrada em ${ctx.baseBranch}`,
          ref: ctx.taskRef,
          integrationCommitSha: ctx.integrationCommitSha,
          baseCommitSha: ctx.baseCommitSha,
          mergeCommitSha: ctx.mergeCommitSha,
          mergeCommitShaEffective: ctx.mergeCommitSha ?? ctx.integrationCommitSha,
        };
      }
      throw new NotFoundException(
        `Branch de integração '${ctx.integrationBranch}' não encontrada e o commit persistido ainda não foi integrado em '${ctx.baseBranch}'`,
      );
    }

    const result = await this.gitInspector.simulateMerge(ctx.repoPath, ctx.baseBranch, ctx.integrationBranch);
    return {
      taskId: tarefaId,
      projectSubdir: ctx.projectSubdir,
      status: 'pending',
      ref: ctx.taskRef,
      integrationCommitSha: ctx.integrationCommitSha,
      baseCommitSha: ctx.baseCommitSha,
      mergeCommitSha: ctx.mergeCommitSha,
      ...result,
    };
  }

  /**
   * Publica um evento realtime para o Mapa de Agentes.
   * O evento só é publicado se o RealtimeService estiver disponível.
   * A publicação deve ocorrer APÓS o commit da transação que alterou o estado.
   */
  publicarEventoRealtime(evento: Omit<RealtimeIngressEvent, 'eventId' | 'occurredAt'> & { eventId?: string; occurredAt?: string }): void {
    if (!this.realtime) {
      this.logger.warn('RealtimeService não disponível — evento realtime não publicado');
      return;
    }
    try {
      const envelope: RealtimeIngressEvent = {
        eventId: evento.eventId ?? randomUUID(),
        occurredAt: evento.occurredAt ?? new Date().toISOString(),
        source: evento.source ?? 'gerenteagentes-api',
        projectId: evento.projectId,
        taskId: evento.taskId,
        type: evento.type,
        payload: evento.payload ?? {},
        ...(evento.sourceTaskId ? { sourceTaskId: evento.sourceTaskId } : {}),
        ...(evento.sourceProjectSlug ? { sourceProjectSlug: evento.sourceProjectSlug } : {}),
        ...(evento.subtaskId !== undefined ? { subtaskId: evento.subtaskId } : {}),
      };
      this.realtime.publicar(envelope);
    } catch (error) {
      this.logger.error(`Falha ao publicar evento realtime: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Constrói o snapshot do Mapa de Agentes (contrato §4.1, task-p2-1298/2210).
   *
   * Escopo decidido e registrado no contrato: o canal `map` é roteado pelo
   * TENANT da Biblioteca (`projectId` = projeto do tenant, ex.: 640) e o
   * snapshot permanece GLOBAL por tenant. A identidade de projeto de cada
   * tarefa viaja em `managedProjectId` (`tarefas.projeto_id`) — o front usa
   * esse campo e NUNCA o `projectId` do envelope (bug B1).
   *
   * Status/capacityWait são derivados em LOTE por SQL agregado (2 queries),
   * replicando a precedência canônica de
   * `RealtimeMutationBoundaryService.status`/`DerivedTaskStatusResolver`.
   * Não há mais 1 HTTP ao motor por tarefa (bug B3).
   */
  async construirSnapshotMapa(projectId: number): Promise<AgentMapSnapshot> {
    const db = await this.dbDoMotor();
    const tarefasDoProjeto = await db
      .select({
        id: tarefas.id,
        projetoId: tarefas.projetoId,
        titulo: tarefas.titulo,
        externalId: tarefas.externalId,
        pausedAt: tarefas.pausedAt,
        updatedAt: tarefas.updatedAt,
      })
      .from(tarefas);
    const tarefaIds = tarefasDoProjeto.map((tarefa) => Number(tarefa.id));

    // Query 1 — fatos por tarefa (precedência canônica: terminal > monitor_fix >
    // paused > analyzing > awaiting_clarification > blocked > subtarefas).
    // `deploy_swap`/`setup_*` existem no motor desde a migration 0125.
    const fatosPorTarefa = new Map<number, Record<string, unknown>>();
    if (tarefaIds.length > 0) {
      const [fatosRows] = await db.execute(
        sql`SELECT t.id AS tarefaId, t.paused_at AS pausedAt, t.resource_wait_key AS resourceWaitKey,
                  f.terminal_status AS terminalStatus, f.analysis_started_at AS analysisStartedAt,
                  f.clarification_pending_at AS clarificationPendingAt, f.integration_confirmed_at AS integrationConfirmedAt,
                  f.capacity_wait_phase AS capacityWaitPhase, f.capacity_wait_reason_code AS capacityWaitReasonCode,
                  f.capacity_wait_limit_scope AS capacityWaitLimitScope, f.capacity_wait_limit_value AS capacityWaitLimitValue,
                  f.capacity_wait_provider AS capacityWaitProvider, f.capacity_wait_retry_at AS capacityWaitRetryAt,
                  f.capacity_wait_setup_state AS capacityWaitSetupState, f.capacity_wait_setup_error AS capacityWaitSetupError,
                  f.capacity_wait_detail AS capacityWaitDetail,
                  EXISTS(SELECT 1 FROM tarefa_contextos_execucao cix WHERE cix.tarefa_id = t.id AND cix.estado = 'awaiting_human') AS awaitingInteraction,
                  EXISTS(SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL) AS hasActiveBlocker,
                  EXISTS(SELECT 1 FROM deploy_requests d WHERE d.tarefa_id = t.id AND d.status = 'succeeded') AS deploySucceeded,
                  EXISTS(SELECT 1 FROM deploy_requests d WHERE d.tarefa_id = t.id AND d.status = 'failed') AS deployFailed,
                  EXISTS(SELECT 1 FROM deploy_requests d WHERE d.tarefa_id = t.id AND d.status = 'cancelled' AND d.last_error LIKE 'Adjudica\u00e7\u00e3o administrativa sem deploy%') AS administrativeDeployCancelled,
                  EXISTS(SELECT 1 FROM motor_active_executions mae WHERE mae.tarefa_id = t.id AND mae.phase = 'monitor' AND mae.expires_at > NOW()) AS activeMonitorFix
             FROM tarefas t
             LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
            WHERE t.id IN (${sql.join(tarefaIds.map((id) => sql.raw(String(id))), sql.raw(', '))})`,
      );
      for (const row of fatosRows as unknown as Array<Record<string, unknown>>) {
        fatosPorTarefa.set(Number(row.tarefaId), row);
      }

      // Query 2 — agregação das subtarefas por tarefa (1 query para todas).
      const [subRows] = await db.execute(
        sql`SELECT s.tarefa_id AS tarefaId, s.status,
                  (s.completion_kind = 'code_change' OR s.workspace_status = 'integrated') AS integratedCode,
                  (s.completion_kind IS NOT NULL AND s.completion_kind IN ('analysis','no_code_change','external_operation')) AS nonCodeKind
             FROM subtarefas s
            WHERE s.tarefa_id IN (${sql.join(tarefaIds.map((id) => sql.raw(String(id))), sql.raw(', '))})`,
      );
      for (const row of subRows as unknown as Array<Record<string, unknown>>) {
        const tarefaId = Number(row.tarefaId);
        if (!fatosPorTarefa.has(tarefaId)) fatosPorTarefa.set(tarefaId, { id: tarefaId });
        const agregado = (fatosPorTarefa.get(tarefaId) as Record<string, unknown> & { subtaskStatuses?: string[] });
        agregado.subtaskStatuses = agregado.subtaskStatuses ?? [];
        agregado.subtaskStatuses.push(String(row.status ?? ''));
        agregado.hasIntegratedCode = Boolean(row.integratedCode) || agregado.hasIntegratedCode;
        agregado.allNonCode = agregado.allNonCode === undefined ? Boolean(row.nonCodeKind) : agregado.allNonCode && Boolean(row.nonCodeKind);
      }
    }

    const tasksWithStatus = tarefasDoProjeto.map((tarefa) => {
      const fatos: Record<string, unknown> = fatosPorTarefa.get(Number(tarefa.id)) ?? {};
      const subtaskStatuses = (fatos.subtaskStatuses as string[] | undefined) ?? [];
      // A precedência usa `paused_at` da LINHA FATO (mesma query agregada);
      // `tarefa.pausedAt` (seleção Drizzle) fica apenas como fallback defensivo.
      const pausedAt = (fatos.pausedAt as Date | null | undefined) ?? tarefa.pausedAt;
      const status = this.derivarStatusTarefaSnapshot(fatos, pausedAt, subtaskStatuses);
      return {
        taskId: Number(tarefa.id),
        title: tarefa.titulo || undefined,
        status,
        managedProjectId: Number(tarefa.projetoId),
        updatedAt: tarefa.updatedAt?.toISOString(),
        capacityWait: this.derivarCapacityWaitSnapshot(fatos, status),
        counters: {
          total: subtaskStatuses.length,
          pending: subtaskStatuses.filter((s) => ['pending', 'queued', 'planned'].includes(s)).length,
          running: subtaskStatuses.filter((s) => ['running', 'delivered', 'verifying'].includes(s)).length,
          completed: subtaskStatuses.filter((s) => ['verified', 'superseded'].includes(s)).length,
          failed: subtaskStatuses.filter((s) => ['failed', 'blocked'].includes(s)).length,
        },
      };
    });

    const counters = {
      total: tasksWithStatus.length,
      pending: tasksWithStatus.filter(t => t.status === 'planned' || t.status === 'paused').length,
      running: tasksWithStatus.filter(t => t.status === 'running' || t.status === 'analyzing' || t.status === 'executing').length,
      completed: tasksWithStatus.filter(t => ['completed', 'verified', 'closed', 'deployed'].includes(t.status)).length,
      failed: tasksWithStatus.filter(t => t.status === 'failed' || t.status === 'cancelled' || t.status === 'motor_fix').length,
    };

    return {
      projectId,
      tasks: tasksWithStatus,
      counters,
    };
  }

  /**
   * Derivação SQL-equivalente do status canônico da tarefa para o snapshot do
   * mapa. Replíca a precedência de `RealtimeMutationBoundaryService.status` e
   * `DerivedTaskStatusResolver.resolve` sobre os fatos já agregados em lote —
   * sem HTTP ao motor por tarefa (bug B3).
   */
  private derivarStatusTarefaSnapshot(
    fatos: Record<string, unknown>,
    pausedAt: Date | null,
    subtaskStatuses: string[],
  ): string {
    const terminal = String(fatos.terminalStatus ?? '').toLowerCase();
    if (['cancelled', 'failed', 'motor_fix'].includes(terminal)) return terminal;
    if (terminal === 'completed' && subtaskStatuses.length === 0) return 'closed';
    if (Number(fatos.activeMonitorFix ?? 0) === 1) return 'motor_fix';
    const resourceWait = fatos.resourceWaitKey == null || fatos.resourceWaitKey === '';
    if (pausedAt && resourceWait) {
      const allApproved = subtaskStatuses.length > 0 && subtaskStatuses.every((s) => ['verified', 'superseded'].includes(s));
      if (Number(fatos.deploySucceeded ?? 0) === 1) return 'deployed';
      if (allApproved && fatos.integrationConfirmedAt != null) return this.statusCompletaSnapshot(fatos, subtaskStatuses);
      if (allApproved && Number(fatos.deployFailed ?? 0) === 1) return 'completed';
      if (subtaskStatuses.length === 0) return 'draft';
      return 'paused';
    }
    if (fatos.analysisStartedAt && subtaskStatuses.length === 0) return 'analyzing';
    if (fatos.clarificationPendingAt) return 'awaiting_clarification';
    if (Number(fatos.awaitingInteraction ?? 0) === 1) return 'awaiting_interaction';
    if (Number(fatos.hasActiveBlocker ?? 0) === 1) return 'blocked';
    if (subtaskStatuses.includes('failed')) return 'failed';
    if (subtaskStatuses.includes('blocked')) return 'blocked';
    if (subtaskStatuses.some((s) => ['running', 'delivered', 'verifying'].includes(s))) return 'running';
    if (Number(fatos.deploySucceeded ?? 0) === 1) return 'deployed';
    const allApproved = subtaskStatuses.length > 0 && subtaskStatuses.every((s) => ['verified', 'superseded'].includes(s));
    if (allApproved && fatos.integrationConfirmedAt != null) return this.statusCompletaSnapshot(fatos, subtaskStatuses);
    if (allApproved && Number(fatos.deployFailed ?? 0) === 1) return 'completed';
    if (pausedAt && resourceWait) return 'paused';
    return subtaskStatuses.length > 0 ? 'ready' : 'planned';
  }

  /** `completed` vs `closed` quando todas as subtarefas foram aprovadas. */
  private statusCompletaSnapshot(fatos: Record<string, unknown>, subtaskStatuses: string[]): string {
    if (Number(fatos.administrativeDeployCancelled ?? 0) === 1) return 'closed';
    const temCodigoIntegrado = subtaskStatuses.length > 0 && Boolean(fatos.hasIntegratedCode);
    const todasExplicitamenteNaoCodigo = subtaskStatuses.length > 0 && Boolean(fatos.allNonCode);
    return !temCodigoIntegrado && todasExplicitamenteNaoCodigo ? 'closed' : 'completed';
  }

  /**
   * Espera de capacidade projetada para o snapshot: mesma guarda defensiva do
   * endpoint do motor (tarefa terminal nunca projeta espera — incidentes
   * 1023/1047). Lida da tabela física `task_runtime_facts` via SQL bruto,
   * pois as colunas `capacity_wait_*` não estão no registro Drizzle.
   */
  private derivarCapacityWaitSnapshot(fatos: Record<string, unknown>, status: string): AgentMapSnapshot['tasks'][number]['capacityWait'] {
    const terminal = String(fatos.terminalStatus ?? '').toLowerCase();
    if (terminal !== '' || ['completed', 'closed', 'deployed', 'cancelled', 'failed', 'motor_fix'].includes(status)) return null;
    const phase = fatos.capacityWaitPhase == null || fatos.capacityWaitPhase === '' ? null : String(fatos.capacityWaitPhase);
    if (!phase) return null;
    return {
      phase: phase as 'analysis' | 'development',
      reasonCode: String(fatos.capacityWaitReasonCode ?? 'global_limit') as NonNullable<AgentMapSnapshot['tasks'][number]['capacityWait']>['reasonCode'],
      limitScope: String(fatos.capacityWaitLimitScope ?? 'global') as NonNullable<AgentMapSnapshot['tasks'][number]['capacityWait']>['limitScope'],
      limitValue: Number(fatos.capacityWaitLimitValue ?? 0),
      provider: fatos.capacityWaitProvider == null ? null : String(fatos.capacityWaitProvider),
      retryAt: fatos.capacityWaitRetryAt == null ? null : new Date(String(fatos.capacityWaitRetryAt)).toISOString(),
      setupState: fatos.capacityWaitSetupState == null ? null : String(fatos.capacityWaitSetupState) as NonNullable<AgentMapSnapshot['tasks'][number]['capacityWait']>['setupState'],
      setupError: fatos.capacityWaitSetupError == null ? null : String(fatos.capacityWaitSetupError),
      detail: fatos.capacityWaitDetail == null ? null : String(fatos.capacityWaitDetail),
    };
  }

  /**
   * Retorna a análise de conflito de promoção persistida para a tarefa,
   * incluindo evidência completa (branches, commits, arquivos com excerpts).
   */
  async getPromotionConflictAnalysis(projeto: ProjetoResumo, tarefaId: number) {
    const db = await this.dbDoProjeto(projeto);
    const [rows] = await db.execute(
      sql`SELECT p.id, p.status, p.confidence, p.recommendation, p.report, p.error_message,
              p.base_branch, p.task_branch, p.base_commit, p.task_commit, p.merge_base_commit,
              p.conflict_files_json, p.evidence_json, p.attempts, p.created_at, p.updated_at
         FROM promotion_conflict_analyses p
         INNER JOIN tarefas t ON t.id = p.tarefa_id
        WHERE t.id = ${tarefaId}
        ORDER BY p.created_at DESC
        LIMIT 1`,
    );
    const row = (rows as unknown as any[])[0];
    if (!row) return null;

    // Parse evidence_json para extrair dados estruturados
    let evidence: any = null;
    try {
      evidence = typeof row.evidence_json === 'string' ? JSON.parse(row.evidence_json) : row.evidence_json;
    } catch {
      evidence = null;
    }

    // Parse conflict_files_json
    let conflictFiles: string[] = [];
    try {
      const raw = row.conflict_files_json;
      conflictFiles = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? JSON.parse(raw) as string[] : [];
    } catch {
      conflictFiles = [];
    }

    return {
      id: row.id,
      status: row.status,
      confidence: row.confidence,
      recommendation: row.recommendation,
      report: row.report,
      errorMessage: row.error_message,
      baseBranch: row.base_branch,
      taskBranch: row.task_branch,
      baseCommit: row.base_commit,
      taskCommit: row.task_commit,
      mergeBaseCommit: row.merge_base_commit,
      conflictFiles,
      evidence,
      attempts: row.attempts,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Persiste a decisão de resolução de conflito por arquivo (ours/theirs/both).
   */
  async resolvePromotionConflict(
    projeto: ProjetoResumo,
    tarefaId: number,
    resolutions: Array<{ path: string; decision: 'ours' | 'theirs' | 'both' }>,
  ) {
    if (!Array.isArray(resolutions) || resolutions.length === 0) {
      throw new BadRequestException('resolutions é obrigatório e deve ser um array não vazio');
    }

    const db = await this.dbDoProjeto(projeto);
    
    // Buscar a análise mais recente
    const [rows] = await db.execute(
      sql`SELECT p.id, p.evidence_json
         FROM promotion_conflict_analyses p
         INNER JOIN tarefas t ON t.id = p.tarefa_id
        WHERE t.id = ${tarefaId}
        ORDER BY p.created_at DESC
        LIMIT 1`,
    );
    const row = (rows as unknown as any[])[0];
    if (!row) {
      throw new NotFoundException('Nenhuma análise de conflito encontrada para esta tarefa');
    }

    // Parse evidence_json para validar arquivos
    let evidence: any = null;
    try {
      evidence = typeof row.evidence_json === 'string' ? JSON.parse(row.evidence_json) : row.evidence_json;
    } catch {
      evidence = null;
    }

    // Persistir resoluções como JSON no evidence
    const updatedEvidence = {
      ...evidence,
      resolutions: resolutions.reduce((acc, r) => {
        acc[r.path] = r.decision;
        return acc;
      }, {} as Record<string, string>),
      resolvedAt: new Date().toISOString(),
    };

    await db.execute(
      sql`UPDATE promotion_conflict_analyses
          SET evidence_json = ${JSON.stringify(updatedEvidence)}, status = 'resolved', updated_at = NOW()
        WHERE id = ${row.id}`,
    );

    return {
      success: true,
      analysisId: row.id,
      resolutions,
      resolvedAt: updatedEvidence.resolvedAt,
    };
  }

  // ============================================================================
  // FUNCIONALIDADES — CRUD (GF2, §9 do doc FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md)
  //
  // Escopo GF2: create/list/get/update + vincularTarefa + toggleDeployAutorizado.
  //
  // ✅ GF10 (subtarefa 4): toggleDeployAutorizado VALIDAR ao autorizar quando
  //    MOTOR_FEATURES_ENABLED estiver ligada (motor_configuracoes; desligada /
  //    ilegível = comportamento GF2 anterior intocado). Pré-condições espelhadas
  //    da política do motor (api/deploy-bloco-motivos.ts): todas as tarefas do
  //    bloco 'completed'/'verified' (irmãs 'cancelled' excluídas), sync_state=
  //    'ok' e last_synced_base_sha == HEAD atual da base (git com a mesma
  //    semântica origin→local da varredura GF8). Falha → 400 listando os
  //    motivos canônicos, sem gravar nada; git indisponível → 400
  //    'base_head_indisponivel' (fail-closed — a retenção `aguardando_bloco`
  //    do motor é a guarda final). Revogação nunca valida.
  //
  // ⚠️ Pendências explícitas (fora do escopo da GF2 — ver GF3/GF13 do doc):
  //  - TODO(GF3): a regra D10 (criação de funcionalidade e vínculo de tarefas
  //    exclusivos do Alexandre) ainda não é aplicada aqui — os métodos públicos
  //    não validam o ator. A UI do Mapa de agentes (GF3) é quem restringe a
  //    operação ao Alexandre.
  //  - TODO(GF13): as flags MOTOR_FEATURES_ENABLED / MOTOR_FEATURES_AUTOFIX_ENABLED
  //    (catálogo/seed) ainda não existem; quando existirem, o deploy por bloco
  //    deve operar atrás delas (default desligado até o piloto D11).
  // ============================================================================

  // ─── Validação de entrada (GF2) — acoplamento com a política da plataforma ───
  // Os 400 de validação de entrada EXPLÍCITA deste bloco carregam o código
  // canônico CODIGO_ERRO_VALIDACAO ('VALIDATION_ERROR') para que o filtro de
  // exceções da plataforma (ApiExceptionFilter → codigoDoErro) e a política
  // `erroReportavel` (packages/shared/src/error-report.ts) tratem essas
  // ocorrências como NÃO reportáveis: payload ruim do chamador, não defeito.
  // Erros que NÃO nascem de input explícito ficam FORA de propósito —
  // 'Falha ao criar funcionalidade' (falha inesperada), recusas de negócio do
  // toggleDeployAutorizado (GF10) e erros de banco/integração seguem SEM
  // marcador (code BAD_REQUEST) para continuarem reportáveis como possível
  // defeito real.

  /**
   * Guard clause de entrada da seção FUNCIONALIDADES: lança 400 com
   * `{ code: 'VALIDATION_ERROR', message }` — status HTTP e texto da mensagem
   * inalterados; apenas o marcador de validação é acrescentado. Usar somente
   * em validação de input explícito do bloco GF2.
   */
  private exigirEntradaValida(message: string): never {
    throw new BadRequestException({ code: CODIGO_ERRO_VALIDACAO, message });
  }

  /** Cria funcionalidade. Slug duplicado no MESMO projeto → 409 (não corrói a linha existente). */
  async criarFuncionalidade(
    projeto: ProjetoResumo,
    input: {
      projectSlug: string;
      slug: string;
      nome: string;
      descricao?: string | null;
      baseBranch?: string;
    },
  ) {
    const projectSlug = (input.projectSlug ?? '').trim();
    if (!projectSlug) this.exigirEntradaValida('projectSlug é obrigatório');
    const slug = (input.slug ?? '').trim();
    if (!slug) this.exigirEntradaValida('slug é obrigatório');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      this.exigirEntradaValida('slug deve ser kebab-case (letras minúsculas, números e hífen)');
    }
    const nome = (input.nome ?? '').trim();
    if (!nome) this.exigirEntradaValida('nome é obrigatório');

    const db = await this.dbDoMotor();
    // Conflicto antecipado: mensagem clara de 409 e nenhum INSERT é feito.
    // A UNIQUE (project_slug, slug) da migration 0112 é a guarda final contra race.
    const [existente] = await db
      .select({ id: funcionalidades.id })
      .from(funcionalidades)
      .where(and(eq(funcionalidades.projectSlug, projectSlug), eq(funcionalidades.slug, slug)))
      .limit(1);
    if (existente) {
      throw new ConflictException(
        `Funcionalidade "${projectSlug}/${slug}" já existe (id ${existente.id})`,
      );
    }

    let criado;
    try {
      const [result] = await db.insert(funcionalidades).values({
        projectSlug,
        slug,
        nome,
        descricao: input.descricao?.trim() || null,
        baseBranch: input.baseBranch?.trim() || 'base-desenvolvimento',
      });
      [criado] = await db
        .select()
        .from(funcionalidades)
        .where(eq(funcionalidades.id, Number(result.insertId)))
        .limit(1);
    } catch (err) {
      // Race entre a checagem acima e o INSERT: UNIQUE uq_projeto_slug → 409.
      if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ER_DUP_ENTRY') {
        throw new ConflictException(`Funcionalidade "${projectSlug}/${slug}" já existe`);
      }
      throw err;
    }
    if (!criado) throw new BadRequestException('Falha ao criar funcionalidade');
    return criado;
  }

  /** Lista funcionalidades (todas, ou de um projeto gerenciado via managedProjectId → projects_captados.slug). */
  async listarFuncionalidades(
    _projeto: ProjetoResumo,
    filtros?: { managedProjectId?: number },
  ) {
    const db = await this.dbDoMotor();
    const condicoes = [];
    if (filtros?.managedProjectId) {
      const [managedProject] = await db
        .select({ slug: projetosCaptados.slug })
        .from(projetosCaptados)
        .where(eq(projetosCaptados.id, Number(filtros.managedProjectId)))
        .limit(1);
      if (!managedProject) {
        throw new BadRequestException(
          `managedProjectId=${filtros.managedProjectId} não encontrado em projetos_captados`,
        );
      }
      condicoes.push(eq(funcionalidades.projectSlug, managedProject.slug));
    }
    const onde = condicoes.length > 0 ? and(...condicoes) : undefined;
    const linhas = (await db
      .select()
      .from(funcionalidades)
      .where(onde)
      .orderBy(asc(funcionalidades.id))) as Array<typeof funcionalidades.$inferSelect>;
    // GF12 (subtarefa 5): cada item traz os bloqueios ativos do bloco.
    const comBloqueios = await this.anexarBloqueiosAtivosDoBloco(db, linhas);
    // Tarefas da Funcionalidade: títulos das tarefas vinculadas (campo aditivo).
    return this.anexarTarefasVinculadas(db, comBloqueios);
  }

  /** Obtém funcionalidade por id. Id inexistente → 404. */
  async obterFuncionalidade(_projeto: ProjetoResumo, id: number) {
    const db = await this.dbDoMotor();
    const [funcionalidade] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, id))
      .limit(1);
    if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');
    // GF12 (subtarefa 5): get inclui os bloqueios ativos do bloco.
    const [comBloqueios] = await this.anexarBloqueiosAtivosDoBloco(db, [funcionalidade]);
    // Tarefas da Funcionalidade: mesmo campo aditivo da listagem.
    const [comTarefas] = await this.anexarTarefasVinculadas(db, [comBloqueios ?? funcionalidade]);
    return comTarefas ?? funcionalidade;
  }

  /**
   * Atualiza campos editáveis da funcionalidade (nome, descricao, baseBranch,
   * status). Slug é imutável — ele nomeia a branch feat/<slug>.
   */
  async atualizarFuncionalidade(
    _projeto: ProjetoResumo,
    id: number,
    input: {
      nome?: string;
      descricao?: string | null;
      baseBranch?: string;
      status?: 'em_andamento' | 'concluida';
    },
  ) {
    const db = await this.dbDoMotor();
    const [funcionalidade] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, id))
      .limit(1);
    if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');

    const atualizacao: Record<string, unknown> = { updatedAt: new Date() };
    if (input.nome !== undefined) {
      const nome = input.nome.trim();
      if (!nome) this.exigirEntradaValida('nome não pode ser vazio');
      atualizacao.nome = nome;
    }
    if (input.descricao !== undefined) {
      atualizacao.descricao = input.descricao?.trim() || null;
    }
    if (input.baseBranch !== undefined) {
      const baseBranch = input.baseBranch.trim();
      if (!baseBranch) this.exigirEntradaValida('baseBranch não pode ser vazio');
      atualizacao.baseBranch = baseBranch;
    }
    if (input.status !== undefined) {
      if (input.status !== 'em_andamento' && input.status !== 'concluida') {
        this.exigirEntradaValida('status deve ser em_andamento ou concluida (D12)');
      }
      atualizacao.status = input.status;
    }

    await db.update(funcionalidades).set(atualizacao as any).where(eq(funcionalidades.id, id));
    const [atualizada] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, id))
      .limit(1);
    return atualizada;
  }

  /**
   * Exclusão física de funcionalidade (task-p2-1229): só permite apagar bloco
   * sem tarefas vinculadas e sem ambiente de testes vivo. Ordem de checagem:
   * inexistente → 404; ≥1 tarefa com `tarefas.funcionalidade_id = id` → 409
   * `funcionalidade_tem_tarefas` (nada é apagado); `ambienteTesteStatus` em
   * ('subindo','ativo') → 409 `ambiente_teste_ativo` (evita vazar compose
   * project/portas órfãos); caso contrário DELETE físico da linha. As FKs
   * históricas (tarefas/bloqueios/deploy_requests/deploy_batches) são
   * ON DELETE SET NULL (migrations 0112–0114) — registros sobrevivem com
   * funcionalidade_id NULL. Nenhuma migration nova é necessária.
   */
  async excluirFuncionalidade(_projeto: ProjetoResumo, id: number) {
    const funcionalidadeId = Number(id);
    if (!Number.isSafeInteger(funcionalidadeId) || funcionalidadeId <= 0) {
      this.exigirEntradaValida('id de funcionalidade inválido');
    }

    const db = await this.dbDoMotor();
    const [funcionalidade] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, funcionalidadeId))
      .limit(1);
    if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');

    const [tarefaVinculada] = await db
      .select({ id: tarefas.id })
      .from(tarefas)
      .where(eq(tarefas.funcionalidadeId, funcionalidadeId))
      .limit(1);
    if (tarefaVinculada) {
      throw new ConflictException(
        'funcionalidade_tem_tarefas — funcionalidade possui tarefas vinculadas; desvincule-as antes de excluir',
      );
    }

    const statusAmbiente = funcionalidade.ambienteTesteStatus == null
      ? null
      : String(funcionalidade.ambienteTesteStatus);
    if (statusAmbiente === 'subindo' || statusAmbiente === 'ativo') {
      throw new ConflictException(
        'ambiente_teste_ativo — derrube o ambiente de testes antes de excluir a funcionalidade',
      );
    }

    await db.delete(funcionalidades).where(eq(funcionalidades.id, funcionalidadeId));
    return {
      id: funcionalidadeId,
      slug: funcionalidade.slug,
      nome: funcionalidade.nome,
      excluida: true,
    };
  }

  /**
   * Vincula tarefa existente a uma funcionalidade (grava tarefas.funcionalidade_id)
   * e devolve o estado atualizado da tarefa. Tarefa sem vínculo continua com NULL.
   * Tarefa ou funcionalidade inexistente → 404.
   * TODO(GF10/GF3): re-vínculo após o primeiro merge da tarefa e restrição do
   * ator (D10) entram nas fases seguintes — fora do escopo da GF2.
   */
  async vincularTarefa(
    _projeto: ProjetoResumo,
    taskId: number,
    input: { funcionalidadeId: number },
  ) {
    const funcionalidadeId = Number(input.funcionalidadeId);
    if (!Number.isSafeInteger(funcionalidadeId) || funcionalidadeId <= 0) {
      this.exigirEntradaValida('funcionalidadeId inválido');
    }

    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, taskId))
      .limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    const [funcionalidade] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, funcionalidadeId))
      .limit(1);
    if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');

    await db
      .update(tarefas)
      .set({ funcionalidadeId, updatedAt: new Date() })
      .where(eq(tarefas.id, taskId));

    const [atualizada] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, taskId))
      .limit(1);
    return {
      ...atualizada,
      funcionalidade: {
        id: funcionalidade.id,
        slug: funcionalidade.slug,
        nome: funcionalidade.nome,
        deployAutorizado: funcionalidade.deployAutorizado,
      },
    };
  }

  /**
   * Lista as tarefas DISPONÍVEIS para vínculo com a funcionalidade (subtarefa
   * task-p2-1311): tarefas do MESMO projeto da funcionalidade
   * (`projetos_captados.slug` = `funcionalidades.project_slug`) que ainda não
   * estejam concluídas/deployadas/canceladas — ou seja, não-terminais
   * (`TASK_STATUS_FINAIS` menos `failed`, o mesmo critério de
   * `listarTarefasDisponiveis` do mapa). Sem `status` materializado na tabela
   * (é derivado do runtime), o filtro usa `task_runtime_facts.terminal_status`
   * via LEFT JOIN: tarefa sem fato (ainda não executada) é incluída; tarefa com
   * terminal_status em ('completed','deployed','cancelled','closed',
   * 'finalizada','deployada','aborted') é excluída. `failed` NÃO é terminal
   * para este fim (tarefa falha pode serreativada e vinculada).
   */
  async listarTarefasDisponiveisParaFuncionalidade(
    _projeto: ProjetoResumo,
    funcionalidadeId: number,
  ): Promise<Array<Record<string, unknown>>> {
    const fid = Number(funcionalidadeId);
    if (!Number.isSafeInteger(fid) || fid <= 0) {
      this.exigirEntradaValida('id de funcionalidade inválido');
    }
    const db = await this.dbDoMotor();
    const [funcionalidade] = await db
      .select({ projectSlug: funcionalidades.projectSlug })
      .from(funcionalidades)
      .where(eq(funcionalidades.id, fid))
      .limit(1);
    if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');

    // task-p2-1311 (correção): o payload de cada item carrega `funcionalidadeId`
    // (vínculo atual da tarefa) — o painel usa para marcar visualmente as já
    // vinculadas; campo sempre presente no contrato (null quando não há vínculo).
    const linhas = (await db
      .select({
        id: tarefas.id,
        externalId: tarefas.externalId,
        titulo: tarefas.titulo,
        tipo: tarefas.tipo,
        projetoId: tarefas.projetoId,
        createdAt: tarefas.createdAt,
        updatedAt: tarefas.updatedAt,
        funcionalidadeId: tarefas.funcionalidadeId,
        terminalStatus: taskRuntimeFacts.terminalStatus,
      })
      .from(tarefas)
      .innerJoin(projetosCaptados, eq(tarefas.projetoId, projetosCaptados.id))
      .leftJoin(taskRuntimeFacts, eq(taskRuntimeFacts.tarefaId, tarefas.id))
      .where(
        and(
          eq(projetosCaptados.slug, funcionalidade.projectSlug),
          or(
            isNull(taskRuntimeFacts.terminalStatus),
            notInArray(taskRuntimeFacts.terminalStatus, [
              'completed', 'deployed', 'cancelled', 'closed', 'finalizada', 'deployada', 'aborted',
            ]),
          ),
        ),
      )
      .orderBy(desc(tarefas.createdAt))) as Array<Record<string, unknown>>;
    return linhas.map((linha) => ({
      ...linha,
      funcionalidadeId: linha.funcionalidadeId == null ? null : Number(linha.funcionalidadeId),
      terminalStatus: linha.terminalStatus ?? null,
    }));
  }

  /**
   * Desvincula tarefa de uma funcionalidade (zera `tarefas.funcionalidade_id`).
   * Espelho do `vincularTarefa`: ids inválidos → 400; tarefa inexistente → 404;
   * funcionalidade inexistente → 404; vínculo ausente
   * (`tarefa.funcionalidadeId !== funcionalidadeId`) → 409
   * `vinculo_inexistente`. Sucesso → UPDATE `funcionalidadeId: null` +
   * `updatedAt` e retorno da tarefa atualizada.
   */
  async desvincularTarefa(
    _projeto: ProjetoResumo,
    funcionalidadeId: number,
    taskId: number,
  ) {
    const fid = Number(funcionalidadeId);
    if (!Number.isSafeInteger(fid) || fid <= 0) {
      this.exigirEntradaValida('funcionalidadeId inválido');
    }
    const tid = Number(taskId);
    if (!Number.isSafeInteger(tid) || tid <= 0) {
      this.exigirEntradaValida('taskId inválido');
    }

    const db = await this.dbDoMotor();
    const [tarefa] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tid))
      .limit(1);
    if (!tarefa) throw new NotFoundException('Tarefa não encontrada');
    const [funcionalidade] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, fid))
      .limit(1);
    if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');

    if (Number(tarefa.funcionalidadeId) !== fid) {
      throw new ConflictException(
        'vinculo_inexistente — a tarefa não está vinculada a esta funcionalidade',
      );
    }

    await db
      .update(tarefas)
      .set({ funcionalidadeId: null, updatedAt: new Date() })
      .where(eq(tarefas.id, tid));

    const [atualizada] = await db
      .select()
      .from(tarefas)
      .where(eq(tarefas.id, tid))
      .limit(1);
    return atualizada ?? { ...tarefa, funcionalidadeId: null };
  }

  /**
   * Flip da flag deploy_autorizado e devolve o novo estado. Ao autorizar, grava
   * autorizado_por/autorizado_em; ao revogar, preserva o último autor (auditoria
   * do último estado autorizado).
   *
   * GF10 (subtarefa 4): ao AUTORIZAR com MOTOR_FEATURES_ENABLED ligada, valida
   * as pré-condições do bloco (espelho fiel da política do motor em
   * `api/deploy-bloco-motivos.ts`) e recusa com 400 listando os motivos
   * canônicos, sem gravar nada. Ao REVOGAR, nunca valida (o humano sempre pode
   * desautorizar). Flag desligada/ilegível = comportamento GF2 intocado.
   */
  async toggleDeployAutorizado(
    _projeto: ProjetoResumo,
    id: number,
    input: { autorizadoPor?: string } = {},
  ) {
    const db = await this.dbDoMotor();
    const [funcionalidade] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, id))
      .limit(1);
    if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');

    const novoValor = !funcionalidade.deployAutorizado;

    // Retenção do bloco na autorização (GF10): revogação nunca valida.
    // GF12 (subtarefa 5): o mesmo estado da flag governa a resolução dos
    // bloqueios do bloco após a autorização (ciclo fechado do §8.2.5).
    const autorizacaoGovernada = novoValor && (await this.motorFeaturesEnabled(db));
    if (autorizacaoGovernada) {
      const motivos = await this.avaliarPrecondicoesAutorizacaoBloco(db, funcionalidade);
      if (motivos.length > 0) {
        throw new BadRequestException(montarMensagemRecusaAutorizacao(motivos));
      }
    }

    const atualizacao: Record<string, unknown> = {
      deployAutorizado: novoValor,
      updatedAt: new Date(),
    };
    if (novoValor) {
      atualizacao.autorizadoPor = (input.autorizadoPor ?? 'usuario').slice(0, 100);
      atualizacao.autorizadoEm = new Date();
    }
    await db.update(funcionalidades).set(atualizacao as any).where(eq(funcionalidades.id, id));

    const [atualizada] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, id))
      .limit(1);

    // GF12 (subtarefa 5, §8.2.5): ao RE-AUTORIZAR com MOTOR_FEATURES_ENABLED
    // ligada (pré-condições GF10 já validadas acima — tarefa de correção aberta
    // mantém o bloco incompleto e recusa 400 antes daqui), resolve os bloqueios
    // ativos do BLOCO da funcionalidade (tarefa_id NULL). Revogação e flag
    // desligada nunca resolvem nada (comportamento GF2/GF10 byte a byte, payload
    // inalterado). Bloqueios vinculados a tarefa (tarefa_id NOT NULL) ficam de
    // fora — esses pertencem a `desbloquearTarefa`.
    if (autorizacaoGovernada) {
      const bloqueiosResolvidos = await this.resolverBloqueiosAtivosDoBloco(db, id);
      return { ...atualizada, bloqueios_resolvidos: bloqueiosResolvidos };
    }
    return atualizada;
  }

  /**
   * GF17 (subtarefa 4): ambiente de testes sob demanda. A orquestração mora no
   * motor (`motor-v3/src/features/ambiente-teste-exec.ts`); a API expõe as três
   * rotas do painel e proxia para `/api/motor/funcionalidade/:id/ambiente`
   * (padrão das demais ações de tarefa que exigem o motor). Motivos canônicos
   * do motor viram a mensagem do exceção Nest: 404 para
   * `funcionalidade_nao_encontrada`/`sem_ambiente`, 400 para o resto
   * (flag_desligada, funcionalidade_nao_em_andamento, ambiente_ja_ativo,
   * limite_ambientes, sem_porta_livre, ...). Motor inacessível → 503 honesto.
   */
  private async proxyAmbienteTeste(
    method: 'GET' | 'POST' | 'DELETE',
    funcionalidadeId: number,
  ): Promise<Record<string, unknown>> {
    const resp = await this.motorRequest(
      method,
      `/api/motor/funcionalidade/${funcionalidadeId}/ambiente`,
      undefined,
      this.motorHttpUrl,
    ).catch((err: unknown) => {
      const detalhe = err instanceof Error ? err.message : String(err);
      throw new ServiceUnavailableException(`motor_indisponivel: ${detalhe.slice(0, 200)}`);
    });
    let body: Record<string, unknown> = {};
    try {
      body = resp.body ? (JSON.parse(resp.body) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    if (resp.ok) return body;
    const motivo =
      typeof body.motivo === 'string' && body.motivo
        ? body.motivo
        : `motor_${resp.status}`;
    const detalhe = typeof body.detalhe === 'string' && body.detalhe ? ` — ${body.detalhe}` : '';
    if (resp.status === 404 || motivo === 'funcionalidade_nao_encontrada' || motivo === 'sem_ambiente') {
      throw new NotFoundException(`${motivo}${detalhe}`);
    }
    throw new BadRequestException(`${motivo}${detalhe}`);
  }

  /** POST funcionalidades/:id/ambiente — sobe o ambiente dedicado (async: 'subindo'). */
  async subirAmbienteFuncionalidade(_projeto: ProjetoResumo, funcionalidadeId: number) {
    return this.proxyAmbienteTeste('POST', funcionalidadeId);
  }

  /** GET funcionalidades/:id/ambiente — status consolidado (reconcilia 'subindo'). */
  async statusAmbienteFuncionalidade(_projeto: ProjetoResumo, funcionalidadeId: number) {
    return this.proxyAmbienteTeste('GET', funcionalidadeId);
  }

  /** DELETE funcionalidades/:id/ambiente — derruba sob demanda (limpa colunas na confirmação). */
  async derrubarAmbienteFuncionalidade(_projeto: ProjetoResumo, funcionalidadeId: number) {
    return this.proxyAmbienteTeste('DELETE', funcionalidadeId);
  }

  /**
   * GF12 (subtarefa 5): `UPDATE bloqueios SET resolved_at=NOW() WHERE
   * funcionalidade_id=? AND resolved_at IS NULL AND tarefa_id IS NULL` — devolve
   * a contagem resolvida. SELECT no mesmo predicado antes do UPDATE (o UPDATE é
   * idempotente); bloqueios de bloco têm tarefa_id NULL e não são enxergados por
   * igualdade estrita em `desbloquearTarefa` — só esta re-autorização os resolve.
   */
  private async resolverBloqueiosAtivosDoBloco(db: any, funcionalidadeId: number): Promise<number> {
    const ativos = await db
      .select({ id: bloqueios.id })
      .from(bloqueios)
      .where(and(
        eq(bloqueios.funcionalidadeId, funcionalidadeId),
        isNull(bloqueios.tarefaId),
        isNull(bloqueios.resolvedAt),
      ));
    const total = Array.isArray(ativos) ? ativos.length : 0;
    if (total === 0) return 0;
    await db
      .update(bloqueios)
      .set({ resolvedAt: new Date() })
      .where(and(
        eq(bloqueios.funcionalidadeId, funcionalidadeId),
        isNull(bloqueios.tarefaId),
        isNull(bloqueios.resolvedAt),
      ));
    return total;
  }

  /**
   * GF12 (subtarefa 5): bloqueios ATIVOS do bloco (funcionalidade_id preenchido,
   * tarefa_id NULL, resolved_at NULL) agrupados por funcionalidade, no shape do
   * painel: `{ block_reason, blocked_at, block_excerpt (≤500) }`. Só leitura.
   */
  private async maparBloqueiosAtivosDoBloco(
    db: any,
    funcionalidadeIds: number[],
  ): Promise<Map<number, IBloqueioResumoBloco[]>> {
    const mapa = new Map<number, IBloqueioResumoBloco[]>();
    const ids = [...new Set(funcionalidadeIds)].filter((n) => Number.isSafeInteger(n) && n > 0);
    if (ids.length === 0) return mapa;
    const linhas = await db
      .select({
        funcionalidadeId: bloqueios.funcionalidadeId,
        blockReason: bloqueios.blockReason,
        blockedAt: bloqueios.blockedAt,
        blockExcerpt: bloqueios.blockExcerpt,
      })
      .from(bloqueios)
      .where(and(
        inArray(bloqueios.funcionalidadeId, ids),
        isNull(bloqueios.tarefaId),
        isNull(bloqueios.resolvedAt),
      ))
      .orderBy(desc(bloqueios.blockedAt), desc(bloqueios.createdAt));
    for (const linha of linhas as Array<Record<string, unknown>>) {
      const fid = Number(linha.funcionalidadeId);
      if (!Number.isSafeInteger(fid) || fid <= 0) continue;
      const lista = mapa.get(fid) ?? [];
      lista.push(montarBloqueioResumoBloco(linha));
      mapa.set(fid, lista);
    }
    return mapa;
  }

  /**
   * GF12 (subtarefa 5): enriquece linhas de listagem/get de funcionalidades com
   * `bloqueios_ativos` do bloco (array vazio quando não há bloqueio ativo —
   * campo aditivo; os campos existentes do contrato não mudam).
   */
  private async anexarBloqueiosAtivosDoBloco<T extends { id: number | string }>(
    db: any,
    linhas: T[],
  ): Promise<Array<T & { bloqueios_ativos: IBloqueioResumoBloco[] }>> {
    const mapa = await this.maparBloqueiosAtivosDoBloco(
      db,
      linhas.map((linha) => Number(linha.id)),
    );
    return linhas.map((linha) => ({
      ...linha,
      bloqueios_ativos: mapa.get(Number(linha.id)) ?? [],
    }));
  }

  /**
   * Tarefas da Funcionalidade: tarefas vinculadas (tarefas.funcionalidade_id)
   * agrupadas por funcionalidade — UMA consulta agregada para toda a lista
   * (mesmo padrão de `maparBloqueiosAtivosDoBloco`). Só leitura.
   */
  private async maparTarefasVinculadas(
    db: any,
    funcionalidadeIds: number[],
  ): Promise<Map<number, ITarefaVinculadaResumo[]>> {
    const mapa = new Map<number, ITarefaVinculadaResumo[]>();
    const ids = [...new Set(funcionalidadeIds)].filter((n) => Number.isSafeInteger(n) && n > 0);
    if (ids.length === 0) return mapa;
    const linhas = await db
      .select({
        id: tarefas.id,
        titulo: tarefas.titulo,
        pausedAt: tarefas.pausedAt,
        externalId: tarefas.externalId,
        funcionalidadeId: tarefas.funcionalidadeId,
      })
      .from(tarefas)
      .where(inArray(tarefas.funcionalidadeId, ids))
      .orderBy(asc(tarefas.id));
    for (const linha of linhas as Array<Record<string, unknown>>) {
      const tid = Number(linha.id);
      const fid = Number(linha.funcionalidadeId);
      if (!Number.isSafeInteger(tid) || tid <= 0) continue;
      if (!Number.isSafeInteger(fid) || fid <= 0) continue;
      const lista = mapa.get(fid) ?? [];
      lista.push({
        id: tid,
        titulo: linha.titulo == null ? '' : String(linha.titulo),
        pausada: linha.pausedAt != null,
        codigo: linha.externalId == null ? null : String(linha.externalId),
      });
      mapa.set(fid, lista);
    }
    return mapa;
  }

  /**
   * Tarefas da Funcionalidade: enriquece linhas de listagem/get de
   * funcionalidades com `tarefas_vinculadas` (array vazio quando não há
   * tarefas — campo aditivo; os campos existentes do contrato não mudam).
   */
  private async anexarTarefasVinculadas<T extends { id: number | string }>(
    db: any,
    linhas: T[],
  ): Promise<Array<T & { tarefas_vinculadas: ITarefaVinculadaResumo[] }>> {
    const mapa = await this.maparTarefasVinculadas(
      db,
      linhas.map((linha) => Number(linha.id)),
    );
    return linhas.map((linha) => ({
      ...linha,
      tarefas_vinculadas: mapa.get(Number(linha.id)) ?? [],
    }));
  }

  /**
   * Estado de `MOTOR_FEATURES_ENABLED` lido de `motor_configuracoes` via
   * dbDoMotor. Espelho do resolver do motor (`createGovernanceFlagResolver` /
   * `DeployRepository.featuresEnabled`): falha de leitura, chave ausente ou
   * valor inválido = desligada (default seguro — fluxo GF2 anterior).
   */
  private async motorFeaturesEnabled(db: any): Promise<boolean> {
    try {
      const [row] = await db
        .select({ valor: motorConfiguracoes.valor })
        .from(motorConfiguracoes)
        .where(eq(motorConfiguracoes.chave, MOTOR_FEATURES_ENABLED_FLAG))
        .limit(1);
      return parseFlagMotor(row?.valor);
    } catch {
      return false;
    }
  }

  /**
   * Motivos canônicos de recusa da autorização do bloco (vazio = pode
   * autorizar). Não grava nada. Consulta puramente leitura: tarefas do bloco +
   * fatos de runtime (LEFT JOIN — tarefa sem fato = não-terminal) e HEAD atual
   * da base via projeto_motor_config do projeto da funcionalidade.
   */
  private async avaliarPrecondicoesAutorizacaoBloco(
    db: any,
    funcionalidade: typeof funcionalidades.$inferSelect,
  ): Promise<MotivoRecusaAutorizacao[]> {
    const linhas = await db
      .select({ terminalStatus: taskRuntimeFacts.terminalStatus })
      .from(tarefas)
      .leftJoin(taskRuntimeFacts, eq(taskRuntimeFacts.tarefaId, tarefas.id))
      .where(eq(tarefas.funcionalidadeId, funcionalidade.id));
    const baseHead = await this.headAtualDaBaseFuncionalidade(db, funcionalidade);
    const decisao = avaliarAutorizacaoBloco({
      funcionalidade: {
        status: funcionalidade.status,
        syncState: funcionalidade.syncState,
        lastSyncedBaseSha: funcionalidade.lastSyncedBaseSha ?? null,
      },
      tarefas: (linhas as Array<{ terminalStatus: string | null }>).map((linha) => ({
        terminalStatus: linha.terminalStatus ?? null,
      })),
      baseHead,
    });
    return decisao.motivos;
  }

  /**
   * HEAD atual da base da funcionalidade com a MESMA semântica origin→local da
   * varredura GF8 (`resolveBaseHead` em motor-v3/src/features/feature-sync-exec.ts,
   * que o motor usa no `resolveBaseHeadForDeploy`): fetch best-effort de
   * `origin/<base>` → `rev-parse --verify origin/<base>` → fallback ref local.
   * repo_path vem de `projeto_motor_config` (projetos_captados.slug =
   * projectSlug da funcionalidade) resolvido com o mapeamento host↔container
   * já usado no serviço (`resolverRepoRootESubdir`). Qualquer falha (projeto
   * sem config, repo inacessível, git ausente) → NULL — a recusa vira
   * `base_head_indisponivel` (fail-closed), nunca autorização às cegas.
   */
  private async headAtualDaBaseFuncionalidade(
    db: any,
    funcionalidade: typeof funcionalidades.$inferSelect,
  ): Promise<string | null> {
    const asSha = (raw: string): string | null => {
      const value = String(raw ?? '').trim();
      // Mesma SHA_RE da varredura (feature-sync-exec.ts).
      return /^[a-f0-9]{7,64}$/i.test(value) ? value : null;
    };
    try {
      const [managedProject] = await db
        .select({ id: projetosCaptados.id })
        .from(projetosCaptados)
        .where(eq(projetosCaptados.slug, funcionalidade.projectSlug))
        .limit(1);
      if (!managedProject) return null;
      const [config] = await db
        .select({ repoPath: projetoMotorConfig.repoPath })
        .from(projetoMotorConfig)
        .where(eq(projetoMotorConfig.projetoId, managedProject.id))
        .limit(1);
      if (!config?.repoPath) return null;
      const { repoRoot } = await this.resolverRepoRootESubdir(config.repoPath);

      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      const runGit = async (args: string[]): Promise<string> => {
        const { stdout } = await execFileAsync('git', args, {
          cwd: repoRoot,
          encoding: 'utf8',
          timeout: 120_000,
        });
        return stdout;
      };
      const baseBranch = (funcionalidade.baseBranch || 'base-desenvolvimento').trim();
      try {
        // Fetch é melhor esforço (sem rede/remote degradado): cai na ref local.
        await runGit(['fetch', '--quiet', 'origin', baseBranch]);
      } catch {
        /* intencional — mesmo comportamento do sweep */
      }
      const viaRemote = asSha(
        await runGit(['rev-parse', '--verify', `origin/${baseBranch}`]).catch(() => ''),
      );
      if (viaRemote) return viaRemote;
      return asSha(await runGit(['rev-parse', '--verify', baseBranch]).catch(() => ''));
    } catch {
      return null;
    }
  }

  /**
   * Tarefas da Funcionalidade (task-p2-1219, subtarefa 2): pausa/play em lote
   * do bloco. Carrega as tarefas vinculadas (`funcionalidade_id = id`) com o
   * status terminal (`taskRuntimeFacts`) e filtra ANTES de chamar a lógica
   * unitária (`pausarTarefa`/`retomarTarefa` — ponte com o motor, transação
   * realtimeBoundary e eventos 'paused'/'resumed' preservados; nenhum SQL
   * direto nas tabelas do motor):
   *  - pausa: pula tarefas já pausadas (`pausedAt != null`) e terminais;
   *  - play: pula tarefas não pausadas (`pausedAt == null`) e terminais.
   * Falha em uma tarefa não aborta o lote (erros listados na resposta). 400
   * apenas quando o motor está indisponível para TODAS as tarefas elegíveis.
   */
  async pausarTarefasFuncionalidade(_projeto: ProjetoResumo, id: number, ator = 'usuario') {
    return this.acionarLoteTarefasFuncionalidade('pause', id, ator, _projeto);
  }

  /** Retoma o lote (play) das tarefas vinculadas pausadas da funcionalidade. */
  async retomarTarefasFuncionalidade(_projeto: ProjetoResumo, id: number, ator = 'usuario') {
    return this.acionarLoteTarefasFuncionalidade('play', id, ator, _projeto);
  }

  private async acionarLoteTarefasFuncionalidade(
    acao: 'pause' | 'play',
    id: number,
    ator: string,
    projeto: ProjetoResumo,
  ): Promise<{
    funcionalidadeId: number;
    acionado: 'pause' | 'play';
    processadas: number;
    puladas: number;
    erros: Array<{ taskId: number; mensagem: string }>;
  }> {
    const db = await this.dbDoMotor();
    const [funcionalidade] = await db
      .select()
      .from(funcionalidades)
      .where(eq(funcionalidades.id, id))
      .limit(1);
    if (!funcionalidade) throw new NotFoundException('Funcionalidade não encontrada');

    // Tarefas do bloco + fato de runtime (LEFT JOIN — tarefa sem fato = não-terminal).
    const linhas = await db
      .select({ id: tarefas.id, pausedAt: tarefas.pausedAt, terminalStatus: taskRuntimeFacts.terminalStatus })
      .from(tarefas)
      .leftJoin(taskRuntimeFacts, eq(taskRuntimeFacts.tarefaId, tarefas.id))
      .where(eq(tarefas.funcionalidadeId, id))
      .orderBy(asc(tarefas.id));

    const elegiveis: number[] = [];
    let puladas = 0;
    for (const linha of linhas as Array<{ id: number | string; pausedAt: Date | null; terminalStatus: string | null }>) {
      const taskId = Number(linha.id);
      if (!Number.isSafeInteger(taskId) || taskId <= 0) continue;
      const pausada = linha.pausedAt != null;
      const terminal = Boolean(linha.terminalStatus) && TASK_STATUS_FINAIS.has(String(linha.terminalStatus));
      if (terminal) {
        puladas += 1;
        continue;
      }
      if (acao === 'pause' && pausada) {
        puladas += 1;
        continue;
      }
      if (acao === 'play' && !pausada) {
        puladas += 1;
        continue;
      }
      elegiveis.push(taskId);
    }

    let processadas = 0;
    const erros: Array<{ taskId: number; mensagem: string }> = [];
    let indisponiveis = 0;
    for (const taskId of elegiveis) {
      try {
        if (acao === 'pause') {
          await this.pausarTarefa(projeto, taskId, ator);
        } else {
          await this.retomarTarefa(projeto, taskId, ator);
        }
        processadas += 1;
      } catch (err) {
        const mensagem = err instanceof Error ? err.message : String(err);
        // "Motor indisponível" = o próprio motor não respondeu (catch de
        // motorRequest); "Motor rejeitou" = motor respondeu com erro.
        if (/Motor indispon[ií]vel/i.test(mensagem)) indisponiveis += 1;
        erros.push({ taskId, mensagem });
      }
    }

    // 400 apenas quando o motor está indisponível para TODAS as elegíveis.
    if (elegiveis.length > 0 && erros.length === elegiveis.length && indisponiveis === elegiveis.length) {
      throw new BadRequestException(
        `Motor indisponível para todas as ${elegiveis.length} tarefas elegíveis: ${erros[0]?.mensagem ?? ''}`.slice(0, 300),
      );
    }

    return { funcionalidadeId: id, acionado: acao, processadas, puladas, erros };
  }
}
