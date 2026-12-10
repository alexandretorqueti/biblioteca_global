/**
 * Regra canônica de montagem das opções do campo "Depende das tarefas"
 * (task-p2-1265 / subtarefa 1).
 *
 * Centraliza em um único módulo o filtro/ordenação/código usados por todos os
 * fluxos do Motor (tela Projetos→Tarefas e Mapa de Agentes), consumindo o
 * payload do GET `/gerenteagentes/tarefas-com-status`
 * (`api/gerenteagentes.service.ts → listarTarefasComStatusCalculado`), que já
 * devolve `externalId`/`status`/`createdAt` em camelCase.
 *
 * Regras:
 * 1. excluir a própria tarefa editada (`selfId`);
 * 2. excluir tarefas em status final — fonte única `TASK_STATUS_FINAIS` de
 *    `task-statuses.ts` (proibido duplicar a lista aqui); tarefas já salvas no
 *    vínculo (`salvosIds`) são preservadas mesmo em status final (regra
 *    confirmada pelo Alexandre em 2026-12-10, para não perder histórico);
 * 3. ordenar da mais nova para a mais antiga por `createdAt` (fallback
 *    `updatedAt`; empate/ausência → `id` decrescente);
 * 4. cada item recebe `codigo` = `externalId` não vazio, senão `#${id}`
 *    (convenção de FuncionalidadesPanel.tsx, task-p2-1229) e `display`
 *    = `${codigo} — ${titulo}` para uso como displayField no multipleChoice.
 */
import { TASK_STATUS_FINAIS } from "./task-statuses"

/** Linha do payload de tarefas (subconjunto relevante para o campo). */
export interface TarefaDependenciaRow {
  id: number
  titulo: string
  status?: string | null
  projetoId?: number | null
  externalId?: string | null
  createdAt?: string | number | Date | null
  updatedAt?: string | number | Date | null
}

/** Opção pronta para o multipleChoice do campo de dependências. */
export interface TarefaDependenciaOpcao {
  id: number
  titulo: string
  status?: string | null
  projetoId?: number | null
  externalId?: string | null
  createdAt?: string | number | Date | null
  updatedAt?: string | number | Date | null
  /** `externalId` quando não vazio; senão `#${id}` (convenção task-p2-1229). */
  codigo: string
  /** `${codigo} — ${titulo}` — displayField da opção. */
  display: string
}

export interface MontarOpcoesDependenciaOps {
  /** id da tarefa em edição — excluída das opções. */
  selfId?: number | null
  /** ids já salvos no vínculo — preservados mesmo em status final. */
  salvosIds?: Iterable<number | string | null | undefined>
}

/** Converte valores de data do payload (Date/ISO/epoch) em epoch ms; NaN se ausente/inválido. */
function epochMs(valor: string | number | Date | null | undefined): number {
  if (valor == null || valor === "") return Number.NaN
  if (valor instanceof Date) return valor.getTime()
  if (typeof valor === "number") return Number.isFinite(valor) ? valor : Number.NaN
  const parsed = Date.parse(valor)
  return Number.isNaN(parsed) ? Number.NaN : parsed
}

/** Timestamp efetivo de ordenação: createdAt → fallback updatedAt → NaN. */
function timestampDeOrdemacao(row: TarefaDependenciaRow): number {
  const criado = epochMs(row.createdAt)
  return Number.isNaN(criado) ? epochMs(row.updatedAt) : criado
}

/** Código da tarefa: externalId não vazio, senão `#<id>` (convenção task-p2-1229). */
export function codigoDaTarefa(id: number, externalId?: string | null): string {
  const externo = typeof externalId === "string" ? externalId.trim() : ""
  return externo !== "" ? externo : `#${id}`
}

/**
 * Monta as opções do campo "Depende das tarefas" a partir do payload de
 * tarefas com status calculado. Ver comentário do arquivo para as regras.
 */
export function montarOpcoesDependencia(
  rows: readonly TarefaDependenciaRow[],
  ops: MontarOpcoesDependenciaOps = {},
): TarefaDependenciaOpcao[] {
  const selfId = ops.selfId == null ? null : Number(ops.selfId)
  const salvos = new Set<number>()
  if (ops.salvosIds) {
    for (const raw of ops.salvosIds) {
      if (raw == null || raw === "") continue
      const n = Number(raw)
      if (Number.isFinite(n)) salvos.add(n)
    }
  }

  const filtradas = rows.filter((row) => {
    const id = Number(row.id)
    if (selfId != null && id === selfId) return false
    // Status final → fora das opções, exceto se já salvo no vínculo.
    if (row.status != null && TASK_STATUS_FINAIS.has(String(row.status)) && !salvos.has(id)) {
      return false
    }
    return true
  })

  const ordenadas = [...filtradas].sort((a, b) => {
    // Ausência de data conta como o mais antigo (-Inf) → vai para o fim da
    // lista; empate exato → desempate determinístico por id decrescente.
    const ta = Number.isNaN(timestampDeOrdemacao(a)) ? Number.NEGATIVE_INFINITY : timestampDeOrdemacao(a)
    const tb = Number.isNaN(timestampDeOrdemacao(b)) ? Number.NEGATIVE_INFINITY : timestampDeOrdemacao(b)
    if (ta !== tb) return tb - ta // mais nova primeiro
    return Number(b.id) - Number(a.id)
  })

  return ordenadas.map((row) => {
    const id = Number(row.id)
    const codigo = codigoDaTarefa(id, row.externalId)
    const titulo = row.titulo ?? `Tarefa ${id}`
    return { ...row, id, codigo, display: `${codigo} — ${titulo}` }
  })
}
