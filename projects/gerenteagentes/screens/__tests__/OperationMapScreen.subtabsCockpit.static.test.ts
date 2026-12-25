// @vitest-environment node
/**
 * Camada 2c (cockpit-v2-migracao-1, subtarefa 4) — guarda estática da rota real.
 *
 * "Proibido inventar fonte de dados estática": enquanto existia, a maquete
 * (rota mapa-agentes-2, removida na subtarefa 7 do fechamento) usava
 * operation-map-v2-data.ts como fonte mock e servia apenas como referência
 * visual para as sub-abas. A guarda continua valendo para qualquer regressão:
 * nenhum componente da rota real do Mapa de agentes pode importar um módulo de
 * dados mock/estático, nem pode haver dado mock persistente no caminho
 * renderizado. Ambiente node: leitura de fonte com `node:fs` (o jsdom deste
 * setup não resolve builtins node:*, ver vitest.config.ts).
 */
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

const SCREENS_DIR = path.dirname(fileURLToPath(new URL("../OperationMapScreen.tsx", import.meta.url)))

function readScreenFile(name: string): string {
  return readFileSync(path.join(SCREENS_DIR, name), "utf8")
}

describe("Camada 2c — rota real sem dados da maquete", () => {
  it.each([
    "OperationMapScreen.tsx",
    "OperationMapCanvas.tsx",
    "TaskFlowMap.tsx",
    "OperationalFeedPanel.tsx",
    "operational-feed-adapter.ts",
  ])("%s não importa operation-map-v2-data", (file) => {
    // Guarda de import: apenas referências de módulo contam (comentários podem
    // citar a maquete como documentação).
    expect(readScreenFile(file)).not.toMatch(/from\s+["'][^"']*operation-map-v2-data/)
  })

  it("as sub-abas 2c consomem apenas os canais reais já usados pelo V1", () => {
    const source = readScreenFile("OperationMapScreen.tsx")
    // Chat: GET/POST tarefas/:id/chat (delivery state incluído no payload real).
    expect(source).toContain("`/gerenteagentes/tarefas/${id}/chat`")
    expect(source).toContain("`/gerenteagentes/tarefas/${id}/chat`, { body: { texto: text, modo }, auth: \"access\" }")
    // Logs: tarefas/:id/operacoes-motor — histórico: events do motor-detail.
    expect(source).toMatch(/\/operacoes-motor/)
    expect(source).toMatch(/motor-detail/)
    // Sessões (transcrições) seguem com paginação por cursor do V1.
    expect(source).toMatch(/query:\s*\{\s*sessionKey:[^}]*cursor/)
  })
})
