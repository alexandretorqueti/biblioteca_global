import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globals: false,
    // Conteúdo do bloqueio 5325 (2026-12-16): gates paralelos saturam o pool de
    // 36 databases `motor_v3_scratch<1 char>`; createScratchDatabase agora ESPERA
    // slot livre (orçamento default 20s) em vez de falhar — o hook precisa
    // sobreviver a essa espera (default do vitest são 10s).
    hookTimeout: 60_000,
    // CPU sob contention de gates/deploys estoura o timeout default de 5s em
    // testes com MySQL real (bloqueios 5318/5320) — folga honesta, sem skip.
    testTimeout: 30_000,
    // Teto de workers por run: limita a demanda máxima por scratch (25 arquivos
    // mysql × 48 cores podia consumir o pool inteiro) e a saturação de CPU que
    // causou timeouts no bloqueio 5318. (Vitest 4: maxWorkers substitui o antigo
    // poolOptions.forks.maxForks.)
    pool: 'forks',
    maxWorkers: 16,
  },
})
