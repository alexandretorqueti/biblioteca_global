/**
 * Vite — apps/web (Etapa 9).
 * O pacote @biblioteca-global/ui aponta para src/ em dev e dist/ no build;
 * aqui forçamos o alias para o src para consumir o TypeScript direto
 * (mesma postura dos demais workspaces). Consumo via workspace npm.
 */
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // Consumo direto do fonte da UI (evita depender de build prévio).
      "@biblioteca-global/ui": fileURLToPath(
        new URL("../../packages/ui/src/index.ts", import.meta.url),
      ),
      // Garante zod 4 único (raiz do monorepo).
      zod: fileURLToPath(new URL("../../node_modules/zod", import.meta.url)),
    },
    // Força resolução única das libs do monorepo a partir da raiz: se algum
    // workspace ganhar node_modules aninhado com cópia do pacote (npm hoisting
    // instável), `instanceof ApiClientError` continuaria válido entre chunks.
    dedupe: [
      "@biblioteca-global/api-client",
      "@biblioteca-global/shared",
      "@biblioteca-global/ui",
    ],
  },
  server: {
    // Proxy das chamadas /api para o NestJS local (baseUrl do cliente).
    proxy: {
      "/api": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        // task-p16-1266/2093: as libs @biblioteca-global/* (source via symlink
        // do workspace) entram num ÚNICO chunk compartilhado. Assim qualquer
        // chunk lazy de telas custom (registries via import.meta.glob) e o
        // entry passam a importar a mesma instância de módulo — duplicação
        // cross-chunk quebrava `instanceof ApiClientError` (erro «Verifique
        // sua internet» mesmo com 4xx/5xx do servidor) e o registry de telas
        // da UI. Custo de cache: nulo — hoje esses módulos já vivem todos no
        // chunk index, que muda junto com o app; o chunk extra só estabiliza
        // o hash quando só o código dos projetos muda. (Vite 8 = rolldown:
        // output.advancedChunks é o equivalente nativo de manualChunks.)
        advancedChunks: {
          groups: [
            {
              name: "biblioteca-global",
              test: /[\\/](?:packages|node_modules)[\\/](?:@biblioteca-global[\\/])?(?:api-client|shared|schema-tools|ui)[\\/]/,
            },
          ],
        },
      },
    },
  },
})
