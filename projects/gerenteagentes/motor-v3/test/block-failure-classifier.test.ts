// @vitest-environment node
/**
 * GF12 (task-p2-1171, subtarefa 2) — suíte da função pura
 * `classificarFalhaDeployBloco` (§8.2 item 3).
 *
 * Aceite (§9 GF12):
 * 1. Cada reason canônica dos 4 pontos de falha (dispatch/compose, gate,
 *    reconcile, receiveResult) classifica na classe esperada PELO NOME — as
 *    strings abaixo são REAIS, capturadas dos call-sites de
 *    `DeployConsumer`/`DeployRepository` (formato exato do template);
 * 2. Razão vazia/ilegível → 'infraestrutura' (controle negativo — default
 *    conservador: decisão humana, sem tarefa automática sobre diagnóstico
 *    incerto);
 * 3. `blockReason` casa EXATAMENTE com `feature_deploy_failed_code` /
 *    `feature_deploy_failed_infra` (§8.3);
 * 4. Pureza: nenhum import de node:fs/node:child_process/pool no módulo e
 *    saída determinística para a mesma entrada.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  MARCADORES_CODIGO_FALHA_BLOCO,
  MARCADORES_INFRAESTRUTURA_FALHA_BLOCO,
  classificarFalhaDeployBloco,
  externalIdTarefaCorrecaoDeploy,
  markerAlertaFalhaDeployBloco,
} from '../src/deploy/block-failure.js'

// ── Reason canônica 1: dispatch/compose ────────────────────────────────────
// Templates reais de `composeBlockBatch` (DeployConsumer ~1551/1579) e do
// `npm ci` do workspace do gate (execFileAsync → "Command failed: npm ci ...").
const REASON_MERGE_CONFLICT = 'block_batch_merge_conflict: merge --no-ff origin/feat/gf12-demo → base-desenvolvimento conflita em 2 arquivo(s): motor-v3/src/deploy/DeployConsumer.ts, docs/EXEMPLO.md'
const REASON_MISSING_COMMIT = 'block_batch_missing_commit: 2 membro(s) do bloco sem requested_commit em origin/feat/gf12-demo: 1168@a1b2c3d4e5f6, 1198@0f1e2d3c4b5a'
const REASON_NPM_CI = 'Command failed: npm ci --prefer-offline --no-audit --no-fund\nnpm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree'

// ── Reason canônica 2: gate ────────────────────────────────────────────────
// `handleComposedGateFailure` (DeployConsumer ~650): baseReason + evidência
// (exit code + cauda do stdout/stderr). Sem evidência carregada, só o nome.
const REASON_GATE_COMPLETO = 'Gate pre_deploy do commit composto falhou (exit=1 | FAIL src/deploy/exemplo.test.ts > caso crítico AssertionError: expected 1 to be 2)'
const REASON_GATE_SEM_EVIDENCIA = 'Gate pre_deploy do commit composto falhou'

// ── Reason canônica 3: reconcile ───────────────────────────────────────────
// `reconcile` (DeployConsumer ~265): os três estados não-terminais do
// marcador remoto + diagnóstico concatenado com '; '.
const REASON_SCRIPT_RETORNOU = 'script blue-green retornou 7; último status lido em /tmp/biblioteca-global-deploy.status'
const REASON_STATUS_INVALIDO = 'status remoto inválido: desconhecido'
const REASON_TIMEOUT = 'processo remoto não produziu resultado dentro do timeout; marcador remoto ausente'

// ── Reason canônica 4: receiveResult ───────────────────────────────────────
// `receiveResult` (DeployConsumer ~296): string fixa do resultado reportado.
const REASON_SCRIPT_INFORMOU_FALHA = 'script blue-green informou falha'

// Complementos reais do mesmo fluxo (RemoteBlueGreenDeployer ~55/56):
const REASON_PID_INVALIDO = 'PID remoto inválido'
const REASON_SSH_RECUSA = 'Command failed: ssh -o BatchMode=yes alexandre@host.docker.internal cat /tmp/x.status\nssh: connect to host 192.168.1.13 port 22: Connection refused'

describe('classificarFalhaDeployBloco — ponto 1: dispatch/compose (código)', () => {
  it('block_batch_merge_conflict → codigo / feature_deploy_failed_code', () => {
    expect(classificarFalhaDeployBloco(REASON_MERGE_CONFLICT)).toEqual({
      classe: 'codigo',
      blockReason: 'feature_deploy_failed_code',
    })
  })
  it('block_batch_missing_commit → codigo', () => {
    expect(classificarFalhaDeployBloco(REASON_MISSING_COMMIT).classe).toBe('codigo')
  })
  it('npm ci do workspace do gate → codigo', () => {
    expect(classificarFalhaDeployBloco(REASON_NPM_CI)).toEqual({
      classe: 'codigo',
      blockReason: 'feature_deploy_failed_code',
    })
  })
})

describe('classificarFalhaDeployBloco — ponto 2: gate (código)', () => {
  it('Gate pre_deploy do commit composto (com evidência) → codigo', () => {
    expect(classificarFalhaDeployBloco(REASON_GATE_COMPLETO)).toEqual({
      classe: 'codigo',
      blockReason: 'feature_deploy_failed_code',
    })
  })
  it('Gate pre_deploy do commit composto (sem evidência) → codigo', () => {
    expect(classificarFalhaDeployBloco(REASON_GATE_SEM_EVIDENCIA).classe).toBe('codigo')
  })
})

describe('classificarFalhaDeployBloco — ponto 3: reconcile (infraestrutura)', () => {
  it('script blue-green retornou <status> → infraestrutura / feature_deploy_failed_infra', () => {
    expect(classificarFalhaDeployBloco(REASON_SCRIPT_RETORNOU)).toEqual({
      classe: 'infraestrutura',
      blockReason: 'feature_deploy_failed_infra',
    })
  })
  it('status remoto inválido → infraestrutura', () => {
    expect(classificarFalhaDeployBloco(REASON_STATUS_INVALIDO).classe).toBe('infraestrutura')
  })
  it('processo remoto não produziu resultado dentro do timeout → infraestrutura', () => {
    expect(classificarFalhaDeployBloco(REASON_TIMEOUT).classe).toBe('infraestrutura')
  })
  it('PID remoto inválido (mesmo canal do deployer remoto) → infraestrutura', () => {
    expect(classificarFalhaDeployBloco(REASON_PID_INVALIDO).classe).toBe('infraestrutura')
  })
  it('falha de transporte ssh/ECONNREFUSED → infraestrutura', () => {
    expect(classificarFalhaDeployBloco(REASON_SSH_RECUSA).classe).toBe('infraestrutura')
  })
})

describe('classificarFalhaDeployBloco — ponto 4: receiveResult (infraestrutura)', () => {
  it('script blue-green informou falha → infraestrutura', () => {
    expect(classificarFalhaDeployBloco(REASON_SCRIPT_INFORMOU_FALHA)).toEqual({
      classe: 'infraestrutura',
      blockReason: 'feature_deploy_failed_infra',
    })
  })
})

describe('classificarFalhaDeployBloco — regras da tabela', () => {
  it('evidência de build dentro do diagnóstico remoto → codigo (precedência §8.2 "build quebra")', () => {
    expect(classificarFalhaDeployBloco('script blue-green retornou 1; ERROR build failed during image preparation').classe).toBe('codigo')
  })
  it('paridade com isPromotionFailure: promotion/diverged/not clean → codigo', () => {
    expect(classificarFalhaDeployBloco('promotion falhou: branches diverged antes do push').classe).toBe('codigo')
    expect(classificarFalhaDeployBloco('working tree not clean no promote').classe).toBe('codigo')
  })
  it('tsc/vitest/jest no diagnóstico → codigo', () => {
    expect(classificarFalhaDeployBloco('falha no workspace: vitest run exit=1').classe).toBe('codigo')
    expect(classificarFalhaDeployBloco('typecheck quebrado: tsc --noEmit exit=2').classe).toBe('codigo')
  })
  it('block_promote_stale_base nunca falha o lote (é adiamento); se chegar, default conservador → infraestrutura', () => {
    expect(classificarFalhaDeployBloco('block_promote_stale_base: origin/base-desenvolvimento avançou desde a composição do bloco (primeiro pai a1b2c3d4e5f6, remoto 0f1e2d3c4b5a)').classe).toBe('infraestrutura')
  })
})

describe('classificarFalhaDeployBloco — controle negativo (default conservador)', () => {
  it('razão vazia, branca ou ilegível → infraestrutura (nunca tarefa automática)', () => {
    for (const razao of ['', '   ', '!!! ??? ###', 'sem diagnóstico algum', 'DeployConsumer falhou inesperadamente xyzzy 42']) {
      expect(classificarFalhaDeployBloco(razao)).toEqual({
        classe: 'infraestrutura',
        blockReason: 'feature_deploy_failed_infra',
      })
    }
  })
})

describe('blockReason — nomes exatos (§8.3)', () => {
  it('código e infraestrutura casam exatamente com os nomes canônicos', () => {
    expect(classificarFalhaDeployBloco(REASON_GATE_COMPLETO).blockReason).toBe('feature_deploy_failed_code')
    expect(classificarFalhaDeployBloco(REASON_SCRIPT_INFORMOU_FALHA).blockReason).toBe('feature_deploy_failed_infra')
  })
})

describe('marcadores canônicos exportados (GF12 subtarefas seguintes)', () => {
  it('marker de alerta de chat [motor-v3:feature-deploy-failed:<funcionalidadeId>:<batchId>]', () => {
    expect(markerAlertaFalhaDeployBloco(77, 42)).toBe('[motor-v3:feature-deploy-failed:77:42]')
    expect(markerAlertaFalhaDeployBloco('77', 'batch-abc')).toBe('[motor-v3:feature-deploy-failed:77:batch-abc]')
  })
  it('external_id da tarefa de correção: deployfix-<batchId>', () => {
    expect(externalIdTarefaCorrecaoDeploy(42)).toBe('deployfix-42')
  })
})

describe('pureza do módulo block-failure (GF12)', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/deploy/block-failure.ts', import.meta.url)), 'utf8')

  it('não importa node:fs, node:child_process nem pool/db (função pura, sem I/O)', () => {
    // Remove comentários antes da varredura (o cabeçalho cita os nomes que o
    // módulo deliberadamente NÃO usa).
    const code = source
      .split('\n')
      .filter(line => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//'))
      .join('\n')
    expect(code).not.toMatch(/from\s+['"]node:(fs|child_process|net|http|dns)/)
    expect(code).not.toMatch(/require\s*\(/)
    expect(code).not.toMatch(/\bfetch\s*\(/)
    expect(code).not.toMatch(/mysql2|createPool|execFile|\bspawn\s*\(|Date\.now/)
  })
  it('mesma entrada → mesma saída (determinístico), tabelas congeladas', () => {
    expect(classificarFalhaDeployBloco(REASON_TIMEOUT)).toEqual(classificarFalhaDeployBloco(REASON_TIMEOUT))
    expect(Object.isFrozen(MARCADORES_CODIGO_FALHA_BLOCO)).toBe(true)
    expect(Object.isFrozen(MARCADORES_INFRAESTRUTURA_FALHA_BLOCO)).toBe(true)
  })
})
