import { defineConfig } from "vitest/config"

/**
 * Testes unitários do monorepo.
 * biblioteca_old/ é referência da v1 — seus testes foram PORTADOS para
 * packages/ui na Etapa 8 (utils + componentes com jsdom).
 * e2e/ contém specs Playwright (rodados via playwright.config.ts do root),
 * que não pertencem ao vitest — excluídos daqui.
 * worktrees/ são cópias temporárias de execução do Motor e não fazem parte
 * da suíte do repositório; incluí-los duplica testes e mistura estados.
 * wt-deploy/ é cópia de worktree de deploy commitada — testes duplicados,
 * excluídos para não rodar (nem quebrar) a suíte em dobro (2026-08-31).
 */
export default defineConfig({
  test: {
    include: ["**/*.{test,spec}.{ts,tsx}"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "biblioteca_old/**",
      "**/e2e/**",
      "**/worktrees/**",
      "wt-*/**",
      // Worktrees do Motor v3 (.motor-v3-worktrees/<tarefa>/...) — o padrão
      // **/worktrees/** acima não os cobre; sem isto, rodar a suíte a partir
      // do checkout principal duplica cada teste por worktree existente
      // (incidente bloqueio 3469, 2026-11-18).
      "**/.motor-v3-worktrees/**",
      // Worktrees de tarefas podem existir dentro de projetos; são cópias de
      // outros repositórios e não fazem parte da suíte desta integração.
      "**/worktrees/**",
      // O Motor v3 mantém sua própria configuração Node e suíte de pacote.
      "**/motor-v3/**",
      // Integrações com MySQL real: executadas separadamente no ambiente de integração.
      "**/*.functional.spec.ts",
      "database/__tests__/seed-gerenteagentes.spec.ts",
    ],
    // Cleanup automático do @testing-library/react entre testes.
    globals: true,
    // O container roda NODE_ENV=production; o build production do React
    // não exporta `act` (exigido pelo @testing-library/react).
    env: { NODE_ENV: "test", TZ: "UTC" },
    // Environment jsdom para testes de componentes React.
    // Testes de backend (apps/api, database) declaram `// @vitest-environment node`
    // por arquivo: jsdom externaliza builtins Node e o Vitest 4.1.10 quebra com
    // "No such built-in module: node:" (ERR_UNKNOWN_BUILTIN_MODULE).
    environment: "jsdom",
    setupFiles: ["./test/setup.ts"],
    // Teto de workers por run (baseline task-p16-1256, 2026-12-10): o default
    // do Vitest 4 (`forks` = nº de CPUs → 48) fazia cada gate spawar 48 forks
    // simultâneos; com 2-3 runs do Motor na mesma máquina (baseline + post_dev
    // + pre_deploy rodando junto, todos com npm ci/build), o handshake do worker
    // estourava o START_TIMEOUT interno (60s, fixo) e derrubava ~18 arquivos
    // com "[vitest-pool]: Failed to start forks worker ... Timeout waiting for
    // worker to respond" + timeouts de import em carga. 12 por run mantém o
    // pico total (~4 runs) na mesma ordem do antigo single-run e tira o
    // starvation do boot sem reduzir o paralelismo efetivo abaixo da
    // capacidade útil da máquina.
    maxWorkers: 12,
    // Testes funcionais (etapa 3+) usam MySQL real + argon2.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
