// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { truncateResultadoUtf8, RESULTADO_MAX_BYTES } from '../src/shared/utf8Truncate.js'

// ---------------------------------------------------------------------------
// Regressão (2026-12-07, subtarefa 1902 / tarefa 1206): a recuperação de
// sessão DEV persistia a resposta final crua em `subtarefas.resultado` (TEXT,
// 65535 BYTES). Resposta >64KB com acentuação PT-BR derrubava o UPDATE com
// "Data too long for column 'resultado'" em loop, a sessão nunca fechava e a
// capacidade de desenvolvimento do projeto ficava ocupada por zumbi.
// `slice(0, N)` não resolve: conta caracteres, não bytes.
// ---------------------------------------------------------------------------

describe('truncateResultadoUtf8', () => {
  it('retorna null para null/undefined e preserva valores curtos', () => {
    expect(truncateResultadoUtf8(null)).toBeNull()
    expect(truncateResultadoUtf8(undefined)).toBeNull()
    const curto = 'Timeout global do worker após 3600s — requeue automático.'
    expect(truncateResultadoUtf8(curto)).toBe(curto)
  })

  it('corta ASCII grande respeitando o limite de bytes', () => {
    const out = truncateResultadoUtf8('a'.repeat(120_000))!
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(RESULTADO_MAX_BYTES)
    expect(out).toContain('início e fim preservados')
  })

  it('caso real: 100KB de PT-BR acentuado nunca excede 65535 bytes nem gera UTF-8 inválido', () => {
    const corpo = 'Ação comçução ãõé – “aspas” ✓ emoji 🤖🚀 caixa │─┤ '.repeat(4000)
    expect(Buffer.byteLength(corpo, 'utf8')).toBeGreaterThan(65_535)
    const out = truncateResultadoUtf8(corpo)!
    const bytes = Buffer.byteLength(out, 'utf8')
    expect(bytes).toBeLessThanOrEqual(RESULTADO_MAX_BYTES)
    // round-trip perfeito = nenhuma sequência UTF-8 partida ao meio
    expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out)
    expect(out).not.toContain('\uFFFD')
  })

  it('preserva marcadores de conclusão da última linha (::DONE:: / ::NO_CHANGES::)', () => {
    const resposta = `${'conteúdo '.repeat(20_000)}\nRelatório final\n::DONE:: ::NO_CHANGES::`
    const out = truncateResultadoUtf8(resposta)!
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(RESULTADO_MAX_BYTES)
    expect(out.trimEnd().endsWith('::DONE:: ::NO_CHANGES::')).toBe(true)
  })

  it('não divide surrogate pairs de emoji no limite', () => {
    // emoji de 4 bytes atravessando exatamente a fronteira de corte
    const prefixo = 'x'.repeat(RESULTADO_MAX_BYTES - 10)
    const out = truncateResultadoUtf8(`${prefixo}${'🤖🚀🦄'.repeat(10)}`)!
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(RESULTADO_MAX_BYTES)
    expect(out).not.toContain('\uFFFD')
  })

  it('respeita orçamento menor customizado mantendo início e fim', () => {
    const resposta = 'INÍCIO'.padEnd(500, '.') + 'FIM'
    const out = truncateResultadoUtf8(resposta, 200)!
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(200)
    expect(out.startsWith('INÍCIO')).toBe(true)
    expect(out.endsWith('FIM')).toBe(true)
  })

  it('orçamento minúsculo faz corte duro sem UTF-8 inválido', () => {
    const out = truncateResultadoUtf8('ç🤖'.repeat(500), 8)!
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(8)
    expect(out).not.toContain('\uFFFD')
  })
})

describe('guarda estática — todas as escritas em subtarefas.resultado usam o truncate', () => {
  const sources = [
    '../src/execution/DevelopmentExecutionRepository.ts',
    '../src/execution/SubtaskTerminalFailureBlocker.ts',
  ] as const

  for (const rel of sources) {
    it(`${rel}: nenhum UPDATE parametrizado em resultado sem truncateResultadoUtf8`, async () => {
      const code = await readFile(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
      const updates = code.match(/UPDATE subtarefas[\s\S]{0,200}?resultado\s*=\s*\?/g) ?? []
      expect(updates.length).toBeGreaterThan(0)
      // Cada placeholder `resultado = ?` exige um truncateResultadoUtf8( no arquivo.
      const parametrizados = (code.match(/resultado\s*=\s*\?/g) ?? []).length
      const wraps = (code.match(/truncateResultadoUtf8\(/g) ?? []).length
      expect(wraps).toBeGreaterThanOrEqual(parametrizados)
    })
  }
})
