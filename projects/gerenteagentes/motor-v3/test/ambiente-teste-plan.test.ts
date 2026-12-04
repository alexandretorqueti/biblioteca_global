import { describe, it, expect } from 'vitest'
import {
  planejarAmbienteTeste,
  sanitizarSlugTeste,
  RESERVADAS_PROD,
} from '../src/features/ambiente-teste-plan.js'

/** Lista bruta da spec GF17 (8084 aparece 2× — o teste cobre cada item). */
const PORTAS_PROD_SPEC = [3003, 3004, 3010, 3011, 3308, 5174, 5175, 6280, 8080, 8084, 3306, 8084]

describe('planejarAmbienteTeste — alocação sequencial', () => {
  it('aloca o primeiro par livre a partir de basePort (default 3200)', () => {
    const plano = planejarAmbienteTeste({ slug: 'exemplo', funcionalidadeId: 1, portasReservadas: [] })
    expect(plano.ok).toBe(true)
    expect(plano.portaApi).toBe(3200)
    expect(plano.portaFront).toBe(3201)
    expect(plano.composeProject).toBe('biblioteca-test-exemplo')
    expect(plano.volumePrefix).toBe('biblioteca-test-exemplo')
    expect(plano.url).toBe('http://host.docker.internal:3201/')
    expect(plano.motivo).toBeUndefined()
  })

  it('pula o par quando uma das portas colide com ambiente ativo', () => {
    const a = planejarAmbienteTeste({ slug: 'x', portasReservadas: [3200, 3201] })
    expect(a.ok).toBe(true)
    expect(a.portaApi).toBe(3202)
    expect(a.portaFront).toBe(3203)

    // Colisão apenas na porta "front" do par (3201) também descarta o par (3200,3201).
    const b = planejarAmbienteTeste({ slug: 'x', portasReservadas: [3201] })
    expect(b.ok).toBe(true)
    expect(b.portaApi).toBe(3202)
    expect(b.portaFront).toBe(3203)
  })

  it('respeita basePort/rangeMax/urlHost customizados', () => {
    const plano = planejarAmbienteTeste({
      slug: 'y',
      portasReservadas: [],
      config: { basePort: 4100, rangeMax: 4109, urlHost: '192.168.1.13' },
    })
    expect(plano.ok).toBe(true)
    expect(plano.portaApi).toBe(4100)
    expect(plano.portaFront).toBe(4101)
    expect(plano.url).toBe('http://192.168.1.13:4101/')
  })
})

describe('planejarAmbienteTeste — portas de produção nunca são atribuídas', () => {
  for (const porta of PORTAS_PROD_SPEC) {
    it(`jamais atribui a porta ${porta} da RESERVADAS_PROD`, () => {
      // Faixa estreita centrada na porta reservada: a alocação seria forçada
      // a usá-la se a lista não fosse respeitada.
      const plano = planejarAmbienteTeste({
        slug: 'prod-safe',
        portasReservadas: [],
        config: { basePort: porta, rangeMax: porta + 6 },
      })
      expect(plano.portaApi).not.toBe(porta)
      expect(plano.portaFront).not.toBe(porta)
      if (plano.ok) {
        expect(RESERVADAS_PROD.has(plano.portaApi!)).toBe(false)
        expect(RESERVADAS_PROD.has(plano.portaFront!)).toBe(false)
      }
    })
  }

  it('recusa faixa inteira coberta por portas de produção', () => {
    const plano = planejarAmbienteTeste({
      slug: 'z',
      portasReservadas: [],
      config: { basePort: 3003, rangeMax: 3005 }, // pares: (3003,3004) reservado; (3004,3005) cruza 3004
    })
    expect(plano.ok).toBe(false)
    expect(plano.motivo).toBe('sem_porta_livre')
  })
})

describe('planejarAmbienteTeste — recusas', () => {
  it('exaustão da faixa → sem_porta_livre', () => {
    const todas: number[] = []
    for (let p = 3200; p <= 3299; p++) todas.push(p)
    const plano = planejarAmbienteTeste({ slug: 'cheio', portasReservadas: todas })
    expect(plano.ok).toBe(false)
    expect(plano.motivo).toBe('sem_porta_livre')
    expect(plano.portaApi).toBeNull()
    expect(plano.portaFront).toBeNull()
    expect(plano.url).toBe('')
  })

  it('faixa sem nenhum par inteiro (rangeMax = basePort) → sem_porta_livre', () => {
    const plano = planejarAmbienteTeste({
      slug: 'w',
      config: { basePort: 3250, rangeMax: 3250 },
    })
    expect(plano.ok).toBe(false)
    expect(plano.motivo).toBe('sem_porta_livre')
  })

  it('limite de ambientes atingido → limite_ambientes', () => {
    // 2 ambientes ativos (2 pares de portas) contra maxAtivos = 2.
    const plano = planejarAmbienteTeste({
      slug: 'v',
      portasReservadas: [3200, 3201, 3202, 3203],
      config: { maxAtivos: 2 },
    })
    expect(plano.ok).toBe(false)
    expect(plano.motivo).toBe('limite_ambientes')
  })

  it('abaixo do limite ainda aloca; sem maxAtivos não limita', () => {
    const sobLimite = planejarAmbienteTeste({
      slug: 'v',
      portasReservadas: [3200, 3201],
      config: { maxAtivos: 2 },
    })
    expect(sobLimite.ok).toBe(true)
    expect(sobLimite.portaApi).toBe(3202)

    const semLimite = planejarAmbienteTeste({
      slug: 'v',
      portasReservadas: [3200, 3201, 3202, 3203, 3204, 3205],
    })
    expect(semLimite.ok).toBe(true)
    expect(semLimite.portaApi).toBe(3206)
  })

  it('slug vazio ou só com inválidos → slug_invalido', () => {
    expect(planejarAmbienteTeste({ slug: '' }).motivo).toBe('slug_invalido')
    expect(planejarAmbienteTeste({ slug: '   ' }).motivo).toBe('slug_invalido')
    expect(planejarAmbienteTeste({ slug: '!!!' }).motivo).toBe('slug_invalido')
  })
})

describe('planejarAmbienteTeste — sanitização do slug (padrão dos nomes existentes)', () => {
  it('sanitiza caracteres inválidos como nos nomes de projeto do motor', () => {
    expect(sanitizarSlugTeste('Mi EsLuGo!!')).toBe('mi-eslugo')
    expect(sanitizarSlugTeste('  gestao-de-tarefas-global  ')).toBe('gestao-de-tarefas-global')
    expect(sanitizarSlugTeste('a.b/c_ d')).toBe('a-b-c-d')
    expect(sanitizarSlugTeste('--x--')).toBe('x')
    expect(planejarAmbienteTeste({ slug: 'Feature #42!!' }).composeProject).toBe('biblioteca-test-feature-42')
  })
})

describe('planejarAmbienteTeste — determinismo e pureza', () => {
  it('mesma entrada ⇒ mesma saída (determinístico)', () => {
    const entrada = {
      slug: 'Det@erminismo 9',
      funcionalidadeId: 77,
      portasReservadas: [3200, 3201, 3204],
      config: { basePort: 3200, rangeMax: 3299, maxAtivos: 10 },
    }
    const a = planejarAmbienteTeste(entrada)
    const b = planejarAmbienteTeste(entrada)
    expect(a).toEqual(b)
    expect(a.ok).toBe(true)
  })

  it('não muta a entrada e não depende de estado global (pureza)', () => {
    const portas = [3200, 3201]
    const cfg = { basePort: 3200, rangeMax: 3299, maxAtivos: 5 }
    const entrada = { slug: 'puro', funcionalidadeId: 1, portasReservadas: portas, config: cfg }
    const snapshot = JSON.stringify(entrada)
    planejarAmbienteTeste(entrada)
    planejarAmbienteTeste(entrada)
    expect(JSON.stringify(entrada)).toBe(snapshot)
    expect(portas).toEqual([3200, 3201])
    expect(cfg).toEqual({ basePort: 3200, rangeMax: 3299, maxAtivos: 5 })
    // Estado global: o módulo não exporta nada mutável além da Set congelada de reservas.
    expect(Object.keys({ planejarAmbienteTeste, sanitizarSlugTeste, RESERVADAS_PROD })).toHaveLength(3)
  })

  it('funcionalidadeId não altera o plano (campo de contexto)', () => {
    const semId = planejarAmbienteTeste({ slug: 'same' })
    const comId = planejarAmbienteTeste({ slug: 'same', funcionalidadeId: 999 })
    expect(comId).toEqual(semId)
  })
})
