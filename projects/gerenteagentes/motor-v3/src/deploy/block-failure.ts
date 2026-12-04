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
