// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parsePostDeployVerdict } from '../src/monitor/index.js'

// Veredito real da sessão c85689f7 (verificação 512 / tarefa 1315, 17/12/2026) —
// copiado literalmente de memory/2026-12-17-veredito-512-sessao-c85689f7.md do
// gerente. É a evidência da classe de formato que o parser precisou tolerar
// (rótulos em negrito + sufixo entre parênteses no `### Tarefa:`).
const VEREDITO_REAL_C85689F7 = readFileSync(
  new URL('./fixtures/veredito-c85689f7.md', import.meta.url),
  'utf8',
)

const RESPOSTA_CONSISTENTE = `
VEREDITO: CONSISTENTE

Todas as tarefas do batch foram implementadas corretamente e funcionam em produção.
Os testes são coerentes com os critérios de aceite.
`

const RESPOSTA_INCONGRUENTE = `
VEREDITO: INCONGRUENTE

## Findings

### Tarefa: task-123
- Descrição: Endpoint /api/users não retorna o campo email conforme especificado
- Evidência: GET /api/users/1 retorna {"id":1,"name":"Test"} sem campo email. Logs mostram query SQL sem JOIN com tabela emails.
- Severidade: high

### Tarefa: task-456
- Descrição: Testes não validam o critério de aceite principal
- Evidência: Testes em src/__tests__/user.test.ts verificam apenas campos básicos, não validam filtro por data conforme critério "usuários criados nos últimos 7 dias"
- Severidade: medium
`

const RESPOSTA_INCONCLUSIVO = `
Não consegui verificar os endpoints em produção. O serviço parece estar fora do ar.
`

describe('parsePostDeployVerdict', () => {
  it('extrai CONSISTENTE sem findings', () => {
    const verdict = parsePostDeployVerdict(RESPOSTA_CONSISTENTE)

    expect(verdict.parseable).toBe(true)
    expect(verdict.status).toBe('CONSISTENTE')
    expect(verdict.findings).toHaveLength(0)
    expect(verdict.raw).toBe(RESPOSTA_CONSISTENTE)
  })

  it('extrai INCONGRUENTE com findings estruturados', () => {
    const verdict = parsePostDeployVerdict(RESPOSTA_INCONGRUENTE)

    expect(verdict.parseable).toBe(true)
    expect(verdict.status).toBe('INCONGRUENTE')
    expect(verdict.findings).toHaveLength(2)

    const finding1 = verdict.findings[0]
    expect(finding1?.taskId).toBe('task-123')
    expect(finding1?.description).toContain('Endpoint /api/users não retorna o campo email')
    expect(finding1?.evidence).toContain('GET /api/users/1')
    expect(finding1?.severity).toBe('high')

    const finding2 = verdict.findings[1]
    expect(finding2?.taskId).toBe('task-456')
    expect(finding2?.severity).toBe('medium')
  })

  it('aceita resposta sem VEREDITO como INCONCLUSIVO', () => {
    const verdict = parsePostDeployVerdict(RESPOSTA_INCONCLUSIVO)

    expect(verdict.parseable).toBe(false)
    expect(verdict.status).toBe('INCONCLUSIVO')
    expect(verdict.findings).toHaveLength(0)
  })

  it('aceita veredito em qualquer caixa', () => {
    expect(parsePostDeployVerdict('veredito: consistente').status).toBe('CONSISTENTE')
    expect(parsePostDeployVerdict('Veredito: Incongruente').status).toBe('INCONGRUENTE')
    expect(parsePostDeployVerdict('VEREDITO: INCONCLUSIVO').status).toBe('INCONCLUSIVO')
  })

  it('aceita resposta envolta em cerca de código', () => {
    const verdict = parsePostDeployVerdict(`
\`\`\`
VEREDITO: CONSISTENTE
Tudo certo.
\`\`\`
`)

    expect(verdict.status).toBe('CONSISTENTE')
    expect(verdict.parseable).toBe(true)
  })

  it('extrai severidade high/medium/low corretamente', () => {
    const response = `
VEREDITO: INCONGRUENTE

## Findings

### Tarefa: task-1
- Descrição: Problema 1
- Evidência: Evidência 1
- Severidade: high

### Tarefa: task-2
- Descrição: Problema 2
- Evidência: Evidência 2
- Severidade: low

### Tarefa: task-3
- Descrição: Problema 3
- Evidência: Evidência 3
- Severidade: medium
`
    const verdict = parsePostDeployVerdict(response)

    expect(verdict.findings[0]?.severity).toBe('high')
    expect(verdict.findings[1]?.severity).toBe('low')
    expect(verdict.findings[2]?.severity).toBe('medium')
  })

  it('severidade ausente ou inválida vira medium (default)', () => {
    const response = `
VEREDITO: INCONGRUENTE

## Findings

### Tarefa: task-1
- Descrição: Problema sem severidade
- Evidência: Evidência
`
    const verdict = parsePostDeployVerdict(response)

    expect(verdict.findings[0]?.severity).toBe('medium')
  })

  it('ignora findings sem descrição nem evidência', () => {
    const response = `
VEREDITO: INCONGRUENTE

## Findings

### Tarefa: task-1

### Tarefa: task-2
- Descrição: Problema real
- Evidência: Evidência real
- Severidade: high
`
    const verdict = parsePostDeployVerdict(response)

    // Apenas task-2 deve ser incluído (task-1 não tem conteúdo)
    expect(verdict.findings).toHaveLength(1)
    expect(verdict.findings[0]?.taskId).toBe('task-2')
  })

  it('tolera texto extra antes e depois do veredito', () => {
    const response = `
Análise concluída após verificar endpoints e logs.

VEREDITO: CONSISTENTE

Todos os critérios foram atendidos.

Fim da análise.
`
    const verdict = parsePostDeployVerdict(response)

    expect(verdict.status).toBe('CONSISTENTE')
    expect(verdict.parseable).toBe(true)
  })
})

describe('parsePostDeployVerdict — hardening 2026-12-17 (bold + sufixo de taskId)', () => {
  it('parseia o veredito real da sessão c85689f7: INCONGRUENTE, 2 findings, taskId limpo', () => {
    const verdict = parsePostDeployVerdict(VEREDITO_REAL_C85689F7)

    expect(verdict.parseable).toBe(true)
    expect(verdict.status).toBe('INCONGRUENTE')
    expect(verdict.findings).toHaveLength(2)

    // `### Tarefa: task-p18-1315 (subtarefa 2260 — ...)` → apenas o token inicial
    expect(verdict.findings[0]?.taskId).toBe('task-p18-1315')
    expect(verdict.findings[1]?.taskId).toBe('task-p18-1315')

    expect(verdict.findings[0]?.severity).toBe('high')
    expect(verdict.findings[0]?.description).toContain('auto-preenchimento de endereço')
    expect(verdict.findings[0]?.evidence).toContain('Reprodução empírica')
    // Evidência multilinha (lista numerada) termina no próximo campo `- Severidade`
    expect(verdict.findings[0]?.evidence).toContain('costura de injeção')
    expect(verdict.findings[0]?.evidence).not.toContain('Severidade')

    expect(verdict.findings[1]?.severity).toBe('low')
    expect(verdict.findings[1]?.description).toContain('CEP inexistente')
    expect(verdict.findings[1]?.evidence).toContain('viacep.com.br/ws/99999999')
    // O bloco `**Resumo:**`/`::DONE::` posterior não vaza para os campos
    expect(verdict.findings[1]?.evidence).not.toContain('::DONE::')
    // Negrito inline dentro dos valores permanece preservado
    expect(verdict.findings[0]?.description).toContain('**nunca funciona no produto implantado**')
  })

  it('aceita rótulos em negrito com dois asteriscos e com um asterisco', () => {
    const duasEstrelas = `
VEREDITO: INCONGRUENTE

### Tarefa: task-9
- **Descrição:** Problema em negrito
- **Evidência:** Evidência em negrito
- **Severidade:** low
`
    const v1 = parsePostDeployVerdict(duasEstrelas)
    expect(v1.findings).toHaveLength(1)
    expect(v1.findings[0]?.taskId).toBe('task-9')
    expect(v1.findings[0]?.description).toBe('Problema em negrito')
    expect(v1.findings[0]?.evidence).toBe('Evidência em negrito')
    expect(v1.findings[0]?.severity).toBe('low')

    const umaEstrela = `
VEREDITO: INCONGRUENTE

### Tarefa: task-10
- *Descrição:* Problema itálico
- *Evidência:* Evidência itálica
- *Severidade:* medium
`
    const v2 = parsePostDeployVerdict(umaEstrela)
    expect(v2.findings[0]?.description).toBe('Problema itálico')
    expect(v2.findings[0]?.severity).toBe('medium')
  })

  it('aceita dois-pontos fora do negrito (`- **Descrição**:`)', () => {
    const response = `
VEREDITO: INCONGRUENTE

### Tarefa: task-11
- **Descrição**: Colon fora do bold
- **Evidência**: Idem
- **Severidade**: high
`
    const verdict = parsePostDeployVerdict(response)
    expect(verdict.findings[0]?.description).toBe('Colon fora do bold')
    expect(verdict.findings[0]?.evidence).toBe('Idem')
    expect(verdict.findings[0]?.severity).toBe('high')
  })

  it('descarta sufixo entre parênteses do taskId mantendo id sem sufixo intacto', () => {
    const response = `
VEREDITO: INCONGRUENTE

### Tarefa: task-p18-1315 (subtarefa 2258 — contrato divergente)
- Descrição: Problema
- Evidência: Evidência
- Severidade: medium

### Tarefa: task-123
- Descrição: Sem sufixo
- Evidência: Idem
- Severidade: low
`
    const verdict = parsePostDeployVerdict(response)
    expect(verdict.findings[0]?.taskId).toBe('task-p18-1315')
    expect(verdict.findings[1]?.taskId).toBe('task-123')
  })

  it('formato plano antigo (seed 0083/0137) continua parseando idêntico', () => {
    const verdict = parsePostDeployVerdict(RESPOSTA_INCONGRUENTE)

    expect(verdict.parseable).toBe(true)
    expect(verdict.status).toBe('INCONGRUENTE')
    expect(verdict.findings).toHaveLength(2)
    expect(verdict.findings[0]?.taskId).toBe('task-123')
    expect(verdict.findings[0]?.description).toBe('Endpoint /api/users não retorna o campo email conforme especificado')
    expect(verdict.findings[0]?.evidence).toBe('GET /api/users/1 retorna {"id":1,"name":"Test"} sem campo email. Logs mostram query SQL sem JOIN com tabela emails.')
    expect(verdict.findings[0]?.severity).toBe('high')
    expect(verdict.findings[1]?.taskId).toBe('task-456')
    expect(verdict.findings[1]?.severity).toBe('medium')
  })
})
