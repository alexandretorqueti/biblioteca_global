// @vitest-environment node
/**
 * Tarefa cadastro-banco-projeto-canonical-1 (subtarefa 5) — migrations do
 * motor perdem o hardcode da convenção `projeto_<id>`.
 *
 * Causa que originou a tarefa (2026-12-22): o pipeline aplicou a migration
 * 0005_prestadores em `projeto_<id>` local por convenção, enquanto o CRUD real
 * consulta o banco externo cadastrado em `core.projetos.db_*` (bdportalemp,
 * projeto 6241) — a verificação pós-deploy deu CONSISTENTE mentiroso porque
 * conferiu o mesmo lugar errado. Este arquivo trava o novo comportamento:
 *
 *  - `classificarCadastroDbProjeto` espelha as regras da ProjectDbFactory
 *    (sem cadastro ⇒ convenção; completo ⇒ externo; parcial ⇒ incompleto);
 *  - `aplicarMigrationsProjetosAtivos` com projeto simulado EXTERNO:
 *    roteamento correto (nenhuma conexão em projeto_<id> quando há cadastro),
 *    skip classificado VISÍVEL e falha visível em cadastro parcial — nunca
 *    fallback silencioso;
 *  - guard estático: nenhum literal `projeto_${...}`/`projeto_6241` restante
 *    nos caminhos que podem ter cadastro externo (criterio de aceite).
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Connection } from 'mysql2/promise'
import {
  classificarCadastroDbProjeto,
  databasePorConvencao,
  CadastroDbProjetoNaoResolvidoError,
} from '../src/deploy/ProjectDbResolution.js'
import { aplicarMigrationsProjetosAtivos } from '../src/deploy/ApplyProjectMigrationsCli.js'

interface ProjetoFake {
  id: number
  slug: string
  db_host: string | null
  db_port: number | null
  db_database: string | null
  db_user: string | null
  db_password_criptografado: string | null
}

const semCadastro: ProjetoFake = {
  id: 100, slug: 'gerenciado',
  db_host: null, db_port: null, db_database: null, db_user: null, db_password_criptografado: null,
}
const externoCompleto: ProjetoFake = {
  id: 6241, slug: 'sistema-adm-global',
  db_host: 'dbaas.bdportalemp.example', db_port: 3306,
  db_database: 'bdportalemp', db_user: 'portal', db_password_criptografado: 'aWk=:dGFn:Y2lwaA==',
}
const cadastroParcial: ProjetoFake = {
  id: 102, slug: 'parcial',
  db_host: 'some.host', db_port: null, db_database: null, db_user: null, db_password_criptografado: null,
}
const semJournal: ProjetoFake = { ...semCadastro, id: 103, slug: 'sem-journal' }

function montarCore(projects: ProjetoFake[]) {
  const chamadas: string[] = []
  const core = {
    query: async (sql: string) => {
      chamadas.push(String(sql))
      if (String(sql).includes('GET_LOCK')) return [[{ acquired: 1 }], []]
      if (String(sql).includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
      if (String(sql).includes('FROM projetos')) return [projects, []]
      throw new Error(`SQL inesperado no core fake: ${sql}`)
    },
    end: async () => undefined,
  } as unknown as Connection
  return { core, chamadas }
}

function ambiente(pularSlugs: string[] = []) {
  const conexoes: Array<{ database?: string; host?: string; port?: number }> = []
  const logs: string[] = []
  const erros: string[] = []
  const aplicados: string[] = []
  return {
    conexoes,
    logs,
    erros,
    deps: {
      conectar: async (options: { database?: string; host?: string; port?: number }) => {
        conexoes.push({ database: options.database, host: options.host, port: options.port })
        let count = 0
        return {
          query: async () => { count += 1; return [[{ total: count }], []] },
          end: async () => undefined,
        } as unknown as Connection
      },
      aplicarMigrations: async (_connection: Connection, migrationsFolder: string) => {
        const slug = migrationsFolder.split('/').at(-2) ?? ''
        if (pularSlugs.includes(slug)) throw new Error(`não deveria aplicar: ${slug}`)
        aplicados.push(slug)
      },
      contarMigrations: async () => 1,
      existeArquivo: (caminho: string) => !caminho.includes('/sem-journal/'),
      log: (line: string) => logs.push(line),
      erro: (line: string) => erros.push(line),
    },
    aplicados,
  }
}

describe('classificarCadastroDbProjeto (espelho da ProjectDbFactory)', () => {
  it('sem nenhum campo db_* ⇒ convenção gerenciada permitida', () => {
    expect(classificarCadastroDbProjeto(semCadastro)).toEqual({ tipo: 'sem-cadastro' })
    expect(classificarCadastroDbProjeto(undefined)).toEqual({ tipo: 'sem-cadastro' })
    expect(classificarCadastroDbProjeto({
      ...semCadastro, db_host: '   ', db_port: null, // só whitespace não conta como cadastro
    })).toEqual({ tipo: 'sem-cadastro' })
  })

  it('cadastro completo ⇒ externo com as coordenadas do cadastro (nunca projeto_<id>)', () => {
    expect(classificarCadastroDbProjeto(externoCompleto)).toEqual({
      tipo: 'externo',
      host: 'dbaas.bdportalemp.example',
      port: 3306,
      database: 'bdportalemp',
      user: 'portal',
    })
  })

  it('cadastro parcial ⇒ incompleto listando os campos ausentes', () => {
    const alvo = classificarCadastroDbProjeto(cadastroParcial)
    expect(alvo.tipo).toBe('incompleto')
    if (alvo.tipo === 'incompleto') {
      expect(alvo.camposAusentes).toEqual(['dbPort', 'dbDatabase', 'dbUser', 'dbPasswordCriptografado'])
    }
  })

  it('databasePorConvencao é o único ponto que materializa projeto_<id>', () => {
    expect(databasePorConvencao(6241)).toBe('projeto_6241')
  })
})

describe('aplicarMigrationsProjetosAtivos (roteamento pelo cadastro canônico)', () => {
  it('gerenciado aplica em projeto_<id>; externo NÃO abre conexão (skip visível); parcial falha visível', async () => {
    const { core, chamadas } = montarCore([semCadastro, externoCompleto, cadastroParcial, semJournal])
    const ctx = ambiente()
    const resultado = await aplicarMigrationsProjetosAtivos(core, '/repo', ctx.deps)

    // (1) gerenciado: roteado pela convenção via ponto canônico
    expect(ctx.conexoes.map(c => c.database)).toEqual(['projeto_100'])
    expect(ctx.aplicados).toEqual(['gerenciado'])
    expect(resultado.aplicados).toEqual(['gerenciado'])

    // (2) externo: NENHUMA conexão (a convenção projeto_6241 está proibida com cadastro)
    expect(ctx.conexoes.some(c => c.database === 'projeto_6241')).toBe(false)
    expect(ctx.aplicados).not.toContain('sistema-adm-global')
    expect(resultado.skipsExternos).toEqual(['sistema-adm-global'])
    const skipVisivel = ctx.logs.some(l => l.includes('SKIP [banco-externo]') && l.includes('bdportalemp'))
    expect(skipVisivel).toBe(true)

    // (3) parcial: falha visível, sem conexão, sem fallback silencioso
    expect(ctx.conexoes.some(c => c.database === 'projeto_102')).toBe(false)
    expect(resultado.falhasCadastro).toEqual(['parcial'])
    expect(ctx.erros.some(l => l.includes('[cadastro-db-incompleto]') && l.includes('dbPort'))).toBe(true)

    // (4) comportamento legado: journal ausente continua sem conexão
    expect(resultado.semJournal).toEqual(['sem-journal'])

    // lock canônico mantido (contrato do deploy)
    expect(chamadas.some(c => c.includes("GET_LOCK('motor:project-migrations', 60)"))).toBe(true)
    expect(chamadas.some(c => c.includes("RELEASE_LOCK('motor:project-migrations')"))).toBe(true)
  })

  it('o SELECT do core passou a ler as colunas db_* do cadastro', async () => {
    const { core, chamadas } = montarCore([])
    const ctx = ambiente()
    await aplicarMigrationsProjetosAtivos(core, '/repo', ctx.deps)
    const select = chamadas.find(c => c.includes('FROM projetos')) ?? ''
    for (const coluna of ['db_host', 'db_port', 'db_database', 'db_user', 'db_password_criptografado']) {
      expect(select).toContain(coluna)
    }
  })
})

describe('guard contra hardcode (critério de aceite: nenhum projeto_${...}/6241 nos consumers)', () => {
  const raizRepo = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..')
  const alvo = (caminho: string) => readFile(resolve(raizRepo, caminho), 'utf8')

  it('ApplyProjectMigrationsCli e TestGateService não derivam projeto_<id> inline', async () => {
    const cli = await alvo('projects/gerenteagentes/motor-v3/src/deploy/ApplyProjectMigrationsCli.ts')
    const gate = await alvo('projects/gerenteagentes/motor-v3/src/testing/TestGateService.ts')
    expect(cli).not.toContain('`projeto_${')
    expect(gate).not.toContain('`projeto_${')
    // ambos consomem o ponto canônico do motor
    expect(cli).toContain('databasePorConvencao')
    expect(gate).toContain('databasePorConvencao')
  })

  it('apply-migration.js e import-production.ts perderam o hardcode projeto_6241', async () => {
    const apply = await alvo('projects/sistema-adm-global/apply-migration.js')
    const importProd = await alvo('projects/sistema-adm-global/scripts/import-production.ts')
    expect(apply).not.toContain('6241')
    expect(apply).not.toContain("const database = 'projeto_6241'")
    expect(importProd).not.toContain('6241')
    // apply-migration.js resolve pelo cadastro em core.projetos.db_* (regra canônica)
    expect(apply).toContain('db_password_criptografado')
    expect(apply).toContain('classificarCadastro')
  })

  it('a classe de erro do gate é exportada e tem códigos estáveis', () => {
    const erro = new CadastroDbProjetoNaoResolvidoError('DRYRUN_BANCO_EXTERNO', 'x')
    expect(erro.codigo).toBe('DRYRUN_BANCO_EXTERNO')
    expect(erro).toBeInstanceOf(Error)
  })
})
