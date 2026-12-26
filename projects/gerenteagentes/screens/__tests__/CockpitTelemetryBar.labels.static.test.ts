// @vitest-environment node
/**
 * Guarda estática da barra de telemetria (subtarefa 2387, task-p2-1360).
 *
 * Rótulos antigos com "(s)" e o texto "Tempo real conectado" saíram da barra:
 * a pluralização é natural em pt-BR (helper + Intl.NumberFormat) e o status de
 * conexão virou uma tag "Conectado" no canto direito. A guarda impede a volta
 * dos rótulos antigos sem passar pelos helpers.
 */
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

const SRC = path.join(path.dirname(fileURLToPath(new URL("../CockpitTelemetryBar.tsx", import.meta.url))), "CockpitTelemetryBar.tsx")

describe("CockpitTelemetryBar — rótulos pt-BR e status de conexão em tag", () => {
  const source = readFileSync(SRC, "utf8")

  it("não usa mais rótulos com sufixo '(s)'", () => {
    expect(source).not.toMatch(/bloqueio\(s\)/)
    expect(source).not.toMatch(/subtarefa\(s\)/)
    expect(source).not.toMatch(/elegível\(is\)/)
  })

  it("formata números com Intl.NumberFormat pt-BR e pluraliza por helper", () => {
    expect(source).toContain("new Intl.NumberFormat(\"pt-BR\")")
    expect(source).toContain("formatarNumero(")
    expect(source).toContain("pluralizarPtBr(")
  })

  it("exibe a tag 'Conectado' (sem o antigo 'Tempo real conectado')", () => {
    expect(source).toContain("\"Conectado\"")
    expect(source).not.toContain("Tempo real conectado")
    expect(source).toContain("telemetry-realtime-tag")
  })
})
