// @vitest-environment node
/**
 * Teste de regressão — defaults do Forjador (tarefa "fix-forjador-defaults-e-
 * alerta-global-1", subtarefa 1, 2026-12-09).
 *
 * O id de agente SEM hífens (`definicaopersonalidadeagentes`) apontava o
 * Forjador para um agente inexistente: qualquer ambiente que subia sem a
 * linha explícita no .env criava pasta-órfã no estado do console
 * (agents/definicaopersonalidadeagentes, de 18/11). O valor provado é
 * `definicao-personalidade-agentes` (forjador.bridge.spec.ts e console real).
 *
 * Trava:
 * 1. `EnvService.forjadorAgentId` devolve o default correto quando
 *    FORJADOR_AGENT_ID está ausente do ambiente; o ambiente vencendo o
 *    default mantém a regra RF-22 (seleção por configuração).
 * 2. Guard anti-typo nas fontes de config (docker-compose.yml,
 *    infra/docker/compose.biblioteca.yaml, .env.example) e no literal do
 *    próprio env.service.ts: o typo é proibido, e onde há default/valor de
 *    FORJADOR_AGENT_ID / VITRINE_PERSONALIDADE_AGENT_ID ele obrigatoriamente
 *    é o id com hífens.
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import type { ConfigService } from "@nestjs/config"

import { EnvService } from "./env.service"

const AGENTE_CORRETO = "definicao-personalidade-agentes"
const TYPO = "definicaopersonalidadeagentes"

/** ConfigService falso no mesmo padrão das specs irmãs: só `get` por chave. */
function novoEnvService(vars: Record<string, string> = {}): EnvService {
  const config = { get: (key: string) => vars[key] } as unknown as ConfigService
  return new EnvService(config)
}

/** Lê um arquivo do repositório a partir da raiz (cwd do vitest). */
const ler = (arquivo: string): string =>
  readFileSync(resolve(process.cwd(), arquivo), "utf8")

describe("EnvService — default de forjadorAgentId", () => {
  it("devolve o agente com hífens quando FORJADOR_AGENT_ID está ausente do ambiente", () => {
    expect(novoEnvService().forjadorAgentId).toBe(AGENTE_CORRETO)
  })

  it("o ambiente overrideia o default quando FORJADOR_AGENT_ID está presente (RF-22)", () => {
    expect(novoEnvService({ FORJADOR_AGENT_ID: "outro-agente" }).forjadorAgentId).toBe("outro-agente")
  })
})

describe("Guard anti-typo — fontes de config e literal do código", () => {
  it.each([
    "docker-compose.yml",
    "infra/docker/compose.biblioteca.yaml",
    ".env.example",
    "apps/api/src/config/env.service.ts",
  ])("%s não contém o typo sem hífens", (arquivo) => {
    expect(ler(arquivo)).not.toContain(TYPO)
  })

  it.each([
    "docker-compose.yml",
    "infra/docker/compose.biblioteca.yaml",
  ])("%s traz o agente correto nos defaults de FORJADOR_AGENT_ID e VITRINE_PERSONALIDADE_AGENT_ID", (arquivo) => {
    const conteudo = ler(arquivo)
    const forjador = conteudo.match(
      /^\s*FORJADOR_AGENT_ID:\s*\$\{FORJADOR_AGENT_ID:-([^}]*)\}/m,
    )
    const vitrine = conteudo.match(
      /^\s*VITRINE_PERSONALIDADE_AGENT_ID:\s*\$\{VITRINE_PERSONALIDADE_AGENT_ID:-([^}]*)\}/m,
    )
    expect(forjador?.[1]).toBe(AGENTE_CORRETO)
    expect(vitrine?.[1]).toBe(AGENTE_CORRETO)
  })

  it(".env.example traz o agente correto no valor de VITRINE_PERSONALIDADE_AGENT_ID", () => {
    const linha = ler(".env.example").match(/^VITRINE_PERSONALIDADE_AGENT_ID=(.*)$/m)
    expect(linha?.[1]).toBe(AGENTE_CORRETO)
  })
})

// ============================================================================
// Vesting do crédito de cupom (tarefa task-p16-1269/S3 — C5)
// ============================================================================

describe("EnvService.vitrineCupomVestingDias (VITRINE_CUPOM_VESTING_DIAS)", () => {
  it("ausente → default 30 dias", () => {
    expect(novoEnvService().vitrineCupomVestingDias).toBe(30)
  })

  it("valor válido → inteiro informado (RF-22: env vencendo o default)", () => {
    expect(novoEnvService({ VITRINE_CUPOM_VESTING_DIAS: "45" }).vitrineCupomVestingDias).toBe(45)
  })

  it("definida vazia → lança erro NOMEANDO a variável (vazio não é default)", () => {
    expect(() => novoEnvService({ VITRINE_CUPOM_VESTING_DIAS: "" }).vitrineCupomVestingDias).toThrow(
      /VITRINE_CUPOM_VESTING_DIAS/,
    )
  })

  it.each(["0", "-5", "3.5", "abc", "3651"])("valor inválido '%s' → lança erro nomeando a variável", (bruto) => {
    expect(() => novoEnvService({ VITRINE_CUPOM_VESTING_DIAS: bruto }).vitrineCupomVestingDias).toThrow(
      /VITRINE_CUPOM_VESTING_DIAS/,
    )
  })

  it("paridade de repasse: os 2 composes + .env.example trazem VITRINE_CUPOM_VESTING_DIAS com default 30", () => {
    const conteudo = ler("docker-compose.yml").match(
      /^\s*VITRINE_CUPOM_VESTING_DIAS:\s*\$\{VITRINE_CUPOM_VESTING_DIAS:-([^}]*)\}/m,
    )
    expect(conteudo?.[1]).toBe("30")
    const infra = ler("infra/docker/compose.biblioteca.yaml").match(
      /^\s*VITRINE_CUPOM_VESTING_DIAS:\s*\$\{VITRINE_CUPOM_VESTING_DIAS:-([^}]*)\}/m,
    )
    expect(infra?.[1]).toBe("30")
    const exemplo = ler(".env.example").match(/^VITRINE_CUPOM_VESTING_DIAS=(.*)$/m)
    expect(exemplo?.[1]).toBe("30")
  })
})
