// @vitest-environment node
/**
 * Contrato da configuração GLOBAL de modelos (migration 0146): exatamente as
 * quatro filas DEV / ANALYST / MONITOR / POSTDEPLOY — validação estrita, sem
 * fila extra e sem fila faltante. A propagação do PUT usa a mesma lista de
 * tipos para persistir em global_model_selection e sobrescrever as filas por
 * projeto (project_model_selection).
 */
import { describe, expect, it } from "vitest";

import {
  GLOBAL_MODEL_SELECTION_TYPES,
  GlobalModelSelectionValidationError,
  isGlobalModelSelection,
  parseGlobalModelSelection,
} from "../global-model-selection";

const entrada = (ordem: number) => ({ ordem, provider: "alibaba", model: "qwen4-max", enabled: true });

const CONFIG_VALIDA = () => ({
  DEV: [entrada(1)],
  ANALYST: [entrada(1)],
  MONITOR: [entrada(1)],
  POSTDEPLOY: [entrada(1)],
});

describe("GLOBAL_MODEL_SELECTION_TYPES", () => {
  it("expõe exatamente as 4 filas na ordem canônica", () => {
    expect(GLOBAL_MODEL_SELECTION_TYPES).toEqual(["DEV", "ANALYST", "MONITOR", "POSTDEPLOY"]);
  });
});

describe("parseGlobalModelSelection — contrato estrito de 4 filas", () => {
  it("aceita configuração com as 4 filas preenchidas", () => {
    const config = CONFIG_VALIDA();
    expect(parseGlobalModelSelection(config)).toEqual(config);
    expect(isGlobalModelSelection(config)).toBe(true);
  });

  it("rejeita fila extra desconhecida (chaves exatas)", () => {
    const invalida = { ...CONFIG_VALIDA(), REVIEWER: [entrada(1)] };
    expect(() => parseGlobalModelSelection(invalida)).toThrow(GlobalModelSelectionValidationError);
    try {
      parseGlobalModelSelection(invalida);
    } catch (e) {
      expect((e as GlobalModelSelectionValidationError).issues.join(";")).toMatch(/exatamente/);
    }
    expect(isGlobalModelSelection(invalida)).toBe(false);
  });

  it("rejeita fila faltante (incluindo POSTDEPLOY ausente)", () => {
    for (const tipo of GLOBAL_MODEL_SELECTION_TYPES) {
      const parcial = CONFIG_VALIDA() as Record<string, unknown>;
      delete parcial[tipo];
      expect(() => parseGlobalModelSelection(parcial)).toThrow(GlobalModelSelectionValidationError);
      expect(isGlobalModelSelection(parcial)).toBe(false);
    }
  });

  it("rejeita configuração no formato antigo de 3 tipos (sem POSTDEPLOY)", () => {
    const antiga = { DEV: [entrada(1)], ANALYST: [entrada(1)], MONITOR: [entrada(1)] };
    await_expect_invalido(antiga);
  });

  it("rejeita entrada com campo extra ou provider/model vazio", () => {
    const invalidas = [
      { ...CONFIG_VALIDA(), DEV: [{ ...entrada(1), extra: true }] }, // campo extra na entry
      { ...CONFIG_VALIDA(), DEV: [{ ordem: 0, provider: "alibaba", model: "qwen4-max", enabled: true }] }, // ordem <= 0
      { ...CONFIG_VALIDA(), ANALYST: [] }, // fila vazia
      { ...CONFIG_VALIDA(), POSTDEPLOY: [{ ordem: 1, provider: "", model: "x", enabled: true }] }, // provider vazio
    ];
    for (const invalida of invalidas) {
      expect(() => parseGlobalModelSelection(invalida)).toThrow(GlobalModelSelectionValidationError);
    }
  });

  it("rejeita objeto não-objeto (null/array/string)", () => {
    for (const invalido of [null, undefined, [], "DEV"]) {
      expect(() => parseGlobalModelSelection(invalido as unknown)).toThrow(GlobalModelSelectionValidationError);
    }
  });
});

function await_expect_invalido(config: unknown): void {
  let erro: unknown;
  try {
    parseGlobalModelSelection(config);
  } catch (e) {
    erro = e;
  }
  expect(erro).toBeInstanceOf(GlobalModelSelectionValidationError);
}
