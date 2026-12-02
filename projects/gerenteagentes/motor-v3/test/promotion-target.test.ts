/**
 * GF5 — aceíte de `resolvePromotionTarget`/`featureIntegrationResourceKey`.
 *
 * Cobre: sem vínculo → null (fluxo atual intacto); com vínculo → ramo e chave
 * de lease exatos; slug inválido → erro sem tocar disco; pureza do módulo
 * (nenhum import de node:fs/node:child_process/pool em promotion-target.ts).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  featureIntegrationResourceKey,
  resolvePromotionTarget,
} from '../src/features/promotion-target.js'

const INVALIDOS = ['', '   ', 'com espaço', 'a..b', 'bad~name', 'bad:name', 'bad?*', '/lead', 'trail/', 'a//b', 'oculta.lock', '.inicio']

describe('resolvePromotionTarget (GF5)', () => {
  it('retorna null sem vínculo — o chamador mantém o alvo base', () => {
    expect(resolvePromotionTarget({})).toBeNull()
    expect(resolvePromotionTarget({ funcionalidadeId: null })).toBeNull()
    expect(resolvePromotionTarget({ funcionalidadeId: undefined })).toBeNull()
    expect(resolvePromotionTarget({ funcionalidadeId: '' })).toBeNull()
    expect(resolvePromotionTarget({ funcionalidadeId: '   ' })).toBeNull()
    // dados presentes não criam vínculo sem funcionalidadeId
    expect(resolvePromotionTarget({ funcionalidadeId: null, projectSlug: 'biblioteca-global', funcionalidadeSlug: 'revisao-analista' })).toBeNull()
  })

  it('com vínculo produz ramo e chave de lease exatos', () => {
    const result = resolvePromotionTarget({
      funcionalidadeId: 7,
      projectSlug: 'biblioteca-global',
      funcionalidadeSlug: 'revisao-analista',
    })

    expect(result).not.toBeNull()
    expect(result!.targetBranch).toBe('feat/revisao-analista')
    expect(result!.leaseKey).toBe('project:biblioteca-global:integration:revisao-analista')
    expect(result!.funcionalidadeId).toBe(7)
  })

  it('aceita funcionalidadeId string (BIGINT do driver) e sanitiza slugs com espaços nas pontas', () => {
    const result = resolvePromotionTarget({
      funcionalidadeId: '42',
      projectSlug: '  global-ia  ',
      funcionalidadeSlug: '  captacao-chat ',
    })

    expect(result!.targetBranch).toBe('feat/captacao-chat')
    expect(result!.leaseKey).toBe('project:global-ia:integration:captacao-chat')
    expect(result!.funcionalidadeId).toBe('42')
  })

  it('rejeita slug de funcionalidade inválido ou ausente quando há vínculo (nunca vira ref)', () => {
    for (const slugof of INVALIDOS) {
      expect(() => resolvePromotionTarget({
        funcionalidadeId: 1,
        projectSlug: 'biblioteca-global',
        funcionalidadeSlug: slugof,
      })).toThrow(/slug_invalido/)
    }
    // vínculo sem slug é falha explícita, nunca fallback silencioso para a base
    expect(() => resolvePromotionTarget({ funcionalidadeId: 1, projectSlug: 'biblioteca-global' }))
      .toThrow(/slug_invalido: funcionalidade_slug vazio/)
  })

  it('rejeita projectSlug inválido quando há vínculo', () => {
    for (const slug of INVALIDOS.filter(value => value.trim() !== '')) {
      expect(() => resolvePromotionTarget({
        funcionalidadeId: 1,
        projectSlug: slug,
        funcionalidadeSlug: 'ok',
      })).toThrow(/slug_invalido: project_slug/)
    }
    expect(() => resolvePromotionTarget({ funcionalidadeId: 1, projectSlug: null, funcionalidadeSlug: 'ok' }))
      .toThrow(/slug_invalido: project_slug vazio/)
  })
})

describe('featureIntegrationResourceKey (GF5)', () => {
  it('produz exatamente project:<project_slug>:integration:<slug>', () => {
    expect(featureIntegrationResourceKey({ projectSlug: 'biblioteca-global', funcionalidadeSlug: 'revisao-analista' }))
      .toBe('project:biblioteca-global:integration:revisao-analista')
  })

  it('rejeita slugs inválidos em ambos os componentes', () => {
    for (const slug of INVALIDOS) {
      expect(() => featureIntegrationResourceKey({ projectSlug: slug, funcionalidadeSlug: 'ok' })).toThrow(/slug_invalido: project_slug/)
      expect(() => featureIntegrationResourceKey({ projectSlug: 'ok', funcionalidadeSlug: slug })).toThrow(/slug_invalido: funcionalidade_slug/)
    }
  })
})

describe('pureza do módulo promotion-target (GF5)', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/features/promotion-target.ts', import.meta.url)), 'utf8')

  it('não importa node:fs, node:child_process nem pool/db (funções puras)', () => {
    const importLines = source.split('\n').filter(line => /^\s*import\b/.test(line))
    for (const line of importLines) {
      expect(line).not.toMatch(/from\s+['"]node:(fs|child_process)/)
      expect(line).not.toMatch(/from\s+['"].*(mysql|\/db|pool)/)
    }
    expect(importLines).toEqual([
      expect.stringMatching(/from\s+['"]\.\/feature-slug\.js['"]/),
    ])
  })

  it('reaproveita a validação da GF4: feature-slug.ts é puro (zero imports)', () => {
    const slugSource = readFileSync(fileURLToPath(new URL('../src/features/feature-slug.ts', import.meta.url)), 'utf8')
    expect(slugSource).not.toMatch(/^\s*import\b/m)
  })

  it('slug inválido gera erro antes de qualquer efeito (módulo sem I/O não toca disco)', () => {
    // Evidência comportamental: chamadas inválidas lançam e não produzem valor.
    expect(() => featureIntegrationResourceKey({ projectSlug: 'p', funcionalidadeSlug: 'a..b' })).toThrow(/slug_invalido/)
    expect(() => resolvePromotionTarget({ funcionalidadeId: 9, projectSlug: 'p', funcionalidadeSlug: 'bad name' })).toThrow(/slug_invalido/)
  })
})
