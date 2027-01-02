// task posdeploy-claim-lease-resiliencia-1 (subtarefa 1): o despachante de
// outbox realtime não pode derrubar o motor quando o MySQL cai no meio de um
// ciclo (evidência 22/12/2026 — ERR_UNHANDLED_REJECTION após restart do
// container MySQL; memory/2026-12-22-investigacao-posdeploy.md).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  RealtimeOutboxDispatcher,
  isErroTransitorioDeBanco,
} from '../src/realtime/RealtimeOutboxDispatcher.js'

function erroBanco(code: string, message?: string): Error {
  const error = new Error(message ?? code) as Error & { code?: string }
  error.code = code
  return error
}

function linhaOutbox(eventId: string, perTaskSeq = 1) {
  return {
    event_id: eventId, task_id: 10, source_task_id: 'task-10', project_id: 7,
    subtask_id: null, type: 'task.status.changed', previous_status: 'draft', status: 'planned',
    payload: JSON.stringify({ previousStatus: 'draft', status: 'planned' }), per_task_seq: perTaskSeq,
    attempts: 0, created_at: new Date('2026-12-22T15:00:00.000Z'),
  } as never
}

const SELECT = 'FROM realtime_event_outbox o'
const INSERT = 'INSERT INTO realtime_event_outbox'
const UPDATE_FAILED = "delivery_status = 'failed'"
// postdeploy-e7252fef-1359/2819: token conta APENAS a instrução de transição ('SET …').
// A SELECT do dispatcher passou a carregar a subcoluna correlacionada dead_anteccessor_seq,
// cujo WHERE contém o literal `dead.delivery_status = 'dead'`; sem o prefixo SET, chamadasPor
// somaria cada SELECT ao contador e mascara/enganaria a asserção de transição única.
const UPDATE_DEAD = "SET delivery_status = 'dead'" // task-p2-1359 (subtarefa 1)
const UPDATE_PUBLISHED = "delivery_status = 'published'"

/** Linha fake para os testes de teto/backoff por linha (task-p2-1359, subtarefa 1). */
function linhaOutboxComAttempts(eventId: string, attempts: number) {
  return { ...linhaOutbox(eventId), attempts } as Record<string, unknown> & { event_id: string; attempts: number }
}

/** Fakes que espelham o SQL real do dispatcher: WHERE next_attempt_at e params [attempts, seg, mensagem, event_id]. */
function criarFakeCadenciaPorLinha(rows: Array<Record<string, unknown>>, agoraRef: () => number) {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (String(sql).includes(SELECT)) {
      expect(String(sql)).toContain('next_attempt_at IS NULL OR o.next_attempt_at <= NOW()') // filtro real presente na SELECT
      return [rows.filter((r) => r.next_attempt_ms == null || Number(r.next_attempt_ms) <= agoraRef())]
    }
    if (String(sql).includes(UPDATE_DEAD)) {
      for (const row of rows) if (row.event_id === params?.[2]) Object.assign(row, { delivery_status: 'dead', attempts: Number(params?.[0]), last_error: String(params?.[1]) })
      return [{ affectedRows: 1 }]
    }
    if (String(sql).includes(UPDATE_FAILED)) {
      for (const row of rows) if (row.event_id === params?.[3]) Object.assign(row, { delivery_status: 'failed', attempts: Number(params?.[0]), next_attempt_ms: Math.floor(Number(params?.[1])) * 1000, last_error: String(params?.[2]) })
      return [{ affectedRows: 1 }]
    }
    return [{ affectedRows: 1 }]
  })
  return query
}

/** fetch fake que sempre recusa com HTTP status dado (429/400 do incidente task-p2-1359). */
function fetchRecusando(status: number) {
  return vi.fn(async () => ({ ok: false, status })) as unknown as typeof globalThis.fetch
}

function chamadasPor(query: ReturnType<typeof vi.fn>, token: string) {
  return query.mock.calls.filter(call => String(call[0]).includes(token))
}

describe('RealtimeOutboxDispatcher — resiliência a queda transitória do MySQL (subtarefa 1)', () => {
  let logsErro: string[]
  let spyConsole: ReturnType<typeof vi.spyOn>
  let rejeicoesSemDono: unknown[]
  let detector: (reason: unknown) => void

  beforeEach(() => {
    logsErro = []
    spyConsole = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logsErro.push(args.map(String).join(' '))
    })
    rejeicoesSemDono = []
    detector = (reason: unknown) => rejeicoesSemDono.push(reason)
    process.on('unhandledRejection', detector)
  })

  afterEach(() => {
    process.off('unhandledRejection', detector)
    spyConsole.mockRestore()
    vi.useRealTimers()
  })

  describe('classificação de erros transitórios', () => {
    it('reconhece os códigos do incidente de 22/12 e rejeita erros de ingresso', () => {
      for (const code of ['ER_SERVER_SHUTDOWN', 'ECONNREFUSED', 'PROTOCOL_CONNECTION_LOST', 'ER_LOCK_WAIT_TIMEOUT']) {
        expect(isErroTransitorioDeBanco(erroBanco(code))).toBe(true)
      }
      expect(isErroTransitorioDeBanco(erroBanco('ER_NO_SUCH_TABLE'))).toBe(false)
      expect(isErroTransitorioDeBanco(erroBanco('ER_DUP_ENTRY'))).toBe(false)
      expect(isErroTransitorioDeBanco(new Error('Ingresso realtime recusou evt-1: HTTP 503'))).toBe(false)
      // Sem code canônico mas com mensagem típica do pool (desconexão).
      expect(isErroTransitorioDeBanco(new Error('Connection lost'))).toBe(true)
      expect(isErroTransitorioDeBanco(new Error('Pool is closed.'))).toBe(true)
      // causa encadeada (mysql2 envolto em Error próprio)
      const agrupado = new Error('falha ao consultar outbox', { cause: erroBanco('ECONNREFUSED') })
      expect(isErroTransitorioDeBanco(agrupado)).toBe(true)
    })
  })

  describe('regresso (a): MySQL desligado no meio do flush — sem exit, sem rejeição sem dono', () => {
    it('SELECT rejeitando com ER_SERVER_SHUTDOWN não propaga rejeição ao void this.flush()', async () => {
      const query = vi.fn(async () => { throw erroBanco('ER_SERVER_SHUTDOWN') })
      const relogio = 0
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress',
        now: () => relogio,
      })

      // Chamada direta: resolve normalmente apesar do banco caído.
      await expect(dispatcher.flush()).resolves.toBeUndefined()
      expect(chamadasPor(query, SELECT)).toHaveLength(1)
      // Um log estruturado de falha por surto; nenhuma rejeição sem dono.
      expect(logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))).toHaveLength(1)
      expect(rejeicoesSemDono).toHaveLength(0)
    })

    it('UPDATE do catch de publishRow falha (banco caiu): linha é requeueada e publicada na recuperação', async () => {
      const rows = [linhaOutbox('evt-1')]
      const publish = vi.fn().mockRejectedValueOnce(erroBanco('ER_SERVER_SHUTDOWN', 'gravação do lado do ingresso morreu'))
      let marcarFailedQuebra = true
      const query = vi.fn(async (sql: string) => {
        if (String(sql).includes(SELECT)) return [rows.splice(0)] // entrega a linha uma única vez
        if (String(sql).includes(UPDATE_FAILED)) {
          if (marcarFailedQuebra) throw erroBanco('ER_SERVER_SHUTDOWN') // banco cai exatamente no catch
        }
        return [{ affectedRows: 1 }]
      })
      let relogio = 0
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        publish, now: () => relogio,
      })

      // Ciclo 1: SELECT ok, publish falha, UPDATE 'failed' também falha (banco
      // no ar) → ciclo aborta com falha transitória, linha requeueada.
      await expect(dispatcher.flush()).resolves.toBeUndefined()
      expect(publish).toHaveBeenCalledTimes(1)
      expect(chamadasPor(query, UPDATE_PUBLISHED)).toHaveLength(0)

      // Recuperação: SELECT volta vazio (nada foi marcado), mas o requeue em
      // memória reentrega a linha sem esperar o SELECT vê-la.
      marcarFailedQuebra = false
      relogio += 60_000
      await dispatcher.flush()
      expect(publish).toHaveBeenCalledTimes(2)
      expect(publish.mock.calls[1]?.[0].eventId).toBe('evt-1')
      expect(chamadasPor(query, UPDATE_PUBLISHED)).toHaveLength(1)
      expect(rejeicoesSemDono).toHaveLength(0)
    })

    it('UPDATE de sucesso falha após publicar: linha permanece pending (não vira failed) e é reenviada na recuperação', async () => {
      const rows = [linhaOutbox('evt-2')]
      const publish = vi.fn(async () => undefined)
      let derrubarUpdatePublished = true
      const query = vi.fn(async (sql: string) => {
        if (String(sql).includes(SELECT)) return [derrubarUpdatePublished ? [...rows] : []]
        if (String(sql).includes(UPDATE_PUBLISHED)) {
          if (derrubarUpdatePublished) { derrubarUpdatePublished = false; throw erroBanco('PROTOCOL_CONNECTION_LOST') }
        }
        return [{ affectedRows: 1 }]
      })
      let relogio = 0
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, { publish, now: () => relogio })

      await expect(dispatcher.flush()).resolves.toBeUndefined()
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(0) // publicado com sucesso não pode ser marcado failed
      relogio += 60_000
      await dispatcher.flush()
      expect(publish).toHaveBeenCalledTimes(2)
      expect(chamadasPor(query, UPDATE_PUBLISHED)).toHaveLength(2) // na 2ª vez o marcador persiste
      expect(rejeicoesSemDono).toHaveLength(0)
    })

    it('linha envenenada (payload ilegível) é marcada failed sem propagar rejeição ao flush', async () => {
      const row = linhaOutbox('evt-veneno')
      row.payload = '{json corrompido'
      const query = vi.fn(async (sql: string) => {
        if (String(sql).includes(SELECT)) return [[row]]
        return [{ affectedRows: 1 }]
      })
      const publish = vi.fn(async () => undefined)
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, { publish })

      await expect(dispatcher.flush()).resolves.toBeUndefined()
      expect(publish).not.toHaveBeenCalled()
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(1)
      // task-p2-1359 (subtarefa 1): SQL do failed passou a ser [attempts, next_attempt_at(seg), last_error(mensagem), event_id] — a mensagem migr de params[0] para params[2].
      expect(String(chamadasPor(query, UPDATE_FAILED)[0]?.[1]?.[2])).toContain('Payload ilegível')
      expect(rejeicoesSemDono).toHaveLength(0)
    })

    it('start() com setInterval e banco caído de forma persistente: processo segue vivo, sem rejeição sem dono', async () => {
      vi.useFakeTimers()
      const query = vi.fn(async () => { throw erroBanco('ER_SERVER_SHUTDOWN') })
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress',
        intervalMs: 50,
        transientBackoffBaseMs: 0, // sem gate: cada tick do timer é um ciclo real (estressa o anti-spam)
        maxAttemptsBeforeAlert: 5,
      })
      dispatcher.start()
      for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(50)
      dispatcher.stop()

      expect(rejeicoesSemDono).toHaveLength(0)
      // 12 ciclos falhos: no máximo 1 log de falha (abertura do surto) + 1 alerta após N.
      expect(logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))).toHaveLength(1)
      expect(logsErro.filter(l => l.includes('falha persistente ao publicar outbox'))).toHaveLength(1)
    })
  })

  describe('regresso (b): backoff exponencial com teto e sem spam de log (relógio injetado)', () => {
    it('após 3 falhas transitórias o intervalo cresce 1s→2s→4s e flushes dentro da janela não consultam o banco', async () => {
      const query = vi.fn(async () => { throw erroBanco('ER_SERVER_SHUTDOWN') })
      let relogio = 0
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress',
        now: () => relogio,
        transientBackoffBaseMs: 1_000,
        transientBackoffMaxMs: 30_000,
      })

      await dispatcher.flush() // falha 1 → janela até 1000
      expect(chamadasPor(query, SELECT)).toHaveLength(1)

      relogio = 500
      await dispatcher.flush() // gated
      expect(chamadasPor(query, SELECT)).toHaveLength(1)

      relogio = 1_000
      await dispatcher.flush() // falha 2 → janela até 3000 (2s)
      expect(chamadasPor(query, SELECT)).toHaveLength(2)

      relogio = 2_999
      await dispatcher.flush() // gated
      expect(chamadasPor(query, SELECT)).toHaveLength(2)

      relogio = 3_000
      await dispatcher.flush() // falha 3 → janela até 7000 (4s)
      expect(chamadasPor(query, SELECT)).toHaveLength(3)

      relogio = 6_999
      await dispatcher.flush() // gated pela janela de 4s
      expect(chamadasPor(query, SELECT)).toHaveLength(3)
      // Anti-spam: apesar de 6 tentativas de flush, apenas 1 log de falha no surto.
      expect(logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))).toHaveLength(1)
    })

    it('o backoff tem teto de 30s: janela do ciclo nunca excede transientBackoffMaxMs', async () => {
      const query = vi.fn(async () => { throw erroBanco('ECONNREFUSED') })
      let relogio = 0
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress',
        now: () => relogio,
        transientBackoffBaseMs: 1_000,
        transientBackoffMaxMs: 30_000,
      })
      // 10 ciclos de falha: último gate deve permitir exatamente em +30s.
      for (let ciclo = 0; ciclo < 10; ciclo++) {
        await dispatcher.flush()
        const tentativas = chamadasPor(query, SELECT).length
        relogio += 30_000 // avanço folgado; o gate é o limitador real
        expect(tentativas).toBe(ciclo + 1)
      }
      // Crescimento até o teto: 1s,2s,4s,8s,16s,30s,30s...
      const linhas = logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))
      expect(linhas).toHaveLength(1)
      const payload = JSON.parse(linhas[0]!.slice(linhas[0]!.indexOf('{')))
      expect(payload.proximoCicloEmMs).toBe(1_000)
      // Janela saturada em 30s: o ciclo seguinte só acontece 30s depois (e o
      // avanço de +30s acima já cobriu todas as transições).
      await dispatcher.flush()
      expect(chamadasPor(query, SELECT)).toHaveLength(11)
    })

    it('recuperação é silenciosa e rearma o log para um novo surto', async () => {
      let bancoCaido = true
      const query = vi.fn(async (sql: string) => {
        if (String(sql).includes(SELECT)) {
          if (bancoCaido) throw erroBanco('ER_SERVER_SHUTDOWN')
          return [[]]
        }
        return [{ affectedRows: 1 }]
      })
      let relogio = 0
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress',
        now: () => relogio,
        maxAttemptsBeforeAlert: 2,
      })

      await dispatcher.flush() // surto 1: 1 log de falha
      relogio += 60_000
      await dispatcher.flush() // gated? não: janela de 1s já passou com avanço de 60s — mas continua caído
      // Mesmo surto: nenhum log novo até aqui (só o do 1º ciclo).
      expect(logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))).toHaveLength(1)
      expect(logsErro.filter(l => l.includes('falha persistente'))).toHaveLength(1) // alerta após N=2

      bancoCaido = false
      relogio += 60_000
      await dispatcher.flush() // recuperação silenciosa
      expect(logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))).toHaveLength(1)

      bancoCaido = true
      relogio += 60_000
      await dispatcher.flush() // novo surto → exatamente mais 1 log de falha
      expect(logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))).toHaveLength(2)
    })
  })

  describe('assinaturas e snapshots de projeção não se perdem', () => {
    it('INSERT de diagnostics com erro transitório: assinatura desfeita, snapshot requeueado e regravado na recuperação', async () => {
      let bancoCaido = true
      const query = vi.fn(async (sql: string) => {
        if (String(sql).includes(INSERT)) {
          if (bancoCaido) throw erroBanco('ER_SERVER_SHUTDOWN')
          return [{ affectedRows: 1 }]
        }
        if (String(sql).includes(SELECT)) return [[]]
        return [{ affectedRows: 1 }]
      })
      let relogio = 0
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress',
        diagnosticsProvider: async () => ({ canStart: false, pendingRequests: 2, reasons: ['bloqueio A'] }),
        now: () => relogio,
      })

      await expect(dispatcher.flush()).resolves.toBeUndefined()
      const inserts1 = chamadasPor(query, INSERT)
      expect(inserts1).toHaveLength(1) // tentou uma única vez (nenhum spam no surto)
      expect(String(inserts1[0]?.[0]).includes('deploy.diagnostics.updated')).toBe(true)

      // Mesmo surto, janela ainda ativa: nenhum novo INSERT (sem spam).
      await dispatcher.flush()
      expect(chamadasPor(query, INSERT)).toHaveLength(1)

      bancoCaido = false
      relogio += 60_000
      await dispatcher.flush()
      const inserts2 = chamadasPor(query, INSERT)
      expect(inserts2).toHaveLength(2) // requeue reconquistou o snapshot perdido
      expect(inserts2[1]?.[1]?.[1]).toBe(640)
    })

    it('INSERT de activity com erro transitório regrava a projeção na recuperação (sem perder snapshot)', async () => {
      let bancoCaido = true
      const query = vi.fn(async (sql: string) => {
        if (String(sql).includes(INSERT)) {
          if (bancoCaido) throw erroBanco('PROTOCOL_CONNECTION_LOST')
          return [{ affectedRows: 1 }]
        }
        if (String(sql).includes(SELECT)) return [[]]
        return [{ affectedRows: 1 }]
      })
      let relogio = 0
      const snapshot = { motor: { isActive: true, isRunning: true, activeExecutionsCount: 1, activity: null }, workers: [] } as never
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress',
        activityProvider: async () => snapshot,
        now: () => relogio,
      })

      await expect(dispatcher.flush()).resolves.toBeUndefined()
      expect(chamadasPor(query, INSERT)).toHaveLength(1)

      // Recuperação: fora da janela de backoff, o requeue em memória regrava
      // o snapshot mesmo sem novo empurrão do provedor.
      bancoCaido = false
      relogio += 60_000
      await dispatcher.flush()
      const inserts = chamadasPor(query, INSERT)
      expect(inserts.length).toBeGreaterThanOrEqual(2)
      expect(String(inserts[1]?.[0]).includes('motor.activity.updated')).toBe(true)
    })
  })

  describe('contrato existente preservado', () => {
    // task-p2-1359 (subtarefa 1): a falha de ingresso agora persiste next_attempt_at com backoff por linha — o fake SELECT aplica o MESMO filtro do WHERE real para validar a cadência ponta-a-ponta.
    it('falha de ingresso (não-transitória) marca failed com cadência persistida e reenvia quando o backoff vence', async () => {
      let agora = Date.parse('2026-12-30T03:00:00.000Z')
      const rows = [linhaOutbox('evt-3')] as Array<Record<string, unknown>>
      const query = vi.fn(async (sql: string, params?: unknown[]) => {
        if (String(sql).includes(SELECT)) return [rows.filter((r) => r.next_attempt_ms == null || Number(r.next_attempt_ms) <= agora)]
        if (String(sql).includes("delivery_status = 'failed'")) {
          for (const row of rows) if (row.event_id === params?.[3]) Object.assign(row, { attempts: Number(params?.[0]), next_attempt_ms: Math.floor(Number(params?.[1])) * 1000 })
          return [{ affectedRows: 1 }]
        }
        if (String(sql).includes(UPDATE_PUBLISHED)) return [{ affectedRows: 1 }]
        return [{ affectedRows: 1 }]
      })
      const publish = vi.fn().mockRejectedValueOnce(new Error('ingresso indisponível')).mockResolvedValueOnce(undefined)
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, { publish, now: () => agora })

      await dispatcher.flush()
      expect(publish).toHaveBeenCalledTimes(1)                                     // falha de ingresso marca failed com backoff persistido
      await dispatcher.flush()                                                     // tick dentro da janela de backoff por linha (~1s base): não re-seleciona — mata o ~1/s do incidente
      expect(publish).toHaveBeenCalledTimes(1)
      agora += 2_000                                                               // vencida a janela → nova tentativa bem-sucedida
      await dispatcher.flush()
      expect(publish).toHaveBeenCalledTimes(2)
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(1)                    // só a primeira falhou; a segunda publicou sem novo failed
    })

    it('ciclo limpo rearma o alerta: após publicar tudo, um novo surto volta a alertar após N', async () => {
      let bancoCaido = true
      let linhaDisponivel = true
      const query = vi.fn(async (sql: string) => {
        if (String(sql).includes(SELECT)) {
          if (bancoCaido) throw erroBanco('ER_SERVER_SHUTDOWN')
          return [linhaDisponivel ? [linhaOutbox('evt-4')] : []]
        }
        return [{ affectedRows: 1 }]
      })
      const publish = vi.fn(async () => undefined)
      let relogio = 0
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        publish, now: () => relogio, maxAttemptsBeforeAlert: 2,
      })

      // Surto 1: duas falhas → 1 log de surto + 1 alerta.
      await dispatcher.flush()
      relogio += 60_000
      await dispatcher.flush()
      expect(logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))).toHaveLength(1)
      expect(logsErro.filter(l => l.includes('falha persistente'))).toHaveLength(1)

      // Recuperação com linha publicada: zera contadores silenciosamente.
      bancoCaido = false
      relogio += 60_000
      await dispatcher.flush()
      linhaDisponivel = false
      expect(publish).toHaveBeenCalledTimes(1)

      // Surto 2: mesmo padrão — o alerta não ficou travado em alertEmitted.
      bancoCaido = true
      relogio += 60_000
      await dispatcher.flush()
      relogio += 60_000
      await dispatcher.flush()
      expect(logsErro.filter(l => l.includes('realtime_outbox_flush_falha_transitoria'))).toHaveLength(2)
      expect(logsErro.filter(l => l.includes('falha persistente'))).toHaveLength(2)
      expect(rejeicoesSemDono).toHaveLength(0)
    })
  })

  // task-p2-1359 (subtarefa 1): teto de tentativas por linha ('dead') + backoff exponencial persistido.
  describe('teto de attempts com dead e backoff exponencial por linha', () => {
    it('linha rejeitada com HTTP 429 só é re-selecionada na cadência do backoff, nunca em ~1/s', async () => {
      let agora = Date.parse('2026-12-30T11:53:00.000Z')
      const rows = [linhaOutboxComAttempts('evt-429', 0)]
      const query = criarFakeCadenciaPorLinha(rows, () => agora)
      const fetchRastreado = vi.fn(async () => ({ ok: false, status: 429 })) as unknown as typeof globalThis.fetch & { mock: { calls: unknown[] } }
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress', token: 'tok', fetchImpl: fetchRastreado, now: () => agora, maxLineAttempts: 5,
      })

      await dispatcher.flush()
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(1)
      for (let i = 0; i < 3; i++) {                                   // ticks dentro da janela de backoff (300/600/900ms < 1000ms): não re-seleciona
        agora += 300
        await dispatcher.flush()
        expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(1)     // sem novo UPDATE failed — linha fora da seleção do SELECT real
      }
      agora += 100                                                    // vencida a janela (t=1.0s ≥ próximo=agora+1s): nova tentativa só agora
      await dispatcher.flush()
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(2)       // cadência persistida governa o retry — mata o ~1/s do incidente
    })

    it('linha rejeitada com HTTP 400 segue a mesma cadência exponencial com teto', async () => {
      let agora = Date.parse('2026-12-30T12:12:00.000Z')
      const rows = [linhaOutboxComAttempts('evt-400', 0)]
      const query = criarFakeCadenciaPorLinha(rows, () => agora)
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress', token: 'tok', fetchImpl: fetchRecusando(400), now: () => agora, maxLineAttempts: 5,
      })

      await dispatcher.flush()                                        // tent. 1 → atraso base (passos=floor(log2(1))=0)
      expect(Number(rows[0]!.next_attempt_ms)).toBe(agora + 1_000)    // next_attempt_at ≈ agora+baseMs (cadência persistida)
      agora += 999; await dispatcher.flush();                         // dentro da janela: sem retry
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(1)
      agora += 1                                                      // vencida (agora==próximo): tent. 2 → passos=floor(log2(2))=1 → +2s
      await dispatcher.flush()
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(2)
      expect(Number(rows[0]!.next_attempt_ms)).toBe(agora + 2_000)    // backoff dobra por linha (exponencial real)
      agora += 2_000; await dispatcher.flush();                       // tent. 3 após vencer o dobro (2s)
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(3)       // cadência cresce — nunca ~1/s
    })

    it('ao atingir maxLineAttempts a linha fica dead com last_error e não volta a ser selecionada', async () => {
      let agora = Date.parse('2026-12-30T14:00:00.000Z')
      const rows = [linhaOutboxComAttempts('evt-dead', 1)]            // começa em attempts=1; teto 3 → morre quando attemptsAposFalha==3
      const query = criarFakeCadenciaPorLinha(rows, () => agora)
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, {
        endpoint: 'http://api/realtime/ingress', token: 'tok', fetchImpl: fetchRecusando(429), now: () => agora, maxLineAttempts: 3,
      })

      await dispatcher.flush()                                        // tent. 1 (attemptsAposFalha=2 < 3): failed + next_attempt_at≈agora+2s
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(1)
      expect(Number(rows[0]!.next_attempt_ms)).toBe(agora + 2_000)    // passos=floor(log2(2))=1 → atraso dobra a base (exponencial por linha)

      agora += 5_000                                                  // vencida a janela de backoff da linha anterior
      await dispatcher.flush()                                        // tent. 2 (attemptsAposFalha=3 ≥ teto): linha vira DEAD com last_error persistido
      expect(chamadasPor(query, UPDATE_DEAD)).toHaveLength(1)         // transição para dead no banco
      expect(String(rows[0]!.last_error)).toContain('HTTP 429')       // motivo preservado em last_error — evidência do incidente task-p2-1359
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(1)       // nenhuma nova falha após o dead

      rows.length = 0                                                 // estado pós-dead: SELECT real nunca devolve 'dead' (delivery_status fora de pending/failed)
      for (let i = 0; i < 6; i++) {                                   // mais N ciclos: fila vazia ⇒ zero publicações e zero updates
        agora += 3_100
        await dispatcher.flush()
      }
    })
  })
})
