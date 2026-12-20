// Config temporária p/ rodar UMA spec functional isoladamente (fora do include default).
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["projects/nicapetshop/__tests__/nicapetshop-validacoes-recusa.functional.spec.ts"],
    setupFiles: ["./test/setup.ts"],
    environment: "node",
  },
});
