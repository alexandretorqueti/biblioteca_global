// @vitest-environment node
/**
 * externalIdOrigemSlug (roteador-macro-executor-projeto-20261215, subtarefa 3):
 * fallback de origem para linhas históricas sem `tarefas.origem_projeto_id`.
 * Formatos canônicos do materializador/setup: `macro-<slug>-<n>` e `setup-<slug>`.
 */
import { describe, expect, it } from 'vitest';
import { externalIdOrigemSlug } from '../macro-plan';

describe('externalIdOrigemSlug', () => {
  it('deriva o slug de macro-<slug>-<n> (caso NicaPetShop: macro-nicapetshop-1)', () => {
    expect(externalIdOrigemSlug('macro-nicapetshop-1')).toBe('nicapetshop');
    expect(externalIdOrigemSlug('macro-nicapetshop-12')).toBe('nicapetshop');
  });

  it('preserva slug com hífens (macro-<slug>-<n> é greedy até o último -<n>)', () => {
    expect(externalIdOrigemSlug('macro-minha-loja-virtual-3')).toBe('minha-loja-virtual');
  });

  it('deriva o slug de setup-<slug> (setup histórico no projeto do executor)', () => {
    expect(externalIdOrigemSlug('setup-nicapetshop')).toBe('nicapetshop');
  });

  it('retorna null para external_id que não carrega origem macro/setup', () => {
    expect(externalIdOrigemSlug('task-biblioteca-10')).toBeNull();
    expect(externalIdOrigemSlug('task-1')).toBeNull();
    expect(externalIdOrigemSlug('macro-nicapetshop')).toBeNull(); // sem -<n>
    expect(externalIdOrigemSlug('macro-nicapetshop-x')).toBeNull(); // <n> não numérico
    expect(externalIdOrigemSlug('')).toBeNull();
    expect(externalIdOrigemSlug(null)).toBeNull();
    expect(externalIdOrigemSlug(undefined)).toBeNull();
  });
});
