/**
 * Guarda anti-drift do contrato `briefs.modeloOverrides` (macro #11,
 * subtarefa 6 — FR-01.2).
 *
 * A BriefsScreen grava `modeloOverrides.<etapa> = { providerId, modelo?,
 * prompt? }`. Este arquivo LÊ OS FONTES REAIS dos pipelines e confirma que as
 * chaves/campos que a tela grava continuam sendo os que o backend consome —
 * se alguém mudar o contrato no backend (ou a tela divergir), este teste quebra
 * junto com a tela cobrindo o shape nas interações ponta a ponta.
 *
 * Ambiente node: jsdom externaliza builtins do Node (vitest.config.ts), então
 * a leitura de arquivos não pode viver no teste de tela.
 */
// @vitest-environment node
import { expect, it } from "vitest"
import { readFileSync } from "node:fs"

function ler(rel: string): string {
  return readFileSync(new URL(rel, import.meta.url), "utf8")
}

it("pipelines seguem lendo as chaves e campos que a BriefsScreen grava (anti-drift FR-01.2)", () => {
  const arte = ler("../../../../apps/api/src/modules/orquestrador/pipelines/arte.ts")
  const carrossel = ler("../../../../apps/api/src/modules/orquestrador/pipelines/carrossel.ts")
  const video = ler("../../../../apps/api/src/modules/orquestrador/pipelines/video.ts")
  const tts = ler("../../../../apps/api/src/modules/orquestrador/pipelines/video/tts.ts")
  const geracao = ler("../../../../apps/api/src/modules/orquestrador/geracao.service.ts")

  // imagem: providerId (número) vence; modelo é fallback por nome; prompt lido
  expect(arte).toContain("modeloOverrides?.imagem")
  expect(arte).toContain("override?.providerId")
  expect(arte).toContain("override?.modelo")
  expect(arte).toContain("modeloOverrides!.imagem as Record<string, unknown>).prompt")
  // carrossel: mesma leitura por `.imagem`
  expect(carrossel).toContain("modeloOverrides?.imagem")
  expect(carrossel).toContain("override?.providerId")
  // video: chaves `roteiro`/`imagem` resolvidas por tipo no catálogo
  expect(video).toContain('chaveOverride: "roteiro" | "imagem"')
  expect(video).toContain("override?.providerId")
  expect(video).toContain("override?.modelo")
  expect(video).toContain("modeloOverrides?.roteiro")
  // voz: a CHAVE no JSON é `tts` (não `voz`) — a tela grava exatamente `tts`
  expect(tts).toContain("overrides?.tts")
  expect(tts).toContain("override?.providerId")
  expect(tts).toContain("override?.modelo")
  // precedência imutável no orquestrador: modeloOverrides > default do agente
  // > 1ª ativa; "overrides presentes" = objeto com ao menos uma chave
  expect(geracao).toContain("modeloOverrides")
  expect(geracao).toContain("Object.keys(overrides).length > 0")
})

it("a tela usa as MESMAS chaves de etapa que os pipelines leem", () => {
  const tela = ler("../BriefsScreen.tsx")
  // chaves exatas consumidas: roteiro/imagem em video.ts, imagem em arte/
  // carrossel, tts em video/tts.ts — e `video` reservada no mesmo shape
  for (const chave of ['chave: "roteiro"', 'chave: "imagem"', 'chave: "video"', 'chave: "tts"']) {
    expect(tela).toContain(chave)
  }
  // tipos de catálogo filtrados por etapa (enum de schema.ts)
  for (const tipo of ['tipo: "llm"', 'tipo: "image"', 'tipo: "video"', 'tipo: "tts"']) {
    expect(tela).toContain(tipo)
  }
})
