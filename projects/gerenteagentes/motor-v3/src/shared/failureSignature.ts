// Subtarefa 1 da tarefa monitor-solucoes-contagem-reuso-1 (2026-12-23): assinatura
// determinística por classe (`computeStableErrorSignature`) usa node:crypto.

import { createHash } from 'node:crypto'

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
const PROVIDER_PATTERN = /\b429\b|\b50[234]\b|rate.?limit|overloaded|no available (?:model|route)|connection (?:refused|reset|closed)|ECONNRESET|ECONNREFUSED|socket hang up|provider (?:down|unavailable)|fallback deepseek/i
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
  if (COMPACTION_PATTERN.test(text)) return 'context_compaction'
  if (OUTPUT_LIMIT_PATTERN.test(text)) return 'output_limit'
  if (RUN_TIMEOUT_PATTERN.test(text)) return 'run_timeout'
  if (PROVIDER_PATTERN.test(text)) return 'provider_unavailable'
  return 'unknown'
}

/** Verdadeiro quando a falha é de orçamento (continuação na MESMA sessão). */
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
