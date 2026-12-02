/**
 * GF6 — aceíte de `resolveTaskLineageBase`.
 *
 * Cobre: sem vínculo → null (fluxo atual intacto); com vínculo → ref de
 * linhagem `feat/<slug>` com slug normalizado e baseBranch preservado; slug
 * ausente/inválido → erro explícito `slug_invalido` (nunca fallback silencioso
 * para a base); id numérico/string; pureza do módulo (nenhum import de
 * node:fs/node:child_process/pool em lineage-base.ts).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { resolveTaskLineageBase } from '../src/features/lineage-base.js'

const INVALIDOS = ['', '   ', 'com espaço', 'a..b', 'bad~name', 'bad:name', 'bad?*', '/lead', 'trail/', 'a//b', 'oculta.lock', '.inicio']

describe('resolveTaskLineageBase (GF6)', () => {
  it('retorna null sem vínculo — o chamador mantém a base no fluxo atual', () => {
    expect(resolveTaskLineageBase({})).toBeNull()
    expect(resolveTaskLineageBase({ funcionalidadeId: null })).toBeNull()
    expect(resolveTaskLineageBase({ funcionalidadeId: undefined })).toBeNull()
    expect(resolveTaskLineageBase({ funcionalidadeId: '' })).toBeNull()
    expect(resolveTaskLineageBase({ funcionalidadeId: '   ' })).toBeNull()
    // dados presentes não criam vínculo sem funcionalidadeId
    expect(resolveTaskLineageBase({
      funcionalidadeId: null,
      funcionalidadeSlug: 'revisao-analista',
      baseBranch: 'base-desenvolvimento',
    })).toBeNull()
  })

  it('com vínculo produz a ref de linhagem exata e preserva baseBranch', () => {
    const result = resolveTaskLineageBase({
      funcionalidadeId: 7,
      funcionalidadeSlug: 'revisao-analista',
      baseBranch: 'base-desenvolvimento',
    })

    expect(result).not.toBeNull()
    expect(result!.lineageBranch).toBe('feat/revisao-analista')
    expect(result!.baseBranch).toBe('base-desenvolvimento')
    expect(result!.funcionalidadeId).toBe(7)
  })

  it('aceita funcionalidadeId string (BIGINT do driver) e sanitiza slug com espaços nas pontas', () => {
    const result = resolveTaskLineageBase({
      funcionalidadeId: '42',
      funcionalidadeSlug: '  captacao-chat ',
      baseBranch: 'base-desenvolvimento',
    })

    expect(result!.lineageBranch).toBe('feat/captacao-chat')
    expect(result!.funcionalidadeId).toBe('42')
    expect(result!.baseBranch).toBe('base-desenvolvimento')
  })

  it('rejeita slug de funcionalidade inválido ou ausente quando há vínculo (nunca vira ref)', () => {
    for (const slug of INVALIDOS) {
      expect(() => resolveTaskLineageBase({
        funcionalidadeId: 1,
        funcionalidadeSlug: slug,
        baseBranch: 'base-desenvolvimento',
      })).toThrow(/slug_invalido/)
    }
    // vínculo sem slug é falha explícita, nunca fallback silencioso para a base
    expect(() => resolveTaskLineageBase({ funcionalidadeId: 1, baseBranch: 'base-desenvolvimento' }))
      .toThrow(/slug_invalido: funcionalidade_slug vazio/)
  })

  it('preserva baseBranch no retorno: omitido vira null, recebido passa sem reescrita', () => {
    const semBase = resolveTaskLineageBase({ funcionalidadeId: 3, funcionalidadeSlug: 'ok' })
    expect(semBase).not.toBeNull()
    expect(semBase!.baseBranch).toBeNull()

    // o resolvedor não reescreve a base: devolve exatamente o que recebeu
    const comBase = resolveTaskLineageBase({
      funcionalidadeId: 3,
      funcionalidadeSlug: 'ok',
      baseBranch: '  base-com-espacos  ',
    })
    expect(comBase!.baseBranch).toBe('  base-com-espacos  ')
  })
})

describe('pureza do módulo lineage-base (GF6)', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/features/lineage-base.ts', import.meta.url)), 'utf8')

  it('não importa node:fs, node:child_process nem pool/db (função pura)', () => {
    const importLines = source.split('\n').filter(line => /^\s*import\b/.test(line))
    for (const line of importLines) {
      expect(line).not.toMatch(/from\s+['"]node:(fs|child_process)/)
      expect(line).not.toMatch(/from\s+['"].*(mysql|\/db|pool)/)
    }
    expect(importLines).toEqual([
      expect.stringMatching(/from\s+['"]\.\/feature-slug\.js['"]/),
    ])
  })

  it('slug inválido gera erro antes de qualquer efeito (módulo sem I/O não toca disco)', () => {
    // Evidência comportamental: chamadas inválidas lançam e não produzem valor.
    expect(() => resolveTaskLineageBase({ funcionalidadeId: 9, funcionalidadeSlug: 'a..b' })).toThrow(/slug_invalido/)
    expect(() => resolveTaskLineageBase({ funcionalidadeId: 9, funcionalidadeSlug: 'bad name' })).toThrow(/slug_invalido/)
  })
})
