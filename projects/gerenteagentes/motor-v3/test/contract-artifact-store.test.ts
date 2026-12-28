// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContractArtifactStore } from '../src/analysis/ContractArtifactStore.js'

const renameControl = vi.hoisted(() => ({
  /** Quantas próximas chamadas de rename devem "perder" o tmp (simula corrida). */
  consumeTmp: 0,
  /** Nomes de tmp observados nas chamadas de rename. */
  seen: [] as string[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      renameControl.seen.push(from)
      if (renameControl.consumeTmp > 0) {
        renameControl.consumeTmp -= 1
        // Outra execução já consumiu o tmp: remove antes de renomear -> ENOENT real.
        await actual.rm(from, { force: true })
      }
      return actual.rename(from, to)
    },
  }
})

const INPUT = {
  agentId: 'agente-teste',
  promptKey: 'analista.primeira_rodada_tarefa',
  contractVersionId: 9,
  instructions: 'Responda somente JSON.',
  schema: { type: 'object' },
  example: { ok: true },
} as const

describe('ContractArtifactStore', () => {
  const roots: string[] = []
  afterEach(async () => Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))))
  beforeEach(() => {
    renameControl.consumeTmp = 0
    renameControl.seen.splice(0)
  })

  it('materializa contrato versionado com hash verificável fora do repositório', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'motor-contract-'))
    roots.push(root)
    const artifact = await new ContractArtifactStore(root).materialize({
      agentId: 'agente-teste', promptKey: 'analista.primeira_rodada_tarefa', contractVersionId: 9,
      instructions: 'Responda somente JSON.', schema: { type: 'object' }, example: { ok: true },
    })
    const content = await readFile(artifact.path, 'utf8')

    expect(artifact.path).toContain('/agente-teste/.motor/contracts/analista.primeira_rodada_tarefa/v9-')
    expect(createHash('sha256').update(content).digest('hex')).toBe(artifact.sha256)
    expect(JSON.parse(content)).toMatchObject({ contractVersion: 9, schema: { type: 'object' } })
  })

  it('rejeita segmentos que escapariam do workspace', async () => {
    await expect(new ContractArtifactStore('/tmp').materialize({
      agentId: '../fora', promptKey: 'analista', contractVersionId: 1,
      instructions: '', schema: {}, example: {},
    })).rejects.toThrow('agentId inválido')
  })

  it('não colide com tmp compartilhado: chamadas concorrentes com input idêntico têm sucesso e o mesmo artefato', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'motor-contract-'))
    roots.push(root)
    const store = new ContractArtifactStore(root)

    const artifacts = await Promise.all(Array.from({ length: 5 }, () => store.materialize(INPUT)))

    for (const artifact of artifacts) {
      expect(artifact.path).toBe(artifacts[0].path)
      expect(artifact.sha256).toBe(artifacts[0].sha256)
    }
    // Nenhum tmp compartilhado entre chamadas concorrentes.
    expect(renameControl.seen).toHaveLength(5)
    expect(new Set(renameControl.seen).size).toBe(5)

    const content = await readFile(artifacts[0].path, 'utf8')
    expect(createHash('sha256').update(content).digest('hex')).toBe(artifacts[0].sha256)
    expect(JSON.parse(content)).toMatchObject({
      contractVersion: 9,
      schema: { type: 'object' },
      example: { ok: true },
    })
  })

  it('retorna sucesso quando o destino já existe íntegro e o tmp foi consumido por outra chamada', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'motor-contract-'))
    roots.push(root)
    const store = new ContractArtifactStore(root)
    const first = await store.materialize(INPUT)

    renameControl.consumeTmp = 1
    const second = await store.materialize(INPUT)

    expect(second).toEqual(first)
    const content = await readFile(second.path, 'utf8')
    expect(createHash('sha256').update(content).digest('hex')).toBe(second.sha256)
  })

  it('propaga o erro do rename quando o destino não existe (falha real de integridade)', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'motor-contract-'))
    roots.push(root)
    const store = new ContractArtifactStore(root)

    renameControl.consumeTmp = 1
    await expect(store.materialize(INPUT)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('propaga o erro do rename quando o destino existe com conteúdo/sha diferente', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'motor-contract-'))
    roots.push(root)
    const store = new ContractArtifactStore(root)
    const first = await store.materialize(INPUT)
    await writeFile(first.path, '{"corrompido":true}\n', 'utf8')

    renameControl.consumeTmp = 1
    await expect(store.materialize(INPUT)).rejects.toMatchObject({ code: 'ENOENT' })
    // O arquivo corrompido não é mascarado como sucesso.
    expect(await readFile(first.path, 'utf8')).toBe('{"corrompido":true}\n')
  })
})
