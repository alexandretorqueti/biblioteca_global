// @vitest-environment node
/**
 * Testes de serviço do timeout da auditoria pós-deploy (subtarefa 5).
 *
 * Contrato:
 * - GET postdeploy-config/:projectKey → { projectKey, timeoutMs: number | null }
 * - PUT postdeploy-config/:projectKey com { timeoutMs: number | null }
 *   persiste projeto_motor_config.postdeploy_timeout_ms (join via
 *   projetos_captados.slug — mesmo caminho que o PostDeployVerifier lê).
 * - null restaura o default do Motor (apaga o valor persistido).
 * - Inteiro fora de [60_000, teto configurável] → 400 (BadRequestException).
 * - Teto: env MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS (default 3_600_000).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { GerenteAgentesService } from "../gerenteagentes.service";

let execute = vi.fn();
let obter = vi.fn();

/**
 * Recupera o SQL de uma chamada de `db.execute`. O argumento pode chegar como
 * template query object do mysql2 (`{ sql, values }`) ou como array
 * [sql, params] conforme o driver/mocks.
 */
function sqlDo(arg: unknown): string {
  if (Array.isArray(arg)) return String(arg[0]);
  // Drizzle v1+: MySqlDialect object com `queryChunks` (strings e valores).
  if (arg && typeof arg === "object" && Array.isArray((arg as { queryChunks?: unknown[] }).queryChunks)) {
    return (arg as { queryChunks: Array<{ value?: unknown } | string> })
      .queryChunks.map((c) => (typeof c === "string" ? c : String((c as { value?: unknown })?.value ?? "?")))
      .join("");
  }
  return String(arg);
}

function novoService(): { service: GerenteAgentesService } {
  const configService = { get: () => undefined } as unknown as ConfigService;
  const db = {
    execute,
    transaction: vi.fn(),
  };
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
  delete process.env.MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS;
});

describe("GerenteAgentesService — pós-deploy timeout config", () => {
  it("GET retorna o timeout persistido do projeto", async () => {
    execute.mockResolvedValue([[{ postdeploy_timeout_ms: 1_800_000 }], []]);
    const { service } = novoService();

    await expect(service.getPostDeployConfig("gerenteagentes")).resolves.toEqual({
      projectKey: "gerenteagentes",
      timeoutMs: 1_800_000,
    });
    expect(obter).toHaveBeenCalledWith({ id: 640 });
    // Consulta via slug do projeto (join com projetos_captados).
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sqlDo(execute.mock.calls[0]?.[0])).toContain("projeto_motor_config");
  });

  it("GET retorna null quando não há valor persistido (default do Motor)", async () => {
    execute.mockResolvedValue([[{ postdeploy_timeout_ms: null }], []]);
    const { service } = novoService();

    await expect(service.getPostDeployConfig("gerenteagentes")).resolves.toEqual({
      projectKey: "gerenteagentes",
      timeoutMs: null,
    });
  });

  it("GET retorna null quando o projeto não tem linha de configuração", async () => {
    execute.mockResolvedValue([[], []]);
    const { service } = novoService();

    await expect(service.getPostDeployConfig("gerenteagentes")).resolves.toEqual({
      projectKey: "gerenteagentes",
      timeoutMs: null,
    });
  });

  it("PUT persiste timeoutMs válido e devolve o valor", async () => {
    const { service } = novoService();
    execute.mockResolvedValue([{ affectedRows: 1 }, []]);

    await expect(service.setPostDeployConfig("gerenteagentes", 1_800_000)).resolves.toEqual({
      projectKey: "gerenteagentes",
      timeoutMs: 1_800_000,
    });
    const sqlUpdate = sqlDo(execute.mock.calls[0]?.[0]);
    expect(sqlUpdate).toContain("UPDATE projeto_motor_config");
    expect(sqlUpdate).toContain("postdeploy_timeout_ms");
  });

  it("PUT com null restaura o default (grava NULL)", async () => {
    const { service } = novoService();
    execute.mockResolvedValue([{ affectedRows: 1 }, []]);

    await expect(service.setPostDeployConfig("gerenteagentes", null)).resolves.toEqual({
      projectKey: "gerenteagentes",
      timeoutMs: null,
    });
    const sqlUpdate = sqlDo(execute.mock.calls[0]?.[0]);
    expect(sqlUpdate).toContain("UPDATE projeto_motor_config");
  });

  it("PUT rejeita valor abaixo do mínimo (60_000 ms) com 400", async () => {
    const { service } = novoService();

    await expect(service.setPostDeployConfig("gerenteagentes", 59_999)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("PUT rejeita valor acima do teto default (3_600_000 ms) com 400", async () => {
    const { service } = novoService();

    await expect(service.setPostDeployConfig("gerenteagentes", 3_600_001)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("PUT respeita teto configurável via MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS", async () => {
    process.env.MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS = "7200000";
    try {
      const { service } = novoService();
      execute.mockResolvedValue([{ affectedRows: 1 }, []]);

      // Acima do default (3.6M) mas dentro do teto configurável (7.2M) → aceito.
      await expect(service.setPostDeployConfig("gerenteagentes", 5_400_000)).resolves.toEqual({
        projectKey: "gerenteagentes",
        timeoutMs: 5_400_000,
      });
      // Acima do teto configurável → 400.
      await expect(service.setPostDeployConfig("gerenteagentes", 7_200_001)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    } finally {
      delete process.env.MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS;
    }
  });

  it("PUT rejeita valor não inteiro (ex.: 1500.5) com 400", async () => {
    const { service } = novoService();

    await expect(service.setPostDeployConfig("gerenteagentes", 1500.5)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("PUT cria a linha de configuração quando o projeto ainda não tem registro", async () => {
    const { service } = novoService();
    // UPDATE sem efeito → INSERT condicional → revalidação encontra a linha.
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, []])
      .mockResolvedValueOnce([{}, []])
      .mockResolvedValueOnce([[{ postdeploy_timeout_ms: 1_200_000 }], []]);

    await expect(service.setPostDeployConfig("gerenteagentes", 1_200_000)).resolves.toEqual({
      projectKey: "gerenteagentes",
      timeoutMs: 1_200_000,
    });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(sqlDo(execute.mock.calls[1]?.[0])).toContain("INSERT INTO projeto_motor_config");
  });

  it("PUT falha com 404 quando o projeto não existe", async () => {
    const { service } = novoService();
    // UPDATE sem efeito, INSERT nada insere e revalidação não encontra linha.
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, []])
      .mockResolvedValueOnce([{}, []])
      .mockResolvedValueOnce([[], []]);

    await expect(service.setPostDeployConfig("inexistente", 1_200_000)).rejects.toMatchObject({
      status: 404,
    });
  });
});
