/**
 * OrquestradorModule — motor de geração do Marketing Global (macro #11,
 * subtarefa 1: contrato de adapter plugável + registry dinâmico).
 *
 * - NÃO expõe rotas próprias (sem controller): o consumo do `ProvedorRegistry`
 *   é server-side, por injeção, pelo executor de jobs (subtarefa seguinte).
 *   Por isso a ordem no `app.module.ts` é irrelevante — nada sombreia o
 *   padrão `:slug/:resource` do CrudModule.
 * - `ORQUESTRADOR_REPOSITORIO_RESOLVER` default: lê `provedores_modelos` do
 *   banco do projeto via `PROJECT_DB_FACTORY` (CrudModule é @Global — mesmo
 *   padrão do CofreModule). Em teste sobrescreve-se o token com
 *   `RepositorioProvedoresModelosMemoria`; nenhum MySQL na suíte unitária.
 * - `ORQUESTRADOR_CREDENCIAIS`: porta estrutural para
 *   `CofreService.resolverPonteiro` — a chave é resolvida em tempo de
 *   execução e jamais devolvida por qualquer método do registry.
 *
 * Subtarefa 2: o registry é montado via factory para registrar, em tempo de
 * bootstrap, os ADAPTERS CONCRETOS (rotas específicas de LLM/imagem/vídeo/
 * áudio) na frente dos protocolos genéricos. A lista de protocolos vive em
 * `./adapters/concretos`; aqui não há nome, endpoint ou segredo de fornecedor
 * — adicionar modelo continua sendo apenas INSERT em `provedores_modelos`.
 *
 * Subtarefa 3 (motor de execução): `EnfileiradorService` (custo estimado
 * ANTES de a fila receber o job) e `OrquestradorWorkerService` (consumo da
 * fila com adapters, variação de prompt no retry, custo real idempotente,
 * falho + notificação ao Admin — fallback `audit_log`). Os tokens
 * `ORQUESTRADOR_FILA_RESOLVEDOR`/`ORQUESTRADOR_JOBS_RESOLVEDOR`/
 * `ORQUESTRADOR_NOTIFICADOR` permitem sobrescrever tudo em teste; nenhum
 * MySQL é exigido na suíte unitária.
 *
 * Subtarefa 4 (pipeline de arte, UC-01): `PipelineArte` materializa o
 * caminho §FR-02.1 de artes — brief aprovado → peça `fila` → job `imagem`
 * com custo estimado → storage + dedup por hash → verificação mínima do
 * canal → peça `pronta` com custo por etapa e UTM nos metadados. Os hooks
 * `preGeracao` (faceless/orçamento, t4) entram pelo token
 * `ORQUESTRADOR_ARTE_GANCHOS` sem tocar no pipeline; o resolvedor de
 * repositório (`ORQUESTRADOR_ARTE_RESOLVEDOR`) é sobrescritável em teste.
 * Nota de wiring: o handler do pipeline é registrado no worker pelo
 * consumidor que cria o worker do projeto
 * (`pipelineArte.registrarNo(workerService.paraProjeto(...))`) — o worker é
 * por projeto, o pipeline é singleton e resolve repositório por `projetoId`.
 *
 * Subtarefa 5 (pipeline de vídeo A): `PipelineVideo` — job `roteiro` (adapter
 * llm → shot list tipada do Manual §1) e job `render` (RenderExecutor local/
 * ssh/fake via env `RENDER_TRANSPORT`, slides HTML identidade versionada,
 * B-roll via adapter image, demo real §3b via `DEMO_URL`); cada artefato
 * (roteiro.json, slideN.html, PNG, broll, demo) vira row em `assets` com
 * hash único e origem=job. Mesmo padrão de wiring do arte: `registrarNo(worker)`
 * pelo consumidor; transporte/binários/host só por env — nada hardcoded.
 *
 * Subtarefa 7 (gate §7/§11): `PipelineVerificacao` — job `verificacao` por
 * peça+rev (mede MP4/arte via RenderExecutor, espelha checklist em
 * `pecas.metadados.checklist`, guarda a transição `pronta` via
 * `podeMarcarPronta`, re-enfileira `montagem` em falha regenerável e expõe
 * `reexecutarVerificacao` como re-check interno). Enfileiramento automático
 * pelo hook pós-sucesso de `montagem`; etapa local sem adapter (custo zero).
 *
 * Subtarefa 8 (costura de integração): `GeracaoService` — fachada única do
 * motor (`solicitarGeracao` valida brief, resolve precedência de modelos
 * `briefs.modeloOverrides` > `agentes_config.modelo_default_id` > 1ª linha
 * ativa, decide pipeline por formato e enfileira com custo estimado ANTES de
 * executar; `statusConsolidado` expõe jobs+peça+custo). `PipelineCarrossel` —
 * formato carrossel: N jobs `imagem` (4–6 telas 1080×1350, mesma identidade),
 * gate por tela + fechamento `pronta` só com todas. `GeracaoController` é o
 * PRIMEIRO controller do módulo (`POST /geracao/solicitar|revisao`,
 * `GET /geracao/status`); o módulo permanece ANTES do CrudModule no
 * app.module para não ser sombreado pelo padrão `:slug/:resource`.
 *
 * F-UI-2 (assistir a arte da peça no painel): `GET /geracao/pecas/:id/artefato`
 * — stream SOMENTE LEITURA dos bytes do artefato da peça (chave de
 * `pecas.artefinal_url`, com `?tipo=thumbnail` para `thumbnail_url` ou
 * fallback) via `StorageService` (s3/minIO ou local), com os MESMOS guards da
 * fachada (ChaveApiKeyNegada+JWT+ProjectScope+Roles): Content-Type do objeto,
 * Cache-Control `private` (nunca público/compartilhado), 404 para peça sem
 * arte/chave ausente, 400 para chave inválida. Nunca emite presigned URL nem
 * altera políticas do bucket; `pecas.artefinal_url`/`thumbnail_url` guardam a
 * chave do objeto (ex.: `asset/1/arte.png`), nunca URL pública.
 *
 * Arranque (ligar a esteira): `OrquestradorArranqueService`
 * (`arranque.service.ts`) é o consumidor que faltava — no
 * `onApplicationBootstrap`, com gate `ORQUESTRADOR_WORKER_ENABLED==='true'`
 * (default OFF), descobre projetos ativos com job `fila` no banco do projeto
 * e costura `paraProjeto → registrarPipelines → start`. O shutdown segue
 * sendo do `OrquestradorWorkerService.onModuleDestroy` (nenhum Map próprio).
 *
 * Sweeper de órfãos (task 12-14, subtarefa 2): `OrquestradorSweeperService`
 * (`sweeper-orfaos.service.ts`) — mesmo gate `ORQUESTRADOR_WORKER_ENABLED`,
 * timer de módulo (default 30s, `ORQUESTRADOR_SWEEP_INTERVAL_MS`) que varre
 * projetos ativos e trata jobs `gerando` com lease vencido
 * (`ORQUESTRADOR_ORFAO_TIMEOUT_MS`, default 60s = lease do common/fila):
 * attempt ≤ max volta para `fila` + liga-worker; attempt > max vira `falho`
 * com peça sincronizada e notificação ao Admin. Best-effort por projeto —
 * nunca trava a fila nem o processo.
 */
import { Module } from "@nestjs/common"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { AuthModule } from "../auth/auth.module"
import { CofreModule } from "../cofre/cofre.module"
import { CofreService } from "../cofre/cofre.service"
import {
  RESOLVEDOR_EXECUTOR_GUARDRAILS,
  GuardrailsModule,
} from "../guardrails/guardrails.module"
import {
  RESOLVEDOR_TERMOS_BLOQUEADOS,
} from "../guardrails/termos-bloqueados"
import type { ResolvedorTermosBloqueados } from "../guardrails/tipos"
import {
  ORCAMENTO_SEMANAL_SERVICE,
  type OrcamentoSemanalService,
  type ResolvedorExecutorOrcamento,
} from "../guardrails/orcamento.service"
import { criarGanchosPreGeracao } from "../guardrails/ganchos"
import {
  ORQUESTRADOR_GUARDRAILS,
  criarGuardrailsPreAdapterWorker,
  type GuardrailsPreAdapterWorker,
} from "./guardrails-worker"
import { RealtimeModule } from "../realtime/realtime.module"
import { RealtimeService } from "../realtime/realtime.service"
import { StorageModule } from "../storage/storage.module"
import { StorageService } from "../storage/storage.service"
import { registrarAdaptersConcretos } from "./adapters/concretos"
import {
  ORQUESTRADOR_CREDENCIAIS,
  ORQUESTRADOR_REPOSITORIO_RESOLVER,
  ProvedorRegistry,
  criarResolvedorProvedoresPadrao,
  type ResolvedorDeCredenciais,
  type ResolvedorRepositorioProvedores,
} from "./adapters/registry"
import { EnfileiradorService } from "./enfileirador.service"
import {
  ORQUESTRADOR_FILA_RESOLVEDOR,
  criarResolvedorFilasPadrao,
  type ResolvedorDeFilas,
} from "./fila-resolvedor"
import {
  ORQUESTRADOR_JOBS_RESOLVEDOR,
  criarResolvedorJobsPadrao,
  type ResolvedorDeJobsOrquestrador,
} from "./jobs-orquestrador.repositorio"
import {
  ORQUESTRADOR_ARTE_RESOLVEDOR,
  criarResolvedorArtePadrao,
  type ResolvedorDeRepositorioArte,
} from "./pipelines/arte.repositorio"
import { PipelineArte, type GanchoPreGeracaoArte } from "./pipelines/arte"
import { PipelineCarrossel } from "./pipelines/carrossel"
import { PipelineVideo } from "./pipelines/video"
import { PipelineVideoTts } from "./pipelines/video/tts"
import { PipelineVideoMontagem } from "./pipelines/video/montagem"
import { PipelineVerificacao } from "./pipelines/verificacao"
import {
  ORQUESTRADOR_NOTIFICADOR,
  NotificadorFalhaAdmin,
  resolverAdminUsuarioIdEnv,
  type NotificadorFalha,
  type RealtimeNotificacoesPort,
} from "./notificador-falha"
import { OrquestradorWorkerService } from "./orquestrador-worker"
import { OrquestradorArranqueService } from "./arranque.service"
import { OrquestradorSweeperService } from "./sweeper-orfaos.service"
import { GeracaoService } from "./geracao.service"
import { GeracaoController } from "./geracao.controller"

/** Token dos ganchos pré-geração do pipeline de arte (t4 registra faceless/orçamento aqui). */
export const ORQUESTRADOR_ARTE_GANCHOS = Symbol("ORQUESTRADOR_ARTE_GANCHOS")

@Module({
  // AuthModule: JwtService (via JwtModule) e AUTH_REPOSITORY para os guards
  // de GeracaoController (JwtAuthGuard, ProjectScopeGuard) — mesmo padrão de
  // VendasModule/CanaisWhatsappModule; sem isso o grafo DI quebra no boot.
  imports: [AuthModule, CofreModule, GuardrailsModule, RealtimeModule, StorageModule],
  controllers: [GeracaoController],
  providers: [
    {
      provide: ORQUESTRADOR_REPOSITORIO_RESOLVER,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory) => criarResolvedorProvedoresPadrao(factory),
    },
    {
      provide: ORQUESTRADOR_CREDENCIAIS,
      useExisting: CofreService,
    },
    {
      provide: ProvedorRegistry,
      useFactory: (
        resolvedor: ResolvedorRepositorioProvedores,
        credenciais: ResolvedorDeCredenciais,
      ) => {
        const registry = new ProvedorRegistry(resolvedor, credenciais)
        registrarAdaptersConcretos(registry)
        return registry
      },
      inject: [ORQUESTRADOR_REPOSITORIO_RESOLVER, ORQUESTRADOR_CREDENCIAIS],
    },
    {
      provide: ORQUESTRADOR_FILA_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeFilas =>
        criarResolvedorFilasPadrao(factory),
    },
    {
      provide: ORQUESTRADOR_JOBS_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeJobsOrquestrador =>
        criarResolvedorJobsPadrao(factory),
    },
    {
      provide: ORQUESTRADOR_NOTIFICADOR,
      inject: [RealtimeService, ORQUESTRADOR_JOBS_RESOLVEDOR],
      useFactory: (
        realtime: RealtimeService,
        jobs: ResolvedorDeJobsOrquestrador,
      ): NotificadorFalha =>
        new NotificadorFalhaAdmin({
          realtime: realtime as unknown as RealtimeNotificacoesPort,
          // Admin-alvo do push: env ORQUESTRADOR_ADMIN_USUARIO_ID; sem ele,
          // o notificador cai no fallback audit_log (config, não código).
          usuarioAdminId: resolverAdminUsuarioIdEnv,
          resolvedorJobs: jobs,
        }),
    },
    {
      provide: ORQUESTRADOR_ARTE_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioArte =>
        criarResolvedorArtePadrao(factory),
    },
    {
      // Guard-rails pré-geração (macro #11, tarefa guard-rails, subtarefa 3):
      // faceless (veto de prompt, auditado) e orçamento semanal (UC-09) no
      // contrato de `pipelines/arte.ts` — os pipelines executam a lista antes
      // de QUALQUER escrita/provider. Ordem contratual: faceless primeiro.
      // GuardrailsModule é provider-only (sem controller) por causa do
      // incidente de DI de 2026-11-18 (guard sem módulo importado → crash no
      // boot; pego pelo app-module-di.spec).
      provide: ORQUESTRADOR_ARTE_GANCHOS,
      inject: [
        RESOLVEDOR_TERMOS_BLOQUEADOS,
        ORCAMENTO_SEMANAL_SERVICE,
        RESOLVEDOR_EXECUTOR_GUARDRAILS,
      ],
      useFactory: (
        termos: ResolvedorTermosBloqueados,
        orcamento: OrcamentoSemanalService,
        executor: ResolvedorExecutorOrcamento,
      ): GanchoPreGeracaoArte[] =>
        criarGanchosPreGeracao({
          resolvedorTermos: termos,
          orcamento,
          resolvedorExecutor: executor,
        }),
    },
    {
      // Gate pré-adapter do worker (macro #11, guard-rails, subtarefa 4):
      // fecha o vão da cadeia de vídeo (roteiro/imagem B-roll/tts/render/
      // verificacao) que não passa pelos ganchos de arte/carrossel. O worker
      // injeta o token com @Optional + default no-op; aqui vive a
      // implementação REAL de produção (mesmo núcleo t1+t2 dos ganchos).
      provide: ORQUESTRADOR_GUARDRAILS,
      inject: [
        RESOLVEDOR_TERMOS_BLOQUEADOS,
        ORCAMENTO_SEMANAL_SERVICE,
        RESOLVEDOR_EXECUTOR_GUARDRAILS,
      ],
      useFactory: (
        termos: ResolvedorTermosBloqueados,
        orcamento: OrcamentoSemanalService,
        executor: ResolvedorExecutorOrcamento,
      ): GuardrailsPreAdapterWorker =>
        criarGuardrailsPreAdapterWorker({
          resolvedorTermos: termos,
          orcamento,
          resolvedorExecutor: executor,
        }),
    },
    {
      provide: PipelineArte,
      inject: [
        ORQUESTRADOR_ARTE_RESOLVEDOR,
        EnfileiradorService,
        ProvedorRegistry,
        StorageService,
        ORQUESTRADOR_ARTE_GANCHOS,
      ],
      useFactory: (
        arte: ResolvedorDeRepositorioArte,
        enfileirador: EnfileiradorService,
        registry: ProvedorRegistry,
        storage: StorageService,
        ganchos: GanchoPreGeracaoArte[],
      ) => new PipelineArte({ arte, enfileirador, registry, storage, ganchos: ganchos ?? [] }),
    },
    {
      provide: PipelineVideo,
      inject: [
        ORQUESTRADOR_ARTE_RESOLVEDOR,
        EnfileiradorService,
        ProvedorRegistry,
        StorageService,
      ],
      useFactory: (
        arte: ResolvedorDeRepositorioArte,
        enfileirador: EnfileiradorService,
        registry: ProvedorRegistry,
        storage: StorageService,
      ) => new PipelineVideo({ arte, enfileirador, registry, storage }),
    },
    {
      // Subtarefa 6 (pipeline de vídeo B): handler `tts` (uma frase por job,
      // voz da config, ffprobe via RenderExecutor) + encadeamento `render→tts`
      // via hook pós-sucesso do worker.
      provide: PipelineVideoTts,
      inject: [
        ORQUESTRADOR_ARTE_RESOLVEDOR,
        EnfileiradorService,
        ProvedorRegistry,
        StorageService,
      ],
      useFactory: (
        arte: ResolvedorDeRepositorioArte,
        enfileirador: EnfileiradorService,
        registry: ProvedorRegistry,
        storage: StorageService,
      ) => new PipelineVideoTts({ arte, enfileirador, registry, storage }),
    },
    {
      // Job `montagem`: timeline §5 + ffmpeg §6 parametrizado (local/ssh),
      // verificação obrigatória por ffprobe + MP4 atom order antes de `em_revisao`.
      provide: PipelineVideoMontagem,
      inject: [ORQUESTRADOR_ARTE_RESOLVEDOR, StorageService],
      useFactory: (arte: ResolvedorDeRepositorioArte, storage: StorageService) =>
        new PipelineVideoMontagem({ arte, storage }),
    },
    {
      // Gate §7/§11 (subtarefa 7): job `verificacao` — medição local do artefato,
      // espelho do checklist em pecas.metadados, gate `podeMarcarPronta` e
      // re-check interno (`reexecutarVerificacao`). Le a fila para validar a
      // própria trilha do gate.
      provide: PipelineVerificacao,
      inject: [
        ORQUESTRADOR_ARTE_RESOLVEDOR,
        EnfileiradorService,
        StorageService,
        ORQUESTRADOR_FILA_RESOLVEDOR,
      ],
      useFactory: (
        arte: ResolvedorDeRepositorioArte,
        enfileirador: EnfileiradorService,
        storage: StorageService,
        filas: ResolvedorDeFilas,
      ) => new PipelineVerificacao({ arte, enfileirador, storage, filas }),
    },
    {
      // Subtarefa 8: carrossel — N telas 1080×1350 com identidade compartilhada;
      // mesmo wiring do pipeline de arte (ganchos t4 incluídos).
      provide: PipelineCarrossel,
      inject: [
        ORQUESTRADOR_ARTE_RESOLVEDOR,
        EnfileiradorService,
        ProvedorRegistry,
        StorageService,
        ORQUESTRADOR_ARTE_GANCHOS,
      ],
      useFactory: (
        arte: ResolvedorDeRepositorioArte,
        enfileirador: EnfileiradorService,
        registry: ProvedorRegistry,
        storage: StorageService,
        ganchos: GanchoPreGeracaoArte[],
      ) => new PipelineCarrossel({ arte, enfileirador, registry, storage, ganchos: ganchos ?? [] }),
    },
    GeracaoService,
    EnfileiradorService,
    OrquestradorWorkerService,
    OrquestradorArranqueService,
    OrquestradorSweeperService,
  ],
  exports: [
    ProvedorRegistry,
    EnfileiradorService,
    OrquestradorWorkerService,
    PipelineArte,
    PipelineVideo,
    PipelineVideoTts,
    PipelineVideoMontagem,
    PipelineVerificacao,
    PipelineCarrossel,
    GeracaoService,
    ORQUESTRADOR_FILA_RESOLVEDOR,
    ORQUESTRADOR_JOBS_RESOLVEDOR,
    ORQUESTRADOR_NOTIFICADOR,
    ORQUESTRADOR_ARTE_RESOLVEDOR,
    ORQUESTRADOR_ARTE_GANCHOS,
    ORQUESTRADOR_GUARDRAILS,
  ],
})
export class OrquestradorModule {}
