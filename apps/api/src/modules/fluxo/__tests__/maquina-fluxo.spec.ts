// @vitest-environment node
/**
 * Subtarefa 1 (macro #11, "Painel de produção") — matriz de transições da
 * máquina de estados (§10 peça / FR-01.4 brief), 100% dos pares (de,para).
 *
 * Cobre os critérios de aceite:
 *  - cada par da matriz tem teste: válidos retornam ok, inválidos retornam
 *    motivo legível (loops exaustivos 12×12 e 5×5 + whitelist explícita);
 *  - TODA saída de "publicada" é inválida (imutável) — testado para todos os
 *    destinos, inclusive "analisando";
 *  - "agendada" só a partir de "aprovada"; "publicando" só a partir de
 *    "agendada" — testado para todas as origens;
 *  - "cancelado" acessível de fila/gerando/falho (e só deles);
 *  - em_revisao→regen documentado como rev+1 (não transição direta);
 *  - cadeia do brief FR-01.4 com a mesma severidade;
 *  - transição para "pronta" exige o guard do checklist §11 em
 *    pecas.metadados (mesma política anotada em orquestrador.module.ts);
 *  - serviço não importa DB nem HTTP (varredura estática da fonte; os testes
 *    rodam sem nenhuma infraestrutura).
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  MaquinaFluxoService,
  REGEN_E_REV_MAIS_1,
  STATUS_BRIEF,
  STATUS_PECA,
  TRANSICOES_BRIEF,
  TRANSICOES_PECA,
  type ContextoTransicaoPeca,
  type StatusBrief,
  type StatusPeca,
} from "../maquina-fluxo.service"

const svc = new MaquinaFluxoService()

/**
 * Espelho checklist §11 válido (formato lido por `lerEspelhoChecklist` —
 * orquestrador/pipelines/verificacao/contratos.ts). `para: "pronta"` exige
 * metadados com esse espelho `ok`.
 */
function metadadosComChecklistOk(rev = 1): Record<string, unknown> {
  return {
    checklist: {
      rev,
      origem: "job_verificacao",
      jobId: 42,
      em: "2026-12-05T10:00:00.000Z",
      formato: "video_60s",
      ok: true,
      itens: [
        { id: "duracao", criterio: "duração alvo", esperado: 60, obtido: 59, pass: true, regeneravel: false },
        { id: "audio", criterio: "áudio presente", esperado: true, obtido: true, pass: true, regeneravel: false },
      ],
      resumo: { reprovados: [], motivos: [] },
    },
  }
}

/** Contexto mínimo que libera a aresta `gerando → pronta` (gate §11). */
const CTX_PRONTA: ContextoTransicaoPeca = { metadados: metadadosComChecklistOk(1), rev: 1 }

/**
 * Whitelist EXPLÍCITA das arestas válidas de peça (matriz §10). O loop
 * exaustivo compara a implementação com esta lista — se alguém adicionar ou
 * remover aresta sem atualizar o contrato documentado, a suíte quebra.
 */
const ARESTAS_PECA: readonly [StatusPeca, StatusPeca][] = [
  ["fila", "gerando"],
  ["fila", "cancelado"],
  ["gerando", "pronta"], // com guard do checklist (CTX_PRONTA)
  ["gerando", "falho"],
  ["gerando", "cancelado"],
  ["pronta", "em_revisao"],
  ["em_revisao", "aprovada"],
  ["em_revisao", "falho"], // "geração/edição → falho" (§10)
  ["aprovada", "agendada"], // regra dura: única origem de "agendada"
  ["agendada", "publicando"], // regra dura: única origem de "publicando"
  ["publicando", "publicada"],
  ["publicando", "falha_publish"],
  ["falho", "fila"], // retry = re-enfileirar
  ["falho", "cancelado"],
  ["falha_publish", "publicando"], // retry
  ["falha_publish", "publicada"], // "manual" — UC-04 (Admin sobe e cola a URL)
]

const ARESTAS_BRIEF: readonly [StatusBrief, StatusBrief][] = [
  ["rascunho", "aprovado_geracao"],
  ["aprovado_geracao", "em_producao"],
  ["em_producao", "concluido"],
  ["em_producao", "cancelado"],
]

const chave = (de: string, para: string): string => `${de}→${para}`
const ARESTAS_PECA_SET = new Set(ARESTAS_PECA.map(([d, p]) => chave(d, p)))
const ARESTAS_BRIEF_SET = new Set(ARESTAS_BRIEF.map(([d, p]) => chave(d, p)))

describe("TRANSICOES_PECA — contrato da matriz §10", () => {
  it("cobre os 12 estados do enum de pecas.status e bate com a whitelist", () => {
    expect(STATUS_PECA).toHaveLength(12)
    expect(Object.keys(TRANSICOES_PECA).sort()).toEqual([...STATUS_PECA].sort())
    const derivadas = STATUS_PECA.flatMap((de) => TRANSICOES_PECA[de].map((para) => chave(de, para)))
    expect(derivadas.sort()).toEqual([...ARESTAS_PECA_SET].sort())
  })
})

describe("validarTransicaoPeca — 100% dos pares (de,para) da matriz", () => {
  it.each(STATUS_PECA.flatMap((de) =>
    STATUS_PECA.map((para) => [de, para] as const),
  ))("par %s → %s", (de, para) => {
    const valida = ARESTAS_PECA_SET.has(chave(de, para))
    const res = svc.validarTransicaoPeca(de, para, CTX_PRONTA)
    if (valida) {
      expect(res, `${de}→${para} deveria ser válida`).toEqual({ ok: true })
    } else {
      expect(res.ok, `${de}→${para} deveria ser inválida`).toBe(false)
      expect(typeof res.motivo).toBe("string")
      expect((res.motivo ?? "").length, "motivo legível (não vazio)").toBeGreaterThan(10)
    }
  })

  it("transição inválida entre estados conhecidos cita a matriz/estado no motivo", () => {
    const r = svc.validarTransicaoPeca("pronta", "aprovada")
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain("matriz §10")
    expect(r.motivo).toContain("em_revisao") // aponta a saída correta
  })

  it("estados fora do enum são recusados com motivo próprio (de e para)", () => {
    expect(svc.validarTransicaoPeca("rascunho", "gerando").motivo).toContain("não existe na máquina")
    expect(svc.validarTransicaoPeca("fila", "em_producao").motivo).toContain("não existe na máquina")
    expect(svc.validarTransicaoPeca("", "fila").ok).toBe(false)
  })
})

describe("Regra dura: 'publicada' é imutável — toda saída inválida, todo destino", () => {
  it.each(STATUS_PECA.map((para) => [para] as const))(
    "publicada → %s é inválida (imutável, correção = peça derivada)",
    (para) => {
      const r = svc.validarTransicaoPeca("publicada", para, CTX_PRONTA)
      expect(r.ok).toBe(false)
      expect(r.motivo).toContain("imutável")
      expect(r.motivo).toContain("derivada")
    },
  )

  it("nem mesmo a progressão do diagrama (publicada → analisando) é transição de produção", () => {
    // §10 desenha publicada → analisando, mas a entrada em "analisando" é do
    // módulo de analytics (macro #11); a máquina de produção não oferece a
    // aresta — publicada permanece sem saída (critério de aceite).
    const r = svc.validarTransicaoPeca("publicada", "analisando")
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain("imutável")
  })

  it("analisando e cancelado também são terminais", () => {
    for (const de of ["analisando", "cancelado"] as const) {
      for (const para of STATUS_PECA) {
        expect(svc.validarTransicaoPeca(de, para).ok, `${de}→${para}`).toBe(false)
      }
    }
  })
})

describe("Regra dura: 'agendada' só a partir de 'aprovada' (sem exceção)", () => {
  it.each(STATUS_PECA.filter((de) => de !== "aprovada").map((de) => [de] as const))(
    "%s → agendada é inválida",
    (de) => {
      expect(svc.validarTransicaoPeca(de, "agendada", CTX_PRONTA).ok, `${de}→agendada`).toBe(false)
    },
  )

  it.each(
    STATUS_PECA.filter((de) => !["aprovada", "publicada", "cancelado", "analisando"].includes(de))
      .map((de) => [de] as const),
  )("%s → agendada cita a regra dura no motivo", (de) => {
    const r = svc.validarTransicaoPeca(de, "agendada", CTX_PRONTA)
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain('só peça "aprovada" agenda')
  })

  it("aprovada → agendada é a única entrada válida", () => {
    expect(svc.validarTransicaoPeca("aprovada", "agendada")).toEqual({ ok: true })
    // e "agendada" não pula etapas: só publica
    expect(svc.validarTransicaoPeca("agendada", "publicada").ok).toBe(false)
    expect(svc.validarTransicaoPeca("agendada", "aprovada").ok).toBe(false)
    // retry de publicação NÃO reagenda a peça (regra de "agendada" universal)
    expect(svc.validarTransicaoPeca("falha_publish", "agendada").ok).toBe(false)
  })
})

describe("Regra dura: 'publicando' só a partir de 'agendada' (exceção documentada: retry de falha_publish, §10)", () => {
  it.each(
    STATUS_PECA.filter((de) => !["agendada", "falha_publish"].includes(de)).map((de) => [de] as const),
  )("%s → publicando é inválida", (de) => {
    expect(svc.validarTransicaoPeca(de, "publicando", CTX_PRONTA).ok, `${de}→publicando`).toBe(false)
  })

  it.each(
    STATUS_PECA.filter(
      (de) => !["agendada", "falha_publish", "publicada", "cancelado", "analisando"].includes(de),
    ).map((de) => [de] as const),
  )("%s → publicando cita a regra dura no motivo", (de) => {
    const r = svc.validarTransicaoPeca(de, "publicando", CTX_PRONTA)
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain('só peça "agendada" publica')
  })

  it("agendada → publicando é a entrada de primeira publicação; falha_publish → publicando é o retry §10", () => {
    expect(svc.validarTransicaoPeca("agendada", "publicando")).toEqual({ ok: true })
    expect(svc.validarTransicaoPeca("falha_publish", "publicando")).toEqual({ ok: true })
    // apovada não publica direto (tem que agendar antes)
    expect(svc.validarTransicaoPeca("aprovada", "publicando").ok).toBe(false)
  })
})

describe("Cancelado acessível de fila/gerando/falho (e somente deles, §10)", () => {
  it.each(["fila", "gerando", "falho"] as const)("%s → cancelado é válida", (de) => {
    expect(svc.validarTransicaoPeca(de, "cancelado", CTX_PRONTA)).toEqual({ ok: true })
  })

  it.each(
    STATUS_PECA.filter((de) => !["fila", "gerando", "falho", "cancelado"].includes(de))
      .map((de) => [de] as const),
  )("%s → cancelado é inválida (pós-approvação intocável/fora da matriz)", (de) => {
    const r = svc.validarTransicaoPeca(de, "cancelado", CTX_PRONTA)
    expect(r.ok).toBe(false)
    expect((r.motivo ?? "").length).toBeGreaterThan(10)
  })
})

describe("Recusa em em_revisao é rev+1 (ação), não transição", () => {
  it("em_revisao → fila e em_revisao → gerando são recusadas citando rev+1", () => {
    for (const para of ["fila", "gerando"] as const) {
      const r = svc.validarTransicaoPeca("em_revisao", para)
      expect(r.ok, `em_revisao→${para}`).toBe(false)
      expect(r.motivo).toContain("rev+1")
    }
    expect(REGEN_E_REV_MAIS_1).toContain("rev+1")
    expect(REGEN_E_REV_MAIS_1).toContain("pecaOrigemId")
  })

  it("as únicas saídas de em_revisao são aprovada (aprovação) e falho (edição falhou)", () => {
    expect(svc.validarTransicaoPeca("em_revisao", "aprovada")).toEqual({ ok: true })
    expect(svc.validarTransicaoPeca("em_revisao", "falho")).toEqual({ ok: true })
    expect(svc.saidasValidasPeca("em_revisao")).toEqual(["aprovada", "falho"])
  })
})

describe("Falha e recovery (§10)", () => {
  it("falho → retry (fila) e cancelado; gerando/falha_publish → falho", () => {
    expect(svc.validarTransicaoPeca("falho", "fila")).toEqual({ ok: true })
    expect(svc.validarTransicaoPeca("falho", "cancelado")).toEqual({ ok: true })
    expect(svc.validarTransicaoPeca("gerando", "falho")).toEqual({ ok: true })
    // falho não pula etapas nem vai direto a gerando (retry re-enfileira)
    expect(svc.validarTransicaoPeca("falho", "gerando").ok).toBe(false)
    expect(svc.validarTransicaoPeca("falho", "pronta").ok).toBe(false)
  })

  it("falha_publish → retry (publicando) ou manual (publicada, UC-04); não reabre produção", () => {
    expect(svc.validarTransicaoPeca("falha_publish", "publicando")).toEqual({ ok: true })
    expect(svc.validarTransicaoPeca("falha_publish", "publicada")).toEqual({ ok: true })
    expect(svc.validarTransicaoPeca("falha_publish", "em_revisao").ok).toBe(false)
    expect(svc.validarTransicaoPeca("falha_publish", "pronta").ok).toBe(false)
  })

  it("não há atalho para pronta sem passar por gerando", () => {
    for (const de of STATUS_PECA.filter((d) => d !== "gerando")) {
      expect(svc.validarTransicaoPeca(de, "pronta", CTX_PRONTA).ok, `${de}→pronta`).toBe(false)
    }
  })
})

describe("Guard do checklist §11 para 'pronta' (pecas.metadados — política do orquestrador)", () => {
  it("gerando → pronta SEM metadados é bloqueada", () => {
    const r = svc.validarTransicaoPeca("gerando", "pronta")
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain("checklist")
    expect(r.motivo).toContain("pecas.metadados")
  })

  it("gerando → pronta com metadados sem checklist é bloqueada", () => {
    const r = svc.validarTransicaoPeca("gerando", "pronta", { metadados: { titulo: "x" }, rev: 1 })
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain("nenhuma verificação registrada")
  })

  it("gerando → pronta com checklist reprovado é bloqueada (item sem pass)", () => {
    const metadados = {
      checklist: {
        rev: 1,
        origem: "job_verificacao",
        jobId: 42,
        em: "2026-12-05T10:00:00.000Z",
        formato: "video_60s",
        ok: true, // ok declarado não vale se houver item sem pass
        itens: [
          { id: "duracao", criterio: "duração alvo", esperado: 60, obtido: 61, pass: false, regeneravel: true, motivo: "duração fora do alvo" },
        ],
        resumo: { reprovados: ["duracao"], motivos: ["duracao: duração fora do alvo"] },
      },
    }
    const r = svc.validarTransicaoPeca("gerando", "pronta", { metadados, rev: 1 })
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain("reprovado")
    expect(r.motivo).toContain("duracao")
  })

  it("gerando → pronta com checklist de outra rev é bloqueada quando rev é informada", () => {
    const r = svc.validarTransicaoPeca("gerando", "pronta", {
      metadados: metadadosComChecklistOk(2),
      rev: 1,
    })
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain("rev 2")
    expect(r.motivo).toContain("rev corrente 1")
  })

  it("gerando → pronta com checklist OK da rev corrente passa", () => {
    expect(svc.validarTransicaoPeca("gerando", "pronta", {
      metadados: metadadosComChecklistOk(3),
      rev: 3,
    })).toEqual({ ok: true })
    // sem rev informada, o espelho OK basta (guard mínimo do kanban)
    expect(svc.validarTransicaoPeca("gerando", "pronta", {
      metadados: metadadosComChecklistOk(1),
    })).toEqual({ ok: true })
  })

  it("as demais arestas não dependem de contexto (checklist só gate de pronta)", () => {
    expect(svc.validarTransicaoPeca("fila", "gerando")).toEqual({ ok: true })
    expect(svc.validarTransicaoPeca("publicando", "publicada")).toEqual({ ok: true })
  })
})

describe("Cadeia do brief FR-01.4 — mesma severidade", () => {
  it("enum canônico e whitelist batem com a implementação", () => {
    expect(STATUS_BRIEF).toEqual(["rascunho", "aprovado_geracao", "em_producao", "concluido", "cancelado"])
    const derivadas = STATUS_BRIEF.flatMap((de) => TRANSICOES_BRIEF[de].map((para) => chave(de, para)))
    expect(derivadas.sort()).toEqual([...ARESTAS_BRIEF_SET].sort())
  })

  it.each(STATUS_BRIEF.flatMap((de) =>
    STATUS_BRIEF.map((para) => [de, para] as const),
  ))("par %s → %s", (de, para) => {
    const valida = ARESTAS_BRIEF_SET.has(chave(de, para))
    const res = svc.validarTransicaoBrief(de, para)
    if (valida) {
      expect(res, `${de}→${para} deveria ser válida`).toEqual({ ok: true })
    } else {
      expect(res.ok, `${de}→${para} deveria ser inválida`).toBe(false)
      expect((res.motivo ?? "").length).toBeGreaterThan(10)
    }
  })

  it("rascunho → em_producao pula aprovação e é bloqueado citando aprovado_geracao", () => {
    const r = svc.validarTransicaoBrief("rascunho", "em_producao")
    expect(r.ok).toBe(false)
    expect(r.motivo).toContain("aprovado_geracao")
  })

  it("cancelado é saída de em_producao (FR-01.4); rascunho não cancela por transição", () => {
    expect(svc.validarTransicaoBrief("em_producao", "cancelado")).toEqual({ ok: true })
    expect(svc.validarTransicaoBrief("rascunho", "cancelado").ok).toBe(false)
    expect(svc.validarTransicaoBrief("aprovado_geracao", "cancelado").ok).toBe(false)
  })

  it("terminais não reabrem: concluido/cancelado sem saída para nenhum estado", () => {
    for (const de of ["concluido", "cancelado"] as const) {
      for (const para of STATUS_BRIEF) {
        const r = svc.validarTransicaoBrief(de, para)
        expect(r.ok, `${de}→${para}`).toBe(false)
        expect(r.motivo).toContain("terminal")
      }
    }
  })

  it("estados de peça não vazam para a cadeia do brief (e vice-versa)", () => {
    expect(svc.validarTransicaoBrief("fila", "aprovado_geracao").motivo).toContain("FR-01.4")
    expect(svc.validarTransicaoPeca("rascunho", "gerando").motivo).toContain("§10")
  })
})

describe("Utilitários de kanban (saidasValidas)", () => {
  it("listam saídas por estado e null para estado desconhecido", () => {
    expect(svc.saidasValidasPeca("fila")).toEqual(["gerando", "cancelado"])
    expect(svc.saidasValidasPeca("publicada")).toEqual([])
    expect(svc.saidasValidasPeca("fantasma")).toBeNull()
    expect(svc.saidasValidasBrief("em_producao")).toEqual(["concluido", "cancelado"])
    expect(svc.saidasValidasBrief("pronta")).toBeNull()
  })
})

describe("Pureza: sem DB, sem HTTP (critério de aceite — testes rodam sem infra)", () => {
  // A varredura cobre a MÁQUINA, que é o contrato puro. Desde a subtarefa 2
  // o `fluxo.module.ts` legamente injeta controller + repositório MySQL
  // (transições auditadas) — pureza do módulo nunca foi o critério; o do
  // `MaquinaFluxoService` continua sendo.
  const fontes = ["../maquina-fluxo.service.ts"].map((p) =>
    readFileSync(resolve(__dirname, p), "utf8"),
  )

  /**
   * Extrai apenas os especificadores de módulo dos imports — pureza é sobre
   * o grafo de imports (referências em comentário de documentação não contam).
   */
  const importsDe = (fonte: string): string[] =>
    [...fonte.matchAll(/^\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']/gm)]
      .map((m) => m[1] ?? "")
      .filter(Boolean)

  it("nenhum import de banco, HTTP ou infraestrutura na fonte do módulo", () => {
    const proibidas = [
      "mysql2", "drizzle", "database", "PROJECT_DB", "axios", "node:http", "node:https",
      "node:net", "node:dns", "node:fs", "http", "@nestjs/axios", "@nestjs/platform-express",
      "../crud/", "../orquestrador/pipelines/verificacao/guarda", "../orquestrador/pipelines/arte",
      "../orquestrador/orquestrador", "cache-manager", "../realtime/", "../storage/", "../cofre/",
    ]
    for (const fonte of fontes) {
      for (const imp of importsDe(fonte)) {
        for (const padrao of proibidas) {
          expect(imp, `import proibido "${padrao}"`).not.toContain(padrao)
        }
      }
      // tokens de runtime que jamais podem aparecer no módulo (mesmo dinâmicos)
      for (const token of ["fetch(", "require(", "Controller", "podeMarcarPronta"]) {
        expect(fonte, `token proibido "${token}"`).not.toContain(token)
      }
    }
  })

  it("importa de orquestrador apenas o leitor puro do espelho (contratos)", () => {
    const doOrquestrador = importsDe(fontes[0] ?? "").filter((i) => i.includes("orquestrador"))
    expect(doOrquestrador).toEqual(["../orquestrador/pipelines/verificacao/contratos"])
  })

  it("instancia sem nenhum provider externo (construtor vazio)", () => {
    expect(new MaquinaFluxoService()).toBeInstanceOf(MaquinaFluxoService)
  })
})
