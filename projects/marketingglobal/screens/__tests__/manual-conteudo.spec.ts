// @vitest-environment node
/**
 * manual-conteudo.spec.ts — consistência interna do Manual de Uso.
 *
 * Valida que `manual-conteudo.ts` (dados da tela Manual) bate com
 * `projects/marketingglobal/config.ts` (fonte do menu do painel):
 *  - MANUAL_TELAS: id/label/path/grupo de cada entrada correspondem a um item
 *    de menu real (path do manual com "/" prefixado) e todo item primário do
 *    menu está documentado (itens secundários "_cadastro" e a própria tela
 *    "manual" são exceção explícita);
 *  - MANUAL_GRUPOS_EMBREVE: contém exatamente os grupos do menu sem nenhum
 *    item de tela (label idêntico ao do config.ts);
 *  - MANUAL_FLUXO_CAMPANHA: ids de etapa únicos (base das âncoras), cada etapa
 *    com telas, e todo path citado por uma etapa existe no menu com o mesmo
 *    label.
 *
 * Se um label ou path divergir do config, a suíte falha aqui (critério de
 * aceitação da subtarefa 3 do manual do sistema).
 */
import { describe, expect, it } from "vitest"
import { config } from "../../config"
import {
  MANUAL_FLUXO_CAMPANHA,
  MANUAL_GRUPOS_EMBREVE,
  MANUAL_TELAS,
} from "../manual-conteudo"

type ItemMenu = (typeof config.groups)[number]["items"][number]

/** Todos os itens de menu do config, indexados por id e por path normalizado. */
const itensPorId = new Map<string, { item: ItemMenu; grupoLabel: string }>()
const itensPorPath = new Map<string, ItemMenu>()
for (const grupo of config.groups) {
  for (const item of grupo.items) {
    itensPorId.set(item.id, { item, grupoLabel: grupo.label })
    // Paths do menu são únicos (o zod do config valida); o manual usa a forma
    // com barra ("/campanhas"), o config sem ("campanhas").
    itensPorPath.set(`/${item.path}`, item)
  }
}

describe("MANUAL_TELAS ↔ itens de menu do config.ts", () => {
  it("cada entrada bate com um item do menu (id, label, path e grupo)", () => {
    expect(MANUAL_TELAS.length).toBeGreaterThan(0)
    for (const tela of MANUAL_TELAS) {
      const noMenu = itensPorId.get(tela.id)
      expect(noMenu, `id de menu inexistente para a tela documentada: ${tela.id}`).toBeDefined()

      expect(tela.label, `label divergente do menu para '${tela.id}'`).toBe(noMenu!.item.label)
      expect(tela.path, `path divergente do menu para '${tela.id}'`).toBe(`/${noMenu!.item.path}`)
      expect(tela.grupo, `grupo divergente do menu para '${tela.id}'`).toBe(noMenu!.grupoLabel)
    }
  })

  it("não há entradas duplicadas (id e label únicos)", () => {
    const ids = MANUAL_TELAS.map((tela) => tela.id)
    const labels = MANUAL_TELAS.map((tela) => tela.label)
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(labels).size).toBe(labels.length)
  })

  it("todo item primário do menu está documentado no manual", () => {
    // Exceções intencionais: formulários genéricos secundários ("*_cadastro",
    // espelho do cadastro da tela custom correspondente) e a própria tela
    // Manual (ela é o manual, não uma tela documentada por ele).
    const secundario = (item: ItemMenu) =>
      item.id.endsWith("_cadastro") || item.id === "manual"

    const documentados = new Set(MANUAL_TELAS.map((tela) => tela.id))
    for (const item of itensPorId.values()) {
      if (secundario(item.item)) continue
      expect(
        documentados.has(item.item.id),
        `item do menu sem entrada no manual: ${item.item.id} (${item.item.label})`,
      ).toBe(true)
    }
  })
})

describe("MANUAL_GRUPOS_EMBREVE ↔ grupos do menu sem tela", () => {
  it("contém exatamente os grupos sem nenhum item de tela", () => {
    const gruposSemTela = config.groups
      .filter((grupo) => grupo.items.length === 0)
      .map((grupo) => grupo.id)
      .sort()

    expect(MANUAL_GRUPOS_EMBREVE.map((grupo) => grupo.id).sort()).toEqual(gruposSemTela)
  })

  it("cada entrada bate com o label do grupo no config e descreve o estado real", () => {
    for (const emBreve of MANUAL_GRUPOS_EMBREVE) {
      const grupo = config.groups.find((g) => g.id === emBreve.id)
      expect(grupo, `grupo inexistente no config: ${emBreve.id}`).toBeDefined()
      expect(emBreve.label, `label divergente do grupo '${emBreve.id}'`).toBe(grupo!.label)
      expect(grupo!.items, `grupo documentado como 'em breve' tem telas: ${emBreve.id}`).toHaveLength(0)
      expect(emBreve.estado.trim()).not.toBe("")
      expect(emBreve.intencao.trim()).not.toBe("")
    }
  })
})

describe("MANUAL_FLUXO_CAMPANHA ↔ paths existentes do menu", () => {
  it("etapas têm ids únicos (base das âncoras) e ao menos uma tela", () => {
    expect(MANUAL_FLUXO_CAMPANHA.length).toBeGreaterThan(0)
    const ids = MANUAL_FLUXO_CAMPANHA.map((etapa) => etapa.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const etapa of MANUAL_FLUXO_CAMPANHA) {
      expect(etapa.titulo.trim(), `etapa sem título: ${etapa.id}`).not.toBe("")
      expect(etapa.telas.length, `etapa sem telas: ${etapa.id}`).toBeGreaterThan(0)
      expect(etapa.responsavel.trim(), `etapa sem responsável: ${etapa.id}`).not.toBe("")
    }
  })

  it("toda tela citada por uma etapa existe no menu com o mesmo label e path", () => {
    for (const etapa of MANUAL_FLUXO_CAMPANHA) {
      for (const tela of etapa.telas) {
        const item = itensPorPath.get(tela.path)
        expect(
          item,
          `etapa '${etapa.id}' cita path inexistente no menu: ${tela.path}`,
        ).toBeDefined()
        expect(
          tela.label,
          `etapa '${etapa.id}': label divergente do menu para '${tela.path}'`,
        ).toBe(item!.label)
      }
    }
  })
})
