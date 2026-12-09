// @vitest-environment node
/**
 * Deploy do bloco em loop (tarefa fix-deploy-batch-zombie-drain-1, subtarefa 2)
 * — suíte da função pura `buildBlockMergeConflictDiagnostico`.
 *
 * Aceite coberto:
 * 1. O diagnóstico carrega a EVIDÊNCIA COMPLETA do conflito: branch
 *    `feat/<slug>`, sha da feat, branch/sha da base e a lista de arquivos em
 *    conflito — é esse texto que vira `bloqueios.block_excerpt`,
 *    `deploy_requests.last_error`, a descrição da tarefa `deployfix-<batchId>`
 *    e o alerta de chat (`markerAlertaFalhaDeployBloco`);
 * 2. A primeira linha preserva o formato canônico antigo (o classificador
 *    GF12 continua mapeando para `codigo`/`feature_deploy_failed_code`, os
 *    slices de 500 caracteres de bloqueio/alerta carregam os SHAs, e os testes
 *    que casam `/block_batch_merge_conflict/` continuam valendo);
 * 3. O bloqueio traz o próximo passo EXPLÍCITO (reproduzir, resolver
 *    preservando linhas semânticas de todos os membros, republicar a feat,
 *    re-autorização humana) — sem auto-merge fora da regra determinística;
 * 4. Entradas faltantes → 'indeterminado' (nunca lança, nunca some linha);
 * 5. Determinismo: mesma entrada → mesma saída; lista longa é limitada com
 *    contador de excedente.
 */
import { describe, expect, it } from 'vitest'
import {
  buildBlockMergeConflictDiagnostico,
  classificarFalhaDeployBloco,
} from '../src/deploy/block-failure.js'

const FEAT_SHA = '03dbe7c1a0739c9bc5ba503add0458d090e114e2'
const BASE_SHA = '3565228fabcd4442f6497f2e1f5d8a4bb3f4f521'

const INPUT = {
  batchId: 'deploy-c0f51cd8',
  branchRef: 'feat/vitrine-ia-checkout-e-provisionamento',
  featSha: FEAT_SHA,
  baseBranch: 'base-desenvolvimento',
  baseSha: BASE_SHA,
  conflictFiles: ['docker-compose.yml', 'compose.biblioteca.yaml'],
}

describe('buildBlockMergeConflictDiagnostico — orientação de resolução do conflito do bloco', () => {
  it('contém branch, feat_sha, base_sha e a lista de arquivos em conflito', () => {
    const texto = buildBlockMergeConflictDiagnostico(INPUT)
    expect(texto).toContain('block_batch_merge_conflict')
    expect(texto).toContain(`branch=${INPUT.branchRef}`)
    expect(texto).toContain(`feat_sha=${FEAT_SHA}`)
    expect(texto).toContain(`base=${INPUT.baseBranch}`)
    expect(texto).toContain(`base_sha=${BASE_SHA}`)
    expect(texto).toContain('arquivos_em_conflito: docker-compose.yml, compose.biblioteca.yaml')
  })

  it('primeira linha preserva o formato canônico (10 arquivos no máximo, contagem e refs)', () => {
    const texto = buildBlockMergeConflictDiagnostico(INPUT)
    const primeiraLinha = texto.split('\n')[0]!
    expect(primeiraLinha).toBe(
      'block_batch_merge_conflict: merge --no-ff feat/vitrine-ia-checkout-e-provisionamento → base-desenvolvimento conflita em 2 arquivo(s): docker-compose.yml, compose.biblioteca.yaml',
    )
  })

  it('shas cabem no slice de 500 caracteres usado por bloqueio/alerta', () => {
    const texto = buildBlockMergeConflictDiagnostico(INPUT)
    const recorte = texto.slice(0, 500)
    expect(recorte).toContain(`feat_sha=${FEAT_SHA}`)
    expect(recorte).toContain(`base_sha=${BASE_SHA}`)
    expect(recorte).toContain('docker-compose.yml')
  })

  it('traz o próximo passo explícito de resolução humana/DEV (sem auto-merge fora da regra)', () => {
    const texto = buildBlockMergeConflictDiagnostico(INPUT)
    expect(texto).toContain('resolucao:')
    expect(texto).toContain('nenhuma auto-resolução foi aplicada')
    expect(texto).toContain(`git merge --no-ff ${FEAT_SHA}`)
    expect(texto).toContain(`sobre ${BASE_SHA}`)
    expect(texto).toContain('preservando as linhas semânticas de TODOS os membros do bloco')
    expect(texto).toContain(`commitar a resolução em ${INPUT.branchRef}`)
    expect(texto).toContain('re-autorizar o deploy do bloco com decisão humana')
  })

  it('o diagnóstico completo segue classificável como CÓDIGO (paridade GF12 §8.2)', () => {
    const texto = buildBlockMergeConflictDiagnostico(INPUT)
    expect(classificarFalhaDeployBloco(texto)).toEqual({
      classe: 'codigo',
      blockReason: 'feature_deploy_failed_code',
    })
  })

  it('entradas faltantes → "indeterminado" nos campos, sem exceção', () => {
    const texto = buildBlockMergeConflictDiagnostico({
      batchId: 'b1', branchRef: '', featSha: '', baseBranch: '', baseSha: '', conflictFiles: [],
    })
    expect(texto).toContain('feat_sha=indeterminado')
    expect(texto).toContain('base_sha=indeterminado')
    expect(texto).toContain('branch=feat/indeterminada')
    expect(texto).toContain('conflita em 0 arquivo(s): indeterminado')
    expect(texto).toContain('arquivos_em_conflito: indeterminado')
  })

  it('lista longa: 30 arquivos na linha máquinas + contador de excedente; 10 na primeira linha', () => {
    const files = Array.from({ length: 45 }, (_, i) => `arquivo-${i}.yml`)
    const texto = buildBlockMergeConflictDiagnostico({ ...INPUT, conflictFiles: files })
    const linhaLista = texto.split('\n').find(line => line.startsWith('arquivos_em_conflito:'))!
    expect(linhaLista).toContain('arquivo-29.yml')
    expect(linhaLista).not.toContain('arquivo-30.yml')
    expect(linhaLista).toContain('(+15 outros)')
    const primeiraLinha = texto.split('\n')[0]!
    expect(primeiraLinha).toContain('conflita em 45 arquivo(s)')
    expect(primeiraLinha).toContain('arquivo-9.yml')
    expect(primeiraLinha).not.toContain('arquivo-10.yml')
  })

  it('determinístico: mesma entrada → mesma saída (função pura, sem I/O)', () => {
    expect(buildBlockMergeConflictDiagnostico(INPUT)).toBe(buildBlockMergeConflictDiagnostico(INPUT))
  })
})
