import { describe, it, expect } from 'vitest'
import { buildFeatureContextBlock } from '../src/analysis/FeatureContextPrompt.js'
import type { FeaturePromptContext, FeatureSiblingTask } from '../src/analysis/FeatureContextPrompt.js'

const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'

function feature(overrides: Partial<FeaturePromptContext> = {}): FeaturePromptContext {
  return {
    nome: 'Exportação de relatórios',
    slug: 'exportacao-relatorios',
    descricao: 'Bloco que agrupa a exportação CSV/XLSX dos relatórios gerenciais.',
    status: 'em_andamento',
    syncState: 'ok',
    lastSyncedBaseSha: SHA,
    baseBranch: 'base-desenvolvimento',
    ...overrides,
  }
}

const IRMAS: FeatureSiblingTask[] = [
  { externalId: 'task-1001', titulo: 'Modelar layout do CSV', status: 'completed' },
  { externalId: 'task-1002', titulo: 'Implementar gate de validação', status: 'pending' },
]

describe('buildFeatureContextBlock (GF16 — contexto da funcionalidade no prompt do analista)', () => {
  it('aceite: bloco cita descrição do bloco, irmãs com status e sha integrado', () => {
    const block = buildFeatureContextBlock(feature(), IRMAS)
    expect(block).not.toBeNull()
    const text = block as string
    expect(text).toContain('## CONTEXTO DA FUNCIONALIDADE')
    // (1) nome/slug/descrição
    expect(text).toContain('Exportação de relatórios')
    expect(text).toContain('exportacao-relatorios')
    expect(text).toContain('Bloco que agrupa a exportação CSV/XLSX dos relatórios gerenciais.')
    // (2) irmãs + status
    expect(text).toContain('task-1001')
    expect(text).toContain('Modelar layout do CSV')
    expect(text).toContain('status: completed')
    expect(text).toContain('task-1002')
    expect(text).toContain('status: pending')
    // (3) estado da feat: branch, sync_state, sha
    expect(text).toContain('feat/exportacao-relatorios')
    expect(text).toContain('base-desenvolvimento')
    expect(text).toContain('sync_state: ok')
    expect(text).toContain(SHA)
  })

  it('snapshot: formato estável do bloco completo', () => {
    const block = buildFeatureContextBlock(feature(), IRMAS, { currentTaskExternalId: 'task-1002' })
    expect(block).toMatchInlineSnapshot(`
      "## CONTEXTO DA FUNCIONALIDADE

      **Funcionalidade:** Exportação de relatórios (slug: \`exportacao-relatorios\`) — status: em_andamento
      **Branch do bloco:** \`feat/exportacao-relatorios\` (base: \`base-desenvolvimento\`)

      **Descrição do bloco:**
      Bloco que agrupa a exportação CSV/XLSX dos relatórios gerenciais.

      **Tarefas do bloco (irmãs):**
      - \`task-1001\` — Modelar layout do CSV — status: completed
      - \`task-1002\` — Implementar gate de validação — status: pending *(própria tarefa em análise)*

      **Estado da sincronização da feat:** sync_state: ok · último commit da base integrado (last_synced_base_sha): a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
    `)
  })

  it('aceite: feature ausente (null/undefined) → null, sem bloco vazio', () => {
    expect(buildFeatureContextBlock(null, IRMAS)).toBeNull()
    expect(buildFeatureContextBlock(undefined, IRMAS)).toBeNull()
    expect(buildFeatureContextBlock(undefined, [])).toBeNull()
  })

  it('camada pura: não modifica as entradas (feature/irmas)', () => {
    const feat = feature()
    const irmas = IRMAS.map((i) => ({ ...i }))
    const snapshotFeat = { ...feat }
    const snapshotIrmas = irmas.map((i) => ({ ...i }))
    buildFeatureContextBlock(feat, irmas, { currentTaskExternalId: 'task-1001' })
    expect(feat).toEqual(snapshotFeat)
    expect(irmas).toEqual(snapshotIrmas)
  })

  it('sem filtragem interna: todas as irmãs passadas aparecem; currentTaskExternalId só marca', () => {
    const block = buildFeatureContextBlock(feature(), IRMAS, { currentTaskExternalId: 'task-1001' }) as string
    expect(block).toContain('task-1001')
    expect(block).toContain('task-1002')
    expect(block).toContain('task-1001` — Modelar layout do CSV — status: completed *(própria tarefa em análise)*')
    expect(block).not.toContain('task-1002 *(própria tarefa em análise)')
  })

  it('omissão da própria tarefa é do chamador: lista sem ela não a menciona', () => {
    const semAtual = IRMAS.filter((i) => i.externalId !== 'task-1002')
    const block = buildFeatureContextBlock(feature(), semAtual) as string
    expect(block).not.toContain('task-1002')
    expect(block).toContain('task-1001')
    expect(block).not.toContain('própria tarefa em análise')
  })

  it('lista vazia: seção de irmãs presente, sem linhas penduradas de tarefa', () => {
    const block = buildFeatureContextBlock(feature(), []) as string
    expect(block).toContain('**Tarefas do bloco (irmãs):**')
    expect(block).toContain('Nenhuma outra tarefa registrada no bloco.')
  })

  it('descricao null: omite a seção sem texto pendurado', () => {
    const block = buildFeatureContextBlock(feature({ descricao: null }), IRMAS) as string
    expect(block).not.toContain('**Descrição do bloco:**')
    expect(block).toContain('Exportação de relatórios')
    expect(block).toContain('task-1001')
    expect(block).toContain(SHA)
    // sem linha em branco dupla gerada por seção omitida
    expect(block).not.toMatch(/\n\n\n/)
  })

  it('descricao em branco conta como ausente', () => {
    const block = buildFeatureContextBlock(feature({ descricao: '   ' }), IRMAS) as string
    expect(block).not.toContain('**Descrição do bloco:**')
  })

  it('lastSyncedBaseSha null → "desconhecido"', () => {
    const block = buildFeatureContextBlock(feature({ lastSyncedBaseSha: null }), IRMAS) as string
    expect(block).toContain('desconhecido')
    expect(block).toContain('sync_state: ok')
  })

  it('syncState conflict aparece no bloco', () => {
    const block = buildFeatureContextBlock(feature({ syncState: 'conflict', lastSyncedBaseSha: null }), IRMAS) as string
    expect(block).toContain('sync_state: conflict')
  })
})
