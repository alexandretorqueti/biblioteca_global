// @vitest-environment node
// ---------------------------------------------------------------------------
// Subtarefa 6 (tarefa cadastro-banco-projeto-canonical-1) — o verificador
// pós-deploy confere o banco que o RUNTIME consulta.
//
// Incidente 2026-12-22 (memory/2026-12-22-investigacao-posdeploy.md): a
// verificação 550 atestou CONSISTENTE porque confirmou `prestadores` em
// `projeto_6241` (convenção local) enquanto o CRUD do sistema-adm-global
// consulta o externo `bdportalemp` cadastrado em `core.projetos.db_*`.
// Este arquivo cobre as peças PURAS da correção:
// - classificação do alvo efetivo (mesmas regras da ProjectDbFactory via
//   `classificarCadastroDbProjeto`, ponto único da subtarefa 5);
// - seção de prompt com o alvo resolvido (sem credenciais);
// - gate determinístico que mata o falso-consistente (CONSISTENTE sem prova
//   no banco resolvido ⇒ INCONCLUSIVO visível);
// - backstop de credenciais na evidência do monitor.
// ---------------------------------------------------------------------------
import { describe, expect, it } from 'vitest'
import {
  classificarAlvoEfetivo,
  gateConsistenteContraAlvos,
  montarSecaoAlvosPosDeploy,
  removerCredenciaisDeTexto,
  rotuloAlvoParaEvento,
  sanitizarVereditoPostDeploy,
  textoDoVeredito,
  type AlvoEfetivoPosDeploy,
} from '../src/monitor/PostDeployTargetResolution.js'
import type { PostDeployVerdict } from '../src/monitor/PostDeployVerdictParser.js'
import {
  PostDeployPromptResolver,
  type PostDeployPromptMarkers,
} from '../src/monitor/PostDeployPromptResolver.js'
import type { Pool } from 'mysql2/promise'

const BASE = { hostLocal: 'mysql.local', portaLocal: 3308, taskIds: ['task-001'] }
const CADASTRO_EXTERNO_COMPLETO = {
  db_host: 'bdportalemp.mysql.dbaas.com.br',
  db_port: 3306,
  db_database: 'bdportalemp',
  db_user: 'bdportalemp',
  db_password_criptografado: 'iv:tag:cipher62chars',
}

describe('classificarAlvoEfetivo — cadastro como fonte do alvo efetivo', () => {
  it('cadastro completo ⇒ EXTERNO com host/porta/database do cadastro (nunca credencial)', () => {
    const alvo = classificarAlvoEfetivo({
      ...BASE,
      plataformaProjetoId: 6241,
      rowCadastro: CADASTRO_EXTERNO_COMPLETO,
    })
    expect(alvo.tipo).toBe('externo')
    if (alvo.tipo !== 'externo') return
    expect(alvo).toMatchObject({ host: 'bdportalemp.mysql.dbaas.com.br', port: 3306, database: 'bdportalemp' })
    // O rótulo exibe host/database — jamais usuário ou senha.
    expect(alvo.rotulo).toContain('bdportalemp.mysql.dbaas.com.br')
    expect(alvo.rotulo).not.toContain('iv:tag:cipher62chars')
  })

  it('cadastro parcial ⇒ incompleto com campos ausentes (sem fallback para a convenção)', () => {
    const alvo = classificarAlvoEfetivo({
      ...BASE,
      plataformaProjetoId: 6241,
      rowCadastro: { db_host: 'x.example', db_port: 3306, db_database: 'x', db_user: null, db_password_criptografado: null },
    })
    expect(alvo.tipo).toBe('incompleto')
    if (alvo.tipo !== 'incompleto') return
    expect(alvo.camposAusentes).toEqual(['dbUser', 'dbPasswordCriptografado'])
    expect(alvo.rotulo).not.toContain('projeto_6241')
  })

  it('sem cadastro (todos os campos vazios) ⇒ gerenciado pela convenção projeto_<id>', () => {
    const alvo = classificarAlvoEfetivo({
      ...BASE,
      plataformaProjetoId: 6241,
      rowCadastro: { db_host: null, db_port: null, db_database: null, db_user: null, db_password_criptografado: null },
    })
    expect(alvo.tipo).toBe('gerenciado')
    if (alvo.tipo !== 'gerenciado') return
    expect(alvo.database).toBe('projeto_6241')
  })

  it('sem linha no core (undefined) ⇒ gerenciado — regra "sem-cadastro" do resolutor', () => {
    const alvo = classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: 900, rowCadastro: undefined })
    expect(alvo.tipo).toBe('gerenciado')
    if (alvo.tipo !== 'gerenciado') return
    expect(alvo.database).toBe('projeto_900')
  })

  it('core ilegível ⇒ gerenciado com aviso VISÍVEL no rótulo (nunca silencioso)', () => {
    const alvo = classificarAlvoEfetivo({
      ...BASE,
      plataformaProjetoId: 900,
      rowCadastro: undefined,
      coreIlegivel: true,
    })
    expect(alvo.tipo).toBe('gerenciado')
    if (alvo.tipo !== 'gerenciado') return
    expect(alvo.avisoCoreIlegivel).toBe(true)
    expect(alvo.rotulo).toContain('ilegível')
  })

  it('sem mapeamento plataforma_projeto_id ⇒ nao-resolvido (motivo visível, sem chute)', () => {
    const alvo = classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: null, rowCadastro: undefined })
    expect(alvo.tipo).toBe('nao-resolvido')
    if (alvo.tipo !== 'nao-resolvido') return
    expect(alvo.motivo).toContain('plataforma_projeto_id')
  })
})

describe('montarSecaoAlvosPosDeploy — prompt referencia o alvo resolvido', () => {
  const alvos: AlvoEfetivoPosDeploy[] = [
    {
      tipo: 'externo',
      taskIds: ['task-001', 'task-002'],
      host: 'bdportalemp.mysql.dbaas.com.br',
      port: 3306,
      database: 'bdportalemp',
      rotulo: 'EXTERNO bdportalemp.mysql.dbaas.com.br:3306/bdportalemp (cadastrado em core.projetos.db_*)',
    },
    classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: 900, rowCadastro: undefined }) as AlvoEfetivoPosDeploy,
  ]

  it('cita host/database de cada alvo e as tarefas vinculadas; proíbe a convenção quando externo', () => {
    const secao = montarSecaoAlvosPosDeploy(alvos)
    expect(secao).toContain('bdportalemp.mysql.dbaas.com.br:3306/bdportalemp')
    expect(secao).toContain('task-001')
    expect(secao).toContain('task-002')
    expect(secao).toContain('Proibido')
    expect(secao).toContain('projeto_900')
    // Regras obrigatórias presentes.
    expect(secao).toContain('NO alvo resolvido')
    expect(secao).toContain('CONSISTENTE só é permitido')
  })

  it('NUNCA contém credenciais (usuário/senha/blob cifrado não entram no prompt)', () => {
    const comCredencial = classificarAlvoEfetivo({
      ...BASE,
      plataformaProjetoId: 6241,
      rowCadastro: CADASTRO_EXTERNO_COMPLETO,
    })
    const secao = montarSecaoAlvosPosDeploy([comCredencial])
    expect(secao).not.toContain('iv:tag:cipher62chars')
    // O usuário do cadastro não é exibido (somente host/porta/database).
    const alvoExterno = comCredencial as Extract<AlvoEfetivoPosDeploy, { tipo: 'externo' }>
    expect(Object.keys(alvoExterno)).not.toContain('user')
    expect(Object.keys(alvoExterno)).not.toContain('password')
  })

  it('lista vazia ⇒ sem seção (não introduz ruído no prompt)', () => {
    expect(montarSecaoAlvosPosDeploy([])).toBe('')
  })
})

describe('gateConsistenteContraAlvos — morte do falso-consistente', () => {
  it('externo citado na evidência ⇒ CONSISTENTE legítimo', () => {
    const alvo = classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: 6241, rowCadastro: CADASTRO_EXTERNO_COMPLETO })
    const resposta = 'VEREDITO: CONSISTENTE\n- Evidência: SELECT COUNT(*) em prestadores OK em bdportalemp@bdportalemp.mysql.dbaas.com.br'
    expect(gateConsistenteContraAlvos(resposta, [alvo])).toEqual({ ok: true })
  })

  it('efeitos só no lugar errado (convenção projeto_6241) ⇒ veredito nunca CONSISTENTE', () => {
    // Reproduz a resposta real da verificação 550 (2026-12-22): consultou o
    // schema errado e atestou consistência.
    const alvo = classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: 6241, rowCadastro: CADASTRO_EXTERNO_COMPLETO })
    const respostaFakeConsistente = [
      'Inspecionei a produção após o deploy.',
      'VEREDITO: CONSISTENTE',
      '',
      '## Findings',
      '',
      'A tabela `prestadores` foi criada em projeto_6241 e o registry carregou 11 tabelas.',
    ].join('\n')
    const gate = gateConsistenteContraAlvos(respostaFakeConsistente, [alvo])
    expect(gate.ok).toBe(false)
    if (gate.ok) return
    expect(gate.reasonCode).toBe('postdeploy_consistente_sem_prova_no_alvo')
    expect(gate.motivos.join(' ')).toContain('bdportalemp')
  })

  it('cadastro incompleto ⇒ CONSISTENTE bloqueado mesmo com citações (destino irresolúvel)', () => {
    const alvo = classificarAlvoEfetivo({
      ...BASE,
      plataformaProjetoId: 6241,
      rowCadastro: { db_host: 'x', db_port: null, db_database: null, db_user: null, db_password_criptografado: null },
    })
    const gate = gateConsistenteContraAlvos('VEREDITO: CONSISTENTE — bdportalemp conferido', [alvo])
    expect(gate.ok).toBe(false)
    if (gate.ok) return
    expect(gate.reasonCode).toBe('postdeploy_alvo_banco_incompleto')
  })

  it('gerenciado/não-resolvido não impõem citação (comportamento legado preservado)', () => {
    const gerenciado = classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: 900, rowCadastro: undefined })
    const naoResolvido = classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: null, rowCadastro: undefined })
    expect(gateConsistenteContraAlvos('VEREDITO: CONSISTENTE', [gerenciado, naoResolvido])).toEqual({ ok: true })
  })

  it('dois projetos externos no lote: todos os alvos precisam ser citados', () => {
    const alvoA = classificarAlvoEfetivo({
      ...BASE,
      plataformaProjetoId: 1,
      rowCadastro: { db_host: 'a.host', db_port: 3306, db_database: 'db_a', db_user: 'u', db_password_criptografado: 'c' },
    })
    const alvoB = classificarAlvoEfetivo({
      ...BASE,
      plataformaProjetoId: 2,
      taskIds: ['task-002'],
      rowCadastro: { db_host: 'b.host', db_port: 3306, db_database: 'db_b', db_user: 'u', db_password_criptografado: 'c' },
    })
    const parcial = gateConsistenteContraAlvos('VEREDITO: CONSISTENTE — db_a conferido', [alvoA, alvoB])
    expect(parcial.ok).toBe(false)
    if (parcial.ok) return
    expect(parcial.motivos.some(m => m.includes('db_b'))).toBe(true)
    expect(gateConsistenteContraAlvos('VEREDITO: CONSISTENTE — db_a e db_b conferidos', [alvoA, alvoB]).ok).toBe(true)
  })

  it('citação case-insensitive do database resolvido', () => {
    const alvo = classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: 6241, rowCadastro: CADASTRO_EXTERNO_COMPLETO })
    expect(gateConsistenteContraAlvos('VEREDITO: CONSISTENTE (BDPORTALEMP ok)', [alvo])).toEqual({ ok: true })
  })
})

describe('textoDoVeredito / rotuloAlvoParaEvento', () => {
  it('inclui raw e campos de finding no texto sob gate', () => {
    const texto = textoDoVeredito({
      raw: 'VEREDITO: CONSISTENTE',
      findings: [{ taskId: 'task-001', description: 'desc', evidence: 'ev-db-alvo', severity: 'low' }],
    })
    expect(texto).toContain('VEREDITO: CONSISTENTE')
    expect(texto).toContain('desc')
    expect(texto).toContain('ev-db-alvo')
  })

  it('rótulo de evento carrega tipo/tarefas/rotulo (sem campos de conexão)', () => {
    const alvo = classificarAlvoEfetivo({ ...BASE, plataformaProjetoId: 6241, rowCadastro: CADASTRO_EXTERNO_COMPLETO })
    const ev = rotuloAlvoParaEvento(alvo)
    expect(ev.tipo).toBe('externo')
    expect(JSON.stringify(ev)).not.toContain('iv:tag:cipher62chars')
  })
})

describe('removerCredenciaisDeTexto — nenhuma credencial em logs/eventos/chat', () => {
  it('mascara senha em atribuições simples e entre aspas', () => {
    expect(removerCredenciaisDeTexto('password: "Sup3rS3nha!"')).toBe('password: "***"')
    expect(removerCredenciaisDeTexto('password = Sup3rS3nha')).toBe('password = ***')
    expect(removerCredenciaisDeTexto('a senha é senha=Sup3rS3nha (rotacionada)')).toContain('senha=***')
    expect(removerCredenciaisDeTexto('db_password_criptografado: "SUP3RSECRETO"')).toContain('***')
  })

  it('mascara userinfo inteiro em strings de conexão', () => {
    expect(removerCredenciaisDeTexto('mysql://bdportalemp:***@bdportalemp.mysql.dbaas.com.br:3306/bdportalemp'))
      .toBe('mysql://***@bdportalemp.mysql.dbaas.com.br:3306/bdportalemp')
  })

  it('mascara a forma CLI do MySQL (--password x / -p<senha>)', () => {
    expect(removerCredenciaisDeTexto('mysql --host=h --user=u --password Sup3rS3nha -D db')).toContain('--password=***')
    expect(removerCredenciaisDeTexto('mysql -h x -u y -pSup3rS3nha -e "SHOW TABLES"')).toContain('-p***')
  })

  it('não destrói texto limpo nem falsos positivos alfabéticos', () => {
    const limpo = 'A tabela prestadores existe em bdportalemp com 0 registros; ver -poc existente'
    expect(removerCredenciaisDeTexto(limpo)).toBe(limpo)
    expect(removerCredenciaisDeTexto('')).toBe('')
  })

  it('sanitizarVereditoPostDeploy cobre raw e findings preservando o resto', () => {
    const verdict = {
      status: 'INCONGRUENTE',
      parseable: true,
      raw: 'VEREDITO: INCONGRUENTE password: "Sup3rS3nha!"',
      findings: [{
        taskId: 'task-001',
        description: 'conexão password=Sup3rS3nha falhou',
        evidence: 'mysql://user:***@host/db inaccessible',
        severity: 'high',
      }],
    } as unknown as PostDeployVerdict
    const out = sanitizarVereditoPostDeploy(verdict)
    const json = JSON.stringify(out)
    expect(json).not.toContain('Sup3rS3nha')
    expect(out.status).toBe('INCONGRUENTE')
    expect(out.parseable).toBe(true)
    expect(out.findings[0]!.taskId).toBe('task-001')
    expect(out.raw).toContain('VEREDITO: INCONGRUENTE')
  })
})

describe('PostDeployPromptResolver — marcador/seção do alvo efetivo (subtarefa 6)', () => {
  const TEMPLATE_SEM_MARCADOR = [
    '## Missão — Verificação Semântica Pós-Deploy (Monitor)',
    'Batch: **BATCHID**',
    '**TAREFAS**',
    'VEREDITO: CONSISTENTE | INCONGRUENTE | INCONCLUSIVO',
  ].join('\n')
  const TEMPLATE_COM_MARCADOR = `${TEMPLATE_SEM_MARCADOR}\n\n**ALVOSBANCOPROJETO**`

  function fakePool(texto: string) {
    return {
      query: async (sql: string) => {
        const normalized = String(sql).replace(/\s+/g, ' ').trim()
        if (normalized.includes('FROM prompts_agentes p')) {
          return [[{ prompt_id: 1, version_id: 1, texto }], []]
        }
        if (normalized.startsWith('INSERT INTO prompts_execucoes')) {
          return [{ insertId: 9 }, []]
        }
        return [{ affectedRows: 1 }, []]
      },
    } as unknown as Pool
  }

  const base = (overrides: Partial<PostDeployPromptMarkers> = {}): PostDeployPromptMarkers => ({
    batchId: 'deploy-sub6',
    tasks: [],
    commits: [],
    testRuns: [],
    deployDiagnostics: { last_error: null, started_at: null, finished_at: null },
    ...overrides,
  })

  it('template sem o marcador recebe a seção de alvos ACRESCIDA antes do guard', async () => {
    const alvos = '### Alvos de banco efetivos\n- task-001: EXTERNO host.ext:3306/dbext'
    const resolved = await new PostDeployPromptResolver(fakePool(TEMPLATE_SEM_MARCADOR))
      .resolve('deploy-sub6', base({ alvos }))
    expect(resolved.text).toContain('EXTERNO host.ext:3306/dbext')
    // Ordem: seção vem antes do protocolo de conclusão (::DONE::).
    expect(resolved.text.indexOf('EXTERNO host.ext')).toBeLessThan(resolved.text.indexOf('::DONE::'))
    // Marcador cru não pode vazar.
    expect(resolved.text).not.toContain('**ALVOSBANCOPROJETO**')
  })

  it('template com o marcador substitui no lugar (sem duplicar/apêndice)', async () => {
    const alvos = '- task-001: EXTERNO host.ext:3306/dbext'
    const resolved = await new PostDeployPromptResolver(fakePool(TEMPLATE_COM_MARCADOR))
      .resolve('deploy-sub6', base({ alvos }))
    expect(resolved.text.match(/EXTERNO host\.ext:3306\/dbext/g)).toHaveLength(1)
    expect(resolved.text).not.toContain('**ALVOSBANCOPROJETO**')
  })

  it('sem alvos ⇒ comportamento idêntico ao legado (nenhum resquício de marcador)', async () => {
    const resolved = await new PostDeployPromptResolver(fakePool(TEMPLATE_SEM_MARCADOR))
      .resolve('deploy-sub6', base())
    expect(resolved.text).toContain('Batch: deploy-sub6')
    expect(resolved.text).not.toContain('EXTERNO')
  })
})
