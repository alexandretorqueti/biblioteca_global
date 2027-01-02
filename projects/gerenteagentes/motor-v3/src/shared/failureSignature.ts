// Subtarefa 1 da tarefa monitor-solucoes-contagem-reuso-1 (2026-12-23): assinatura
// determinística por classe (`computeStableErrorSignature`) usa node:crypto.

import { createHash } from 'node:crypto'

// Marcas canônicas do guard de lane ocupada (primitiva session-lane-busy-guard).
// Importado para compor a detecção compartilhada sem criar ciclo (o módulo da
// primitiva não importa nada daqui).
import {
  DEFERRED_LANE_BUSY_ERROR,
  LANE_BUSY_DEFERRED_MARKER,
} from '../primitives/session-lane-busy-guard.js'

/**
 * Classificador determinístico de assinaturas de falha de run DEV
 * (incidente da subtarefa 2134 / tarefa task-p16-1269, 2026-12-12).
 *
 * Contexto: três sessões DEV da mesma subtarefa morreram por três paredes
 * físicas diferentes — (1) estouro de contexto com auto-compaction falha,
 * (2) `stop=length` no meio de uma frase, (3) timeout de request do Gateway
 * (`agents.defaults.timeoutSeconds`) com a sessão ativa trabalhando. O
 * WorkerLauncher tratava as três como violação de protocolo de conclusão e
 * promovia o modelo pela cadeia — queimando slots de capacidade sem que o
 * gargalo fosse o modelo. Assinatura é barata de detectar em texto/fonte
 * estruturada; decisão de LLM (monitor) só é necessária onde há ambiguidade.
 *
 * Regra de ouro derivada do incidente: falha de ORÇAMENTO (contexto, saída,
 * tempo) pertence à MESMA sessão (continuação), não à promoção de modelo.
 * `provider_unavailable`/`unknown` mantêm o comportamento histórico
 * conservador (a cadeia pode evoluir).
 */

export type FailureSignature =
  /** Parede de contexto: overflow / auto-compaction não recuperou o turno. */
  | 'context_compaction'
  /** Parede de saída: run parou em `stop=length` (maxTokens estourado). */
  | 'output_limit'
  /** Parede de tempo: timeout de run do Gateway com sessão provavelmente ativa. */
  | 'run_timeout'
  /**
   * Run interrompido SEM erro explícito de provedor e com saída parcial:
   * `stopReason='error'` + texto truncado/no-meio, ou terminação anômala sem
   * evidência atribuível ao provedor/modelo. Assinatura de PAREDE — o caminho
   * correto é continuação na MESMA sessão antes de escalar modelo.
   *
   * Origem (tarefa task-p2-1439 / Fantasma A, desvios 2+3): sessões 914/915
   * morreram por takeover auto-infligido (`EmbeddedAttemptSessionTakeoverError`,
   * "session file changed while embedded prompt lock was released") e a cadeia
   * promovia modelo porque o classificador respondia 'unknown'. Quem rotula e
   * quem conta precisam conhecer este valor (precedente c6e66bd7). O literal
   * canônico está em `RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT` (definido junto a
   * BUDGET_SIGNATURES — fonte única para emissores e classificador).
   */
  | typeof RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT
  /** Falha atribuível ao provedor/modelo: 429/5xx/overloaded/conexão. */
  | 'provider_unavailable'
  /**
   * Extensões de parede esgotadas (R1 — tarefa hardening
   * verificacao-pos-deploy): o pós-deploy esperou sessão viva com progresso
   * renovando o deadline até o teto `budget_extends`
   * (MOTOR_POSTDEPLOY_WALL_EXTENDS, default 3) e o teto acabou. Bloqueio
   * HONESTO e nomeado — nunca uma sentença 'session_died' silenciosa/falsa.
   * NÃO derivada de texto (não participa de classifyFailureSignature nem de
   * BUDGET_SIGNATURES): é emitida apenas pelo PostDeployVerifier no ponto de
   * exaustão das extensões.
   */
  | 'postdeploy_wall_exhausted'
  /** Sem assinatura reconhecível — comportamento histórico conservador. */
  | 'unknown'

export interface FailureSignatureInput {
  /** Texto disponível: resposta do agente, erro do run, errorMessage do describe. */
  text?: string | null
  /** `stopReason` da última mensagem assistant (ex.: 'length'). */
  finishReason?: string | null
}

/** Padrões em ordem de precedência: paredes físicas antes de provedor. */
// `route=compact_only` e `source=promptError` são os marcadores do precheck
// midturn do Gateway quando o run morre por estouro de contexto SEM persistir
// mensagem terminal visível ao Console API (incidente zumbi DEV 2026-12-19:
// sessões travadas em "executando" com heartbeat eterno porque a classificação
// nunca via evidência). Exportado para que ConsoleHttpApi classifique o estado
// sem duplicar regex.
export const COMPACTION_PATTERN = /auto-?compaction|context limit exceeded|could not recover this turn|maximum context length|prompt is too long|context overflow|janela de contexto|route=compact_only|source=promptError/i
const OUTPUT_LIMIT_PATTERN = /stop[_ -]?reason[:= ]+\s*length|\bstop=length\b|max[_ -]?tokens.{0,40}(exceed|estour|limite)/i
const RUN_TIMEOUT_PATTERN = /\btimed out\b|request timeout|deadline exceeded|timeoutSeconds|limite de tempo (?:do|da) (?:run|gateway|execu[cç][aã]o)|timeout global do worker atingido/i
/**
 * Token canônico da assinatura `run_interrupted_with_partial_output` emitido
 * pelo ConsoleHttpApi no resgate do desvio 1+2 da tarefa task-p2-1439: valor
 * idêntico ao membro do union FailureSignature acima e reconhecido por
 * RUN_TERMINATION_EVIDENCE/BUDGET_SIGNATURES — fonte única para que o emissor
 * (`lastRunError` estruturado) e quem rotula/classifica compartilhem o MESMO
 * literal, sem duplicar a string solta.
 */
export const RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT = 'run_interrupted_with_partial_output'

/**
 * Padrão da classe "takeover auto-infligido" — FONTE ÚNICA compartilhada
 * (tarefa task-p2-1439, desvio 3: antes existiam ≥3 regexes soltas duplicadas:
 * WorkerLauncher.ts L67, ConsoleAnalystRunner.ts SESSION_TAKEOVER_PATTERN e
 * start.ts L98; nada no classifier as conhecia). Casa o erro do Console quando
 * uma mensagem é injetada em sessão com run ativo (`hasActiveRun`) — a injeção
 * derruba o run vivo por takeover e mata a sessão de recuperação:
 *
 * - `EmbeddedAttemptSessionTakeoverError` — nome canônico do erro exposto pelo
 *   describe do Gateway dentro de "Run falhou: ...";
 * - `session file changed while embedded prompt lock was released` — frase
 *   registrada em comentário em ConsoleAnalystRunner.ts:74 (incidente 1137,
 *   agente congestionado/queued_behind_active_work).
 */
export const TAKEOVER_PATTERN = /EmbeddedAttemptSessionTakeoverError|session file changed while embedded prompt lock was released/i
/** Evidência COMPROVADA de indisponibilidade do provedor/modelo (fonte única).
 * Consumida pelo classificador e por `isRecoverableRunInterruptionError`:
 * só este padrão autoriza tratar a falha como atribuível ao provider.
 * ⚠️ Corpo histórico PRESERVADO (task-p2-1439): os tokens de conexão/ECONN-family/
 * socket hang up/fallback deepseek são a classe que `consoleTransientErrors.ts`
 * documenta como consistente com esta fonte — estreitá-los reclassificaria
 * infra de rede como parede genérica (irmãos esquecidos). */
export const PROVIDER_PATTERN = /\b429\b|\b50[234]\b|rate.?limit|overloaded|no available (?:model|route)|connection (?:refused|reset|closed)|ECONNRESET|ECONNREFUSED|socket hang up|provider (?:down|unavailable)|fallback deepseek/i
// Banco de dados indisponível/inconsistente — parede física de infraestrutura,
// NÃO falha do trabalho. Adicionada pela subtarefa 3 da tarefa
// cadastro-banco-projeto-canonical-1: o guardião pré-log do PostDeployVerifier
// precisa distinguir erro de banco (⇒ ack consciente, sem re-publicação e sem
// loop publicar→DLQ→re-enfileirar) de falha não-classificada (⇒ DLQ
// deliberada via taxonomia do consumidor). Os padrões casam a MENSAGEM do
// erro; a detecção estrutural (code/errno/sqlState do mysql2) vive em
// `isDatabaseFailureError`, que usa esta lista como reforço.
export const DATABASE_PATTERNS: RegExp[] = [
  /\bER_[A-Z_]+\b/, // códigos mysql2/MySQL (ER_NO_SUCH_TABLE, ER_LOCK_WAIT_TIMEOUT, …)
  /errno:\s*\d{3,}/i,
  /table.{0,120}?doesn'?t exist/is,
  /unknown database/i,
  /access denied for user/i,
  /too many connections/i,
  /mysql(?:2)?\b.*(?:error|failure)/i,
]
/** Assinaturas de parede física (orçamento). Exportado para validação de
 * enums persistidos em coluna — ex.: motor_agent_sessions.last_failure_signature. */
export const BUDGET_SIGNATURES: ReadonlySet<string> = new Set<string>([
  'context_compaction',
  'output_limit',
  'run_timeout',
  // task-p2-1439 (Fantasma A): interrupção sem erro explícito de provedor é parede —
  // continuação/handoff ao reconciliador, nunca promoção de modelo pela cadeia.
  RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT,
])

/**
 * Classifica determinísticamente o término anômalo de um run. `finishReason`
 * tem precedência sobre heurísticas de texto: é fato estruturado do
 * provedor (histórico preserva `stopReason`).
 */
export function classifyFailureSignature(input: FailureSignatureInput): FailureSignature {
  if (String(input.finishReason ?? '').toLowerCase() === 'length') return 'output_limit'
  // Defensivo contra texto não-string (o contrato do catálogo aceita input livre;
  // comportamento pré-existente para string/null era idêntico a String(text)).
  const rawText = typeof input.text === 'string' ? input.text : input.text == null ? '' : String(input.text)
  const text = rawText.trim()
  if (!text) return 'unknown'
  // Takeover/lane-busy auto-infligida tem precedência sobre tudo, inclusive
  // provedor: é parede física da lane, não capacidade do modelo. Sem esta linha
  // a classe dos incidentes 914/915/syncfix-9 caía em provider/unknown e o
  // launcher promovia modelo pela cadeia (Fantasma A, desvio 2+3).
  if (isLaneBusySelfInflictedText(text)) return 'run_interrupted_with_partial_output'
  if (COMPACTION_PATTERN.test(text)) return 'context_compaction'
  if (OUTPUT_LIMIT_PATTERN.test(text)) return 'output_limit'
  if (RUN_TIMEOUT_PATTERN.test(text)) return 'run_timeout'
  if (PROVIDER_PATTERN.test(text)) return 'provider_unavailable'
  // Fallback de PAREDE: terminação anômala sem evidência atribuível ao
  // provedor/modelo é interrupção com saída parcial — continuação na MESMA
  // sessão antes de escalar modelo. Regra conservadora invertida do histórico:
  // 'unknown' reservado para material SEM características de run terminado.
  if (looksLikeRunTerminationEvidence(text)) return 'run_interrupted_with_partial_output'
  return 'unknown'
}

/**
 * Falha de AMBIENTE do workspace de execução (bloqueio 5489 / subtarefa 2760,
 * tarefa fix-nocode-worktree-env-5489): dependências ausentes no worktree
 * (`Cannot find package`, `ERR_MODULE_NOT_FOUND`, npm não resolvido etc.) que
 * fazem build/teste FALHAREM sem qualquer relação com o código entregue pelo
 * DEV — mesma família do incidente 1902 (noCode pulava a preparação do
 * ambiente; deps hoisted na raiz do monorepo).
 *
 * FONTE ÚNICA da regex ambiental, compartilhada por:
 * - `SubtaskExecutionConsumer.isEnvironmentFailure` (baseline vermelho);
 * - primitiva `run_build` (`src/primitives/git.ts`) — detecção antes de
 *   terminalizar + preparo sob demanda via `context.prepareEnvironment`;
 * - `WorkerLauncher` — resultado marcado como ambiental NÃO conta tentativa de
 *   cadeia nem promove modelo.
 */
export const ENVIRONMENT_FAILURE_PATTERN =
  /cannot find (?:package|module)|failed to resolve import|command not found|enoent|npm error/i

/** Avalia a assinatura ambiental sobre texto livre (message+stdout+stderr). */
export function hasEnvironmentFailureSignature(text: string | null | undefined): boolean {
  return typeof text === 'string' && ENVIRONMENT_FAILURE_PATTERN.test(text)
}

export function isBudgetFailureSignature(signature: FailureSignature): boolean {
  return BUDGET_SIGNATURES.has(signature)
}

/**
 * Assinatura NEUTRA de substituição de sessão (tarefa task-p2-1440, subtarefa 1 —
 * Desvio 4 "Fantasmas B", frente C): valor auditável explícito para registrar que
 * uma sessão foi encerrada/substituída por supersede (`close_reason='superseded_by:*'`),
 * e NÃO por parede física nem indisponibilidade de provider. Contrato com os
 * consumidores do módulo:
 * - `classifyFailureSignature` NUNCA devolve este token (não está no union
 *   estrito `FailureSignature`) — texto contendo-o classifica como 'unknown';
 * - o token NÃO pertence a `BUDGET_SIGNATURES`, logo não dispara retomada de
 *   orçamento nem promoção de modelo;
 * - quem persiste em `motor_agent_sessions.last_failure_signature` usa-o para que
 *   auditorias/triagens posteriores tratem a linha fechada por supersede como
 *   não-classificável, sem contar o motivo como falha do modelo anterior.
 */
export const SUPERSEDED_NEUTRAL_SIGNATURE = 'superseded_neutral'

/** true somente para o marcador neutro explícito de supersede acima. */
export function isSupersededNeutralSignature(value: unknown): boolean {
  return String(value ?? '') === SUPERSEDED_NEUTRAL_SIGNATURE
}

/**
 * Marcadores textuais de que o material DESCREVE a terminação anômala de um run
 * com evidência estruturada de interrupção — mínimo para classificar como
 * `run_interrupted_with_partial_output` em vez de texto comum ('unknown').
 * Inclui o token literal que o `ConsoleHttpApi` passa a devolver em
 * `lastRunError` (desvio 1 da task-p2-1439) para que quem rotula e quem conta
 * conheçam o mesmo valor. ⚠️ `SESSION_FAILED` genérico NÃO entra daqui
 * deliberadamente: sua causa raiz é o fallback sintético do ConsoleHttpApi
 * (corrigido na subtarefa 2); reconhecê-lo como parede aqui mudaria os
 * reconciliadores irmãos antes da fonte estar corrigida (suite verde é
 * critério desta fundação). Códigos/termos de provedor também não entram:
 * quem comprova falha de provider é `PROVIDER_PATTERN`, avaliado antes.
 */
const RUN_TERMINATION_EVIDENCE = /\brun_interrupted_with_partial_output\b|stop[_ -]?reason\s*[:=]\s*['"]?error\b|\bstop=(?:error|abort)\b|\brun (?:interrompido|abortado)\b|execu[cç][aã]o (?:interrompida|abortada)/i

function looksLikeRunTerminationEvidence(text: string): boolean {
  return RUN_TERMINATION_EVIDENCE.test(text)
}

/**
 * Verdadeiro quando o texto descreve takeover auto-infligido da lane — fonte
 * única compartilhada (tarefa task-p2-1439, desvio 3). Substitui as regexes
 * soltas duplicadas em WorkerLauncher.ts/ConsoleAnalystRunner.ts/start.ts:
 * `EmbeddedAttemptSessionTakeoverError` e a frase "session file changed while
 * embedded prompt lock was released" (incidente 1137).
 *
 * Aceita Error ou valor arbitrário (mesma normalização defensiva do matcher
 * local que estava no WorkerLauncher: mensagem de Error ou String(valor)).
 */
export function isSessionTakeoverError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '')
  if (!text) return false
  return TAKEOVER_PATTERN.test(text)
}

/**
 * Amplia a detecção de parede AUTO-INFLIGIDA por lane ocupada/takeover além do
 * takeover puro: inclui também as marcas canônicas do guard de adiamento da
 * primitiva (`[LANE_BUSY_DEFERRED]` / DEFERRED_LANE_BUSY_ERROR — envio adiado
 * pela própria primitiva) e o texto de lock-release já coberto por
 * `TAKEOVER_PATTERN`. Fonte única para os consumidores do sinal
 * `laneBusySelfInflicted` (tarefa task-p2-1439, desvio 6 — AUDITORIA dos
 * irmãos antes de ampliar; nenhum ramo deve assumir kind==='baseline_fix').
 *
 * NÃO é falha de capacidade/modelo: não gera cooldown nem promoção de cadeia.
 */
export function isLaneBusySelfInflictedText(text: string | null | undefined): boolean {
  if (!text) return false
  return (
    text.includes(LANE_BUSY_DEFERRED_MARKER)
    || text.includes(DEFERRED_LANE_BUSY_ERROR)
    || TAKEOVER_PATTERN.test(text)
  )
}

/**
 * Whitelist INVERTIDA de interrupção recuperável de run (tarefa task-p2-1439,
 * desvio 5; padrão estrutural do gate provider_unavailable existente):
 *
 * - **Recuperável por padrão**: texto sem código numérico (stream encerrado,
 *   "connection closed", abort, terminação anômala) NÃO é falha comprovada de
 *   provedor ⇒ pode continuar na MESMA sessão antes de escalar modelo.
 * - **Não-recuperável SOMENTE com evidência COMPROVADA** de indisponibilidade/culpa
 *   do provedor/modelo (`PROVIDER_PATTERN` ou `EXPLICIT_PROVIDER_FAILURE_EVIDENCE`:
 *   overloaded, 5xx explícito, connection refused/reset, provider down,
 *   quota/billing/créditos insuficientes, model not found…).
 *
 * PROIBIDO lista fechada de códigos (401/403/404/429/quota): os erros reais
 * chegam como `overloaded_error`, 5xx e stream SEM código numérico — uma lista
 * fechada classificaria cegamente o resto como não-recuperável (a classe que
 * este requisito corrige). Takeover/lane-busy auto-infligida NÃO é prova de
 * provedor POR AQUI: é parede própria da lane (continuação na MESMA sessão /
 * handoff ao reconciliador), tratada antes pelos consumidores de
 * `isLaneBusySelfInflictedText`/`TAKEOVER_PATTERN` — para esta função ela conta
 * como interrupção sem evidência de provedor.
 */
export function isRecoverableRunInterruptionError(text: string | null | undefined): boolean {
  const raw = typeof text === 'string' ? text : text == null ? '' : String(text)
  if (!raw.trim()) return true // Sem evidência alguma ⇒ padrão invertido: recuperável.
  return !PROVIDER_PATTERN.test(raw) && !EXPLICIT_PROVIDER_FAILURE_EVIDENCE.test(raw)
}

/**
 * Evidência COMPROVADA de indisponibilidade/culpa do provedor ou modelo —
 * FONTE ÚNICA consumida pelo gate de cooldown (`WorkerLauncher.recordModelFailure`,
 * tarefa task-p2-1439, desvio 7). Regra canônica:
 *
 * - `SESSION_FAILED` **genérico NÃO é prova** — é o fallback sintético do
 *   ConsoleHttpApi quando a causa raiz não foi comprovada (corrigida na subtarefa 2);
 * - takeover/lane-busy auto-infligida NÃO é prova — é parede própria da lane;
 * - código HTTP puro (401/403/404) sem marcador estruturado também NÃO basta;
 * - só contam os marcadores que o próprio provider/modelo devolve como recusa:
 *   infra do `PROVIDER_PATTERN` + quota/billing/créditos/model-not-found +
 *   termos explícitos de indisponibilidade ('modelo indisponível', 'indisponível').
 */
/** Evidências COMPROVADAS de falha/culpa do provedor/modelo além da infra-regex:
 * quota/billing/créditos insuficientes ou modelo não encontrado — recursos que o
 * provider recusou, NÃO rede transitória. Códigos HTTP puros (401/403/404) ficam
 * FORA daqui de propósito: sem prova de indisponibilidade eles seguem o padrão
 * invertido de `isRecoverableRunInterruptionError` (recuperáveis). PROIBIDO lista
 * fechada como critério de recuperabilidade.
 *
 * Exportado pela subtarefa 3 da tarefa task-p2-1439 (desvio 7): o gate de cooldown
 * (`WorkerLauncher.recordModelFailure`) consome a MESMA fonte de evidência em vez
 * de manter regex local paralela — quem rotula e quem cobra precisam conhecer os
 * mesmos marcadores (classe 'gate corrigido num ponto, irmãos esquecidos'). */
export const EXPLICIT_PROVIDER_FAILURE_EVIDENCE = /quota|billing|credit[s]?\b|insufficient|model[^.\n]{0,24}not found/i
/** Marcador textual adicional de indisponibilidade COMPROVADA do modelo/provider,
 * usado SOMENTE pelo gate de cooldown (desvio 7): o termo canônico que a cadeia de
 * análise já trata como promotora ('modelo indisponível'). Fica FORA do
 * `PROVIDER_PATTERN` histórico deliberadamente — alterá-lo mudaria a assinatura
 * compartilhada `provider_unavailable` lida por todos os reconciliadores irmãos
 * (classe 'gate corrigido num ponto, irmãos esquecidos'), então aqui ele é uma
 * evidência LOCAL e explícita. NÃO casa palavras soltas ('MySQL indisponível',
 * 'Console indisponível'): exige marcador ligado a modelo/provedor/rota/recurso.
 */
export const MODEL_UNAVAILABLE_EVIDENCE = /\b(?:model|models?|provedor|provider|route|rota|recurso)[^\n]{0,32}\bindispon[ií]vel\b/i

/** true somente quando o erro/caractere carregam prova COMPROVADA de falha do provedor/modelo. */
export function hasProvenProviderFailureEvidence(text: string | null | undefined): boolean {
  const raw = typeof text === 'string' ? text : text == null ? '' : String(text)
  if (!raw.trim()) return false
  // Takeover/lane-busy é parede da lane: nunca conta como culpa do modelo,
  // mesmo que o texto mencione algo parecido com provider.
  if (isLaneBusySelfInflictedText(raw)) return false
  return PROVIDER_PATTERN.test(raw) || EXPLICIT_PROVIDER_FAILURE_EVIDENCE.test(raw) || MODEL_UNAVAILABLE_EVIDENCE.test(raw)
}



/**
 * Verdadeiro quando o erro (ou qualquer elo da cadeia de `cause`, até 5 níveis
 * — mesma profundidade do `classifyMotorErrorDetail`) tem evidência de BANCO
 * DE DADOS: código mysql2 `ER_*`/`PROTOCOL_*`, par errno+sqlState (mysql2
 * entrega os dois juntos em erro do servidor; errno isolado pode ser de rede)
 * ou mensagem casando `DATABASE_PATTERNS`. Subtarefa 3 da tarefa
 * cadastro-banco-projeto-canonical-1 — usada pelo guardião pré-log do
 * PostDeployVerifier para decidir conscientemente entre ack e DLQ: erro de
 * banco é parede de infraestrutura ⇒ ack com evidência + alerta humano (a
 * re-publicação sobre banco doente recriaria o loop publicar→DLQ→re-enfileirar
 * de 2026-12-22); qualquer outro erro não-classificado ⇒ falha terminal
 * deliberada (a taxonomia do consumidor roteia para a DLQ).
 */
export function isDatabaseFailureError(error: unknown, maxCauseDepth = 5): boolean {
  let current: unknown = error
  for (let depth = 0; depth < maxCauseDepth && current != null; depth++) {
    if (looksLikeDatabaseError(current)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

function looksLikeDatabaseError(candidate: unknown): boolean {
  if (candidate == null) return false
  const err = candidate as { code?: unknown; errno?: unknown; sqlState?: unknown; message?: unknown }
  const code = typeof err.code === 'string' ? err.code : null
  if (code && (/^ER_/.test(code) || /^PROTOCOL_/.test(code))) return true
  if ((typeof err.errno === 'number' || typeof err.errno === 'string') && typeof err.sqlState === 'string') return true
  const message = candidate instanceof Error
    ? candidate.message
    : typeof err.message === 'string' ? err.message : String(candidate)
  return DATABASE_PATTERNS.some(pattern => pattern.test(message))
}

/**
 * Linhas de remediação injetadas no pedido de continuação. Cada parede exige
 * um comportamento diferente do agente — ensinar isso no nudge é o que evita
 * que a mesma parede derrube a sessão de novo na retomada.
 */
export function budgetResumeLines(signature: FailureSignature): string[] {
  switch (signature) {
    case 'context_compaction':
      return [
        'A execução anterior atingiu a parede de contexto (a janela de contexto estourou e a compactação automática não recuperou o turno).',
        'Ao retomar, NÃO releia arquivos inteiros: localize com grep e leia apenas janelas pequenas em torno do alvo.',
        'Escreva o resultado em múltiplos arquivos pequenos, um por vez, em vez de produzir uma resposta longa única.',
      ]
    case 'output_limit':
      return [
        'A execução anterior foi cortada no limite de tokens de saída (a resposta parou no meio).',
        'Retome exatamente de onde parou, sem repetir o que já foi escrito ou executado.',
        'Divida o trabalho restante em múltiplas ações curtas (arquivos/edições pequenas) em vez de uma saída longa única.',
      ]
    case 'run_timeout':
      return [
        'A execução anterior atingiu o limite de tempo do Gateway enquanto trabalhava (não foi falha de protocolo).',
        'Retome o trabalho pendente no mesmo workspace, priorizando concluir e validar o que já foi feito antes de iniciar algo novo.',
      ]
    case 'run_interrupted_with_partial_output':
      return [
        'A execução anterior foi interrompida sem erro explícito de provedor (takeover da lane ou run caído com saída parcial) — não é falha de capacidade nem de protocolo.',
        'Retome de onde o trabalho parou: confira o estado atual do workspace (git status/diff) antes de refazer qualquer passo já concluído.',
        'Nunca envie nova mensagem enquanto houver run ativo na mesma sessão (laneBusy): aguarde o evento terminal do run.',
      ]
    default:
      return []
  }
}

/** Descrição humana da parede, para logs, falências e bloqueios. */
export function failureSignatureLabel(signature: FailureSignature): string {
  switch (signature) {
    case 'context_compaction': return 'estouro de contexto com compactação não recuperada'
    case 'output_limit': return 'resposta cortada pelo limite de tokens de saída'
    case 'run_timeout': return 'timeout de run do Gateway com sessão em atividade'
    case 'run_interrupted_with_partial_output': return 'run interrompido sem erro explícito de provedor (saída parcial)'
    case 'provider_unavailable': return 'indisponibilidade do provedor/modelo'
    case 'postdeploy_wall_exhausted': return 'extensões de espera de parede esgotadas (teto budget_extends) — bloqueio honesto pós-deploy'
    case 'unknown': return 'término não classificado'
  }
}

// ---------------------------------------------------------------------------
// Assinatura estável por classe (catálogo de soluções — subtarefa 1 da tarefa
// monitor-solucoes-contagem-reuso-1, 2026-12-23): o catálogo passa a
// deduplicar pela CLASSE do bloqueio (category/block_reason + token do
// FailureSignature compartilhado) em vez da prosa livre do veredito.
// ---------------------------------------------------------------------------

/** Material bruto usado na assinatura determinística de uma classe. */
export interface StableErrorSignatureInput {
  /** Classificação informada pelo chamador (ex.: `block_reason` do bloqueio). */
  category?: string | null
  /** Motivo do bloqueio relacionado (`block_reason`). */
  blockReason?: string | null
  /** Texto disponível para o classificador compartilhado (veredito, erro…). */
  text?: string | null
}

/**
 * Assinatura de ADIAMENTO lane-full com material extra opcional (subtarefa 5 —
 * tarefa posdeploy-lane-full-backoff-1): além da classe/motivo/texto,
 * tokens extras do estado visível entram no MESMO hash canônico.
 *
 * Diferente de `computeStableErrorSignature`: os tokens NÃO passam pelo
 * classificador de falha ('unknown' não entra — seria um token fixo que só
 * mascaria a variação real). A assinatura é usada como chave de idempotência
 * da reemissão adiada no motor_outbox: conteúdo equivalente ⇒ mesma chave ⇒ a
 * linha pendente existente é reaproveitada em vez de acumular uma nova a cada
 * ciclo (~5s) de lane cheia. Conteúdo diferente ⇒ cauda única na chave ⇒ novas
 * linhas preservadas (unicidade quando o conteúdo realmente difere).
 */
export interface LaneFullDeferSignatureInput extends StableErrorSignatureInput {
  /**
   * Material EXTRA do estado visível da classe (subtarefa 5): tokens que
   * mudam a chave quando o estado muda (transições stale/exaustão etc.) sem
   * duplicar lógica fora deste módulo.
   */
  extraTokens?: ReadonlyArray<string | null | undefined>
}

/**
 * Identidade canônica do batch para a chave de idempotência da reemissão adiada
 * por lane cheia (subtarefa 5 da tarefa posdeploy-lane-full-backoff-1).
 *
 * A base do id Diferido PRECISA ser estável por batch: se derivasse do
 * execution_id encadeado (reemit sobre reemit), cada ciclo produziria uma base
 * diferente — mesmo assinatura determinística não colidiria e o outbox acumularia
 * uma linha NOVA por ciclo (~5s em produção; incidente c913c9b8). Ancorando em
 * `taskId|batchId` + estado visível, ciclos equivalentes geram EXATAMENTE a mesma
 * chave ⇒ ON DUPLICATE KEY UPDATE absorve/reutiliza a linha pendente.
 */
/**
 * Normaliza um id de linha para uso como âncora em ids compostos (subtarefa 5):
 * só `[a-z0-9]`, minúsculo, sem separadores — o resultado é estável por lote e
 * não carrega caracteres que confundam a leitura do id composto.
 */
export function normalizeAnchorToken(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, LANE_FULL_ANCHOR_TOKEN_MAX)
}

/** Teto da âncora normalizada (ver `normalizeAnchorToken`). */
const LANE_FULL_ANCHOR_TOKEN_MAX = 48

/**
 * Base canônica da chave de reemissão adiada por lane cheia (subtarefa 5).
 *
 * A base PRECISA ser estável por batch: se derivasse do execution_id encadeado
 * (reemit sobre reemit), cada ciclo produziria uma base diferente — mesmo com
 * assinatura determinística as chaves nunca colidiriam e o outbox acumularia
 * uma linha NOVA por ciclo (~5s em produção; incidente c913c9b8). Ancorando em
 * tokens normalizados de taskId+batchId + estado visível, ciclos equivalentes
 * geram EXATAMENTE a mesma chave ⇒ ON DUPLICATE KEY UPDATE absorve/reutiliza a
 * linha pendente.
 */
export function computeLaneFullDeferBase(input: {
  taskId?: string | null
  batchId?: string | null
}): string {
  const t = normalizeAnchorToken(input.taskId ?? '')
  const b = normalizeAnchorToken(input.batchId ?? '')
  return `${t}|${b}`
}

/**
 * Assinatura determinística de ADIAMENTO por lane cheia (subtarefa 5 — tarefa
 * posdeploy-lane-full-backoff-1): hash SHA1 estável dos tokens normalizados
 * `[a-z0-9_]` da classe + motivo + texto (+ extras), ordenados canonicamente.
 * Ver `LaneFullDeferSignatureInput` para o contrato completo.
 */
export function computeLaneFullDeferSignature(input: LaneFullDeferSignatureInput): string {
  const categoryToken = normalizeStableClassToken(input.category)
  const blockReasonToken = normalizeStableClassToken(input.blockReason)
  // Texto SEM classificador de falha: apenas as palavras alfanuméricas do
  // próprio texto entram. Repetição não muda a assinatura (conjunto único):
  // reemissões equivalentes cujos ids carregam contadores/cascais voláteis
  // colapsam na MESMA chave — é isso que permite reaproveitar a linha pendente
  // no outbox em vez de acumular uma nova por ciclo (~5s) de lane cheia.
  const uniqueTextTokens = Array.from(new Set(
    String(input.text ?? '')
      .toLowerCase()
      .replace(STABLE_TOKEN_RE, '_')
      .split('_'),
  ).values())
    .filter(token => token.length > 0)
    .sort()
  // Tokens extras do estado visível (subtarefa 5): mesmo tratamento — conjunto
  // único ordenado; mudam a chave apenas quando o estado realmente muda.
  const extraTokens = Array.from(new Set(
    (input.extraTokens ?? [])
      .map(token => String(token ?? '').toLowerCase().replace(STABLE_TOKEN_RE, '_'))
      .flatMap(token => token.split('_')),
  ).values())
    .filter(token => token.length > 0)
    .sort()
  const parts = [categoryToken, blockReasonToken, ...uniqueTextTokens, ...extraTokens].filter(Boolean).sort()
  return createHash('sha1').update(parts.join('|')).digest('hex')
}

const STABLE_TOKEN_RE = /[^a-z0-9_]+/g



/** Normaliza um token de classe: minúsculo, só `[a-z0-9_]`, colapsado/truncado. */
export function normalizeStableClassToken(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase()
  if (!raw) return ''
  return raw.replace(STABLE_TOKEN_RE, '_').replace(/^_+|_+$/g, '').slice(0, 80)
}

/**
 * Assinatura determinística SHA1 da CLASSE de um erro — material estável:
 * categoria/block_reason normalizados + tokens do FailureSignature compartilhado
 * derivado via `classifyFailureSignature` sobre o texto disponível.
 *
 * Diferente do `normalizeErrorSignature` (SHA1 da prosa livre do veredito,
 * que fragmentava a mesma classe em linhas separadas no catálogo), dois textos
 * de veredito diferentes da MESMA classe convergem para esta assinatura.
 * `'unknown'` é token válido e estável — ausência de evidência também é uma
 * classe reconhecível.
 *
 * Determinismo garantido por construção: ordenação canônica dos componentes;
 * nunca lança (entradas não-string viram string defensiva).
 */
export function computeStableErrorSignature(input: StableErrorSignatureInput): string {
  const categoryToken = normalizeStableClassToken(input.category)
  const blockReasonToken = normalizeStableClassToken(input.blockReason)
  // Classificador compartilhado: 'unknown' quando nada reconhecível existe.
  const failureToken = classifyFailureSignature({ text: input.text ?? null })
  const parts = [categoryToken, blockReasonToken, failureToken].filter(Boolean).sort()
  return createHash('sha1').update(parts.join('|')).digest('hex')
}
