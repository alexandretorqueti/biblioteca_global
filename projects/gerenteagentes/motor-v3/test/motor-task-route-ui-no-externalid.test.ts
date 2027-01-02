// @vitest-environment node
// Tarefa 1389 (subtarefa 2) — Mapa de agentes mostrava 'Planejadas' tarefas
// criadas pela UI (tarefas.external_id = NULL) mesmo com todas as subtarefas
// verified e deploy succeeded. Causa-raiz: GET /api/motor/task/:id localizava a
// linha mas calculava o status com a string CRUA da URL (`task-<id>` sintético),
// e DerivedTaskStatusResolver casa `external_id = ? OR CAST(id AS CHAR) = ?` com
// a MESMA string → sem linha → fallback 'planned' (DerivedTaskStatus.ts L66).
// Classe recorrente: "normalizado por uma porta, cru pela porta irmã".
//
// Estratégia (padrão mysql-local da suíte, cf. postdeploy-verifier-claim-bootscan
// .test.ts no harness mock + realtime-status-drift-reconciler-mysql.test.ts no
// scratch): start.ts não exporta o handler HTTP (side-effects de boot), então a
// evidência vem em duas camadas que se completam:
//   Parte A — MySQL REAL (scratch): o DerivedTaskStatusResolver de verdade,
//     alimentado pelos fatos exatos do incidente, executando o contrato canônico
//     do handler (lookup `WHERE t.external_id = ? OR t.id = ?` + resolve com
//     String(tarefa.id)) e o contrato do adjustment (lookup por id canônico +
//     gate deployed/completed). Cada caso inclui a prova anti-regresso: a forma
//     CRUA `task-<id>` entregue direto ao resolver ainda devolve 'planned' — é
//     exatamente por isso que o handler tem que normalizar antes.
//   Parte B — wiring em start.ts (readFile + asserts, precedente:
//     active-execution-sweeper.test.ts §"Wiring no start.ts"): o handler real usa
//     o id canônico, os irmãos de comparação de execução normalizam, o adjustment
//     move o lookup para antes do gate, e by-status não deriva status próprio
//     (sem dupla fonte).
import { readFile } from 'node:fs/promises'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DerivedTaskStatusResolver } from '../src/status/DerivedTaskStatus.js'
import {
  buildByStatusPayload,
  fetchCapacityWaitingTasks,
} from '../src/status/CapacityWaitVisibility.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  REALTIME_PROJECTION_SCRATCH_DDL,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

let pool: Pool
let admin: import('mysql2/promise').Connection | undefined
let database = ''
let resolver: DerivedTaskStatusResolver

/** `projetos_captados` mínima (o lookup do handler faz LEFT JOIN; fiel às
 * demais suítes e2e, ex. gf15). FKs omitidas — mesma redução do scratch. */
const PROJETOS_CAPTADOS_SCRATCH_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS \`projetos_captados\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`nome\` varchar(200) NULL,
    \`slug\` varchar(100) NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_projetos_slug\` (\`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

async function seedTask(id: number, opts: {
  externalId?: string | null
  subtasks?: Array<{ status: string; completionKind?: string | null; workspaceStatus?: string | null }>
  deploySucceeded?: boolean
  capacityWait?: boolean
} = {}): Promise<void> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo)
     VALUES (?, 1, 'tarefa 1389', ?, 'desenvolvimento')`,
    [id, opts.externalId ?? null],
  )
  await pool.query(
    `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, created_at, updated_at)
     VALUES (?, NOW(), NOW(), NOW())`,
    [id],
  )
  for (const [i, sub] of (opts.subtasks ?? []).entries()) {
    await pool.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, completion_kind, workspace_status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, i + 1, `sub ${i + 1}`, sub.status, sub.completionKind ?? 'code_change', sub.workspaceStatus ?? null],
    )
  }
  if (opts.deploySucceeded) {
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, status, generation)
       VALUES (?, '/repo/scratch', 'succeeded', 1)`,
      [id],
    )
  }
  if (opts.capacityWait) {
    await pool.query(
      `UPDATE task_runtime_facts SET
         capacity_wait_phase = 'development',
         capacity_wait_reason_code = 'provider_limit',
         capacity_wait_limit_scope = 'provider',
         capacity_wait_limit_value = 1,
         capacity_wait_since = NOW(),
         capacity_wait_retry_at = NOW()
       WHERE tarefa_id = ?`,
      [id],
    )
  }
}

/**
 * Contrato canônico do handler GET /api/motor/task/:id (pós-patch da subtarefa 1):
 * localize a linha com o parâmetro cru da URL (o lookup já casa o formato
 * sintético `task-<id>`), depois resolva o status com o ID NUMÉRICO da linha.
 * SQL copiado fielmente de src/start.ts — os asserts da Parte B garantem que o
 * handler real continua usando exatamente estas duas instruções.
 */
async function taskRouteContract(rawTaskId: string): Promise<
  { exists: false; status: null; numericId: null } | { exists: true; status: string; numericId: number }
> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT t.*, p.nome as projetoNome
     FROM tarefas t
     LEFT JOIN projetos_captados p ON t.projeto_id = p.id
     WHERE t.external_id = ? OR t.id = ?
     LIMIT 1`,
    [rawTaskId, rawTaskId.replace('task-', '')],
  )
  const tarefa = rows[0]
  if (!tarefa) return { exists: false, status: null, numericId: null }
  const status = await resolver.resolve(String(tarefa.id))
  return { exists: true, status, numericId: Number(tarefa.id) }
}

/**
 * Contrato canônico do gate de POST /api/motor/task/:id/adjustment (irmão 1 do
 * patch): o lookup acontece ANTES do gate e o resolve recebe o id canônico.
 * Devolve o status HTTP que o handler produziria no gate (404 linha ausente,
 * 409 status não-ajustável, 202 aceito — o resto do fluxo não importa aqui).
 */
async function adjustmentGateContract(rawTaskId: string): Promise<
  { http: 404 } | { http: 409; status: string } | { http: 202; canonicalTaskRef: string }
> {
  const [taskRows] = await pool.query<RowDataPacket[]>(
    `SELECT t.id FROM tarefas t WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ? LIMIT 1`,
    [rawTaskId, rawTaskId],
  )
  if (!taskRows[0]) return { http: 404 }
  const databaseTaskId = Number(taskRows[0].id)
  const currentStatus = await resolver.resolve(String(databaseTaskId))
  if (currentStatus !== 'deployed' && currentStatus !== 'completed') return { http: 409, status: currentStatus }
  return { http: 202, canonicalTaskRef: String(databaseTaskId) }
}

describe('motor-task-route-ui-no-externalid — MySQL real (tarefa 1389)', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL, ...PROJETOS_CAPTADOS_SCRATCH_DDL])
    await pool.query(
      `INSERT INTO projetos_captados (id, nome, slug) VALUES (1, 'GerenteAgentes', 'gerenteagentes')`,
    )
    resolver = new DerivedTaskStatusResolver(pool)

    // 91401: o incidente — SEM external_id, todas verified, deploy succeeded.
    await seedTask(91401, {
      subtasks: [
        { status: 'verified', completionKind: 'code_change', workspaceStatus: 'integrated' },
        { status: 'verified', completionKind: 'code_change', workspaceStatus: 'integrated' },
      ],
      deploySucceeded: true,
    })
    // 91402: COM external_id real no formato `task-…` (armadilha anti-stripping).
    await seedTask(91402, {
      externalId: 'task-p2-91403',
      subtasks: [{ status: 'verified', completionKind: 'code_change', workspaceStatus: 'integrated' }],
      deploySucceeded: true,
    })
    // 91403: a armadilha em si — id numérico igual ao sufixo do external_id alheio,
    // SEM external_id, subtarefa pendente (status 'ready', nunca 'deployed').
    await seedTask(91403, { subtasks: [{ status: 'pending' }] })
    // 91409: em espera legítima de capacidade (fila visível do by-status).
    await seedTask(91409, { subtasks: [{ status: 'pending' }], capacityWait: true })
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  // ── Caso 1 ────────────────────────────────────────────────────────────────
  it('caso 1: tarefa SEM external_id + verified + deploy succeeded → task-<id> resolve "deployed" (e a forma crua ainda é "planned" — a normalização é obrigatória)', async () => {
    // O bug original, provado vivo: entregar a string sintética direto ao
    // resolver (o que o handler fazia antes do patch) continua caindo no
    // fallback 'planned'. Este assert NÃO é o comportamento desejado da rota —
    // é a evidência de que quem consome o resolver precisa normalizar antes.
    await expect(resolver.resolve('task-91401')).resolves.toBe('planned')

    // O handler corrigido: localização pela string da URL + resolve canônico.
    const viaSynthetic = await taskRouteContract('task-91401')
    expect(viaSynthetic).toEqual({ exists: true, status: 'deployed', numericId: 91401 })

    // Id numérico puro também resolve (mesma linha, mesmo status).
    const viaNumeric = await taskRouteContract('91401')
    expect(viaNumeric).toEqual({ exists: true, status: 'deployed', numericId: 91401 })

    // NUNCA 'planned' pela rota, em nenhum dos formatos que a UI usa.
    expect(viaSynthetic.status).not.toBe('planned')
    expect(viaNumeric.status).not.toBe('planned')
  })

  // ── Caso 2 ────────────────────────────────────────────────────────────────
  it('caso 2: tarefa COM external_id real (task-p2-…) responde idêntica pelo external_id, pelo id e pelo sintético, sem corromper o casamento', async () => {
    const byExternal = await taskRouteContract('task-p2-91403')
    const byNumeric = await taskRouteContract('91402')
    const bySynthetic = await taskRouteContract('task-91402')
    expect(byExternal).toEqual({ exists: true, status: 'deployed', numericId: 91402 })
    expect(byNumeric).toEqual(byExternal)
    expect(bySynthetic).toEqual(byExternal)

    // Anti-stripping: o external_id real começa com `task-` e termina em
    // 91403 — exatamente o id de OUTRA tarefa (a armadilha). Se o resolver
    // fizesse stripping do prefixo, 'task-p2-91403' corromperia para casar a
    // tarefa 91403 ('ready'). A linha certa vence sempre.
    await expect(resolver.resolve('task-p2-91403')).resolves.toBe('deployed')
    await expect(resolver.resolve('p2-91403')).resolves.toBe('planned') // stripping produziria isto — proibido

    // E o sintético da armadilha resolve a linha dela mesma, não a do external_id.
    const trap = await taskRouteContract('task-91403')
    expect(trap).toEqual({ exists: true, status: 'ready', numericId: 91403 })
  })

  // ── Caso 3 ────────────────────────────────────────────────────────────────
  it('caso 3: tarefa inexistente → 404 exists:false (a rota não regride para o fallback "planned" do resolver)', async () => {
    const ghost = await taskRouteContract('task-914099')
    expect(ghost).toEqual({ exists: false, status: null, numericId: null })

    // O resolver isolado devolve 'planned' para id inexistente (fallback
    // documentado); é por isso que o 404 da rota vem da localização da linha,
    // ANTES de qualquer resolve — comportamento que o contrato acima replica.
    await expect(resolver.resolve('task-914099')).resolves.toBe('planned')
    await expect(resolver.resolve('914099')).resolves.toBe('planned')
  })

  // ── Caso 4 ────────────────────────────────────────────────────────────────
  it('caso 4: /api/motor/tasks/by-status permanece consistente com o resolver (sem dupla fonte de status)', async () => {
    const queue = await fetchCapacityWaitingTasks(pool)
    // A fila visível é de ESPERA DE CAPACIDADE (nível de fato), não um segundo
    // derivador de status: a tarefa deployed do incidente não entra nela…
    expect(queue.map(entry => entry.taskId)).toEqual([91409])
    // …e a que entra usa o ID CANÔNICO numérico — o mesmo formato que o resolver
    // e o handler consomem (identidade consistente é o cerne da classe do bug).
    expect(queue[0]).toMatchObject({
      taskId: 91409,
      externalId: null,
      phase: 'development',
      reasonCode: 'provider_limit',
    })
    expect(typeof queue[0]!.since).toBe('string')

    // by-status não fabrica status: o payload é executions + fila; o status de
    // negócio continua vindo exclusivamente do DerivedTaskStatusResolver.
    const payload = buildByStatusPayload([], queue)
    expect(payload.capacityWaitVisible).toBe(true)
    expect(JSON.stringify(payload)).not.toContain('"planned"')
    const routeStatus = await taskRouteContract('task-91401')
    const resolverStatus = await resolver.resolve('91401')
    expect(routeStatus.status).toBe(resolverStatus)
  })

  // ── Irmão adjustment ──────────────────────────────────────────────────────
  it('irmão adjustment: tarefa SEM external_id deployed não é mais rejeitada com 409 "planned" pelo caminho canônico', async () => {
    // Pré-patch (evidência da regressão): o gate resolvia a string crua →
    // 'planned' → 409 indevido em tarefa deployed.
    await expect(resolver.resolve('task-91401')).resolves.toBe('planned')

    // Pós-patch: a API (irmão 3) passa a chamar pelo id canônico → gate aceita.
    await expect(adjustmentGateContract('91401')).resolves.toEqual({
      http: 202,
      canonicalTaskRef: '91401',
    })

    // Mesmo external_id real continua aceito pelo gate (formato legítimo).
    await expect(adjustmentGateContract('task-p2-91403')).resolves.toEqual({
      http: 202,
      canonicalTaskRef: '91402',
    })

    // Formato sintético antigo no adjustment: o lookup não casa (nunca casou) →
    // 404 honesto, e NUNCA o 409 'planned' fabricado pelo fallback do resolver.
    const stale = await adjustmentGateContract('task-91401')
    expect(stale.http).toBe(404)

    // Tarefa não-deployada mantém a rejeição legítima (gate não afrouxou).
    await expect(adjustmentGateContract('91403')).resolves.toMatchObject({ http: 409, status: 'ready' })
  })
})

// ── Parte B: wiring canônico em src/start.ts ─────────────────────────────────
// start.ts não exporta o handler (roda start() + sinais de processo no import);
// a camada de wiring é provada por leitura de fonte, precedente estabelecido em
// active-execution-sweeper.test.ts ("Wiring no start.ts").
describe('motor-task-route-ui-no-externalid — wiring canônico em start.ts (tarefa 1389)', () => {
  let start = ''

  beforeAll(async () => {
    start = await readFile(new URL('../src/start.ts', import.meta.url), 'utf8')
  })

  function blockBetween(startMarker: string, endMarker: string): string {
    const s = start.indexOf(startMarker)
    expect(s, `marcador ausente em start.ts: ${startMarker}`).toBeGreaterThanOrEqual(0)
    const e = start.indexOf(endMarker, s + startMarker.length)
    expect(e, `marcador final ausente em start.ts: ${endMarker}`).toBeGreaterThan(s)
    return start.slice(s, e)
  }

  it('GET /api/motor/task/:id resolve o status pelo ID CANÔNICO (String(tarefa.id)), não pela string crua', () => {
    const block = blockBetween('// GET /api/motor/task/:id\n', '// GET /api/motor/task/:id/deploy-verification')
    expect(block).toMatch(/const status = await statusResolver\.resolve\(String\(tarefa\.id\)\)/)
    // O lookup da linha continua aceitando o formato sintético da UI.
    expect(block).toMatch(/WHERE t\.external_id = \? OR t\.id = \?/)
    expect(block).toContain("taskId.replace('task-', '')")
    // Proibido voltar a resolver pela string crua em qualquer ponto do arquivo.
    expect(start).not.toMatch(/statusResolver\.resolve\(taskId\)/)
  })

  it('irmãos 2a/2b — execuções ativas comparadas pelas representações canônicas da linha (nunca === taskId cru)', () => {
    expect(start).toMatch(/const execution = scheduler\?\.getActiveExecutions\(\)\.find\(e => canonicalRefs\.includes\(e\.taskId\)\)/)
    expect(start).toMatch(/const activeExecution = scheduler\?\.getActiveExecutions\(\)\.find\(\(execution\) => canonicalRefsDelete\.includes\(execution\.taskId\)\)/)
    expect(start).not.toMatch(/e\.taskId === taskId/)
    expect(start).not.toMatch(/execution\.taskId === taskId/)
    // canonicalRefs carrega SIEMPRE o id numérico e só acrescenta o external_id quando existe.
    expect(start).toMatch(/const canonicalRefs = \[String\(tarefa\.id\)\]/)
    expect(start).toMatch(/const canonicalRefsDelete = \[String\(task\.id\)\]/)
  })

  it('irmão 1 — adjustment: lookup ANTES do gate, resolve e outbox pelo id canônico', () => {
    const block = blockBetween('// POST /api/motor/task/:id/adjustment', '// POST /api/motor/task/:id/sanitize-session')
    const lookupIdx = block.indexOf('SELECT t.id FROM tarefas t WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?')
    const gateIdx = block.indexOf('statusResolver.resolve(String(databaseTaskId))')
    expect(lookupIdx).toBeGreaterThanOrEqual(0)
    expect(gateIdx).toBeGreaterThan(lookupIdx) // lookup move para antes da validação
    expect(block).not.toMatch(/currentStatus = await statusResolver\.resolve\(taskId\)/)
    expect(block).toMatch(/const canonicalTaskRef = String\(databaseTaskId\)/)
    expect(block).toMatch(/taskId: canonicalTaskRef/)
    expect(block).toMatch(/executionId: `exec-adjustment-\$\{canonicalTaskRef\}-gen\$\{nextGeneration\}-\$\{Date\.now\(\)\}`/)
  })

  it('caso 4 (wiring) — by-status não deriva status próprio: fonte única é o resolver', () => {
    const block = blockBetween('// GET /api/motor/tasks/by-status', '// GET /api/motor/task/:id\n')
    expect(block).toContain('fetchCapacityWaitingTasks(pool)')
    expect(block).toContain('buildByStatusPayload(executions, capacityWaitQueue)')
    expect(block).not.toMatch(/statusResolver\.resolve/)
    expect(block).not.toMatch(/'planned'/)
  })

  it('DerivedTaskStatusResolver NÃO faz stripping do prefixo task- (external_ids reais começam com task-)', async () => {
    // Proibição explícita da solução descartada pela tarefa: normalizar dentro
    // do resolver corromperia external_ids legítimos (task-p2-1403 → p2-1403).
    const resolverSrc = await readFile(new URL('../src/status/DerivedTaskStatus.ts', import.meta.url), 'utf8')
    expect(resolverSrc).toMatch(/WHERE t\.external_id = \? OR CAST\(t\.id AS CHAR\) = \?/)
    expect(resolverSrc).not.toMatch(/replace\(.*task-.*\)/)
    expect(resolverSrc).not.toMatch(/startsWith\(['"]task-['"]\)/)
    // A normalização vive no CONSUMIDOR (start.ts), não no resolver.
    expect(start).toContain('statusResolver.resolve(String(tarefa.id))')
  })
})
