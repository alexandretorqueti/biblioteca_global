// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  evaluateBlockDrain,
  MOTIVO_BLOCO_ROTULOS,
} from '../src/deploy/DeployDrainPolicy.js'
import type {
  BlockDrainFatos,
  BlocoFuncionalidadeFatos,
  BlocoTarefaFatos,
  MotivoBloco,
} from '../src/deploy/DeployDrainPolicy.js'

const BASE = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'
const OTHER = 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5'

function funcionalidade(
  overrides: Partial<BlocoFuncionalidadeFatos> = {},
): BlocoFuncionalidadeFatos {
  return {
    status: 'em_andamento',
    syncState: 'ok',
    lastSyncedBaseSha: BASE,
    deployAutorizado: true,
    ...overrides,
  }
}

function tarefa(terminalStatus: string | null): BlocoTarefaFatos {
  return { terminalStatus }
}

function fatos(overrides: Partial<BlockDrainFatos> = {}): BlockDrainFatos {
  return {
    funcionalidade: funcionalidade(),
    tarefas: [tarefa('completed'), tarefa('verified')],
    baseHead: BASE,
    ...overrides,
  }
}

describe('evaluateBlockDrain (GF10 — retenção de lote por bloco)', () => {
  it('aceite: tarefa sem funcionalidade → drain (lote oportunista atual intocado)', () => {
    const result = evaluateBlockDrain(
      fatos({ funcionalidade: null, tarefas: [tarefa(null), tarefa('running')] }),
    )
    expect(result).toEqual({ decision: 'drain', motivos: [] })
  })

  it('aceite: bloco incompleto → retain com motivo bloco_incompleto', () => {
    const result = evaluateBlockDrain(
      fatos({ tarefas: [tarefa('completed'), tarefa(null)] }),
    )
    expect(result.decision).toBe('retain')
    expect(result.motivos).toEqual(['bloco_incompleto'])
  })

  it('aceite: bloco completo + autorizado + sincronizado → drain', () => {
    const result = evaluateBlockDrain(fatos())
    expect(result).toEqual({ decision: 'drain', motivos: [] })
  })

  it('sem autorização → retain com motivo autorizacao_pendente', () => {
    const result = evaluateBlockDrain(
      fatos({ funcionalidade: funcionalidade({ deployAutorizado: false }) }),
    )
    expect(result.decision).toBe('retain')
    expect(result.motivos).toEqual(['autorizacao_pendente'])
  })

  it('sync_state = conflict → retain com motivo sync_conflict', () => {
    const result = evaluateBlockDrain(
      fatos({ funcionalidade: funcionalidade({ syncState: 'conflict' }) }),
    )
    expect(result.decision).toBe('retain')
    expect(result.motivos).toEqual(['sync_conflict'])
  })

  it('last_synced_base_sha divergente do baseHead → retain base_dessincronizada', () => {
    const result = evaluateBlockDrain(
      fatos({ funcionalidade: funcionalidade({ lastSyncedBaseSha: OTHER }) }),
    )
    expect(result.decision).toBe('retain')
    expect(result.motivos).toEqual(['base_dessincronizada'])
  })

  it('baseHead ausente (null) → retain base_dessincronizada', () => {
    const result = evaluateBlockDrain(fatos({ baseHead: null }))
    expect(result.decision).toBe('retain')
    expect(result.motivos).toEqual(['base_dessincronizada'])
  })

  it('funcionalidade nunca sincronizou (sha null) → retain base_dessincronizada', () => {
    const result = evaluateBlockDrain(
      fatos({ funcionalidade: funcionalidade({ lastSyncedBaseSha: null }) }),
    )
    expect(result.motivos).toEqual(['base_dessincronizada'])
  })

  it('irmã cancelled é excluída do conjunto e não retém o bloco', () => {
    const result = evaluateBlockDrain(
      fatos({ tarefas: [tarefa('completed'), tarefa('cancelled')] }),
    )
    expect(result).toEqual({ decision: 'drain', motivos: [] })
  })

  it('todas as tarefas cancelled → bloco vazio não retém por bloco_incompleto', () => {
    const result = evaluateBlockDrain(fatos({ tarefas: [tarefa('cancelled')] }))
    expect(result.decision).toBe('drain')
  })

  it('funcionalidade concluída → drain (não segurar anomalia para sempre)', () => {
    const result = evaluateBlockDrain(
      fatos({
        funcionalidade: funcionalidade({
          status: 'concluida',
          deployAutorizado: false,
          syncState: 'conflict',
          lastSyncedBaseSha: null,
        }),
        baseHead: null,
        tarefas: [tarefa(null)],
      }),
    )
    expect(result).toEqual({ decision: 'drain', motivos: [] })
  })

  it('tarefa terminal elegível verified conta como completa', () => {
    const result = evaluateBlockDrain(fatos({ tarefas: [tarefa('verified')] }))
    expect(result.decision).toBe('drain')
  })

  it('tarefa em status intermediário (running) retém o bloco', () => {
    const result = evaluateBlockDrain(
      fatos({ tarefas: [tarefa('completed'), tarefa('running')] }),
    )
    expect(result.motivos).toEqual(['bloco_incompleto'])
  })

  it('múltiplos motivos simultâneos são coletados em ordem canônica', () => {
    const result = evaluateBlockDrain(
      fatos({
        funcionalidade: funcionalidade({
          deployAutorizado: false,
          syncState: 'conflict',
          lastSyncedBaseSha: OTHER,
        }),
        tarefas: [tarefa(null)],
        baseHead: BASE,
      }),
    )
    expect(result.decision).toBe('retain')
    expect(result.motivos).toEqual([
      'autorizacao_pendente',
      'bloco_incompleto',
      'sync_conflict',
      'base_dessincronizada',
    ])
  })

  it('lista de tarefas vazia não retém por bloco_incompleto (verdade vacua)', () => {
    const result = evaluateBlockDrain(fatos({ tarefas: [] }))
    expect(result).toEqual({ decision: 'drain', motivos: [] })
  })

  it('não muta as entradas (pureza)', () => {
    const entrada = fatos({
      tarefas: [tarefa('completed'), tarefa('cancelled')],
    })
    Object.freeze(entrada.tarefas)
    entrada.tarefas.forEach((t) => Object.freeze(t))
    Object.freeze(entrada.funcionalidade)
    expect(() => evaluateBlockDrain(entrada)).not.toThrow()
    expect(entrada.motivos === undefined).toBe(true)
  })

  it('tabela canônica de rótulos cobre todos os motivos com texto não vazio', () => {
    const motivos: MotivoBloco[] = [
      'autorizacao_pendente',
      'bloco_incompleto',
      'sync_conflict',
      'base_dessincronizada',
    ]
    expect(Object.keys(MOTIVO_BLOCO_ROTULOS).sort()).toEqual([...motivos].sort())
    for (const motivo of motivos) {
      expect(typeof MOTIVO_BLOCO_ROTULOS[motivo]).toBe('string')
      expect(MOTIVO_BLOCO_ROTULOS[motivo].length).toBeGreaterThan(0)
    }
  })
})
