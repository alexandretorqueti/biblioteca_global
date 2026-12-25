import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globals: false,
    // Conteúdo do bloqueio 5325 (2026-12-16): gates paralelos saturam o pool de
    // 36 databases `motor_v3_scratch<1 char>`; createScratchDatabase agora ESPERA
    // slot livre (orçamento default 20s) em vez de falhar — o hook precisa
    // sobreviver a essa espera (default do vitest são 10s).
    //
    // 60s → 300s (baseline cockpit-v2-migracao-1, 2026-12-24): após o reboot do
    // host (queda de energia 22/12), o disco que serve o MySQL entrou em
    // contenção de I/O medida: cada CREATE TABLE do applyScratchSchema custa
    // ~1,0–1,5s no servidor (RTT ~1ms; é flush, não rede) e DROP DATABASE de uma
    // scratch ~6s. Um beforeAll isolado já leva ~25–40s; com até 16 forks
    // aplicando DDL simultâneo, os hooks finais estouravam 60s em cascata
    // (19 arquivos "Hook timed out" + vazamento de scratches que perpetuava a
    // falha na tentativa seguinte). Com a posse por named lock no helper e os
    // tetos explícitos elevados, ainda restam caudas de hook >180s quando gates
    // irmãos disputam o mesmo MySQL (varredura de 36 nomes + reclaim a ~1s por
    // statement); 300s absorve a serialização do disco sem mascarar falha real:
    // o hook continua falhando alto se o MySQL estiver de fato indisponível
    // (sem skip).
    hookTimeout: 300_000,
    // CPU/I/O sob contention de gates/deploys estoura o timeout default de 5s em
    // testes com MySQL real (bloqueios 5318/5320; 90s na suíte mysql sob I/O
    // degradado pós-reboot — baseline cockpit-v2-migracao-1, 2026-12-24) —
    // folga honesta, sem skip.
    testTimeout: 90_000,
    // Teto de workers por run: limita a demanda máxima por scratch (25 arquivos
    // mysql × 48 cores podia consumir o pool inteiro) e a saturação de CPU que
    // causou timeouts no bloqueio 5318. (Vitest 4: maxWorkers substitui o antigo
    // poolOptions.forks.maxForks.)
    pool: 'forks',
    maxWorkers: 16,
  },
})
