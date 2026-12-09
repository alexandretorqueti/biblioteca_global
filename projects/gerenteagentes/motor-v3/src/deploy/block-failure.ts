/**
 * GF12 (§8.2, §9) — decisão pura da classificação da falha DEFINITIVA do deploy
 * do bloco: código × infraestrutura.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §8.2 item 3 ("Classificação determinística da causa"):
 * - **código** (gate do bloco vermelho, build quebra) → revoga `deploy_autorizado`
 *   + cria tarefa de correção na funcionalidade com o diagnóstico no briefing
 *   (`feature_deploy_failed_code`);
 * - **infraestrutura** (host, script, timeout) → alerta + bloqueio direto para
 *   decisão humana, SEM tarefa automática de código
 *   (`feature_deploy_failed_infra`).
 *
 * A tabela abaixo foi derivada DO texto canônico de diagnóstico que os 4 pontos
 * de falha já produzem (verificados em `DeployConsumer`/`DeployRepository`):
 * 1. dispatch/compose (`composeBlockBatch`): `block_batch_merge_conflict: ...`,
 *    `block_batch_missing_commit: ...`, `Command failed: npm ci ...`;
 * 2. gate (`handleComposedGateFailure`): `Gate pre_deploy do commit composto
 *    falhou (exit=... | cauda do stdout/stderr)`;
 * 3. reconcile: `script blue-green retornou <status>`, `status remoto inválido:
 *    <status>`, `processo remoto não produziu resultado dentro do timeout`;
 * 4. receiveResult: `script blue-green informou falha`.
 *
 * Precedência determinística: marcadores de CÓDIGO vencem os de
 * INFRAESTRUTURA — §8.2 define "build quebra" como código mesmo quando a
 * evidência chega dentro do diagnóstico do canal remoto (ex.: `script
 * blue-green retornou 1; ... build failed ...`). Sem correspondência →
 * **infraestrutura** (default conservador: decisão humana, nunca tarefa
 * automática sobre diagnóstico incerto).
 *
 * A classe "código" mantém paridade com `isPromotionFailure` (DeployConsumer
 * ~1288, regex `/promotion|conflict|dirty|not clean|diverg|merge/i`): falha de
 * promoção/merge é problema de código, não de host.
 *
 * Módulo deliberadamente puro: sem `node:fs`, sem `node:child_process`, sem
 * pool de banco, sem relógio — espelha `features/lineage-base.ts` (GF6).
 */

/** Classe da causa definitiva (§8.2 item 3). */
export type ClasseFalhaDeployBloco = 'codigo' | 'infraestrutura'

/** `blockReason` canônica gravada no bloqueio/disparo do evento (§8.3). */
export type BlockReasonFalhaDeployBloco = 'feature_deploy_failed_code' | 'feature_deploy_failed_infra'

export interface ClassificacaoFalhaDeployBloco {
  /** Classe da causa (código × infraestrutura). */
  classe: ClasseFalhaDeployBloco
  /** Razão canônica correspondente (§8.3): `feature_deploy_failed_code` | `feature_deploy_failed_infra`. */
  blockReason: BlockReasonFalhaDeployBloco
}

/**
 * Marcadores de CÓDIGO, na ordem canônica do escopo GF12. Cada entrada é
 * `[id, regex]` — o id aparece no diagnóstico interno e nos testes para
 * rastrear qual linha da tabela decidiu a classe.
 */
export const MARCADORES_CODIGO_FALHA_BLOCO: ReadonlyArray<readonly [string, RegExp]> = Object.freeze([
  ['gate_pre_deploy_composto', /Gate pre_deploy do commit composto/i],
  ['block_batch_merge_conflict', /block_batch_merge_conflict/i],
  ['block_batch_missing_commit', /block_batch_missing_commit/i],
  ['npm_ci', /npm ci/i],
  ['build', /build/i],
  ['tsc_vitest_jest', /tsc|vitest|jest/i],
  // Paridade com isPromotionFailure (DeployConsumer): promoção/merge quebrado é código.
  ['promocao_merge', /promotion|conflict|dirty|not clean|diverg|merge/i],
] as const)

/** Marcadores de INFRAESTRUTURA (canal de transporte/host), mesma estrutura. */
export const MARCADORES_INFRAESTRUTURA_FALHA_BLOCO: ReadonlyArray<readonly [string, RegExp]> = Object.freeze([
  ['script_blue_green', /script blue-green/i],
  ['remoto_invalido', /remoto inválido/i],
  ['timeout_processo_remoto', /processo remoto não produziu resultado dentro do timeout/i],
  ['transporte_host', /ECONNREFUSED|ECONNRESET|EHOSTDOWN|ETIMEDOUT|ENOTFOUND|ENOENT|ssh|docker|spawn/i],
] as const)

/** Nome exato da função/export esperado pela integração (GF12 subtarefas seguintes). */
const BLOCK_REASON_POR_CLASSE: Readonly<Record<ClasseFalhaDeployBloco, BlockReasonFalhaDeployBloco>> = Object.freeze({
  codigo: 'feature_deploy_failed_code',
  infraestrutura: 'feature_deploy_failed_infra',
})

/**
 * Classifica a causa da falha definitiva do deploy do bloco a partir do texto
 * de diagnóstico (`reason` do `completeBatch`). 100% pura: mesma entrada →
 * mesma saída, sem I/O.
 *
 * Ordem: código primeiro (evidência de gate/build/merge vence), infraestrutura
 * em seguida, `infraestrutura` como default conservador (razão vazia,
 * ilegível ou não catalogada → decisão humana, sem tarefa automática).
 */
export function classificarFalhaDeployBloco(razao: string): ClassificacaoFalhaDeployBloco {
  const texto = typeof razao === 'string' ? razao : String(razao ?? '')
  if (MARCADORES_CODIGO_FALHA_BLOCO.some(([, re]) => re.test(texto))) {
    return { classe: 'codigo', blockReason: BLOCK_REASON_POR_CLASSE.codigo }
  }
  if (MARCADORES_INFRAESTRUTURA_FALHA_BLOCO.some(([, re]) => re.test(texto))) {
    return { classe: 'infraestrutura', blockReason: BLOCK_REASON_POR_CLASSE.infraestrutura }
  }
  // Default conservador: diagnóstico incerto nunca gera tarefa automática de código.
  return { classe: 'infraestrutura', blockReason: BLOCK_REASON_POR_CLASSE.infraestrutura }
}

/**
 * Marcador canônico do alerta de chat (§8.2 item 3 / reação `chat_notify` §8.3):
 * `[motor-v3:feature-deploy-failed:<funcionalidadeId>:<batchId>]`.
 * Puro — a deduplicação/identidade de mensagem fica com o consumidor do alerta.
 */
export function markerAlertaFalhaDeployBloco(funcionalidadeId: number | string, batchId: number | string): string {
  return `[motor-v3:feature-deploy-failed:${funcionalidadeId}:${batchId}]`
}

/**
 * `external_id` canônico da tarefa de correção criada na funcionalidade quando
 * a classe é `codigo` (§8.2 item 3; caminho `feature_create_fix_task`):
 * `deployfix-<batchId>` — estável por batch, idempotente para reuso posterior.
 */
export function externalIdTarefaCorrecaoDeploy(batchId: number | string): string {
  return `deployfix-${batchId}`
}

/** Entrada do diagnóstico de conflito de merge do compose do bloco. */
export interface BlockMergeConflictDiagnosticoInput {
  batchId: string | number
  /** Ref completa do membro-fonte do bloco (`feat/<slug>`). */
  branchRef: string
  /** SHA da feat usado no merge (origin quando resolve; senão ref local). */
  featSha: string
  /** Branch base do lote (ex.: `base-desenvolvimento`). */
  baseBranch: string
  /** SHA da base APÓS sincronização com origin (ponto exato do merge). */
  baseSha: string
  /** Arquivos em conflito reportados por `git diff --diff-filter=U`. */
  conflictFiles: string[]
}

/**
 * Diagnóstico canônico do conflito de merge `feat/<slug> → base` no compose do
 * bloco (loop do batch c0f51cd8, 2026-12-09). 100% puro: mesma entrada → mesma
 * saída, sem I/O.
 *
 * A primeira linha preserva o formato antigo (marcador `block_batch_merge_conflict`
 * + branch + base + contagem + até 10 arquivos) para compatibilidade com o
 * classificador (`MARCADORES_CODIGO_FALHA_BLOCO`), com o corte de 500 bytes do
 * bloqueio/alerta e com os testes existentes. As linhas seguintes carregam a
 * EVIDÊNCIA COMPLETA exigida pela tarefa de correção — `feat_sha`, `base_sha`,
 * `branch`, `arquivos_em_conflito` e o próximo passo determinístico — porque o
 * `reason` do `completeBatch` é reaproveitado integralmente em
 * `bloqueios.block_excerpt`, `deploy_requests.last_error`, na descrição da
 * tarefa `deployfix-<batchId>` e no alerta de chat (`markerAlertaFalhaDeployBloco`).
 *
 * Não há auto-merge aqui: a resolução determinística (hotspots puramente
 * aditivos, regra testada de `AdditiveHotspotMerge`) acontece ANTES deste
 * diagnóstico, no `composeBlockBatch`; chegar aqui significa que nenhum
 * padrão determinístico cobriu o conflito — o caminho canônico é o bloqueio
 * explícito com instruções (proibido fundir às cegas e descartar linhas
 * semânticas de outro membro do bloco).
 */
export function buildBlockMergeConflictDiagnostico(input: BlockMergeConflictDiagnosticoInput): string {
  const files = (Array.isArray(input.conflictFiles) ? input.conflictFiles : [])
    .map(file => String(file).trim()).filter(Boolean)
  const featSha = String(input.featSha ?? '').trim() || 'indeterminado'
  const baseSha = String(input.baseSha ?? '').trim() || 'indeterminado'
  const branchRef = String(input.branchRef ?? '').trim() || 'feat/indeterminada'
  const baseBranch = String(input.baseBranch ?? '').trim() || 'base-indeterminada'
  const fullList = `${files.slice(0, 30).join(', ')}${files.length > 30 ? ` (+${files.length - 30} outros)` : ''}` || 'indeterminado'
  return [
    `block_batch_merge_conflict: merge --no-ff ${branchRef} → ${baseBranch} conflita em ${files.length} arquivo(s): ${files.slice(0, 10).join(', ') || 'indeterminado'}`,
    `merge_conflito: branch=${branchRef} feat_sha=${featSha} base=${baseBranch} base_sha=${baseSha}`,
    `arquivos_em_conflito: ${fullList}`,
    `resolucao: nenhuma auto-resolução foi aplicada (o motor só funde hotspots puramente aditivos — gate deterministic_hotspot_merge + lista deploy_additive_hotspots). Próximo passo: (1) reproduzir localmente com \`git merge --no-ff ${featSha}\` sobre ${baseSha}; (2) resolver os arquivos listados preservando as linhas semânticas de TODOS os membros do bloco; (3) commitar a resolução em ${branchRef} e republicar a branch; (4) re-autorizar o deploy do bloco com decisão humana (§8.2.5).`,
  ].join('\n')
}
