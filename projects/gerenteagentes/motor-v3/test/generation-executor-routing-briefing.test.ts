/**
 * Ensino do roteamento executor × projeto no prompt de geração do plano macro
 * (incidente NicaPetShop 2026-12-16, geracoes_projeto #12; regra MEMORY
 * 7510a9b9 — o contrato precisa ser ensinado em TODOS os caminhos de prompt).
 *
 * Cobre os dois caminhos exigidos pela subtarefa:
 * 1. template default do catálogo (`geracao.plano_macro_projeto`) — a regra
 *    vive no corpo do template e o adendo determinístico NÃO duplica;
 * 2. template gerenciado customizado sem a regra — o addendum é aplicado na
 *    montagem (`ManagedGenerationPromptResolver.resolve`).
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  ManagedGenerationPromptResolver,
  type GenerationPromptInput,
} from '../src/generation/GenerationPromptResolver.js'
import {
  applyExecutorRoutingAddendum,
  buildExecutorRoutingBriefing,
  executorRoutingProtocolGuard,
} from '../src/shared/executorRoutingBriefing.js'

const SENTINELA = 'EXECUTOR DEFINE QUEM EXECUTA, NUNCA O PROJETO DONO DA TAREFA'
const ocorrencias = (text: string) => text.split(SENTINELA).length - 1

const input: GenerationPromptInput = {
  nome: 'NicaPetShop',
  slug: 'nicapetshop',
  especificacao: 'SPEC',
  descricao: 'DESC',
  catalogoCrud: 'CATALOGO',
  docs: 'DOCS',
  chat: 'CHAT',
  feedback: 'FB',
}

function poolComTemplate(texto: string, instrucoes = 'Responda com JSON único (plano|perguntas).') {
  return {
    query: async () => [[{ texto, instrucoes }], []],
  } as unknown as Pool
}

/** Extrai o template literal da entrada `geracao.plano_macro_projeto` no catálogo
 * (mesma técnica do snapshot gerado; o template não usa interpolações nem backticks). */
async function templateDefaultDoCatalogo(): Promise<string> {
  const catalogPath = fileURLToPath(new URL('../../src/prompts/prompt-catalog.ts', import.meta.url))
  const source = await readFile(catalogPath, 'utf8')
  const keyIdx = source.indexOf('key: "geracao.plano_macro_projeto"')
  if (keyIdx < 0) throw new Error('entrada não encontrada no catálogo')
  const marker = 'prompt: `'
  const start = source.indexOf(marker, keyIdx)
  if (start < 0) throw new Error('prompt template não encontrado no catálogo')
  const begin = start + marker.length
  const end = source.indexOf('`,', begin)
  if (end < 0) throw new Error('fechamento do template literal não encontrado')
  return source.slice(begin, end)
}

describe('Briefing canônico executor × projeto (executorRoutingBriefing)', () => {
  it('ensina executor≠projeto, monorepo vs standalone e setup como bootstrap no projeto biblioteca-global', () => {
    const bloco = buildExecutorRoutingBriefing().join('\n')
    expect(bloco).toContain(SENTINELA)
    expect(bloco).toContain('Monorepo')
    expect(bloco).toContain('Standalone')
    expect(bloco).toContain('pertencem sempre ao projeto planejado')
    expect(bloco).toContain('setup')
    expect(bloco).toContain('bootstrap')
    expect(bloco).toContain('biblioteca-global')
  })

  it('guard é conservador: não repete o que o texto já ensina (case-insensitive)', () => {
    expect(executorRoutingProtocolGuard(`Blá blá ${SENTINELA.toLowerCase()} blá`)).toEqual([])
    expect(executorRoutingProtocolGuard('nada sobre roteamento')).toHaveLength(
      buildExecutorRoutingBriefing().length,
    )
  })

  it('aplicação é idempotente — aplicar duas vezes não duplica o bloco', () => {
    const umaVez = applyExecutorRoutingAddendum('TEMPLATE SEM A REGRA')
    const duasVezes = applyExecutorRoutingAddendum(umaVez)
    expect(duasVezes).toBe(umaVez)
    expect(ocorrencias(duasVezes)).toBe(1)
  })
})

describe('ManagedGenerationPromptResolver — adendum determinístico nos dois caminhos', () => {
  it('caminho default: template do catálogo ensina no corpo e o prompt final NÃO duplica a regra', async () => {
    const template = await templateDefaultDoCatalogo()
    // O corpo do default ensina a regra (catálogo é a fonte do seed).
    expect(template).toContain(SENTINELA)

    const resolved = await new ManagedGenerationPromptResolver(poolComTemplate(template)).resolve(input)

    // O corpo do catálogo ensina a regra (passo 4 e REGRAS) e o adendo NÃO é
    // acrescentado — o título exclusivo do bloco canônico não deve aparecer.
    expect(ocorrencias(resolved.text)).toBe(2)
    expect(resolved.text).not.toContain('(regra canônica do Motor)')
    expect(resolved.text).toMatch(/ROTEAMENTO executor × projeto/)
    expect(resolved.text).toMatch(/Monorepo[\s\S]*Standalone/)
    expect(resolved.text).toContain('A tarefa de setup fica no projeto biblioteca-global como bootstrap')
    // Sanidade de montagem: marcadores renderizados e contrato injetado.
    expect(resolved.text).toContain('NicaPetShop')
    expect(resolved.text).toContain('Responda com JSON único (plano|perguntas).')
    expect(resolved.text).not.toContain('**CONTRATOSAIDA**')
  })

  it('caminho gerenciado customizado sem a regra: addendum determinístico é anexado', async () => {
    const templateCustom = 'Gere o plano macro do projeto **NOME** (**SLUG**). Spec: **ESPECIFICACAO** **CONTRATOSAIDA**'
    const resolved = await new ManagedGenerationPromptResolver(poolComTemplate(templateCustom)).resolve(input)

    expect(ocorrencias(resolved.text)).toBe(1)
    expect(resolved.text).toContain('== ROTEAMENTO executor × projeto (regra canônica do Motor) ==')
    expect(resolved.text).toContain('executor" de cada tarefa macro aceita apenas "biblioteca-global" ou "agente-projeto"')
    expect(resolved.text).toContain('Monorepo')
    expect(resolved.text).toContain('Standalone')
    expect(resolved.text).toContain('bootstrap')
    // A montagem original não é prejudicada (contrato injetado no marcador).
    expect(resolved.text).toContain('Gere o plano macro do projeto NicaPetShop (nicapetshop). Spec: SPEC')
    expect(resolved.text).toContain('Responda com JSON único (plano|perguntas).')
    expect(resolved.text).not.toContain('**CONTRATOSAIDA**')
  })

  it('caminho gerenciado customizado que já ensina a regra: nenhuma linha é acrescentada', async () => {
    const templateEnsina = `Planeje o projeto **SLUG** lembrando: ${SENTINELA}.\n**CONTRATOSAIDA**`
    const resolved = await new ManagedGenerationPromptResolver(poolComTemplate(templateEnsina)).resolve(input)
    expect(ocorrencias(resolved.text)).toBe(1)
    expect(resolved.text).not.toContain('== ROTEAMENTO executor × projeto (regra canônica do Motor) ==')
  })
})
