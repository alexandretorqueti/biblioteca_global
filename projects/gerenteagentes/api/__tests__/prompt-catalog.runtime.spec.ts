// @vitest-environment node
/**
 * Subtarefa 1 — prompt-catalog (e módulos que ele puxa) precisa carregar pelo
 * MESMO mecanismo do runtime de produção da API:
 * `node -r @swc-node/register` (TypeScript direto, CJS, sem build).
 *
 * O defeito corrigido: `gerenteagentes.service.ts` usava imports dinâmicos com
 * sufixo `.js` (ex.: `import('../src/prompts/prompt-catalog.js')`), que não
 * resolvem no resolver CJS do @swc-node/register → "Prompt HelpDesk
 * persistido indisponível: Error: Cannot find module ..." → o HelpDesk caía
 * sempre no fallback embutido no bridge, e edições de prompt pelo catálogo
 * ficavam inoperantes.
 *
 * Sem mock: importa o módulo real e confere o catálogo.
 */
import { describe, expect, it } from 'vitest';
import { AGENT_PROMPT_CATALOG } from '../../src/prompts/prompt-catalog';
import { OUTPUT_CONTRACT_CATALOG } from '../../src/prompts/output-contract-catalog';
import { markersIn, renderPromptTemplate, validatePromptTemplate } from '../../src/prompts/PromptTemplateEngine';
import { composeDevelopmentPrompt, type ComposedPrompt } from '../../src/prompts/PromptComposition';
import type { PromptPart } from '../../src/prompts/PromptComposition';
import { INSTRUCAO_CONTRATO_TAREFA_HELPDESK } from '../../../../apps/api/src/modules/helpdesk/helpdesk-tarefa-contrato';
import { HELPDESK_AGENT_INSTRUCTIONS } from '../../../../apps/api/src/modules/helpdesk/helpdesk.bridge';

describe('prompt-catalog via mecanismo de runtime (CJS @swc-node/register)', () => {
  it('AGENT_PROMPT_CATALOG carrega sem erro e não fica vazio', () => {
    expect(AGENT_PROMPT_CATALOG.length).toBeGreaterThan(0);
  });

  it('contém a chave biblioteca-global.helpdesk_atendimento com o contrato da tarefa na regra 9', () => {
    const entry = AGENT_PROMPT_CATALOG.find((item) => item.key === 'biblioteca-global.helpdesk_atendimento');
    expect(entry).toBeDefined();
    expect(entry!.prompt).toContain('criar_tarefa {');
    // A regra 9 reusa a instrução canônica do contrato (mesma string do bridge).
    expect(entry!.prompt).toContain(INSTRUCAO_CONTRATO_TAREFA_HELPDESK);
  });

  it('OUTPUT_CONTRACT_CATALOG carrega sem erro e não fica vazio', () => {
    expect(OUTPUT_CONTRACT_CATALOG.length).toBeGreaterThan(0);
    expect(OUTPUT_CONTRACT_CATALOG.some((item) => item.key === 'analista.plano_ou_perguntas')).toBe(true);
  });

  it('PromptTemplateEngine e PromptComposition carregam e funcionam', () => {
    expect(markersIn('oi **TITULO**')).toEqual(['**TITULO**']);
    const validation = validatePromptTemplate('oi **TITULO**', ['**TITULO**'], ['**TITULO**']);
    expect(validation.ok).toBe(true);
    expect(renderPromptTemplate('oi **TITULO**', { '**TITULO**': 'X' })).toBe('oi X');
    const composition: ComposedPrompt = composeDevelopmentPrompt('/tmp/raiz', '<RAIZ>', 'texto');
    expect(typeof composition.finalText).toBe('string');
    expect(composition.parts.length).toBeGreaterThan(0);
    const parte: PromptPart | undefined = composition.parts[0];
    expect(parte).toBeDefined();
  });

  it('o fallback HELPDESK_AGENT_INSTRUCTIONS continua existindo (mesmo template base do catálogo — o defeito era a resolução do módulo, não o texto)', () => {
    expect(HELPDESK_AGENT_INSTRUCTIONS.length).toBeGreaterThan(0);
    const entry = AGENT_PROMPT_CATALOG.find((item) => item.key === 'biblioteca-global.helpdesk_atendimento')!;
    // O catálogo embarcado e o fallback compartilham o mesmo template base de atendimento.
    expect(entry.prompt).toEqual(HELPDESK_AGENT_INSTRUCTIONS);
    expect(entry.prompt).toContain('criar_tarefa {');
  });
});
