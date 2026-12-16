// @vitest-environment node
/**
 * Spec unitário — roteiro por formato + slides HTML (macro #11, subtarefa 5).
 *
 * Cobre os critérios:
 * - fixture de roteiro (2 frases, video_60s) → shot list tipada com CTA final;
 * - estrutura por formato do Manual §1 (tampós, demo no beat 6, resolução);
 * - números por extenso / CTA fixo / faceless no prompt;
 * - slides determinísticos com identidade Global versionada (§2) — paleta,
 *   Inter, faixas tipográficas, terço central no 9:16, logo SVG inline,
 *   demo real embutido em <img> data-URL;
 * - regressão task p17-1297: slide SEM texto do roteiro (sem `.frase` nem
 *   kicker — a voz vive na legenda ASS; demo mantém print + `.legenda-demo`,
 *   CTA mantém marca + contato).
 */
import { describe, expect, it } from "vitest"

import {
  CTA_PADRAO,
  ESTRUTURAS,
  PERGUNTAS_DEMO_TEMPLATE,
  contemAlgarismos,
  duracaoFraseSegundos,
  duracaoTotalEstimada,
  montarPromptBroll,
  montarPromptRoteiro,
  montarShots,
  parseFrasesRoteiro,
  perguntaDemoParaShot,
  tamanhoBroll,
  validarShots,
} from "../pipelines/video/roteiro"
import {
  IDENTIDADE_GLOBAL,
  LOGO_GLOBAL_SVG,
  escaparHtml,
  gerarSlideHtml,
  gerarSlidesDoRoteiro,
  tamanhosTipograficos,
} from "../pipelines/video/slides"

const HORIZONTAL = { largura: 1920, altura: 1080 }
const VERTICAL = { largura: 1080, altura: 1920 }

describe("roteiro — estrutura por formato (Manual §1)", () => {
  it("video_60s: 8–12 frases, demo no beat 6 (índice 5), 1920×1080", () => {
    const e = ESTRUTURAS.video_60s
    expect([e.frasesMin, e.frasesMax]).toEqual([8, 12])
    expect(e.indiceBeatDemo).toBe(5)
    expect(e.resolucao).toEqual(HORIZONTAL)
    expect(e.beats[5]).toContain("Demonstração real")
  })

  it("short: 1080×1920 e sem beat de demo; video_30s: 1920×1080, 3–4 frases", () => {
    expect(ESTRUTURAS.short.resolucao).toEqual(VERTICAL)
    expect(ESTRUTURAS.short.indiceBeatDemo).toBeNull()
    expect(ESTRUTURAS.video_30s.resolucao).toEqual(HORIZONTAL)
    expect([ESTRUTURAS.video_30s.frasesMin, ESTRUTURAS.video_30s.frasesMax]).toEqual([3, 4])
  })

  it("CTA padrão é o template fixo do Manual (não sai de código)", () => {
    expect(CTA_PADRAO).toBe(
      "Global Tecnologia. Fale com a Isa e agende uma demonstração gratuita.",
    )
  })
})

describe("roteiro — prompt para o LLM", () => {
  const prompt = montarPromptRoteiro({
    formato: "video_60s",
    titulo: "A portaria que nunca dorme",
    tema: "atendente virtual para condomínios",
    objetivo: "atrair",
    observacoes: "rev2: citar cobertura noturna sem números",
  })

  it("tampo do formato + beats numerados na ordem + CTA explicitamente fora", () => {
    expect(prompt).toContain("8 a 12 frases")
    ESTRUTURAS.video_60s.beats.forEach((beat, i) => {
      expect(prompt).toContain(`${i + 1}. ${beat}`)
    })
    expect(prompt).toContain("O beat final (marca + CTA) NÃO deve ser escrito")
    expect(prompt).not.toContain(`5. ${CTA_PADRAO}`)
  })

  it("regras de marca: números por extenso, sem promessa não medida, faceless", () => {
    expect(prompt).toContain('Números SEMPRE por extenso: escreva "vinte e quatro horas"')
    expect(prompt).toContain("Nunca prometa números não medidos")
    expect(prompt).toContain("sem rosto, sem voz humana real")
    expect(prompt).toContain("Nenhum nome real de pessoa")
  })

  it("observações do brief entram como orientação (canal do feedback de recusa)", () => {
    expect(prompt).toContain("rev2: citar cobertura noturna sem números")
  })
})

describe("roteiro — parse da saída do modelo", () => {
  it("limpa numeração/bullets/aspas e descarta CTA escrito pelo modelo", () => {
    const texto = [
      "1. O telefone da portaria toca três vezes e ninguém atende.",
      "-   A Global Instala a Isa, uma atendente virtual que responde sozinha.",
      "“Ninguém fica sem resposta, nem de madrugada.”",
      "Global Tecnologia. Fale com a Isa e agende uma demonstração gratuita.",
      "",
    ].join("\n")
    const frases = parseFrasesRoteiro(texto)
    expect(frases).toHaveLength(3)
    expect(frases[0]).toBe("O telefone da portaria toca três vezes e ninguém atende.")
    expect(frases[1]).toBe(
      "A Global Instala a Isa, uma atendente virtual que responde sozinha.",
    )
    expect(frases[2]).toBe("Ninguém fica sem resposta, nem de madrugada.")
    expect(frases.some((f) => f.includes("Fale com a Isa"))).toBe(false)
  })

  it("saída vazia/lixo → lista vazia (job deve falhar e retryar)", () => {
    expect(parseFrasesRoteiro("   \n\n")).toEqual([])
    expect(parseFrasesRoteiro("1.\n2.")).toEqual([])
  })
})

describe("roteiro — shot list (critério de aceite: fixture 2 frases video_60s)", () => {
  const FIXTURE_2_FRASES = [
    "O telefone da portaria toca e ninguém atende de madrugada.",
    "A Isa responde na hora, no WhatsApp, sem rosto e sem salário extra.",
  ]

  it("2 frases video_60s → [flux_broll, flux_broll, slide CTA] tipada e validada", () => {
    const shots = montarShots("video_60s", FIXTURE_2_FRASES)
    expect(shots.map((s) => s.tipo)).toEqual(["flux_broll", "flux_broll", "slide"])
    const ultimo = shots[shots.length - 1]!
    expect(ultimo.frase).toBe(CTA_PADRAO)
    shots.forEach((s) => {
      expect(Number.isInteger(s.duracaoEstimada)).toBe(true)
      expect(s.duracaoEstimada).toBeGreaterThanOrEqual(4)
    })
    const v = validarShots("video_60s", shots)
    expect(v.ok).toBe(true)
    expect(v.motivos).toEqual([])
    // fora do tampo (2 < 8) → alerta, não bloqueio
    expect(v.alertas.join(" ")).toContain("fora do tampo")
  })

  it("video_60s com 12 frases → beat 6 vira demo; CTA final é slide solo", () => {
    const frases = Array.from({ length: 12 }, (_, i) => `Frase número ${i + 1} do roteiro. `)
    const shotList = montarShots("video_60s", frases)
    expect(shotList).toHaveLength(13)
    expect(shotList[5]!.tipo).toBe("demo")
    expect(shotList.filter((s) => s.tipo === "demo")).toHaveLength(1)
    expect(shotList.slice(0, 5).every((s) => s.tipo === "flux_broll")).toBe(true)
    expect(shotList[12]!.tipo).toBe("slide")
    expect(validarShots("video_60s", shotList).ok).toBe(true)
  })

  it("duração por frase fica em 4–9s (clamp); CTA ganha respiro", () => {
    expect(duracaoFraseSegundos("Curta.")).toBe(4)
    expect(
      duracaoFraseSegundos(
        "Esta frase tem um tamanho deliberadamente enorme para estourar o teto de nove segundos de narração continua e continua sim.",
      ),
    ).toBe(9)
    const shots = montarShots("video_30s", ["Uma frase qualquer aqui."])
    const cta = shots[shots.length - 1]!
    expect(cta.duracaoEstimada).toBe(duracaoFraseSegundos(CTA_PADRAO) + 2)
    expect(duracaoTotalEstimada(shots)).toBeGreaterThan(0)
  })
})

describe("roteiro — validação estrutural", () => {
  it("rejeita: sem CTA final, slide fora do lugar, dois demos, tipo inválido", () => {
    const semCta = [
      { tipo: "flux_broll" as const, frase: "Um", duracaoEstimada: 5 },
      { tipo: "flux_broll" as const, frase: "Dois", duracaoEstimada: 5 },
    ]
    expect(validarShots("video_30s", semCta).motivos.join(" ")).toContain("CTA")

    const slideNoMeio = [
      { tipo: "slide" as const, frase: "qualquer", duracaoEstimada: 5 },
      { tipo: "flux_broll" as const, frase: "Dois", duracaoEstimada: 5 },
      { tipo: "slide" as const, frase: CTA_PADRAO, duracaoEstimada: 8 },
    ]
    expect(validarShots("video_30s", slideNoMeio).motivos.join(" ")).toContain("fora do lugar")

    const doisDemos = [
      { tipo: "demo" as const, frase: "Um", duracaoEstimada: 5 },
      { tipo: "demo" as const, frase: "Dois", duracaoEstimada: 5 },
      { tipo: "slide" as const, frase: CTA_PADRAO, duracaoEstimada: 8 },
    ]
    const v = validarShots("video_60s", doisDemos)
    expect(v.ok).toBe(false)
    expect(v.motivos.join(" ")).toContain("mais de um shot de demo")

    const demoForaDoFormato = [
      { tipo: "demo" as const, frase: "Um", duracaoEstimada: 5 },
      { tipo: "slide" as const, frase: CTA_PADRAO, duracaoEstimada: 8 },
    ]
    expect(validarShots("video_30s", demoForaDoFormato).motivos.join(" ")).toContain(
      "só existe no formato video_60s",
    )
  })

  it("alertas (não bloqueiam): algarismos e frase longa", () => {
    const shots = [
      {
        tipo: "flux_broll" as const,
        frase: "Atendemos 24h por dia com um texto muito longo para estourar o limite de cento e quarenta caracteres do manual global de vídeo promocional da Global Tecnologia.",
        duracaoEstimada: 9,
      },
      { tipo: "slide" as const, frase: CTA_PADRAO, duracaoEstimada: 8 },
    ]
    const v = validarShots("video_30s", shots)
    expect(v.ok).toBe(true)
    expect(v.alertas.join(" ")).toContain("por extenso")
    expect(v.alertas.join(" ")).toContain("caracteres")
    expect(contemAlgarismos("24h")).toBe(true)
    expect(contemAlgarismos("vinte e quatro horas")).toBe(false)
  })
})

describe("roteiro — B-roll e demo", () => {
  it("prompt de B-roll: paleta oficial, faceless, sem texto/números na cena", () => {
    const p = montarPromptBroll({ frase: "A portaria responde sozinha." }, "video_30s")
    expect(p).toContain("#003366")
    expect(p).toContain("#2E8BC0")
    expect(p).toContain("#4DA8DA")
    expect(p).toContain("Strictly avoid: real people, faces")
    expect(p).toContain("A portaria responde sozinha.")
  })

  it("tamanho do B-roll por formato: short 1024x1536, demais 1024x1024", () => {
    expect(tamanhoBroll("short")).toBe("1024x1536")
    expect(tamanhoBroll("video_30s")).toBe("1024x1024")
    expect(tamanhoBroll("video_60s")).toBe("1024x1024")
  })

  it("perguntas de demo são do template anonimizado, determinísticas por índice", () => {
    expect(PERGUNTAS_DEMO_TEMPLATE.length).toBeGreaterThan(0)
    expect(perguntaDemoParaShot(5)).toBe(perguntaDemoParaShot(5))
    expect(perguntaDemoParaShot(5)).toBe(PERGUNTAS_DEMO_TEMPLATE[5 % PERGUNTAS_DEMO_TEMPLATE.length])
    // nenhuma pergunta com nome real de pessoa/condomínio
    expect(PERGUNTAS_DEMO_TEMPLATE.every((q) => !/condomínio|João|Maria/i.test(q))).toBe(true)
  })
})

describe("slides — identidade Global versionada (Manual §2)", () => {
  const shot = { tipo: "flux_broll" as const, frase: "Ninguém fica sem resposta.", duracaoEstimada: 5 }

  it("saída determinística: mesma spec → mesmos bytes (idempotência de retry)", () => {
    const a = gerarSlideHtml({ indice: 0, total: 3, shot, resolucao: HORIZONTAL })
    const b = gerarSlideHtml({ indice: 0, total: 3, shot, resolucao: HORIZONTAL })
    expect(a).toBe(b)
  })

  it("paleta oficial + Inter + body com dimensões exatas + versão da identidade", () => {
    const html = gerarSlideHtml({ indice: 0, total: 3, shot, resolucao: HORIZONTAL })
    expect(html).toContain("#003366")
    expect(html).toContain("#2E8BC0")
    expect(html).toContain("#4DA8DA")
    expect(html).toContain("family=Inter")
    expect(html).toContain("width: 1920px")
    expect(html).toContain("height: 1080px")
    expect(html).toContain(`data-identidade="${IDENTIDADE_GLOBAL.versao}"`)
  })

  it("faixas tipográficas do Manual: título 80–110, corpo 36–48 (vertical usa o teto)", () => {
    const h = tamanhosTipograficos(HORIZONTAL)
    expect(h.tituloPx).toBeGreaterThanOrEqual(80)
    expect(h.tituloPx).toBeLessThanOrEqual(110)
    expect(h.corpoPx).toBeGreaterThanOrEqual(36)
    expect(h.corpoPx).toBeLessThanOrEqual(48)
    const v = tamanhosTipograficos(VERTICAL)
    expect(v.tituloPx).toBe(110)
    expect(v.corpoPx).toBe(48)
  })

  it("short 9:16: texto no terço central (padding ~33%) e tipografia maior", () => {
    const html = gerarSlideHtml({ indice: 0, total: 3, shot, resolucao: VERTICAL })
    expect(html).toContain("padding: 33.34% 56px")
    expect(html).toContain("--titulo: 110px")
    expect(html).toContain("--corpo: 48px")
  })

  it("logo SVG inline com cores internas da marca (nunca recolorida, nunca externa)", () => {
    const html = gerarSlideHtml({ indice: 0, total: 3, shot, resolucao: HORIZONTAL })
    expect(html).toContain("<svg")
    expect(html).toContain("#0b2b5e")
    expect(html).toContain("#3b9dae")
    expect(LOGO_GLOBAL_SVG).toContain("Global")
    expect(html).not.toMatch(/<img[^>]+logo/i)
  })

  it("CTA final vira slide solo com marca + contato (frase NÃO entra no slide — vive na narração/legenda)", () => {
    const html = gerarSlideHtml({
      indice: 2,
      total: 3,
      shot: { tipo: "slide", frase: CTA_PADRAO, duracaoEstimada: 8 },
      resolucao: HORIZONTAL,
    })
    expect(html).toContain("marca-cta")
    expect(html).toContain("contato-cta")
    expect(html).not.toContain("frase--")
    expect(html).not.toContain(escaparHtml(CTA_PADRAO))
  })

  it("demo §3b: print embutido em <img data:image/png;base64> + pergunta anonimizada (sem texto do roteiro)", () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo="
    const html = gerarSlideHtml({
      indice: 5,
      total: 13,
      shot: { tipo: "demo", frase: "A Isa mostra a tela dela mesma respondendo.", duracaoEstimada: 6 },
      resolucao: HORIZONTAL,
      demo: { imagemDataUrl: dataUrl, pergunta: PERGUNTAS_DEMO_TEMPLATE[1]! },
    })
    expect(html).toContain(`<img src="${dataUrl}"`)
    expect(html).toContain("legenda-demo")
    expect(html).toContain(escaparHtml(PERGUNTAS_DEMO_TEMPLATE[1]!))
    expect(html).not.toContain("frase--")
    expect(html).not.toContain("A Isa mostra a tela dela mesma respondendo.")
  })

  it("slide sem .frase: os 3 tipos (flux_broll, demo, CTA) não renderizam texto do roteiro nem kicker", () => {
    // regressão task p17-1297: frase do roteiro vive só na narração/legenda
    // ASS — o slide é puramente visual (sem <p class="frase..."> nem kicker).
    const casos: Array<{ nome: string; spec: Parameters<typeof gerarSlideHtml>[0]; exige: string[]; veta: string[] }> = [
      {
        nome: "flux_broll (gancho)",
        spec: {
          indice: 0,
          total: 3,
          shot: { tipo: "flux_broll", frase: "O telefone toca e ninguém atende.", duracaoEstimada: 5 },
          resolucao: HORIZONTAL,
        },
        exige: ["marca-topo", "rodape", "palco"],
        veta: ["O telefone toca e ninguém atende.", "frase", "kicker", "1 / 3"],
      },
      {
        nome: "flux_broll (corpo, com kicker antigo 'i / total')",
        spec: {
          indice: 1,
          total: 3,
          shot: { tipo: "flux_broll", frase: "A portaria responde sozinha.", duracaoEstimada: 5 },
          resolucao: HORIZONTAL,
        },
        exige: ["marca-topo", "rodape"],
        veta: ["A portaria responde sozinha.", "frase", "kicker", "2 / 3"],
      },
      {
        nome: "demo com captura",
        spec: {
          indice: 5,
          total: 13,
          shot: { tipo: "demo", frase: "A Isa mostra a tela dela mesma respondendo.", duracaoEstimada: 6 },
          resolucao: HORIZONTAL,
          demo: { imagemDataUrl: "data:image/png;base64,iVBORw0KGgo=", pergunta: PERGUNTAS_DEMO_TEMPLATE[1]! },
        },
        exige: ["captura", "legenda-demo", "marca-topo", "rodape"],
        veta: ["A Isa mostra a tela dela mesma respondendo.", "frase", "kicker", "Demostração real"],
      },
      {
        nome: "demo sem captura (fallback textual)",
        spec: {
          indice: 5,
          total: 13,
          shot: { tipo: "demo", frase: "Veja a Isa funcionando de verdade.", duracaoEstimada: 6 },
          resolucao: HORIZONTAL,
          demo: null,
        },
        exige: ["legenda-demo", "A tela real da Isa respondendo moradores", "marca-topo", "rodape"],
        veta: ["Veja a Isa funcionando de verdade.", "frase", "kicker", "Demostração real", "data:image/png;base64"],
      },
      {
        nome: "slide solo de CTA",
        spec: {
          indice: 2,
          total: 3,
          shot: { tipo: "slide", frase: CTA_PADRAO, duracaoEstimada: 8 },
          resolucao: HORIZONTAL,
        },
        exige: ["marca-cta", "contato-cta", "Global Tecnologia", "marca-topo", "rodape"],
        veta: ["frase", "kicker"],
      },
    ]
    for (const { nome, spec, exige, veta } of casos) {
      const html = gerarSlideHtml(spec)
      expect(html, `${nome}: não pode conter class="frase`).not.toContain('class="frase')
      for (const t of exige) expect(html, `${nome}: deve conter ${t}`).toContain(t)
      for (const t of veta) expect(html, `${nome}: não deve conter ${t}`).not.toContain(t)
      // identidade de marca em todos os slides
      expect(html, `${nome}: logo`).toContain("Global")
      expect(html, `${nome}: identidade versionada no rodapé`).toContain(IDENTIDADE_GLOBAL.versao)
    }
  })

  it("conteúdo malicioso nunca vira HTML executável (escape segue valendo p/ pergunta do demo; frase não é mais renderizada)", () => {
    // regressão task p17-1297: a frase do roteiro deixo de existir no slide —
    // o assert é AUSÊNCIA (nenhum vestígio, nem escapado). O escape de HTML
    // continua valendo para os campos ainda renderizados (pergunta do demo,
    // alt/title) — demonstrado abaixo com pergunta maliciosa.
    const frase = "</body><script>alert(1)</script>"
    const htmlBroll = gerarSlideHtml({
      indice: 0,
      total: 2,
      shot: { tipo: "flux_broll", frase, duracaoEstimada: 5 },
      resolucao: HORIZONTAL,
    })
    expect(htmlBroll).not.toContain("alert(1)")
    expect(htmlBroll).not.toContain("&lt;script&gt;")
    expect(htmlBroll).not.toContain("<script>")

    const htmlDemo = gerarSlideHtml({
      indice: 1,
      total: 2,
      shot: { tipo: "demo", frase, duracaoEstimada: 5 },
      resolucao: HORIZONTAL,
      demo: { imagemDataUrl: "data:image/png;base64,iVBORw0KGgo=", pergunta: frase },
    })
    expect(htmlDemo).not.toContain("<script>alert(1)</script>")
    expect(htmlDemo).not.toContain("<script>")
    expect(htmlDemo).toContain("&lt;script&gt;") // pergunta anonimizada escapada (texto e alt)
    expect(htmlDemo).toContain("&lt;/body&gt;&lt;script&gt;alert(1)&lt;/script&gt;") // integral, dentro de texto/atributo
  })

  it("gerarSlidesDoRoteiro: 1 arquivo por shot, slideN.html sequencial", () => {
    const shots = [
      { tipo: "flux_broll" as const, frase: "Uma frase de abertura do vídeo.", duracaoEstimada: 5 },
      { tipo: "flux_broll" as const, frase: "Uma segunda frase qualquer.", duracaoEstimada: 5 },
      { tipo: "slide" as const, frase: CTA_PADRAO, duracaoEstimada: 8 },
    ]
    const slides = gerarSlidesDoRoteiro(shots, HORIZONTAL)
    expect(slides.map((s) => s.arquivo)).toEqual([
      "slide1.html",
      "slide2.html",
      "slide3.html",
    ])
    expect(slides.every((s) => s.html.includes("<!doctype html>"))).toBe(true)
  })
})
