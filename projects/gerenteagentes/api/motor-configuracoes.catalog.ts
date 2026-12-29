import { DEFAULT_TIMEZONE, isValidTimezone } from "../src/shared/timezone"

/**
 * Prefixos aceitos no catálogo. Regra geral: chaves operáveis da tela começam com
 * `motor.`; flags de governança do motor-v3 seguem a grafia exata lida pelo consumidor
 * (resolver `createGovernanceFlagResolver`, projects/gerenteagentes/motor-v3/src/
 * governance/RolloutPolicy.ts; gates diretos em motor_configuracoes). Exceções sem
 * prefixo são listadas explicitamente em CHAVES_EXCECAO_CATALOGO e documentadas por
 * entrada — ver auditoria ST2 da tarefa catalogo-config-flags-revisao-1:
 * - MOTOR_SUBTASK_REVIEW_ENABLED → gate global da revisão (review/reviewFlags.ts);
 * - governed_failure_* → pontos H1–H5 roteados pelo GovernedFailureHandler;
 * - deploy_additive_hotspots / deterministic_hotspot_merge → fusão determinística de
 *   hotspots aditivos (deploy/DeployRepository.ts); deploy_drain_threshold_minutes →
 *   limiar do dreno de deploy (deploy/DeployDrainPolicy.ts).
 */
const CATALOG_CHAVE_PREFIXES = ["motor.", "MOTOR_"] as const

/** Chaves fora dos prefixes acima que pertencem ao namespace operável do catálogo. */
const CHAVES_EXCECAO_CATALOGO = [
  "governed_failure_analysis_invalid_reply",
  "governed_failure_analysis_model_fallback",
  "governed_failure_analysis_terminal",
] as const

export function chavePermitidaNoCatalogo(chave: string): boolean {
  if ((CHAVES_EXCECAO_CATALOGO as readonly string[]).includes(chave)) return true
  return CATALOG_CHAVE_PREFIXES.some((prefixo) => chave.startsWith(prefixo))
}

export type MotorConfiguracaoTipo = "number" | "string" | "boolean"

export type MotorConfiguracaoValor = number | string | boolean

export type MotorConfiguracaoResposta = {
  chave: string
  tipo: MotorConfiguracaoTipo
  valor: MotorConfiguracaoValor
  valorPadrao: MotorConfiguracaoValor
  regraValidacao: string
  descricao: string
  editavel: true
  atualizadoEm: Date | null
}

export type MotorConfiguracaoDefinicao = {
  chave: string
  tipo: MotorConfiguracaoTipo
  valorPadrao: MotorConfiguracaoValor
  regraValidacao: string
  descricao: string
  validar: (valor: unknown) => boolean
}

const inteiroPositivo = (valor: unknown, max: number): valor is number =>
  typeof valor === "number" && Number.isInteger(valor) && valor >= 1 && valor <= max

export const MOTOR_CONFIGURACOES: readonly MotorConfiguracaoDefinicao[] = [
  { chave: "motor.active", tipo: "boolean", valorPadrao: true, regraValidacao: "booleano", descricao: "Controla se o Motor pode iniciar novas atividades. Atividades já iniciadas continuam até o próximo ponto de despacho.", validar: (v) => typeof v === "boolean" },
  { chave: "motor.monitor.active", tipo: "boolean", valorPadrao: true, regraValidacao: "booleano", descricao: "Controla se o Monitor pode iniciar novas missões. Missões já iniciadas continuam até terminar.", validar: (v) => typeof v === "boolean" },
  // Auto-retomada de bloqueios por exaustão de modelos (tarefa recuperacao-de-tarefa, subtarefa 2;
  // seed 0148). Consumidor: projects/gerenteagentes/motor-v3/src/monitor/ModelExhaustionAutoResumeReconciler.ts.
  {
    chave: "motor.auto_resume_exaustao_modelos",
    tipo: "boolean",
    valorPadrao: true,
    regraValidacao: "booleano",
    descricao:
      "Liga a auto-retomada de bloqueios por exaustão de modelos (`worker_exhausted`): vencida a janela de `motor.auto_resume_exaustao_modelos.minutos`, o reconciliador resolve o bloqueio (resolved_by='auto_exaustao_modelos'), emite TASK_UNBLOCKED e o TaskUnblockedConsumer devolve a subtarefa para a fila. Desligada, o bloqueio espera resolução humana como antes.",
    validar: (v) => typeof v === "boolean",
  },
  {
    chave: "motor.auto_resume_exaustao_modelos.minutos",
    tipo: "number",
    valorPadrao: 60,
    regraValidacao: "inteiro entre 1 e 1440",
    descricao:
      "Janela em minutos após o bloqueio (bloqueios.blocked_at) antes da auto-retomada de um bloqueio por exaustão de modelos. Só tem efeito com `motor.auto_resume_exaustao_modelos` ligada; valor inválido cai no padrão 60.",
    validar: (v) => inteiroPositivo(v, 1440),
  },
  { chave: "motor.max_workers", tipo: "number", valorPadrao: 1, regraValidacao: "inteiro entre 1 e 100", descricao: "Número máximo global de tarefas de desenvolvimento em paralelo.", validar: (v) => inteiroPositivo(v, 100) },
  { chave: "motor.max_workers_per_project", tipo: "number", valorPadrao: 1, regraValidacao: "inteiro entre 1 e 100", descricao: "Número máximo de tarefas em paralelo por projeto.", validar: (v) => inteiroPositivo(v, 100) },
  { chave: "motor.max_delivery_attempts", tipo: "number", valorPadrao: 20, regraValidacao: "inteiro entre 1 e 200", descricao: "Número máximo de entregas por subtarefa antes de bloqueá-la por excesso de tentativas.", validar: (v) => inteiroPositivo(v, 200) },
  { chave: "motor.pump_interval_ms", tipo: "number", valorPadrao: 30000, regraValidacao: "inteiro entre 1000 e 3600000", descricao: "Intervalo de consulta da fila de tarefas.", validar: (v) => inteiroPositivo(v, 3600000) && v >= 1000 },
  { chave: "motor.reconciler_interval_ms", tipo: "number", valorPadrao: 30000, regraValidacao: "inteiro entre 1000 e 3600000", descricao: "Intervalo de reconciliação de leases e execuções órfãs.", validar: (v) => inteiroPositivo(v, 3600000) && v >= 1000 },
  { chave: "motor.worker_timeout_ms", tipo: "number", valorPadrao: 14400000, regraValidacao: "inteiro entre 60000 e 86400000", descricao: "Tempo máximo de execução de um worker.", validar: (v) => inteiroPositivo(v, 86400000) && v >= 60000 },
  { chave: "motor.worker_silence_timeout_ms", tipo: "number", valorPadrao: 600000, regraValidacao: "inteiro entre 30000 e 86400000", descricao: "Tempo sem heartbeat antes de considerar o worker travado.", validar: (v) => inteiroPositivo(v, 86400000) && v >= 30000 },
  { chave: "motor.resource_lease_ms", tipo: "number", valorPadrao: 600000, regraValidacao: "inteiro entre 30000 e 86400000", descricao: "Duração do lease de um recurso exclusivo.", validar: (v) => inteiroPositivo(v, 86400000) && v >= 30000 },
  { chave: "motor.resource_heartbeat_interval_ms", tipo: "number", valorPadrao: 30000, regraValidacao: "inteiro entre 1000 e 86400000", descricao: "Intervalo de renovação dos leases de recursos.", validar: (v) => inteiroPositivo(v, 86400000) && v >= 1000 },
  { chave: "motor.console_run_absolute_timeout_ms", tipo: "number", valorPadrao: 14400000, regraValidacao: "inteiro entre 60000 e 86400000", descricao: "Tempo máximo absoluto de uma execução remota no Console.", validar: (v) => inteiroPositivo(v, 86400000) && v >= 60000 },
  { chave: "motor.console_run_idle_timeout_ms", tipo: "number", valorPadrao: 600000, regraValidacao: "inteiro entre 30000 e 86400000", descricao: "Tempo sem progresso permitido em uma execução remota.", validar: (v) => inteiroPositivo(v, 86400000) && v >= 30000 },
  { chave: "motor.console_poll_interval_ms", tipo: "number", valorPadrao: 5000, regraValidacao: "inteiro entre 1000 e 600000", descricao: "Intervalo de consulta do estado de uma execução remota.", validar: (v) => inteiroPositivo(v, 600000) && v >= 1000 },
  { chave: "motor.console_send_timeout_ms", tipo: "number", valorPadrao: 600000, regraValidacao: "inteiro entre 10000 e 3600000", descricao: "Tempo máximo para enviar uma mensagem ao Console.", validar: (v) => inteiroPositivo(v, 3600000) && v >= 10000 },
  { chave: "motor.dependency_install_timeout_ms", tipo: "number", valorPadrao: 900000, regraValidacao: "inteiro entre 10000 e 3600000", descricao: "Tempo máximo para instalar dependências.", validar: (v) => inteiroPositivo(v, 3600000) && v >= 10000 },
  { chave: "motor.worker_shutdown_timeout_ms", tipo: "number", valorPadrao: 10000, regraValidacao: "inteiro entre 1000 e 120000", descricao: "Tempo de encerramento gracioso de workers.", validar: (v) => inteiroPositivo(v, 120000) && v >= 1000 },
  { chave: "motor.resource_event_wait_timeout_ms", tipo: "number", valorPadrao: 30000, regraValidacao: "inteiro entre 1000 e 3600000", descricao: "Tempo máximo de espera por evento de recurso.", validar: (v) => inteiroPositivo(v, 3600000) && v >= 1000 },
  { chave: "motor.baseline_confirmation_timeout_ms", tipo: "number", valorPadrao: 300000, regraValidacao: "inteiro entre 10000 e 3600000", descricao: "Tempo máximo para confirmar o baseline.", validar: (v) => inteiroPositivo(v, 3600000) && v >= 10000 },
  { chave: "motor.build_test_timeout_ms", tipo: "number", valorPadrao: 300000, regraValidacao: "inteiro entre 60000 e 3600000", descricao: "Tempo máximo para execução de build e testes unitários.", validar: (v) => inteiroPositivo(v, 3600000) && v >= 60000 },
  { chave: "motor.session_history_page_size", tipo: "number", valorPadrao: 50, regraValidacao: "inteiro entre 1 e 500", descricao: "Número de linhas do histórico de sessão carregadas por página.", validar: (v) => inteiroPositivo(v, 500) },
  // Flag da verificação pós-deploy (tarefa task-p2-1401; spec specs/configuracao-postdeploy-repouso.md).
  // Consumidor único dos DOIS pontos (gate de início + lane de pausa/yield): motor-v3/src/shared/
  // motorIdlePredicate.ts postDeployRequiresIdleQuery() — quem conta e quem usa compartilham a decisão.
  {
    chave: "motor.postdeploy.require_idle",
    tipo: "boolean",
    valorPadrao: true,
    regraValidacao: "booleano",
    descricao:
      "Controla se a verificação pós-deploy respeita o repouso do motor (sem subtarefas running/delivered/verifying, sem análise em voo e sem test_gate_jobs pendentes). Ligada (default fail-safe): o gate pipeline_idle não inicia a auditoria com o pipeline ocupado e uma verificação EM ANDAR é pausada quando o pipeline reativa. Desligada: ambos os comportamentos históricos são liberados. Ausente no banco ⇒ ligada; mudança tem efeito no próximo ciclo do reconciler/próxima mensagem consumida, sem rebuild nem restart. Fonte única da leitura: shared/motorIdlePredicate.ts postDeployRequiresIdleQuery().",
    validar: (v) => typeof v === "boolean",
  },
  { chave: "motor.timezone", tipo: "string", valorPadrao: DEFAULT_TIMEZONE, regraValidacao: "identificador IANA de fuso horário", descricao: "Fuso horário usado para apresentação de datas e regras de calendário nas telas operacionais. Padrão: America/Sao_Paulo.", validar: isValidTimezone },
  // Flags de governança da revisão (seed 0120_review_catalogo_governance.sql; nomes exatos lidos
  // por projects/gerenteagentes/motor-v3/src/review/review-event-emitter.ts, reviewWiring.ts,
  // SubtaskReviewRunner.ts). Nascem desligadas ('0' no banco); o resolver lê sem cache — efeito imediato.
  {
    chave: "MOTOR_REVIEW_ENABLED",
    tipo: "boolean",
    valorPadrao: false,
    regraValidacao: "booleano",
    descricao:
      "Liga os pontos do catálogo §6 da revisão que dependem desta flag (eventos review_divergent_opinions → chat_notify_divergence + audit_log; review_chain_exhausted → review_fail_open com a subtarefa seguindo). NÃO confunda com MOTOR_SUBTASK_REVIEW_ENABLED (gate global da execução da revisão). Desligada, divergência e esgotamento de cadeia não têm efeito.",
    validar: (v) => typeof v === "boolean",
  },
  {
    chave: "MOTOR_REVIEW_OUTCOMES_ENABLED",
    tipo: "boolean",
    valorPadrao: false,
    regraValidacao: "booleano",
    descricao:
      "Publica e considera outcomes pós-merge da revisão (evento review_outcome_regressed → calibration_record; sem ação corretiva automática na v1). Aviso de maturação: indicadores só são confiáveis após ~7 dias do merge (maturação mínima default de ReviewOutcomeReconciler); antes disso o registro é estrutural, mas ainda não conclusivo para calibração. Desligada, sinais pós-merge não geram reação.",
    validar: (v) => typeof v === "boolean",
  },
  {
    chave: "MOTOR_REVIEW_SECOND_OPINION_ENABLED",
    tipo: "boolean",
    valorPadrao: false,
    regraValidacao: "booleano",
    descricao:
      "Habilita segunda opinião nos pontos fracos da rodada revisora (eventos review_low_confidence e review_citation_mismatch): a análise é reenviada ao próximo modelo da cadeia com alerta/auditoria. Custo adicional quando ligada: mais chamadas de modelo por caso fraco. Desligada, casos fracos seguem sem 2ª opinião.",
    validar: (v) => typeof v === "boolean",
  },
  {
    chave: "MOTOR_REVIEW_REJECTION_ENABLED",
    tipo: "boolean",
    valorPadrao: false,
    regraValidacao: "booleano",
    descricao:
      "Permite que veredito reprovado da revisão bloqueie/devolva a entrega (evento review_verdict_rejected → correctiveContext na mesma sessão do dev). Risco explícito: com esta flag ligada, entregas podem ser bloqueadas por reprovação — avalie antes de ativar. Desligada (default), o launcher recebe 'unavailable' e nada é bloqueado (rollback sem deploy).",
    validar: (v) => typeof v === "boolean",
  },
  // ── ST2 da tarefa catalogo-config-flags-revisao-1 (auditoria de flags fora do catálogo).
  // Cada entrada abaixo tem consumidor real provado por grep no motor-v3/API; a lista completa
  // das chaves que permanecem SÓ NO BANCO está documentada no bloco ao final deste arquivo.
  {
    chave: "MOTOR_SUBTASK_REVIEW_ENABLED",
    tipo: "boolean",
    valorPadrao: false,
    regraValidacao: "booleano",
    descricao:
      "Gate GLOBAL da revisão de subtarefas pelo analista (D3/§7 da revisão, docs/REVISAO-ANALISTA-SUBTAREFAS.md): com ela ligada o SubtaskExecutionConsumer constrói o callback e TODA execução de subtarefa passa pela sessão revisora antes da entrega. Custo quando ligada: mais chamadas de modelo por subtarefa e latência adicional na cadeia de análise. Desligada (default), nenhuma revisão é aberta — as flags MOTOR_REVIEW_* dos pontos §6 só têm efeito sobre uma execução já revisada. Consumidor: projects/gerenteagentes/motor-v3/src/review/reviewFlags.ts → execution/SubtaskExecutionConsumer.ts (isSubtaskReviewEnabled).",
    validar: (v) => typeof v === "boolean",
  },
  {
    chave: "governed_failure_analysis_terminal",
    tipo: "boolean",
    valorPadrao: false,
    regraValidacao: "booleano",
    descricao:
      "Liga o roteamento GOVERNADO (catálogo motor_events/motor_actions + GovernedFailureHandler) do ponto 'analysis_terminal' — falha terminal de recuperação de análise (E64; D5). Com a flag desligada, o AnalysisFailureBlocker legado decide sem catálogo. Não confundir com governed_failure_analysis_invalid_reply/_model_fallback/_timeout, que são pontos distintos da mesma família H1–H5. Consumidor: governance/GovernedFailureHandler.ts isEnabled(`governed_failure_${ponto}`); seed migration 0132.",
    validar: (v) => typeof v === "boolean",
  },
  {
    chave: "governed_failure_analysis_model_fallback",
    tipo: "boolean",
    valorPadrao: false,
    regraValidacao: "booleano",
    descricao:
      "Liga o roteamento governado do ponto 'analysis_model_fallback' — fallback de modelo na análise quando o modelo atual falha. Desligada (default), o caminho hardcoded da fila de análise decide. Ponto distinto das demais flags governed_failure_* da família H1–H5. Consumidor: governance/GovernedFailureHandler.ts isEnabled(`governed_failure_${ponto}`); seed migration 0134.",
    validar: (v) => typeof v === "boolean",
  },
  {
    chave: "governed_failure_analysis_invalid_reply",
    tipo: "boolean",
    valorPadrao: false,
    regraValidacao: "booleano",
    descricao:
      "Liga o roteamento governado do ponto 'analysis_invalid_reply' — resposta inválida devolvida pelo analista. Desligada (default), o parser legado aplica retry/bloqueio hardcoded. Ponto distinto das demais flags governed_failure_* da família H1–H5. Consumidor: governance/GovernedFailureHandler.ts isEnabled(`governed_failure_${ponto}`); seed migration 0134.",
    validar: (v) => typeof v === "boolean",
  },
  // Concorrência da lane de auditoria pós-deploy (tarefa Detalhes em Verificação
  // pós deploy): limite PRÓPRIO e read-only — nunca consulta/consume a cota do
  // pipeline. Exceção documentada no bloco [POSTDEPLOY_*] abaixo.
  {
    chave: "MOTOR_POSTDEPLOY_MAX_CONCURRENT",
    tipo: "number",
    valorPadrao: 1,
    regraValidacao: "inteiro entre 1 e 100",
    descricao:
      "Número máximo de auditorias pós-deploy simultâneas na lane própria (postdeploy_monitor). A verificação usa uma lane READ-ONLY dedicada: nunca consulta nem consome a cota do pipeline (motor_provider_limits). Lane cheia ⇒ a mensagem não reivindica o batch e é reemitida com timestamp futuro até abrir vaga. Consumidor dinâmico por avaliação (sem cache): monitor/PostDeployVerifier.ts resolveMaxConcurrentEfetivo() — precedência banco válido > env MOTOR_POSTDEPLOY_MAX_CONCURRENT > default 1; override posicional explícito do construtor mantém prioridade máxima.",
    validar: (v) => inteiroPositivo(v, 100),
  },
]

// ── Chaves presentes em motor_configuracoes que PERMANECEM FORA DO CATÁLOGO ────────────────
// Auditadas na ST2 da tarefa catalogo-config-flags-revisao-1 contra `SELECT chave, valor,
// JSON_TYPE(valor)` do projeto_640 + grep de consumidor real. Classificação por grupo:
//
// [AMBIENTACAO/LEGADO] — zero consumidores no código; linhas residuais de seeds antigos ou
//   infraestrutura externa; a tela nunca deve expô-las:
// - deploy_additive_hotspots ............. ARRAY com caminhos de registro para fusão determinística;
//                                           consumidor REAL (deploy/DeployRepository.additiveHotspotPaths)
//                                           mas é lista estrutural editável via SQL/migration, não flag booleana.
// - deterministic_hotspot_merge .......... gate booleano da MESMA feature (DeployRepository.isDeterministic-
//                                           HotspotMergeEnabled); junto com a lista acima forma um par acoplado —
//                                           decisão registrada: permanece fora do catálogo nesta tarefa (S3 decide
//                                           se o escopo ampliado justifica movê-la).
// - deploy_drain_threshold_minutes ....... inteiro lido por deploy/DeployDrainPolicy.evaluateDeployDrain e pelo
//                                           claim (MySqlTaskCoordinatorRepository); tipo number fora do padrão S1/S2.
// - motor.geracao.modelos ................ array CSV/lista de modelos usados pela cadeia de geração
//                                           (generation/GenerationModelChain.ts) — estrutura de dados, não flag.
// - governed_failure_* (DEZÁS SETE chaves restantes além das três acima: analysis_timeout,
//   baseline_red, worker_exhausted, monitor_recovery_failed, deploy_dispatch_failed, deploy_failed,
//   deploy_pre_gate_failed, promotion_conflict, queue_invalid_message, queue_max_attempts,
//   verification_terminal_failure, subtask_terminal_failure, analysis_terminal_failure,
//   deploy_member_conflict, deploy_gate_isolation, deploy_batch_blocked, deploy_invariant_failure,
//   deploy_lock_busy, deploy_remote_failure, development_budget_exhausted, provider_config_unresolved,
//   setup_*) ............................. pontos H1–H5 roteados pelo GovernedFailureHandler com a MESMA chave
//                                           `governed_failure_<ponto>`; mantidas fora do catálogo nesta tarefa para
//                                       não inflar o bloco sem decisão da integração — as três que estão no catálogo
//                                           são as ligadas hoje em projeto_640 (decisão operacional vigente).
//
// [POSTDEPLOY_*] — EXCEÇÃO ÚNICA: apenas MOTOR_POSTDEPLOY_MAX_CONCURRENT entrou no catálogo
//   acima (tarefa Detalhes em Verificação pós deploy). As DEMAIS chaves da família seguem
//   exclusivamente ENVIRONMENT VARIABLES lidas via process.env em monitor/PostDeployVerifier.ts
//   e start.ts (MOTOR_POSTDEPLOY_QUEUE, _LANE_RETRY_DELAY_MS, _TIMEOUT_MS, _MAX_RETRIES,
//   _MAX_CORRECTIONS, _TIMEOUT_CEILING_MS, _PREFETCH) — nada a registrar nem normalizar.
//   Exceção documentada: MOTOR_POSTDEPLOY_MAX_CONCURRENT é o limite PRÓPRIO/read-only da lane de
//   auditoria pós-deploy; desde esta tarefa também é resolvido DINAMICAMENTE por avaliação do
//   PostDeployVerifier.resolveMaxConcurrentEfetivo() com precedência banco válido > env >
//   default 1 (a linha persistida passa a existir quando editado na tela; ausente ⇒ env/default).
//   Semântica de provider limits intocada e comportamento da lane inalterado.
export function configuracaoPorChave(chave: string): MotorConfiguracaoDefinicao | undefined {
  return MOTOR_CONFIGURACOES.find((configuracao) => configuracao.chave === chave)
}
