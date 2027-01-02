// @vitest-environment node
/**
 * Regressão MySQL REAL — task-p2-1359 (pós-deploy; subtarefa 2630): cenário
 * canônico da tarefa 1409 + dreno do backlog. Subtarefa 2: suíte que prova a
 * correção ponta a ponta contra MySQL real E falha deterministicamente se as
 * duas cláusulas corrigidas pela subtarefa 1 forem revertidas.
 *
 * Evidência reproduzida (projeto_640, pós-deploy no green, commit a5fc238e):
 * para a tarefa 1409, `id=199067` (`per_task_seq=1`, destino `null→planned`,
 * HTTP 400 repetido até attempts inflar) virou `'dead'` e travava PERMANENTEMENTE as
 * linhas seguintes: seqs 2..24 ficaram `'pending'` com `attempts=0`, incluindo
 * `id=199661` (`completed→deployed`, `published_at=null`). No banco global:
 * 759/760 pendings bloqueados por antecessores 'dead'; das 39 linhas 'dead',
 * ZERO foram superadas pelo dispatcher. Dois defeitos combinados:
 *   (1) cláusula NOT EXISTS tratava QUALQUER antecessor 'dead' como bloqueador a
 *       qualquer distância → deadlock head-of-line permanente;
 *   (2) supersede por status corrente nunca foi implementado no dispatcher —
 *       destinos obsoletos ficavam 'pending' para sempre.
 * Correção validada pela subtarefa 1 desta branch: 'dead' só bloqueia DENTRO da
 * janela de desordem N e o sweep supersederPorStatusCorrente() marca como
 * 'superseded' toda linha task.status.changed cujo destino difere do estado
 * corrente derivado pela fonte canônica (DerivedTaskStatusResolver sobre tarefas).
 *
 * Contrato provado aqui contra MySQL REAL (DDL fiel via mysql-regression-support,
 * database scratch isolada — nunca projeto_640; falha alto sem MySQL, sem skip):
 *   (a) dead FORA da janela deixa os sucessores serem selecionados/publicados;
 *   (b) destinos obsoletos viram 'superseded' pelo dispatcher;
 *   (c) a linha do destino corrente é publicada com published_at NÃO-nulo;
 *   (d) contagem final de linhas pending/failed da tarefa = 0;
 *   (e) sem loop entre ciclos e sem ER_DATA_OUT_OF_RANGE na aritmética de seq.
 */
import type { Connection, Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RealtimeOutboxDispatcher, MAX_LINE_ATTEMPTS_DEFAULT } from '../src/realtime/RealtimeOutboxDispatcher.js'
import { applyScratchDdlIdempotent, applyScratchSchema, createScratchDatabase, createScratchPool, dropScratchDatabase, resolveMotorMySqlEnv, REALTIME_PROJECTION_SCRATCH_DDL } from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

/** Janela de desordem usada nos cenários (default do dispatcher). */
const JANELA_N = 5
/** Total de linhas do cenário canônico 1409 (seqs 1..24). */
const TOTAL_SEQS = 24
/** Seq da linha corrente (completed→deployed) no cenário canônico — evidência id=199661. */
const SEQ_CORRENTE = 23

/** Semeia a tarefa canônica + os fatos que o resolver DERIVA 'deployed'. Retorna o taskId. */
async function seedTarefaCanonica(pool: Pool): Promise<number> {
  const [ins] = await pool.query(
    `INSERT INTO tarefas (projeto_id, titulo, external_id) VALUES (640, ?, ?)`,
    ['postdeploy-1409', `task-p2-1409-${Math.random().toString(36).slice(2, 8)}`],
  )
  const taskId = Number((ins as unknown as { insertId?: number }).insertId ?? NaN)
  expect(Number.isFinite(taskId)).toBe(true)

  // deploy_requests com status='succeeded' → DerivedTaskStatusResolver.resolve() deriva 'deployed'
  // (mesma fonte canônica usada pelo supersede do dispatcher — nenhuma lógica própria aqui).
  await pool.query(
    `INSERT INTO deploy_requests (tarefa_id, repo_path, base_branch, requested_commit, status) VALUES (?, '/repo/x', 'base-desenvolvimento', 'a5fc238e', 'succeeded')`,
    [taskId],
  )

  // Cenário canônico da evidência: seqs obsoletos intercalados; corrente completed→deployed.
  for (let seq = 1; seq <= TOTAL_SEQS; seq += 1) {
    if (seq === SEQ_CORRENTE) continue // semeada abaixo com destino corrente.
    const previous_status = seq % 2 === 0 ? 'running' : null
    const status = seq % 2 === 0 ? 'blocked' : 'planned'
    await pool.query(
      `INSERT INTO realtime_event_outbox (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status, payload, per_task_seq, delivery_status) VALUES (?, ?, NULL, 640, NULL, 'task.status.changed', ?, ?, '{}', ?, 'pending')`,
      [`evt-1409-${taskId}-seq${seq}`, taskId, previous_status ?? '', status ?? '', seq],
    )
  }
  await pool.query(
    `INSERT INTO realtime_event_outbox (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status, payload, per_task_seq, delivery_status) VALUES (?, ?, NULL, 640, NULL, 'task.status.changed', 'completed', 'deployed', '{}', ?, 'pending')`,
    [`evt-1409-${taskId}-seq${SEQ_CORRENTE}`, taskId, SEQ_CORRENTE],
  )

  // Seq 1: dead com attempts inflado acima do teto (id=199067 na evidência real tinha attempts=193859).
  await pool.query(
    `UPDATE realtime_event_outbox SET delivery_status = 'dead', attempts = ? WHERE event_id = ? AND task_id = ?`,
    [MAX_LINE_ATTEMPTS_DEFAULT + 5000 /* id real tinha attempts=193859 */, `evt-1409-${taskId}-seq1`, taskId],
  )

  return taskId
}

/** Estado agregado das linhas de uma tarefa por delivery_status. */
async function contagensPorStatus(pool: Pool, taskId: number): Promise<Record<string, number>> {
  const [rows] = await pool.query<Array<{ delivery_status: string; n: number | string }>>(
    `SELECT delivery_status, COUNT(*) AS n FROM realtime_event_outbox WHERE task_id = ? GROUP BY delivery_status`,
    [taskId],
  )
  return Object.fromEntries(rows.map(r => [r.delivery_status, Number(r.n)])) as Record<string, number>
}

describe(`realtime outbox — cenário canônico 1409 (dreno backlog + supersede + janela) MySQL real`, () => {
  let database = ''
  let admin: Connection | null = null
  let pool: Pool | null = null

  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool) // tarefas/deploy_requests/task_runtime_facts/bloqueios/subtarefas... fiéis à base.
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL]) // realtime_event_outbox (+next_attempt_at), motor_active_executions, tarefa_contextos_execucao, subtarefas reduzida.
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('seed reproduz a evidência da 1409: dead em seq1 e corrente completed→deployed não publicada', async () => {
    expect(pool).not.toBeNull()
    const taskId = await seedTarefaCanonica(pool!)

    const [seq1] = await pool!.query<Array<{ delivery_status: string; attempts: number | string }>>(
      `SELECT delivery_status, attempts FROM realtime_event_outbox WHERE task_id = ? AND per_task_seq = 1`, [taskId],
    )
    expect(seq1[0]).toMatchObject({ delivery_status: 'dead' })
    expect(Number(seq1[0]!.attempts)).toBeGreaterThanOrEqual(MAX_LINE_ATTEMPTS_DEFAULT)

    const [corrente] = await pool!.query<Array<{ status: string; previous_status: string; published_at: Date | null }>>(
      `SELECT status, previous_status, published_at FROM realtime_event_outbox WHERE task_id = ? AND per_task_seq = ?`,
      [taskId, SEQ_CORRENTE],
    )
    expect(corrente[0]).toMatchObject({ previous_status: 'completed', status: 'deployed' })
    expect(corrente[0]!.published_at).toBeNull() // ainda não publicada — é o que o dreno precisa provar.

    const contagens = await contagensPorStatus(pool!, taskId)
    expect(contagens).toEqual({ dead: 1, pending: TOTAL_SEQS - 1 }) // 23 pendings (seqs 2..24), nada publicado/superseded ainda.
  })

  it('(a)-(d)+(e) um ciclo do dispatcher drena a tarefa canônica sem loop e sem ER_DATA_OUT_OF_RANGE', async () => {
    expect(pool).not.toBeNull()
    const taskId = await seedTarefaCanonica(pool!)

    // Contagem ESCOPADA à tarefa deste caso: o scratch é compartilhado entre os testes do
    // describe e a seleção do ciclo é global (ORDER BY task_id ASC) — linhas pendentes de
    // tarefas semeadas por casos anteriores também são drenadas pelo mesmo flush. A
    // evidência canônica a provar é que a linha corrente completed→deployed DESTA tarefa
    // (equivalente ao id=199661 da 1409) chega ao ingresso exatamente uma vez.
    const eventoCorrenteId = `evt-1409-${taskId}-seq${SEQ_CORRENTE}`
    let publicadosCorrente = 0
    const dispatcher = new RealtimeOutboxDispatcher(pool! as never, {
      publish: async (event) => { if ((event as unknown as { eventId?: string }).eventId === eventoCorrenteId) publicadosCorrente += 1 },
      maxLineAttempts: MAX_LINE_ATTEMPTS_DEFAULT,
      disorderWindowN: JANELA_N,
      now: () => Date.now(),
    })

    // Ciclo único — o supersede roda DENTRO do flush antes da seleção.
    await dispatcher.flush()

    // (c) a linha corrente foi publicada com published_at NÃO-nulo.
    const [corrente] = await pool!.query<Array<{ delivery_status: string; published_at: Date | null }>>(
      `SELECT delivery_status, published_at FROM realtime_event_outbox WHERE task_id = ? AND per_task_seq = ?`,
      [taskId, SEQ_CORRENTE],
    )
    expect(corrente[0]).toMatchObject({ delivery_status: 'published' })
    expect(corrente[0]!.published_at).not.toBeNull()

    // (b)+(d) nenhum pending/failed sobrou na tarefa; nada de novo ficou preso.
    const contagens = await contagensPorStatus(pool!, taskId)
    expect(contagens.pending ?? 0).toBe(0)
    expect(contagens.failed ?? 0).toBe(0)
    // Só a corrente casa com o estado derivado ('deployed') → as demais obsoletas viram superseded.
    expect((contagens.superseded ?? 0)).toBe(TOTAL_SEQS - 2) // 24 seqs − dead(seq1) − corrente(publicada) = 22 obsoletas superadas.
    expect(contagens.dead).toBe(1) // política do teto preservada: dead NUNCA é tocada nem reposta.

    // O ingresso recebeu exatamente uma linha deployed (a evidência id=199661 virou publish real).
    expect(publicadosCorrente).toBe(1)

    // (e) sem loop: ciclo adicional sobre backlog já drenado não muda nenhuma contagem.
    const antesDoSegundoCiclo = await contagensPorStatus(pool!, taskId)
    await dispatcher.flush()
    const depoisDoSegundoCiclo = await contagensPorStatus(pool!, taskId)
    expect(depoisDoSegundoCiclo).toEqual(antesDoSegundoCiclo)
  })

  it('(regressão determinística): SQL capturado contém as cláusulas corrigidas; gate antigo trava tudo', async () => {
    expect(pool).not.toBeNull()

    /** Pool espiao que grava todo SQL executado pelo dispatcher real (query + conexão do supersede). */
    const sqlCapturado: string[] = []
    type ConnComQuery = Awaited<ReturnType<typeof pool.getConnection>> & Record<string, unknown>
    const poolEspiao = {
      query: async (...args: unknown[]) => {
        if (typeof args[0] === 'string') sqlCapturado.push(args[0])
        return (pool!.query as unknown as (...a: unknown[]) => Promise<unknown>)(...args)
      },
      getConnection: async (): Promise<ConnComQuery> => {
        const conn = await pool!.getConnection() as ConnComQuery
        const queryOriginal = conn.query.bind(conn) as (...a: unknown[]) => Promise<unknown>
        ;(conn as Record<string, unknown>).query = async (...args: unknown[]) => {
          if (typeof args[0] === 'string') sqlCapturado.push(args[0])
          return queryOriginal(...args)
        }
        return conn
      },
    }

    // 1) Captura o SELECT REAL de seleção com a correção aplicada.
    const taskIdCaptura = await seedTarefaCanonica(pool!)
    const dispatcherReal = new RealtimeOutboxDispatcher(poolEspiao as never, { now: () => Date.now(), disorderWindowN: JANELA_N })
    await dispatcherReal.flush()

    const claimSql = String(sqlCapturado.find(s => s.includes('earlier.per_task_seq > CAST(o.per_task_seq AS SIGNED)')) ?? '')
    expect(claimSql.length).toBeGreaterThan(0) // o SELECT real foi exercitado contra MySQL real.

    // Prova estática determinística (falha se alguém reverter a subtarefa 1): as duas cláusulas corrigidas existem no SQL real.
    expect(claimSql).toContain("OR (earlier.delivery_status IN ('dead') AND earlier.per_task_seq > CAST(o.per_task_seq AS SIGNED) - ?)") // dead só dentro da janela.
    expect(claimSql).not.toContain("IN ('pending', 'dead')") // bloqueador antigo universal removido do NOT EXISTS.

    // O supersede por status corrente também existe e é executado pelo ciclo real (UPDATE capturado).
    const updateSupersede = sqlCapturado.find(s => s.includes("SET o.delivery_status = 'superseded'")) ?? ''
    expect(String(updateSupersede)).toContain("NOT IN ('published', 'superseded', 'dead')")

    // Guarda de isolamento (bloqueio 1556 / deploy-ccbdedca): o named lock do supersede é
    // escopado por DATABASE() — a scratch DB deste teste NÃO compete com o dispatcher de
    // produção nem com gates concorrentes no MESMO servidor MySQL (named lock é global do
    // servidor). Com nome fixo, o sweep best-effort era pulado (GET_LOCK timeout 0 →
    // acquired=0) quando outra sessão o segurava, e o UPDATE acima vinha vazio ('').
    const lockSql = String(sqlCapturado.find(s => s.includes('GET_LOCK')) ?? '')
    expect(lockSql).toContain('DATABASE()')
    expect(lockSql).toContain('gerenteagentes_realtime_outbox_supersede:')

    // 2) Gate ANTIGO reproduzido em SQL puro sobre backlog semeado SEM supersede: deadlock head-of-line volta.
    const taskIdRevertido = await seedTarefaCanonica(pool!)
    const [selecaoPreCorrecao] = await pool!.query<Array<{ event_id: string }>>(
      `SELECT o.event_id FROM realtime_event_outbox o WHERE o.task_id = ? AND o.delivery_status IN ('pending','failed') AND NOT EXISTS ( SELECT 1 FROM realtime_event_outbox earlier WHERE earlier.task_id = o.task_id AND earlier.per_task_seq < o.per_task_seq AND earlier.delivery_status NOT IN ('published','superseded') )`,
      [taskIdRevertido],
    )
    // Com dead em seq1 e sem supersede, TODOS os pendings ficam travados — inclusive a linha corrente.
    expect(selecaoPreCorrecao.length).toBe(0)

    // Sem correção não há dreno possível: nada foi publicado/superseded nesta tarefa.
    const contagensRevertidas = await contagensPorStatus(pool!, taskIdRevertido)
    expect(contagensRevertidas.pending ?? 0).toBe(TOTAL_SEQS - 1)

    // 3) Contrapartida viva de (b): com a correção presente, um flush real marca todas as obsoletas.
    const taskIdSupersede = await seedTarefaCanonica(pool!)
    const dispatcherSupersede = new RealtimeOutboxDispatcher(pool! as never, { now: () => Date.now(), disorderWindowN: JANELA_N })
    await dispatcherSupersede.flush()
    const contagensSupersede = await contagensPorStatus(pool!, taskIdSupersede)
    expect((contagensSupersede.superseded ?? 0)).toBe(TOTAL_SEQS - 2) // cada destino ≠ corrente marcado como 'superseded'.
  })
})
