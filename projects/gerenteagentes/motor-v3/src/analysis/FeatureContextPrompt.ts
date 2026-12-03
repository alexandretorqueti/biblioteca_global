/**
 * GF16 — bloco de contexto da funcionalidade para o prompt do analista, camada pura.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §6 (Analista) e §9 GF16.
 *
 * `buildFeatureContextBlock(feature, irmas)` monta a string do bloco
 * `## CONTEXTO DA FUNCIONALIDADE` com três elementos:
 * 1. nome/slug/descrição do bloco (descrição nula omite a seção, sem texto pendurado);
 * 2. lista de tarefas irmãs com status (sem filtragem interna — quem quer omitir
 *    a própria tarefa passa a lista já sem ela; `currentTaskExternalId` apenas
 *    marca qual entrada é a tarefa em análise);
 * 3. estado da feat: branch `feat/<slug>`, `syncState` e `lastSyncedBaseSha`
 *    (ou `desconhecido` quando nulo).
 *
 * Sem I/O: sem pool, sem fs, sem Console. Retorna `null` quando a função está
 * ausente (feature `null`/`undefined`), de modo que a integração no
 * AnalysisEngine não adicione string vazia com headers soltos ao prompt.
 */

/** Subconjunto da entidade `funcionalidades` visível no prompt (GF16). */
export interface FeaturePromptContext {
  nome: string
  slug: string
  descricao: string | null
  /** `em_andamento` | `concluida` (D12) */
  status: string
  /** `ok` | `conflict` (D12) */
  syncState: string
  /** SHA do último commit da base integrado na feat; `null` = desconhecido */
  lastSyncedBaseSha: string | null
  /** Branch-base do projeto (ex.: `base-desenvolvimento`) */
  baseBranch: string
}

/** Irmã de mesmo bloco (`tarefas` vinculadas à mesma funcionalidade). */
export interface FeatureSiblingTask {
  externalId: string
  titulo: string
  status: string
}

/** Opções de montagem do bloco (marcação da tarefa em análise). */
export interface FeatureContextBlockOptions {
  /**
   * `externalId` da tarefa cuja análise está sendo feita. Quando informado e
   * presente em `irmas`, a entrada é marcada como a própria tarefa em análise.
   * Não filtra a lista: o valor apenas anima a linha correspondente.
   */
  currentTaskExternalId?: string | null
}

/**
 * Monta o bloco `## CONTEXTO DA FUNCIONALIDADE` para o prompt do analista.
 *
 * @param feature funcionalidade vinculada à tarefa, ou `null`/`undefined` quando
 * a tarefa não pertence a um bloco (fluxo atual) — nesse caso retorna `null`.
 * @param irmas tarefas irmãs do bloco (a lista é usada como entregue, sem
 * filtragem interna).
 * @param options marcação opcional da própria tarefa em análise.
 * @returns string do bloco, ou `null` quando `feature` está ausente.
 */
export function buildFeatureContextBlock(
  feature: FeaturePromptContext | null | undefined,
  irmas: readonly FeatureSiblingTask[],
  options: FeatureContextBlockOptions = {},
): string | null {
  if (feature == null) return null

  const lines: string[] = ['## CONTEXTO DA FUNCIONALIDADE', '']
  lines.push(`**Funcionalidade:** ${feature.nome} (slug: \`${feature.slug}\`) — status: ${feature.status}`)
  lines.push(`**Branch do bloco:** \`feat/${feature.slug}\` (base: \`${feature.baseBranch}\`)`)

  if (feature.descricao != null && feature.descricao.trim() !== '') {
    lines.push('', '**Descrição do bloco:**', feature.descricao.trim())
  }

  lines.push('', '**Tarefas do bloco (irmãs):**')
  if (irmas.length === 0) {
    lines.push('- Nenhuma outra tarefa registrada no bloco.')
  } else {
    const current = options.currentTaskExternalId ?? null
    for (const irma of irmas) {
      const marker = current !== null && irma.externalId === current ? ' *(própria tarefa em análise)*' : ''
      lines.push(`- \`${irma.externalId}\` — ${irma.titulo} — status: ${irma.status}${marker}`)
    }
  }

  const sha = feature.lastSyncedBaseSha == null ? 'desconhecido' : feature.lastSyncedBaseSha
  lines.push(
    '',
    `**Estado da sincronização da feat:** sync_state: ${feature.syncState} · último commit da base integrado (last_synced_base_sha): ${sha}`,
  )

  return lines.join('\n')
}
