// @vitest-environment node
/**
 * Smoke test do grafo de dependências do AppModule.
 *
 * Captura em tempo de teste erros de DI do Nest (ex.: guard que injeta um
 * provider não visível no módulo do controller) — classe de defeito que só
 * aparecia no boot do container e derrubava o deploy blue-green.
 *
 * Incidente motivador (2026-11-18, bloqueios 3494/3495): PainelTenantModule
 * (isas-mt-10, subtarefa 2) usava JwtAuthGuard sem importar AuthModule;
 * JwtService ficava invisível no contexto do módulo e a API crash-loopava.
 */
import { describe, expect, it } from "vitest"
import { Test } from "@nestjs/testing"
import { AppModule } from "../app.module"

// Envs que só existem no compose (PSP_*): defaults para o spec rodar em
// qualquer worktree/gate, sem depender do ambiente de deploy.
process.env.PSP_PROVIDER ??= "mercadopago"
process.env.PSP_API_URL ??= "https://api.mercadopago.com"
process.env.PSP_TIMEOUT_MS ??= "10000"
// JWT_SECRET idem: o AuthModule exige o segredo no compile; valor fictício
// só para o teste (nunca usado para assinar token real).
process.env.JWT_SECRET ??= "jwt-secret-ficticio-de-teste"
// MYSQL_* idem: o DatabaseModule cria o pool no compile (conexão é lazy —
// nenhum banco real é tocado por este smoke test).
process.env.MYSQL_HOST ??= "127.0.0.1"
process.env.MYSQL_PORT ??= "3306"
process.env.MYSQL_USER ??= "usuario-ficticio-de-teste"
process.env.MYSQL_PASSWORD ??= "senha-ficticia-de-teste"
process.env.MYSQL_DATABASE ??= "banco-ficticio-de-teste"

describe("AppModule — grafo de dependências", () => {
  it("compila sem dependências irrestáveis", async () => {
    const ref = await Test.createTestingModule({ imports: [AppModule] }).compile()
    await ref.close()
    expect(ref).toBeTruthy()
  }, 60_000)
})
