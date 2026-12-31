// @vitest-environment node
/**
 * task-p2-1429 (subtarefa 3): paridade ESPELHO×MOTOR do fluxo de re-verificação
 * de setup. A API não importa motor-v3 em runtime (CJS vs ESM — doutrina do
 * repo, padrão deploy-bloco-motivos.ts); só este teste compara as duas
 * implementações sobre os MESMOS fixtures. Qualquer mudança em
 * motor-v3/src/setup/* ou api/setup-reverify-espelho.ts que divirja falha aqui.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  REQUIRED_SETUP_ARTIFACTS as ARTIFACTS_API,
  SETUP_SMOKE_WAIVED_DEPLOY_KIND as WAIVED_API,
  SETUP_STANDALONE_EVIDENCE_ORIGIN as ORIGEM_API,
  SETUP_TASK_PREFIX as PREFIXO_API,
  parseJsonObjectCandidates as parseApi,
  hasValidSmokeTest as smokeApi,
  hasValidStandaloneChecklist as standaloneApi,
  isValidSetupEvidenceCandidate as candidatoApi,
  setupSmokeTestWaived as waivedFnApi,
  validateProjectSetupEvidence as gateEvidenciaApi,
  validateProjectSetupArtifacts as gateArtefatosApi,
  validateSetupCompletion as gateCombinadoApi,
} from '../setup-reverify-espelho';
import {
  REQUIRED_SETUP_ARTIFACTS as ARTIFACTS_MOTOR,
  SETUP_SMOKE_WAIVED_DEPLOY_KIND as WAIVED_MOTOR,
  SETUP_STANDALONE_EVIDENCE_ORIGIN as ORIGEM_MOTOR,
  setupSmokeTestWaived as waivedFnMotor,
  validateProjectSetupEvidence as gateEvidenciaMotor,
  validateProjectSetupArtifacts as gateArtefatosMotor,
  validateSetupCompletion as gateCombinadoMotor,
  hasValidStandaloneChecklist as standaloneMotor,
  type FsLike,
} from '../../motor-v3/src/setup/ProjectSetupGate';
import {
  SETUP_TASK_PREFIX as PREFIXO_MOTOR,
  parseJsonObjectCandidates as parseMotor,
  isValidSetupEvidenceCandidate as candidatoMotor,
  hasValidSmokeTest as smokeMotor2,
} from '../../motor-v3/src/setup/SetupCompletionConsumer';

// ---------------------------------------------------------------------------
// Fixtures compartilhadas
// ---------------------------------------------------------------------------

const RESULTADOS_FIXTURE = [
  'nada de json aqui',
  '{"checklist":{"repoInspected":true,"analystContext":true,"commitPush":true}}',
  'prosa com {"smoke_test":{"url":"http://x","method":"GET","status":500,"timestamp":"2026-01-01T00:00:00Z"}} embutido',
  '{"checklist":{"structure":true,"configSchemaMigrations":true,"registries":true,"repoPath":true},"smoke_test":{"url":"http://x","method":"GET","status":200,"timestamp":"2026-01-01T00:00:00Z"}}',
];

const EVIDENCIAS_FIXTURE: unknown[] = [
  null,
  {},
  'prosa',
  { checklist: { repoInspected: true, analystContext: true, commitPush: true } },
  { checklist: { repoInspected: true, analystContext: false, commitPush: true } },
  { checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true } },
  {
    checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true },
    smoke_test: { url: 'http://x', method: 'GET', status: 200, timestamp: '2026-01-01T00:00:00Z' },
  },
  {
    checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true, agentLink: false },
    smoke_test: { url: 'http://x', method: 'GET', status: 202, timestamp: '2026-01-01T00:00:00Z' },
  },
  {
    checklist: { repoInspected: true, analystContext: true, commitPush: true },
    smoke_test: { url: '', method: 'GET', status: 200, timestamp: '2026-01-01T00:00:00Z' },
  },
];

const COMBINACOES_FIXTURE: Array<[layout: 'monorepo' | 'standalone', deploy: string | null | undefined]> = [
  ['monorepo', undefined],
  ['monorepo', 'manual'],
  ['standalone', 'manual'],
  ['standalone', 'script'],
  ['standalone', null],
];

function fsVazio(): FsLike {
  return {
    access: vi.fn(async () => { throw new Error('ENOENT'); }),
    stat: vi.fn(async () => { throw new Error('ENOENT'); }),
  } as unknown as FsLike;
}

describe('setup-reverify-espelho — paridade com motor-v3/src/setup', () => {
  it('constantes canônicas idênticas', () => {
    expect(ARTIFACTS_API).toEqual(ARTIFACTS_MOTOR);
    expect(WAIVED_API).toBe(WAIVED_MOTOR);
    expect(ORIGEM_API).toBe(ORIGEM_MOTOR);
    expect(PREFIXO_API).toBe(PREFIXO_MOTOR);
  });

  it('parseJsonObjectCandidates: mesmos candidatos nos mesmos fixtures', () => {
    for (const texto of [...RESULTADOS_FIXTURE, '', null, undefined, '{",\\"escaped\\": 1}{"a":1}', '{"array": [1,2], "n": {"deep": true}}']) {
      expect(parseApi(texto as string | null | undefined)).toEqual(parseMotor(texto as string | null | undefined));
    }
  });

  it('predicados smoke/standalone/candidato idênticos', () => {
    for (const ev of EVIDENCIAS_FIXTURE) {
      const obj = (ev && typeof ev === 'object' ? ev : {}) as { smoke_test?: unknown };
      expect(smokeApi(obj.smoke_test)).toBe(smokeMotor2(obj.smoke_test));
      expect(standaloneApi(ev)).toBe(standaloneMotor(ev));
      // candidato: o motor só chama com objetos vindos do parser (nunca
      // primitivos) — mesma restrição no paralelo.
      if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
        for (const waived of [true, false]) {
          expect(candidatoApi(ev, { smokeTestWaived: waived })).toBe(candidatoMotor(ev, { smokeTestWaived: waived }));
        }
      }
    }
    for (const [layout, deploy] of COMBINACOES_FIXTURE) {
      expect(waivedFnApi(layout, deploy)).toBe(waivedFnMotor(layout, deploy));
    }
  });

  it('gate de evidência: mesmas decisões (ok/reasons) em todas as combinações', () => {
    for (const ev of EVIDENCIAS_FIXTURE) {
      for (const [layout, deploy] of COMBINACOES_FIXTURE) {
        const api = gateEvidenciaApi(ev, layout, deploy ?? null);
        const motor = gateEvidenciaMotor(ev, layout, deploy ?? null);
        expect(api.ok).toBe(motor.ok);
        if (!api.ok && !motor.ok) expect(api.reasons).toEqual(motor.reasons);
        if (api.ok && motor.ok) expect(api.evidence).toEqual(motor.evidence);
      }
    }
  });

  it('gate de artefatos com fs vazio: mesmas reasons', async () => {
    const api = await gateArtefatosApi('/nao-existe-dir', fsVazio());
    const motor = await gateArtefatosMotor('/nao-existe-dir', fsVazio());
    expect(api).toEqual(motor);
  });

  it('gate combinado (validateSetupCompletion): mesmas decisões com fs injetado', async () => {
    for (const ev of EVIDENCIAS_FIXTURE) {
      for (const [layout, deploy] of COMBINACOES_FIXTURE) {
        const api = await gateCombinadoApi({ evidence: ev, projectDir: '/x', layout, deployKind: deploy ?? null, fs: fsVazio() });
        const motor = await gateCombinadoMotor({ evidence: ev, projectDir: '/x', layout, deployKind: deploy ?? null, fs: fsVazio() as never });
        expect(api.ok).toBe(motor.ok);
        if (!api.ok && !motor.ok) expect(api.reasons).toEqual(motor.reasons);
      }
    }
  });
});
