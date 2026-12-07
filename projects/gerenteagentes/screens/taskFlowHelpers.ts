/**
 * taskFlowHelpers.ts — funções puras para o Mapa Vivo da Operação.
 *
 * Helpers determinísticos para:
 * - Derivar prioridade a partir do status
 * - Formatar tempo relativo em português
 * - Gerar avatar de projeto (letra + cor)
 * - Calcular métricas consolidadas do mapa
 * - Derivar estações dinâmicas de funcionalidades aguardando deploy
 *
 * REGRA DE FALLBACK (R3) — estações de funcionalidade:
 * Uma tarefa concluída só sai do quadro 'Concluídas' quando estiver vinculada a
 * uma funcionalidade existente e com status 'em_andamento'. Nos demais casos a
 * tarefa PERMANECE em 'Concluídas':
 *   - vínculo ausente (funcionalidadeId null/undefined)  → fica em Concluídas;
 *   - funcionalidade não encontrada na lista informada   → fica em Concluídas;
 *   - funcionalidade com status 'concluida' (ou qualquer  → fica em Concluídas;
 *     status que não seja 'em_andamento').
 * Dessa forma nenhuma tarefa desaparece do mapa por falha de vínculo de
 * funcionalidade — o quadro dinâmico é sempre uma subdivisão opt-in da
 * estação Concluídas, nunca um destino obrigatório.
 */

import { ALL_TASK_STATUSES } from "../src/shared/task-statuses"
import { DEFAULT_TIMEZONE, isHojeNoFuso } from "../src/shared/timezone"

// ============================================================================
// TIPOS
// ============================================================================

export type Prioridade = "alta" | "media" | "baixa"

export interface ProjetoAvatar {
  letra: string
  cor: string
}

export interface MetricasMapa {
  total: number
  emAndamento: number
  concluidasHoje: number
  bloqueadas: number
  tempoMedioExecucao: string
  porEstacao: Record<string, number>
}

export interface TarefaParaMetricas {
  id: number
  status: string
  projetoId: number
  createdAt?: string | null
  updatedAt?: string | null
  subtaskCount?: number
}

// ============================================================================
// PRIORIDADE POR STATUS
// ============================================================================

/**
 * Mapeamento de prioridade por status de tarefa.
 * Cobre 100% dos ALL_TASK_STATUSES.
 *
 * Estratégia:
 * - alta: status que exigem ação imediata (blocked, failed, motor_fix)
 * - media: status em andamento ou aguardando (analyzing, running, paused, awaiting_clarification, ready)
 * - baixa: status finais ou iniciais (draft, planned, completed, closed, deployed, cancelled, finalizada, deployada, aborted)
 */
export const PRIORIDADE_POR_STATUS: Record<string, Prioridade> = {
  // Status atuais (TASK_STATUSES)
  draft: "baixa",
  planned: "baixa",
  analyzing: "media",
  awaiting_clarification: "media",
  // Aguardando resposta humana na execução — exige ação da pessoa, então
  // entra na faixa de atenção (mesma régua de awaiting_clarification).
  awaiting_interaction: "alta",
  ready: "media",
  running: "media",
  paused: "media",
  completed: "baixa",
  closed: "baixa",
  deployed: "baixa",
  blocked: "alta",
  motor_fix: "alta",
  failed: "alta",
  cancelled: "baixa",
  // Status legados (TASK_STATUSES_LEGACY)
  finalizada: "baixa",
  deployada: "baixa",
  aborted: "baixa",
}

/**
 * Deriva a prioridade de uma tarefa a partir do status.
 * Retorna 'baixa' como fallback para status desconhecido.
 */
export function deriveTaskPriority(status: string): Prioridade {
  return PRIORIDADE_POR_STATUS[status] ?? "baixa"
}

// ============================================================================
// TEMPO RELATIVO
// ============================================================================

/**
 * Formata uma data ISO como tempo relativo em português brasileiro.
 *
 * Retornos possíveis:
 * - "agora" (menos de 1 minuto)
 * - "há Xmin" (minutos)
 * - "há Xh" (horas)
 * - "há Xd" (dias)
 * - "—" (data inválida ou ausente)
 *
 * Usa Intl.RelativeTimeFormat para formatação consistente.
 */
export function formatTempoRelativo(
  data?: string | null,
  agora: Date = new Date()
): string {
  if (!data) return "—"

  const dataObj = new Date(data)
  if (isNaN(dataObj.getTime())) return "—"

  const diffMs = agora.getTime() - dataObj.getTime()
  const diffSec = Math.floor(diffMs / 1000)
  const diffMin = Math.floor(diffSec / 60)
  const diffHoras = Math.floor(diffMin / 60)
  const diffDias = Math.floor(diffHoras / 24)

  const rtf = new Intl.RelativeTimeFormat("pt-BR", { numeric: "always" })

  if (diffMin < 1) return "agora"
  if (diffMin < 60) return `há ${diffMin}min`
  if (diffHoras < 24) return `há ${diffHoras}h`
  if (diffDias < 30) return `há ${diffDias}d`

  // Para períodos maiores, usa formatação relativa genérica
  return rtf.format(-diffDias, "day").replace("dias", "d")
}

// ============================================================================
// AVATAR DO PROJETO
// ============================================================================

/**
 * Tokens de cor para avatares de projeto.
 * Usa as cores principais do tema MUI.
 */
const AVATAR_COLOR_TOKENS = [
  "#1976d2", // primary.main (azul)
  "#9c27b0", // secondary.main (roxo)
  "#0288d1", // info.main (ciano)
  "#2e7d32", // success.main (verde)
  "#ed6c02", // warning.main (laranja)
  "#d32f2f", // error.main (vermelho)
  "#455a64", // cinza escuro
  "#00796b", // teal
]

/**
 * Gera um avatar determinístico para um projeto.
 *
 * - letra: primeira letra maiúscula do nome, ou '#' se ausente
 * - cor: hash do projetoId sobre os tokens de cor (determinístico)
 */
export function projetoAvatar(
  projetoId: number,
  projetoNome?: string | null
): ProjetoAvatar {
  const letra = projetoNome && projetoNome.trim()
    ? projetoNome.trim()[0]!.toUpperCase()
    : "#"

  const index = Math.abs(projetoId) % AVATAR_COLOR_TOKENS.length
  const cor = AVATAR_COLOR_TOKENS[index]!

  return { letra, cor }
}

// ============================================================================
// MÉTRICAS DO MAPA
// ============================================================================

/**
 * Status que indicam tarefa em andamento (IA trabalhando).
 */
const STATUS_EM_ANDAMENTO = new Set(["analyzing", "running", "motor_fix"])

/**
 * Status que indicam tarefa concluída hoje.
 */
const STATUS_CONCLUIDOS = new Set(["completed", "closed", "finalizada", "deployed", "deployada"])

/**
 * Status que indicam tarefa bloqueada.
 */
const STATUS_BLOQUEADAS = new Set(["blocked", "failed"])

/**
 * Estações do fluxo principal e lateral (para contagem por estação).
 */
const ESTACOES = {
  draft: ["draft"],
  planned: ["planned"],
  analyzing: ["analyzing"],
  ready: ["ready"],
  running: ["running"],
  completed: ["completed", "finalizada"],
  closed: ["closed"],
  deployed: ["deployed", "deployada"],
  waiting: ["awaiting_clarification", "paused"],
  repair: ["motor_fix"],
  attention: ["blocked", "failed"],
  cancelled: ["cancelled", "aborted"],
} as const

/**
 * Determina o status efetivo de uma tarefa para fins de contagem por estação.
 * Tarefas com status 'paused' e sem subtarefas (subtaskCount === 0 ou undefined)
 * são tratadas como 'draft' (Rascunhos) em vez de 'waiting' (Aguardando).
 */
export function getEffectiveStatusForMetrics(task: TarefaParaMetricas): string {
  if (task.status === "paused" && (task.subtaskCount === 0 || task.subtaskCount === undefined)) {
    return "draft"
  }
  return task.status
}

/**
 * Verifica se uma data ISO é do dia atual no fuso horário configurado.
 * Usa comparação de data civil (YYYY-MM-DD) projetada no fuso, evitando
 * erros próximos à meia-noite e em transições de offset.
 */
function isHoje(
  data?: string | null,
  agora: Date = new Date(),
  timezone: string = DEFAULT_TIMEZONE,
): boolean {
  return isHojeNoFuso(data, timezone, agora)
}

/**
 * Formata duração em minutos como string legível.
 * Ex: 135 → "2h 15min"
 */
function formatDuracao(minutos: number): string {
  if (minutos < 1) return "<1min"
  const horas = Math.floor(minutos / 60)
  const mins = Math.floor(minutos % 60)
  if (horas === 0) return `${mins}min`
  if (mins === 0) return `${horas}h`
  return `${horas}h ${mins}min`
}

/**
 * Calcula métricas consolidadas para o Mapa Vivo da Operação.
 *
 * - total: total de tarefas
 * - emAndamento: tarefas em analyzing/running/motor_fix
 * - concluidasHoje: tarefas completed/closed/finalizada/deployed/deployada com updatedAt no dia
 * - bloqueadas: tarefas blocked/failed
 * - tempoMedioExecucao: média de updatedAt-createdAt das concluídas (formato "2h 15min" ou "—")
 * - porEstacao: contagem por id de estação
 */
export function calcularMetricas(
  tarefas: TarefaParaMetricas[],
  agora: Date = new Date(),
  timezone: string = DEFAULT_TIMEZONE,
): MetricasMapa {
  const total = tarefas.length
  const emAndamento = tarefas.filter((t) => STATUS_EM_ANDAMENTO.has(t.status)).length
  const concluidasHoje = tarefas.filter(
    (t) => STATUS_CONCLUIDOS.has(t.status) && isHoje(t.updatedAt, agora, timezone)
  ).length
  const bloqueadas = tarefas.filter((t) => STATUS_BLOQUEADAS.has(t.status)).length

  // Tempo médio de execução (concluídas com createdAt e updatedAt válidos)
  const concluidasComTempo = tarefas.filter(
    (t) =>
      STATUS_CONCLUIDOS.has(t.status) &&
      t.createdAt &&
      t.updatedAt &&
      !isNaN(new Date(t.createdAt).getTime()) &&
      !isNaN(new Date(t.updatedAt).getTime())
  )

  let tempoMedioExecucao = "—"
  if (concluidasComTempo.length > 0) {
    const totalMinutos = concluidasComTempo.reduce((acc, t) => {
      const created = new Date(t.createdAt!).getTime()
      const updated = new Date(t.updatedAt!).getTime()
      const diffMin = (updated - created) / 60000
      return acc + Math.max(0, diffMin)
    }, 0)
    const mediaMin = totalMinutos / concluidasComTempo.length
    tempoMedioExecucao = formatDuracao(mediaMin)
  }

  // Contagem por estação
  const porEstacao: Record<string, number> = {}
  for (const [estacao, statuses] of Object.entries(ESTACOES)) {
    porEstacao[estacao] = tarefas.filter((t) => (statuses as readonly string[]).includes(getEffectiveStatusForMetrics(t))).length
  }

  return {
    total,
    emAndamento,
    concluidasHoje,
    bloqueadas,
    tempoMedioExecucao,
    porEstacao,
  }
}

// ============================================================================
// VALIDAÇÃO DE COBERTURA
// ============================================================================

/**
 * Verifica se PRIORIDADE_POR_STATUS cobre todos os ALL_TASK_STATUSES.
 * Retorna array de status não cobertos (vazio se completo).
 */
export function validarCoberturaPrioridade(): string[] {
  return ALL_TASK_STATUSES.filter((status) => !(status in PRIORIDADE_POR_STATUS))
}

// ============================================================================
// ESTAÇÕES DE FUNCIONALIDADE (Tarefas concluídas aguardando deploy)
// ============================================================================

/**
 * Subconjunto estrutural de tarefa usado pela derivação de estações de
 * funcionalidade. `status` deve ser o status EFETIVO (já normalizado por
 * getEffectiveStatus). Compatível estruturalmente com FlowTask de
 * TaskFlowMap.tsx — nenhuma conversão necessária no chamador.
 */
export interface FlowTaskLike {
  id: number
  status: string
  funcionalidadeId?: number | null
  updatedAt?: string | null
}

/**
 * Resumo de funcionalidade necessário para a derivação (evita depender do
 * contrato completo de FuncionalidadesPanel).
 */
export interface TipoFuncionalidadeResumo {
  id: number
  nome: string
  status: string
}

/**
 * Estação dinâmica derivada para uma funcionalidade com tarefas concluídas
 * ainda não deployadas.
 */
export interface EstacaoFuncionalidade {
  /** Identificador estável: `func-<idFuncionalidade>`. */
  id: string
  /** Nome da funcionalidade (label do quadro). */
  label: string
  /** Status efetivos que alimentam esta estação. */
  statuses: string[]
  tone: "warning"
}

export interface ResultadoEstacoesFuncionalidades {
  estacoes: EstacaoFuncionalidade[]
  /** Mapeia id da tarefa elegível → id da estação (`func-<idFunc>`). */
  tarefaParaEstacao: Map<number, string>
}

/** Status efetivos considerados "quadro Concluídas" para a derivação (R1). */
const STATUS_CONCLUIDA_PARA_FUNCIONALIDADE = ["completed", "finalizada"] as const

/**
 * R1/R3: informa se a tarefa concluída deve ir para um quadro de
 * funcionalidade, isto é, se possui vínculo existente com funcionalidade
 * 'em_andamento'. Falha em qualquer condição (R3) ⇒ false ⇒ tarefa fica em
 * 'Concluídas'.
 */
export function funcionalidadeAguardandoDeploy(
  tarefaFunc: FlowTaskLike,
  funcs: Map<number, TipoFuncionalidadeResumo>,
): boolean {
  if (tarefaFunc.funcionalidadeId == null) return false
  const func = funcs.get(tarefaFunc.funcionalidadeId)
  if (!func) return false
  return func.status === "em_andamento"
}

/** Converte updatedAt para epoch; valores ausentes/inválidos viram -Infinity. */
function epochUpdatedAt(value?: string | null): number {
  if (!value) return -Infinity
  const ms = new Date(value).getTime()
  return Number.isNaN(ms) ? -Infinity : ms
}

/**
 * R1/R2/R5: deriva as estações dinâmicas de funcionalidade a partir das
 * tarefas e da lista de funcionalidades.
 *
 * - Considera APENAS tarefas de quadro Concluídas (status efetivo
 *   'completed' | 'finalizada') cuja funcionalidade existe e está
 *   'em_andamento' (R1).
 * - Cada funcionalidade com ao menos uma tarefa elegível gera exatamente uma
 *   estação `func-<idFuncionalidade>`; sem tarefas elegíveis não gera estação
 *   (R5).
 * - Estações ordenadas da mais recente para a mais antiga pelo MAIOR
 *   updatedAt entre as tarefas do grupo (R2); desempate por id crescente.
 * - Tarefas que não atendem R1 seguem ausentes de `tarefaParaEstacao` e, por
 *   R3, permanecem no quadro Concluídas (fallback documentado no topo).
 *
 * Função pura: sem fetch, sem React, sem estado externo.
 */
export function estacoesFuncionalidades(
  tarefas: FlowTaskLike[],
  funcionalidades: TipoFuncionalidadeResumo[],
): ResultadoEstacoesFuncionalidades {
  const funcs = new Map<number, TipoFuncionalidadeResumo>()
  for (const f of funcionalidades) funcs.set(f.id, f)

  // Agrupa tarefas elegíveis por funcionalidade (R1), preservando a ordem
  // original das tarefas dentro de cada grupo.
  const grupos = new Map<number, FlowTaskLike[]>()
  for (const tarefa of tarefas) {
    if (!STATUS_CONCLUIDA_PARA_FUNCIONALIDADE.includes(tarefa.status as (typeof STATUS_CONCLUIDA_PARA_FUNCIONALIDADE)[number])) {
      continue
    }
    if (!funcionalidadeAguardandoDeploy(tarefa, funcs)) continue
    if (tarefa.funcionalidadeId == null) continue
    const grupo = grupos.get(tarefa.funcionalidadeId)
    if (grupo) grupo.push(tarefa)
    else grupos.set(tarefa.funcionalidadeId, [tarefa])
  }

  const tarefaParaEstacao = new Map<number, string>()
  const estacoesComData: Array<{ estacao: EstacaoFuncionalidade; maiorUpdatedAt: number }> = []
  for (const [idFunc, tarefasGrupo] of grupos) {
    const func = funcs.get(idFunc)!
    const estacaoId = `func-${idFunc}`
    for (const tarefa of tarefasGrupo) tarefaParaEstacao.set(tarefa.id, estacaoId)
    let maiorUpdatedAt = -Infinity
    for (const tarefa of tarefasGrupo) {
      const ms = epochUpdatedAt(tarefa.updatedAt)
      if (ms > maiorUpdatedAt) maiorUpdatedAt = ms
    }
    estacoesComData.push({
      estacao: {
        id: estacaoId,
        label: func.nome,
        statuses: [...STATUS_CONCLUIDA_PARA_FUNCIONALIDADE],
        tone: "warning",
      },
      maiorUpdatedAt,
    })
  }

  // R2: mais recente primeiro; desempate por id da funcionalidade (crescente).
  estacoesComData.sort((a, b) => {
    if (b.maiorUpdatedAt !== a.maiorUpdatedAt) return b.maiorUpdatedAt - a.maiorUpdatedAt
    return Number(a.estacao.id.slice("func-".length)) - Number(b.estacao.id.slice("func-".length))
  })

  return { estacoes: estacoesComData.map((e) => e.estacao), tarefaParaEstacao }
}
