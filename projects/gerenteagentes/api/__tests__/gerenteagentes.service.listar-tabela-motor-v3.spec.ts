// @vitest-environment node
/**
 * Tarefa task-p2-1416 (subtarefa 1) — registro de `deploy_batches` na allowlist do endpoint
 * GET /api/gerenteagentes/motor-v3/tabelas/:tabela.
 *
 * Defeito confirmado pela detecção automática de erro: o mapa estático em
 * `listarTabelaMotorV3` não tinha chave para a tabela real `deploy_batches`, então o endpoint
 * respondia 400 'Tabela do Motor v3 inválida' mesmo com a tabela existente no projeto_640
 * (`schema.ts` → `mysqlTable("deploy_batches", ...)`; DDL nas migrations 0061/0062/0114).
 * A consulta genérica `SELECT * FROM deploy_batches ORDER BY id DESC LIMIT 200` é compatível,
 * logo basta a entrada no mapa.
 */
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';


import { GerenteAgentesService } from '../gerenteagentes.service';

type Row = Record<string, unknown>;

function dbMock(options: { rows?: Row[] } = {}) {
  const executed: string[] = [];
  const db = {
    execute: vi.fn(async (query: unknown) => {
      // Drizzle sql.raw chega como ChunkSql; usamos o método público toQuery() para
      // extrair o SQL textual e verificar que só o literal da allowlist foi interpolado.
      // ChunkSql não é exportado publicamente e toQuery() exige dialetos de driver
      // (indisponíveis em unit test). Varremos recursivamente queryChunks/query
      // extraindo apenas strings — o SQL bruto gerado por sql.raw.
      let text = '';
      const collect = (v: unknown, depth: number): void => {
        if (depth > 6 || v == null) return;
        if (typeof v === 'string') { text += v; return; }
        if (!Array.isArray(v) && typeof v !== 'object') return;
        if (Array.isArray(v)) { for (const item of v) collect(item, depth + 1); return; }
        const rec = v as Record<string, unknown>;
        for (const key of ['queryChunks', 'queries']) {
          if (rec[key] != null) { collect(rec[key], depth + 1); return; }
        }
        for (const [k, val] of Object.entries(rec)) {
          if ((k === 'params' || k === 'value' || k === 'fields' || k === 'decoder') && !Array.isArray(val)) continue;
          collect(val, depth + 1);
        }
      };
      collect(query, 0);
      executed.push(text);
      return [options.rows ?? [], undefined];
    }),
  };
  return { db, executed };
}

function serviceComDb(db: unknown) {
  return new GerenteAgentesService(
    { obter: () => Promise.resolve(db) } as never,
    {} as never,
    {} as never,
    { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService,
  );
}

describe('GerenteAgentesService.listarTabelaMotorV3 — allowlist de tabelas do Motor v3', () => {
  it("resolve a chave 'deploy_batches' para SELECT na tabela física `deploy_batches`", async () => {
    const rows: Row[] = [{ id: 7, tarefa_id: 1408, created_at: '2026-12-30T19:08:09Z' }];
    const { db, executed } = dbMock({ rows });
    const service = serviceComDb(db);

    const res = await service.listarTabelaMotorV3('deploy_batches');

    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain('FROM `deploy_batches` ORDER BY id DESC LIMIT 200');
    // O nome da tabela vem exclusivamente do mapa estático (sem interpolação de entrada):
    // o SQL referencia apenas o literal mapeado.
    expect(res.tabela).toBe('deploy_batches');
    expect(res.items).toEqual(rows);
  });

  it('mantém as demais chaves legadas apontando às mesmas tabelas físicas', async () => {
    const esperado: Array<[string, string]> = [
      ['events', 'motor_events'],
      ['patterns', 'motor_patterns'],
      ['primitives', 'motor_primitives'],
      ['actions', 'motor_actions'],
      ['reactions', 'motor_reactions'],
      ['occurrences', 'motor_occurrences'],
      ['promotionState', 'motor_promotion_state'],
      ['proposals', 'motor_catalog_proposals'],
      ['eventLog', 'motor_event_log'],
      ['modelCooldown', 'motor_model_cooldown'],
      ['testRuns', 'test_runs'],
      ['testFailures', 'test_failures'],
      ['testRecovery', 'test_recovery_attempts'],
      ['errorSolutions', 'motor_error_solutions'],
      ['solutionApplications', 'motor_solution_applications'],
    ];

    for (const [chave, fisica] of esperado) {
      const { db, executed } = dbMock({ rows: [] });
      const service = serviceComDb(db);

      await service.listarTabelaMotorV3(chave);

      expect(executed[0], `chave ${chave} → tabela ${fisica}`).toContain(`FROM \`${fisica}\``);
    }
  });

  it('lança BadRequestException para chave inexistente com a mesma mensagem original', async () => {
    const { db, executed } = dbMock({ rows: [] });
    const service = serviceComDb(db);

    await expect(service.listarTabelaMotorV3('tabela_inexistente')).rejects.toThrow(BadRequestException);
    await expect(service.listarTabelaMotorV3('tabela_inexistente'))
      .rejects.toMatchObject({ message: 'Tabela do Motor v3 inválida' });
    // Nenhuma consulta é executada quando a chave não está na allowlist.
    expect(executed).toHaveLength(0);
  });
});
