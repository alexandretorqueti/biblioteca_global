/**
 * Regressão do incidente gate 4415 / tarefa 1547 (2027-01-02):
 * `ambienteRemotePaths` usava caminhos FIXOS `/tmp/biblioteca-global-amb-<slug>-<action>.*`.
 * Os e2e que rodam o wrapper real (gf17-ambiente-teste-e2e / ambiente-teste-e2e)
 * isolavam repo/stubs/state em tmpRoot, MAS o status/pid/log do wrapper continuava
 * no /tmp compartilhado. Com 3 gates pre_deploy simultâneos (tarefas 1548/1547/1450,
 * 05:59:40Z), execuções concorrentes do MESMO e2e colidiam:
 *   - o `rm -f status pid` de um start apagava o status terminal do outro
 *     ('absent' → 'erro' no poll);
 *   - um `success` escrito por OUTRA execução confirmava 'ativo' antes do script
 *     próprio rodar o `compose up` stubado → listeners do teste ainda vazios
 *     (`expected [] to deeply equal ['3200','3201']`).
 * Correção: override `MOTOR_AMBIENTE_REMOTE_STATE_DIR` (default /tmp inalterado)
 * + os dois e2e apontam para o próprio tmpRoot. Este teste cobre o contrato do
 * override; a isolamento ponta-a-ponta vive nos próprios e2e (beforeAll).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { ambienteRemotePaths } from '../src/features/ambiente-teste-exec.js'

const ENV = 'MOTOR_AMBIENTE_REMOTE_STATE_DIR'
let anterior: string | undefined

afterEach(() => {
  if (anterior === undefined) delete process.env[ENV]
  else process.env[ENV] = anterior
})

describe('ambienteRemotePaths — isolamento do estado remoto (incidente 4415/1547)', () => {
  it('sem override: caminhos canônicos de produção em /tmp (inalterado)', () => {
    anterior = process.env[ENV]
    delete process.env[ENV]
    const p = ambienteRemotePaths('gf17-cadeia', 'up')
    expect(p.statusPath).toBe('/tmp/biblioteca-global-amb-gf17-cadeia-up.status')
    expect(p.logPath).toBe('/tmp/biblioteca-global-amb-gf17-cadeia-up.log')
    expect(p.pidPath).toBe('/tmp/biblioteca-global-amb-gf17-cadeia-up.pid')
    const d = ambienteRemotePaths('gf17-cadeia', 'down')
    expect(d.statusPath).toBe('/tmp/biblioteca-global-amb-gf17-cadeia-down.status')
  })

  it('com override: todos os caminhos sob o diretório isolado (execuções concorrentes não colidem)', () => {
    anterior = process.env[ENV]
    process.env[ENV] = '/tmp/gf17-e2e-7-iso-test'
    const p = ambienteRemotePaths('gf17-cadeia', 'up')
    expect(p.statusPath).toBe('/tmp/gf17-e2e-7-iso-test/biblioteca-global-amb-gf17-cadeia-up.status')
    expect(p.logPath).toBe('/tmp/gf17-e2e-7-iso-test/biblioteca-global-amb-gf17-cadeia-up.log')
    expect(p.pidPath).toBe('/tmp/gf17-e2e-7-iso-test/biblioteca-global-amb-gf17-cadeia-up.pid')
  })

  it('override com barra final é normalizado; override vazio cai no default', () => {
    anterior = process.env[ENV]
    process.env[ENV] = '/tmp/iso-dir/'
    expect(ambienteRemotePaths('x', 'up').statusPath).toBe('/tmp/iso-dir/biblioteca-global-amb-x-up.status')
    process.env[ENV] = ''
    expect(ambienteRemotePaths('x', 'up').statusPath).toBe('/tmp/biblioteca-global-amb-x-up.status')
  })

  it('slug inválido continua rejeitado mesmo com override', () => {
    anterior = process.env[ENV]
    process.env[ENV] = '/tmp/iso-dir'
    expect(() => ambienteRemotePaths('../escape', 'up')).toThrow(/slug de ambiente inválido/)
  })
})
