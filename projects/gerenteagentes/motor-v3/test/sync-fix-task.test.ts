// @vitest-environment node
/**
 * GF14 (task-p2-1173, subtarefa 1) — suíte 100% pura do módulo
 * `src/features/sync-fix-task.ts` (§8.1 passos 2–5).
 *
 * Zero pool, zero git, zero fs: apenas `vitest` + o módulo puro (e o espelho
 * `externalIdTarefaCorrecaoDeploy` da GF12, também puro, para paridade R6).
 *
 * Aceites cobertos:
 * 1. `externalIdTarefaCorrecaoSync` determinística (mesma entrada → mesma
 *    saída) e cabe na coluna `tarefas.external_id` (varchar(64));
 * 2. `isTarefaCorrecaoExternalId` reconhece `syncfix-` e `deployfix-`;
 * 3. `buildFeatureSyncFixBriefing` contém todos os arquivos listados
 *    (cap 30 + reticências honestas), LADO DA BASE (ref+SHA), LADO DA FEAT
 *    (ref+SHA) e as restrições (sem revert da base / sem force-push);
 * 4. Predicado "aberta" cobre exatamente o conjunto não-terminal verificado
 *    no schema/writers, com teste de tabela e paridade com a negação canônica
 *    `terminal_status IN ('completed','cancelled')` (DeployRepository:1583).
 */
import { describe, expect, it } from 'vitest'
import {
  CLAUSULA_SQL_TAREFA_ABERTA,
  EXTERNAL_ID_MAX_LEN,
  MAX_ARQUIVOS_LISTADOS,
  PREFIXO_EXTERNAL_ID_DEPLOY_FIX,
  PREFIXO_EXTERNAL_ID_SYNC_FIX,
  TERMINAL_STATUSES_TAREFA,
  buildFeatureSyncFixBriefing,
  clausulaTarefaAberta,
  externalIdTarefaCorrecaoSync,
  isTarefaAbertaPorTerminalStatus,
  isTarefaCorrecaoExternalId,
} from '../src/features/sync-fix-task.js'
import { externalIdTarefaCorrecaoDeploy } from '../src/deploy/block-failure.js'

const SHA_BASE = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const SHA_FEAT = '0f1e2d3c4b5a69788796a5b4c3d2e1f0abcdef12'

// ── 1. externalIdTarefaCorrecaoSync ─────────────────────────────────────────
describe('externalIdTarefaCorrecaoSync (external_id canônico syncfix-)', () => {
  it('é determinística: mesma entrada → mesma saída', () => {
    const a = externalIdTarefaCorrecaoSync(42, SHA_BASE)
    const b = externalIdTarefaCorrecaoSync(42, SHA_BASE)
    expect(a).toBe(b)
    expect(a).toBe(externalIdTarefaCorrecaoSync('42', SHA_BASE.toUpperCase()))
  })

  it('tem a forma canônica syncfix-<funcId>-<sha> e começa com o prefixo', () => {
    const id = externalIdTarefaCorrecaoSync(42, SHA_BASE)
    expect(id.startsWith(PREFIXO_EXTERNAL_ID_SYNC_FIX)).toBe(true)
    expect(id).toMatch(/^syncfix-\d+-[0-9a-f]+$/)
  })

  it('cabe na coluna tarefas.external_id (varchar(64)) para qualquer SHA e id até 20 dígitos', () => {
    const casos: Array<[number | string, string]> = [
      [1, SHA_BASE],
      [42, SHA_FEAT],
      [1_000_000_000_000_000, SHA_BASE],
      ['18446744073709551615', `${SHA_BASE}${SHA_BASE}`], // bigint unsigned máximo + sha hipotético longo
      [7, `${SHA_BASE}${SHA_BASE}${SHA_BASE}`], // 120 chars de hex
    ]
    for (const [funcId, sha] of casos) {
      expect(externalIdTarefaCorrecaoSync(funcId, sha).length).toBeLessThanOrEqual(EXTERNAL_ID_MAX_LEN)
      expect(externalIdTarefaCorrecaoSync(funcId, sha).length).toBeLessThanOrEqual(64)
    }
  })

  it('trunca o SHA de forma determinística quando o orçamento aperta (id de 20 dígitos)', () => {
    const funcId = '18446744073709551615' // 20 dígitos
    const id = externalIdTarefaCorrecaoSync(funcId, SHA_BASE)
    const orcamento = EXTERNAL_ID_MAX_LEN - `${PREFIXO_EXTERNAL_ID_SYNC_FIX}${funcId}-`.length
    expect(id).toBe(`${PREFIXO_EXTERNAL_ID_SYNC_FIX}${funcId}-${SHA_BASE.slice(0, orcamento)}`)
    expect(id.length).toBe(EXTERNAL_ID_MAX_LEN)
  })

  it('normaliza o SHA: minúsculas e apenas hex (ruído fora de [0-9a-f] sai)', () => {
    expect(externalIdTarefaCorrecaoSync(9, `  ${SHA_BASE.toUpperCase()} `)).toBe(externalIdTarefaCorrecaoSync(9, SHA_BASE))
    expect(externalIdTarefaCorrecaoSync(9, 'zzz-a1b2c3d4!')).toBe(`${PREFIXO_EXTERNAL_ID_SYNC_FIX}9-a1b2c3d4`)
  })

  it('distingue os dois fatores: funcId diferente e baseSha diferente geram ids diferentes', () => {
    expect(externalIdTarefaCorrecaoSync(1, SHA_BASE)).not.toBe(externalIdTarefaCorrecaoSync(2, SHA_BASE))
    expect(externalIdTarefaCorrecaoSync(1, SHA_BASE)).not.toBe(externalIdTarefaCorrecaoSync(1, SHA_FEAT))
  })

  it('sha vazio/ilegível não quebra: devolve prefixo estável sem parte hex', () => {
    expect(externalIdTarefaCorrecaoSync(5, '')).toBe('syncfix-5-')
    expect(externalIdTarefaCorrecaoSync(5, 'grr-psh!')).toBe('syncfix-5-')
  })
})

// ── 2. isTarefaCorrecaoExternalId ───────────────────────────────────────────
describe('isTarefaCorrecaoExternalId (reconhecimento syncfix- + deployfix- para R6)', () => {
  it('reconhece o external_id produzido pela própria GF14', () => {
    expect(isTarefaCorrecaoExternalId(externalIdTarefaCorrecaoSync(3, SHA_BASE))).toBe(true)
  })

  it('reconhece o external_id canônico da GF12 (paridade com externalIdTarefaCorrecaoDeploy)', () => {
    const deployfix = externalIdTarefaCorrecaoDeploy(777)
    expect(deployfix).toBe(`${PREFIXO_EXTERNAL_ID_DEPLOY_FIX}777`)
    expect(isTarefaCorrecaoExternalId(deployfix)).toBe(true)
  })

  it('rejeita tarefas comuns e entradas inválidas', () => {
    const naoCorrecao: unknown[] = [
      'task-p2-1167',
      '',
      'syncfix', // sem hífem não é família
      'deployfix',
      ' syncfix-1', // espaço à frente não é canônico (armazenado como digitado)
      ' deployfix-1',
      null,
      undefined,
      42,
      {},
    ]
    for (const valor of naoCorrecao) {
      expect(isTarefaCorrecaoExternalId(valor)).toBe(false)
    }
  })
})

// ── 3. buildFeatureSyncFixBriefing ──────────────────────────────────────────
describe('buildFeatureSyncFixBriefing (briefing completo §8.1 passo 2)', () => {
  const base = {
    funcionalidadeId: 12,
    slug: 'gf14-demo',
    baseBranch: 'base-desenvolvimento',
    branch: 'feat/gf14-demo',
    baseSha: SHA_BASE,
    featSha: SHA_FEAT,
    arquivos: ['motor-v3/src/deploy/DeployConsumer.ts', 'docs/EXEMPLO.md'],
  }

  it('titulo identifica a funcionalidade e cabe na coluna tarefas.titulo (varchar(200))', () => {
    const { titulo } = buildFeatureSyncFixBriefing(base)
    expect(titulo).toContain('gf14-demo')
    expect(titulo.length).toBeLessThanOrEqual(200)
    const longo = buildFeatureSyncFixBriefing({ ...base, slug: 's'.repeat(300) })
    expect(longo.titulo.length).toBeLessThanOrEqual(200)
  })

  it('contém TODOS os arquivos listados (abaixo do teto) sem linha de reticências', () => {
    const arquivos = Array.from({ length: 5 }, (_, i) => `src/arquivo-${i}.ts`)
    const { descricao } = buildFeatureSyncFixBriefing({ ...base, arquivos })
    for (const f of arquivos) expect(descricao).toContain(`- ${f}`)
    expect(descricao).not.toContain('… e mais')
    expect(descricao).toContain('### Arquivos em conflito')
  })

  it('limita a 30 arquivos com reticências honestas (padrão feature-sync-alert)', () => {
    const arquivos = Array.from({ length: 37 }, (_, i) => `src/modulo/arquivo-${String(i).padStart(2, '0')}.ts`)
    const { descricao } = buildFeatureSyncFixBriefing({ ...base, arquivos })
    const visiveis = arquivos.slice(0, MAX_ARQUIVOS_LISTADOS)
    const ocultos = arquivos.slice(MAX_ARQUIVOS_LISTADOS)
    for (const f of visiveis) expect(descricao).toContain(`- ${f}`)
    for (const f of ocultos) expect(descricao).not.toContain(f)
    expect(descricao).toContain(`- … e mais ${arquivos.length - MAX_ARQUIVOS_LISTADOS} arquivo(s)`)
    expect(MAX_ARQUIVOS_LISTADOS).toBe(30)
  })

  it('lista vazia gera placeholder honesto (nunca seção em branco)', () => {
    const { descricao } = buildFeatureSyncFixBriefing({ ...base, arquivos: [] })
    expect(descricao).toContain('(lista indisponível')
  })

  it('secao LADO DA BASE traz <base_branch> @ <baseSha>', () => {
    const { descricao } = buildFeatureSyncFixBriefing(base)
    expect(descricao).toContain('### Lado da base')
    expect(descricao).toContain('`base-desenvolvimento` @ `' + SHA_BASE + '`')
  })

  it('secao LADO DA FEAT traz feat/<slug> @ <featSha>', () => {
    const { descricao } = buildFeatureSyncFixBriefing(base)
    expect(descricao).toContain('### Lado da feat')
    expect(descricao).toContain('`feat/gf14-demo` @ `' + SHA_FEAT + '`')
  })

  it('branch vazio cai para o ramo canônico feat/<slug> (linhagem GF6)', () => {
    const { descricao } = buildFeatureSyncFixBriefing({ ...base, branch: '' })
    expect(descricao).toContain('`feat/gf14-demo` @ ')
  })

  it('instruções cobrem o pacote §8.1: reproduzir merge, dois lados, sem revert da base, sem force-push, gate + revisão, próxima varredura', () => {
    const { descricao } = buildFeatureSyncFixBriefing(base)
    expect(descricao).toContain(`git merge ${SHA_BASE}`) // reproduzir o conflito
    expect(descricao).toContain('GF6') // ramo herda feat/<slug> pela linhagem
    expect(descricao).toContain('intenção dos DOIS lados')
    expect(descricao).toContain('NÃO reverta nada na base')
    expect(descricao).toContain('NÃO faça force-push')
    expect(descricao).toContain('gate diferencial')
    expect(descricao).toContain('revisão do analista')
    expect(descricao).toContain('próxima varredura')
  })

  it('leva a chave canônica external_id no rodapé (rastreabilidade da deduplicação)', () => {
    const { descricao } = buildFeatureSyncFixBriefing(base)
    expect(descricao).toContain(externalIdTarefaCorrecaoSync(base.funcionalidadeId, SHA_BASE))
  })

  it('é determinística e não introduz I/O: mesma entrada → mesma saída', () => {
    expect(buildFeatureSyncFixBriefing(base)).toEqual(buildFeatureSyncFixBriefing(base))
  })

  it('slug vazio cai para #<funcionalidadeId> (mesma normalização do call-site GF13)', () => {
    const { titulo } = buildFeatureSyncFixBriefing({ ...base, slug: '' })
    expect(titulo).toContain('#12')
  })
})

// ── 4. Predicado canônico "tarefa aberta" ──────────────────────────────────
describe('predicado "tarefa aberta" (task_runtime_facts.terminal_status)', () => {
  it('conjunto terminal verificado no schema/writers é exatamente completed+cancelled', () => {
    expect([...TERMINAL_STATUSES_TAREFA].sort()).toEqual(['cancelled', 'completed'])
  })

  // Tabela 1: valores do fato terminal_status (varchar(30) nullable,
  // schema.ts:510) × aberta. 'failed' NÃO é terminal de fato: nenhum writer o
  // grava (shared/capacityWait.ts:17-21 — a falha é derivada de subtarefa),
  // então uma tarefa com esse valor hipotético continua aberta — paridade com
  // a negação canônica de DeployRepository.ts:1583.
  const FATOS: Array<[label: string, valor: unknown, esperadaAberta: boolean]> = [
    ['sem linha de facts (LEFT JOIN → NULL)', null, true],
    ['linha de facts sem terminal (em andamento)', undefined, true],
    ['string vazia (tolerância dos guards)', '', true],
    ['completed', 'completed', false],
    ['completed com caixa/espaços', ' COMPLETED ', false],
    ['cancelled', 'cancelled', false],
    ['Cancelled (caixa mista)', 'Cancelled', false],
    ['failed (sem writer de fato → não terminal)', 'failed', true],
    ['valor desconhecido defensivo', 'pending', true],
  ]
  for (const [label, valor, esperadaAberta] of FATOS) {
    it(`isTarefaAbertaPorTerminalStatus: ${label} → aberta=${esperadaAberta}`, () => {
      expect(isTarefaAbertaPorTerminalStatus(valor)).toBe(esperadaAberta)
    })
  }

  // Tabela 2: o catálogo de status DERIVADOS (DerivedTaskStatus.ts:9-10) e o
  // fato terminal que cada um pressupõe — o predicado cobre exatamente o
  // conjunto não-terminal: derivados abertos não têm fato; derivados terminais
  // ('completed', 'closed', 'deployed', 'cancelled') decorrem de fato
  // terminal 'completed'/'cancelled'.
  const DERIVADOS: Array<[status: string, fato: unknown, aberta: boolean]> = [
    ['ready', null, true],
    ['running', null, true],
    ['paused', null, true],
    ['blocked', null, true],
    ['motor_fix', null, true],
    ['failed (derivado de subtarefa, sem fato)', null, true],
    ['completed', 'completed', false],
    ['closed (completed sem subtarefas/veredito)', 'completed', false],
    ['deployed (completed + deploy succeeded)', 'completed', false],
    ['cancelled', 'cancelled', false],
  ]
  for (const [status, fato, aberta] of DERIVADOS) {
    it(`status derivado '${status}' → aberta=${aberta} via fato terminal ${String(fato)}`, () => {
      expect(isTarefaAbertaPorTerminalStatus(fato)).toBe(aberta)
    })
  }

  it('paridade com a SQL canônica: aberta ⇔ NOT (terminal_status IN (\'completed\',\'cancelled\')) com guarda de NULL', () => {
    // Simula a lógica de três valores do MySQL sobre a referência existente
    // (DeployRepository.ts:1583) e confirma que o espelho puro coincide.
    for (const valor of [null, '', 'completed', 'COMPLETED ', 'cancelled', 'failed', 'pending']) {
      const inTerminals = typeof valor === 'string' && TERMINAL_STATUSES_TAREFA.some((s) => s === valor.trim().toLowerCase())
      // NULL IN (...) = NULL → "não terminada" só é segura com guarda IS NULL;
      // a cláusula reutilizável a inclui. Para valores não-NULL a negação é exata.
      const terminadaPura = inTerminals
      expect(isTarefaAbertaPorTerminalStatus(valor)).toBe(!terminadaPura)
    }
  })

  it('clausulaTarefaAberta produz a cláusula reutilizável com IS NULL + NOT IN', () => {
    const clausula = clausulaTarefaAberta('f')
    expect(clausula).toBe(
      "(f.terminal_status IS NULL OR f.terminal_status NOT IN ('completed','cancelled'))",
    )
    expect(CLAUSULA_SQL_TAREFA_ABERTA).toBe(clausula)
    expect(clausulaTarefaAberta('trf')).toContain('trf.terminal_status')
  })

  it('clausulaTarefaAberta rejeita alias que não é identificador SQL (injeção de fragmento)', () => {
    expect(() => clausulaTarefaAberta('f; DROP TABLE tarefas')).toThrow(/alias SQL inválido/)
    expect(() => clausulaTarefaAberta('1bad')).toThrow(/alias SQL inválido/)
  })
})
