// @vitest-environment node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  MAX_DEV_UNCERTAINTY_ITEMS,
  MAX_DEV_UNCERTAINTY_ITEM_LENGTH,
  PONTOS_DE_INCERTEZA_HEADER,
  parseDevUncertaintySection,
} from '../src/review/devUncertainty.js'

describe('parseDevUncertaintySection — forma principal (bullets)', () => {
  it('extrai seção com vários itens acentuados antes de ::DONE::', () => {
    const resposta = [
      'Implementei o normalizador com cache LRU e os testes unitários.',
      'PONTOS_DE_INCERTEZA:',
      '- Não tenho certeza se a chave de cache deveria incluir o tenant',
      '- O timeout de 30s pode ser conservador demais para ambientes lentos',
      '- A migração 0118 pode conflitar com a branch paralela',
      '::DONE::',
    ].join('\n')

    expect(parseDevUncertaintySection(resposta)).toEqual([
      'Não tenho certeza se a chave de cache deveria incluir o tenant',
      'O timeout de 30s pode ser conservador demais para ambientes lentos',
      'A migração 0118 pode conflitar com a branch paralela',
    ])
  })

  it('aceita cabeçalho com ":" final e maiúsculas/minúsculas livres', () => {
    const a = 'cabeçalho com dois-pontos\nPONTOS_DE_INCERTEZA:\n- um\n- dois\n::DONE::'
    const b = 'cabeçalho sem dois-pontos\nPONTOS_DE_INCERTEZA\n- um\n- dois\n::DONE::'
    const c = 'cabeçalho minúsculo\npontos_de_incerteza:\n- um\n::DONE::'
    expect(parseDevUncertaintySection(a)).toEqual(['um', 'dois'])
    expect(parseDevUncertaintySection(b)).toEqual(['um', 'dois'])
    expect(parseDevUncertaintySection(c)).toEqual(['um'])
  })

  it('aceita bullets com "*" e faz trim dos itens', () => {
    const resposta = 'PONTOS_DE_INCERTEZA:\n*  item com espaços à esquerda   \n* outro'
    expect(parseDevUncertaintySection(resposta)).toEqual(['item com espaços à esquerda', 'outro'])
  })

  it('seção seguida de ::DONE:: ::NO_CHANGES:: encerra na linha de marcadores', () => {
    const resposta = ['PONTOS_DE_INCERTEZA:', '- ponto alfa', '- ponto beta', '::DONE:: ::NO_CHANGES::'].join('\n')
    expect(parseDevUncertaintySection(resposta)).toEqual(['ponto alfa', 'ponto beta'])
  })

  it('seção termina em linha vazia', () => {
    const resposta = 'PONTOS_DE_INCERTEZA:\n- ponto A\n\noutra seção qualquer\n- ponto B'
    expect(parseDevUncertaintySection(resposta)).toEqual(['ponto A'])
  })

  it('seção termina em novo cabeçalho de seção', () => {
    const resposta = 'PONTOS_DE_INCERTEZA:\n- ponto A\n::OUTRO_SECTION::\n- ponto B'
    expect(parseDevUncertaintySection(resposta)).toEqual(['ponto A'])
  })

  it('aceita o parser no formato CRLF', () => {
    const resposta = 'PONTOS_DE_INCERTEZA:\r\n- ponto A\r\n- ponto B\r\n::DONE::'
    expect(parseDevUncertaintySection(resposta)).toEqual(['ponto A', 'ponto B'])
  })
})

describe('parseDevUncertaintySection — forma secundária (inline ";")', () => {
  it('extrai itens separados por ";" na própria linha do cabeçalho', () => {
    const resposta = 'PONTOS_DE_INCERTEZA: ponto A; ponto B; ponto C\n::DONE::'
    expect(parseDevUncertaintySection(resposta)).toEqual(['ponto A', 'ponto B', 'ponto C'])
  })

  it('inline com espaços e itens vazios é normalizado', () => {
    const resposta = 'PONTOS_DE_INCERTEZA:  a ;  b ; ; c  \n::DONE::'
    expect(parseDevUncertaintySection(resposta)).toEqual(['a', 'b', 'c'])
  })
})

describe('parseDevUncertaintySection — negativos', () => {
  it('resposta sem seção retorna [] sem lançar', () => {
    expect(parseDevUncertaintySection('Trabalho concluído.\n::DONE::')).toEqual([])
    expect(parseDevUncertaintySection('')).toEqual([])
    expect(parseDevUncertaintySection('\n\n')).toEqual([])
  })

  it('cabeçalho sem itens retorna []', () => {
    expect(parseDevUncertaintySection('PONTOS_DE_INCERTEZA:\n::DONE::')).toEqual([])
    expect(parseDevUncertaintySection('PONTOS_DE_INCERTEZA:\n\n::DONE::')).toEqual([])
    expect(parseDevUncertaintySection('PONTOS_DE_INCERTEZA:')).toEqual([])
    expect(parseDevUncertaintySection('PONTOS_DE_INCERTEZA:\nlinha sem bullet\n::DONE::')).toEqual([])
  })

  it('linha contendo a palavra fora do início da linha não é cabeçalho', () => {
    expect(parseDevUncertaintySection('Veja PONTOS_DE_INCERTEZA: acima\n- falso item')).toEqual([])
  })

  it('entrada não-string retorna [] sem lançar', () => {
    expect(parseDevUncertaintySection(undefined as unknown as string)).toEqual([])
    expect(parseDevUncertaintySection(null as unknown as string)).toEqual([])
    expect(parseDevUncertaintySection(42 as unknown as string)).toEqual([])
  })
})

describe('presença da seção não interfere os marcadores ::DONE::/::NO_CHANGES::', () => {
  it('as regex existentes continuam detectando os marcadores em resposta com a seção', () => {
    const donePattern = /::DONE::/i
    const noChangesPattern = /::NO_CHANGES::/i
    const resposta = [
      'PONTOS_DE_INCERTEZA:',
      '- ponto alfa',
      '- ponto beta',
      '::DONE:: ::NO_CHANGES::',
    ].join('\n')
    expect(donePattern.test(resposta)).toBe(true)
    expect(noChangesPattern.test(resposta)).toBe(true)
    // A última linha de marcadores é detectada como linha de marcador pelo parser.
    const lines = resposta.split('\n')
    const lastMarkerLine = lines[lines.length - 1]
    expect(donePattern.test(lastMarkerLine)).toBe(true)
    expect(noChangesPattern.test(lastMarkerLine)).toBe(true)
    // O parser extrai só os itens legítimos; a linha de marcadores encerra a seção.
    expect(parseDevUncertaintySection(resposta)).toEqual(['ponto alfa', 'ponto beta'])
  })
})

describe('teto de 20 itens / 400 caracteres por item', () => {
  it('descarta itens excedentes além de 20 (forma bullets)', () => {
    const resposta = 'PONTOS_DE_INCERTEZA:\n' + Array.from({ length: 30 }, (_, i) => `- ponto ${i + 1}`).join('\n')
    const parsed = parseDevUncertaintySection(resposta)
    expect(parsed).toHaveLength(MAX_DEV_UNCERTAINTY_ITEMS)
    expect(parsed[0]).toBe('ponto 1')
    expect(parsed[19]).toBe('ponto 20')
  })

  it('descarta itens excedentes além de 20 na forma inline', () => {
    const inline = Array.from({ length: 30 }, (_, i) => `ponto ${i + 1}`).join('; ')
    const parsed = parseDevUncertaintySection(`PONTOS_DE_INCERTEZA: ${inline}`)
    expect(parsed).toHaveLength(MAX_DEV_UNCERTAINTY_ITEMS)
    expect(parsed[19]).toBe('ponto 20')
  })

  it('corta item com mais de 400 caracteres', () => {
    const resposta = `PONTOS_DE_INCERTEZA:\n- ${'x'.repeat(500)}\n- ok`
    const parsed = parseDevUncertaintySection(resposta)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toHaveLength(MAX_DEV_UNCERTAINTY_ITEM_LENGTH)
    expect(parsed[0]).toBe('x'.repeat(400))
    expect(parsed[1]).toBe('ok')
  })
})

describe('módulo PURO — guarda estática de imports', () => {
  it('devUncertainty.ts não importa banco/rede/fs/relógio/outros módulos', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/review/devUncertainty.ts', import.meta.url)), 'utf-8')
    expect(src).not.toMatch(/^\s*import\s/m)
    expect(src).not.toMatch(/require\s*\(/)
    for (const forbidden of ['node:fs', 'node:net', 'mysql', 'drizzle', 'amqplib', 'Date', 'Math.random', 'setTimeout']) {
      expect(src).not.toContain(forbidden)
    }
  })

  it('não muta o texto de entrada (sem side effects no argumento)', () => {
    const resposta = 'PONTOS_DE_INCERTEZA:\n- a\n- b\n::DONE::'
    const snapshot = resposta
    parseDevUncertaintySection(resposta)
    expect(resposta).toBe(snapshot)
  })

  it('a constante do protocolo expõe o nome canônico', () => {
    expect(PONTOS_DE_INCERTEZA_HEADER).toBe('PONTOS_DE_INCERTEZA')
  })
})
