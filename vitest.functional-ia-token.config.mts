// Config temporária p/ rodar a spec functional do token de IA isoladamente
// (mesmo padrão de vitest.functional-nicapetshop.config.mts; as specs
// *.functional.spec.ts são excluídas da suíte principal e rodam no ambiente
// de integração com MySQL no ar).
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "apps/api/src/modules/auth/__tests__/auth.ia-token.functional.spec.ts",
    ],
    setupFiles: ["./test/setup.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
