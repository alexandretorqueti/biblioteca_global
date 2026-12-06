// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  normalizeModelName as normalizarApi,
  normalizeModelNameOr as normalizarApiOu,
} from '../model-name-normalizer';
// Espelhamento direto do contrato canônico do motor (padrão "espelho fiel":
// a API não importa motor-v3 em runtime — só o teste de paridade compara os
// dois; mesmo padrão de deploy-bloco-paridade.spec.ts).
import {
  normalizeModelName as normalizarMotor,
  normalizeModelNameOr as normalizarMotorOu,
} from '../../motor-v3/src/shared/modelNameNormalizer';

/**
 * task-p2-1885, subtarefa 2 — paridade espelho(API)×original(motor-v3):
 * o normalizador usado na leitura defensiva do relatório
 * (`listarMediasModelos` em `gerenteagentes.service.ts`) deve agregar pelo
 * MESMO nome canônico gravado pelos writers do motor. Qualquer mudança em
 * `motor-v3/src/shared/modelNameNormalizer.ts` deve ser replicada no espelho —
 * este teste falha se as implementações divergirem.
 */

const FIXTURES: string[] = [
  // Formas canônicas (ponto fixo).
  'openai/gpt-5.6-luna',
  'openai/gpt-5.6-sol',
  'openai/gpt-5.6-terra',
  'alibaba/qwen3.8-flash',
  'alibaba/qwen3.8-max',
  'alibaba/qwen4-max',
  'qwen3.8-flash-next',
  'console-default',
  'unknown',
  // Prefixo ausente → provider conhecido.
  'gpt-5.6-luna',
  'gpt-5.6-terra',
  'qwen3.8-flash',
  'qwen3.8-max',
  'qwen4-max',
  'qwen3.7-max',
  'qwen3.7-plus',
  'deepseek-v4-flash',
  'deepseek-v4-pro',
  'gpt-6-luna',
  // Variantes de quantização observadas em produção (2026-12-06).
  'qwen3.8-flash-next:125b-a6b-q8_0',
  'qwen3.8-flash-next:125b-a6b-q4_K_M',
  'qwen3.8-flash-next@q8_0',
  'qwen3.8-flash-next@q4_k_xl',
  'qwen3.8-flash-next-q8',
  'qwen3.8-flash-next:125b-a6b',
  'qwen3.8-flash-next-q4_k_m',
  'qwen3.8-flash-next-q4_k_xl',
  // Aliases legados preservados verbatim (sem grupo confirmado).
  '125b-turno',
  '27b-fixed',
  'r1-70b-fixed',
  'ornith-1.5:397b',
  'deepseek-r1:70b',
  'ollama/qwen3.5:122b',
  'webai/gemini',
  'qwen3.8-omni-flash',
  'Qwen3-Coder-Next:q4_K_M',
  // Degenerados/whitespace/case.
  '',
  '   ',
  '  gpt-5.6-luna  ',
  'GPT-5.6-LUNA',
  'qwen3.8-flash ',
  '/',
  'openai/',
  '@',
];

describe('Paridade espelho(API)×original(motor-v3) — normalizeModelName', () => {
  it('mesma saída canônica para todos os fixtures observados/degenerados', () => {
    for (const input of FIXTURES) {
      expect(
        normalizarApi(input),
        `divergência para ${JSON.stringify(input)}`,
      ).toBe(normalizarMotor(input));
    }
  });

  it('idempotência idêntica nos dois lados: n(n(x)) === n(x)', () => {
    for (const input of FIXTURES) {
      const api = normalizarApi(input);
      const motor = normalizarMotor(input);
      expect(normalizarApi(api), `API não idempotente em ${JSON.stringify(input)}`).toBe(api);
      expect(normalizarMotor(motor), `motor não idempotente em ${JSON.stringify(input)}`).toBe(motor);
      expect(api).toBe(motor);
    }
  });

  it('normalizeModelNameOr cai no mesmo fallback nos dois lados', () => {
    for (const input of [...FIXTURES, null, undefined, 42, {}, []] as unknown[]) {
      const api = normalizarApiOu(input, 'console-default');
      const motor = normalizarMotorOu(input, 'console-default');
      expect(api, `divergência fallback para ${JSON.stringify(input)}`).toBe(motor);
      expect(api).toBe(normalizarApiOu(input, 'console-default'));
    }
  });
});
