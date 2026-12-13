import type { Pool, RowDataPacket } from 'mysql2/promise'

/** Pontos que já possuem roteamento pelo GovernedFailureHandler. */
export const GOVERNED_FAILURE_POINTS = [
  'analysis_terminal',
  'analysis_model_fallback',
  'analysis_invalid_reply',
  'analysis_timeout',
  'worker_exhausted',
  'baseline_red',
  'gate_result',
  'monitor_recovery_failed',
  'deploy_dispatch_failed',
  'deploy_failed',
  'deploy_pre_gate_failed',
  'promotion_conflict',
  'queue_invalid_message',
  'queue_max_attempts',
  'queue_unexpected_state',
  // AUDITORIA-CATALOGO §7 (task-p2-1279/2150): D3 — terminalidade de verificação/
  // execução de subtarefa roteada por catálogo com o blocker como fallback.
  'verification_terminal_failure',
  'subtask_terminal_failure',
  // D5 — falha terminal de recuperação de análise (E64; blocker vira fallback).
  'analysis_terminal_failure',
  // D4a — consequências de deploy gravadas direto pelo DeployRepository/Consumer
  // passam a ter código de evento próprio (E65/E66/E67 + E49/E50/E53).
  'deploy_member_conflict',
  'deploy_gate_isolation',
  'deploy_batch_blocked',
  'deploy_invariant_failure',
  'deploy_remote_failure',
  'deploy_lock_busy',
  // AUDITORIA-CATALOGO §9 (task-p2-1279/2151): D1/D2 — bloqueios de gate de
  // capacidade (E68) e parede de orçamento DEV (E69) roteados por catálogo com
  // os escritores canônicos como fallback.
  'provider_config_unresolved',
  'development_budget_exhausted',
  // AUDITORIA-CATALOGO §10 (task-p2-1279/2152): D6 — alertas/visibilidade do
  // módulo setup (E70/E71/E72, seed 0132) roteados por catálogo com o
  // insertDeduplicatedChatMessage canônico como fallback em cada ponto.
  'setup_gate_recovered',
  'setup_gate_blocked',
  'setup_stagnation',
  'setup_reconciled',
] as const

export type GovernedFailurePoint = typeof GOVERNED_FAILURE_POINTS[number]

function parseFlag(value: unknown): boolean {
  return ['1', 'true', 'on', 'yes', 'sim'].includes(String(value ?? '').trim().toLowerCase())
}

/**
 * Resolve flags por leitura, sem cache, para permitir rollback sem restart.
 * Ausência, valor inválido ou indisponibilidade da tabela são tratados como
 * desligado: o chamador mantém o ramo legado encapsulado como fallback.
 */
export function createGovernanceFlagResolver(pool: Pool): (key: string) => Promise<boolean> {
  return async (key: string): Promise<boolean> => {
    try {
      const [rows] = await pool.query<Array<RowDataPacket & { valor?: unknown }>>(
        'SELECT valor FROM motor_configuracoes WHERE chave = ? LIMIT 1',
        [key],
      )
      return parseFlag(rows[0]?.valor)
    } catch (error) {
      console.warn('[GovernanceRollout] não foi possível ler flag; usando fallback legado:', error instanceof Error ? error.message : String(error))
      return false
    }
  }
}

export function governanceFlagKey(point: GovernedFailurePoint | string): string {
  return `governed_failure_${point}`
}
