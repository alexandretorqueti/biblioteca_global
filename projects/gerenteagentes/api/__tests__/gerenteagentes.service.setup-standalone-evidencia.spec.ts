// @vitest-environment node
/**
 * task-p2-1429 (subtarefa 2/2537) — paridade missão×gate da evidência standalone.
 *
 * A missão de setup standalone embute um EXEMPLO de evidência JSON obrigatória.
 * Este spec extrai esse exemplo do texto gerado e o submete ao gate canônico da
 * subtarefa 1 (validateSetupCompletion/validateProjectSetupEvidence), provando
 * que o contrato ensinado ao DEV é aceito pelo gate:
 * - deploy_kind='manual': exemplo SEM smoke_test → aprovado com
 *   origem='setup_standalone_sem_ambiente';
 * - deploy_kind='script' (deploy próprio): exemplo COM smoke_test → aprovado.
 *
 * Padrão "espelho fiel" já usado em deploy-bloco-paridade.spec.ts: só o teste
 * importa motor-v3; a API não depende do motor em runtime.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';

import { GerenteAgentesService } from '../gerenteagentes.service';
import {
  SETUP_STANDALONE_EVIDENCE_ORIGIN,
  validateProjectSetupEvidence,
  validateSetupCompletion,
} from '../../motor-v3/src/setup/ProjectSetupGate.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => {
      throw new Error('ENOENT');
    }),
  };
});

const PROJETO = {
  id: 19,
  slug: 'painel',
  nome: 'Painel',
  descricao: 'Painel standalone fora da biblioteca.',
  especificacao: null,
};

function criarService(): GerenteAgentesService {
  const config = { get: (_key: string) => undefined } as unknown as ConfigService;
  return new GerenteAgentesService(
    { obter: () => Promise.resolve({}) } as never,
    {} as never,
    {} as never,
    config,
  );
}

type ServicoPrivado = {
  montarMissaoSetup: (
    projeto: unknown,
    plataformaProjetoId: number,
    plano: null,
    config: unknown,
    estado?: null,
  ) => string;
};

function missaoStandalone(config: Record<string, unknown>): string {
  return (criarService() as unknown as ServicoPrivado).montarMissaoSetup(PROJETO, 19, null, {
    layout: 'standalone',
    repoPath: '/data/workspace/projects/painel',
    branchTrabalho: 'base-desenvolvimento',
    gitRemote: 'git@github.com:global/painel.git',
    buildCommand: 'npm run build',
    unitTestCommand: 'npm test',
    ...config,
  });
}

/** Extrai o bloco JSON de evidência embutido no texto da missão. */
function evidenciaDaMissao(missao: string): unknown {
  const linha = missao
    .split('\n')
    .find((l) => l.trim().startsWith('{"checklist"'));
  expect(linha, 'missão deve embutir o exemplo de evidência JSON').toBeTruthy();
  return JSON.parse(linha!.trim());
}

describe('missão setup standalone — evidência de exemplo aceita pelo gate (task-p2-1429/2537)', () => {
  it('deploy_kind=manual: exemplo sem smoke passa no gate e carrega origem canônica', () => {
    const missao = missaoStandalone({ deployKind: 'manual' });
    const evidencia = evidenciaDaMissao(missao);

    const resultado = validateProjectSetupEvidence(evidencia, 'standalone', 'manual');
    expect(resultado.ok).toBe(true);
    if (resultado.ok) {
      expect(resultado.evidence.origem).toBe(SETUP_STANDALONE_EVIDENCE_ORIGIN);
    }
    // O exemplo não pode pedir smoke quando o gate o dispensa.
    expect(evidencia).not.toHaveProperty('smoke_test');
    // Gates condicionais presentes no exemplo (comandos cadastrados).
    expect((evidencia as { gates: Record<string, unknown> }).gates).toEqual(
      expect.objectContaining({
        build: expect.objectContaining({ command: 'npm run build', exit_code: 0 }),
        unit_test: expect.objectContaining({ command: 'npm test', exit_code: 0 }),
      }),
    );
  });

  it('deploy_kind ausente → missão mantém exigência de smoke (paridade com o gate, que só dispensa manual) e exemplo é aceito', () => {
    const missao = missaoStandalone({ deployKind: null });
    const evidencia = evidenciaDaMissao(missao);

    // O gate só dispensa smoke quando deploy_kind='manual' explícito; a missão
    // nunca ensina evidência sem smoke para deploy_kind diferente.
    expect(missao).toContain("não está em deploy_kind='manual'");
    expect(missao).not.toContain('NÃO produza smoke_test');
    expect(evidencia).toHaveProperty('smoke_test');
    const resultado = validateProjectSetupEvidence(evidencia, 'standalone', null);
    expect(resultado.ok).toBe(true);
  });

  it('deploy_kind=script (deploy não-manual): exemplo com smoke_test 2xx passa no gate', () => {
    const missao = missaoStandalone({ deployKind: 'script' });
    const evidencia = evidenciaDaMissao(missao);

    expect(missao).toContain("não está em deploy_kind='manual' (valor: script)");
    expect(evidencia).toHaveProperty('smoke_test');
    const resultado = validateProjectSetupEvidence(evidencia, 'standalone', 'script');
    expect(resultado.ok).toBe(true);
  });

  it('missão manual não contém passo de smoke de ambiente nem criação de ambiente', () => {
    const missao = missaoStandalone({ deployKind: 'manual' });
    expect(missao).not.toContain('smoke test HTTP');
    expect(missao).not.toContain('Execute smoke test');
    expect(missao).toContain('NUNCA criar ambiente blue-green');
    expect(missao).toContain('NUNCA criar ou alterar qualquer arquivo na biblioteca-global/monorepo');
  });

  it('gate completo (validateSetupCompletion) aceita a evidência da missão com artefato em disco', async () => {
    const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const repoRoot = await mkdtemp(join(tmpdir(), 'missao-standalone-'));
    try {
      await mkdir(join(repoRoot, 'docs'), { recursive: true });
      await writeFile(join(repoRoot, 'docs', 'CONTEXTO-ANALISTA.md'), '# Contexto do Analista\n');

      const missao = missaoStandalone({ deployKind: 'manual' });
      const evidencia = evidenciaDaMissao(missao);
      const resultado = await validateSetupCompletion({
        evidence: evidencia,
        projectDir: repoRoot,
        layout: 'standalone',
        deployKind: 'manual',
      });
      expect(resultado.ok).toBe(true);
      if (resultado.ok) {
        expect(resultado.evidence.origem).toBe(SETUP_STANDALONE_EVIDENCE_ORIGIN);
      }
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});
