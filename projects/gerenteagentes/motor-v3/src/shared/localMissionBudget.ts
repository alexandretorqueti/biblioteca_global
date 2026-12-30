/**
 * R2 — Piso de orçamento de missão para modelos LOCAIS (subtarefa 2515 da
 * tarefa "Hardening verificacao pos-deploy: parede fisica nao e morte").
 *
 * Motivacão (incidente 29/12, task-p2-1385): modelos locais servidos em
 * CPU/GPU própria (llama-cpu-125b/qwen3.8-flash-next-q8, llama-gpu-qwen4,
 * llama-cpu-qwen4 e afins) precisam de muito mais tempo por missão do que os
 * cortes históricos (15min pós-deploy, 80/85min dev). Antes de aplicar
 * QUALQUER parede de timeout/orçamento em missão local, o piso de 3h vale —
 * cortes inferiores só são legítimos quando a sonda provar que a sessão está
 * PARADA de fato (mecânica de heartbeat/progresso da subtarefa 2 — nunca
 * relógio cego).
 *
 * Critério de localidade: provider derivado da cadeia `project_model_selection`
 * (coluna `provider` ou prefixo `org/modelo`) que case com `llama-*` /
 * `ollama*`. Modelo puro sem provider (ex.: `qwen4-35b-a3b-cpu`) NÃO é
 * classificável aqui — quem chama deve passar o provider efetivo; sem provider,
 * o comportamento histórico permanece (nunca inventar localidade).
 *
 * Precedência (exigência da subtarefa): env/config EXPLICITAMENTE menor que o
 * piso para modelo local ⇒ o piso é aplicado com warn auditado (chamador
 * injeta `onWarn`). Para modelos pagos o valor configurado é preservado
 * integralmente.
 */

/** Piso de orçamento de missão em modelo local: 3 horas (Alexandre, 29/12 21:04-21:14). */
export const LOCAL_MISSION_MIN_BUDGET_MS = 10_800_000

/** Env que ajusta o piso (default 3h). Valores inválidos/ausentes caem no default. */
export const LOCAL_MISSION_MIN_BUDGET_ENV = 'MOTOR_LOCAL_MISSION_MIN_BUDGET_MS'

/**
 * Provider local = servido pela infraestrutura própria da Global
 * (llama.cpp em CPU/GPU, Ollama). Cobre `llama-cpu-qwen4`, `llama-gpu-qwen4`,
 * `llama-cpu-125b`, `ollama` e variações com sufixo após separador.
 */
const LOCAL_PROVIDER_PATTERN = /^(llama|ollama)([-/:].*)?$/i

export function isLocalProvider(provider?: string | null): boolean {
  return LOCAL_PROVIDER_PATTERN.test(String(provider ?? '').trim())
}

/**
 * Referências `org/modelo` ou `modelo` cujo prefixo/raiz indicate provider
 * local (ex.: `llama-cpu-qwen4/qwen4-35b-a3b`). Modelos puros sem separador só
 * casam quando a própria raiz é um provider local.
 */
export function isLocalModelRef(model?: string | null): boolean {
  const ref = String(model ?? '').trim()
  if (!ref) return false
  const separator = ref.search(/[/:-]/)
  const head = separator > 0 ? ref.slice(0, separator) : ref
  return isLocalProvider(head)
}

/**
 * Resolve o piso efetivo a partir do env (`MOTOR_LOCAL_MISSION_MIN_BUDGET_MS`):
 * ausente/vazio/inválido ⇒ default 3h. Aceita também valor já numérico.
 */
export function resolveLocalMissionBudgetFloorMs(envValue?: string | number | null): number {
  const raw =
    envValue === undefined || envValue === null || String(envValue).trim() === ''
      ? Number.NaN
      : Number(envValue)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : LOCAL_MISSION_MIN_BUDGET_MS
}

export interface LocalMissionBudgetResolution {
  /** Orçamento efetivo (ms) — `null` apenas quando não-local e sem configurado. */
  budgetMs: number | null
  /** true quando o piso local foi aplicado sobre um valor menor (ou default). */
  floored: boolean
  /** true quando a missão foi classificada como local. */
  local: boolean
}

/**
 * Resolução única do orçamento de missão com piso local (fonte única para
 * WorkerLauncher, PostDeployVerifier e SubtaskExecutionConsumer — padrão da
 * família "quem conta e quem usa compartilham a mesma decisão").
 */
export function resolveLocalMissionBudgetMs(args: {
  configuredMs?: number | null
  provider?: string | null
  model?: string | null
  floorMs?: number
  onWarn?: (message: string) => void
}): LocalMissionBudgetResolution {
  const { configuredMs, provider, model, onWarn } = args
  const local = isLocalProvider(provider) || isLocalModelRef(model)
  const floorMs = args.floorMs && args.floorMs > 0 ? Math.floor(args.floorMs) : LOCAL_MISSION_MIN_BUDGET_MS
  const configured =
    configuredMs != null && Number.isFinite(configuredMs) && configuredMs > 0
      ? Math.trunc(configuredMs)
      : null
  if (!local) return { budgetMs: configured, floored: false, local: false }
  if (configured === null) return { budgetMs: floorMs, floored: true, local: true }
  if (configured < floorMs) {
    onWarn?.(
      `[local-mission-budget] missão em provider local (${String(provider ?? model ?? '').trim()}) com orçamento configurado ` +
        `${configured}ms < piso ${floorMs}ms (3h) — piso aplicado (R2, tarefa hardening verificacao-pos-deploy, subtarefa 2515).`,
    )
    return { budgetMs: floorMs, floored: true, local: true }
  }
  return { budgetMs: configured, floored: false, local: true }
}
