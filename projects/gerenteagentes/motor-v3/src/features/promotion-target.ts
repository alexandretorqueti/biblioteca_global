/**
 * GF5 (§3, §9) — decisão pura do alvo do `promoteTaskBranch`.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §3 (hierarquia de branches) e §9 GF5.
 *
 * Regra central: quando a tarefa tem vínculo com uma funcionalidade, o merge
 * (no-ff) vai para `feat/<slug>` sob lock de integração ESCOPADO por
 * funcionalidade (`project:<project_slug>:integration:<slug>`). Sem vínculo,
 * este módulo retorna `null` e o chamador mantém o fluxo atual (merge na
 * base) byte a byte inalterado.
 *
 * Módulo deliberadamente puro: sem `node:fs`, sem `node:child_process`, sem
 * pool de banco. A validação de slug é a mesma whitelist do `ensureFeatureBranch`
 * da GF4 (extraída para `feature-slug.js`) — slug não validado nunca vira ref
 * nem componente de chave de lease.
 */
import { normalizeFeatureSlug } from './feature-slug.js'

export interface ResolvePromotionTargetInput {
  /** Vínculo da tarefa com a funcionalidade (`tarefas.funcionalidade_id`; NULL = fluxo atual). */
  funcionalidadeId?: number | string | null
  /** Slug do projeto (componente da chave de lease; ex.: `biblioteca-global`). */
  projectSlug?: string | null
  /** Slug da funcionalidade (ref `feat/<slug>` e sufixo da chave de lease). */
  funcionalidadeSlug?: string | null
}

export interface PromotionTarget {
  /** Ref de destino do merge no-ff: `feat/<slug>` (slug já validado). */
  targetBranch: string
  /** Chave de lease de integração escopada: `project:<project_slug>:integration:<slug>`. */
  leaseKey: string
  /** Vínculo que motivou a escolha (repasse ao chamador para auditoria). */
  funcionalidadeId: number | string
}

/**
 * Monta a chave de lease de integração da funcionalidade, com a MESMA
 * sanitização/validação de slug do `ensureFeatureBranch` (GF4). Rejeita
 * `projectSlug` ou `funcionalidadeSlug` inválidos antes de produzir qualquer
 * string — nenhum slug não validado entra na chave.
 */
export function featureIntegrationResourceKey(input: {
  projectSlug?: string | null
  funcionalidadeSlug?: string | null
}): string {
  const project = normalizeFeatureSlug(input.projectSlug, 'project_slug')
  const feature = normalizeFeatureSlug(input.funcionalidadeSlug, 'funcionalidade_slug')
  return `project:${project}:integration:${feature}`
}

/**
 * Decide o alvo do promote:
 * - sem vínculo (`funcionalidadeId` ausente/vazio) → `null`: o chamador mantém
 *   o fluxo atual (merge na base), sem validar demais nada — caminho intocado;
 * - com vínculo → `{ targetBranch: 'feat/<slug>', leaseKey, funcionalidadeId }`
 *   com slugs validados pela whitelist da GF4; slug ausente/inválido lança
 *   `slug_invalido` (falha explícita antes de qualquer git, nunca fallback
 *   silencioso para a base).
 */
export function resolvePromotionTarget(input: ResolvePromotionTargetInput): PromotionTarget | null {
  const rawId = input.funcionalidadeId
  const hasLink = rawId !== null && rawId !== undefined && String(rawId).trim() !== ''
  if (!hasLink) return null

  const feature = normalizeFeatureSlug(input.funcionalidadeSlug, 'funcionalidade_slug')
  return {
    targetBranch: `feat/${feature}`,
    leaseKey: featureIntegrationResourceKey({ projectSlug: input.projectSlug, funcionalidadeSlug: feature }),
    funcionalidadeId: rawId as number | string,
  }
}
