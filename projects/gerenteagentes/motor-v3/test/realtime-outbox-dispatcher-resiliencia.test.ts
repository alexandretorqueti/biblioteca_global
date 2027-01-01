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
// Token específico do UPDATE que marca failed: o SELECT do anti-join
// (subtarefa postdeploy-e7252fef) contém `earlier.delivery_status = 'failed'`
// e não pode ser contado como gravação de falha.
const UPDATE_FAILED = "SET delivery_status = 'failed'"
const UPDATE_PUBLISHED = "delivery_status = 'published'"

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
      expect(String(chamadasPor(query, UPDATE_FAILED)[0]?.[1]?.[0])).toContain('Payload ilegível')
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
    it('falha de ingresso (não-transitória) continua marcando failed e reenviando na próxima janela sem gate', async () => {
      const rows = [linhaOutbox('evt-3')]
      const query = vi.fn(async (sql: string) => {
        if (String(sql).includes(SELECT)) return [rows]
        return [{ affectedRows: 1 }]
      })
      const publish = vi.fn().mockRejectedValueOnce(new Error('ingresso indisponível')).mockResolvedValueOnce(undefined)
      const dispatcher = new RealtimeOutboxDispatcher({ query } as never, { publish })

      await dispatcher.flush()
      await dispatcher.flush() // sem backoff: falha de ingresso não é queda de banco
      expect(publish).toHaveBeenCalledTimes(2)
      expect(chamadasPor(query, UPDATE_FAILED)).toHaveLength(1)
      expect(chamadasPor(query, UPDATE_PUBLISHED)).toHaveLength(1)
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
})
