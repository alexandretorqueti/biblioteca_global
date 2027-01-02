import { readFile, readdir } from 'node:fs/promises'

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ORPHAN_RUNNING_SUBTASKS_QUERY,
  buildRunningHonestyForTask,
} from '../src/status/CapacityWaitVisibility.js'

import { describe, expect, it, vi } from 'vitest'

/** task-p2-1422 (subtarefa 1): honestidade da fila no GET /api/motor/task/:id.
 * Critérios de aceite cobertos aqui:
 * - campo aditivo `runningHonesty` ({ state/reason/subtaskId }) ou null quando a tarefa não tem subtarefa running;
 * - classificação REUSA fetchRunningSubtaskStates + classifyRunningEntries — nenhum segundo implementation do tri-estado;
 * - DerivedTaskStatusResolver e o campo `status` do payload continuam intocados nos três cenários. */

// ── Parte A: helper buildRunningHonestyForTask (reuso da fonte única) ────────

// Reuso direto dos símbolos exportados por CapacityWaitVisibility.ts (mesma fonte que o handler usa).
describe('buildRunningHonestyForTask — reusa fetchRunningSubtaskStates + classifyRunningEntries', () => {

  /** Queryable falso que responde APENAS com a query canônica de subtarefas running. */
  function fakeQueryable(rows: Array<Record<string, unknown>>) {
    const queries: string[] = []
    const queryable = {
      query: vi.fn(async (sql: string) => {
        queries.push(String(sql))
        expect(sql).toContain("WHERE s.status = 'running'") // é ORPHAN_RUNNING_SUBTASKS_QUERY, nada duplicado
        return [rows]
      }),
    }
    return { queryable, queries }
  }

  it('cenário 1 — running COM lease viva + sessão ativa → state "running" e status do resolver inalterado', async () => {
    
    const { queryable, queries } = fakeQueryable([
      { subtaskId: 2600, taskId: 1430, externalId: 'task-p2-1430', hasActiveSession: 1, hasLiveLease: 1 },
    ])

    const honesty = await buildRunningHonestyForTask(queryable as never, [{ taskId: 1430 }], ['1430'])

    expect(honesty).toEqual({ state: 'running', reason: null, subtaskId: 2600 })
    // Regressão de contrato: a classificação não produz campo `status` próprio nem toca o payload canônico.
    expect((honesty as Record<string, unknown>)).not.toHaveProperty('status')
    // Reuso da fonte única: exatamente UMA query (a canônica), sem SQL paralelo de tri-estado.
    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain(ORPHAN_RUNNING_SUBTASKS_QUERY.split('\n')[0].trim())
  })

  it('cenário 2 — running SEM lease e SEM launcher/sessão → "ownerless" com reason não vazio', async () => {
    
    const { queryable } = fakeQueryable([
      { subtaskId: 2515, taskId: 1410, externalId: 'task-p2-1410', hasActiveSession: 0, hasLiveLease: 0 },
    ])

    const honesty = await buildRunningHonestyForTask(queryable as never, [], ['1410'])

    expect(honesty).toEqual({ state: 'ownerless', reason: 'running sem lease e sem sessão ativa / aguardando re-adoção', subtaskId: 2515 })
    expect(typeof honesty!.reason).toBe('string')
    expect(honesty!.reason.length).toBeGreaterThan(0)
  })

  it('cenário 3 — lease viva SEM launcher/sessão refletidos → "queue_wait"', async () => {
    
    const { queryable } = fakeQueryable([
      { subtaskId: 2700, taskId: 1440, externalId: null, hasActiveSession: 0, hasLiveLease: 1 },
    ])

    // Sem execução ativa em memória para esta tarefa (launcher ainda não refletido).
    const honesty = await buildRunningHonestyForTask(queryable as never, [{ taskId: 9999 }], ['1440'])

    expect(honesty).toMatchObject({ state: 'queue_wait', subtaskId: 2700 })
  })

  it('tarefa sem subtarefa running → null (payload aditivo não inventa estado)', async () => {
    
    const { queryable } = fakeQueryable([])

    await expect(buildRunningHonestyForTask(queryable as never, [], ['1500'])).resolves.toBeNull()
  })

  it('pior classificação vence entre múltiplas subtarefas running da mesma tarefa (ownerless > queue_wait > running)', async () => {
    
    const { queryable } = fakeQueryable([
      { subtaskId: 3001, taskId: 1450, externalId: null, hasActiveSession: 1, hasLiveLease: 1 },   // concordante (sessão) → running
      { subtaskId: 3002, taskId: 1450, externalId: null, hasActiveSession: false, hasLiveLease: true }, // lease sem concordância na linha (sem sessão; launcher só por outra ref) → queue_wait
      { subtaskId: 3003, taskId: 1450, externalId: null, hasActiveSession: false, hasLiveLease: false } // sem lease E sem launcher → ownerless
    ])

    // Launcher vivo em memória NÃO conta como concordância para esta tarefa →
    // 3002 cai em queue_wait (lease sem sessão) e o pior estado segue sendo ownerless (3003).
    const honesty = await buildRunningHonestyForTask(queryable as never, [{ taskId: 9999 }], ['1450'])

    expect(honesty).toMatchObject({ state: 'ownerless', subtaskId: 3003 })
  })

  it('canonicalRefs casam por id numérico E external_id (execução registrada pela outra representação)', async () => {
    
    const { queryable } = fakeQueryable([
      { subtaskId: 2600, taskId: 1430, externalId: 'task-p2-1430', hasActiveSession: 1, hasLiveLease: 1 },
    ])

    // Launcher ativo guarda o external_id; canonicalRefs trazem as duas representações da linha.
    const honesty = await buildRunningHonestyForTask(
      queryable as never,
      [{ taskId: 'task-p2-1430' }],
      ['1430', 'task-p2-1430'],
    )

    expect(honesty).toEqual({ state: 'running', reason: null, subtaskId: 2600 })
  })

  it('refs vazias → null sem consultar o banco (defensivo)', async () => {
    
    const queryable = { query: vi.fn() } as unknown as Parameters<typeof buildRunningHonestyForTask>[0]

    await expect(buildRunningHonestyForTask(queryable, [], [])).resolves.toBeNull()
    expect((queryable.query as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })
})

// ── Parte B: wiring canônico em src/start.ts (precedente motor-task-route-ui-no-externalid) ──

describe('GET /api/motor/task/:id — wiring aditivo de runningHonesty em start.ts', () => {
  // start.ts não exporta o handler; a camada de wiring é provada por leitura de fonte.
  const startPromise = readFile(new URL('../src/start.ts', import.meta.url), 'utf8')

  function blockBetween(startText: string, startMarker: string, endMarker: string): string {
    const s = startText.indexOf(startMarker)
    expect(s, `marcador ausente em start.ts: ${startMarker}`).toBeGreaterThanOrEqual(0)
    const e = startText.indexOf(endMarker, s + startMarker.length)
    expect(e, `marcador final ausente em start.ts: ${endMarker}`).toBeGreaterThan(s)
    return startText.slice(s, e)
  }

  it('handler anexa campo ADITIVO runningHonesty usando as canonicalRefs já montadas (sem alterar status/capacityWait)', async () => {
    const start = await startPromise
    const block = blockBetween(start, '// GET /api/motor/task/:id\n', '// GET /api/motor/task/:id/deploy-verification')

    // Chamada do helper com pool + execuções ativas + refs canônicas da linha.
    expect(block).toMatch(/buildRunningHonestyForTask\(pool,\s*activeExecutions,\s*canonicalRefs\)/)
    // Campo entra no payload ao lado de capacityWait — aditivo, sem tocar os campos existentes.
    expect(block).toMatch(/status,\n\s*capacityWait,\n\s*runningHonesty,/)
    // Regressão: o resolver continua a fonte única de `status` (mesmo padrão do capacityWait).
    expect(block).toMatch(/const status = await statusResolver\.resolve\(String\(tarefa\.id\)\)/)
    expect(block).not.toMatch(/'ownerless'/) // tri-estado não é re-implementado no handler
  })

  it('nenhum segundo implementation do tri-estado fora de CapacityWaitVisibility.ts e dos testes', async () => {
    const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src')
    const files = await collectTsFiles(srcRoot)
    const offenders: string[] = []

    for (const file of files) {
      if (file.endsWith(`${path.sep}status${path.sep}CapacityWaitVisibility.ts`)) continue
      const text = await readFile(file, 'utf8')
      if (/ownerless/.test(text)) offenders.push(path.relative(srcRoot, file))
    }

    expect(offenders).toEqual([])
  })

  it("DerivedTaskStatus.ts permanece intocado: sem 'runningHonesty' e sem tri-estado da fila", async () => {
    // O resolver já consulta motor_active_executions para phase='monitor' na base — o que se prova aqui
    // é que ele NÃO ganhou a lógica do tri-estado ('ownerless'/lease de development) desta subtarefa.
    const derived = await readFile(new URL('../src/status/DerivedTaskStatus.ts', import.meta.url), 'utf8')
    expect(derived).not.toContain('runningHonesty')
    expect(derived).not.toContain('ownerless')
    expect(derived).toContain("phase = 'monitor'")
  })
})

async function collectTsFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await collectTsFiles(abs))
    else if (entry.name.endsWith('.ts')) out.push(abs)
  }
  return out
}
