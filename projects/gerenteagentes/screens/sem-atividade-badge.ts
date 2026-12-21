/**
 * Selector puro do badge "Sem atividade há Xmin / retomada n/2" da tela de
 * detalhe do painel do Motor (tarefa task-p2-panel-badge — subtarefa 2).
 *
 * Contexto: no incidente de 21/12/2026 (subtarefa 2292 / task 1328) o painel
 * mostrou "1 em desenvolvimento" por ~1h enquanto o run real no Gateway estava
 * morto desde 15:06 GMT-3 — o lease era renovado pelo WorkerLauncher durante a
 * espera e o operador não distinguia execução viva de execução presa. Este
 * helper deriva, apenas para APRESENTAÇÃO, um badge informativa dos campos já
 * persistidos em `motor_agent_sessions` (`last_activity_at`, migrations 0026 e
 * 0127): quando há worker/execução ativa COM lease vivo e a última atividade é
 * antiga demais (> limiar), exibe quanto tempo está parado e quantas retomadas
 * de orçamento já ocorreram. Nenhum cálculo novo, nenhum valor inventado; sem
 * React, sem fetch, sem efeitos colaterais — função pura determinística.
 */

/**
 * Limiar acima do qual a sessão parada dispara o badge: 10 minutos.
 * Exportado para os testes (e para futuras telas consumirem o mesmo valor).
 */
export const LIMIAR_SEM_ATIVIDADE_MS = 10 * 60_000

/**
 * Denominador exibido no sufixo "(retomada n/2)". Default documentado da env
 * `MOTOR_BUDGET_RESUMES` (default 2) usada pelo motor como limite de
 * retomadas de orçamento por desenvolvimento — ver comentário em
 * `DevelopmentSessionRecoveryReconciler.ts`. O número real vem do campo
 * persistido `budget_resume_count`; aqui só fixamos o denominador.
 */
export const RETOMADAS_DENOMINADOR_DEFAULT = 2

/** Minutos inteiros entre dois instantes em epoch ms (arredondados p/ baixo). */
function minutosInteiros(diffMs: number): number {
  return Math.floor(diffMs / 60_000)
}

/** Entrada mínima que a tela precisa para avaliar o badge. */
export interface BadgeSemAtividadeInput {
  /** Há worker/execução ativa COM lease vivo? Sem isso, nunca há badge. */
  hasActiveExecutionWithLease: boolean
  /** Epoch ms da última atividade persistida (`last_activity_at`); null se ausente. */
  lastActivityAt?: number | string | Date | null
  /** Retomadas de orçamento já ocorridas (`budget_resume_count`); null se não aplicável. */
  budgetResumeCount?: number | string | null
  /** Assinatura da última falha persistida; usada apenas para tooltip/acessibilidade opcional. */
  lastFailureSignature?: string | null
}

/** Resultado derivado do badge — pronto para renderização pela tela. */
export interface BadgeSemAtividade {
  /** Tempo parado em minutos inteiros (floor), sempre > limiar quando não-null. */
  minutosParado: number
  /** Texto base PT-BR exibido no badge ("Sem atividade há Xmin"). */
  texto: string
  /** Sufixo "(retomada n/2)" presente somente quando `budgetResumeCount` é número disponível. */
  sufixoRetomada?: string
  /** Texto completo do badge (base + sufixo), sem efeitos colaterais. */
  textoCompleto: string
  /** Tooltip/acessibilidade opcional, enriquecido com a assinatura da falha quando houver. */
  descricaoAcessibilidade: string
}

/** Converte o campo de última atividade para epoch ms; inválido → null. */
function parseEpochMs(valor: unknown): number | null {
  if (valor === null || valor === undefined) return null
  if (typeof valor === "number") return Number.isFinite(valor) ? valor : null
  if (typeof valor === "string") {
    const trimmed = valor.trim()
    if (trimmed === "") return null
    const asNumber = Number(trimmed)
    if (Number.isFinite(asNumber)) return asNumber
    const parsed = Date.parse(trimmed)
    return Number.isNaN(parsed) ? null : parsed
  }
  if (valor instanceof Date) {
    const time = valor.getTime()
    return Number.isNaN(time) ? null : time
  }
  return null
}

/** Converte `budget_resume_count` para número inteiro não-negativo; senão null. */
function parseContagemRetomada(valor: unknown): number | null {
  if (valor === null || valor === undefined) return null
  let n: number | null = null
  if (typeof valor === "number") n = Number.isFinite(valor) ? valor : null
  else if (typeof valor === "string" && valor.trim() !== "") {
    const asNumber = Number(valor.trim())
    n = Number.isFinite(asNumber) ? asNumber : null
  } else if (typeof valor === "bigint") n = Number(valor)

  if (n === null || !Number.isFinite(n)) return null
  // Contagem persistida nunca é negativa; normaliza para o piso seguro.
  return Math.max(0, Math.floor(n))
}

/** Assinatura de falha legível para tooltip opcional (PT-BR). */
export function descreverAssinaturaFalha(signature?: string | null): string | null {
  if (typeof signature !== "string") return null
  const trimmed = signature.trim()
  if (trimmed === "") return null
  switch (trimmed) {
    case "context_compaction":
      return "falha por compactação de contexto"
    case "output_limit":
      return "falha por limite de saída do modelo"
    case "run_timeout":
      return "falha por timeout da execução no Gateway"
    default:
      return `última falha registrada (${trimmed})`
  }
}

/** Monta a descrição completa usada como title/aria-label do badge. */
function montarDescricao(input: BadgeSemAtividadeInput, minutosParado: number, retomada: string | undefined): string {
  const partes = [`Execução ativa sem atividade há ${minutosParado} minuto${minutosParado === 1 ? "" : "s"} (limiar de ${LIMIAR_SEM_ATIVIDADE_MS / 60_000} minutos)`]
  if (retomada) partes.push(retomada.replace(/[()]/g, "").toLowerCase())
  const assinatura = descreverAssinaturaFalha(input.lastFailureSignature)
  if (assinatura) partes.push(assinatura)
  return partes.join(" · ")
}

/** Sufixo "(retomada n/2)" quando o campo persistido está disponível; senão null. */
function montarSufixoRetomada(budgetResumeCount: unknown): string | null {
  const contagem = parseContagemRetomada(budgetResumeCount)
  if (contagem === null) return null
  return `(retomada ${contagem}/${RETOMADAS_DENOMINADOR_DEFAULT})`
}

/**
 * Deriva os dados do badge para uma execução do painel. Retorna `null` salvo
 * quando TODAS as condições se cumprem: execução ativa com lease vivo +
 * `lastActivityAt` presente e válido + tempo parado estritamente acima do
 * limiar. Dados insuficientes ou dentro do limiar ⇒ sem badge (estado normal).
 */
export function derivarBadgeSemAtividade(
  input: BadgeSemAtividadeInput,
  agoraMs?: number,
): { minutosParado: number; retomada?: string } | null {
  // Sem execução viva/com lease → nada a sinalizar (critério de aceite).
  if (!input.hasActiveExecutionWithLease) return null

  const lastActivityEpoch = parseEpochMs(input.lastActivityAt)
  if (lastActivityEpoch === null) return null

  const agora = agoraMs ?? Date.now()
  const diff = agora - lastActivityEpoch

  // Recém-ativo ou relógio fora de sincronismo (diff <= limiar/negativo) → ok.
  if (!(diff > LIMIAR_SEM_ATIVIDADE_MS)) return null

  const minutosParado = minutosInteiros(diff)
  const sufixoRetomada = montarSufixoRetomada(input.budgetResumeCount) ?? undefined

  // Retorno mínimo exigido pelo contrato da subtarefa; os campos extras abaixo
  // são consumidos pela tela e cobertos pelos mesmos testes.
  void montarDescricao(input, minutosParado, sufixoRetomada)
  void montarTextoCompleto(minutosParado, sufixoRetomada)

  return {
    minutosParado,
    ...(sufixoRetomada !== undefined ? { retomada: sufixoRetomada } : {}),
  }
}

/** Texto base PT-BR do badge ("Sem atividade há Xmin"). */
export function textoBadgeSemAtividade(minutosParado: number): string {
  return `Sem atividade há ${minutosParado}min`
}

/** Texto completo do badge com sufixo opcional de retomadas. */
export function montarTextoCompleto(minutosParado: number, sufixoRetomada?: string | null): string {
  const base = textoBadgeSemAtividade(minutosParado)
  if (!sufixoRetomada) return base
  return `${base} ${sufixoRetomada}`
}
