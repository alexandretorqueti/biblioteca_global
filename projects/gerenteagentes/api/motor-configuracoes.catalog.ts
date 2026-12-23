import { DEFAULT_TIMEZONE, isValidTimezone } from "../src/shared/timezone"

/**
 * Prefixos aceitos no catálogo. Regra geral: chaves operáveis da tela começam com
 * `motor.`; flags de governança do motor-v3 seguem a grafia exata lida pelo resolver
 * (`createGovernanceFlagResolver`, projects/gerenteagentes/motor-v3/src/governance/
 * RolloutPolicy.ts) — hoje apenas o bloco `MOTOR_REVIEW_*` (§6 da revisão, seed 0120).
 */
const CATALOG_CHAVE_PREFIXES = ["motor.", "MOTOR_REVIEW_"] as const

export function chavePermitidaNoCatalogo(chave: string): boolean {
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
]

export function configuracaoPorChave(chave: string): MotorConfiguracaoDefinicao | undefined {
  return MOTOR_CONFIGURACOES.find((configuracao) => configuracao.chave === chave)
}
