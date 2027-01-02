// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

/** Mock do executor SSH antes de importar o módulo (padrão dos suites deploy-*). */
const sshCalls: string[] = []

let targetForTest = 'host-teste'

vi.mock('node:child_process', () => ({
  execFile: vi.fn((command: string, args: string[], _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
    if (!targetForTest) {
      // Espelha a barreira real de infra do deployer (sshTarget vazio ⇒ erro antes de qualquer execução).
      return callback(new Error('MOTOR_DEPLOY_SSH_TARGET não configurado'), { stdout: '', stderr: '' })
    }
    // O último argumento é o comando remoto montado pelo startCommand.
    const remote = String(args[args.length - 1] ?? '')
    sshCalls.push(remote)
    callback(null, { stdout: '4242\n', stderr: '' })
  }),
}))

import { RemoteBlueGreenDeployer, resolveStandaloneDeployScript } from '../src/deploy/RemoteBlueGreenDeployer.js'

const ROOT = '/home/app/repos/projeto-standalone'

describe('resolveStandaloneDeployScript — formas canônicas resolvem sob hostRepoRoot', () => {
  it("'deploy.sh' resolve para <hostRepoRoot>/deploy.sh", () => {
    expect(resolveStandaloneDeployScript('deploy.sh', ROOT)).toBe(`${ROOT}/deploy.sh`)
  })

  it("'./deploy.sh' resolve para <hostRepoRoot>/deploy.sh", () => {
    expect(resolveStandaloneDeployScript('./deploy.sh', ROOT)).toBe(`${ROOT}/deploy.sh`)
  })

  it("'scripts/deploy.sh' (subdir análogo) resolve sob hostRepoRoot", () => {
    expect(resolveStandaloneDeployScript('scripts/deploy.sh', ROOT)).toBe(`${ROOT}/scripts/deploy.sh`)
  })

  it('entrada vazia exige deploy_script', () => {
    expect(() => resolveStandaloneDeployScript('', ROOT)).toThrow(/exige deploy_script/)
    expect(() => resolveStandaloneDeployScript('   ', ROOT)).toThrow(/exige deploy_script/)
  })
})

describe('resolveStandaloneDeployScript — path traversal rejeitado', () => {
  it("'../evil.sh' lança erro de path traversal", () => {
    expect(() => resolveStandaloneDeployScript('../evil.sh', ROOT))
      .toThrow(/path traversal/i)
  })

  it("'/etc/passwd' (absoluto fora do repo) lança erro de escape", () => {
    expect(() => resolveStandaloneDeployScript('/etc/passwd', ROOT))
      .toThrow()
  })

  it("'a/../b.sh' com segmento '..' em posição interna lança erro", () => {
    // O validador proíbe o segmento '..' em QUALQUER parte da entrada, mesmo quando a normalização voltaria para dentro.
    expect(() => resolveStandaloneDeployScript('a/../b.sh', ROOT))
      .toThrow(/path traversal|não é permitido|escapa/i)
  })
})

describe('RemoteBlueGreenDeployer.startScript — usa o resolvedor antes de disparar', () => {
  const baseInput = { batchId: 'batch-ss-1', hostRepoRoot: ROOT } as const

  it("com deploy_script='deploy.sh', dispara `bash <caminho-absoluto>` sob hostRepoRoot (sem depender do PATH)", async () => {
    sshCalls.length = 0
    const deployer = new RemoteBlueGreenDeployer('host-teste')
    await deployer.startScript({ ...baseInput, deployScript: 'deploy.sh' })

    expect(sshCalls).toHaveLength(1)
    const remote = sshCalls[0]!
    // Caminho absoluto RESOLVIDO presente no comando remoto (o resolvedor rodou antes do disparo).
    expect(remote).toContain(`${ROOT}/deploy.sh`)
    // Invocado diretamente via `bash '<caminho-absoluto>'` — o caminho vem ABSOLUTO,
    // não depende de '.' estar no PATH do shell (incidente Painel projeto_id=19).
    expect(remote).toContain(`'"'"'${ROOT}/deploy.sh'"'"'`) // quoting POSIX da quote() aplicada ao absoluto
    // O wrapper destacado externo usa sempre nohup; a barreira real é NENHUM `cd`
    // intermediário e nenhum segundo invocation do script via caminho relativo.
    expect(remote).not.toMatch(/\bcd '\S*'/)
  })

  it('com deploy_script=./scripts/deploy.sh o caminho resolvido é usado no disparo', async () => {
    sshCalls.length = 0
    const deployer = new RemoteBlueGreenDeployer('host-teste')
    await deployer.startScript({ ...baseInput, batchId: 'batch-ss-2', deployScript: './scripts/deploy.sh' })

    expect(sshCalls).toHaveLength(1)
    expect(sshCalls[0]).toContain(`${ROOT}/scripts/deploy.sh`)
  })

  it('sem deploy_script lança erro ANTES de qualquer chamada SSH', async () => {
    sshCalls.length = 0
    const deployer = new RemoteBlueGreenDeployer('host-teste')

    await expect(deployer.startScript({ ...baseInput })).rejects.toThrow(/exige deploy_script/)
    expect(sshCalls).toHaveLength(0) // resolvedor validado antes do disparo — nada vaza para o SSH.
  })

  it("com '../evil.sh' lança path traversal e NENHUM comando remoto é executado", async () => {
    sshCalls.length = 0
    const deployer = new RemoteBlueGreenDeployer('host-teste')

    await expect(deployer.startScript({ ...baseInput, deployScript: '../evil.sh' }))
      .rejects.toThrow(/path traversal/i)
    expect(sshCalls).toHaveLength(0)
  })

  it("com '/etc/passwd' lança erro de escape sem executar nada no host", async () => {
    sshCalls.length = 0
    const deployer = new RemoteBlueGreenDeployer('host-teste')

    await expect(deployer.startScript({ ...baseInput, batchId: 'batch-ss-3', deployScript: '/etc/passwd' }))
      .rejects.toThrow()
    expect(sshCalls).toHaveLength(0)
  })

  it('sem MOTOR_DEPLOY_SSH_TARGET configurado falha explicitamente (nunca dispara às cegas)', async () => {
    sshCalls.length = 0
    targetForTest = ''
    try {
      const deployer = new RemoteBlueGreenDeployer('')
      await expect(deployer.startScript({ ...baseInput, deployScript: 'deploy.sh' }))
        .rejects.toThrow(/não configurado|SSH/i)
      expect(sshCalls).toHaveLength(0) // nada executado remotamente sem alvo SSH.
    } finally {
      targetForTest = 'host-teste'
    }
  })
})
