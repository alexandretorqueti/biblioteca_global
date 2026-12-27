// @vitest-environment node
/**
 * Regressão (task-p2-1363/subtarefa 2427): listarOperacoesMotorTarefa deve usar
 * IGUALDADE DIRETA sobre motor_operation_log.tarefa_id — sem conversões binárias.
 * A forma antiga com CAST anulava o índice motor_operation_log_task_time_idx (EXPLAIN real em produção:
 * type=ALL, rows≈653k + filesort sobre linhas largas com result_json), estourando o sort
 * buffer do MySQL com ER_OUT_OF_SORTMEMORY (errno 1038) quando executado via prepared
 * statement com a lista completa de colunas. As duas colunas têm a mesma colação
 * (utf8mb4_unicode_ci), portanto o CAST nunca foi necessário; a forma sem CAST mantém
 * acesso ref ao índice (rows na casa da tarefa). Contrato de resposta intocado: mesmos
 * aliases/campos, ORDER BY created_at DESC, sequence DESC e LIMIT 500.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";
import { GerenteAgentesService } from "../gerenteagentes.service";

let execute = vi.fn();
let obter = vi.fn();

/** Recupera o SQL de uma chamada de `db.execute` (mesmo padrão das specs irmãs deste diretório). */
function sqlDo(arg: unknown): string {
  if (Array.isArray(arg)) return String(arg[0]);
  // Drizzle v1+: MySqlDialect object com `queryChunks` (strings e valores intercalados).
  if (arg && typeof arg === "object" && Array.isArray((arg as { queryChunks?: unknown[] }).queryChunks)) {
    return (arg as { queryChunks: Array<{ value?: unknown } | string> })
      .queryChunks.map((c) => (typeof c === "string" ? c : String((c as { value?: unknown })?.value ?? "?")))
      .join("");
  }
  return String(arg);
}

/** Normaliza espaços e remove comentários SQL (`-- ...`) para inspeção determinística da forma. */
function normalizarSql(texto: string): string {
  const semComentarios = texto.replace(/--[^\n]*/g, " ");
  return semComentarios.replace(/\s+/g, " ").trim();
}

function novoService(): { service: GerenteAgentesService } {
  const configService = { get: () => undefined } as unknown as ConfigService;
  const db = { execute };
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
});

describe("listarOperacoesMotorTarefa — predicado sargável sobre tarefa_id", () => {
  it("usa igualdade direta sargável e mantém o acesso ao índice task_time_idx", async () => {
    const { service } = novoService();

    await service.listarOperacoesMotorTarefa({ id: 640, nome: "", slug: "", perfil: "admin" }, 1372);

    expect(execute).toHaveBeenCalledTimes(1);
    // Consulta no banco do motor (projeto_640), não no tenant da tabela.
    expect(obter).toHaveBeenCalledWith({ id: 640 });

    // Texto completo com parâmetros intercalados; comentários removidos para não
    // confundirem a detecção do CAST (a regressão é sobre a SQL executada).
    const sql = normalizarSql(sqlDo(execute.mock.calls[0]?.[0]));

    // REGRESSÃO CENTRAL: nenhum CAST em torno de tarefa_id/external_id — é ele que tornava
    // o predicado unsargable (type=ALL + filesort → ER_OUT_OF_SORTMEMORY via prepared statement).
    expect(sql.toUpperCase()).not.toMatch(/CAST\s*\(.*\bAS\s+BINARY/i);
    // Igualdade direta preserva o ref access ao motor_operation_log_task_time_idx.
    // (O segundo parâmetro é interpolado pelo template — String(tarefaId) — como fallback
    // literal; o primeiro é placeholder `?` do prepared statement.)
    expect(sql).toContain("WHERE tarefa_id = COALESCE((SELECT external_id FROM tarefas WHERE id = ? LIMIT 1), 1372)");

    // Contratos imutáveis da resposta (aliases/campos consumidos pela UI e pelo snapshot WS).
    for (const alias of [
      "operationId", "sequence", "phase", "outcome", "messageId", "messageType",
      "correlationId", "commandCode", "policyCode", "policyVersion", "actionCode",
      "primitiveCode", "reasonCode", "resultJson", "durationMs", "createdAt",
    ]) {
      expect(sql).toContain(alias);
    }
    expect(sql).toContain("ORDER BY created_at DESC, sequence DESC");
    expect(sql).toContain("LIMIT 500");
  });

  it("a forma antiga (CAST nos dois lados) NÃO satisfaz as asserções do contrato novo", async () => {
    // SQL exatamente como estava em produção antes da correção (recorte literal do bug):
    const sqlAntigo = `SELECT operation_id AS operationId FROM motor_operation_log WHERE CAST(tarefa_id AS BINARY) = CAST(COALESCE((SELECT external_id FROM tarefas WHERE id = ? LIMIT 1), ?) AS BINARY) ORDER BY created_at DESC, sequence DESC LIMIT 500`;

    // Prova de que a regressão é detectável: se alguém reintroduzir o CAST, os testes acima falham.
    expect(() => {
      if (/CAST\s*\(.*\bAS\s+BINARY/i.test(sqlAntigo.toUpperCase())) throw new Error("unsargable");
    }).toThrow("unsargable");

    // E a igualdade direta esperada não consta no SQL antigo:
    expect(sqlAntigo).not.toContain("WHERE tarefa_id = COALESCE((");
  });

  it("retorna as linhas do driver sem transformar campos (contrato bruto)", async () => {
    const rows = [
      { operationId: "op-1", sequence: 2, phase: "gate", outcome: "passed" },
      { operationId: "op-2", sequence: 1, phase: "dev", outcome: "completed" },
    ];
    execute.mockResolvedValue([rows, []]);
    const { service } = novoService();

    await expect(
      service.listarOperacoesMotorTarefa({ id: 640, nome: "", slug: "", perfil: "admin" }, 7),
    ).resolves.toBe(rows);
  });
});
