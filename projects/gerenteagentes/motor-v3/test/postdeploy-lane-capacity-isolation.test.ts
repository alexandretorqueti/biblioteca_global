// @vitest-environment node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

/**
 * Subtarefa 3 (tarefa monitor-posdeploy-leitura, decisão do Alexandre
 * 2026-12-15) — a auditoria pós-deploy sai da cota do provider e passa a ter
 * lane própria; nunca trava deploy.
 *
 * Validações estáticas (fonte = os módulos de produção):
 * (a) capacidade — providerCapacityDecision conta monitor_count APENAS com
 *     phase='monitor'; 'postdeploy_monitor' não entra em monitor_count nem
 *     no total; o Monitor escritor permanece contado (comportamento
 *     preservado). Evidência adicional: o gate providerHasCapacity sai do
 *     registerMonitorExecution do PostDeployVerifier.
 * (b) lane — a guarda conta apenas leases vivos de postdeploy_monitor
 *     (MOTOR_POSTDEPLOY_MAX_CONCURRENT, default 1) e NUNCA consulta nem
 *     consome motor_provider_limits.
 * (c) dreno — pipelineDrainBlockers já contava apenas phase='monitor'
 *     (missoes_monitor_ativas/blocos_abertos); lease postdeploy_monitor não
 *     entra em nenhum contador e bloco_pendentes_correcao permanece.
 */

const here = dirname(fileURLToPath(import.meta.url))
const providerCapacitySource = readFileSync(resolve(here, '../src/execution/ProviderCapacity.ts'), 'utf8')
const postDeploySource = readFileSync(resolve(here, '../src/monitor/PostDeployVerifier.ts'), 'utf8')
const deployRepositorySource = readFileSync(resolve(here, '../src/deploy/DeployRepository.ts'), 'utf8')

describe('Subtarefa 3 — pós-deploy fora da cota do provider (evidência estática)', () => {
  it('(a) monitor_count conta APENAS phase=\'monitor\'; postdeploy_monitor fora do IN', () => {
    expect(providerCapacitySource).toContain(`e.phase = 'monitor' AND e.expires_at > NOW()) AS monitor_count`)
    expect(providerCapacitySource).not.toContain(`IN ('monitor', 'postdeploy_monitor')`)
    // Documentação da decisão presente no contrato de contagem.
    expect(providerCapacitySource).toContain('PÓS-DEPLOY (tarefa monitor-posdeploy-leitura, subtarefa 3')
  })

  it('(b) registerMonitorExecution não consulta mais a cota do provider', () => {
    const registerBody = postDeploySource.slice(
      postDeploySource.indexOf('private async registerMonitorExecution'),
      postDeploySource.indexOf('Leases vivos de auditoria pós-deploy'),
    )
    expect(registerBody).toContain('private async registerMonitorExecution')
    // Sem gate de capacidade e sem qualquer SQL de cota no corpo do register.
    expect(registerBody).not.toContain('providerHasCapacity')
    expect(registerBody).not.toContain('motor_provider_limits')
    // Nenhuma query do verifier referencia a tabela de cota do pipeline.
    const sqlRefs = postDeploySource.match(/(?:FROM|JOIN|INTO|UPDATE)\s+`?motor_provider_limits`?/gi) ?? []
    expect(sqlRefs).toHaveLength(0)
    // A lane própria é registrada via env canônico e default 1.
    expect(postDeploySource).toContain("POSTDEPLOY_MAX_CONCURRENT_ENV = 'MOTOR_POSTDEPLOY_MAX_CONCURRENT'")
    expect(postDeploySource).toContain("POSTDEPLOY_LANE_RETRY_DELAY_ENV = 'MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS'")
    // Guarda da lane conta apenas leases vivos de postdeploy_monitor.
    // (subtarefa 3 — posdeploy-lane-full-backoff-1: a query ganhou alias e a
    // exclusão de lease-zumbi ligada a verificação 'running' com heartbeat
    // vencido — as três partes continuam literais na fonte.)
    expect(postDeploySource).toContain(`WHERE mae.phase = 'postdeploy_monitor'`)
    expect(postDeploySource).toContain(`AND mae.expires_at > NOW()`)
    // Frescor (classe 567): lease presa a zumbi sem heartbeat dentro do prazo
    // NÃO conta como ocupação — a lane libera no ciclo seguinte.
    expect(postDeploySource).toContain(`SELECT 1 FROM motor_postdeploy_verifications pv`)
    expect(postDeploySource).toContain(`pv.heartbeat_at IS NOT NULL`)
    expect(postDeploySource).toContain(`pv.heartbeat_at < DATE_SUB(NOW(), INTERVAL ? SECOND)`)
    // Limite EFETIVO resolvido por avaliação (tarefa Detalhes em Verificação pós
    // deploy): banco válido > env > default; o fallback determinístico continua
    // sendo `this.maxConcurrent` e a comparação literal da guarda foi preservada.
    expect(postDeploySource).toContain('resolveMaxConcurrentEfetivo()')
    expect(postDeploySource).toContain("SELECT valor FROM motor_configuracoes WHERE chave = 'MOTOR_POSTDEPLOY_MAX_CONCURRENT' LIMIT 1")
    expect(postDeploySource).toContain(`>= maxConcurrentEfetivo`)
    // Corrida: claim pendente desfeito atomicamente + reemissão adiada.
    expect(postDeploySource).toContain(`status = 'pending'`)
    expect(postDeploySource).toContain('DELETE FROM motor_postdeploy_verifications')
    expect(postDeploySource).toContain('postdeploy_lane_full')
    // Reemissão usa timestamp futuro (outbox publica quando timestamp <= NOW()).
    expect(postDeploySource).toContain('laneRetryDelayMs')
  })

  it('(c) dreno: pipelineDrainBlockers não conta postdeploy_monitor; blocos_pendentes_correcao intocado', () => {
    expect(deployRepositorySource).toContain(`(SELECT COUNT(*) FROM motor_active_executions WHERE phase='monitor') AS monitor_ativo`)
    // Nenhum contador de dreno referencia postdeploy_monitor.
    const drainFn = deployRepositorySource.slice(
      deployRepositorySource.indexOf('async pipelineDrainBlockers'),
      deployRepositorySource.indexOf('async deployClearance'),
    )
    expect(drainFn).not.toContain('postdeploy_monitor')
    expect(drainFn).toContain("blockers.push('blocos_pendentes_correcao')")
    expect(drainFn).toContain("blockers.push('missoes_monitor_ativas')")
  })
})

// Import tardio: as asserções estáticas acima não dependem do módulo; o
// comportamento dinâmico (capacidade com lease postdeploy vivo) usa MySQL
// real na suíte postdeploy-lane-capacity-mysql.test.ts.
void vi
