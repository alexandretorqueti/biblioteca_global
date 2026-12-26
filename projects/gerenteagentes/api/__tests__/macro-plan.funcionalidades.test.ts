// @vitest-environment node
/**
 * validarPlanoMacro — agrupamento por funcionalidades (task-p2-1363 / subtarefa 1).
 * Campo OPCIONAL `funcionalidades` no plano + slug opcional `funcionalidade` por tarefa;
 * contrato tudo-ou-nada quando presente; planos legados sem o campo permanecem válidos.
 */
import { describe, expect, it } from 'vitest';
import { PlanoMacroInvalidoError, validarPlanoMacro } from '../macro-plan';

/* eslint-disable @typescript-eslint/no-explicit-any -- helper de teste: matrizCobertura deriva o seq do objeto cru */

interface TarefaOpts {
  seq?: number;
  depende_de?: number[];
  executor?: 'biblioteca-global' | 'agente-projeto';
  funcionalidade?: string; // ausente = não declara o campo (legado)
}

function tarefa(opts: TarefaOpts = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    seq: opts.seq ?? 1,
    titulo: 'Tarefa',
    objetivo: 'Objetivo da tarefa',
    escopo: 'Escopo da tarefa',
    aceite: ['Critério de aceite'],
    requisitos: ['REQ-F-001'],
    executor: opts.executor ?? 'biblioteca-global',
    depende_de: opts.depende_de ?? [],
    auto_start: false,
    risco: 'baixo',
  };
  if (opts.funcionalidade !== undefined) base.funcionalidade = opts.funcionalidade;
  return base;
}

/** Plano mínimo válido. `funcionalidades` só é incluído quando informado. */
function plano(tarefas: Array<Record<string, unknown>>, funcionalidades?: unknown): Record<string, unknown> {
  const matrizCobertura = tarefas.map((t) => ({ req: 'REQ-F-001', cobertoPor: `tarefa:${(t as any).seq}` }));
  const value: Record<string, unknown> = {
    kind: 'plano',
    classificacaoSistema: 'misto',
    requerAgenteDedicado: true,
    requisitos: [{ id: 'REQ-F-001', texto: 'Requisito exemplo', origem: 'captacao', classificacao: 'crud' }],
    especificacaoCrud: { entidades: [] },
    tarefas,
    matrizCobertura,
    lacunasBiblioteca: [],
    riscos: [],
    foraDeFase: [],
  };
  if (funcionalidades !== undefined) value.funcionalidades = funcionalidades;
  return value;
}

/** Captura a mensagem da violação lançada por validarPlanoMacro. */
function capturaViolacao(value: unknown): string {
  try {
    validarPlanoMacro(value);
  } catch (error) {
    expect(error).toBeInstanceOf(PlanoMacroInvalidoError); // prefixo "plano_invalido:" garantido pela classe
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('esperava PlanoMacroInvalidoError e nenhum erro foi lançado');
}

describe('validarPlanoMacro — agrupamento por funcionalidades (opcional)', () => {
  it('plano legado sem o campo continua válido e devolve plano avulso (sem a chave no resultado)', () => {
    const validado = validarPlanoMacro(plano([tarefa()]));
    expect(validado.kind).toBe('plano');
    expect('funcionalidades' in validado).toBe(false);
    expect(validado.tarefas[0]).not.toHaveProperty('funcionalidade');
  });

  it('aceita plano com 1 funcionalidade e propaga o slug para todas as tarefas', () => {
    const validado = validarPlanoMacro(
      plano(
        [tarefa({ seq: 1, funcionalidade: 'cadastro-clientes' }), tarefa({ seq: 2, depende_de: [1], funcionalidade: 'cadastro-clientes' })],
        [{ slug: 'cadastro-clientes', nome: 'Cadastro de Clientes' }],
      ),
    );
    expect(validado.funcionalidades).toEqual([{ slug: 'cadastro-clientes', nome: 'Cadastro de Clientes' }]);
    expect(validado.tarefas.map((t) => t.funcionalidade)).toEqual(['cadastro-clientes', 'cadastro-clientes']);
  });

  it('aceita N funcionalidades (cada tarefa referencia exatamente uma declarada)', () => {
    const validado = validarPlanoMacro(
      plano(
        [
          tarefa({ seq: 1, funcionalidade: 'vitrine-produtos' }),
          tarefa({ seq: 2, depende_de: [1], funcionalidade: 'checkout-pagamentos' }),
          tarefa({ seq: 3, depende_de: [2], funcionalidade: 'relatorios-gerenciais' }),
        ],
        [
          { slug: 'vitrine-produtos', nome: 'Vitrine de Produtos' },
          { slug: 'checkout-pagamentos', nome: 'Checkout e Pagamentos' },
          { slug: 'relatorios-gerenciais', nome: 'Relatórios Gerenciais', descricao: 'Painéis e exportações.' },
        ],
      ),
    );
    // Normalizado na ordem da declaração do plano.
    expect(validado.funcionalidades?.map((f) => f.slug)).toEqual([
      'vitrine-produtos',
      'checkout-pagamentos',
      'relatorios-gerenciais',
    ]);
    expect(validado.tarefas.map((t) => t.funcionalidade)).toEqual([
      'vitrine-produtos',
      'checkout-pagamentos',
      'relatorios-gerenciais',
    ]);
  });

  it('descricao opcional é preservada quando presente; ausente não aparece no objeto normalizado', () => {
    const validado = validarPlanoMacro(
      plano(
        [tarefa({ seq: 1, funcionalidade: 'auth-login' })],
        [{ slug: 'auth-login', nome: 'Autenticação e Login', descricao: 'Fluxo completo com recuperação de senha.' }],
      ),
    );
    expect(validado.funcionalidades?.[0]).toEqual({ slug: 'auth-login', nome: 'Autenticação e Login', descricao: 'Fluxo completo com recuperação de senha.' });

    const semDescricao = validarPlanoMacro(plano([tarefa({ seq: 1, funcionalidade: 'sem-descricao' })], [{ slug: 'sem-descricao', nome: 'Sem Descrição' }]));
    expect(semDescricao.funcionalidades?.[0]).not.toHaveProperty('descricao');
  });

  it('rejeita tarefa apontando para slug inexistente (plano_invalido)', () => {
    const mensagem = capturaViolacao(
      plano([tarefa({ seq: 1, funcionalidade: 'nao-declarada' })], [{ slug: 'declarada', nome: 'Declarada' }]),
    );
    expect(mensagem).toMatch(/^plano_invalido:/);
    expect(mensagem).toContain('funcionalidade inexistente');
  });

  it('rejeita funcionalidade órfã (declarada sem nenhuma tarefa vinculada)', () => {
    const mensagem = capturaViolacao(
      plano(
        [tarefa({ seq: 1, funcionalidade: 'usada' })],
        [
          { slug: 'usada', nome: 'Usada' },
          { slug: 'orfa', nome: 'Órfã' },
        ],
      ),
    );
    expect(mensagem).toMatch(/^plano_invalido:/);
    expect(mensagem).toContain('órfã');
  });

  it('rejeita slug duplicado na lista de funcionalidades', () => {
    const mensagem = capturaViolacao(
      plano(
        [tarefa({ seq: 1, funcionalidade: 'duplicado' })],
        [
          { slug: 'duplicado', nome: 'Primeira' },
          { slug: 'duplicado', nome: 'Segunda' },
        ],
      ),
    );
    expect(mensagem).toMatch(/^plano_invalido:/);
    expect(mensagem).toContain('funcionalidade duplicada');
  });

  it.each([['Cadastro'], ['cadastro_clientes'], ['-leading-hifen'], ['trailing-'], ['slug com espaco']])(
    'rejeita slug fora do padrão kebab-case (%s)',
    (slugInvalido) => {
      // Tarefa referencia o mesmo slug inválido para isolar a violação no padrão.
      const mensagem = capturaViolacao(plano([tarefa({ seq: 1, funcionalidade: slugInvalido })], [{ slug: slugInvalido, nome: 'Qualquer' }]));
      expect(mensagem).toMatch(/^plano_invalido:/);
      expect(mensagem).toContain('kebab-case');
    },
  );

  it('rejeita lista de funcionalidades vazia quando há referência nas tarefas (nenhuma tarefa pode referenciar)', () => {
    const mensagem = capturaViolacao(plano([tarefa({ seq: 1, funcionalidade: 'x' })], []));
    expect(mensagem).toMatch(/^plano_invalido:/);
    expect(mensagem).toContain('inexistente');
  });

  it('rejeita nome vazio de funcionalidade', () => {
    const mensagem = capturaViolacao(
      plano([tarefa({ seq: 1, funcionalidade: 'sem-nome' })], [{ slug: 'sem-nome', nome: '' }]),
    );
    expect(mensagem).toMatch(/^plano_invalido:/);
    expect(mensagem).toContain('nome é obrigatório');
  });

  it('rejeita nome com mais de 200 caracteres', () => {
    const mensagem = capturaViolacao(
      plano([tarefa({ seq: 1, funcionalidade: 'nome-grande' })], [{ slug: 'nome-grande', nome: 'x'.repeat(201) }]),
    );
    expect(mensagem).toMatch(/^plano_invalido:/);
    expect(mensagem).toContain('200');
  });

  it('rejeita mistura com/sem o campo funcionalidade entre as tarefas (contrato tudo-ou-nada)', () => {
    const mensagem = capturaViolacao(
      plano(
        [tarefa({ seq: 1, funcionalidade: 'agrupada' }), tarefa({ seq: 2, depende_de: [1] })], // seq 2 sem o campo
        [{ slug: 'agrupada', nome: 'Agrupada' }],
      ),
    );
    expect(mensagem).toMatch(/^plano_invalido:/);
    expect(mensagem).toContain('tudo-ou-nada');
  });

  it('slug válido aceita números e hífens entre segmentos alfanuméricos (padrão feature-slug)', () => {
    const validado = validarPlanoMacro(
      plano([tarefa({ seq: 1, funcionalidade: 'v2-checkout-pagamentos-3' })], [{ slug: 'v2-checkout-pagamentos-3', nome: 'V2 Checkout Pagamentos 3' }]),
    );
    expect(validado.funcionalidades?.[0]?.slug).toBe('v2-checkout-pagamentos-3');
  });

  it('lista `funcionalidades` declarada mas nenhuma tarefa referenciando → permanece válida (comportamento atual — avulso)', () => {
    // O contrato tudo-ou-nada rege o CAMPO nas tarefas; a lista isoladamente não
    // obriga vínculo. Regressão do comportamento legado com JSON aditivo presente.
    const validado = validarPlanoMacro(plano([tarefa()], []));
    expect(validado.kind).toBe('plano');
  });

  it('todas as violações novas produzem PlanoMacroInvalidoError prefixado "plano_invalido:"', () => {
    const valores: unknown[] = [
      plano([tarefa({ seq: 1, funcionalidade: 'x' })], []), // referência sem declaração correspondente
      plano(
        [tarefa({ seq: 1, funcionalidade: 'a' }), tarefa({ seq: 2, depende_de: [1] })],
        [{ slug: 'a', nome: 'A' }],
      ), // mistura tudo-ou-nada
      plano([tarefa({ seq: 1, funcionalidade: 'dup' })], [
        { slug: 'dup', nome: 'Um' },
        { slug: 'dup', nome: 'Dois' },
      ]), // duplicado (alcança antes da órfã)
    ];
    for (const valor of valores) {
      let lancado: unknown;
      try {
        validarPlanoMacro(valor);
      } catch (error) {
        lancado = error;
      } finally {
        expect(lancado).toBeInstanceOf(PlanoMacroInvalidoError);
        expect((lancado as Error).message.startsWith('plano_invalido:')).toBe(true);
      }
    }
  });

  it('rejeita entrada não-objeto na lista de funcionalidades e campo `funcionalidades` que não é array quando referenciado', () => {
    const mensagemEntrada = capturaViolacao(plano([tarefa({ seq: 1, funcionalidade: 'x' })], ['nao-e-objeto']));
    expect(mensagemEntrada).toMatch(/^plano_invalido:/);

    const mensagemNaoArray = capturaViolacao(plano([tarefa({ seq: 1, funcionalidade: 'x' })], { slug: 'x' }));
    expect(mensagemNaoArray).toMatch(/^plano_invalido:/);
  });

  it('aceita plano com tarefas avulsas E lista declarada vazia/ausente sem alterar o resultado (regressão)', () => {
    // Regra "comportamento idêntico ao atual" — sem referência em tarefa, a saída
    // do validador permanece byte-a-byte igual à de antes da extensão.
    const base = validarPlanoMacro(plano([tarefa()]));
    const comListaVazia = validarPlanoMacro(plano([tarefa()], []));
    expect(comListaVazia.funcionalidades).toBeUndefined();
    expect(base.tarefas[0]).not.toHaveProperty('funcionalidade');
  });
});
