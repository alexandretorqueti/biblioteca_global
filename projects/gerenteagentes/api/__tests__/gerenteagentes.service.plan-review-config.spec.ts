// @vitest-environment node
/**
 * Testes de serviço da flag por projeto `projeto_motor_config.plan_review_enabled`
 * (funcionalidade 9 — revisao-de-plano-analista; task-p2-1403/2518).
 *
 * Contrato:
 * - GET plan-review-config/:projectKey → { projectKey, planReviewEnabled: boolean }
 *   (join via projetos_captados.slug — mesmo caminho que o Motor lê; sem linha
 *   de config = false, nunca 404 na leitura).
 * - PUT plan-review-config/:projectKey com { planReviewEnabled: boolean }
 *   persiste a coluna; valor não-boolean → 400 (validação de tipo, sem coerção);
 *   projeto inexistente → 404.
 * - Linha ausente em projeto_motor_config: respeita o padrão no-overwrite de
 *   projeto-motor-config-defaults — a linha nasce via ensureMotorConfigPadrao
 *   (idempotente) e só então a flag é aplicada.
 * - Nenhum modelo hardcoded: o revisor usa a cadeia MONITOR (decisão fechada).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { GerenteAgentesService } from "../gerenteagentes.service";
import * as defaults from "../projeto-motor-config-defaults";

let execute = vi.fn();
let obter = vi.fn();

/** Recupera o SQL de uma chamada de `db.execute` (mesmo helper do spec irmão). */
function sqlDo(arg: unknown): string {
  if (Array.isArray(arg)) return String(arg[0]);
  if (arg && typeof arg === "object" && Array.isArray((arg as { queryChunks?: unknown[] }).queryChunks)) {
    return (arg as { queryChunks: Array<{ value?: unknown } | string> })
      .queryChunks.map((c) => (typeof c === "string" ? c : String((c as { value?: unknown })?.value ?? "?")))
      .join("");
  }
  return String(arg);
}

function novoService(): { service: GerenteAgentesService } {
  const configService = { get: () => undefined } as unknown as ConfigService;
  const db = { execute, transaction: vi.fn() };
  obter.mockResolvedValue(db);
  return {
    service: new GerenteAgentesService(
      { obter } as never,
      {} as never,
      {} as never,
      configService,
    ),
  };
}

beforeEach(() => {
  execute = vi.fn().mockResolvedValue([[], []]);
  obter = vi.fn();
  vi.restoreAllMocks();
});

describe("GerenteAgentesService — plan-review-config (flag por projeto, 2518)", () => {
  it("GET retorna a flag persistida como boolean (1 → true)", async () => {
    execute.mockResolvedValue([[{ plan_review_enabled: 1 }], []]);
    const { service } = novoService();

    await expect(service.getPlanReviewConfig("gerenteagentes")).resolves.toEqual({
      projectKey: "gerenteagentes",
      planReviewEnabled: true,
    });
    expect(obter).toHaveBeenCalledWith({ id: 640 });
    const sqlGet = sqlDo(execute.mock.calls[0]?.[0]);
    expect(sqlGet).toContain("projeto_motor_config");
    expect(sqlGet).toContain("plan_review_enabled");
  });

  it("GET normaliza tinyint vindo como string do driver ('0' → false)", async () => {
    execute.mockResolvedValue([[{ plan_review_enabled: "0" }], []]);
    const { service } = novoService();

    await expect(service.getPlanReviewConfig("taqui")).resolves.toEqual({
      projectKey: "taqui",
      planReviewEnabled: false,
    });
  });

  it("GET retorna false quando o projeto não tem linha de configuração (default da migration)", async () => {
    execute.mockResolvedValue([[], []]);
    const { service } = novoService();

    await expect(service.getPlanReviewConfig("projeto-novo")).resolves.toEqual({
      projectKey: "projeto-novo",
      planReviewEnabled: false,
    });
  });

  it("PUT true persiste plan_review_enabled=1 em projeto_motor_config", async () => {
    execute
      .mockResolvedValueOnce([[{ id: 7 }], []]) // lookup do slug
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]) // UPDATE
    const spyEnsure = vi.spyOn(defaults, "ensureMotorConfigPadrao").mockResolvedValue({ inserido: false });
    const { service } = novoService();

    await expect(service.setPlanReviewConfig("gerenteagentes", true)).resolves.toEqual({
      projectKey: "gerenteagentes",
      planReviewEnabled: true,
    });
    const sqlUpdate = sqlDo(execute.mock.calls[execute.mock.calls.length - 1]?.[0]);
    expect(sqlUpdate).toContain("UPDATE projeto_motor_config");
    expect(sqlUpdate).toContain("plan_review_enabled");
    // Linha já existia (ensure no-op) — nunca sobrescreve as demais colunas.
    expect(spyEnsure).toHaveBeenCalledWith(expect.anything(), 7);
  });

  it("PUT false grava 0 (desligar vale para a próxima análise, sem redeploy)", async () => {
    execute
      .mockResolvedValueOnce([[{ id: 3 }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
    vi.spyOn(defaults, "ensureMotorConfigPadrao").mockResolvedValue({ inserido: false });
    const { service } = novoService();

    await expect(service.setPlanReviewConfig("taqui", false)).resolves.toEqual({
      projectKey: "taqui",
      planReviewEnabled: false,
    });
    expect(sqlDo(execute.mock.calls[execute.mock.calls.length - 1]?.[0])).toContain("UPDATE projeto_motor_config");
  });

  it("PUT em projeto SEM linha de config cria a linha pelos defaults (no-overwrite) antes de gravar a flag", async () => {
    execute
      .mockResolvedValueOnce([[{ id: 42 }], []]) // lookup do slug
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]) // UPDATE pós-ensure
    const spyEnsure = vi.spyOn(defaults, "ensureMotorConfigPadrao").mockResolvedValue({ inserido: true });
    const { service } = novoService();

    await expect(service.setPlanReviewConfig("projeto-novo", true)).resolves.toEqual({
      projectKey: "projeto-novo",
      planReviewEnabled: true,
    });
    // O ensure idempotente de projeto-motor-config-defaults é o caminho obrigatório
    // (nunca INSERT arbitrário que zeraria repo_path/branch do projeto).
    expect(spyEnsure).toHaveBeenCalledWith(expect.anything(), 42);
  });

  it.each([
    ["1" as unknown, "string numeric"],
    [1 as unknown, "number"],
    ["true" as unknown, "string literal"],
    [null as unknown, "null"],
    [undefined as unknown, "ausente"],
  ] as Array<[unknown, string]>)("PUT rejeita %s (%s) com 400 — validação de tipo, sem coerção silenciosa", async (valor) => {
    execute.mockResolvedValue([[{ id: 7 }], []]);
    const { service } = novoService();

    await expect(service.setPlanReviewConfig("gerenteagentes", valor)).rejects.toBeInstanceOf(BadRequestException);
    // Nenhuma escrita no banco.
    expect(execute.mock.calls.some((c) => sqlDo(c[0]).includes("UPDATE projeto_motor_config"))).toBe(false);
  });

  it("PUT em slug inexistente → 404 (e nada é gravado)", async () => {
    execute.mockResolvedValue([[], []]);
    const spyEnsure = vi.spyOn(defaults, "ensureMotorConfigPadrao");
    const { service } = novoService();

    await expect(service.setPlanReviewConfig("nao-existe", true)).rejects.toBeInstanceOf(NotFoundException);
    expect(spyEnsure).not.toHaveBeenCalled();
  });

  it("não há modelo hardcoded no caminho da flag (revisor = cadeia MONITOR do projeto)", async () => {
    execute
      .mockResolvedValueOnce([[{ id: 7 }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
    vi.spyOn(defaults, "ensureMotorConfigPadrao").mockResolvedValue({ inserido: false });
    const { service } = novoService();

    await service.setPlanReviewConfig("gerenteagentes", true);
    const todosSql = execute.mock.calls.map((c) => sqlDo(c[0])).join("\n");
    // A gravação toca SOMENTE projeto_motor_config/projetos_captados — nunca
    // project_model_selection nem nome de modelo/provider literal.
    expect(todosSql).not.toContain("project_model_selection");
    expect(todosSql).not.toMatch(/llama-cpu|vllm|deepseek|qwen|alibaba/i);
  });
});
