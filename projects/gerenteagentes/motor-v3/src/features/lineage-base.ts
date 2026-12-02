/**
 * GF6 (§3, §9) — decisão pura da base de linhagem da tarefa.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §3 (hierarquia de branches: a feat se insere ENTRE a base e a tarefa) e §9 GF6.
 *
 * Regra central: quando a tarefa pertence a uma funcionalidade, a base de
 * partida e sincronização da integration branch da tarefa passa a ser
 * `feat/<slug>` (herdando o código das tarefas irmãs já integradas na feat).
 * Sem vínculo, este módulo retorna `null` e o chamador mantém o fluxo atual
 * (branch da tarefa criada/sincronizada a partir da base) byte a byte
 * inalterado.
 *
 * Módulo deliberadamente puro: sem `node:fs`, sem `node:child_process`, sem
 * pool de banco — espelha `promotion-target.ts` (GF5). A validação de slug é a
 * mesma whitelist do `ensureFeatureBranch` (GF4) extraída para
 * `feature-slug.js`: slug não validado nunca vira ref. O `baseBranch` é
 * preservado no retorno sem reescrita (quem o usa como ref git valida no
 * ponto de uso, como já faz `ensureFeatureBranch`).
 */
import { normalizeFeatureSlug } from './feature-slug.js'

export interface ResolveTaskLineageBaseInput {
  /** Vínculo da tarefa com a funcionalidade (`tarefas.funcionalidade_id`; NULL/branco = fluxo atual). */
  funcionalidadeId?: number | string | null
  /** Slug da funcionalidade (ref de linhagem `feat/<slug>`); validado pela whitelist da GF4. */
  funcionalidadeSlug?: string | null
  /** Branch base da tarefa (preservada no retorno; sem vínculo, é ela que segue valendo). */
  baseBranch?: string | null
}

export interface TaskLineageBase {
  /** Ref de linhagem da tarefa: `feat/<slug>` (slug já validado). */
  lineageBranch: string
  /** Base original da tarefa, preservada exatamente como recebida (auditoria/fallback explícito do chamador). */
  baseBranch: string | null
  /** Vínculo que motivou a escolha (repasse ao chamador para auditoria). */
  funcionalidadeId: number | string
}

/**
 * Decide a base de linhagem da tarefa:
 * - sem vínculo (`funcionalidadeId` ausente/vazio) → `null`: o chamador mantém
 *   o fluxo atual a partir da base, sem validar mais nada — caminho intocado;
 * - com vínculo → `{ lineageBranch: 'feat/<slug>', baseBranch, funcionalidadeId }`
 *   com slug validado pela whitelist da GF4/GF5; slug ausente/inválido lança
 *   `slug_invalido` (falha explícita antes de qualquer git, nunca fallback
 *   silencioso para a base).
 */
export function resolveTaskLineageBase(input: ResolveTaskLineageBaseInput): TaskLineageBase | null {
  const rawId = input.funcionalidadeId
  const hasLink = rawId !== null && rawId !== undefined && String(rawId).trim() !== ''
  if (!hasLink) return null

  const feature = normalizeFeatureSlug(input.funcionalidadeSlug, 'funcionalidade_slug')
  return {
    lineageBranch: `feat/${feature}`,
    baseBranch: input.baseBranch ?? null,
    funcionalidadeId: rawId as number | string,
  }
}
