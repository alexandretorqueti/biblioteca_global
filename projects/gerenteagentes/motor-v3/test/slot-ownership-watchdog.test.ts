import type { Pool } from 'mysql2/promise'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Teste unitário do M3 da blindagem do deploy blue/green (tarefa
// blindagem-deploy-slots-1, subtarefa 3): vigilância periódica de posse dos slots no host.
// Incidente 2026-12-22 (deploy_requests 666/1336 e 667/1335): compose cru sem protocolo
// sentou a stack legada nas portas do par e assumiu o lease `motor_queue_leadership`,
// travando deploys com "Bind for 0.0.0.0:3003 already allocated" por horas. O watchdog só
// OBSERVA e ALERTA — nunca age sobre containers/portas/lease. Segue as convenções das specs
// puras do repo: executores fake determinísticos (sem SSH real), pool fake roteando por SQL,
// envs isoladas por teste para não vazar defaults de produção nem herdar env do host.

const { SlotOwnershipWatchdog, SLOT_PORTAS, slotWatchdogMarker } = await import('../src/monitor/slotOwnership.js')

type QueryFn = Pool['query']

interface FakeExecutorOptions {
  inspect?: string | Error
  stateFile?: string | Error // CONTEÚDO do arquivo blue-green-state (ex.: 'active=green\n'); o fake emula o pipeline real do watchdog
  probe?: string | Error
}

/** Executor fake que responde inspeção/state-file/probe conforme o comando recebido. */
function makeFakeExecutor(options: FakeExecutorOptions) {
  const calls: string[] = []
  return {
    calls,
    run: vi.fn(async (command: string): Promise<string> => {
      calls.push(command)
      if (/docker ps/.test(command)) {
        if (options.inspect instanceof Error) throw options.inspect
        return options.inspect ?? ''
      }
      if (/blue-green-state|sed -n/.test(command)) {
        if (options.stateFile instanceof Error) throw options.stateFile
        // Fiel ao comando real do watchdog: `sed -n 's/^active=//p' FILE | head -1` REMOVE o prefixo e devolve
        // apenas a cor bare ('green\n'). Devolver o stdout já com 'active=' era a máscara que escondia o bug
        // de parse do check (b) (incidente pós-deploy c913c9b8). Conteúdo sem linha 'active=' ⇒ saída vazia.
        const conteudo = options.stateFile ?? 'active=green\n'
        const linhaAtiva = conteudo
          .split(/\r?\n/)
          .map(l => l.trim())
          .find(l => /^active=/i.test(l))
        return linhaAtiva ? `${linhaAtiva.replace(/^active=/i, '')}\n` : ''
      }
      if (/Config\.Hostname/.test(command)) {
        if (options.probe instanceof Error) throw options.probe
        return options.probe ?? '/biblioteca-green-api-1 abcdef123456\n/biblioteca-green-motor-1 fedcba654321\n/biblioteca-green-web-1 998877665544\n' // hostnames de exemplo do slot green; nenhum casa com holders de teste
      }
      throw new Error(`comando inesperado no executor fake: ${command}`)
    }),
  }
}

interface PoolRoutingOptions {
  holderId?: string | null | Error // linha retornada por motor_queue_leadership (null = lease ausente)
  tarefasRows?: Array<{ id: number }> // resolução da tarefa operacional por external_id (default [{id:1336}])
  fallbackTarefaRow?: { tarefa_id: number } | null // missão mais recente com bloqueio aberto usada quando a externa não resolve (default null)
}

/** Pool fake roteando apenas as três consultas que o watchdog faz (lease, tarefas, chat dedup). */
function makeFakePool(options: PoolRoutingOptions = {}) {
  const insertedChats: Array<{ taskId: number; marker: string; texto: string }> = []
  const query = vi.fn(async (sql: string, params?: readonly unknown[]): Promise<unknown> => {
    if (/FROM\s+motor_queue_leadership/i.test(sql)) {
      if (options.holderId instanceof Error) throw options.holderId
      return options.holderId == null ? [] : [{ holder_id: options.holderId }]
    }
    if (/FROM\s+bloqueios/i.test(sql)) return options.fallbackTarefaRow ? [options.fallbackTarefaRow] : []
    // Ordem importa: a query de fallback também menciona `tarefas` (INNER JOIN) — o branch dela precisa vir antes.
    // A resolução canônica tem DUAS formas (external_id puro; external_id OR CAST(id AS CHAR)) — ambas casam aqui.
    // A resolução canônica tem DUAS formas (external_id puro; external_id OR CAST(id AS CHAR)) — ambas casam aqui.
    if (/^SELECT\s+id\s+FROM\s+tarefas\b/i.test(sql.trim())) return options.tarefasRows ?? [{ id: 1336 }] // default
    if (/INSERT INTO\s+tarefa_chats/i.test(sql)) {
      const [taskId, texto] = params as unknown as [number, string]
      const markerMatch = /\[motor-v3:slot-watchdog:[^\]]+\]/.exec(texto)?.[0] ?? ''
      const duplicado = insertedChats.some(c => c.taskId === Number(taskId) && c.marker === markerMatch)
      // Dedupe fiel ao NOT EXISTS do SQL real: só faz push se NÃO for duplicata; affectedRows=0 quando já existe.
      if (!duplicado) insertedChats.push({ taskId: Number(taskId), marker: markerMatch, texto })
      return [{ affectedRows: duplicado ? 0 : 1, insertId: insertedChats.length }]
    }
    throw new Error(`SQL inesperado no pool fake: ${sql}`)
  }) as QueryFn
  return { query, insertedChats, pool: { query } as unknown as Pool }
}

const HOLDER_PAR_GREEN_API = 'a1b2c3d4e5f6|biblioteca-green|biblioteca-green-api-1|3004'
const HOLDER_LEGADA_3003 = 'deadbeefcafe|stack-legada-cru|legada-web-1|3003'

let envBackup: NodeJS.ProcessEnv | undefined

beforeEach(() => {
  envBackup = { ...process.env }
  delete process.env.MOTOR_DEPLOY_SSH_TARGET
  delete process.env.BLUE_GREEN_STATE_FILE
  delete process.env.MOTOR_SLOT_WATCHDOG_TASK_EXTERNAL_ID
  delete process.env.MOTOR_SLOT_WATCHDOG_INTERVAL_MS
})

afterEach(() => {
  if (envBackup) process.env = envBackup as NodeJS.ProcessEnv
  vi.restoreAllMocks()
})

describe('SlotOwnershipWatchdog — M3 blindagem blue/green', () => {
  it('posse completa do par green ⇒ nenhuma violação e nenhum alerta gravado', async () => {
    const executor = makeFakeExecutor({ inspect: `${HOLDER_PAR_GREEN_API}\n` }) // só o container legítimo da cor ativa, na porta certa
    // Lease ausente (holder_id null): fora do escopo do check (b); este cenário cobre apenas a posse de portas (check a).
    const poolFixture = makeFakePool({ holderId: null })

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 60_000 })
    const summary = await watchdog.reconcile('test')

    expect(summary.violations).toEqual([])
    expect(poolFixture.insertedChats).toHaveLength(0)
    expect(executor.calls.some(c => /docker ps/.test(c))).toBe(true) // inspeção realmente aconteceu
  })

  it('intruso na 3003 ⇒ violação nomeada + alerta deduplicado no chat da tarefa operacional', async () => {
    const executor = makeFakeExecutor({ inspect: `${HOLDER_PAR_GREEN_API}\n${HOLDER_LEGADA_3003}\n` })
    const poolFixture = makeFakePool({ holderId: null, tarefasRows: [{ id: 1336 }] })
    // Mock sem parâmetros nomeados (vi.fn aceita qualquer assinatura em runtime; asserções abaixo conferem os argumentos reais).
    const taskEvents = { record: vi.fn(async () => {}) }

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, taskExternalId: 'task-p1-1336', taskEvents, intervalMs: 60_000 })
    const first = await watchdog.reconcile('test')
    // Tick extra para garantir que todas as microtasks do fluxo async foram drenadas antes das asserções.
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(first.violations).toHaveLength(1)
    expect(first.violations[0]?.kind).toBe('porta_intrusa')
    expect(first.violations[0]?.resumo).toContain('legada-web-1') // container NOMEADO no resumo do alerta
    expect(first.alerted).toBe(1)
    expect(poolFixture.insertedChats).toHaveLength(1)
    expect(poolFixture.insertedChats[0]).toMatchObject({ taskId: 1336 })
    expect(poolFixture.insertedChats[0]?.texto).toContain('[M3 slot-watchdog]')
    expect(taskEvents.record).toHaveBeenCalledWith('task-p1-1336', 'slot_ownership_violated', 'motor', expect.objectContaining({ portasPublicadas: [3003] }))

    // Segunda passagem com a MESMA violação ⇒ dedupe por marcador estável (sem timestamp nos detalhes): nada duplica.
    const second = await watchdog.reconcile('test2')
    expect(second.violations).toHaveLength(1)
    expect(poolFixture.insertedChats).toHaveLength(1) // marker idêntico ⇒ INSERT vira no-op; contagem de chat não cresce
  })

  it('holder do lease fora da cor ativa (green no state file; holder de stack fora do par) ⇒ alerta holder_lease_cor_inativa nomeado', async () => {
    // Mundo coerente: cor ativa BLUE no state file; os containers biblioteca-blue-* existem e reportam hostnames próprios; nenhum deles é o hostname do holder (stack legada fora do par). O mock abaixo substitui as respostas por comando do executor fake padrão.
    // Mundo coerente para isolar o check (b): cor ativa BLUE ⇒ a posse de portas observada também precisa ser blue (holder PARBlue íntegro), senão o próprio inspect geraria violação extra e embaralharia asserções. Os containers biblioteca-blue-* reportam seus hostnames reais; nenhum é o hostname do holder — a stack legada que assumiu o lease está FORA do par.
    const HOLDER_PAR_BLUE_API = 'ff00ee112233|biblioteca-blue|biblioteca-blue-api-1|3003 3010 5174'
    const executor = makeFakeExecutor({})
    const poolFixture = makeFakePool({ holderId: 'uuid-legado@hostname-da-stack-cru' })

    ;(executor.run as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (/docker ps/.test(command)) return `${HOLDER_PAR_BLUE_API}\n`
      if (/Config\.Hostname/.test(command)) return '/biblioteca-blue-api-1 aaa111\n/biblioteca-blue-motor-1 bbb222\n/biblioteca-blue-web-1 ccc333\n' // probe realista: azul ativo com três containers nomeados, nenhum casando com o holder
      return 'blue\n' // saída BARE, exatamente como o `sed -n 's/^active=//p'` do watchdog devolve (contrato real pós-correção)
    })

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 60_000 })
    const summary = await watchdog.reconcile('test')

    expect(summary.deferredReasons.join('|')).not.toContain('state_file_sem_cor_ativa') // com cor bare legível o check (b) NÃO pode ser adiado
    expect(summary.violations).toHaveLength(1)
    expect(summary.violations[0]?.kind).toBe('holder_lease_cor_inativa')
    expect(summary.violations[0]?.resumo).toContain('hostname-da-stack-cru') // hostname NOMEADO no alerta
    expect(summary.violations[0]?.detalhes).toMatchObject({ activeColor: 'blue' })
    expect(poolFixture.insertedChats.some(c => c.texto.includes('[M3 slot-watchdog]'))).toBe(true)
  })

  it('stdout com prefixo intacto (\'active=green\\n\') continua aceito — formato canônico do state file', async () => {
    // O parser deve cobrir os DOIS contratos: bare (saída do sed do watchdog) e prefixado (leitura não filtrada,
    // ex. `cat` do state file). Aqui o state-file chega com 'active=' para provar que o caminho antigo não regride.
    const executor = makeFakeExecutor({})
    const poolFixture = makeFakePool({ holderId: 'uuid-legado@hostname-fora-do-par' })

    ;(executor.run as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (/docker ps/.test(command)) return `${HOLDER_PAR_GREEN_API}\n`
      if (/Config\.Hostname/.test(command)) return '/biblioteca-green-api-1 aaa111\n/biblioteca-green-motor-1 bbb222\n'
      return 'active=green\n' // formato canônico com prefixo ainda deve ser parseado
    })

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 60_000 })
    const summary = await watchdog.reconcile('test')

    expect(summary.violations).toHaveLength(1) // cor aceita ⇒ check (b) avaliado (não adiado)
    expect(summary.violations[0]?.kind).toBe('holder_lease_cor_inativa')
    expect(summary.violations[0]?.resumo).toContain('hostname-fora-do-par')
    expect(summary.violations[0]?.detalhes).toMatchObject({ activeColor: 'green' })
  })

  it('falha de SSH na inspeção ⇒ adiamento silencioso SEM alerta falso', async () => {
    const executor = makeFakeExecutor({ inspect: new Error('ssh: connect to host port 22: Connection refused') })
    const poolFixture = makeFakePool()

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 60_000 })
    const summary = await watchdog.reconcile('test')

    expect(summary.violations).toEqual([]) // nunca alerta sobre o que não conseguiu observar
    expect(summary.deferredReasons.join('|')).toContain('transporte_ssh_inspect')
    expect(poolFixture.insertedChats).toHaveLength(0) // zero linhas de chat — nenhum alerta falso em caso de transporte quebrado
  })

  it('state file ausente/vazio ⇒ tratado como cor "none" sem crash e sem violação afirmável', async () => {
    // Arquivo existe mas `active=` está vazio/ausente (o sed canônico não imprime nada): parseActiveColor=null ⇒ 'none'. Decisão registrada da subtarefa: sem referência de cor declarada NÃO se afirma violação — o check de lease é adiado com motivo explícito em deferredReasons, nunca gera alerta sobre estado ambíguo.
    const executor = makeFakeExecutor({ inspect: `${HOLDER_PAR_GREEN_API}\n`, stateFile: '' })
    const poolFixture = makeFakePool({ holderId: 'uuid-legado@hostname-estranho' })

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 60_000 })
    const summary = await watchdog.reconcile('test')

    expect(summary.violations).toEqual([]) // sem cor ativa declarada não se afirma violação — só log/adiamento interno
    expect(summary.deferredReasons.join('|')).toContain('state_file_sem_cor_ativa') // adiamento explícito, sem alerta falso
    expect(poolFixture.insertedChats).toHaveLength(0)
  })

  it('holder coerente com a cor ativa + par íntegro ⇒ zero alertas (caminho feliz completo)', async () => {
    const executor = makeFakeExecutor({ inspect: `${HOLDER_PAR_GREEN_API}\n`, stateFile: 'active=green\n', probe: '/biblioteca-green-api-1 uuid-do-lider\n/biblioteca-green-web-1 webhost9\n' })
    const poolFixture = makeFakePool({ holderId: 'uuid-do-lider@hostname-valido' })

    ;(executor.run as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (/docker ps/.test(command)) return `${HOLDER_PAR_GREEN_API}\n`
      if (/Config\.Hostname/.test(command)) return '/biblioteca-green-api-1 hostname-valido\n' // o líder roda DENTRO do container green ativo
      return 'green\n' // bare, como o sed do watchdog devolve em produção
    })

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 60_000 })
    const summary = await watchdog.reconcile('test')

    expect(summary.violations).toEqual([])
    expect(poolFixture.insertedChats).toHaveLength(0)
  })

  it('intervalo configurável tem piso de 30s e default 5min; start/stop são idempotentes', () => {
    const poolFixture = makeFakePool()
    const executor = makeFakeExecutor()

    const rapido = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 1_000 })
    // Piso honesto: config.intervalMs abaixo de 30s é elevado ao mínimo — um timer de vigilância não pode martelar o host.
    expect((rapido as unknown as { intervalMs: number }).intervalMs).toBe(30_000)

    const padrao = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor })
    expect((padrao as unknown as { intervalMs: number }).intervalMs).toBe(300_000)

    // start()/stop() não lançam mesmo com executor que falha sempre (barreira interna do reconcile cobre o boot pass async).
    expect(() => { rapido.start(); rapido.stop(); rapido.start(); rapido.stop() }).not.toThrow()
  })

  it('sem alvo SSH configurado ⇒ inabitado explicitamente (deferredReason), sem crash nem alerta', async () => {
    delete process.env.MOTOR_DEPLOY_SSH_TARGET // garantido pelo beforeEach; reafirma a intenção deste cenário
    const poolFixture = makeFakePool()
    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor: null, intervalMs: 60_000 })

    const summary = await watchdog.reconcile('test')
    expect(summary.violations).toEqual([])
    expect(summary.deferredReasons.join('|')).toContain('ssh_executor_indisponivel')
    expect(poolFixture.insertedChats).toHaveLength(0)
  })

  it('marker é estável para os mesmos detalhes e distinto para violações diferentes', () => {
    const v1 = { kind: 'porta_intrusa' as const, resumo: 'x', detalhes: { containerName: 'legada-web-1', portasPublicadas: [3003] } }
    const v2 = { kind: 'porta_intrusa' as const, resumo: 'y-outro-texto-nao-importa', detalhes: { containerName: 'legada-web-1', portasPublicadas: [3003] } }
    const vOutraPorta = { ...v1, detalhes: { ...v1.detalhes, portasPublicadas: [5174] } }

    expect(slotWatchdogMarker(v1)).toBe(slotWatchdogMarker(v2)) // dedupe sobrevive a variações de texto do resumo — ancora em kind+detalhes estruturais
    expect(slotWatchdogMarker(v1)).not.toBe(slotWatchdogMarker(vOutraPorta)) // porta diferente ⇒ violação diferente ⇒ marcador novo
    expect(SLOT_PORTAS.blue).toEqual([3003, 3010, 5174])
    expect(SLOT_PORTAS.green).toEqual([3004, 3011, 5175])
  })
})

// Regressão do incidente pós-deploy c913c9b8: o check (b) (lease na cor ativa) era adiado ETERNAMENTE
// em produção porque o parser só aceitava 'active=<cor>', enquanto o comando real
// `sed -n 's/^active=//p' <state-file> | head -1` devolve a cor CRUA ('blue\n'). Os cenários abaixo
// partem da SAÍDA REAL do sed (nunca de 'active=<cor>' como stdout de comando) e falham contra o
// parse antigo (regex com prefixo obrigatório) — a regressão morre aqui.
const HOLDER_PAR_BLUE_API_REGRESSAO = 'ff00ee112233|biblioteca-blue|biblioteca-blue-api-1|3003 3010 5174'

describe('SlotOwnershipWatchdog — regressão pós-deploy c913c9b8 (contrato real do sed)', () => {
  it('state file íntegro (sed real ⇒ "blue\\n") + holder coerente ⇒ check (b) avaliado, sem state_file_sem_cor_ativa e zero violação', async () => {
    // stateFile é o CONTEÚDO do arquivo; o fake emula o pipeline real e devolve 'blue\n' (bare).
    const executor = makeFakeExecutor({
      inspect: `${HOLDER_PAR_BLUE_API_REGRESSAO}\n`,
      stateFile: 'active=blue\n',
      probe: '/biblioteca-blue-api-1 hostname-valido\n/biblioteca-blue-motor-1 bbb222\n/biblioteca-blue-web-1 ccc333\n',
    })
    const poolFixture = makeFakePool({ holderId: 'uuid-do-lider@hostname-valido' })

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 60_000 })
    const summary = await watchdog.reconcile('test')

    expect(executor.calls.some(c => /sed -n 's\/\^active=\/\/p'/.test(c))).toBe(true) // comando real do watchdog exercitado
    expect(summary.deferredReasons.join('|')).not.toContain('state_file_sem_cor_ativa') // cor bare legível ⇒ check (b) NÃO adiado
    expect(summary.violations).toEqual([])
    expect(poolFixture.insertedChats).toHaveLength(0)
  })

  it('holder fora da cor com saída real do sed ("blue\\n") ⇒ alerta holder_lease_cor_inativa nomeado', async () => {
    const executor = makeFakeExecutor({
      inspect: `${HOLDER_PAR_BLUE_API_REGRESSAO}\n`,
      stateFile: 'active=blue\n',
      probe: '/biblioteca-blue-api-1 aaa111\n/biblioteca-blue-motor-1 bbb222\n/biblioteca-blue-web-1 ccc333\n', // nenhum hostname casa com o holder
    })
    const poolFixture = makeFakePool({ holderId: 'uuid-legado@hostname-da-stack-cru' })

    const watchdog = new SlotOwnershipWatchdog({ pool: poolFixture.pool, executor, intervalMs: 60_000 })
    const summary = await watchdog.reconcile('test')

    expect(summary.deferredReasons.join('|')).not.toContain('state_file_sem_cor_ativa')
    expect(summary.violations).toHaveLength(1)
    expect(summary.violations[0]?.kind).toBe('holder_lease_cor_inativa')
    expect(summary.violations[0]?.resumo).toContain('hostname-da-stack-cru')
    expect(summary.violations[0]?.detalhes).toMatchObject({ activeColor: 'blue' })
    expect(poolFixture.insertedChats.some(c => c.texto.includes('[M3 slot-watchdog]'))).toBe(true)
  })
})
