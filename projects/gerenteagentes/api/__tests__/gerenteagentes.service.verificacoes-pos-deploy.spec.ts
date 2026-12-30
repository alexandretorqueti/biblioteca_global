// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { GerenteAgentesService } from '../gerenteagentes.service';
import { removerCredenciaisDeTexto } from '../verificacao-posdeploy-motivo';
import { removerCredenciaisDeTexto as removerCredenciaisMotor } from '../../motor-v3/src/monitor/PostDeployTargetResolution';

/**
 * API das verificações pós-deploy (tela-verificacoes-posdeploy-20261215,
 * subtarefa 2198):
 *  - GET motor-v3/verificacoes-pos-deploy → listagem paginada com filtros
 *    status (ENUM real 0082+0138, incl. 'incongruent'/'running')/tarefa
 *    (id numérico OU external_id)/de/ate; SEM verdict_json na listagem;
 *    tarefas do lote agregadas por query complementar (batch_id IN).
 *  - GET motor-v3/verificacoes-pos-deploy/:id → detalhe com verdict_json
 *    COMPLETO (raw com quebras preservadas, parseable, status, findings),
 *    auditoria (deploy_batches + tarefas + retry_count + datas), tolerando
 *    shape MANUAL e verdict_json inválido sem 500.
 *
 * Sem consoleApi externo — apenas fixtures e mock de dbDoMotor (mesmo padrão
 * do spec do catálogo de soluções: walker de chunks do drizzle).
 */

interface Chamada {
  sql: string;
  params: unknown[];
}

interface DbOpcoes {
  total?: number;
  verificacoes?: Array<Record<string, unknown>>;
  tarefasLote?: Array<Record<string, unknown>>;
  /** Linhas devolvidas pela query de tarefas corretivas (LIKE postdeploy-%). */
  tarefasCorretivas?: Array<Record<string, unknown>>;
  /** Linhas de `tarefa_eventos` da chave `batch:<batchId>` (fonte 1 do motivo). */
  eventos?: Array<Record<string, unknown>>;
  /** Linhas da última falha em `motor_operation_log` do lote (fonte 3 do motivo). */
  operacaoLog?: Array<Record<string, unknown>>;
  /** Linhas de `motor_postdeploy_propagacoes_consistencia` (migration 0149, subtarefa 3). */
  propagacoesConsistencia?: Array<Record<string, unknown>>;
}

function queryParaInfo(query: unknown): Chamada {
  // Percorre a árvore de chunks do drizzle (StringChunk/Param/SQL/Placeholder)
  // sem depender de toQuery(config), que exige o contexto do dialect.
  const partes: string[] = [];
  const params: unknown[] = [];
  const visitar = (chunk: unknown) => {
    if (chunk === undefined) return;
    if (typeof chunk === 'string' || typeof chunk === 'number' || typeof chunk === 'boolean') {
      // Valores primitivos interpolados no template viram parâmetros vinculados
      // (no buildQueryFromSourceParams do drizzle), não texto SQL.
      params.push(chunk);
      partes.push('?');
      return;
    }
    const obj = chunk as { constructor?: { name?: string }; value?: unknown; queryChunks?: unknown[] };
    const nome = obj?.constructor?.name ?? '';
    if (nome === 'StringChunk' && Array.isArray(obj.value)) {
      partes.push((obj.value as string[]).join(''));
      return;
    }
    if (nome === 'Param') {
      params.push(obj.value);
      partes.push('?');
      return;
    }
    if (nome === 'Placeholder') {
      partes.push('?');
      return;
    }
    if (Array.isArray(obj.queryChunks)) {
      obj.queryChunks.forEach(visitar);
      return;
    }
    params.push(chunk);
    partes.push('?');
  };
  visitar(query);
  return { sql: partes.join(''), params };
}

function novoServicoComDb(opcoes: DbOpcoes = {}) {
  const chamadas: Chamada[] = [];
  const execute = vi.fn(async (query: unknown) => {
    const info = queryParaInfo(query);
    chamadas.push(info);
    const normalizado = info.sql.replace(/\s+/g, ' ').toLowerCase();
    // Match em SQL cru. ORDEM IMPORTA: o EXISTS do filtro tarefa também cita
    // 'FROM deploy_requests dr', então a tabela principal
    // (motor_postdeploy_verifications pv) precisa ser casada antes da query
    // complementar (deploy_requests dr). NB: o walker do drizzle insere espaço
    // entre StringChunk e sql.raw, então os regex toleram \s* entre palavras.
    if (/COUNT\(\*\)\s+AS\s+total\s+FROM\s+motor_postdeploy_verifications/i.test(info.sql)) {
      return [[{ total: opcoes.total ?? 0 }]];
    }
    // Motivo (task-p2-1380): as duas consultas de fonte citam tabelas que
    // também aparecem nos matchers abaixo (tarefas/deploy_requests), então
    // são casadas ANTES deles.
    if (/FROM\s+tarefa_eventos/i.test(info.sql)) {
      return [[...(opcoes.eventos ?? [])]];
    }
    if (/FROM\s+motor_operation_log/i.test(info.sql)) {
      return [[...(opcoes.operacaoLog ?? [])]];
    }
    // Consistência propagada (subtarefa 3): cita deploy_requests no JOIN,
    // então precisa ser casada ANTES do matcher de tarefas do lote.
    if (/FROM\s+motor_postdeploy_propagacoes_consistencia/i.test(info.sql)) {
      return [[...(opcoes.propagacoesConsistencia ?? [])]];
    }
    if (/FROM\s+motor_postdeploy_verifications\s+pv/i.test(info.sql)) {
      return [[...(opcoes.verificacoes ?? [])]];
    }
    if (/FROM\s+tarefas\s+t/i.test(info.sql) && /LIKE/i.test(info.sql)) {
      // Query das tarefas corretivas do lote (external_id LIKE 'postdeploy-...')
      return [[...(opcoes.tarefasCorretivas ?? [])]];
    }
    if (/FROM\s+deploy_requests\s+dr/i.test(info.sql)) {
      // Query complementar de tarefas do lote (dr.batch_id IN (...))
      return [[...(opcoes.tarefasLote ?? [])]];
    }
    return [[]];
  });
  const service = Object.create(GerenteAgentesService.prototype) as GerenteAgentesService;
  // `dbDoMotor` é privado; o mock segue o padrão dos specs deste diretório.
  (service as unknown as { dbDoMotor: () => Promise<unknown> }).dbDoMotor = async () => ({ execute });
  return { service, chamadas, execute };
}

function selectDaListagem(chamadas: Chamada[]): Chamada {
  const select = chamadas.find(
    (c) => /FROM motor_postdeploy_verifications pv/i.test(c.sql) && !/COUNT\(\*\)/i.test(c.sql),
  );
  if (!select) throw new Error('SELECT da listagem de verificações não executado');
  return select;
}

/** hash8 idêntico ao cálculo do service/motor para o batch da fixture. */
const HASH8_BATCH_A = createHash('sha256').update('batch-20261215-a').digest('hex').slice(0, 8);

const linhaVerificacao: Record<string, unknown> = {
  id: 431,
  batch_id: 'batch-20261215-a',
  status: 'consistent',
  retry_count: 0,
  created_at: '2026-12-15T12:00:00Z',
  updated_at: '2026-12-15T12:05:00Z',
  batch_status: 'succeeded',
  batch_started_at: '2026-12-15T11:55:00Z',
  batch_finished_at: '2026-12-15T11:58:00Z',
  base_branch: 'base-desenvolvimento',
  expected_commit: 'eccf28c8',
};

describe('GerenteAgentesService — verificações pós-deploy (motor-v3/verificacoes-pos-deploy)', () => {
  it('lista com filtros status/tarefa/de/ate, paginação e ordenação created_at DESC', async () => {
    const { service, chamadas } = novoServicoComDb({
      total: 7,
      verificacoes: [linhaVerificacao],
      tarefasLote: [
        { batch_id: 'batch-20261215-a', id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' },
      ],
    });

    const resultado = await service.listarVerificacoesPosDeploy({
      status: 'consistent',
      tarefa: 'task-p2-1290',
      de: '2026-12-14',
      ate: '2026-12-15',
      page: 1,
      pageSize: 20,
    });

    expect(resultado.items).toHaveLength(1);
    expect(resultado.items[0]).toMatchObject({ id: 431, batch_id: 'batch-20261215-a' });
    // Tarefas do lote agregadas no item (query complementar, sem multiplicar linhas)
    expect((resultado.items[0] as { tarefas: unknown[] }).tarefas).toEqual([
      { id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' },
    ]);
    expect(resultado.total).toBe(7);
    expect(resultado.page).toBe(1);
    expect(resultado.pageSize).toBe(20);

    const select = selectDaListagem(chamadas);
    expect(select.sql).toContain('ORDER BY pv.created_at DESC, pv.id DESC');
    // Colunas explícitas; nunca SELECT *; verdict_json (LONGTEXT) NÃO na listagem.
    expect(select.sql).not.toMatch(/SELECT \*/i);
    expect(select.sql).not.toContain('verdict_json');
    // LEFT JOIN do lote para auditoria
    expect(select.sql).toContain('LEFT JOIN deploy_batches');
    // Filtros como parâmetros vinculados (sem interpolação de texto do usuário)
    expect(select.params).toEqual(
      expect.arrayContaining([
        'consistent',
        'task-p2-1290',
        'task-p2-1290',
        '2026-12-14 00:00:00',
        '2026-12-15 23:59:59',
        20,
        0,
      ]),
    );
    // Filtro tarefa casa por id numérico OU external_id (EXISTS sobre deploy_requests).
    expect(select.sql).toContain('EXISTS (SELECT 1 FROM deploy_requests dr JOIN tarefas t');
    expect(select.sql).toContain('t.id =');
    expect(select.sql).toContain('t.external_id =');
    // O COUNT usa os mesmos filtros (sem LIMIT/OFFSET).
    const contagem = chamadas.find((c) => /COUNT\(\*\)/i.test(c.sql));
    expect(contagem).toBeDefined();
    expect(contagem!.params).toContain('consistent');
  });

  it('aceita os statuses do ENUM real, incluindo incongruent e running', async () => {
    for (const status of ['pending', 'running', 'consistent', 'incongruent', 'inconclusive', 'failed']) {
      const { service, chamadas } = novoServicoComDb({ verificacoes: [] });
      await service.listarVerificacoesPosDeploy({ status });
      expect(selectDaListagem(chamadas).params).toContain(status);
    }
  });

  it('status fora do ENUM real → 400', async () => {
    const { service } = novoServicoComDb();
    await expect(service.listarVerificacoesPosDeploy({ status: 'ok' })).rejects.toThrow(BadRequestException);
    await expect(service.listarVerificacoesPosDeploy({ status: 'CONSISTENT' })).rejects.toThrow(BadRequestException);
    await expect(service.listarVerificacoesPosDeploy({ status: "pending' OR '1'='1" })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('filtro tarefa numérico vira parâmetro numérico; external_id segue como texto', async () => {
    const { service, chamadas } = novoServicoComDb({ verificacoes: [] });
    await service.listarVerificacoesPosDeploy({ tarefa: '1290' });
    expect(selectDaListagem(chamadas).params).toContain(1290);

    const { service: service2, chamadas: chamadas2 } = novoServicoComDb({ verificacoes: [] });
    await service2.listarVerificacoesPosDeploy({ tarefa: 'task-p2-1290' });
    expect(selectDaListagem(chamadas2).params).toContain('task-p2-1290');
  });

  it('aplica defaults de paginação e limita pageSize ao teto (100)', async () => {
    const { service, chamadas } = novoServicoComDb({ verificacoes: [] });
    const resultado = await service.listarVerificacoesPosDeploy({ pageSize: 5000, page: -3 });
    expect(resultado.page).toBe(1);
    expect(resultado.pageSize).toBe(100);
    const select = selectDaListagem(chamadas);
    expect(select.params).toContain(100);
    expect(select.params).toContain(0);
  });

  it('valida parâmetros de data: formato, dia inexistente e inversão de intervalo', async () => {
    const { service } = novoServicoComDb();
    await expect(service.listarVerificacoesPosDeploy({ de: '15/12/2026' })).rejects.toThrow(BadRequestException);
    await expect(service.listarVerificacoesPosDeploy({ ate: '2026-02-30' })).rejects.toThrow(BadRequestException);
    await expect(
      service.listarVerificacoesPosDeploy({ de: '2026-12-15', ate: '2026-12-01' }),
    ).rejects.toThrow(/invertidos/i);
  });

  it('lote sem pedido de deploy retorna tarefas [] (LEFT JOIN sem linhas no lote)', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, batch_id: 'batch-orfao' }],
      tarefasLote: [],
    });
    const resultado = await service.listarVerificacoesPosDeploy({});
    expect((resultado.items[0] as { tarefas: unknown[] }).tarefas).toEqual([]);
  });

  it('filtro tarefa ativo não confunde o matcher: EXISTS não vira query complementar', async () => {
    // Regressão do bug de ordem de matchers: o EXISTS do filtro tarefa também
    // cita 'FROM deploy_requests dr'; sem priorizar a tabela principal, o mock
    // devolvia a fixture de tarefas no lugar da verificação.
    const { service } = novoServicoComDb({
      total: 1,
      verificacoes: [linhaVerificacao],
      tarefasLote: [
        { batch_id: 'batch-20261215-a', id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' },
      ],
    });
    const resultado = await service.listarVerificacoesPosDeploy({ tarefa: 'task-p2-1290' });
    expect(resultado.items[0]).toMatchObject({ id: 431, batch_id: 'batch-20261215-a' });
    expect((resultado.items[0] as { tarefas: unknown[] }).tarefas).toEqual([
      { id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' },
    ]);
  });

  it('detalha com raw integral contendo quebras de linha preservadas', async () => {
    const raw = [
      'VEREDITO: INCONGRUENTE',
      '',
      '## Findings',
      '',
      '### Tarefa: task-p2-1290',
      '- Descrição: bundle antigo no ar',
      '- Evidência: GET /health devolveu build 20261214',
      '- Severidade: high',
    ].join('\n');
    const { service, chamadas } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'incongruent',
          retry_count: 1,
          verdict_json: JSON.stringify({ status: 'INCONGRUENTE', findings: [{ taskId: 'task-p2-1290', description: 'bundle antigo no ar', evidence: 'GET /health devolveu build 20261214', severity: 'high' }], raw, parseable: true }),
        },
      ],
      tarefasLote: [
        { batch_id: 'batch-20261215-a', id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' },
      ],
    });

    // O detalhe espalha as colunas de auditoria (Record<string, unknown>) —
    // o cast tipa os campos de auditoria acessados nas asserções abaixo.
    const detalhe = (await service.detalharVerificacaoPosDeploy(431)) as Record<string, unknown>;

    // verdict_json COMPLETO como persistido — raw com \n preservado.
    expect(detalhe.verdict).not.toBeNull();
    const verdict = detalhe.verdict as { status: string; raw: string; parseable: boolean };
    expect(verdict.status).toBe('INCONGRUENTE');
    expect(verdict.parseable).toBe(true);
    expect(verdict.raw).toBe(raw);
    expect(verdict.raw.split('\n').length).toBe(8);
    expect(detalhe.verdictParseError).toBe(false);
    expect(detalhe.manual).toBe(false);
    // Auditoria: lote, deploy_batches, retry_count, datas, tarefas.
    expect(detalhe.batch_id).toBe('batch-20261215-a');
    expect(detalhe.retry_count).toBe(1);
    expect(detalhe.created_at).toBe('2026-12-15T12:00:00Z');
    expect(detalhe.base_branch).toBe('base-desenvolvimento');
    expect(detalhe.tarefas).toEqual([
      { id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' },
    ]);
    // Best-effort: hoje não persistidos → null documentado (sem schema novo).
    expect(detalhe.consoleSession).toBeNull();
    expect(detalhe.mission).toBeNull();
    // best-effort passthrough: referência gravada no verdict_json seria exposta.
    const select = chamadas.find((c) => /FROM motor_postdeploy_verifications pv/i.test(c.sql));
    expect(select!.sql).toContain('verdict_json');
    expect(select!.sql).toContain('WHERE pv.id =');
    expect(select!.params).toContain(431);
  });

  it('regressão incidente 2026-12-15 (casos 431/443/454): raw RASGADO exposto sem perda', async () => {
    // Bug do join("\n") do Console rasgava a palavra VEREDITO por fragmentos de
    // streaming ("VER" / "EDITO: CONSISTENTE"). A verificação persistida tem
    // parseable=false; a rota deve expor o raw INTEGRAL (com as quebras) para a
    // UI mostrar o badge 'não parseável' — sem reconstruir nem truncar nada.
    const rawRasgado = 'O deploy foi concluído com sucesso.\nVER\nEDITO: CONSISTENTE\nNenhuma incongruência encontrada.';
    const { service } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          id: 443,
          status: 'inconclusive',
          verdict_json: JSON.stringify({ status: 'INCONCLUSIVO', findings: [], raw: rawRasgado, parseable: false }),
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(443);

    const verdict = detalhe.verdict as { status: string; raw: string; parseable: boolean };
    expect(verdict.parseable).toBe(false);
    // Raw rasgado preservado byte a byte (quebras no lugar da palavra partida).
    expect(verdict.raw).toBe(rawRasgado);
    expect(verdict.raw).toContain('VER\nEDITO: CONSISTENTE');
    expect(detalhe.verdictParseError).toBe(false);
    // healedNote NÃO existe no JSON atual → passthrough nunca fabrica o campo.
    expect('healedNote' in (detalhe.verdict as object)).toBe(false);
  });

  it('tolera shape MANUAL (verificação manual) sem raw/parseable fabricados', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'consistent',
          verdict_json: JSON.stringify({ status: 'MANUAL', manualVerificationRequired: true }),
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.verdict).toEqual({ status: 'MANUAL', manualVerificationRequired: true });
    expect(detalhe.manual).toBe(true);
    expect(detalhe.verdictParseError).toBe(false);
  });

  // ============================================================================
  // tarefasCorretivas no detalhe (tarefa de informação das corretivas na tela
  // pós-deploy) — campo ADITIVO do GET motor-v3/verificacoes-pos-deploy/:id.
  // Associação por external_id canônico `postdeploy-{hash8(batch)}-...`
  // (buildCorrectionExternalId, PostDeployVerifier); paridade do hash coberta
  // em motor-v3/test/postdeploy-id-bounds-2276.test.ts bloco (d).
  // ==========================================================================

  it('detalhe expõe tarefasCorretivas do lote e nunca vaza tarefas de outro batch', async () => {
    const corretiva1 = `postdeploy-${HASH8_BATCH_A}-1290-high-1765637039001`;
    const corretiva2 = `postdeploy-${HASH8_BATCH_A}-1290-low-1765637040002`;
    const { service, chamadas } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, status: 'incongruent' }],
      tarefasLote: [
        { batch_id: 'batch-20261215-a', id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' },
      ],
      tarefasCorretivas: [
        { id: 1301, external_id: corretiva2, titulo: 'Correção pós-deploy (low)' },
        { id: 1300, external_id: corretiva1, titulo: 'Correção pós-deploy (high)' },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.tarefasCorretivas).toEqual([
      { id: 1301, external_id: corretiva2, titulo: 'Correção pós-deploy (low)' },
      { id: 1300, external_id: corretiva1, titulo: 'Correção pós-deploy (high)' },
    ]);

    // Query de prefixo restrita ao hash8 do lote + ordenação canônica.
    const queryCorretivas = chamadas.find((c) => /FROM\s+tarefas\s+t/i.test(c.sql) && /LIKE/i.test(c.sql));
    expect(queryCorretivas).toBeDefined();
    const sqlNorm = queryCorretivas!.sql.replace(/\s+/g, ' ');
    // Regressão 500 (GET motor-v3/verificacoes-pos-deploy/:id): a SQL da query
    // de corretivas PRECISA começar com SELECT — o template que monta a instrução
    // já emitiu apenas a lista de colunas e o MySQL respondeu "Failed query".
    // O mock despacha por regex sobre tabelas/predicados sem validar o verbo,
    // então este assert é a única barreira contra regressão desse shape malformado.
    expect(/^SELECT\b/i.test(sqlNorm.trim())).toBe(true);
    // Lista de colunas canônica (VERIFICACOES_TAREFAS_COLUNAS no service):
    // id + external_id resolvido via COALESCE(NULLIF(...), CAST(id AS CHAR)) + titulo.
    expect(sqlNorm).toContain('t.`id`');
    expect(sqlNorm).toContain("COALESCE(NULLIF(t.`external_id`, ''), CAST(t.`id` AS CHAR)) AS `external_id`");
    expect(sqlNorm).toContain('t.`titulo`');
    expect(sqlNorm).toContain('ORDER BY t.created_at DESC, t.id DESC');
    expect(sqlNorm).not.toMatch(/SELECT \*/i);
    // O padrão LIKE é parâmetro vinculado `postdeploy-<hash8>-%` — tarefas de
    // outro batch têm hash8 diferente e o prefixo nunca as alcança; nenhum curinga
    // solto fora do sufixo '-%'.
    expect(queryCorretivas!.params).toEqual([`postdeploy-${HASH8_BATCH_A}-%`]);
  });

  it('verificação sem corretivas (inclusive histórica/consistente) retorna tarefasCorretivas []', async () => {
    for (const status of ['consistent', 'inconclusive'] as const) {
      const { service } = novoServicoComDb({ verificacoes: [{ ...linhaVerificacao, status }] });
      const detalhe = await service.detalharVerificacaoPosDeploy(431);
      expect(detalhe.tarefasCorretivas).toEqual([]);
    }
  });

  it('batch_id ausente não dispara query de corretivas e devolve campo vazio', async () => {
    const { service, chamadas } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, batch_id: null }],
    });
    const detalhe = await service.detalharVerificacaoPosDeploy(431);
    expect(detalhe.tarefasCorretivas).toEqual([]);
    expect(chamadas.filter((c) => /FROM\s+tarefas\s+t/i.test(c.sql))).toHaveLength(0);
  });

  it('verdict_json inválido → verdictParseError sem 500', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, verdict_json: '{verdict: raso, QUEBRADO' }],
    });
    const detalhe = await service.detalharVerificacaoPosDeploy(431);
    expect(detalhe.verdict).toBeNull();
    expect(detalhe.verdictParseError).toBe(true);

    const { service: service2 } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, verdict_json: '"apenas uma string"' }],
    });
    const detalhe2 = await service2.detalharVerificacaoPosDeploy(431);
    expect(detalhe2.verdict).toBeNull();
    expect(detalhe2.verdictParseError).toBe(true);
  });

  it('detalhe de verificação inexistente → NotFound; id inválido → BadRequest', async () => {
    const { service } = novoServicoComDb({ verificacoes: [] });
    await expect(service.detalharVerificacaoPosDeploy(999)).rejects.toThrow(NotFoundException);
    await expect(service.detalharVerificacaoPosDeploy(0)).rejects.toThrow(BadRequestException);
    await expect(service.detalharVerificacaoPosDeploy(1.5)).rejects.toThrow(BadRequestException);
    await expect(service.detalharVerificacaoPosDeploy(-2)).rejects.toThrow(BadRequestException);
  });

  it('somente SELECT: nenhuma chamada de escrita nas rotas', async () => {
    // Regressão do defeito 500 em GET motor-v3/verificacoes-pos-deploy/:id:
    // a rota de DETALHE precisa estar coberta — o mock despacha por regex sem
    // validar verbo e só um assert sobre TODAS as chamadas pega SQL que não
    // começa com SELECT. Fixture completa exercita corretivas + lote.
    const { service, execute } = novoServicoComDb({
      total: 1,
      verificacoes: [{ ...linhaVerificacao, status: 'incongruent' }],
      tarefasLote: [
        { batch_id: 'batch-20261215-a', id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' },
      ],
      tarefasCorretivas: [
        { id: 1300, external_id: `postdeploy-${HASH8_BATCH_A}-1290-high-1765637039001`, titulo: 'Correção pós-deploy (high)' },
      ],
    });
    await service.listarVerificacoesPosDeploy({ status: 'pending' });
    await service.detalharVerificacaoPosDeploy(431);
    expect(execute.mock.calls.length).toBeGreaterThan(4); // listagem + detalhe (verificação, lote, corretivas)
    for (const chamada of execute.mock.calls) {
      const sql = queryParaInfo(chamada[0]).sql.replace(/\s+/g, ' ').trim().toUpperCase();
      expect(sql.startsWith('SELECT')).toBe(true);
    }
  });

  it('observabilidade do claim (subtarefa 5): expõe sessão, intenção e lease viva sem expor verdict_json na listagem', async () => {
    const { service, chamadas } = novoServicoComDb({
      total: 1,
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'running',
          monitor_session_key: null,
          session_key_expected: 'analysis-monitor-prevista-431',
          claim_execution_id: 'postdeploy-batch-20261215-a-431',
          intent_lease_expires_at: '2026-12-15T12:02:00Z',
          lease_expires_at: '2026-12-15T12:07:00Z',
          lease_active: 1,
        },
      ],
      tarefasLote: [],
    });
    const resultado = await service.listarVerificacoesPosDeploy({});

    const select = selectDaListagem(chamadas);
    const sql = select.sql.replace(/\s+/g, ' ');
    expect(sql).toContain('pv.`monitor_session_key`');
    expect(sql).toContain('pv.`session_key_expected`');
    expect(sql).toContain('pv.`claim_execution_id`');
    expect(sql).toContain('pv.`intent_lease_expires_at`');
    expect(sql).toContain('AS lease_expires_at');
    expect(sql).toContain('AS lease_active');
    expect(sql).toContain('LEFT JOIN motor_active_executions mae');
    expect(sql).toContain("mae.`phase` = 'postdeploy_monitor'");
    expect(sql).not.toContain('verdict_json');
    expect(sql).not.toMatch(/SELECT \*/i);

    // Contrato aditivo: os campos novos chegam na linha (linhas históricas
    // simplesmente vêm null/0) e o shape antigo continua presente.
    expect(resultado.items[0]).toMatchObject({
      id: 431,
      batch_id: 'batch-20261215-a',
      monitor_session_key: null,
      claim_execution_id: 'postdeploy-batch-20261215-a-431',
      lease_expires_at: '2026-12-15T12:07:00Z',
      lease_active: 1,
    });
  });

  it('detalhe expõe os campos de intenção/lease (aditivos) para o painel Retomada', async () => {
    const { service, chamadas } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'running',
          retry_count: 1,
          monitor_session_key: '',
          session_key_expected: 'analysis-monitor-prevista-431',
          claim_execution_id: 'postdeploy-batch-20261215-a-431',
          intent_lease_expires_at: '2026-12-15T12:02:00Z',
          lease_expires_at: '2026-12-15T12:07:00Z',
          lease_active: 0,
          verdict_json: JSON.stringify({ status: 'INCONCLUSIVO', findings: [], raw: '', parseable: true }),
        },
      ],
    });
    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    const select = chamadas.find((c) => /verdict_json/i.test(c.sql) && /WHERE pv\.id =/i.test(c.sql));
    expect(select).toBeDefined();
    expect(select!.sql).toContain('LEFT JOIN motor_active_executions mae');

    expect(detalhe).toMatchObject({
      id: 431,
      status: 'running',
      retry_count: 1,
      claim_execution_id: 'postdeploy-batch-20261215-a-431',
      lease_expires_at: '2026-12-15T12:07:00Z',
      lease_active: 0,
    });
  });

  // ============================================================================
  // motivo estruturado (task-p2-1380, subtarefa 1) — campo ADITIVO do detalhe
  // para status failed/inconclusive. Prioridade determinística:
  // evento (tarefa_eventos batch:<batchId>) → verdict_json → operation log.
  // Nenhuma fonte ⇒ null. Texto de modelo sempre sanitizado (backstop).
  // ============================================================================

  it('failed com verdict_json NULL + evento postdeploy_verification_finished expõe o erro real', async () => {
    const { service, chamadas } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, status: 'failed', verdict_json: null }],
      eventos: [
        {
          evento: 'postdeploy_verification_finished',
          payload: {
            success: false,
            attempts: 2,
            model: 'qwen4-35b-a3b',
            error: 'run_timeout: a sessão do worker expirou em 5400s',
          },
          created_at: '2026-12-15T12:06:00Z',
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.motivo).toEqual({
      codigo: 'verificacao_falhou',
      descricao: 'Verificação pós-deploy falhou: run_timeout: a sessão do worker expirou em 5400s',
      fonte: 'evento',
      detalhes: { success: false, attempts: 2, model: 'qwen4-35b-a3b', error: 'run_timeout: a sessão do worker expirou em 5400s' },
    });
    // Contrato existente intacto: verdict NULL segue exposto como null.
    expect(detalhe.verdict).toBeNull();
    expect(detalhe.verdictParseError).toBe(false);
    // A consulta de eventos usa a chave canônica batch:<batchId>.
    const qEventos = chamadas.find((c) => /FROM tarefa_eventos/i.test(c.sql));
    expect(qEventos?.params).toContain('batch:batch-20261215-a');
  });

  it('failed parede física: evento vence o verdict {wall:true,signature} e traz label/error/attempts/model', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'failed',
          verdict_json: JSON.stringify({ wall: true, signature: 'context_compaction' }),
        },
      ],
      eventos: [
        {
          evento: 'postdeploy_physical_wall',
          payload: {
            signature: 'context_compaction',
            label: 'Compactação de contexto não recuperada',
            error: 'contexto compactado sem resposta final',
            attempts: 3,
            model: 'qwen3.8-flash-next-q8',
          },
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.motivo).toMatchObject({
      codigo: 'parede_fisica_verificacao',
      fonte: 'evento',
      detalhes: {
        signature: 'context_compaction',
        label: 'Compactação de contexto não recuperada',
        error: 'contexto compactado sem resposta final',
        attempts: 3,
        model: 'qwen3.8-flash-next-q8',
      },
    });
    expect(String(detalhe.motivo?.descricao)).toContain('parede física');
    // Sem evento, a mesma linha cairia no verdict (fonte 2) — coberto adiante.
  });

  it('inconclusive parseável com findings: motivo vem do verdict_json com findings sanitizados', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'inconclusive',
          verdict_json: JSON.stringify({
            status: 'INCONCLUSIVO',
            parseable: true,
            raw: 'VEREDITO: INCONCLUSIVO\n...',
            findings: [
              {
                taskId: 'task-p2-1380',
                description: 'Sem acesso ao banco para conferir a tabela — conexão era mysql://app:Segredo123@10.0.0.9:3306/bd',
                evidence: 'password=SuperSecreta99',
                severity: 'medium',
              },
            ],
          }),
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.motivo).toMatchObject({
      codigo: 'veredito_inconclusivo',
      fonte: 'verdict_json',
      detalhes: { status: 'INCONCLUSIVO', parseable: true },
    });
    const serializado = JSON.stringify(detalhe.motivo);
    expect(serializado).not.toContain('Segredo123');
    expect(serializado).not.toContain('SuperSecreta99');
    expect(serializado).toContain('***');
    expect(String(detalhe.motivo?.descricao)).toMatch(/^Veredito INCONCLUSIVO do modelo: Sem acesso ao banco/);
  });

  it('inconclusive não parseável: raw vazio → inconclusivo_sem_resposta; raw fora do contrato → veredito_nao_parseavel', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'inconclusive',
          verdict_json: JSON.stringify({ status: 'INCONCLUSIVO', findings: [], raw: '', parseable: false }),
        },
      ],
    });
    const vazio = await service.detalharVerificacaoPosDeploy(431);
    expect(vazio.motivo).toMatchObject({
      codigo: 'inconclusivo_sem_resposta',
      fonte: 'verdict_json',
      detalhes: { parseable: false, rawVazio: true },
    });

    const { service: service2 } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'inconclusive',
          verdict_json: JSON.stringify({
            status: 'INCONCLUSIVO',
            findings: [],
            raw: 'texto livre sem o marcador de veredito',
            parseable: false,
          }),
        },
      ],
    });
    const naoParseavel = await service2.detalharVerificacaoPosDeploy(431);
    expect(naoParseavel.motivo).toMatchObject({
      codigo: 'veredito_nao_parseavel',
      fonte: 'verdict_json',
      detalhes: { parseable: false, rawVazio: false },
    });

    // JSON inválido persistido: motivo explica sem 500 e sem perder verdictParseError.
    const { service: service3 } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, status: 'failed', verdict_json: '{nao-e-json' }],
    });
    const invalido = await service3.detalharVerificacaoPosDeploy(431);
    expect(invalido.verdictParseError).toBe(true);
    expect(invalido.motivo).toMatchObject({ codigo: 'veredito_invalido', fonte: 'verdict_json' });
  });

  it('manual: shape MANUAL persistido em linha failed/inconclusive → motivo verificacao_manual', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'inconclusive',
          verdict_json: JSON.stringify({ status: 'MANUAL', manualVerificationRequired: true }),
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.manual).toBe(true);
    expect(detalhe.motivo).toMatchObject({
      codigo: 'verificacao_manual',
      fonte: 'verdict_json',
      detalhes: { status: 'MANUAL', manualVerificationRequired: true },
    });
  });

  it('linha legada sem nenhuma fonte derivável → motivo null (sem 500, sem campo fabricado)', async () => {
    const { service, chamadas } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, status: 'failed', verdict_json: null }],
      eventos: [],
      operacaoLog: [],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.motivo).toBeNull();
    // Fallback da fonte 3 consultado (última linha failed do lote) e vazio.
    const qLog = chamadas.find((c) => /FROM motor_operation_log/i.test(c.sql));
    expect(qLog?.params).toContain('batch-20261215-a');
    expect(String(qLog?.sql)).toContain("phase = 'failed'");
  });

  it('motivo só existe para failed/inconclusive e nunca dispara consulta extra em outros status', async () => {
    const { service, chamadas } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'incongruent',
          verdict_json: JSON.stringify({ status: 'INCONGRUENTE', findings: [], raw: 'x', parseable: true }),
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.motivo).toBeNull();
    expect(chamadas.some((c) => /FROM tarefa_eventos/i.test(c.sql))).toBe(false);
    expect(chamadas.some((c) => /FROM motor_operation_log/i.test(c.sql))).toBe(false);
  });

  it('fonte 3 (operation log): última linha failed postdeploy do lote explica quando não há evento nem verdict', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, status: 'failed', verdict_json: null }],
      eventos: [],
      operacaoLog: [
        {
          id: 702453,
          reason_code: 'postdeploy_physical_wall',
          result_json: JSON.stringify({ error: 'vllm recusou a requisição: ctx 8192 estourado' }),
          input_json: null,
          created_at: '2026-12-15T12:04:00Z',
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.motivo).toMatchObject({
      codigo: 'parede_fisica_verificacao',
      fonte: 'operation_log',
      detalhes: { reasonCode: 'postdeploy_physical_wall', operationLogId: 702453 },
    });
    expect(String(detalhe.motivo?.descricao)).toContain('ctx 8192 estourado');
  });

  it("inconclusive com evento postdeploy_verification_run_empty_blocked e log postdeploy_verification_failed", async () => {
    const { service } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, status: "inconclusive", verdict_json: null }],
      eventos: [
        {
          evento: "postdeploy_verification_run_empty_blocked",
          payload: { blockReason: "verification_run_empty", retryCount: 2, error: "raw vazio duas vezes seguidas", attempts: 2, model: "qwen4-35b-a3b" },
        },
      ],
    });

    const detalhe = await service.detalharVerificacaoPosDeploy(431);

    expect(detalhe.motivo).toMatchObject({
      codigo: "inconclusivo_sem_resposta",
      fonte: "evento",
      detalhes: { blockReason: "verification_run_empty", retryCount: 2, attempts: 2 },
    });

    const { service: service2 } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, status: "failed", verdict_json: null }],
      eventos: [],
      operacaoLog: [
        {
          id: 702999,
          reason_code: "postdeploy_verification_failed",
          result_json: JSON.stringify({ error: "falha ao resolver o alvo do deploy" }),
          input_json: null,
          created_at: "2026-12-15T12:09:00Z",
        },
      ],
    });
    const viaLog = await service2.detalharVerificacaoPosDeploy(431);
    expect(viaLog.motivo).toMatchObject({
      codigo: "verificacao_falhou",
      fonte: "operation_log",
      detalhes: { reasonCode: "postdeploy_verification_failed" },
    });
    expect(String(viaLog.motivo?.descricao)).toContain("falha ao resolver o alvo do deploy");
  });

  it('paridade do backstop de credenciais com motor-v3 (sanitizarVereditoPostDeploy)', async () => {
    const amostras = [
      'mysql://user:senha123@host:3306/db',
      'connect failed: password=abc123XYZ',
      '-pSenha#2026! mysql -u root',
      'token: "ghp_xxx"',
      'texto limpo sem credencial',
    ];
    for (const amostra of amostras) {
      expect(removerCredenciaisDeTexto(amostra)).toBe(removerCredenciaisMotor(amostra));
    }
  });
});

// ============================================================================
// POST motor-v3/verificacoes-pos-deploy/:id/refazer (refazer-verificacao-
// posdeploy-1, subtarefa 2383) — único caminho mutável da tela. A transação
// (drizzle `db.transaction`) agrupa: SELECT FOR UPDATE → 404/409 → UPDATE
// failed→pending (retry_count/verdict_json preservados) → INSERT canônico no
// motor_outbox COM destination_queue='motor.postdeploy' → INSERT de auditoria
// em motor_operation_log. O mock percorre a mesma árvore de chunks do drizzle
// (queryParaInfo) e devolve resultados por forma de SQL.
// ============================================================================

/** Linha default usada quando a fixture não cita `linha` (casos que só
 * importam o fluxo posterior — fila customizada etc.). */
const linhaFailedPadrao = {
  id: 431,
  batch_id: 'batch-20261215-a',
  status: 'failed',
  retry_count: 2,
};

interface TxFixture {
  /** Ausente → linhaFailedPadrao; `null` → verificação inexistente. */
  linha?: Record<string, unknown> | null;
  tarefaPrimaria?: { task_id: string } | null;
  affectedRows?: number;
}

function novoServicoComTx(fixture: TxFixture = {}) {
  const chamadas: Chamada[] = [];
  const execute = vi.fn(async (query: unknown) => {
    const info = queryParaInfo(query);
    chamadas.push(info);
    const sqlNorm = info.sql.replace(/\s+/g, ' ');
    if (/^ ?SELECT pv\.id, pv\.batch_id, pv\.status, pv\.retry_count FROM motor_postdeploy_verifications pv WHERE pv\.id = \? LIMIT 1 FOR UPDATE ?$/i.test(sqlNorm)) {
      // ausente explícito → linha inexistente ([]); presente → cópia da fixture
      const linhaFixture = 'linha' in fixture ? fixture.linha : linhaFailedPadrao;
      // array vazio explícito → [] (NUNCA spread de array dentro de matriz — colapsa para [[]]);
      // fixture presente → cópia defensiva da linha.
      if (!linhaFixture) return [[...([] as Record<string, unknown>[])]];
      return [[{ ...(linhaFixture as Record<string, unknown>) }]];
    }
    if (/FROM deploy_requests dr JOIN tarefas t/i.test(sqlNorm)) {
      return [[...(fixture.tarefaPrimaria ? [fixture.tarefaPrimaria] : [])]];
    }
    if (/^ ?UPDATE motor_postdeploy_verifications/i.test(sqlNorm)) {
      return [{ affectedRows: fixture.affectedRows ?? 1 }];
    }
    return [{}];
  });
  const service = Object.create(GerenteAgentesService.prototype) as GerenteAgentesService;
  (service as unknown as { dbDoMotor: () => Promise<unknown> }).dbDoMotor = async () => ({
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ execute }),
    execute,
  });
  return { service, chamadas, execute };
}

function chamadasPor(regex: RegExp, chamadas: Chamada[]): Chamada[] {
  return chamadas.filter((c) => regex.test(c.sql.replace(/\s+/g, ' ')));
}

/** Primeira chamada casada — o `toHaveLength(n)` anterior já garante a existência;
 * o non-null assertion satisfaz o strict sem repetir guard em cada acesso. */
function primeiraChamada(chamadas: Chamada[], regex: RegExp): Chamada {
  const achada = chamadasPor(regex, chamadas)[0];
  if (!achada) throw new Error(`Nenhuma chamada casa com ${String(regex)}`);
  return achada;
}

const atorTeste = { id: '42', nome: 'alexandre@global.com' };
// reusa a linha padrão da fixture de tx (mesma forma)
const linhaFailed = linhaFailedPadrao;

describe('GerenteAgentesService — POST refazer verificação pós-deploy (subtarefa 2383)', () => {
  it('sucesso: failed→pending na MESMA transação com outbox canônico motor.postdeploy e operation log', async () => {
    const { service, chamadas } = novoServicoComTx({
      linha: linhaFailed,
      tarefaPrimaria: { task_id: 'task-p2-1290' },
    });

    const resultado = await service.refazerVerificacaoPosDeploy(431, atorTeste);

    expect(resultado).toMatchObject({
      id: 431,
      batch_id: 'batch-20261215-a',
      status: 'pending',
      retry_count: 2,
      mensagem: {
        taskId: 'task-p2-1290',
        fila: 'motor.postdeploy',
        executionId: 'postdeploy-refazer-batch-20261215-a-2',
      },
    });
    // messageId determinístico de formato uuid (aleatório por chamada)
    expect(resultado.mensagem.messageId).toMatch(/^[0-9a-f-]{36}$/);

    // (1) tranca a linha ANTES de decidir
    expect(chamadasPor(/FOR UPDATE/i, chamadas)).toHaveLength(1);

    // (2) UPDATE: só status/updated_at — retry_count e verdict_json NUNCA no SET
    const update = primeiraChamada(chamadas, /^ ?UPDATE motor_postdeploy_verifications/i);
    expect(update.sql).toContain("status = 'pending'");
    expect(update.sql).toContain("AND status IN ('failed', 'inconclusive', 'awaiting_human')");
    expect(update.sql).not.toMatch(/retry_count/i);
    expect(update.sql).not.toMatch(/verdict_json/i);

    // (3) outbox: INSERT canônico (espelho outboxInsert.ts) com destino EXPLÍCITO
    const outboxCall = primeiraChamada(chamadas, /INSERT INTO motor_outbox/i);
    const outboxSql = outboxCall.sql.replace(/\s+/g, ' ');
    expect(outboxSql).toContain('destination_queue');
    expect(outboxSql).toContain('ON DUPLICATE KEY UPDATE message_id = message_id');
    // tipo é StringChunk literal no SQL (não param); destino/fila são params
    expect(outboxSql).toContain("'DEPLOY_BATCH_SUCCEEDED'");
    expect(outboxCall.params).toContain('motor.postdeploy');
    expect(outboxCall.params).toContain('postdeploy-refazer-batch-20261215-a-2');
    expect(outboxCall.params).toContain('task-p2-1290');
    const payload = outboxCall.params.find(
      (p) => typeof p === 'string' && p.includes('"batchId"'),
    ) as string;
    expect(JSON.parse(payload)).toEqual({ batchId: 'batch-20261215-a', retry: true });

    // (4) auditoria da ação humana — fase/outcome/reason_code são StringChunks
    // literais no SQL; apenas os JSONs de input/result e o taskId são params.
    const oplogCall = primeiraChamada(chamadas, /INSERT INTO motor_operation_log/i);
    const oplogSql = oplogCall.sql.replace(/\s+/g, ' ');
    expect(oplogSql).toContain("'postdeploy_manual_refazer'");
    expect(oplogSql).toContain("'action'");
    expect(oplogSql).toContain("'executed'");
    const atorJson = oplogCall.params.find(
      (p) => typeof p === 'string' && p.includes('"ator"'),
    ) as string;
    expect(JSON.parse(atorJson).ator).toEqual(atorTeste);
  });

  it('taskId nunca vazio: lote sem deploy_requests usa o batchId como fallback', async () => {
    const { service, chamadas } = novoServicoComTx({ linha: linhaFailed, tarefaPrimaria: null });
    const resultado = await service.refazerVerificacaoPosDeploy(431, atorTeste);
    expect(resultado.mensagem.taskId).toBe('batch-20261215-a');
    const outbox = primeiraChamada(chamadas, /INSERT INTO motor_outbox/i);
    expect(outbox.params).toContain('batch-20261215-a');
  });

  it('execution_id bounded ≤200 BYTES mesmo com batch_id gigante (regra MySQL: bytes, não chars)', async () => {
    const batchGigante = `b-${'á'.repeat(260)}`; // 2 bytes/char → estoura 200 fácil
    const { service } = novoServicoComTx({ linha: { ...linhaFailed, batch_id: batchGigante } });
    const resultado = await service.refazerVerificacaoPosDeploy(431, atorTeste);
    const bytes = Buffer.byteLength(resultado.mensagem.executionId, 'utf8');
    expect(bytes).toBeLessThanOrEqual(200);
    // início (prefixo lido pelo predicate HUMAN_REDO_SQL) preservado
    expect(resultado.mensagem.executionId.startsWith('postdeploy-refazer-')).toBe(true);
  });

  it('inconclusive é refazível (task-p2-1362): mesma transição →pending com outbox e auditoria', async () => {
    const { service, chamadas } = novoServicoComTx({
      linha: { ...linhaFailedPadrao, status: 'inconclusive' },
      tarefaPrimaria: { task_id: 'task-p2-1362' },
    });

    const resultado = await service.refazerVerificacaoPosDeploy(431, atorTeste);

    expect(resultado).toMatchObject({
      id: 431,
      status: 'pending',
      retry_count: 2,
      mensagem: {
        taskId: 'task-p2-1362',
        fila: 'motor.postdeploy',
        executionId: 'postdeploy-refazer-batch-20261215-a-2',
      },
    });
    const update = primeiraChamada(chamadas, /^ ?UPDATE motor_postdeploy_verifications/i);
    expect(update.sql).toContain("AND status IN ('failed', 'inconclusive', 'awaiting_human')");
    expect(chamadasPor(/INSERT INTO motor_outbox/i, chamadas)).toHaveLength(1);
    expect(chamadasPor(/INSERT INTO motor_operation_log/i, chamadas)).toHaveLength(1);
  });

  it('409 quando status != failed — NENHUM write (update/outbox/operation log) acontece', async () => {
    const { service, chamadas } = novoServicoComTx({
      linha: { ...linhaFailed, status: 'consistent' },
    });
    await expect(service.refazerVerificacaoPosDeploy(431, atorTeste)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(chamadasPor(/UPDATE motor_postdeploy_verifications/i, chamadas)).toHaveLength(0);
    expect(chamadasPor(/INSERT INTO motor_outbox/i, chamadas)).toHaveLength(0);
    expect(chamadasPor(/INSERT INTO motor_operation_log/i, chamadas)).toHaveLength(0);
  });

  it('404 quando a verificação não existe — nenhum write', async () => {
    const { service, chamadas } = novoServicoComTx({ linha: null });
    await expect(service.refazerVerificacaoPosDeploy(999, atorTeste)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(chamadas).toHaveLength(1); // apenas o SELECT FOR UPDATE (restaurado)
  });

  it('400 para id inválido antes de tocar o banco', async () => {
    const { service, chamadas } = novoServicoComTx({});
    await expect(service.refazerVerificacaoPosDeploy(0, atorTeste)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.refazerVerificacaoPosDeploy(1.5, atorTeste)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(chamadas).toHaveLength(0);
  });

  it('corrida: UPDATE com affectedRows=0 (outro pedido venceu) → 409 sem publicar mensagem', async () => {
    const { service, chamadas } = novoServicoComTx({
      linha: linhaFailed,
      tarefaPrimaria: { task_id: 'task-p2-1290' },
      affectedRows: 0,
    });
    await expect(service.refazerVerificacaoPosDeploy(431, atorTeste)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(chamadasPor(/INSERT INTO motor_outbox/i, chamadas)).toHaveLength(0);
    expect(chamadasPor(/INSERT INTO motor_operation_log/i, chamadas)).toHaveLength(0);
  });

  it('fila respeita MOTOR_POSTDEPLOY_QUEUE (mesma resolução do verifier)', async () => {
    const anterior = process.env.MOTOR_POSTDEPLOY_QUEUE;
    process.env.MOTOR_POSTDEPLOY_QUEUE = ' motor.postdeploy.canary ';
    try {
      const { service } = novoServicoComTx({ linha: linhaFailed });
      const resultado = await service.refazerVerificacaoPosDeploy(431, atorTeste);
      expect(resultado.mensagem.fila).toBe('motor.postdeploy.canary');
    } finally {
      if (anterior === undefined) delete process.env.MOTOR_POSTDEPLOY_QUEUE;
      else process.env.MOTOR_POSTDEPLOY_QUEUE = anterior;
    }
  });
});

/**
 * Consistência propagada (tarefa revisão-da-incongruente, subtarefa 3):
 * o campo é ADITIVO — o veredito persistido (status + verdict_json) continua
 * INCONGRUENTE; a API apenas informa por qual corretiva a origem foi resolvida.
 */
describe('GerenteAgentesService — consistência propagada nas verificações pós-deploy (subtarefa 3)', () => {
  const corretivaExternalId = 'postdeploy-abc12345-1301-high-1765637039001';
  const propagacao = {
    propagada_por_external_id: corretivaExternalId,
    verificacao_batch_id: 'batch-20261220-c',
    origem_task_ids: '1290',
  };

  it('detalhe expõe consistenciaPropagada {por, em, cadeia} sem alterar o veredito INCONGRUENTE', async () => {
    const raw = 'VEREDITO: INCONGRUENTE\n- bundle antigo no ar';
    const { service, chamadas } = novoServicoComDb({
      verificacoes: [
        {
          ...linhaVerificacao,
          status: 'incongruent',
          verdict_json: JSON.stringify({
            status: 'INCONGRUENTE',
            findings: [{ taskId: 'task-p2-1290', description: 'bundle antigo', evidence: 'GET /health', severity: 'high' }],
            raw,
            parseable: true,
          }),
        },
      ],
      tarefasLote: [{ batch_id: 'batch-20261215-a', id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' }],
      propagacoesConsistencia: [propagacao],
    });

    const detalhe = (await service.detalharVerificacaoPosDeploy(431)) as Record<string, unknown>;

    expect(detalhe.consistenciaPropagada).toEqual({
      por: corretivaExternalId,
      em: 'batch-20261220-c',
      cadeia: [1290],
    });
    // O veredito ORIGINAL permanece intacto (auditoria) — nada foi sobrescrito.
    expect(detalhe.status).toBe('incongruent');
    const verdict = detalhe.verdict as { status: string; raw: string };
    expect(verdict.status).toBe('INCONGRUENTE');
    expect(verdict.raw).toBe(raw);

    // Query dedicada, somente leitura e parametrizada pelo batch do lote.
    const query = chamadas.find((c) => /FROM motor_postdeploy_propagacoes_consistencia/i.test(c.sql));
    expect(query).toBeDefined();
    expect(query!.sql.trim().toUpperCase().startsWith('SELECT')).toBe(true);
    expect(query!.params).toContain('batch-20261215-a');
    expect(query!.sql).not.toMatch(/SELECT \*/i);
  });

  it('listagem expõe consistenciaPropagada por item e mantém o status original', async () => {
    const { service, chamadas } = novoServicoComDb({
      total: 1,
      verificacoes: [{ ...linhaVerificacao, status: 'incongruent' }],
      tarefasLote: [{ batch_id: 'batch-20261215-a', id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' }],
      propagacoesConsistencia: [propagacao],
    });

    const resultado = await service.listarVerificacoesPosDeploy({});
    const item = resultado.items[0] as Record<string, unknown>;
    expect(item.consistenciaPropagada).toEqual({
      por: corretivaExternalId,
      em: 'batch-20261220-c',
      cadeia: [1290],
    });
    expect(item.status).toBe('incongruent');
    // A listagem continua sem verdict_json (LONGTEXT) nem SELECT *.
    const select = selectDaListagem(chamadas);
    expect(select.sql).not.toMatch(/SELECT \*/i);
    expect(select.sql).not.toContain('verdict_json');
  });

  it('sem propagação → consistenciaPropagada null (listagem e detalhe), comportamento antigo preservado', async () => {
    const { service } = novoServicoComDb({
      total: 1,
      verificacoes: [{ ...linhaVerificacao, status: 'consistent' }],
      tarefasLote: [{ batch_id: 'batch-20261215-a', id: 1290, external_id: 'task-p2-1290', titulo: 'Cockpit HTML' }],
      propagacoesConsistencia: [],
    });

    const lista = await service.listarVerificacoesPosDeploy({});
    expect((lista.items[0] as Record<string, unknown>).consistenciaPropagada).toBeNull();
    const detalhe = (await service.detalharVerificacaoPosDeploy(431)) as Record<string, unknown>;
    expect(detalhe.consistenciaPropagada).toBeNull();
    expect(detalhe.status).toBe('consistent');
  });

  it('falha na consulta de propagação é fail-open: detalhe continua respondendo', async () => {
    const { service } = novoServicoComDb({ verificacoes: [linhaVerificacao] });
    const db = await (service as unknown as { dbDoMotor: () => Promise<{ execute: unknown }> }).dbDoMotor();
    const original = db.execute as (q: unknown) => Promise<unknown>;
    db.execute = async (q: unknown) => {
      const info = queryParaInfo(q);
      if (/motor_postdeploy_propagacoes_consistencia/i.test(info.sql)) {
        throw new Error("Table 'motor_postdeploy_propagacoes_consistencia' doesn't exist");
      }
      return original(q);
    };

    const detalhe = (await service.detalharVerificacaoPosDeploy(431)) as Record<string, unknown>;
    expect(detalhe.consistenciaPropagada).toBeNull();
    expect(detalhe.id).toBe(431);
  });

  it('motivo da verificação continua respondendo para failed/inconclusive (sem regressão)', async () => {
    const { service } = novoServicoComDb({
      verificacoes: [{ ...linhaVerificacao, status: 'failed', retry_count: 2 }],
      eventos: [
        {
          evento: 'postdeploy_verification_finished',
          payload: { success: false, attempts: 2, error: 'Gateway sem resposta em 300s' },
          created_at: '2026-12-15T12:06:00Z',
        },
      ],
    });
    const detalhe = (await service.detalharVerificacaoPosDeploy(431)) as Record<string, unknown>;
    const motivo = detalhe.motivo as { codigo: string; descricao: string; fonte: string } | null;
    expect(motivo).not.toBeNull();
    expect(motivo!.fonte).toBe('evento');
    expect(motivo!.descricao).toContain('Gateway sem resposta');
    expect(detalhe.consistenciaPropagada).toBeNull();
  });
});
